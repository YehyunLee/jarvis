/**
 * Shell sections — rail icons open overlay apps.
 * Main screen is always the AR HUD stage; these never replace it.
 */

export type ShellSectionId = "ar" | "chat" | "browser" | "logs" | "vision" | "settings";

export type ShellSection = {
  id: ShellSectionId;
  label: string;
  /** Short hint shown in tooltips */
  hint: string;
  /** Whether selecting this opens the side panel */
  hasPanel: boolean;
  /** Full-screen smart-TV cover (settings) — not a side dock */
  fullscreen?: boolean;
  /** Only where it can work (the browser needs the desktop app) */
  available?: () => boolean;
};

export const SHELL_SECTIONS: ShellSection[] = [
  {
    id: "ar",
    label: "AR",
    hint: "Immersive HUD",
    hasPanel: false,
  },
  {
    id: "chat",
    label: "Chat",
    hint: "Conversation",
    hasPanel: false,
    fullscreen: true,
  },
  {
    id: "browser",
    label: "Browser",
    hint: "Web pages you and the agent browse",
    hasPanel: false,
    fullscreen: true,
    available: () => typeof window !== "undefined" && !!(window as any).mekkanaDesktop?.browser,
  },
  {
    id: "logs",
    label: "Logs",
    hint: "Agent / voice / system",
    hasPanel: false,
    fullscreen: true,
  },
  {
    id: "vision",
    label: "Vision",
    hint: "Debug detections",
    // Full main pane like Chat — never a side dock next to Chat
    hasPanel: false,
    fullscreen: true,
  },
  {
    id: "settings",
    label: "Settings",
    hint: "Providers & keys",
    hasPanel: false,
    fullscreen: true,
  },
];

export function sectionById(id: ShellSectionId): ShellSection {
  return SHELL_SECTIONS.find((s) => s.id === id) ?? SHELL_SECTIONS[0];
}
