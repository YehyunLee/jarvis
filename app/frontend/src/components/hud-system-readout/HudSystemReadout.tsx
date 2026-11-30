/**
 * On-command code-act widget — HTML written by host code_act, shown top-left.
 * Nothing until Jarvis is told to show it.
 *
 * The panel ends where the content ends: the widget page reports its own
 * height (tiny script added here; the frame stays sandboxed with an opaque
 * origin), falling back to the height the backend sent, then the CSS default.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { hideSystemReadout, type SystemReadoutState } from "../../lib/hud-bus";
import "./hud-system-readout.scss";

export type HudSystemReadoutProps = {
  state: SystemReadoutState;
};

const MAX_HEIGHT = 640;
const MEASURE = `<script>(function(){function h(){var b=document.body;if(!b)return;var r=b.getBoundingClientRect();var s=getComputedStyle(b);var v=Math.ceil(r.height+parseFloat(s.marginTop||0)+parseFloat(s.marginBottom||0));parent.postMessage({type:"widget-height",h:v},"*");}addEventListener("load",h);if(window.ResizeObserver)new ResizeObserver(h).observe(document.documentElement);h();})();</script>`;

function withMeasure(html: string) {
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${MEASURE}</body>`) : html + MEASURE;
}

function dismissWidget() {
  hideSystemReadout();
  void fetch("/host/widgets/active", { method: "DELETE" }).catch(() => {});
}

export function HudSystemReadout({ state }: HudSystemReadoutProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [measured, setMeasured] = useState(0);
  const srcDoc = useMemo(() => withMeasure(state.html || ""), [state.html]);

  useEffect(() => setMeasured(0), [state.html]);
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return;
      const h = Number(e.data?.type === "widget-height" ? e.data.h : NaN);
      if (Number.isFinite(h) && h > 0) setMeasured(Math.min(MAX_HEIGHT, h));
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, []);

  if (!state.visible || !state.html?.trim()) return null;
  const height = measured || state.height || 0;

  return (
    <aside className="hud-code-widget" aria-label={state.title || "Code widget"}>
      <header className="hud-code-widget-bar">
        <span className="hud-code-widget-title">{state.title}</span>
        <button
          type="button"
          className="hud-code-widget-close"
          aria-label="Dismiss"
          onClick={() => dismissWidget()}
        >
          ×
        </button>
      </header>
      <iframe
        ref={frameRef}
        className="hud-code-widget-frame"
        title={state.title || "widget"}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={height ? { height } : undefined}
      />
    </aside>
  );
}
