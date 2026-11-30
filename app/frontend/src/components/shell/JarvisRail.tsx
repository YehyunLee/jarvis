import {
  FiCpu,
  FiEye,
  FiGlobe,
  FiMessageSquare,
  FiSettings,
  FiTerminal,
} from "react-icons/fi";
import type { IconType } from "react-icons";
import {
  SHELL_SECTIONS,
  type ShellSectionId,
} from "../../lib/shell-sections";

const ICONS: Record<ShellSectionId, IconType> = {
  ar: FiCpu,
  chat: FiMessageSquare,
  browser: FiGlobe,
  logs: FiTerminal,
  vision: FiEye,
  settings: FiSettings,
};

export type JarvisRailProps = {
  active: ShellSectionId;
  onSelect: (id: ShellSectionId) => void;
};

export function JarvisRail({ active, onSelect }: JarvisRailProps) {
  return (
    <nav className="jarvis-rail" aria-label="Sections">
      <div className="jarvis-rail-brand" aria-hidden>
        J
      </div>
      {SHELL_SECTIONS.filter((s) => !s.available || s.available()).map((section) => {
        const Icon = ICONS[section.id];
        const isActive = section.id === active;
        return (
          <button
            key={section.id}
            type="button"
            className={`jarvis-rail-btn${isActive ? " active" : ""}`}
            aria-label={section.label}
            aria-current={isActive ? "true" : undefined}
            title={`${section.label} — ${section.hint}`}
            onClick={() => onSelect(section.id)}
          >
            <Icon aria-hidden />
          </button>
        );
      })}
      <div className="jarvis-rail-spacer" />
      <div className="jarvis-rail-hint" aria-hidden>
        Esc · home
      </div>
    </nav>
  );
}
