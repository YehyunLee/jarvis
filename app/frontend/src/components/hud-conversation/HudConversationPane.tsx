import { useEffect, useMemo, useRef } from "react";
import type { HudLogEntry } from "../../lib/hud-bus";
import { parseConversationLine } from "../../lib/chat-sessions";
import "./hud-conversation.scss";
import { agentAddressName } from "../../lib/agent-soul";
import { stripVoiceCues } from "../../lib/hud-bus";

export type HudConversationPaneProps = {
  entries: HudLogEntry[];
  emptyHint?: string;
};

type Turn = {
  id: string;
  role: "user" | "assistant";
  text: string;
};

/**
 * HUD voice panel as You ↔ Jarvis bubbles — not a terminal log.
 */
export function HudConversationPane({
  entries,
  emptyHint = "Say Hi Jarvis…",
}: HudConversationPaneProps) {
  const endRef = useRef<HTMLDivElement>(null);

  const turns = useMemo(() => {
    const out: Turn[] = [];
    for (const e of entries) {
      const parsed = parseConversationLine(e.text);
      if (!parsed) continue;
      const last = out[out.length - 1];
      if (
        last &&
        last.role === "assistant" &&
        parsed.role === "assistant" &&
        last.text !== parsed.text
      ) {
        // Merge rapid assistant fragments
        last.text = `${last.text} ${parsed.text}`.replace(/\s+/g, " ").trim();
        last.id = e.id;
        continue;
      }
      if (last && last.role === parsed.role && last.text === parsed.text) {
        continue;
      }
      out.push({ id: e.id, role: parsed.role, text: parsed.text });
    }
    return out.slice(-24);
  }, [entries]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [turns.length, turns[turns.length - 1]?.text]);

  return (
    <div className="hud-conversation" aria-label="Chat">
      <div className="hud-conversation-title">CHAT</div>
      <div className="hud-conversation-scroll">
        {turns.length === 0 ? (
          <div className="hud-conversation-empty">{emptyHint}</div>
        ) : (
          turns.map((t) => (
            <div
              key={t.id}
              className={`hud-conversation-row hud-conversation-row--${t.role}`}
            >
              <div className="hud-conversation-bubble">
                <span className="hud-conversation-who">
                  {t.role === "user" ? "You" : agentAddressName()}
                </span>
                <span className="hud-conversation-text">{t.role === "user" ? t.text : stripVoiceCues(t.text)}</span>
              </div>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
}
