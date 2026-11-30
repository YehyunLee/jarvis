/**
 * Vision canvas overlay — YOLO / face boxes only.
 * No sticky center crosshair.
 */

import { useEffect, useState } from "react";
import {
  getVisionDetections,
  onVisionDetections,
  type VisionBox,
  type VisionDetectionsState,
} from "../../lib/hud-bus";
import "./hud-detection-boxes.scss";

type HudRect = { left: number; top: number; width: number; height: number };

export type HudDetectionBoxesProps = {
  showBoxes?: boolean;
};

function frameBoxToHud(box: VisionBox): HudRect | null {
  const video =
    (document.querySelector(".ar-video-bg") as HTMLVideoElement | null) || null;
  const hudEl = document.querySelector(".jarvis-hud") as HTMLElement | null;
  if (!hudEl) return null;

  const hudRect = hudEl.getBoundingClientRect();
  const W = hudRect.width || window.innerWidth || 1;
  const H = hudRect.height || window.innerHeight || 1;

  if (video && video.videoWidth > 0 && video.offsetParent !== null) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const videoRect = video.getBoundingClientRect();
    const cw = videoRect.width || 1;
    const ch = videoRect.height || 1;
    const scale = Math.max(cw / vw, ch / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (cw - dw) / 2;
    const oy = (ch - dh) / 2;

    const px1 = videoRect.left + ox + box.x1 * dw;
    const py1 = videoRect.top + oy + box.y1 * dh;
    const px2 = videoRect.left + ox + box.x2 * dw;
    const py2 = videoRect.top + oy + box.y2 * dh;

    return {
      left: ((px1 - hudRect.left) / W) * 100,
      top: ((py1 - hudRect.top) / H) * 100,
      width: Math.max(0.5, ((px2 - px1) / W) * 100),
      height: Math.max(0.5, ((py2 - py1) / H) * 100),
    };
  }

  return {
    left: box.x1 * 100,
    top: box.y1 * 100,
    width: Math.max(0.5, (box.x2 - box.x1) * 100),
    height: Math.max(0.5, (box.y2 - box.y1) * 100),
  };
}

export function HudDetectionBoxes({ showBoxes = true }: HudDetectionBoxesProps) {
  const [state, setState] = useState<VisionDetectionsState>(() =>
    getVisionDetections()
  );
  const [, setTick] = useState(0);

  useEffect(() => onVisionDetections(setState), []);

  useEffect(() => {
    const onResize = () => setTick((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  if (!showBoxes) return null;

  return (
    <div className="hud-det-layer" aria-label="Vision detections">
      <div className="hud-det-mode">
        BOXES · {state.mode.toUpperCase()}
        {state.boxes.length ? ` · ${state.boxes.length}` : " · SEEK"}
      </div>

      {state.boxes.map((box) => {
        const rect = frameBoxToHud(box);
        if (!rect) return null;
        const isFace = box.category === "face" || box.label === "face";
        return (
          <div
            key={box.id}
            className={`hud-det-box ${isFace ? "face" : "obj"}`}
            data-det-id={box.id}
            data-det-kind={box.category}
            style={{
              left: `${rect.left}%`,
              top: `${rect.top}%`,
              width: `${rect.width}%`,
              height: `${rect.height}%`,
            }}
          >
            <span className="hud-det-label">
              {box.label} {(box.score * 100) | 0}%
            </span>
            <i className="c tl" />
            <i className="c tr" />
            <i className="c bl" />
            <i className="c br" />
          </div>
        );
      })}
    </div>
  );
}
