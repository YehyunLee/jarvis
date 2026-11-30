import { agentCaptionTag } from "../../lib/agent-soul";
import type { SpeechCaptionState } from "../../lib/hud-bus";
import "./hud-speech-caption.scss";

export function HudSpeechCaption({ state }: { state: SpeechCaptionState }) {
  if (!state.visible || !state.text) return null;

  return (
    <div className="hud-speech-caption" role="status" aria-live="polite">
      <span className="hud-speech-caption-tag">{agentCaptionTag()}</span>
      <p className="hud-speech-caption-text">{state.text}</p>
    </div>
  );
}
