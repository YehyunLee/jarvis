/**
 * Clickable + draggable HUD chrome shell.
 * Position is backend-owned (ui.panels[id], % of the HUD viewport): we render
 * it, move locally while dragging, and report the drop to the backend.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { getUi, onUi, setUi } from "../../lib/hud-bus";
import "./hud-draggable.scss";

const DRAG_THRESHOLD_PX = 6;

type Pos = { x: number; y: number };

function clampPos(x: number, y: number): Pos {
  return {
    x: Math.min(96, Math.max(2, x)),
    y: Math.min(96, Math.max(2, y)),
  };
}

function backendPos(id: string, fallback: Pos): Pos {
  const p = getUi().panels[id];
  return p ? clampPos(p.x, p.y) : { ...fallback };
}

export type HudDraggableProps = {
  id: string;
  /** Default position as % of HUD (left/top) */
  defaultPos: Pos;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  /** Optional handle selector — drag only from matching child */
  handle?: string;
  disabled?: boolean;
};

export function HudDraggable({
  id,
  defaultPos,
  className = "",
  style,
  children,
  handle,
  disabled = false,
}: HudDraggableProps) {
  const [pos, setPos] = useState<Pos>(() => backendPos(id, defaultPos));
  const [dragging, setDragging] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const posRef = useRef(pos);
  posRef.current = pos;
  const defaultRef = useRef(defaultPos);
  defaultRef.current = defaultPos;

  // Follow the backend (agents can move panels) — except mid-drag
  useEffect(
    () =>
      onUi(() => {
        if (dragRef.current?.moved) return;
        const next = backendPos(id, defaultRef.current);
        if (next.x !== posRef.current.x || next.y !== posRef.current.y) {
          posRef.current = next;
          setPos(next);
        }
      }),
    [id]
  );

  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    if (disabled) return;

    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
      if (!d.moved && dist < DRAG_THRESHOLD_PX) return;
      if (!d.moved) {
        d.moved = true;
        setDragging(true);
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
      }
      e.preventDefault();
      const parent = rootRef.current?.offsetParent as HTMLElement | null;
      const w = parent?.clientWidth || window.innerWidth;
      const h = parent?.clientHeight || window.innerHeight;
      const next = clampPos(
        d.origX + ((e.clientX - d.startX) / w) * 100,
        d.origY + ((e.clientY - d.startY) / h) * 100
      );
      posRef.current = next;
      setPos(next);
    };

    const onUp = () => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      setDragging(false);
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      if (d.moved) setUi({ panels: { [id]: { ...posRef.current } } });
    };

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [disabled, id]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (disabled) return;
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (handle) {
        const t = e.target as HTMLElement | null;
        if (!t?.closest(handle)) return;
      }
      e.stopPropagation();
      dragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origX: posRef.current.x,
        origY: posRef.current.y,
        moved: false,
      };
    },
    [disabled, handle]
  );

  return (
    <div
      ref={rootRef}
      className={`hud-draggable ${dragging ? "dragging" : ""} ${className}`}
      style={{
        ...style,
        left: `${pos.x}%`,
        top: `${pos.y}%`,
        right: "auto",
        bottom: "auto",
      }}
      onPointerDown={onPointerDown}
      data-hud-id={id}
    >
      {children}
    </div>
  );
}
