/**
 * Unified voice agent — Gemini / OpenAI / ElevenLabs / LiveKit.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import { AudioStreamer } from "../lib/audio-streamer";
import { audioContext } from "../lib/utils";
import VolMeterWorket from "../lib/worklets/vol-meter";
import {
  announceOnline,
  executeJarvisTool,
  type JarvisToolCall,
} from "../lib/jarvis-tools";
import {
  clearSpeechCaption,
  hudAgentLog,
  hudVoiceLog,
  onStandbyRequest,
  requestStandby,
  updateAcquisition,
  updatePerception,
  updateSensor,
} from "../lib/hud-bus";
import { abortHudBoot, pulseHudForTool, runJarvisBoot } from "../lib/hud-boot";
import { createVoiceSession } from "../lib/voice/create-session";
import { agentWSClient } from "../lib/agent-ws-client";
import { buildWakeMatcher } from "../lib/voice/wake-word";
import { startToneTap } from "../lib/voice/tone-tap";
import type { VoiceSession } from "../lib/voice/types";
import type { VoiceCredentials, VoiceProviderId } from "../lib/voice-providers";
import { getWakeInstruction, takeWakeAnswerMode } from "../lib/voice/wake-greeting";

export type VoiceConnectOpts = {
  provider?: VoiceProviderId;
  credentials?: VoiceCredentials;
};

export type VoiceAgentContextValue = {
  provider: VoiceProviderId;
  connected: boolean;
  connecting: boolean;
  volume: number;
  /** Latest VAD score 0–1 when provider reports it; null if unavailable */
  vadScore: number | null;
  managesMic: boolean;
  connect: (opts?: VoiceConnectOpts) => Promise<void>;
  disconnect: () => Promise<void>;
  /** For StatusOrb mic path when session does not own the mic */
  sendPcmBase64: (data: string) => void;
  /** Text chat → active voice session (Gemini / OpenAI / ElevenLabs / LiveKit) */
  sendText: (text: string) => boolean;
};

const VoiceAgentContext = createContext<VoiceAgentContextValue | undefined>(
  undefined
);

export type VoiceAgentProviderProps = {
  provider: VoiceProviderId;
  credentials: VoiceCredentials;
  children: ReactNode;
};

export const VoiceAgentProvider: FC<VoiceAgentProviderProps> = ({
  provider,
  credentials,
  children,
}) => {
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [volume, setVolume] = useState(0);
  const [vadScore, setVadScore] = useState<number | null>(null);
  /** Pending "agent stopped talking → hide caption" timer */
  const captionClearRef = useRef<number | null>(null);
  const sessionRef = useRef<VoiceSession | null>(null);
  const streamerRef = useRef<AudioStreamer | null>(null);
  const greetedRef = useRef(false);
  const connectedRef = useRef(false);
  const vadRef = useRef<number | null>(null);
  const volumeRef = useRef(0);
  const lastUserActivityRef = useRef(0);
  const silenceRetriesRef = useRef(0);
  const disconnectRef = useRef<() => Promise<void>>(async () => {});

  /** Silence → standby, quietly: no check-ins, no goodbye. ~12 s of nobody talking. */
  const SILENCE_WINDOW_MS = 8_000;
  const SILENCE_MAX_RETRIES = 1;
  const SILENCE_GRACE_MS = 4_000;
  const VAD_SPEECH = 0.14;

  // Audio out
  useEffect(() => {
    let cancelled = false;
    audioContext({ id: "voice-out" }).then((ctx) => {
      if (cancelled) return;
      const streamer = new AudioStreamer(ctx);
      streamerRef.current = streamer;
      // Agent finished speaking (OpenAI / Gemini audio played here) → hide caption
      streamer.onComplete = () => {
        if (captionClearRef.current != null) window.clearTimeout(captionClearRef.current);
        captionClearRef.current = window.setTimeout(() => {
          captionClearRef.current = null;
          clearSpeechCaption();
        }, 900);
      };
      streamer
        .addWorklet("vumeter-voice-out", VolMeterWorket, (ev: any) => {
          const v = Number(ev.data.volume) || 0;
          volumeRef.current = v;
          setVolume(v);
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
      streamerRef.current?.stop();
      streamerRef.current = null;
    };
  }, []);

  // Keep activity refs in sync
  useEffect(() => {
    connectedRef.current = connected;
    if (connected) {
      lastUserActivityRef.current = Date.now();
      silenceRetriesRef.current = 0;
    } else {
      silenceRetriesRef.current = 0;
    }
  }, [connected]);

  useEffect(() => {
    vadRef.current = vadScore;
    if ((vadScore ?? 0) >= VAD_SPEECH) {
      lastUserActivityRef.current = Date.now();
      silenceRetriesRef.current = 0;
    }
  }, [vadScore]);

  // Silence watchdog — 3 empty listen windows → sleep (standby / wake-word)
  useEffect(() => {
    if (!connected) return;
    const tickMs = 500;
    let silentAccum = 0;

    const id = window.setInterval(() => {
      if (!connectedRef.current) return;
      const now = Date.now();
      if (now - lastUserActivityRef.current < SILENCE_GRACE_MS) {
        silentAccum = 0;
        return;
      }

      const userSpeaking = (vadRef.current ?? 0) >= VAD_SPEECH;
      const agentSpeaking =
        agentSpeakingRef.current || now - lastAgentAudioRef.current < 700;
      if (userSpeaking || agentSpeaking) {
        silentAccum = 0;
        if (userSpeaking) silenceRetriesRef.current = 0;
        return;
      }

      silentAccum += tickMs;
      if (silentAccum < SILENCE_WINDOW_MS) return;
      silentAccum = 0;

      const next = silenceRetriesRef.current + 1;
      silenceRetriesRef.current = next;
      hudAgentLog(
        `SILENCE · RETRY ${next}/${SILENCE_MAX_RETRIES}`,
        next >= SILENCE_MAX_RETRIES ? "warn" : "sys"
      );

      if (next >= SILENCE_MAX_RETRIES) {
        hudAgentLog("STANDBY · QUIET", "sys");
        void disconnectRef.current(); // straight to wake-word standby, nothing said
      }
    }, tickMs);

    return () => window.clearInterval(id);
  }, [connected]);

  /** Unsubscribe from backend vision context for the current session */
  const visionUnsubRef = useRef<(() => void) | null>(null);
  const turnUnsubRef = useRef<(() => void) | null>(null);
  const taskUnsubRef = useRef<(() => void) | null>(null);
  /** Stops the mic → backend speech-emotion stream */
  const toneTapStopRef = useRef<(() => void) | null>(null);
  /** Agent talking right now? (ElevenLabs mode, or audio we're playing) */
  const agentSpeakingRef = useRef(false);
  const lastAgentAudioRef = useRef(0);

  const tearDownSession = useCallback(async () => {
    visionUnsubRef.current?.();
    visionUnsubRef.current = null;
    turnUnsubRef.current?.();
    turnUnsubRef.current = null;
    taskUnsubRef.current?.();
    taskUnsubRef.current = null;
    toneTapStopRef.current?.();
    toneTapStopRef.current = null;
    const s = sessionRef.current;
    sessionRef.current = null;
    if (s) {
      try {
        await s.disconnect();
      } catch {
        /* ignore */
      }
    }
    streamerRef.current?.stop();
    setConnected(false);
    setConnecting(false);
    setVadScore(null);
    clearSpeechCaption();
    greetedRef.current = false;
  }, []);

  const connect = useCallback(
    async (opts?: VoiceConnectOpts) => {
      const activeProvider = opts?.provider ?? provider;
      const activeCreds = opts?.credentials ?? credentials;
      await tearDownSession();
      setConnecting(true);
      try {
        const session = createVoiceSession(activeProvider, {
          credentials: activeCreds,
        });
        sessionRef.current = session;

        const onOpen = () => {
          setConnected(true);
          setConnecting(false);
          hudAgentLog(`VOICE UP · ${activeProvider.toUpperCase()}`, "sys");
          void runJarvisBoot(activeProvider.toUpperCase());
          if (!greetedRef.current) {
            greetedRef.current = true;
            // ElevenLabs/OpenAI already speak first_message — don't also announce "Yes?"
            if (takeWakeAnswerMode()) {
              hudAgentLog("WAKE · ANSWERING", "sys"); // the request that woke her arrives as the first turn
            } else if (activeProvider !== "openai" && activeProvider !== "elevenlabs") {
              announceOnline();
              session.sendText?.(getWakeInstruction());
            } else {
              hudAgentLog("WAKE · LISTENING", "sys");
            }
          }
        };
        const onClose = () => {
          setConnected(false);
          setConnecting(false);
          abortHudBoot();
          updatePerception({ track: "IDLE" });
          updateAcquisition({ match: "SEEK", priority: "NOMINAL" });
          updateSensor({ sensor: "RGB-D", latencyMs: null });
        };
        const onError = (err: Error) => {
          console.error(`[VoiceAgent:${activeProvider}]`, err);
          setConnecting(false);
          hudAgentLog(`VOICE ERR ${err.message}`, "warn");
        };
        const onAudio = (pcm: ArrayBuffer, _rate: number) => {
          lastAgentAudioRef.current = Date.now();
          // still speaking — keep the caption
          if (captionClearRef.current != null) {
            window.clearTimeout(captionClearRef.current);
            captionClearRef.current = null;
          }
          streamerRef.current?.addPCM16(new Uint8Array(pcm));
        };
        const onTool = async (call: JarvisToolCall) => {
          pulseHudForTool(call.name);
          const result = await executeJarvisTool(call);
          session.sendToolResult?.(call.id, call.name, result);
        };
        const onVolume = (v: number) => {
          volumeRef.current = v;
          setVolume(v);
        };
        const onVad = (score: number) => {
          vadRef.current = score;
          if (score >= VAD_SPEECH) {
            lastUserActivityRef.current = Date.now();
            silenceRetriesRef.current = 0;
          }
          setVadScore(score);
        };

        session.on("open", onOpen);
        session.on("close", onClose);
        session.on("error", onError);
        session.on("audio", onAudio);
        session.on("toolcall", onTool);
        session.on("volume", onVolume);
        session.on("vad", onVad);
        session.on("speaking", (on: boolean) => {
          agentSpeakingRef.current = on;
        });
        // Backup for "go standby" if the agent doesn't call code_act itself:
        // a short utterance that is a sleep phrase ends the session.
        const sleepMatcher = buildWakeMatcher();
        session.on("transcript", (text: string) => {
          if (text.trim().split(/\s+/).length <= 5 && sleepMatcher.sleep(text)) requestStandby("voice");
        });

        await session.connect();

        // Visual cortex → voice agent. The backend writes the words; we only relay.
        visionUnsubRef.current?.();
        visionUnsubRef.current = agentWSClient.onVisionContext((ctx) => {
          if (sessionRef.current !== session) return;
          try {
            session.sendContext?.(ctx.text);
            hudAgentLog(`SEE · ${ctx.text.replace(/^\[Vision\]\s*/, "").slice(0, 110)}`, "sys");
          } catch (err) {
            console.warn("[VoiceAgent] vision context failed", err);
          }
        });
        agentWSClient.requestVisionContext();

        // The only way speech reaches the provider: turns the backend routed to
        // Mekkana. Anything not for her was archived locally (zero tokens).
        turnUnsubRef.current?.();
        turnUnsubRef.current = agentWSClient.onUserTurn((turn) => {
          if (sessionRef.current !== session) return;
          lastUserActivityRef.current = Date.now();
          hudVoiceLog(`${turn.speaker ? turn.speaker.toUpperCase() : "YOU"} · ${turn.text.slice(0, 120)}`);
          if (turn.text.trim().split(/\s+/).length <= 5 && sleepMatcher.sleep(turn.text)) requestStandby("voice");
          session.sendText?.(turn.text);
        });

        // Background work (kernel subagents) finished → hand the result to her
        // once she's not mid-sentence; she brings it into the conversation.
        taskUnsubRef.current?.();
        const delivered = new Set<number>();
        const unsubResult = agentWSClient.onTaskResult((r) => {
          if (sessionRef.current !== session || delivered.has(r.pid)) return;
          delivered.add(r.pid);
          const give = () => {
            if (sessionRef.current !== session) return;
            if (agentSpeakingRef.current || Date.now() - lastAgentAudioRef.current < 700) {
              window.setTimeout(give, 400);
              return;
            }
            hudAgentLog(`TASK #${r.pid} ${r.ok ? "DONE" : "FAILED"} · ${r.title.slice(0, 80)}`, r.ok ? "tool" : "warn");
            session.sendText?.(`[Task #${r.pid} ${r.ok ? "done" : "failed"} — ${r.title}] ${r.text}`);
            agentWSClient.ackTask(r.pid);
          };
          give();
        });
        const unsubEvent = agentWSClient.onTaskEvent((e) => {
          if (sessionRef.current !== session) return;
          hudAgentLog(`TASK #${e.pid} ${e.program.toUpperCase()} · ${e.note || e.state}`, "sys");
        });
        taskUnsubRef.current = () => {
          unsubResult();
          unsubEvent();
        };

        // Let the backend hear how the user sounds (paused while JARVIS talks)
        toneTapStopRef.current?.();
        toneTapStopRef.current = startToneTap({
          isAgentSpeaking: () => agentSpeakingRef.current || Date.now() - lastAgentAudioRef.current < 700,
        });

        setConnected(true);
        setConnecting(false);
        if (!greetedRef.current) {
          greetedRef.current = true;
          if (activeProvider !== "openai" && activeProvider !== "elevenlabs") {
            announceOnline();
          } else {
            hudAgentLog("WAKE · LISTENING", "sys");
          }
        }
      } catch (err) {
        setConnecting(false);
        setConnected(false);
        sessionRef.current = null;
        throw err;
      }
    },
    [provider, credentials, tearDownSession]
  );

  // Standby (from the backend via code_act, or a sleep phrase): let the
  // goodbye finish playing, then end the session → wake-word standby.
  useEffect(() => {
    let pending: number | null = null;
    const off = onStandbyRequest((reason) => {
      if (!sessionRef.current || pending != null) return;
      hudAgentLog(`STANDBY · ${reason.toUpperCase()}`, "sys");
      const started = Date.now();
      let quietSince = 0;
      pending = window.setInterval(() => {
        const now = Date.now();
        const quiet = !agentSpeakingRef.current && now - lastAgentAudioRef.current > 700;
        quietSince = quiet ? quietSince || now : 0;
        const done = (now - started > 1200 && quietSince && now - quietSince > 500) || now - started > 6000;
        if (!done) return;
        if (pending != null) window.clearInterval(pending);
        pending = null;
        void tearDownSession();
      }, 150);
    });
    return () => {
      off();
      if (pending != null) window.clearInterval(pending);
    };
  }, [tearDownSession]);

  const disconnect = useCallback(async () => {
    await tearDownSession();
  }, [tearDownSession]);

  useEffect(() => {
    disconnectRef.current = disconnect;
  }, [disconnect]);

  const markUserActivity = useCallback(() => {
    lastUserActivityRef.current = Date.now();
    silenceRetriesRef.current = 0;
  }, []);

  const sendPcmBase64 = useCallback((data: string) => {
    sessionRef.current?.sendPcmBase64(data);
  }, []);

  const sendText = useCallback(
    (text: string) => {
      const cleaned = text.trim();
      if (!cleaned) return false;
      const session = sessionRef.current;
      if (!session?.sendText) return false;
      try {
        markUserActivity();
        hudVoiceLog(`YOU · ${cleaned.slice(0, 280)}`);
        session.sendText(cleaned);
        return true;
      } catch (err) {
        console.error("[VoiceAgent] sendText failed", err);
        hudAgentLog(
          `TEXT FAIL ${err instanceof Error ? err.message : "send"}`,
          "warn"
        );
        return false;
      }
    },
    [markUserActivity]
  );

  const managesMic = useMemo(() => {
    // Known without instantiating
    return provider === "elevenlabs" || provider === "livekit";
  }, [provider]);

  const value = useMemo(
    () => ({
      provider,
      connected,
      connecting,
      volume,
      vadScore,
      managesMic,
      connect,
      disconnect,
      sendPcmBase64,
      sendText,
    }),
    [
      provider,
      connected,
      connecting,
      volume,
      vadScore,
      managesMic,
      connect,
      disconnect,
      sendPcmBase64,
      sendText,
    ]
  );

  return (
    <VoiceAgentContext.Provider value={value}>
      {children}
    </VoiceAgentContext.Provider>
  );
};

export function useVoiceAgent() {
  const ctx = useContext(VoiceAgentContext);
  if (!ctx) throw new Error("useVoiceAgent must be used within VoiceAgentProvider");
  return ctx;
}
