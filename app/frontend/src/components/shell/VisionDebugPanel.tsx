import { useEffect, useRef, useState } from "react";
import {
  getHudChrome,
  getVisionDetections,
  hudAgentLog,
  onVisionDetections,
  setHudChrome,
} from "../../lib/hud-bus";
import {
  useHudChrome,
  usePerceptionPanel,
} from "../../hooks/use-hud-panels";

export type VisionDebugPanelProps = {
  cameraStream: MediaStream | null;
};

/** Vision debug side app — preview, boxes toggle, live detections. */
export function VisionDebugPanel({ cameraStream }: VisionDebugPanelProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const chrome = useHudChrome();
  const { state: perception } = usePerceptionPanel();
  const [dets, setDets] = useState(() => getVisionDetections());

  useEffect(() => onVisionDetections(setDets), []);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== cameraStream) {
      el.srcObject = cameraStream;
    }
    if (cameraStream) {
      el.play().catch(() => {});
    }
  }, [cameraStream]);

  // Entering vision debug arms boxes so overlays are visible on the stage
  useEffect(() => {
    if (!getHudChrome().boxes) {
      setHudChrome({ boxes: true });
      hudAgentLog("VISION DEBUG · BOXES ON", "sys");
    }
  }, []);

  const toggleBoxes = () => {
    const next = !getHudChrome().boxes;
    setHudChrome({ boxes: next });
    hudAgentLog(next ? "BOXES · ON" : "BOXES · OFF", "sys");
  };

  return (
    <div className="jarvis-vision-panel">
      <div className="jarvis-vision-preview">
        {cameraStream ? (
          <video ref={videoRef} autoPlay playsInline muted />
        ) : (
          <div className="empty">No ego cam yet</div>
        )}
      </div>

      <div className="jarvis-vision-meta">
        <span>
          MODE <strong>{dets.mode.toUpperCase()}</strong>
        </span>
        <span>
          TRACK <strong>{perception.track}</strong>
        </span>
        <span>
          FPS <strong>{perception.fps || "—"}</strong>
        </span>
        <span>
          FACES <strong>{perception.faces}</strong>
        </span>
        <span>
          PIPE <strong>{perception.pipeline || "—"}</strong>
        </span>
        <span>
          BOXES <strong>{chrome.boxes ? "ON" : "OFF"}</strong>
        </span>
      </div>

      <div className="jarvis-vision-actions">
        <button
          type="button"
          className={`jarvis-vision-toggle${chrome.boxes ? " on" : ""}`}
          onClick={toggleBoxes}
        >
          {chrome.boxes ? "BOXES ON" : "BOXES OFF"} · B
        </button>
      </div>

      <div className="jarvis-vision-dets" aria-label="Detections">
        {dets.boxes.length === 0 ? (
          <div className="empty">No detections</div>
        ) : (
          dets.boxes.map((b) => (
            <div key={b.id} className="det">
              <strong>
                {b.label || b.category} · {(b.score * 100).toFixed(0)}%
              </strong>
              <span>
                {b.x1.toFixed(2)},{b.y1.toFixed(2)} → {b.x2.toFixed(2)},
                {b.y2.toFixed(2)}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
