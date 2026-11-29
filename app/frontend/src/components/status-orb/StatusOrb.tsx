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
import { hudAgentLog } from "../../lib/hud-bus";
import type { VoiceCredentials, VoiceProviderId } from "../../lib/voice-providers";
import {
  agentAddressName,
  agentWakeExample,
} from "../../lib/agent-soul";
import { startWakeWordListener } from "../../lib/voice/wake-word";
import { useVoiceAgent } from "../../contexts/VoiceAgentContext";
import { WakeGuide } from "./WakeGuide";
import "./status-orb.scss";

const STORAGE_KEY = "jarvis_orb_pos_v1";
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

function readPos(): Pos {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_POS };
    const p = JSON.parse(raw) as Pos;
    if (
      typeof p.x === "number" &&
      typeof p.y === "number" &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y)
    ) {
      return clampPos(p.x, p.y);
    }
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_POS };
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
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(posRef.current));
        } catch {
          /* ignore */
        }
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

  const wakeAgent = useCallback(async () => {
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
    try {
      hudAgentLog(`WAKE · ${agentAddressName().toUpperCase()}`, "sys");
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

  // Standby: listen for greeting + [name] only — never while session owns the mic
  useEffect(() => {
    if (!hasCredentials || guideOpen) return;
    if (agentAlive || connecting) {
      wakeWordStopRef.current?.();
      wakeWordStopRef.current = null;
      return;
    }
    const stop = startWakeWordListener({
      onWake: () => {
        void wakeAgent();
      },
      onError: (msg) => hudAgentLog(msg, "warn"),
      onListening: (example) =>
        hudAgentLog(`WAKE LISTENING · say “${example}”`, "sys"),
    });
    wakeWordStopRef.current = stop;
    return () => {
      stop();
      if (wakeWordStopRef.current === stop) wakeWordStopRef.current = null;
    };
  }, [hasCredentials, agentAlive, connecting, guideOpen, wakeAgent]);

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
    // Browser fallback: tap wakes if SpeechRecognition didn't arm / unsupported
    if (!agentAlive && !connecting) void wakeAgent();
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const home = { ...DEFAULT_POS };
    posRef.current = home;
    setPos(home);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(home));
    } catch {
      /* ignore */
    }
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
