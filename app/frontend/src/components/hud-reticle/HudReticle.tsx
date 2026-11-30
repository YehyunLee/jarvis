/**
 * AI focus crosshair — not user-draggable.
 * Position follows hud-bus focus (vision face lock or agent set_hud focus_x/y).
 */

import { useEffect, useRef, useState } from "react";
import { useHudFocus } from "../../hooks/use-hud-panels";
import "./hud-reticle.scss";

export type HudReticleProps = {
  locked?: boolean;
};

export function HudReticle({ locked = false }: HudReticleProps) {
  const focus = useHudFocus();
  const [draw, setDraw] = useState({ x: focus.x, y: focus.y });
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const targetRef = useRef({ x: focus.x, y: focus.y });

  useEffect(() => {
    targetRef.current = { x: focus.x, y: focus.y };
  }, [focus.x, focus.y]);

  // Smooth chase so the reticle glides to whatever the AI is focusing
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const cur = drawRef.current;
      const tgt = targetRef.current;
      const nx = cur.x + (tgt.x - cur.x) * 0.42;
      const ny = cur.y + (tgt.y - cur.y) * 0.42;
      if (Math.abs(nx - cur.x) > 0.02 || Math.abs(ny - cur.y) > 0.02) {
        const next = { x: nx, y: ny };
        drawRef.current = next;
        setDraw(next);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div
      className={`hud-reticle-focus ${locked ? "lock" : ""} ${
        focus.source !== "idle" ? "tracking" : ""
      }`}
      style={{ left: `${draw.x}%`, top: `${draw.y}%` }}
      aria-label={`AI focus ${focus.label}`}
      aria-live="polite"
    >
      <div className="hud-reticle-label">{focus.label || "Face"}</div>

      <div
        className={`jarvis-hud-reticle ${locked ? "lock" : ""}`}
        aria-hidden
      >
        <svg viewBox="0 0 132 132">
          <circle
            className="spin"
            cx="66"
            cy="66"
            r="60"
            fill="none"
            stroke="#00fff7"
            strokeWidth="0.55"
            strokeDasharray="1 7"
            opacity="0.35"
          />
          <circle
            className="spin-med"
            cx="66"
            cy="66"
            r="50"
            fill="none"
            stroke="#00fff7"
            strokeWidth="0.8"
            strokeDasharray="14 8 2 8"
            opacity="0.4"
          />
          <circle
            className="spin-rev"
            cx="66"
            cy="66"
            r="40"
            fill="none"
            stroke="#00fff7"
            strokeWidth="0.9"
            strokeDasharray="6 5"
            opacity="0.45"
          />
          <circle
            cx="66"
            cy="66"
            r="26"
            fill="none"
            stroke="#00fff7"
            strokeWidth="1"
            opacity="0.55"
          />
          {[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => {
            const rad = (deg * Math.PI) / 180;
            return (
              <line
                key={deg}
                x1={66 + Math.cos(rad) * 54}
                y1={66 + Math.sin(rad) * 54}
                x2={66 + Math.cos(rad) * 60}
                y2={66 + Math.sin(rad) * 60}
                stroke="#00fff7"
                strokeWidth="1.2"
                opacity="0.55"
              />
            );
          })}
          {/* Open crosshair — gap at center, no filled dot */}
          <line
            x1="66"
            y1="10"
            x2="66"
            y2="54"
            stroke="#00fff7"
            strokeWidth="1.5"
            opacity="0.95"
          />
          <line
            x1="66"
            y1="78"
            x2="66"
            y2="122"
            stroke="#00fff7"
            strokeWidth="1.5"
            opacity="0.95"
          />
          <line
            x1="10"
            y1="66"
            x2="54"
            y2="66"
            stroke="#00fff7"
            strokeWidth="1.5"
            opacity="0.95"
          />
          <line
            x1="78"
            y1="66"
            x2="122"
            y2="66"
            stroke="#00fff7"
            strokeWidth="1.5"
            opacity="0.95"
          />
          <path
            d="M36 36 L36 26 L46 26 M86 26 L96 26 L96 36 M36 96 L36 106 L46 106 M86 106 L96 106 L96 96"
            fill="none"
            stroke="#ff2bd6"
            strokeWidth="1.5"
            opacity="0.9"
          />
        </svg>
      </div>
    </div>
  );
}
