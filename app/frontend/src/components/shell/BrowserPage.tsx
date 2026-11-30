/**
 * Browser — one of the HUD's pages. The HUD stays the main window: this page
 * reserves the area where the desktop app shows its real browser (tabs, address
 * bar, Mekkana's bookmarks, the page itself). The chat is a side panel on the
 * right, like Chrome's: collapsed to a slim rail by default so the browser gets
 * the whole page; open it, drag its edge to resize, close it again.
 * The desktop app places its browser views exactly over the reserved area and
 * follows it as the panel opens, closes or resizes.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { FiMessageSquare, FiChevronsRight } from "react-icons/fi";
import { ChatPanel } from "./ChatPanel";

type DesktopBrowser = {
  setBounds: (rect: { x: number; y: number; width: number; height: number } | null) => void;
  onShow: (fn: (show: boolean) => void) => () => void;
};

const desktopBrowser = (): DesktopBrowser | undefined =>
  typeof window !== "undefined" ? ((window as any).mekkanaDesktop?.browser as DesktopBrowser | undefined) : undefined;

/** The desktop app asks the HUD to show / leave the browser page */
export function onDesktopBrowser(fn: (show: boolean) => void): () => void {
  return desktopBrowser()?.onShow(fn) ?? (() => {});
}

const KEY = "mekkana-browser-chat"; // { open, width } — a per-viewer convenience
const MIN_W = 300;
const MAX_W = 720;
const RAIL_W = 40;

function loadPrefs(): { open: boolean; width: number } {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) || "{}");
    return { open: p.open === true, width: Math.min(MAX_W, Math.max(MIN_W, Number(p.width) || 400)) };
  } catch {
    return { open: false, width: 400 };
  }
}

export function BrowserPage({ onClose }: { onClose: () => void }) {
  const area = useRef<HTMLDivElement>(null);
  const [{ open, width }, setPrefs] = useState(loadPrefs);
  const [dragging, setDragging] = useState(false);

  const save = useCallback((next: { open: boolean; width: number }) => {
    setPrefs(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {}
  }, []);

  // keep the desktop app's browser views exactly over the reserved area
  useEffect(() => {
    const b = desktopBrowser();
    const el = area.current;
    if (!b || !el) return;
    const send = () => {
      const r = el.getBoundingClientRect();
      b.setBounds({ x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) });
    };
    send();
    const ro = new ResizeObserver(send);
    ro.observe(el);
    window.addEventListener("resize", send);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", send);
      b.setBounds(null); // leaving the page hides the browser views
    };
  }, []);

  // drag the panel's left edge to resize (Chrome side-panel style)
  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    setDragging(true);
    const move = (ev: PointerEvent) => setPrefs((p) => ({ ...p, width: Math.min(MAX_W, Math.max(MIN_W, startW + (startX - ev.clientX))) }));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDragging(false);
      setPrefs((p) => (save(p), p));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const rail: React.CSSProperties = {
    width: RAIL_W,
    flex: "none",
    borderLeft: "1px solid rgba(0,255,247,0.2)",
    background: "#02080c",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    paddingTop: 10,
  };
  const iconBtn: React.CSSProperties = {
    width: 30,
    height: 30,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "none",
    border: "1px solid rgba(0,255,247,0.3)",
    color: "#7dfff8",
    cursor: "pointer",
    borderRadius: 6,
  };

  return (
    <div style={{ display: "flex", height: "100%", minHeight: 0, userSelect: dragging ? "none" : undefined }}>
      <div ref={area} style={{ flex: 1, minWidth: 0, background: "#02080c" }}>
        {!desktopBrowser() && (
          <p style={{ padding: 24, color: "#7dfff8", opacity: 0.7, fontFamily: "monospace" }}>The browser is part of the desktop app.</p>
        )}
      </div>

      {open ? (
        <>
          {/* resize handle */}
          <div
            onPointerDown={startDrag}
            title="Drag to resize the chat"
            style={{ width: 6, flex: "none", cursor: "col-resize", background: dragging ? "rgba(0,255,247,0.35)" : "rgba(0,255,247,0.08)" }}
          />
          <div style={{ width, flex: "none", minHeight: 0, display: "flex", flexDirection: "column", background: "#070b12" }}>
            <div style={{ height: 36, flex: "none", display: "flex", alignItems: "center", justifyContent: "flex-end", padding: "0 6px", borderBottom: "1px solid rgba(0,255,247,0.12)" }}>
              <button type="button" style={{ ...iconBtn, border: "none" }} title="Close chat" aria-label="Close chat" onClick={() => save({ open: false, width })}>
                <FiChevronsRight aria-hidden />
              </button>
            </div>
            <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
              <ChatPanel onClose={onClose} compact />
            </div>
          </div>
        </>
      ) : (
        <div style={rail}>
          <button type="button" style={iconBtn} title="Open chat" aria-label="Open chat" onClick={() => save({ open: true, width })}>
            <FiMessageSquare aria-hidden />
          </button>
        </div>
      )}
    </div>
  );
}
