/**
 * Full-screen settings — left sidebar nav + structured content pane.
 */

import { useEffect, useState } from "react";
import { agentWSClient } from "../../lib/agent-ws-client";
import {
  VOICE_PROVIDERS,
  getVoiceProviderDef,
  type VoiceCredentials,
  type VoiceProviderId,
} from "../../lib/voice-providers";
import type { JarvisSceneAPI } from "../ar-scene/ARScene";
import "./agent-config.scss";

function scene(): JarvisSceneAPI | undefined {
  return (window as any).jarvisScene as JarvisSceneAPI | undefined;
}

type SettingsSection = "voice" | "world" | "display" | "tools";

const NAV: { id: SettingsSection; label: string; hint: string }[] = [
  { id: "voice", label: "Voice agent", hint: "Provider & keys" },
  { id: "world", label: "World", hint: "Backend & entities" },
  { id: "display", label: "Display", hint: "Layout & scale" },
  { id: "tools", label: "Tools", hint: "Quick actions" },
];

export type AgentConfigPanelProps = {
  onBack: () => void;
  provider: VoiceProviderId;
  onProviderChange: (id: VoiceProviderId) => void;
  credentials: VoiceCredentials;
  onCredentialsChange: (creds: VoiceCredentials) => void;
};

export function AgentConfigPanel({
  onBack,
  provider,
  onProviderChange,
  credentials,
  onCredentialsChange,
}: AgentConfigPanelProps) {
  const def = getVoiceProviderDef(provider);
  const [section, setSection] = useState<SettingsSection>("voice");
  const [entityId, setEntityId] = useState(() =>
    typeof localStorage !== "undefined"
      ? localStorage.getItem("jarvis_user_entity_id") || ""
      : ""
  );
  const [agentEntityId, setAgentEntityId] = useState(() =>
    typeof localStorage !== "undefined"
      ? localStorage.getItem("jarvis_agent_entity_id") || "gemini-live"
      : "gemini-live"
  );
  const [draft, setDraft] = useState<VoiceCredentials>(credentials);
  const [textScale, setTextScale] = useState(1);
  const [layoutMode, setLayoutMode] = useState<"free" | "arc" | "ring">("free");
  const [connected, setConnected] = useState(agentWSClient.isConnected());
  const [liveEntity, setLiveEntity] = useState(agentWSClient.getEntityId());
  const [savedFlash, setSavedFlash] = useState(false);

  useEffect(() => {
    setDraft(credentials);
  }, [credentials, provider]);

  useEffect(() => {
    const id = setInterval(() => {
      setConnected(agentWSClient.isConnected());
      setLiveEntity(agentWSClient.getEntityId());
    }, 800);
    return () => clearInterval(id);
  }, []);

  const saveCredentials = () => {
    onCredentialsChange(draft);
    setSavedFlash(true);
    window.setTimeout(() => setSavedFlash(false), 1200);
  };

  const saveEntity = () => {
    const id = entityId.trim();
    if (id) localStorage.setItem("jarvis_user_entity_id", id);
    else localStorage.removeItem("jarvis_user_entity_id");
    localStorage.setItem(
      "jarvis_agent_entity_id",
      agentEntityId.trim() || "cursor-agent"
    );
    agentWSClient.disconnect();
    agentWSClient.connect().catch((e) => console.warn("[AgentConfig] reconnect:", e));
  };

  const applyLayout = (mode: "free" | "arc" | "ring") => {
    setLayoutMode(mode);
    localStorage.setItem("jarvis_layout_mode", mode);
    const api = scene();
    if (!api || mode === "free") return;
    api.layoutWindows({ mode });
  };

  const applyScale = (scale: number) => {
    const s = Math.min(2.2, Math.max(0.75, scale));
    setTextScale(s);
    localStorage.setItem("jarvis_text_scale", String(s));
    scene()?.setTextScale(s);
  };

  const activeNav = NAV.find((n) => n.id === section)!;

  return (
    <div className="settings-shell" role="main" aria-label="Settings">
      <aside className="settings-sidebar">
        <div className="settings-sidebar-top">
          <button type="button" className="settings-back" onClick={onBack}>
            ← AR
          </button>
          <div className="settings-brand">
            <span className="settings-kicker">JARVIS</span>
            <h1>Settings</h1>
          </div>
        </div>

        <nav className="settings-nav" aria-label="Settings sections">
          {NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`settings-nav-item ${section === item.id ? "active" : ""}`}
              onClick={() => setSection(item.id)}
            >
              <span className="settings-nav-label">{item.label}</span>
              <span className="settings-nav-hint">{item.hint}</span>
            </button>
          ))}
        </nav>

        <div className="settings-sidebar-foot">
          <div className={`settings-status-dot ${connected ? "on" : ""}`} />
          <span>{connected ? "World online" : "World offline"}</span>
        </div>
      </aside>

      <div className="settings-main">
        <header className="settings-main-header">
          <h2>{activeNav.label}</h2>
          <p>{activeNav.hint}</p>
        </header>

        <div className="settings-main-body">
          {section === "voice" && (
            <>
              <section className="settings-block">
                <h3>Provider</h3>
                <p className="settings-help">
                  Who wakes when you press the center orb in AR.
                </p>
                <div className="settings-provider-grid">
                  {VOICE_PROVIDERS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`settings-provider-card ${
                        provider === p.id ? "active" : ""
                      }`}
                      onClick={() => onProviderChange(p.id)}
                    >
                      <strong>{p.label}</strong>
                      <span>{p.short}</span>
                      <em>{p.blurb}</em>
                    </button>
                  ))}
                </div>
              </section>

              <section className="settings-block">
                <h3>{def.label} credentials</h3>
                <p className="settings-help">
                  Save, then return to AR and press the orb.
                  {provider === "elevenlabs" &&
                    " Add client tools: render_html_file, layout_windows, announce, clear_windows."}
                  {provider === "livekit" &&
                    ' Token needs publish + subscribe; agents may send {type:"tool",name,args}.'}
                  {provider === "openai" &&
                    " Requires the Node backend (Realtime proxy)."}
                </p>
                {def.fields.map((field) => (
                  <div key={field.key} className="settings-field">
                    <label htmlFor={`voice-${provider}-${field.key}`}>
                      {field.label}
                    </label>
                    <input
                      id={`voice-${provider}-${field.key}`}
                      type={field.secret ? "password" : "text"}
                      autoComplete="off"
                      value={draft[field.key] ?? ""}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          [field.key]: e.target.value,
                        }))
                      }
                      placeholder={field.placeholder}
                    />
                  </div>
                ))}
                <button
                  type="button"
                  className="settings-primary"
                  onClick={saveCredentials}
                >
                  {savedFlash ? "Saved" : `Save ${def.label} credentials`}
                </button>
              </section>
            </>
          )}

          {section === "world" && (
            <>
              <section className="settings-block">
                <h3>Connection</h3>
                <p className="settings-help">
                  {connected ? "World WebSocket connected" : "World WebSocket disconnected"}
                  {liveEntity ? ` · you are ${liveEntity}` : ""}
                </p>
                <button
                  type="button"
                  className="settings-primary"
                  onClick={() => {
                    agentWSClient.disconnect();
                    agentWSClient.connect().catch(() => {});
                  }}
                >
                  Reconnect world WebSocket
                </button>
              </section>

              <section className="settings-block">
                <h3>Entities</h3>
                <div className="settings-field">
                  <label htmlFor="user-entity">Your entity id</label>
                  <input
                    id="user-entity"
                    value={entityId}
                    onChange={(e) => setEntityId(e.target.value)}
                    placeholder="auto-assigned if empty"
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor="agent-entity">Default agent entity id</label>
                  <input
                    id="agent-entity"
                    value={agentEntityId}
                    onChange={(e) => setAgentEntityId(e.target.value)}
                    placeholder="cursor-agent"
                  />
                </div>
                <button type="button" className="settings-primary" onClick={saveEntity}>
                  Save & reconnect
                </button>
              </section>
            </>
          )}

          {section === "display" && (
            <>
              <section className="settings-block">
                <h3>Panel layout</h3>
                <p className="settings-help">Applied when panels are open in AR.</p>
                <div className="settings-chip-row">
                  {(["free", "arc", "ring"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`settings-chip ${layoutMode === m ? "active" : ""}`}
                      onClick={() => applyLayout(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </section>

              <section className="settings-block">
                <h3>Text scale · {textScale.toFixed(2)}</h3>
                <input
                  type="range"
                  min={0.75}
                  max={2.2}
                  step={0.05}
                  value={textScale}
                  onChange={(e) => applyScale(Number(e.target.value))}
                />
              </section>
            </>
          )}

          {section === "tools" && (
            <section className="settings-block">
              <h3>Quick actions</h3>
              <p className="settings-help">
                Live only while the AR scene is mounted. Return to camera to use them.
              </p>
              <div className="settings-chip-row">
                <button
                  type="button"
                  className="settings-chip"
                  onClick={() => scene()?.announce("JARVIS ready")}
                >
                  Announce
                </button>
                <button
                  type="button"
                  className="settings-chip"
                  onClick={() => scene()?.clearWindows()}
                >
                  Clear panels
                </button>
                <button
                  type="button"
                  className="settings-chip"
                  onClick={() => scene()?.pulseWindows(2)}
                >
                  Pulse
                </button>
              </div>
            </section>
          )}
        </div>

        <footer className="settings-main-footer">
          <button type="button" className="settings-return" onClick={onBack}>
            Return to camera
          </button>
        </footer>
      </div>
    </div>
  );
}

export default AgentConfigPanel;
