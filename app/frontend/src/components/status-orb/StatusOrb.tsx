/**
 * Floating connect / mic status orb — restored from the old ControlTray chrome.
 * Uses agent WebSocket connection + mic VU (no LiveAPI required).
 */

import { useEffect, useRef, useState } from "react";
import { agentWSClient } from "../../lib/agent-ws-client";
import { AudioRecorder } from "../../lib/audio-recorder";
import AudioPulse from "../audio-pulse/AudioPulse";
import "./status-orb.scss";

export function StatusOrb() {
  const [connected, setConnected] = useState(agentWSClient.isConnected());
  const [muted, setMuted] = useState(true);
  const [volume, setVolume] = useState(0);
  const recorderRef = useRef<AudioRecorder | null>(null);

  useEffect(() => {
    const id = setInterval(() => setConnected(agentWSClient.isConnected()), 800);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!recorderRef.current) recorderRef.current = new AudioRecorder();
    const rec = recorderRef.current;

    const onVolume = (v: number) => setVolume(v);

    if (connected && !muted) {
      rec.on("volume", onVolume);
      rec.start().catch((err) => console.warn("[StatusOrb] mic:", err));
    } else {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
      setVolume(0);
    }

    return () => {
      rec.off("volume", onVolume);
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    };
  }, [connected, muted]);

  useEffect(() => {
    const px = Math.max(4, Math.min(volume * 180, 14));
    document.documentElement.style.setProperty("--jarvis-orb-volume", `${px}px`);
  }, [volume]);

  return (
    <div className={`status-orb-tray ${connected ? "connected" : ""}`}>
      <button
        type="button"
        className={`status-orb-mic ${muted ? "muted" : ""}`}
        aria-label={muted ? "Unmute microphone" : "Mute microphone"}
        onClick={() => setMuted((m) => !m)}
        title={muted ? "Mic off" : "Mic on"}
      >
        {muted ? "🔇" : "🎤"}
      </button>

      <div className={`status-orb-connect ${connected ? "connected" : ""}`} title={connected ? "Agent connected" : "Connecting…"}>
        <div className="status-orb-core" />
        <div className="status-orb-pulse-wrap">
          <AudioPulse active={connected && !muted} volume={volume} />
        </div>
      </div>

      <span className="status-orb-label">{connected ? "LIVE" : "…"}</span>
    </div>
  );
}

export default StatusOrb;
