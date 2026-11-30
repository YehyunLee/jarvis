import { useCallback, useEffect, useState, type ReactNode } from "react";
import { FiChevronLeft, FiChevronRight } from "react-icons/fi";
import { type ShellSectionId } from "../../lib/shell-sections";
import type {
  VoiceCredentials,
  VoiceProviderId,
} from "../../lib/voice-providers";
import { clearSpeechCaption, getUi, onUi, setUi } from "../../lib/hud-bus";
import { JarvisRail } from "./JarvisRail";
import { ChatPanel } from "./ChatPanel";
import { BrowserPage, onDesktopBrowser } from "./BrowserPage";
import { LogsPanel } from "./LogsPanel";
import { VisionDebugPanel } from "./VisionDebugPanel";
import { AgentConfigPanel } from "../agent-config/AgentConfigPanel";
import "./jarvis-shell.scss";
import { agentCaptionTag } from "../../lib/agent-soul";

export type JarvisShellProps = {
  children: ReactNode;
  cameraStream: MediaStream | null;
  provider: VoiceProviderId;
  credentials: VoiceCredentials;
  onProviderChange: (id: VoiceProviderId) => void;
  onCredentialsChange: (creds: VoiceCredentials) => void;
  section?: ShellSectionId;
  onSectionChange?: (id: ShellSectionId) => void;
  openSettingsRequest?: number;
};

/**
 * App shell: [ribbon] | [page]
 *
 * Home (HUD): ribbon can hide; arrow only exists here to bring it in.
 * Other tabs: ribbon is always in the layout; no arrow — full pages.
 */
export function JarvisShell({
  children,
  cameraStream,
  provider,
  credentials,
  onProviderChange,
  onCredentialsChange,
  section: controlled,
  onSectionChange,
  openSettingsRequest = 0,
}: JarvisShellProps) {
  // Page + ribbon are backend-owned (ui.page / ui.rail_open); we just render them
  const [ui, setUiState] = useState(getUi);
  useEffect(() => onUi(setUiState), []);
  const internal = ui.page as ShellSectionId;
  const homeRailOpen = ui.railOpen;
  const setHomeRailOpen = useCallback(
    (v: boolean | ((prev: boolean) => boolean)) => {
      const next = typeof v === "function" ? v(getUi().railOpen) : v;
      setUi({ railOpen: next });
    },
    []
  );
  const active = controlled ?? internal;
  const isHome = active === "ar";
  const railVisible = !isHome || homeRailOpen;

  const setActive = useCallback(
    (id: ShellSectionId) => {
      if (controlled === undefined) setUi({ page: id, ...(id === "ar" && { railOpen: false }) });
      onSectionChange?.(id);
    },
    [controlled, onSectionChange]
  );

  const goHome = useCallback(() => setActive("ar"), [setActive]);

  // the desktop app takes you to the browser when a web task starts, and home when you close it
  useEffect(() => onDesktopBrowser((show) => setActive(show ? "browser" : "ar")), [setActive]);

  useEffect(() => {
    if (openSettingsRequest > 0) setActive("settings");
  }, [openSettingsRequest, setActive]);

  // Caption / status is HUD-only — clear when leaving home
  useEffect(() => {
    if (!isHome) clearSpeechCaption();
  }, [isHome]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Chat / Vision / Settings own Esc via their HOME control — never
      // yank back to the HUD log stage after typing in Chat.
      if (!isHome) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      if (homeRailOpen) setHomeRailOpen(false);
      else setActive("chat");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [homeRailOpen, isHome, setActive]);

  return (
    <div
      className={`jarvis-shell${railVisible ? " rail-visible" : ""}${
        isHome ? " is-home" : " is-page"
      }`}
    >
      {/* Ribbon — layout column when visible; on home can collapse */}
      <div className={`jarvis-rail-slot${railVisible ? " is-open" : ""}`}>
        <JarvisRail
          active={active}
          onSelect={(id) => {
            setActive(id);
            if (id !== "ar") setHomeRailOpen(false);
          }}
        />
      </div>

      {/* Arrow only on HUD home — brings the ribbon in / hides it */}
      {isHome && (
        <button
          type="button"
          className={`jarvis-rail-arrow${homeRailOpen ? " is-open" : ""}`}
          aria-label={homeRailOpen ? "Hide menu ribbon" : "Show menu ribbon"}
          aria-expanded={homeRailOpen}
          title={homeRailOpen ? "Hide ribbon" : "Show ribbon"}
          onClick={() => setHomeRailOpen((v) => !v)}
        >
          {homeRailOpen ? (
            <FiChevronLeft aria-hidden />
          ) : (
            <FiChevronRight aria-hidden />
          )}
        </button>
      )}

      <main className="jarvis-page" data-page={active}>
        <div
          className={`jarvis-stage${isHome ? "" : " is-parked"}`}
          aria-hidden={!isHome}
        >
          {children}
        </div>

        {active === "chat" && (
          <div className="jarvis-page-view" aria-label="Chat">
            <ChatPanel onClose={goHome} />
          </div>
        )}

        {active === "browser" && (
          <div className="jarvis-page-view" aria-label="Browser">
            <BrowserPage onClose={goHome} />
          </div>
        )}

        {active === "logs" && (
          <div className="jarvis-page-view" aria-label="Logs">
            <LogsPanel onClose={goHome} />
          </div>
        )}

        {active === "vision" && (
          <div className="jarvis-page-view" aria-label="Vision">
            <div className="jarvis-vision-full">
              <header className="jarvis-vision-full-bar">
                <div>
                  <span className="jarvis-chat-kicker">{agentCaptionTag()}</span>
                  <h1>Vision</h1>
                </div>
                <button
                  type="button"
                  className="jarvis-chat-full-close"
                  onClick={goHome}
                >
                  HOME · Esc
                </button>
              </header>
              <VisionDebugPanel cameraStream={cameraStream} />
            </div>
          </div>
        )}

        {active === "settings" && (
          <div className="jarvis-page-view" aria-label="Settings">
            <AgentConfigPanel
              variant="tv"
              onBack={goHome}
              provider={provider}
              onProviderChange={onProviderChange}
              credentials={credentials}
              onCredentialsChange={onCredentialsChange}
            />
          </div>
        )}
      </main>
    </div>
  );
}
