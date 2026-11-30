"""
JARVIS Edge Vision Daemon — Jetson Nano AI service (simulated on Mac).

Real-time WebSocket protocol (same on Jetson or Mac):
  Client  → binary JPEG frame  OR  {"type":"frame","jpeg_b64":"...","t":ms}
  Server  → {"type":"focus","focus":{...}|null,"detections":[...],"latency_ms":n,"t":ms}

Focus aims at the eye line (between the eyes) via YuNet face detection.
YOLO person is fallback only when no face is found.

HTTP kept for health / one-shot debug:
  GET  /health
  POST /detect  (multipart file)
"""

from __future__ import annotations

import asyncio
import base64
import io
import logging
import os
import platform
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image

import face_embed
import voice_emotion
import speaker_embed
import wake_word
import transcribe
import text_embed

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("jarvis-edge")

# mac-sim | jetson — set JARVIS_EDGE_PLATFORM=jetson on the Nano
EDGE_PLATFORM = os.environ.get(
    "JARVIS_EDGE_PLATFORM",
    "jetson" if "tegra" in platform.uname().release.lower() else "mac-sim",
)
MODEL_NAME = os.environ.get("JARVIS_YOLO_MODEL", "yolov8n.pt")
PERSON_ID = 0
ROOT = Path(__file__).resolve().parent
YUNET_PATH = ROOT / "face_detection_yunet_2023mar.onnx"
# Eye line ≈ 42% down a frontal face box (between the eyes / bridge of nose)
FACE_EYE_LINE = 0.42

app = FastAPI(title="JARVIS Edge Vision Daemon", version="0.3.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

_yolo = None
_face: cv2.FaceDetectorYN | None = None
_haar: cv2.CascadeClassifier | None = None


def get_yolo():
    global _yolo
    if _yolo is None:
        from ultralytics import YOLO

        log.info("Loading %s on %s…", MODEL_NAME, EDGE_PLATFORM)
        _yolo = YOLO(MODEL_NAME)
        log.info("YOLO ready (%s)", EDGE_PLATFORM)
    return _yolo


def get_face_detector() -> tuple[str, Any]:
    """Prefer YuNet; fall back to Haar. Returns (name, detector)."""
    global _face, _haar
    if _face is not None:
        return "yunet", _face
    if YUNET_PATH.is_file():
        try:
            _face = cv2.FaceDetectorYN.create(
                str(YUNET_PATH),
                "",
                (320, 320),
                score_threshold=0.55,
                nms_threshold=0.3,
                top_k=5,
            )
            log.info("YuNet face detector ready")
            return "yunet", _face
        except Exception as e:
            log.warning("YuNet init failed: %s", e)
    if _haar is None:
        cascade = cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
        _haar = cv2.CascadeClassifier(cascade)
        log.info("Haar face detector ready")
    return "haar", _haar


def decode_image(raw: bytes) -> tuple[np.ndarray, int, int] | None:
    if not raw:
        return None
    try:
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception:
        return None
    w, h = img.size
    if w < 8 or h < 8:
        return None
    return np.asarray(img), w, h


def _focus_from_face_box(
    x1: float, y1: float, x2: float, y2: float, w: int, h: int, score: float
) -> dict[str, Any]:
    """Aim between the eyes — horizontal center, eye-line vertical.
    Identity is assigned by the Node backend from the embedding (face-identity.js).
    """
    bw = max(1.0, x2 - x1)
    bh = max(1.0, y2 - y1)
    cx = (x1 + x2) / 2.0 / w
    cy = (y1 + bh * FACE_EYE_LINE) / h
    return {
        "label": "face",
        "identity": "Face",
        "category": "face",
        "score": float(score),
        "cls": -1,
        "cx": float(cx),
        "cy": float(cy),
        "x1": float(x1 / w),
        "y1": float(y1 / h),
        "x2": float(x2 / w),
        "y2": float(y2 / h),
    }


def detect_faces(arr: np.ndarray, w: int, h: int) -> list[dict[str, Any]]:
    name, det = get_face_detector()
    bgr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
    faces: list[dict[str, Any]] = []

    if name == "yunet":
        det.setInputSize((w, h))
        _, results = det.detect(bgr)
        if results is not None:
            for row in results:
                x, y, bw, bh = [float(v) for v in row[:4]]
                score = float(row[-1])
                face = _focus_from_face_box(x, y, x + bw, y + bh, w, h, score)
                # Model output only: SFace embedding aligned on YuNet landmarks.
                # Identity / matching / storage happen in the Node backend.
                face["embedding"] = face_embed.embed(
                    bgr, (x, y, x + bw, y + bh), [float(v) for v in row[:15]]
                )
                face["size_px"] = float(min(bw, bh))
                faces.append(face)
    else:
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        boxes = det.detectMultiScale(
            gray, scaleFactor=1.1, minNeighbors=5, minSize=(48, 48)
        )
        for x, y, bw, bh in boxes:
            face = _focus_from_face_box(
                float(x), float(y), float(x + bw), float(y + bh), w, h, 0.7
            )
            face["embedding"] = face_embed.embed(bgr, (x, y, x + bw, y + bh))
            face["size_px"] = float(min(bw, bh))
            faces.append(face)

    faces.sort(key=lambda d: d["score"] * (d["x2"] - d["x1"]) * (d["y2"] - d["y1"]), reverse=True)
    return faces


def detect_persons_yolo(arr: np.ndarray, w: int, h: int, conf: float) -> list[dict[str, Any]]:
    model = get_yolo()
    results = model.predict(arr, conf=conf, verbose=False, imgsz=416)
    detections: list[dict[str, Any]] = []
    for r in results:
        if r.boxes is None:
            continue
        names = r.names or {}
        for box in r.boxes:
            cls_id = int(box.cls.item())
            score = float(box.conf.item())
            x1, y1, x2, y2 = [float(v) for v in box.xyxy[0].tolist()]
            label = str(names.get(cls_id, cls_id))
            is_person = cls_id == PERSON_ID or label == "person"
            if not is_person:
                continue
            # Close-up person boxes are mostly head/shoulders — use face-like eye line.
            # Tall body boxes: head is near the top (~12%).
            aspect = (y2 - y1) / max(1.0, x2 - x1)
            eye_frac = 0.40 if aspect < 1.6 else 0.12
            cx = ((x1 + x2) / 2) / w
            cy = (y1 + (y2 - y1) * eye_frac) / h
            detections.append(
                {
                    "label": "person",
                    "score": score,
                    "cls": cls_id,
                    "cx": cx,
                    "cy": cy,
                    "x1": x1 / w,
                    "y1": y1 / h,
                    "x2": x2 / w,
                    "y2": y2 / h,
                }
            )
    detections.sort(key=lambda d: d["score"], reverse=True)
    return detections


def run_detect(arr: np.ndarray, w: int, h: int, conf: float = 0.35) -> dict[str, Any]:
    faces = detect_faces(arr, w, h)
    if faces:
        # Prefer largest / strongest labeled face for the crosshair
        faces.sort(
            key=lambda d: d["score"] * (d["x2"] - d["x1"]) * (d["y2"] - d["y1"]),
            reverse=True,
        )
        return {
            "detections": faces,
            "focus": faces[0],
            "width": w,
            "height": h,
            "mode": "face",
        }

    persons = detect_persons_yolo(arr, w, h, conf=conf)
    return {
        "detections": persons,
        "focus": persons[0] if persons else None,
        "width": w,
        "height": h,
        "mode": "person" if persons else "none",
    }


@app.on_event("startup")
def warmup() -> None:
    try:
        get_face_detector()
    except Exception as e:
        log.exception("Face warmup failed: %s", e)
    try:
        face_embed._get()
    except Exception as e:
        log.exception("SFace embedder failed: %s", e)
    try:
        get_yolo()
    except Exception as e:
        log.exception("YOLO warmup failed: %s", e)
    try:
        voice_emotion._load()
    except Exception as e:
        log.exception("Voice emotion model failed: %s", e)
    try:
        speaker_embed._load()
    except Exception as e:
        log.exception("Speaker embedding model failed: %s", e)
    try:
        wake_word.warmup()
    except Exception as e:
        log.exception("Wake word model failed: %s", e)
    try:
        transcribe._load()
    except Exception as e:
        log.exception("Transcription model failed: %s", e)
    try:
        text_embed._load()
    except Exception as e:
        log.exception("Text embedding model failed: %s", e)


@app.get("/health")
def health() -> dict[str, Any]:
    face_name = "yunet" if _face is not None else ("haar" if _haar is not None else "pending")
    return {
        "ok": True,
        "service": "jarvis-edge-vision",
        "platform": EDGE_PLATFORM,
        "model": MODEL_NAME,
        "face": face_name,
        "embedder": "sface",
        "voice_emotion": "wav2vec2-er" if voice_emotion.ready() else "pending",
        "speaker": "wavlm-xvector" if speaker_embed.ready() else "pending",
        "wake_word": "openwakeword:hey_jarvis" if wake_word.ready() else "pending",
        "transcribe": f"faster-whisper:{transcribe.MODEL_SIZE}" if transcribe.ready() else "pending",
        "text_embed": ",".join(text_embed._models) if text_embed.ready() else "pending",
        "ready": _yolo is not None or _face is not None or _haar is not None,
        "protocol": {"ws": "/ws", "http_detect": "/detect"},
    }


def _decode_bgr(raw: bytes) -> tuple[np.ndarray, int, int]:
    decoded = decode_image(raw)
    if not decoded:
        raise HTTPException(status_code=400, detail="not an image")
    arr, w, h = decoded
    return cv2.cvtColor(arr, cv2.COLOR_RGB2BGR), w, h


@app.post("/embed")
async def embed_image(file: UploadFile = File(...)) -> dict[str, Any]:
    """Faces + SFace embeddings for one still image (used for gallery photos)."""
    raw = await file.read()
    decoded = decode_image(raw)
    if not decoded:
        raise HTTPException(status_code=400, detail="not an image")
    arr, w, h = decoded
    faces = await asyncio.to_thread(detect_faces, arr, w, h)
    return {"faces": faces, "width": w, "height": h}


@app.post("/voice/emotion")
async def voice_emotion_clip(request: Request) -> dict[str, Any]:
    """Raw speech-emotion scores for one clip (16 kHz mono PCM16 body). Model output only."""
    raw = await request.body()
    if len(raw) > 16000 * 2 * 16:
        raise HTTPException(status_code=413, detail="clip too long (max 16 s)")
    return await asyncio.to_thread(voice_emotion.classify_pcm16, raw)


@app.post("/voice/analyze")
async def voice_analyze(request: Request) -> dict[str, Any]:
    """One clip → speech-emotion scores + speaker embedding (model output only)."""
    raw = await request.body()
    if len(raw) > 16000 * 2 * 8:
        raise HTTPException(status_code=413, detail="clip too long (max 8 s)")

    def run() -> dict[str, Any]:
        out: dict[str, Any] = {"emotion": voice_emotion.classify_pcm16(raw)}
        out["embedding"] = speaker_embed.embed(speaker_embed.pcm16_to_float(raw))
        return out

    return await asyncio.to_thread(run)


@app.post("/transcribe")
async def transcribe_clip(request: Request, hotwords: str = "") -> dict[str, Any]:
    """Short clip (16 kHz mono PCM16 body) → text. Model output only."""
    raw = await request.body()
    if len(raw) > 16000 * 2 * 8:
        raise HTTPException(status_code=413, detail="clip too long (max 8 s)")
    text = await asyncio.to_thread(transcribe.transcribe_pcm16, raw, hotwords[:200])
    return {"text": text}


@app.post("/embed/text")
async def embed_text(body: dict) -> dict[str, Any]:
    """{texts: [...], query?: bool} → {vectors: [[...384]], dim}. Model output only."""
    texts = [str(t)[:2000] for t in (body.get("texts") or [])][:64]
    model_id = str(body.get("model") or text_embed.MODEL_ID)
    vecs = await asyncio.to_thread(text_embed.embed, texts, bool(body.get("query")), model_id)
    return {"vectors": vecs, "dim": len(vecs[0]) if vecs else 0, "model": model_id}


@app.post("/crop")
async def crop_image(
    file: UploadFile = File(...),
    x1: float = 0.0,
    y1: float = 0.0,
    x2: float = 1.0,
    y2: float = 1.0,
    pad: float = 0.35,
) -> Response:
    """Snapshot crop around a normalised box (0–1) → JPEG. Image processing only."""
    bgr, w, h = _decode_bgr(await file.read())
    jpg = face_embed.crop_jpeg(bgr, (x1 * w, y1 * h, x2 * w, y2 * h), pad=pad)
    if jpg is None:
        raise HTTPException(status_code=422, detail="box too small")
    return Response(content=jpg, media_type="image/jpeg")


@app.post("/detect")
async def detect_http(
    file: UploadFile = File(...),
    conf: float = 0.35,
) -> dict[str, Any]:
    raw = await file.read()
    decoded = decode_image(raw)
    if not decoded:
        return {"detections": [], "focus": None}
    arr, w, h = decoded
    return run_detect(arr, w, h, conf=conf)


@app.websocket("/wake")
async def wake_stream(ws: WebSocket) -> None:
    """PCM16 16 kHz frames in → {"score"} out (only when > 0.05). Model output only."""
    await ws.accept()
    stream = await asyncio.to_thread(wake_word.WakeStream)
    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            raw = msg.get("bytes")
            if raw:
                score = await asyncio.to_thread(stream.feed, raw)
                if score > 0.05:
                    await ws.send_json({"score": score})
            elif msg.get("text") == "reset":
                stream.reset()
    except WebSocketDisconnect:
        pass


@app.websocket("/ws")
async def vision_ws(ws: WebSocket) -> None:
    """
    Real-time HUD ↔ edge daemon link.
    Binary messages = JPEG frames. Text JSON for control / results.
    """
    await ws.accept()
    peer = f"{ws.client.host}:{ws.client.port}" if ws.client else "?"
    log.info("WS connect %s (%s)", peer, EDGE_PLATFORM)

    face_name, _ = get_face_detector()
    await ws.send_json(
        {
            "type": "ready",
            "platform": EDGE_PLATFORM,
            "model": f"{face_name}+{MODEL_NAME}",
            "service": "jarvis-edge-vision",
            "caps": {
                "binary_jpeg": True,
                "json_frame": True,
                "target_classes": ["face", "person"],
                "aim": "eye_line",
            },
        }
    )

    conf = 0.35
    frames = 0
    try:
        while True:
            message = await ws.receive()
            if message.get("type") == "websocket.disconnect":
                break

            t0 = time.perf_counter()
            raw: bytes | None = None
            client_t: float | None = None

            if message.get("bytes") is not None:
                raw = message["bytes"]
            elif message.get("text") is not None:
                import json

                try:
                    msg = json.loads(message["text"])
                except json.JSONDecodeError:
                    await ws.send_json({"type": "error", "error": "bad_json"})
                    continue

                mtype = msg.get("type")
                if mtype == "ping":
                    await ws.send_json({"type": "pong", "t": msg.get("t")})
                    continue
                if mtype == "hello":
                    await ws.send_json(
                        {
                            "type": "ready",
                            "platform": EDGE_PLATFORM,
                            "model": f"{face_name}+{MODEL_NAME}",
                            "client": msg.get("device"),
                        }
                    )
                    continue
                if mtype == "config":
                    if isinstance(msg.get("conf"), (int, float)):
                        conf = float(msg["conf"])
                    await ws.send_json({"type": "ack", "conf": conf})
                    continue
                if mtype == "frame":
                    b64 = msg.get("jpeg_b64") or msg.get("data")
                    if not b64:
                        continue
                    raw = base64.b64decode(b64)
                    client_t = msg.get("t")
                else:
                    await ws.send_json({"type": "error", "error": "unknown_type"})
                    continue

            if not raw:
                continue

            decoded = decode_image(raw)
            if not decoded:
                await ws.send_json(
                    {
                        "type": "focus",
                        "focus": None,
                        "detections": [],
                        "latency_ms": 0,
                        "t": client_t,
                    }
                )
                continue

            arr, w, h = decoded
            result = await asyncio.to_thread(run_detect, arr, w, h, conf)
            latency_ms = int((time.perf_counter() - t0) * 1000)
            frames += 1

            await ws.send_json(
                {
                    "type": "focus",
                    "focus": result["focus"],
                    "detections": result["detections"][:8],
                    "latency_ms": latency_ms,
                    "platform": EDGE_PLATFORM,
                    "mode": result.get("mode"),
                    "t": client_t,
                    "frames": frames,
                }
            )
    except WebSocketDisconnect:
        log.info("WS disconnect %s", peer)
    except Exception as e:
        log.exception("WS error %s: %s", peer, e)
        try:
            await ws.close()
        except Exception:
            pass
