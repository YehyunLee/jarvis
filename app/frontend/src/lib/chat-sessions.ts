/**
 * Local chat sessions for the Chat page sidebar.
 */

export type ChatBubbleRole = "user" | "assistant";

export type ChatSessionMessage = {
  id: string;
  t: number;
  role: ChatBubbleRole;
  text: string;
};

export type ChatSession = {
  id: string;
  title: string;
  preview: string;
  updatedAt: number;
  messages: ChatSessionMessage[];
};

const STORAGE_KEY = "jarvis_chat_sessions_v3";
const ACTIVE_KEY = "jarvis_chat_active_v3";

function uid() {
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function readSessions(): ChatSession[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ChatSession[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeSessions(sessions: ChatSession[]) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions.slice(0, 40)));
}

export function readActiveId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function writeActiveId(id: string) {
  localStorage.setItem(ACTIVE_KEY, id);
}

export function createSession(title = "New chat"): ChatSession {
  return {
    id: uid(),
    title,
    preview: "",
    updatedAt: Date.now(),
    messages: [],
  };
}

export function ensureActiveSession(): {
  sessions: ChatSession[];
  activeId: string;
} {
  let sessions = readSessions();
  let activeId = readActiveId();
  if (!sessions.length) {
    const s = createSession("New chat");
    sessions = [s];
    writeSessions(sessions);
    writeActiveId(s.id);
    return { sessions, activeId: s.id };
  }
  if (!activeId || !sessions.some((s) => s.id === activeId)) {
    activeId = sessions[0].id;
    writeActiveId(activeId);
  }
  return { sessions, activeId };
}

export function titleFromText(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return "New chat";
  return t.length > 42 ? `${t.slice(0, 42)}…` : t;
}

/** Only real dialogue lines become chat bubbles. */
export function parseConversationLine(
  raw: string
): { role: ChatBubbleRole; text: string } | null {
  const line = raw.trim();
  if (!line) return null;

  const you = line.match(/^YOU\s*·\s*(.+)$/i);
  if (you?.[1]?.trim()) {
    return { role: "user", text: you[1].trim() };
  }

  const named = line.match(/^([A-Z][A-Z0-9 _-]{0,24})\s*·\s*(.+)$/);
  if (named) {
    const tag = named[1].trim().toUpperCase();
    const body = named[2].trim();
    if (!body || body === "…" || body === "...") return null;
    if (tag === "YOU") return { role: "user", text: body };
    // Drop detection / system tags — not conversation
    if (
      /^(EDGE|WAKE|VOICE|MODE|KEYS|LAYOUT|BOXES|SENSOR|WS|ERR|READY|TRACK|FACE|HAND|YOLO|POSE|HUD|AGENT|TEXT FAIL|BOOT)/.test(
        tag
      )
    ) {
      return null;
    }
    return { role: "assistant", text: body };
  }

  return null;
}
