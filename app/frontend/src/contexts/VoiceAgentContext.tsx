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
  updateAcquisition,
  updatePerception,
  updateSensor,
} from "../lib/hud-bus";
import { abortHudBoot, pulseHudForTool, runJarvisBoot } from "../lib/hud-boot";
import { createVoiceSession } from "../lib/voice/create-session";
import type { VoiceSession } from "../lib/voice/types";
import type { VoiceCredentials, VoiceProviderId } from "../lib/voice-providers";
import { getWakeInstruction } from "../lib/voice/wake-greeting";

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
  const sessionRef = useRef<VoiceSession | null>(null);
  const streamerRef = useRef<AudioStreamer | null>(null);
  const greetedRef = useRef(false);
  const connectedRef = useRef(false);
  const vadRef = useRef<number | null>(null);
  const volumeRef = useRef(0);
  const lastUserActivityRef = useRef(0);
  const silenceRetriesRef = useRef(0);
  const disconnectRef = useRef<() => Promise<void>>(async () => {});

  /** Silence → sleep: 3 quiet windows while listening, then disconnect */
  const SILENCE_WINDOW_MS = 8_000;
  const SILENCE_MAX_RETRIES = 3;
  const SILENCE_GRACE_MS = 12_000;
  const VAD_SPEECH = 0.14;
  const AGENT_SPEAKING = 0.22;

  // Audio out
  useEffect(() => {
    let cancelled = false;
    audioContext({ id: "voice-out" }).then((ctx) => {
      if (cancelled) return;
      const streamer = new AudioStreamer(ctx);
      streamerRef.current = streamer;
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
      const agentSpeaking = volumeRef.current >= AGENT_SPEAKING;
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
        hudAgentLog("SLEEP · NO RESPONSE", "sys");
        void disconnectRef.current();
      }
    }, tickMs);

    return () => window.clearInterval(id);
  }, [connected]);

  const tearDownSession = useCallback(async () => {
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
            if (activeProvider !== "openai" && activeProvider !== "elevenlabs") {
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

        await session.connect();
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
