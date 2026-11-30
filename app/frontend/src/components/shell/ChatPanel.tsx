import { useEffect, useMemo, useRef, useState } from "react";
import { FiHome, FiMessageSquare, FiPlus, FiSend } from "react-icons/fi";
import { useHudChannelLog } from "../../hooks/use-hud-panels";
import { useVoiceAgent } from "../../contexts/VoiceAgentContext";
import {
  createSession,
  ensureActiveSession,
  parseConversationLine,
  readSessions,
  titleFromText,
  writeActiveId,
  writeSessions,
  type ChatSession,
  type ChatSessionMessage,
} from "../../lib/chat-sessions";
import "./chat-panel.scss";
import { agentAddressName } from "../../lib/agent-soul";
import { stripVoiceCues } from "../../lib/hud-bus";
import { agentWSClient } from "../../lib/agent-ws-client";

export type ChatPanelProps = {
  onClose?: () => void;
  /** Narrow column (e.g. beside the browser): just the conversation, no chat list */
  compact?: boolean;
};

function formatTime(t: number) {
  try {
    return new Date(t).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

/**
 * Back-and-forth chat: You → Jarvis → You → …
 * Sidebar sessions | turn transcript | composer.
 */
export function ChatPanel({ onClose, compact = false }: ChatPanelProps) {
  const boot = useMemo(() => ensureActiveSession(), []);
  const [sessions, setSessions] = useState<ChatSession[]>(boot.sessions);
  const [activeId, setActiveId] = useState(boot.activeId);
  const [draft, setDraft] = useState("");
  const [sendHint, setSendHint] = useState<string | null>(null);
  const [awaitingReply, setAwaitingReply] = useState(false);
  const voiceLog = useHudChannelLog("voice", 200);
  const endRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const seenRef = useRef<Set<string>>(new Set());
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const { connected, connecting } = useVoiceAgent(); // voice status only — typed chat is its own channel

  const active = sessions.find((s) => s.id === activeId) ?? sessions[0];
  const messages = active?.messages ?? [];

  const patchActive = (
    fn: (s: ChatSession) => ChatSession,
    id = activeIdRef.current
  ) => {
    setSessions((prev) => {
      const next = prev.map((s) => (s.id === id ? fn(s) : s));
      writeSessions(next);
      return next;
    });
  };

  const appendMessage = (msg: ChatSessionMessage, id = activeIdRef.current) => {
    patchActive((s) => {
      const nextMsgs = [...s.messages, msg].slice(-300);
      const titled =
        s.title === "New chat" || s.title === "Live"
          ? titleFromText(
              nextMsgs.find((x) => x.role === "user")?.text || msg.text
            )
          : s.title;
      return {
        ...s,
        title: titled,
        preview: msg.text.slice(0, 72),
        updatedAt: Date.now(),
        messages: nextMsgs,
      };
    }, id);
  };

  const resizeInput = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  };

  const submitText = async () => {
    const text = draft.trim();
    if (!text || awaitingReply) return;
    setSendHint(null);
    const sessionId = activeIdRef.current;
    // the conversation so far, for the text model (oldest first)
    const history = messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-16)
      .map((m) => ({ role: m.role as "user" | "assistant", text: m.text }));

    const localId = `local_${Date.now()}`;
    seenRef.current.add(localId);
    appendMessage({ id: localId, t: Date.now(), role: "user", text }, sessionId);
    setDraft("");
    setAwaitingReply(true);
    requestAnimationFrame(() => {
      resizeInput();
      inputRef.current?.focus();
    });

    // Text channel → the text LLM directly; no voice session involved
    const r = await agentWSClient.textTurn(text, history);
    setAwaitingReply(false);
    if (r.ok && r.text) {
      const replyId = `text_${Date.now()}`;
      seenRef.current.add(replyId);
      appendMessage({ id: replyId, t: Date.now(), role: "assistant", text: r.text }, sessionId);
    } else {
      setSendHint(r.error || "No reply — try again");
    }
  };

  // Voice / agent dialogue → assistant (and spoken user) turns
  useEffect(() => {
    const sessionId = activeIdRef.current;
    const current =
      sessions.find((s) => s.id === sessionId)?.messages ?? messages;
    const fresh: ChatSessionMessage[] = [];

    for (const e of voiceLog) {
      if (seenRef.current.has(e.id)) continue;
      const parsed = parseConversationLine(e.text);
      if (!parsed) {
        seenRef.current.add(e.id);
        continue;
      }
      if (
        parsed.role === "user" &&
        current.some(
          (m) =>
            m.role === "user" &&
            m.text === parsed.text &&
            Math.abs(m.t - e.t) < 12000
        )
      ) {
        seenRef.current.add(e.id);
        continue;
      }
      seenRef.current.add(e.id);
      fresh.push({
        id: e.id,
        t: e.t,
        role: parsed.role,
        text: parsed.text,
      });
    }
    if (!fresh.length) return;

    if (fresh.some((m) => m.role === "assistant")) {
      setAwaitingReply(false);
    }

    patchActive((s) => {
      let nextMsgs = [...s.messages];
      for (const m of fresh) {
        const last = nextMsgs[nextMsgs.length - 1];
        if (
          last &&
          last.role === "assistant" &&
          m.role === "assistant" &&
          m.t - last.t < 2800
        ) {
          const merged = `${last.text} ${m.text}`.replace(/\s+/g, " ").trim();
          nextMsgs[nextMsgs.length - 1] = { ...last, text: merged, t: m.t };
        } else {
          nextMsgs.push(m);
        }
      }
      nextMsgs = nextMsgs.slice(-300);
      const last = nextMsgs[nextMsgs.length - 1];
      const titled =
        s.title === "New chat" || s.title === "Live"
          ? titleFromText(
              nextMsgs.find((x) => x.role === "user")?.text ||
                last?.text ||
                s.title
            )
          : s.title;
      return {
        ...s,
        title: titled,
        preview: last?.text?.slice(0, 72) || s.preview,
        updatedAt: Date.now(),
        messages: nextMsgs,
      };
    }, sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- voiceLog drives ingest
  }, [voiceLog]);

  // Assistant voice lines clear the waiting dots
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (last?.role === "assistant") setAwaitingReply(false);
  }, [messages]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, awaitingReply]);

  const selectSession = (id: string) => {
    setActiveId(id);
    writeActiveId(id);
    setAwaitingReply(false);
    setSendHint(null);
    const s = sessions.find((x) => x.id === id);
    seenRef.current = new Set((s?.messages ?? []).map((m) => m.id));
  };

  const newChat = () => {
    const s = createSession("New chat");
    const next = [s, ...readSessions()];
    writeSessions(next);
    writeActiveId(s.id);
    setSessions(next);
    setActiveId(s.id);
    setAwaitingReply(false);
    setSendHint(null);
    seenRef.current = new Set(voiceLog.map((e) => e.id));
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  return (
    <div
      className="jarvis-chat-layout"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          if (
            e.target instanceof HTMLTextAreaElement ||
            e.target instanceof HTMLInputElement
          ) {
            (e.target as HTMLElement).blur();
            return;
          }
          onClose?.();
        }
      }}
    >
      {!compact && <aside className="jarvis-chat-sidebar" aria-label="Chats">
        <div className="jarvis-chat-sidebar-top">
          <button type="button" className="jarvis-chat-new" onClick={newChat}>
            <FiPlus aria-hidden />
            New chat
          </button>
        </div>
        <nav className="jarvis-chat-sidebar-list">
          {sessions.map((s) => {
            const on = s.id === activeId;
            return (
              <button
                key={s.id}
                type="button"
                className={`jarvis-chat-sidebar-item${on ? " active" : ""}`}
                aria-current={on ? "page" : undefined}
                onClick={() => selectSession(s.id)}
              >
                <FiMessageSquare aria-hidden />
                <span className="jarvis-chat-sidebar-copy">
                  <strong>{s.title}</strong>
                  {s.preview ? <em>{s.preview}</em> : null}
                </span>
              </button>
            );
          })}
        </nav>
        {onClose && (
          <button
            type="button"
            className="jarvis-chat-sidebar-home"
            onClick={onClose}
          >
            <FiHome aria-hidden />
            Home
          </button>
        )}
      </aside>}

      <div className="jarvis-chat-main">
        <header className="jarvis-chat-screen-bar">
          <div className="jarvis-chat-screen-titles">
            <span className="jarvis-chat-kicker">Conversation</span>
            <h1>{active?.title || "Chat"}</h1>
          </div>
          <div
            className={`jarvis-chat-status${connected ? " is-live" : ""}`}
            title={connected ? "Voice session live — typed messages still go to the Text channel" : "Text channel — typed messages go straight to the language model"}
          >
            {connecting ? "Voice connecting…" : connected ? "Voice live" : "Text"}
          </div>
        </header>

        <div className="jarvis-chat-transcript" ref={listRef}>
          {messages.length === 0 && !awaitingReply ? (
            <div className="jarvis-chat-empty">
              <p>Message {agentAddressName()}</p>
              <span>Type below — replies show as a back-and-forth thread</span>
            </div>
          ) : (
            <>
              {messages.map((m) => (
                <article
                  key={m.id}
                  className={`jarvis-chat-turn jarvis-chat-turn--${m.role}`}
                >
                  <div
                    className="jarvis-chat-avatar"
                    aria-hidden
                    data-role={m.role}
                  >
                    {m.role === "user" ? "Y" : agentAddressName().charAt(0).toUpperCase()}
                  </div>
                  <div className="jarvis-chat-turn-body">
                    <div className="jarvis-chat-turn-meta">
                      <span className="jarvis-chat-turn-name">
                        {m.role === "user" ? "You" : agentAddressName()}
                      </span>
                      <time dateTime={new Date(m.t).toISOString()}>
                        {formatTime(m.t)}
                      </time>
                    </div>
                    <div className="jarvis-chat-turn-text">{m.role === "user" ? m.text : stripVoiceCues(m.text)}</div>
                  </div>
                </article>
              ))}

              {awaitingReply ? (
                <article className="jarvis-chat-turn jarvis-chat-turn--assistant is-waiting">
                  <div className="jarvis-chat-avatar" aria-hidden data-role="assistant">
                    {agentAddressName().charAt(0).toUpperCase()}
                  </div>
                  <div className="jarvis-chat-turn-body">
                    <div className="jarvis-chat-turn-meta">
                      <span className="jarvis-chat-turn-name">{agentAddressName()}</span>
                    </div>
                    <div className="jarvis-chat-typing" aria-label={`${agentAddressName()} is typing`}>
                      <span />
                      <span />
                      <span />
                    </div>
                  </div>
                </article>
              ) : null}
            </>
          )}
          <div ref={endRef} />
        </div>

        <form
          className="jarvis-chat-composer"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void submitText();
          }}
        >
          <div className="jarvis-chat-composer-inner">
            <textarea
              ref={inputRef}
              className="jarvis-chat-input"
              rows={1}
              value={draft}
              placeholder="Message Jarvis…"
              onChange={(e) => {
                setDraft(e.target.value);
                resizeInput();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.stopPropagation();
                  void submitText();
                }
              }}
            />
            <button
              type="submit"
              className="jarvis-chat-send"
              disabled={!draft.trim() || connecting}
              aria-label="Send message"
            >
              <FiSend aria-hidden />
            </button>
          </div>
          {sendHint ? (
            <div className="jarvis-chat-send-hint">{sendHint}</div>
          ) : (
            <div className="jarvis-chat-composer-hint">
              Enter to send · Shift+Enter for new line
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
