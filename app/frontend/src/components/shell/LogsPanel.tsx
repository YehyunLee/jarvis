import { useEffect, useRef, useState } from "react";
import { FiHome } from "react-icons/fi";
import { useHudChannelLog } from "../../hooks/use-hud-panels";
import type { HudLogChannel, HudLogEntry } from "../../lib/hud-bus";
import "./logs-panel.scss";
import { agentCaptionTag } from "../../lib/agent-soul";

export type LogsPanelProps = {
  onClose?: () => void;
};

const CHANNELS: { id: HudLogChannel; label: string }[] = [
  { id: "agent", label: "Agent" },
  { id: "voice", label: "Voice" },
  { id: "emotion", label: "Emotion" },
  { id: "tone", label: "Tone" },
];

function LogStream({
  title,
  entries,
  emptyHint,
}: {
  title: string;
  entries: HudLogEntry[];
  emptyHint: string;
}) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [entries.length]);

  return (
    <div className="jarvis-logs-stream" aria-label={title}>
      {entries.length === 0 ? (
        <div className="jarvis-logs-empty">{emptyHint}</div>
      ) : (
        entries.map((e) => (
          <div key={e.id} className={`jarvis-logs-line level-${e.level}`}>
            <span className="jarvis-logs-ts">
              {new Date(e.t).toLocaleTimeString(undefined, {
                hour12: false,
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </span>
            <span className="jarvis-logs-channel">{e.channel}</span>
            <span className="jarvis-logs-text">{e.text}</span>
          </div>
        ))
      )}
      <div ref={endRef} />
    </div>
  );
}

/**
 * System / evidence logs — separate from Chat conversation.
 */
export function LogsPanel({ onClose }: LogsPanelProps) {
  const [channel, setChannel] = useState<HudLogChannel | "all">("all");
  const agent = useHudChannelLog("agent", 200);
  const voice = useHudChannelLog("voice", 200);
  const emotion = useHudChannelLog("emotion", 120);
  const tone = useHudChannelLog("tone", 120);

  const entries =
    channel === "all"
      ? [...agent, ...voice, ...emotion, ...tone].sort((a, b) => a.t - b.t).slice(-400)
      : channel === "agent"
        ? agent
        : channel === "voice"
          ? voice
          : channel === "emotion"
            ? emotion
            : tone;

  const empty =
    channel === "all"
      ? "No log lines yet"
      : `No ${channel} lines yet`;

  return (
    <div
      className="jarvis-logs-layout"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose?.();
        }
      }}
    >
      <header className="jarvis-logs-bar">
        <div className="jarvis-logs-titles">
          <span className="jarvis-chat-kicker">{agentCaptionTag()}</span>
          <h1>Logs</h1>
        </div>
        <nav className="jarvis-logs-tabs" aria-label="Log channels">
          <button
            type="button"
            className={channel === "all" ? "active" : ""}
            onClick={() => setChannel("all")}
          >
            All
          </button>
          {CHANNELS.map((c) => (
            <button
              key={c.id}
              type="button"
              className={channel === c.id ? "active" : ""}
              onClick={() => setChannel(c.id)}
            >
              {c.label}
            </button>
          ))}
        </nav>
        {onClose && (
          <button type="button" className="jarvis-logs-home" onClick={onClose}>
            <FiHome aria-hidden />
            Home
          </button>
        )}
      </header>

      <LogStream title="Logs" entries={entries} emptyHint={empty} />
    </div>
  );
}
