/**
 * Browser human perception — MediaPipe Face Landmarker + Pose Landmarker.
 *
 * Face Landmarker → presence, mesh, expression blendshapes (not identity).
 * Pose Landmarker → body posture / skeleton.
 *
 * True face *recognition* (who is this) needs an embedding model
 * (InsightFace / ArcFace on Jetson, or face-api.js FaceRecognitionNet).
 * This module emits FACE_ID as a transient track label until that lands.
 */

import {
  FaceLandmarker,
  FilesetResolver,
  PoseLandmarker,
  type FaceLandmarkerResult,
  type PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";
import {
  hudAgentLog,
  hudEmotionLog,
  setHudFocus,
  updateAcquisition,
  updateBiometrics,
  updateGauges,
  updatePerception,
  updateSensor,
} from "../hud-bus";

const WASM =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm";
const FACE_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const POSE_MODEL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

type Running = {
  face: FaceLandmarker;
  pose: PoseLandmarker;
  video: HTMLVideoElement;
  raf: number;
  lastTs: number;
  lastLogKey: string;
  lastLogAt: number;
  frames: number;
  fpsWindowStart: number;
  fps: number;
};

let running: Running | null = null;
let boot: Promise<void> | null = null;

/** Blendshapes the backend mood engine reads (sensing only — no interpretation here) */
const MOOD_BLENDSHAPES = [
  "mouthSmileLeft", "mouthSmileRight", "mouthFrownLeft", "mouthFrownRight",
  "browDownLeft", "browDownRight", "browInnerUp", "eyeSquintLeft", "eyeSquintRight",
  "eyeBlinkLeft", "eyeBlinkRight", "eyeWideLeft", "eyeWideRight", "mouthPressLeft",
  "mouthPressRight", "noseSneerLeft", "noseSneerRight", "jawOpen",
];

function rawBlendshapes(result: FaceLandmarkerResult | null): Record<string, number> | undefined {
  const cats = result?.faceBlendshapes?.[0]?.categories;
  if (!cats?.length) return undefined;
  const out: Record<string, number> = {};
  for (const c of cats) {
    if (MOOD_BLENDSHAPES.includes(c.categoryName)) out[c.categoryName] = Math.round(c.score * 100) / 100;
  }
  return out;
}

/** Nose tip + outer eye corners (MediaPipe face mesh 1, 33, 263) — sensing only */
function headPoints(result: FaceLandmarkerResult | null) {
  const lm = result?.faceLandmarks?.[0];
  if (!lm?.[1] || !lm[33] || !lm[263]) return undefined;
  const p = (i: number) => ({ x: Math.round(lm[i].x * 1000) / 1000, y: Math.round(lm[i].y * 1000) / 1000 });
  return { nose: p(1), eyeL: p(33), eyeR: p(263) };
}

function topExpression(result: FaceLandmarkerResult): string {
  const cats = result.faceBlendshapes?.[0]?.categories;
  if (!cats?.length) return "NEUTRAL";
  const skip = /(_Left|_Right|eyeBlink|eyeLook|mouthClose|jawOpen)$/i;
  let best = { name: "NEUTRAL", score: 0.15 };
  for (const c of cats) {
    if (skip.test(c.categoryName)) continue;
    if (c.score > best.score) best = { name: c.categoryName, score: c.score };
  }
  return best.name
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .replace(/^_/, "")
    .toUpperCase()
    .slice(0, 16);
}

function classifyPose(result: PoseLandmarkerResult): {
  label: string;
  depthPct: number;
  loadPct: number;
  conf: number;
} {
  const lm = result.landmarks?.[0];
  if (!lm?.length) {
    return { label: "NONE", depthPct: 55, loadPct: 20, conf: 0 };
  }

  // MediaPipe pose indices: 11/12 shoulders, 23/24 hips, 15/16 wrists, 0 nose
  const lShoulder = lm[11];
  const rShoulder = lm[12];
  const lHip = lm[23];
  const rHip = lm[24];
  const lWrist = lm[15];
  const rWrist = lm[16];
  const nose = lm[0];

  const midShoulderY = (lShoulder.y + rShoulder.y) / 2;
  const midHipY = (lHip.y + rHip.y) / 2;
  const torso = Math.abs(midHipY - midShoulderY);
  const shoulderW = Math.abs(rShoulder.x - lShoulder.x) || 0.01;

  // Closer person → larger shoulder span in frame → lower depth %
  const depthPct = Math.max(8, Math.min(92, 100 - shoulderW * 220));
  // "Load" from how much of frame the torso occupies
  const loadPct = Math.max(10, Math.min(95, torso * 280 + shoulderW * 80));

  const armsUp =
    lWrist.y < midShoulderY - 0.05 || rWrist.y < midShoulderY - 0.05;
  const leaning = Math.abs(nose.x - (lShoulder.x + rShoulder.x) / 2) > 0.08;

  let label = "STAND";
  if (torso < 0.12) label = "CROUCH";
  else if (armsUp) label = "ARMS_UP";
  else if (leaning) label = "LEAN";

  const conf = Math.min(
    0.99,
    ((lShoulder.visibility ?? 0.5) + (rShoulder.visibility ?? 0.5)) / 2
  );

  return { label, depthPct, loadPct, conf };
}

async function ensureModels() {
  if (running?.face && running?.pose) return;
  if (boot) return boot;
  boot = (async () => {
    hudAgentLog("VISION BOOT · MEDIAPIPE", "sys");
    const fileset = await FilesetResolver.forVisionTasks(WASM);
    const face = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: FACE_MODEL, delegate: "GPU" },
      runningMode: "VIDEO",
      numFaces: 2,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: false,
    });
    const pose = await PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: POSE_MODEL, delegate: "GPU" },
      runningMode: "VIDEO",
      numPoses: 1,
      minPoseDetectionConfidence: 0.45,
      minTrackingConfidence: 0.45,
    });
    // Placeholder until start() attaches video
    const video = document.createElement("video");
    running = {
      face,
      pose,
      video,
      raf: 0,
      lastTs: -1,
      lastLogKey: "",
      lastLogAt: 0,
      frames: 0,
      fpsWindowStart: performance.now(),
      fps: 0,
    };
    hudAgentLog("VISION READY · FACE+POSE", "sys");
  })().finally(() => {
    boot = null;
  });
  return boot;
}

/**
 * Map MediaPipe normalized image coords (0–1, origin top-left of the frame)
 * into HUD % for an object-fit:cover video filling the viewport.
 * Do NOT mirror X — ego cam preview is not CSS-flipped.
 */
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

function tick() {
  if (!running) return;
  const { face, pose, video } = running;
  if (video.readyState < 2) {
    running.raf = requestAnimationFrame(tick);
    return;
  }

  const now = performance.now();
  if (now - running.lastTs < 66) {
    // ~15 Hz — enough for HUD, lighter on CPU
    running.raf = requestAnimationFrame(tick);
    return;
  }
  if (now <= running.lastTs) {
    running.raf = requestAnimationFrame(tick);
    return;
  }
  running.lastTs = now;

  running.frames += 1;
  if (now - running.fpsWindowStart >= 1000) {
    running.fps = running.frames;
    running.frames = 0;
    running.fpsWindowStart = now;
  }

  let faceResult: FaceLandmarkerResult | null = null;
  let poseResult: PoseLandmarkerResult | null = null;
  try {
    faceResult = face.detectForVideo(video, now);
    poseResult = pose.detectForVideo(video, now);
  } catch {
    running.raf = requestAnimationFrame(tick);
    return;
  }

  const faces = faceResult?.faceLandmarks?.length ?? 0;
  const expression = faces ? topExpression(faceResult!) : "—";
  const poseInfo = poseResult
    ? classifyPose(poseResult)
    : { label: "NONE", depthPct: 55, loadPct: 18, conf: 0 };

  const faceId =
    faces > 0 ? `SUBJ-${String(faces).padStart(2, "0")}` : "NONE";
  const track =
    faces > 0 || poseInfo.label !== "NONE"
      ? faces > 0
        ? "LOCK"
        : "ACQUIRE"
      : "IDLE";

  // Drive the HUD crosshair to whatever the AI is currently locking
  if (faces > 0 && faceResult?.faceLandmarks?.[0]) {
    const lm = faceResult.faceLandmarks[0];
    // Nose tip ≈ landmark 1; fall back to mesh centroid
    const nose = lm[1] || lm[4];
    let nx = 0;
    let ny = 0;
    if (nose) {
      nx = nose.x;
      ny = nose.y;
    } else {
      for (const p of lm) {
        nx += p.x;
        ny += p.y;
      }
      nx /= lm.length;
      ny /= lm.length;
    }
    const hud = videoNormToHudPct(nx, ny, video);
    setHudFocus({
      x: hud.x,
      y: hud.y,
      source: "vision",
      label: faceId,
    });
  } else if (poseResult?.landmarks?.[0]) {
    const body = poseResult.landmarks[0];
    // Shoulders mid / nose if present
    const a = body[11];
    const b = body[12];
    const head = body[0];
    if (head) {
      const hud = videoNormToHudPct(head.x, head.y, video);
      setHudFocus({
        x: hud.x,
        y: hud.y,
        source: "vision",
        label: poseInfo.label,
      });
    } else if (a && b) {
      const hud = videoNormToHudPct((a.x + b.x) / 2, (a.y + b.y) / 2, video);
      setHudFocus({
        x: hud.x,
        y: hud.y,
        source: "vision",
        label: poseInfo.label,
      });
    }
  }

  // Only re-show HUD bubbles on meaningful change — silent ticks keep markers current
  const key = `${faces}|${expression}|${poseInfo.label}|${track}`;
  const significant = key !== running.lastLogKey;
  const surface = significant;
  if (significant) {
    running.lastLogKey = key;
  }

  updateBiometrics(
    {
      faces,
      faceId,
      expression,
      blendshapes: faces ? rawBlendshapes(faceResult) : undefined,
      head: faces ? headPoints(faceResult) : undefined,
      pose: poseInfo.label,
      confidence: poseInfo.conf || (faces ? 0.7 : null),
    },
    { surface }
  );

  updatePerception(
    {
      mode: "EGO CAM",
      pipeline: "RGB → FACE/POSE",
      fps: running.fps || 15,
      track,
      faces,
      pose: poseInfo.label,
      expression,
    },
    { surface }
  );

  updateGauges(
    {
      depthPct: poseInfo.depthPct,
      loadPct: poseInfo.loadPct,
      depthLabel: "DEPTH",
      loadLabel: "BIO",
    },
    { surface }
  );

  updateSensor(
    {
      sensor: "RGB · MP",
      latencyMs: Math.round(performance.now() - now) || 1,
    },
    { surface: false }
  );

  if (faces > 0 || poseInfo.label !== "NONE") {
    updateAcquisition(
      {
        match: faces > 0 ? "LOCK" : "SEEK",
        scanMode: "BIOMETRIC",
        sizeNote: faces ? faceId : poseInfo.label,
        fitProb: poseInfo.conf || (faces ? 0.75 : null),
        priority: faces > 0 ? "HUMAN" : "NOMINAL",
      },
      { surface }
    );
  }

  if (significant && now - running.lastLogAt > 2200) {
    running.lastLogAt = now;
    if (faces > 0) {
      hudEmotionLog(
        `FACE ${faceId} · EXPR ${expression} · POSE ${poseInfo.label}`
      );
    } else if (poseInfo.label !== "NONE") {
      hudEmotionLog(`POSE ${poseInfo.label}`);
    } else {
      hudEmotionLog("NO SUBJECT");
    }
  }

  running.raf = requestAnimationFrame(tick);
}

/**
 * Bind a MediaStream (ego camera) and run face + pose into the HUD bus.
 */
export async function startHumanPerception(stream: MediaStream) {
  await ensureModels();
  if (!running) return;

  stopHumanPerceptionLoop();

  const video = document.createElement("video");
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => {});
  running.video = video;
  running.lastTs = -1;
  running.fpsWindowStart = performance.now();
  running.frames = 0;
  hudAgentLog("VISION STREAM · LIVE", "sys");
  running.raf = requestAnimationFrame(tick);
}

function stopHumanPerceptionLoop() {
  if (!running) return;
  if (running.raf) cancelAnimationFrame(running.raf);
  running.raf = 0;
  const v = running.video;
  if (v.srcObject) {
    v.pause();
    v.srcObject = null;
  }
}

export function stopHumanPerception() {
  stopHumanPerceptionLoop();
  updateBiometrics({
    faces: 0,
    faceId: "NONE",
    expression: "—",
    pose: "—",
    confidence: null,
  });
  updatePerception({
    track: "IDLE",
    faces: 0,
    pose: "—",
    expression: "—",
    pipeline: "RGB → DEPTH",
  });
  updateGauges({
    depthPct: 48,
    loadPct: 20,
    loadLabel: "LOAD",
  });
}

export async function disposeHumanPerception() {
  stopHumanPerception();
  if (running) {
    running.face.close();
    running.pose.close();
    running = null;
  }
}
