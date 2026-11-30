/**
 * Settings — laid out like Chrome's: search at the top, sections on the left,
 * one scrolling page of cards on the right. Display settings are backend-owned
 * (ui.settings); voice keys go to credentials; browser settings to the desktop app.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FiGlobe, FiInfo, FiLayers, FiRadio, FiMic, FiMonitor, FiSearch, FiWifi, FiX } from "react-icons/fi";
import type { IconType } from "react-icons";
import { agentWSClient } from "../../lib/agent-ws-client";
import { getUi, onUi, setUi } from "../../lib/hud-bus";
import { VOICE_PROVIDERS, getVoiceProviderDef, type VoiceCredentials, type VoiceProviderId } from "../../lib/voice-providers";
import type { JarvisSceneAPI } from "../ar-scene/ARScene";
import { agentAddressName, agentCaptionTag, getActiveAgentSoul } from "../../lib/agent-soul";
import { BrowserSettings, browserSettingsAvailable } from "./BrowserSettings";
import "./agent-config.scss";

function scene(): JarvisSceneAPI | undefined {
  return (window as any).jarvisScene as JarvisSceneAPI | undefined;
}

export type AgentConfigPanelProps = {
  onBack: () => void;
  provider: VoiceProviderId;
  onProviderChange: (id: VoiceProviderId) => void;
  credentials: VoiceCredentials;
  onCredentialsChange: (creds: VoiceCredentials) => void;
  variant?: "tv" | "page";
};

type SectionId = "channels" | "voice" | "connection" | "display" | "panels" | "browser" | "about";

/** One setting: a title, a line of explanation, and its control */
function Row({ title, desc, children, q }: { title: string; desc?: string; children?: ReactNode; q: string }) {
  if (q && !`${title} ${desc || ""}`.toLowerCase().includes(q)) return null;
  return (
    <div className="cs-row">
      <div className="cs-row-text">
        <div className="cs-row-title">{title}</div>
        {desc && <div className="cs-row-desc">{desc}</div>}
      </div>
      {children && <div className="cs-row-control">{children}</div>}
    </div>
  );
}

export function AgentConfigPanel({ onBack, provider, onProviderChange, credentials, onCredentialsChange }: AgentConfigPanelProps) {
  const def = getVoiceProviderDef(provider);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const [active, setActive] = useState<SectionId>("channels");
  const scroller = useRef<HTMLDivElement>(null);
  const refs = useRef<Partial<Record<SectionId, HTMLElement | null>>>({});

  const [entityId, setEntityId] = useState(() => (typeof localStorage !== "undefined" ? localStorage.getItem("jarvis_user_entity_id") || "" : ""));
  const [agentEntityId, setAgentEntityId] = useState(() =>
    typeof localStorage !== "undefined" ? localStorage.getItem("jarvis_agent_entity_id") || "gemini-live" : "gemini-live"
  );
  const [draft, setDraft] = useState<VoiceCredentials>(credentials);
  const [uiSettings, setUiSettings] = useState(() => getUi().settings);
  // The Agent's channels (Vision · Voice · Text) — switches live in the backend's site settings
  const [channels, setChannels] = useState<Record<string, unknown>>({});
  useEffect(() => agentWSClient.onSite((site) => setChannels({ ...((site.ui.settings as Record<string, unknown>) || {}) })), []);
  const setChannel = (key: string, on: boolean) => {
    setChannels((c) => ({ ...c, [key]: on }));
    agentWSClient.sendUiPatch({ settings: { [key]: on } });
  };
  useEffect(() => onUi((u) => setUiSettings(u.settings)), []);
  const { textScale, layoutMode } = uiSettings;
  const [connected, setConnected] = useState(agentWSClient.isConnected());
  const [savedFlash, setSavedFlash] = useState(false);

  useEffect(() => setDraft(credentials), [credentials, provider]);
  useEffect(() => {
    const id = setInterval(() => setConnected(agentWSClient.isConnected()), 800);
    return () => clearInterval(id);
  }, []);
  // Esc: clear the search first, then leave settings
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (query) setQuery("");
      else onBack();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [query, onBack]);

  const saveCredentials = () => {
    onCredentialsChange(draft);
    setSavedFlash(true);
    window.setTimeout(() => setSavedFlash(false), 1200);
  };
  const reconnect = () => {
    agentWSClient.disconnect();
    agentWSClient.connect().catch(() => {});
  };
  const saveEntity = () => {
    const id = entityId.trim();
    if (id) localStorage.setItem("jarvis_user_entity_id", id);
    else localStorage.removeItem("jarvis_user_entity_id");
    localStorage.setItem("jarvis_agent_entity_id", agentEntityId.trim() || "cursor-agent");
    reconnect();
  };
  const applyLayout = (mode: "free" | "arc" | "ring") => {
    setUi({ settings: { layoutMode: mode } });
    const api = scene();
    if (api && mode !== "free") api.layoutWindows({ mode });
  };
  const applyScale = (s: number) => {
    const v = Math.min(2.2, Math.max(0.75, s));
    setUi({ settings: { textScale: v } });
    scene()?.setTextScale(v);
  };

  const soul = getActiveAgentSoul();
  const name = agentAddressName();

  const sections = useMemo(() => {
    const list: { id: SectionId; label: string; Icon: IconType }[] = [
      { id: "channels", label: "Channels", Icon: FiRadio },
      { id: "voice", label: "Voice & keys", Icon: FiMic },
      { id: "connection", label: "Connection", Icon: FiWifi },
      { id: "display", label: "Display", Icon: FiMonitor },
      { id: "panels", label: "Panels", Icon: FiLayers },
    ];
    if (browserSettingsAvailable()) list.push({ id: "browser", label: "Browser", Icon: FiGlobe });
    list.push({ id: "about", label: `About ${name}`, Icon: FiInfo });
    return list;
  }, [name]);

  // highlight the section being read as the page scrolls (Chrome does this)
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const top = el.getBoundingClientRect().top;
      let cur: SectionId = sections[0].id;
      for (const s of sections) {
        const r = refs.current[s.id]?.getBoundingClientRect();
        if (r && r.top - top <= 80) cur = s.id;
      }
      setActive(cur);
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, [sections]);

  const go = (id: SectionId) => {
    setActive(id);
    refs.current[id]?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const section = (id: SectionId, title: string, children: ReactNode) => (
    <section
      ref={(r) => {
        refs.current[id] = r;
      }}
      className="cs-section"
      data-section={id}
    >
      <h2 className="cs-section-title">{title}</h2>
      <div className="cs-card">{children}</div>
    </section>
  );

  const browserMatches = !q || "browser home page search engine bookmarks profile google account sign in clear data".includes(q);

  return (
    <div className="cs-shell" role="main" aria-label="Settings">
      <header className="cs-top">
        <div className="cs-brand">Settings</div>
        <label className="cs-search">
          <FiSearch aria-hidden />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search settings" spellCheck={false} />
          {query && (
            <button type="button" aria-label="Clear search" onClick={() => setQuery("")}>
              <FiX aria-hidden />
            </button>
          )}
        </label>
        <button type="button" className="cs-close" onClick={onBack} title="Back to the HUD (Esc)">
          Done
        </button>
      </header>

      <div className="cs-body">
        <nav className="cs-nav" aria-label="Settings sections">
          {sections.map(({ id, label, Icon }) => (
            <button key={id} type="button" className={`cs-nav-item${active === id && !q ? " active" : ""}`} onClick={() => go(id)}>
              <Icon aria-hidden />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <div className="cs-main" ref={scroller}>
          <div className="cs-column">
            {section(
              "channels",
              "Channels",
              <>
                <Row q={q} title="Voice" desc={`Talk with ${name} out loud — wake word, look-to-talk and live voice. Off: nothing starts a voice session.`}>
                  <div className="cs-seg">
                    {[true, false].map((on) => (
                      <button key={String(on)} type="button" className={(channels.voice_channel !== false) === on ? "on" : ""} onClick={() => setChannel("voice_channel", on)}>
                        {on ? "On" : "Off"}
                      </button>
                    ))}
                  </div>
                </Row>
                <Row q={q} title="Vision" desc={`What ${name} sees — faces, who's here, person cards. Off: camera frames stop at the backend; she can't see.`}>
                  <div className="cs-seg">
                    {[true, false].map((on) => (
                      <button key={String(on)} type="button" className={(channels.vision_channel !== false) === on ? "on" : ""} onClick={() => setChannel("vision_channel", on)}>
                        {on ? "On" : "Off"}
                      </button>
                    ))}
                  </div>
                </Row>
                <Row q={q} title="Text" desc={`Typed chat with ${name} — goes straight to the language model (Infra: text_chat), no voice session needed.`}>
                  <div className="cs-seg">
                    {[true, false].map((on) => (
                      <button key={String(on)} type="button" className={(channels.text_channel !== false) === on ? "on" : ""} onClick={() => setChannel("text_channel", on)}>
                        {on ? "On" : "Off"}
                      </button>
                    ))}
                  </div>
                </Row>
              </>
            )}
            {section(
              "voice",
              "Voice & keys",
              <>
                <Row q={q} title="Voice provider" desc={`Which service ${name} speaks and listens through`}>
                  <div className="cs-seg">
                    {VOICE_PROVIDERS.map((p) => (
                      <button key={p.id} type="button" className={provider === p.id ? "on" : ""} onClick={() => onProviderChange(p.id)} title={p.short}>
                        {p.label}
                      </button>
                    ))}
                  </div>
                </Row>
                {def.fields.map((field) => (
                  <Row key={field.key} q={q} title={field.label} desc={`${def.label} · stored on this machine`}>
                    <input
                      className="cs-input"
                      type={field.secret ? "password" : "text"}
                      autoComplete="off"
                      value={draft[field.key] ?? ""}
                      onChange={(e) => setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      placeholder={field.placeholder}
                    />
                  </Row>
                ))}
                <Row q={q} title={`Save ${def.label} keys`}>
                  <button type="button" className="cs-btn cs-btn--primary" onClick={saveCredentials}>
                    {savedFlash ? "Saved" : "Save"}
                  </button>
                </Row>
              </>
            )}

            {section(
              "connection",
              "Connection",
              <>
                <Row q={q} title="Status" desc={connected ? "Connected to the backend" : "Not connected to the backend"}>
                  <span className={`cs-dot${connected ? " on" : ""}`} />
                  <button type="button" className="cs-btn" onClick={reconnect}>
                    Reconnect
                  </button>
                </Row>
                <Row q={q} title="Your entity id" desc="Leave empty to get one automatically">
                  <input className="cs-input" value={entityId} onChange={(e) => setEntityId(e.target.value)} placeholder="auto" />
                </Row>
                <Row q={q} title="Agent entity id">
                  <input className="cs-input" value={agentEntityId} onChange={(e) => setAgentEntityId(e.target.value)} placeholder="cursor-agent" />
                </Row>
                <Row q={q} title="Save entity ids" desc="Reconnects with the new ids">
                  <button type="button" className="cs-btn" onClick={saveEntity}>
                    Save & reconnect
                  </button>
                </Row>
              </>
            )}

            {section(
              "display",
              "Display",
              <>
                <Row q={q} title="Panel layout" desc="How panels arrange around you">
                  <div className="cs-seg">
                    {(["free", "arc", "ring"] as const).map((m) => (
                      <button key={m} type="button" className={layoutMode === m ? "on" : ""} onClick={() => applyLayout(m)}>
                        {m[0].toUpperCase() + m.slice(1)}
                      </button>
                    ))}
                  </div>
                </Row>
                <Row q={q} title="Text size" desc={`${Math.round(textScale * 100)}%`}>
                  <input className="cs-range" type="range" min={0.75} max={2.2} step={0.05} value={textScale} onChange={(e) => applyScale(Number(e.target.value))} />
                </Row>
              </>
            )}

            {section(
              "panels",
              "Panels",
              <>
                <Row q={q} title="Announce" desc="Show a ready message on the HUD">
                  <button type="button" className="cs-btn" onClick={() => scene()?.announce(`${agentCaptionTag()} ready`)}>
                    Announce
                  </button>
                </Row>
                <Row q={q} title="Pulse panels" desc="Briefly highlight every open panel">
                  <button type="button" className="cs-btn" onClick={() => scene()?.pulseWindows(2)}>
                    Pulse
                  </button>
                </Row>
                <Row q={q} title="Close all panels" desc="Removes every panel from the HUD">
                  <button type="button" className="cs-btn cs-btn--danger" onClick={() => scene()?.clearWindows()}>
                    Close all
                  </button>
                </Row>
              </>
            )}

            {browserSettingsAvailable() &&
              browserMatches &&
              section(
                "browser",
                "Browser",
                <div className="cs-legacy">
                  <BrowserSettings />
                </div>
              )}

            {section(
              "about",
              `About ${name}`,
              <>
                <Row q={q} title={soul.full_name || soul.name} desc={soul.tagline || undefined} />
                <Row
                  q={q}
                  title="Agent file"
                  desc={`Name, personality and how ${name} talks come from the active agent (agents/index.json → ${soul.id}). Edit that file to change them.`}
                />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default AgentConfigPanel;
