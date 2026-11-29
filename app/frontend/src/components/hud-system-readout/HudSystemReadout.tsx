/**
 * On-command code-act widget — HTML written by host code_act, shown top-left.
 * Nothing until Jarvis is told to show it.
 */

import { hideSystemReadout, type SystemReadoutState } from "../../lib/hud-bus";
import "./hud-system-readout.scss";

export type HudSystemReadoutProps = {
  state: SystemReadoutState;
};

function dismissWidget() {
  hideSystemReadout();
  void fetch("/host/widgets/active", { method: "DELETE" }).catch(() => {});
}

export function HudSystemReadout({ state }: HudSystemReadoutProps) {
  if (!state.visible || !state.html?.trim()) return null;

  return (
    <aside className="hud-code-widget" aria-label={state.title || "Code widget"}>
      <header className="hud-code-widget-bar">
        <span className="hud-code-widget-tag">CODE · ACT · SAVED</span>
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
        className="hud-code-widget-frame"
        title={state.title || "widget"}
        sandbox=""
        srcDoc={state.html}
      />
    </aside>
  );
}
