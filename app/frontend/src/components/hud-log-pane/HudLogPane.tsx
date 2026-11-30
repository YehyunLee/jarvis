import { useEffect, useRef } from "react";
import type { HudLogEntry } from "../../lib/hud-bus";
import "./hud-log-pane.scss";

export type HudLogPaneProps = {
  title: string;
  channelClass: string;
  entries: HudLogEntry[];
  emptyHint?: string;
};

export function HudLogPane({
  title,
  channelClass,
  entries,
  emptyHint = "waiting…",
}: HudLogPaneProps) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = endRef.current;
    if (!el) return;
    const scroller = el.parentElement;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [entries.length]);

  return (
    <div className={`hud-log-pane ${channelClass}`} aria-label={title}>
      <div className="hud-log-pane-title">{title}</div>
      <div className="hud-log-pane-scroll">
        {entries.length === 0 ? (
          <div className="dim">{emptyHint}</div>
        ) : (
          entries.map((e) => (
            <div key={e.id} className={`line ${e.level}`}>
              <span className="ts">
                {new Date(e.t).toLocaleTimeString(undefined, {
                  hour12: false,
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>{" "}
              {e.text}
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
}
