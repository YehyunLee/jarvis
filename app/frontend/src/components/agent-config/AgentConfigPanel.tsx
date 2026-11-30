/**
 * Smart-TV settings — full page of icon squares in a 5×8 grid.
 */

import { useEffect, useState, type ComponentType } from "react";
import {
  FiActivity,
  FiAperture,
  FiBox,
  FiCpu,
  FiCrosshair,
  FiDatabase,
  FiEye,
  FiGrid,
  FiHexagon,
  FiKey,
  FiLayers,
  FiMaximize2,
  FiMic,
  FiMonitor,
  FiRadio,
  FiRefreshCw,
  FiSettings,
  FiSlash,
  FiSpeaker,
  FiTarget,
  FiType,
  FiUser,
  FiWifi,
  FiX,
  FiZap,
} from "react-icons/fi";
import { agentWSClient } from "../../lib/agent-ws-client";
import { getUi, onUi, setUi } from "../../lib/hud-bus";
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

type IconCmp = ComponentType<{ className?: string }>;

type DetailId = "voice" | "world" | "display" | null;

type Tile = {
  id: string;
  label: string;
  Icon: IconCmp;
  /** dim empty/filler slots */
  filler?: boolean;
  active?: boolean;
  onSelect?: () => void;
};

const COLS = 5;
const ROWS = 8;
const SLOT_COUNT = COLS * ROWS;

export type AgentConfigPanelProps = {
  onBack: () => void;
  provider: VoiceProviderId;
  onProviderChange: (id: VoiceProviderId) => void;
  credentials: VoiceCredentials;
  onCredentialsChange: (creds: VoiceCredentials) => void;
  variant?: "tv" | "page";
};

export function AgentConfigPanel({
  onBack,
  provider,
  onProviderChange,
  credentials,
  onCredentialsChange,
}: AgentConfigPanelProps) {
  const def = getVoiceProviderDef(provider);
  const [detail, setDetail] = useState<DetailId>(null);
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
  // Display settings are backend-owned (ui.settings)
  const [uiSettings, setUiSettings] = useState(() => getUi().settings);
  useEffect(() => onUi((u) => setUiSettings(u.settings)), []);
  const textScale = uiSettings.textScale;
  const layoutMode = uiSettings.layoutMode;
  const [connected, setConnected] = useState(agentWSClient.isConnected());
  const [savedFlash, setSavedFlash] = useState(false);

  useEffect(() => {
    setDraft(credentials);
  }, [credentials, provider]);

  useEffect(() => {
    const id = setInterval(() => {
      setConnected(agentWSClient.isConnected());
    }, 800);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!detail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setDetail(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [detail]);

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
    agentWSClient
      .connect()
      .catch((e) => console.warn("[AgentConfig] reconnect:", e));
  };

  const applyLayout = (mode: "free" | "arc" | "ring") => {
    setUi({ settings: { layoutMode: mode } });
    const api = scene();
    if (!api || mode === "free") return;
    api.layoutWindows({ mode });
  };

  const applyScale = (scale: number) => {
    const s = Math.min(2.2, Math.max(0.75, scale));
    setUi({ settings: { textScale: s } });
    scene()?.setTextScale(s);
  };

  const tiles: Tile[] = (() => {
    const core: Tile[] = [
      {
        id: "voice",
        label: "Voice",
        Icon: FiMic,
        onSelect: () => setDetail("voice"),
      },
      {
        id: "keys",
        label: "Keys",
        Icon: FiKey,
        onSelect: () => setDetail("voice"),
      },
      ...VOICE_PROVIDERS.map((p) => ({
        id: `prov-${p.id}`,
        label: p.label,
        Icon: FiRadio as IconCmp,
        active: provider === p.id,
        onSelect: () => {
          onProviderChange(p.id);
          setDetail("voice");
        },
      })),
      {
        id: "world",
        label: "World",
        Icon: FiWifi,
        active: connected,
        onSelect: () => setDetail("world"),
      },
      {
        id: "reconnect",
        label: "Reconnect",
        Icon: FiRefreshCw,
        onSelect: () => {
          agentWSClient.disconnect();
          agentWSClient.connect().catch(() => {});
        },
      },
      {
        id: "entity",
        label: "Entity",
        Icon: FiUser,
        onSelect: () => setDetail("world"),
      },
      {
        id: "display",
        label: "Display",
        Icon: FiMonitor,
        onSelect: () => setDetail("display"),
      },
      {
        id: "layout-free",
        label: "Free",
        Icon: FiGrid,
        active: layoutMode === "free",
        onSelect: () => applyLayout("free"),
      },
      {
        id: "layout-arc",
        label: "Arc",
        Icon: FiAperture,
        active: layoutMode === "arc",
        onSelect: () => applyLayout("arc"),
      },
      {
        id: "layout-ring",
        label: "Ring",
        Icon: FiTarget,
        active: layoutMode === "ring",
        onSelect: () => applyLayout("ring"),
      },
      {
        id: "scale",
        label: "Scale",
        Icon: FiType,
        onSelect: () => setDetail("display"),
      },
      {
        id: "announce",
        label: "Announce",
        Icon: FiSpeaker,
        onSelect: () => scene()?.announce("JARVIS ready"),
      },
      {
        id: "clear",
        label: "Clear",
        Icon: FiSlash,
        onSelect: () => scene()?.clearWindows(),
      },
      {
        id: "pulse",
        label: "Pulse",
        Icon: FiActivity,
        onSelect: () => scene()?.pulseWindows(2),
      },
      {
        id: "layers",
        label: "Layers",
        Icon: FiLayers,
        onSelect: () => setDetail("display"),
      },
      {
        id: "cpu",
        label: "System",
        Icon: FiCpu,
        onSelect: () => setDetail("world"),
      },
      {
        id: "vision",
        label: "Vision",
        Icon: FiEye,
        onSelect: () => setDetail("display"),
      },
      {
        id: "aim",
        label: "Aim",
        Icon: FiCrosshair,
        onSelect: () => setDetail("display"),
      },
      {
        id: "box",
        label: "Panels",
        Icon: FiBox,
        onSelect: () => setDetail("display"),
      },
      {
        id: "hex",
        label: "Agents",
        Icon: FiHexagon,
        onSelect: () => setDetail("voice"),
      },
      {
        id: "db",
        label: "Data",
        Icon: FiDatabase,
        onSelect: () => setDetail("world"),
      },
      {
        id: "zap",
        label: "Tools",
        Icon: FiZap,
        onSelect: () => scene()?.announce("Tools ready"),
      },
      {
        id: "fullscreen",
        label: "Expand",
        Icon: FiMaximize2,
        onSelect: () => setDetail("display"),
      },
      {
        id: "settings",
        label: "More",
        Icon: FiSettings,
        onSelect: () => setDetail("voice"),
      },
      {
        id: "exit",
        label: "Exit",
        Icon: FiX,
        onSelect: onBack,
      },
    ];

    const out = [...core];
    let i = 0;
    while (out.length < SLOT_COUNT) {
      out.push({
        id: `fill-${i}`,
        label: "",
        Icon: FiHexagon,
        filler: true,
      });
      i += 1;
    }
    return out.slice(0, SLOT_COUNT);
  })();

  return (
    <div className="settings-shell settings-shell--tv" role="main" aria-label="Settings">
      <div
        className="settings-icon-grid"
        style={{
          gridTemplateColumns: `repeat(${COLS}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${ROWS}, minmax(0, 1fr))`,
        }}
        aria-label="Settings icons 5 by 8"
      >
        {tiles.map((tile) => {
          const Icon = tile.Icon;
          if (tile.filler) {
            return (
              <div
                key={tile.id}
                className="settings-icon-tile settings-icon-tile--filler"
                aria-hidden
              >
                <span className="settings-icon-square">
                  <Icon />
                </span>
              </div>
            );
          }
          return (
            <button
              key={tile.id}
              type="button"
              className={`settings-icon-tile${tile.active ? " active" : ""}`}
              onClick={() => tile.onSelect?.()}
              title={tile.label}
            >
              <span className="settings-icon-square">
                <Icon />
              </span>
              <span className="settings-icon-label">{tile.label}</span>
            </button>
          );
        })}
      </div>

      {detail && (
        <div className="settings-detail" role="dialog" aria-modal="true">
          <div className="settings-detail-card">
            <header className="settings-detail-head">
              <h2>
                {detail === "voice" && "Voice agent"}
                {detail === "world" && "World"}
                {detail === "display" && "Display"}
              </h2>
              <button
                type="button"
                className="settings-detail-close"
                onClick={() => setDetail(null)}
              >
                CLOSE
              </button>
            </header>

            <div className="settings-detail-body">
              {detail === "voice" && (
                <>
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
                      </button>
                    ))}
                  </div>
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
                    {savedFlash ? "Saved" : `Save ${def.label}`}
                  </button>
                </>
              )}

              {detail === "world" && (
                <>
                  <p className="settings-help settings-help-status">
                    <span
                      className={`settings-status-dot ${connected ? "on" : ""}`}
                    />
                    {connected ? "World online" : "World offline"}
                  </p>
                  <button
                    type="button"
                    className="settings-primary"
                    onClick={() => {
                      agentWSClient.disconnect();
                      agentWSClient.connect().catch(() => {});
                    }}
                  >
                    Reconnect
                  </button>
                  <div className="settings-field">
                    <label htmlFor="user-entity">Your entity id</label>
                    <input
                      id="user-entity"
                      value={entityId}
                      onChange={(e) => setEntityId(e.target.value)}
                      placeholder="auto if empty"
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor="agent-entity">Agent entity id</label>
                    <input
                      id="agent-entity"
                      value={agentEntityId}
                      onChange={(e) => setAgentEntityId(e.target.value)}
                      placeholder="cursor-agent"
                    />
                  </div>
                  <button
                    type="button"
                    className="settings-primary"
                    onClick={saveEntity}
                  >
                    Save & reconnect
                  </button>
                </>
              )}

              {detail === "display" && (
                <>
                  <p className="settings-help">Panel layout</p>
                  <div className="settings-chip-row">
                    {(["free", "arc", "ring"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`settings-chip ${
                          layoutMode === m ? "active" : ""
                        }`}
                        onClick={() => applyLayout(m)}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                  <p className="settings-help">
                    Text scale · {textScale.toFixed(2)}
                  </p>
                  <input
                    type="range"
                    min={0.75}
                    max={2.2}
                    step={0.05}
                    value={textScale}
                    onChange={(e) => applyScale(Number(e.target.value))}
                  />
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AgentConfigPanel;
