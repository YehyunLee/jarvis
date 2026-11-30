/**
 * Arc-reactor status orb — drag to move · long-press settings.
 * Standby until greeting + [name] from active soul JSON. No auto-connect.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { agentWSClient } from "../../lib/agent-ws-client";
import { AudioRecorder } from "../../lib/audio-recorder";
import { getUi, hudAgentLog, onUi, onWakeCommand, setUi } from "../../lib/hud-bus";
import { startWakeStream } from "../../lib/voice/wake-stream";
import type { VoiceCredentials, VoiceProviderId } from "../../lib/voice-providers";
import {
  agentAddressName,
  agentWakeExample,
} from "../../lib/agent-soul";
import { useVoiceAgent } from "../../contexts/VoiceAgentContext";
import { WakeGuide } from "./WakeGuide";
import "./status-orb.scss";
import { identifyWakeSpeaker, type WakeAudio } from "../../lib/voice/wake-audio";
import { setBackendWakeGreeting, setWakeAnswerMode } from "../../lib/voice/wake-greeting";

/** Default bottom-center (classic Mark II dock) */
const DEFAULT_POS = { x: 50, y: 92 };
const DRAG_THRESHOLD_PX = 6;

type Pos = { x: number; y: number };

function clampPos(x: number, y: number): Pos {
  return {
    x: Math.min(94, Math.max(6, x)),
    y: Math.min(94, Math.max(8, y)),
  };
}

/** Orb position is backend-owned (ui.orb); null = default dock */
function readPos(): Pos {
  const p = getUi().orb;
  return p ? clampPos(p.x, p.y) : { ...DEFAULT_POS };
}

export type StatusOrbProps = {
  onOpenConfig: () => void;
  provider: VoiceProviderId;
  credentials: VoiceCredentials;
  hasCredentials: boolean;
  onProviderChange: (id: VoiceProviderId) => void;
  onCredentialsChange: (creds: VoiceCredentials) => void;
};

export function StatusOrb({
  onOpenConfig,
  provider,
  credentials,
  hasCredentials,
  onProviderChange,
  onCredentialsChange,
}: StatusOrbProps) {
  const {
    connected: agentAlive,
    connecting,
    connect,
    disconnect,
    volume: outVolume,
    vadScore,
    managesMic,
    sendPcmBase64,
  } = useVoiceAgent();
  const [worldConnected, setWorldConnected] = useState(agentWSClient.isConnected());
  const [inVolume, setInVolume] = useState(0);
  const recorderRef = useRef<AudioRecorder | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [pos, setPos] = useState<Pos>(readPos);
  const [dragging, setDragging] = useState(false);
  const posRef = useRef(pos);
  posRef.current = pos;

  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const suppressClick = useRef(false);
  // Follow the backend (agents can move the orb) — except mid-drag
  useEffect(
    () =>
      onUi(() => {
        if (dragRef.current) return;
        const next = readPos();
        if (next.x !== posRef.current.x || next.y !== posRef.current.y) {
          posRef.current = next;
          setPos(next);
        }
      }),
    []
  );

  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const dockRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const id = setInterval(() => setWorldConnected(agentWSClient.isConnected()), 800);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (managesMic) return;

    const rate = provider === "openai" ? 24000 : 16000;
    if (!recorderRef.current || recorderRef.current.sampleRate !== rate) {
      try {
        recorderRef.current?.stop();
      } catch {
        /* ignore */
      }
      recorderRef.current = new AudioRecorder(rate);
    }
    const rec = recorderRef.current;

    const onVolume = (v: number) => setInVolume(v);
    const onData = (base64: string) => sendPcmBase64(base64);

    if (agentAlive) {
      rec.on("volume", onVolume).on("data", onData);
      rec.start().catch((err) => console.warn("[StatusOrb] mic:", err));
    } else {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
      setInVolume(0);
    }

    return () => {
      rec.off("volume", onVolume).off("data", onData);
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    };
  }, [agentAlive, managesMic, provider, sendPcmBase64]);

  // ElevenLabs owns the mic — drive orb energy from session VAD only (no 2nd getUserMedia)
  useEffect(() => {
    if (!managesMic) return;
    if (!agentAlive) {
      setInVolume(0);
      return;
    }
    const v = vadScore != null ? vadScore : outVolume;
    setInVolume(Math.min(1, Math.max(0, v)));
  }, [agentAlive, managesMic, vadScore, outVolume]);

  // Window-level drag so the AR canvas can't steal the gesture
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
      if (!d.moved && dist < DRAG_THRESHOLD_PX) return;
      if (!d.moved) {
        d.moved = true;
        setDragging(true);
        clearPress();
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
      }
      e.preventDefault();
      const parent = dockRef.current?.offsetParent as HTMLElement | null;
      const w = parent?.clientWidth || window.innerWidth;
      const h = parent?.clientHeight || window.innerHeight;
      const next = clampPos(
        d.origX + ((e.clientX - d.startX) / w) * 100,
        d.origY + ((e.clientY - d.startY) / h) * 100
      );
      posRef.current = next;
      setPos(next);
    };

    const onUp = () => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      setDragging(false);
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      if (d.moved) {
        suppressClick.current = true;
        setUi({ orb: { ...posRef.current } });
        clearPress();
      }
    };

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  /** User speech energy → orb pulse (prefer VAD / mic over agent playback) */
  const talkEnergy = agentAlive
    ? Math.min(
        1,
        Math.max(
          vadScore ?? 0,
          inVolume,
          // soft secondary so the core still breathes when JARVIS answers
          outVolume * 0.35
        )
      )
    : connecting
      ? 0.22
      : 0;
  const talking = talkEnergy > 0.12;

  const wakeWordStopRef = useRef<(() => void) | null>(null);
  /** Phone link opened without a tap yet — show "tap to talk" */
  const [tapToWake, setTapToWake] = useState(false);

  const wakeAgent = useCallback(async (opts?: { greeting?: string; who?: string | null; answer?: boolean }) => {
    if (agentAlive || connecting) return;
    if (!hasCredentials) {
      setGuideOpen(true);
      return;
    }
    // Release wake-word mic before ElevenLabs takes the only input
    try {
      wakeWordStopRef.current?.();
    } catch {
      /* ignore */
    }
    wakeWordStopRef.current = null;
    // Who said it? Backend already decided (wake command) — or, on the browser
    // fallback path, send it the last seconds of audio to decide now.
    const clip = opts?.greeting || opts?.answer ? null : wakeAudioRef.current?.takeClip(3) ?? null;
    wakeAudioRef.current?.stop();
    wakeAudioRef.current = null;
    try {
      hudAgentLog(`WAKE · ${agentAddressName().toUpperCase()}`, "sys");
      if (opts?.answer) {
        setWakeAnswerMode(); // backend hands over the request as the first turn
        if (opts.who) hudAgentLog(`WAKE · ${opts.who.toUpperCase()}`, "sys");
      } else if (opts?.greeting) {
        setBackendWakeGreeting(opts.greeting);
        if (opts.who) hudAgentLog(`WAKE · ${opts.who.toUpperCase()}`, "sys");
      } else {
        const who = await identifyWakeSpeaker(clip);
        setBackendWakeGreeting(who?.greeting);
        if (who?.person?.name) hudAgentLog(`WAKE · ${who.person.name.toUpperCase()} (${who.via})`, "sys");
      }
      await connect();
    } catch (err) {
      console.error("[StatusOrb] wake failed:", err);
      hudAgentLog(
        `WAKE FAIL · ${err instanceof Error ? err.message : "error"}`,
        "warn"
      );
      setGuideOpen(true);
    }
  }, [agentAlive, connecting, hasCredentials, connect]);

  /** Last few seconds of standby audio, for "who said Hi Jarvis?" */
  const wakeAudioRef = useRef<WakeAudio | null>(null);

  // Stable handle so the listener isn't torn down whenever wakeAgent's identity changes
  const wakeAgentRef = useRef(wakeAgent);
  wakeAgentRef.current = wakeAgent;

  // Backend says wake (wake word · look-to-talk · phone link)
  useEffect(
    () =>
      onWakeCommand((cmd) => {
        void wakeAgentRef.current({ greeting: cmd.greeting || undefined, who: cmd.person?.name ?? null, answer: !!cmd.utterance });
      }),
    []
  );

  // Tell the backend whether we're on standby — it only wakes from standby
  useEffect(() => {
    const state = agentAlive ? "active" : connecting ? "connecting" : "standby";
    const report = () => agentWSClient.sendTelemetry({ voice_state: state });
    report();
    const id = window.setInterval(report, 5000);
    return () => window.clearInterval(id);
  }, [agentAlive, connecting]);

  // Phone shortcut: "/?wake=1" asks the backend to wake. Phones only allow audio
  // after a tap, so if this page hasn't been touched yet, wait for one tap.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (!params.has("wake")) return;
    params.delete("wake");
    history.replaceState(null, "", `${location.pathname}${params.toString() ? `?${params}` : ""}${location.hash}`);
    const ask = () => {
      const send = () => agentWSClient.sendStateUpdate("wake_request", { source: "link" });
      if (agentWSClient.isConnected()) send();
      else window.setTimeout(send, 1200);
    };
    const activated = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation
      ?.hasBeenActive;
    if (activated) {
      ask();
      return;
    }
    setTapToWake(true);
    const onTap = () => {
      setTapToWake(false);
      ask();
    };
    window.addEventListener("pointerdown", onTap, { once: true });
    return () => window.removeEventListener("pointerdown", onTap);
  }, []);

  // Standby: listen for greeting + [name] only — never while session owns the mic
  useEffect(() => {
    if (!hasCredentials || guideOpen) return;
    if (agentAlive || connecting) {
      wakeWordStopRef.current?.();
      wakeWordStopRef.current = null;
      wakeAudioRef.current?.stop();
      wakeAudioRef.current = null;
      return;
    }
    // Stream the mic to the backend, which runs "hey jarvis", "hey Mekkana" and
    // look-to-talk on this machine and sends "wake". Standby never uses a cloud
    // service or tokens: if the local wake model is down, retry it (tap still wakes).
    let streamStop: (() => void) | null = null;
    let retry: number | null = null;
    let stopped = false;
    const connect = () => {
      if (stopped) return;
      streamStop = startWakeStream({
        onUnavailable: () => {
          if (stopped) return;
          hudAgentLog("WAKE · LOCAL MODEL DOWN — RETRYING (tap the orb to wake)", "warn");
          retry = window.setTimeout(connect, 5000);
        },
        onReady: () => hudAgentLog(`WAKE LISTENING · say “${agentWakeExample()}” or just look and talk`, "sys"),
      });
    };
    connect();
    const stop = () => {
      stopped = true;
      if (retry) window.clearTimeout(retry);
      streamStop?.();
      streamStop = null;
    };
    wakeWordStopRef.current = stop;
    return () => {
      stop();
      if (wakeWordStopRef.current === stop) wakeWordStopRef.current = null;
      wakeAudioRef.current?.stop();
      wakeAudioRef.current = null;
    };
  }, [hasCredentials, agentAlive, connecting, guideOpen]);

  const clearPress = () => {
    if (pressTimer.current) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    longPressed.current = false;
    clearPress();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: posRef.current.x,
      origY: posRef.current.y,
      moved: false,
    };
    pressTimer.current = window.setTimeout(() => {
      if (dragRef.current?.moved) return;
      longPressed.current = true;
      onOpenConfig();
    }, 650);
  };

  const onPointerUp = () => {
    clearPress();
    if (longPressed.current) return;
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (dragRef.current?.moved) return;
    // Tap wakes too (always local)
    if (!agentAlive && !connecting) void wakeAgent();
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const home = { ...DEFAULT_POS };
    posRef.current = home;
    setPos(home);
    setUi({ orb: null });
  };

  return (
    <>
      <nav
        ref={dockRef}
        className={`jarvis-dock orb-only ${agentAlive ? "live" : ""} ${
          worldConnected ? "world-up" : ""
        } ${dragging ? "dragging" : ""}`}
        style={{ left: `${pos.x}%`, top: `${pos.y}%` }}
        aria-label="Wake orb"
      >
        <button
          type="button"
          className={`status-orb-connect ${agentAlive ? "connected" : ""} ${
            connecting || guideOpen ? "waking" : ""
          } ${talking ? "talking" : ""}`}
          style={
            {
              "--orb-talk": talkEnergy.toFixed(3),
            } as CSSProperties
          }
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerLeave={clearPress}
          onPointerCancel={clearPress}
          onDoubleClick={onDoubleClick}
          title={
            agentAlive
              ? "Listening · drag to move · hold settings · say goodbye to sleep"
              : hasCredentials
                ? `Standby · say “${agentWakeExample()}” · hold settings`
                : "Set up voice agent"
          }
          aria-label={
            agentAlive
              ? `${agentAddressName()} listening`
              : `${agentAddressName()} standby`
          }
        >
          <svg className="status-orb-reactor" viewBox="0 0 72 72" aria-hidden>
            <circle
              className="ring slow"
              cx="36"
              cy="36"
              r="33"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.7"
              strokeDasharray="2 6"
              opacity="0.45"
            />
            <circle
              className="ring med"
              cx="36"
              cy="36"
              r="27"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.9"
              strokeDasharray="10 6 2 6"
              opacity="0.4"
            />
            <circle
              className="ring inner"
              cx="36"
              cy="36"
              r="20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
              opacity="0.35"
            />
            <circle
              className="core"
              cx="36"
              cy="36"
              r="7"
              fill="currentColor"
              opacity="0.55"
            />
          </svg>
        </button>
      </nav>

      {tapToWake && (
        <div
          role="button"
          aria-label={`Tap to talk to ${agentAddressName()}`}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 9999,
            display: "grid",
            placeItems: "center",
            background: "rgba(0, 12, 18, 0.72)",
            color: "#bff4ff",
            font: "600 20px/1.4 'IBM Plex Sans', system-ui, sans-serif",
            letterSpacing: "0.08em",
            textAlign: "center",
            backdropFilter: "blur(4px)",
          }}
        >
          TAP ANYWHERE TO TALK
          <br />
          <span style={{ fontSize: 13, opacity: 0.7, letterSpacing: "0.04em" }}>
            Your phone needs one tap before {agentAddressName()} can speak
          </span>
        </div>
      )}

      <WakeGuide
        open={guideOpen}
        onClose={() => setGuideOpen(false)}
        provider={provider}
        credentials={credentials}
        onProviderChange={onProviderChange}
        onCredentialsChange={onCredentialsChange}
        waking={connecting}
        onWake={async (pick) => {
          await connect(pick);
        }}
      />
    </>
  );
}

export default StatusOrb;
