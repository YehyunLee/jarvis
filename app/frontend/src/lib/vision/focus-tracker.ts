/**
 * Ego-cam → Jetson edge vision daemon (WebSocket) → YOLO / face boxes.
 * No external crosshair — original detection boxes only.
 */

import {
  getHudChrome,
  hudAgentLog,
  hudEmotionLog,
  setHudChrome,
  setHudFocus,
  setVisionDetections,
  updateAcquisition,
  updateBiometrics,
  updatePerception,
  updateSensor,
  type VisionBox,
} from "../hud-bus";
import { JetsonVisionSocket, type EdgeFocus } from "./jetson-vision-socket";
import { identifyFace } from "./known-faces";

type Running = {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  socket: JetsonVisionSocket;
  raf: number;
  lastSend: number;
  alive: boolean;
  fps: number;
  frames: number;
  fpsWindowStart: number;
};

let running: Running | null = null;
let lastIdLog = "";

/** Map normalized frame point → HUD % (object-fit: cover) */
function frameNormToHudPct(nx: number, ny: number): { x: number; y: number } {
  const video =
    (document.querySelector(".ar-video-bg") as HTMLVideoElement | null) || null;
  const hudEl = document.querySelector(".jarvis-hud") as HTMLElement | null;
  if (!video || !hudEl || video.videoWidth < 1) {
    return {
      x: Math.min(100, Math.max(0, nx * 100)),
      y: Math.min(100, Math.max(0, ny * 100)),
    };
  }
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const videoRect = video.getBoundingClientRect();
  const hudRect = hudEl.getBoundingClientRect();
  const cw = videoRect.width || 1;
  const ch = videoRect.height || 1;
  const scale = Math.max(cw / vw, ch / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const ox = (cw - dw) / 2;
  const oy = (ch - dh) / 2;
  const px = videoRect.left + ox + nx * dw;
  const py = videoRect.top + oy + ny * dh;
  return {
    x: Math.min(100, Math.max(0, ((px - hudRect.left) / hudRect.width) * 100)),
    y: Math.min(100, Math.max(0, ((py - hudRect.top) / hudRect.height) * 100)),
  };
}

function toVisionBoxes(dets: EdgeFocus[]): VisionBox[] {
  return dets
    .filter(
      (d) =>
        typeof d.x1 === "number" &&
        typeof d.y1 === "number" &&
        typeof d.x2 === "number" &&
        typeof d.y2 === "number"
    )
    .map((d, i) => {
      const idInfo = identifyFace(d);
      return {
        id: String(d.track_id ?? `${d.label}-${i}`),
        label: idInfo.display || d.identity || d.label || "obj",
        category: idInfo.category || d.category || d.label || "obj",
        score: Number(d.score) || 0,
        x1: Number(d.x1),
        y1: Number(d.y1),
        x2: Number(d.x2),
        y2: Number(d.y2),
      };
    });
}

function applyDetections(
  dets: EdgeFocus[],
  focus: EdgeFocus | null,
  latencyMs: number,
  platform: string,
  fps: number,
  modeHint?: string
) {
  updateSensor(
    { sensor: `RGB · ${platform.toUpperCase()}`, latencyMs },
    { surface: false }
  );

  const boxes = toVisionBoxes(
    dets.length
      ? dets
      : focus
        ? [focus]
        : []
  );
  const mode: "face" | "person" | "yolo" | "none" =
    modeHint === "face" || boxes.some((b) => b.category === "face")
      ? "face"
      : boxes.some((b) => b.category === "person" || b.label === "person")
        ? "person"
        : boxes.length
          ? "yolo"
          : "none";

  setVisionDetections(boxes, mode);

  if (!boxes.length) {
    setHudFocus({ source: "idle", label: "SEEK" });
    updatePerception(
      {
        pipeline: "RGB → EDGE",
        fps,
        track: "IDLE",
        faces: 0,
      },
      { surface: false }
    );
    updateBiometrics(
      { faces: 0, faceId: "NONE", confidence: null },
      { surface: false }
    );
    updateAcquisition(
      { match: "SEEK", scanMode: "EDGE", sizeNote: "—", fitProb: null },
      { surface: false }
    );
    return;
  }

  const primary = focus || dets[0];
  const id = identifyFace(primary);
  const faceCount = boxes.filter((b) => b.category === "face").length;
  const isFace = id.category === "face";
  const cx =
    typeof primary.cx === "number"
      ? primary.cx
      : ((Number(primary.x1) || 0) + (Number(primary.x2) || 0)) / 2;
  const cy =
    typeof primary.cy === "number"
      ? primary.cy
      : ((Number(primary.y1) || 0) + (Number(primary.y2) || 0)) / 2;
  const aim = frameNormToHudPct(cx, cy);

  setHudFocus({
    x: aim.x,
    y: aim.y,
    source: "vision",
    label: id.display,
  });

  updatePerception(
    {
      mode: "EGO CAM",
      pipeline: isFace ? "RGB → EDGE FACE" : "RGB → EDGE YOLO",
      fps,
      track: "LOCK",
      faces: faceCount || (isFace || id.category === "person" ? 1 : 0),
      pose: "—",
      expression: "—",
    },
    { surface: false }
  );
  updateAcquisition(
    {
      match: "LOCK",
      scanMode: isFace ? "FACE ID" : "EDGE-YOLO",
      sizeNote: id.display,
      fitProb: id.confidence,
      priority: "HUMAN",
    },
    { surface: false }
  );
  if (isFace || id.category === "person") {
    updateBiometrics(
      {
        faces: faceCount || 1,
        faceId: id.id,
        confidence: id.confidence,
        expression: "—",
        pose: "—",
      },
      { surface: false }
    );
    if (isFace && lastIdLog !== id.id) {
      lastIdLog = id.id;
      hudEmotionLog(`ID ${id.display}`);
      hudAgentLog(`FACE · ${id.display}`, "sys");
    }
  }
}

function pump() {
  if (!running || !running.alive) return;
  const { video, canvas, socket } = running;

  const now = performance.now();
  if (
    video.readyState >= 2 &&
    socket.isOpen &&
    !socket.busy &&
    now - running.lastSend > 120
  ) {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w >= 16 && h >= 16) {
      const maxSide = 480;
      const scale = Math.min(1, maxSide / Math.max(w, h));
      const cw = Math.max(32, Math.round(w * scale));
      const ch = Math.max(32, Math.round(h * scale));
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(video, 0, 0, cw, ch);
        canvas.toBlob(
          (blob) => {
            if (!blob || !running?.alive) return;
            void blob.arrayBuffer().then((buf) => {
              if (!running?.alive) return;
              if (running.socket.sendJpeg(buf, Date.now())) {
                running.lastSend = performance.now();
                running.frames += 1;
                const t = performance.now();
                if (t - running.fpsWindowStart >= 1000) {
                  running.fps = running.frames;
                  running.frames = 0;
                  running.fpsWindowStart = t;
                }
              }
            });
          },
          "image/jpeg",
          0.7
        );
      }
    }
  }

  running.raf = requestAnimationFrame(pump);
}

export async function startFocusTracker(stream: MediaStream) {
  stopFocusTrackerLoop();

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play().catch(() => {});

  const socket = new JetsonVisionSocket({
    onStatus: (s) => {
      if (s === "open") hudAgentLog("EDGE WS · OPEN", "sys");
      if (s === "closed") hudAgentLog("EDGE WS · DOWN", "warn");
      if (s === "error") hudAgentLog("EDGE WS · ERR", "warn");
    },
    onReady: (msg) => {
      hudAgentLog(
        `EDGE READY · ${msg.platform.toUpperCase()} · ${msg.model}`,
        "sys"
      );
    },
    onFocus: (msg) => {
      if (!running) return;
      const dets = msg.detections?.length
        ? msg.detections
        : msg.focus
          ? [msg.focus]
          : [];
      applyDetections(
        dets,
        msg.focus,
        msg.latency_ms ?? 0,
        msg.platform || running.socket.edgePlatform,
        running.fps || 6,
        msg.focus?.category === "face" ? "face" : undefined
      );
    },
  });

  running = {
    video,
    canvas: document.createElement("canvas"),
    socket,
    raf: 0,
    lastSend: 0,
    alive: true,
    fps: 0,
    frames: 0,
    fpsWindowStart: performance.now(),
  };

  socket.connect();
  setHudFocus({ source: "idle", label: "SEEK", x: 50, y: 50 });
  setVisionDetections([], "none");
  // Vision mode: detection boxes on (toggle with B or set_hud boxes)
  if (!getHudChrome().boxes) setHudChrome({ boxes: true });
  hudAgentLog("EDGE TRACK · BOXES ON (press B to toggle)", "sys");
  running.raf = requestAnimationFrame(pump);
}

function stopFocusTrackerLoop() {
  if (!running) return;
  running.alive = false;
  if (running.raf) cancelAnimationFrame(running.raf);
  running.socket.disconnect();
  const v = running.video;
  if (v.srcObject) {
    v.pause();
    v.srcObject = null;
  }
  running = null;
}

export function stopFocusTracker() {
  stopFocusTrackerLoop();
  lastIdLog = "";
  setVisionDetections([], "none");
  setHudFocus({ source: "idle", label: "SEEK", x: 50, y: 50 });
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
  updateBiometrics({
    faces: 0,
    faceId: "NONE",
    confidence: null,
  });
}

export async function disposeFocusTracker() {
  stopFocusTracker();
}
