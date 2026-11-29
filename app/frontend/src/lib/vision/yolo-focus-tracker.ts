/**
 * YOLOv8n (Transformers.js / ONNX) → AI focus crosshair only.
 * No face mesh, no landmark overlay — box center drives the reticle.
 */

import {
  getHudChrome,
  hudAgentLog,
  setHudChrome,
  setHudFocus,
  updateAcquisition,
  updatePerception,
  updateSensor,
} from "../hud-bus";

type Det = {
  label: string;
  score: number;
  box: { xmin: number; ymin: number; xmax: number; ymax: number };
};

type Detector = (
  img: HTMLCanvasElement,
  opts?: Record<string, unknown>
) => Promise<Det[]>;

type Running = {
  detector: Detector;
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  raf: number;
  lastTs: number;
  lastLogAt: number;
  lastKey: string;
  busy: boolean;
  fps: number;
  frames: number;
  fpsWindowStart: number;
};

let running: Running | null = null;
let boot: Promise<void> | null = null;

/** Prefer humans; fall back to any high-confidence box */
const PREFERRED = new Set(["person", "face"]);

function videoNormToHudPct(
  nx: number,
  ny: number,
  video: HTMLVideoElement
): { x: number; y: number } {
  const vw = video.videoWidth || 1;
  const vh = video.videoHeight || 1;
  const cw = window.innerWidth || 1;
  const ch = window.innerHeight || 1;
  const scale = Math.max(cw / vw, ch / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const ox = (cw - dw) / 2;
  const oy = (ch - dh) / 2;
  const sx = ox + nx * dw;
  const sy = oy + ny * dh;
  return {
    x: Math.min(96, Math.max(4, (sx / cw) * 100)),
    y: Math.min(96, Math.max(4, (sy / ch) * 100)),
  };
}

function pickTarget(dets: Det[]): Det | null {
  const scored = dets
    .filter((d) => d.score >= 0.35)
    .sort((a, b) => b.score - a.score);
  const preferred = scored.find((d) => PREFERRED.has(d.label.toLowerCase()));
  return preferred || scored[0] || null;
}

async function ensureYolo() {
  if (running?.detector) return;
  if (boot) return boot;
  boot = (async () => {
    hudAgentLog("YOLO BOOT · YOLOv8n", "sys");
    const { pipeline, env } = await import("@xenova/transformers");
    // Browser: allow remote model fetch + local cache
    env.allowLocalModels = false;
    env.useBrowserCache = true;

    const detector = (await pipeline(
      "object-detection",
      "Xenova/yolov8n",
      { quantized: true }
    )) as unknown as Detector;

    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    const canvas = document.createElement("canvas");

    running = {
      detector,
      video,
      canvas,
      raf: 0,
      lastTs: -1,
      lastLogAt: 0,
      lastKey: "",
      busy: false,
      fps: 0,
      frames: 0,
      fpsWindowStart: performance.now(),
    };
    hudAgentLog("YOLO READY · CROSSHAIR TRACK", "sys");
  })().finally(() => {
    boot = null;
  });
  return boot;
}

async function tickFrame() {
  if (!running) return;
  const { video, canvas, detector } = running;
  if (video.readyState < 2 || running.busy) {
    running.raf = requestAnimationFrame(loop);
    return;
  }

  const now = performance.now();
  // ~8–10 Hz — YOLO is heavier than MediaPipe landmarks
  if (now - running.lastTs < 110) {
    running.raf = requestAnimationFrame(loop);
    return;
  }
  running.lastTs = now;
  running.busy = true;

  try {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w < 16 || h < 16) {
      running.busy = false;
      running.raf = requestAnimationFrame(loop);
      return;
    }

    // Downscale for speed; keep aspect
    const maxSide = 416;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const cw = Math.max(32, Math.round(w * scale));
    const ch = Math.max(32, Math.round(h * scale));
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("no 2d");
    ctx.drawImage(video, 0, 0, cw, ch);

    const t0 = performance.now();
    const raw = await detector(canvas, { threshold: 0.4, percentage: true });
    const dets = (Array.isArray(raw) ? raw : []) as Det[];
    const hit = pickTarget(dets);
    const latency = Math.round(performance.now() - t0);

    running.frames += 1;
    if (now - running.fpsWindowStart >= 1000) {
      running.fps = running.frames;
      running.frames = 0;
      running.fpsWindowStart = now;
    }

    updateSensor(
      { sensor: "RGB · YOLO", latencyMs: latency },
      { surface: false }
    );

    if (hit) {
      const cx = (hit.box.xmin + hit.box.xmax) / 2;
      const cy = (hit.box.ymin + hit.box.ymax) / 2;
      // percentage:true → already 0–100; convert to 0–1 for cover map
      const hud = videoNormToHudPct(cx / 100, cy / 100, video);
      const label = hit.label.toUpperCase();
      setHudFocus({
        x: hud.x,
        y: hud.y,
        source: "vision",
        label: `${label} ${(hit.score * 100) | 0}`,
      });

      // Crosshair only — surface the reticle, nothing else face-related
      if (!getHudChrome().reticle) {
        setHudChrome({ reticle: true });
      }

      updatePerception(
        {
          mode: "EGO CAM",
          pipeline: "RGB → YOLO",
          fps: running.fps || 8,
          track: "LOCK",
          faces: label.includes("PERSON") || label.includes("FACE") ? 1 : 0,
          pose: "—",
          expression: "—",
        },
        { surface: false }
      );
      updateAcquisition(
        {
          match: "LOCK",
          scanMode: "YOLO",
          sizeNote: label,
          fitProb: hit.score,
          priority: "HUMAN",
        },
        { surface: false }
      );

      const key = `${label}|${(hit.score * 10) | 0}`;
      if (key !== running.lastKey && now - running.lastLogAt > 2500) {
        running.lastKey = key;
        running.lastLogAt = now;
        hudAgentLog(`YOLO LOCK · ${label} ${(hit.score * 100) | 0}%`, "sys");
      }
    } else {
      setHudFocus({
        source: "idle",
        label: "SEEK",
      });
      updatePerception(
        {
          pipeline: "RGB → YOLO",
          fps: running.fps || 8,
          track: "IDLE",
          faces: 0,
        },
        { surface: false }
      );
      updateAcquisition(
        { match: "SEEK", scanMode: "YOLO", sizeNote: "—", fitProb: null },
        { surface: false }
      );
    }
  } catch (err) {
    console.warn("[yolo]", err);
  }

  running.busy = false;
  running.raf = requestAnimationFrame(loop);
}

function loop() {
  void tickFrame();
}

export async function startYoloFocusTracker(stream: MediaStream) {
  await ensureYolo();
  if (!running) return;
  stopYoloFocusTrackerLoop();

  const video = running.video;
  video.srcObject = stream;
  await video.play().catch(() => {});
  running.lastTs = -1;
  running.fpsWindowStart = performance.now();
  running.frames = 0;
  hudAgentLog("YOLO STREAM · LIVE", "sys");
  running.raf = requestAnimationFrame(loop);
}

function stopYoloFocusTrackerLoop() {
  if (!running) return;
  if (running.raf) cancelAnimationFrame(running.raf);
  running.raf = 0;
  running.busy = false;
  const v = running.video;
  if (v.srcObject) {
    v.pause();
    v.srcObject = null;
  }
}

export function stopYoloFocusTracker() {
  stopYoloFocusTrackerLoop();
  setHudFocus({ source: "idle", label: "STANDBY", x: 50, y: 50 });
  updatePerception({
    track: "IDLE",
    faces: 0,
    pipeline: "RGB → DEPTH",
    pose: "—",
    expression: "—",
  });
  updateAcquisition({
    match: "SEEK",
    scanMode: "EDGE",
    sizeNote: "—",
    fitProb: null,
  });
}

export async function disposeYoloFocusTracker() {
  stopYoloFocusTracker();
  running = null;
}
