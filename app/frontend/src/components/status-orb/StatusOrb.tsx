/**
 * Left sidebar controls + bottom wake orb for the selected voice provider.
 */

import { useEffect, useRef, useState } from "react";
import { agentWSClient } from "../../lib/agent-ws-client";
import { AudioRecorder } from "../../lib/audio-recorder";
import { getVoiceProviderDef, type VoiceProviderId } from "../../lib/voice-providers";
import { useVoiceAgent } from "../../contexts/VoiceAgentContext";
import AudioPulse from "../audio-pulse/AudioPulse";
import "./status-orb.scss";

export type StatusOrbProps = {
  aimOn: boolean;
  onToggleAim: () => void;
  minimapOn: boolean;
  onToggleMinimap: () => void;
  configOpen: boolean;
  onToggleConfig: () => void;
  provider: VoiceProviderId;
  hasCredentials: boolean;
};

export function StatusOrb({
  aimOn,
  onToggleAim,
  minimapOn,
  onToggleMinimap,
  configOpen,
  onToggleConfig,
  provider,
  hasCredentials,
}: StatusOrbProps) {
  const {
    connected: agentAlive,
    connecting,
    connect,
    disconnect,
    volume: outVolume,
    managesMic,
    sendPcmBase64,
  } = useVoiceAgent();
  const def = getVoiceProviderDef(provider);
  const [worldConnected, setWorldConnected] = useState(agentWSClient.isConnected());
  const [inVolume, setInVolume] = useState(0);
  const recorderRef = useRef<AudioRecorder | null>(null);
  const [wakeError, setWakeError] = useState<string | null>(null);

  useEffect(() => {
    const id = setInterval(() => setWorldConnected(agentWSClient.isConnected()), 800);
    return () => clearInterval(id);
  }, []);

  // Mic → provider (Gemini / OpenAI). ElevenLabs + LiveKit own the mic.
  useEffect(() => {
    if (managesMic) {
      setInVolume(agentAlive ? 0.12 : 0);
      return;
    }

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

  useEffect(() => {
    const v = Math.max(inVolume, outVolume * 0.5);
    const px = Math.max(4, Math.min(v * 180, 14));
    document.documentElement.style.setProperty("--jarvis-orb-volume", `${px}px`);
  }, [inVolume, outVolume]);

  const toggleAgent = async () => {
    setWakeError(null);
    if (!hasCredentials) {
      setWakeError(`Add ${def.label} credentials in ⚙`);
      onToggleConfig();
      return;
    }
    if (agentAlive) {
      await disconnect();
      return;
    }
    try {
      await connect();
    } catch (err) {
      console.error("[StatusOrb] wake failed:", err);
      setWakeError(err instanceof Error ? err.message : "Wake failed");
    }
  };

  const label = !hasCredentials
    ? "KEY"
    : connecting
      ? "…"
      : agentAlive
        ? "LIVE"
        : "WAKE";

  return (
    <>
      <aside
        className={`status-orb-sidebar ${agentAlive ? "connected" : ""} ${
          worldConnected ? "world-up" : ""
        }`}
        aria-label="HUD controls"
      >
        <button
          type="button"
          className={`status-orb-btn ${aimOn ? "on" : "off"}`}
          aria-pressed={aimOn}
          onClick={onToggleAim}
          title={aimOn ? "Hide aim" : "Show aim"}
        >
          ⌖
        </button>
        <button
          type="button"
          className={`status-orb-btn ${minimapOn ? "on" : "off"}`}
          aria-pressed={minimapOn}
          onClick={onToggleMinimap}
          title={minimapOn ? "Hide camera PIP" : "Show camera PIP"}
        >
          📷
        </button>
        <button
          type="button"
          className={`status-orb-btn ${configOpen ? "on" : ""}`}
          aria-pressed={configOpen}
          onClick={onToggleConfig}
          title="Agent configuration"
        >
          ⚙
        </button>
      </aside>

      <div className={`status-orb-dock ${agentAlive ? "connected" : ""}`}>
        <div className="status-orb-center">
          <button
            type="button"
            className={`status-orb-connect ${agentAlive ? "connected" : ""} ${
              connecting ? "waking" : ""
            }`}
            onClick={toggleAgent}
            title={
              agentAlive
                ? `Press to put ${def.label} to sleep`
                : `Press to wake ${def.short}`
            }
            aria-label={agentAlive ? "Sleep agent" : "Wake agent"}
          >
            <div className="status-orb-pulse-wrap">
              <AudioPulse
                active={agentAlive || connecting}
                volume={
                  agentAlive
                    ? Math.max(inVolume, outVolume)
                    : connecting
                      ? 0.08
                      : 0.02
                }
                hover={!agentAlive}
              />
            </div>
          </button>
          <span className="status-orb-label">{label}</span>
          <span className="status-orb-provider">{def.label}</span>
          {wakeError && <span className="status-orb-error">{wakeError}</span>}
        </div>
      </div>
    </>
  );
}

export default StatusOrb;
