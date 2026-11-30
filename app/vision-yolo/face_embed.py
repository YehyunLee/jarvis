"""
Face embeddings — model logic only.

OpenCV SFace turns a face (aligned on YuNet's 5 landmarks) into a 128-d,
L2-normalised vector. Identity, matching rules, storage and APIs live in the
Node backend (app/backend/face-identity.js) — this module never sees them.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path

import cv2
import numpy as np

log = logging.getLogger("jarvis-edge")

SFACE_PATH = Path(__file__).resolve().parent / "face_recognition_sface_2021dec.onnx"

_recognizer: cv2.FaceRecognizerSF | None = None
_lock = threading.Lock()


def _get() -> cv2.FaceRecognizerSF:
    global _recognizer
    with _lock:
        if _recognizer is None:
            _recognizer = cv2.FaceRecognizerSF.create(str(SFACE_PATH), "")
            log.info("SFace embedder ready")
        return _recognizer


def embed(
    bgr: np.ndarray,
    box: tuple[float, float, float, float],
    landmarks: list[float] | None = None,
) -> list[float] | None:
    """128-d unit embedding for one face (pixel box), or None if unusable."""
    try:
        rec = _get()
        if landmarks and len(landmarks) >= 15:
            aligned = rec.alignCrop(bgr, np.asarray(landmarks[:15], dtype=np.float32).reshape(1, 15))
        else:
            h, w = bgr.shape[:2]
            x1, y1 = int(max(0, box[0])), int(max(0, box[1]))
            x2, y2 = int(min(w, box[2])), int(min(h, box[3]))
            if x2 - x1 < 24 or y2 - y1 < 24:
                return None
            aligned = cv2.resize(bgr[y1:y2, x1:x2], (112, 112))
        with _lock:
            v = rec.feature(aligned).astype(np.float32).reshape(-1)
        n = float(np.linalg.norm(v))
        if n <= 0:
            return None
        return [round(float(x), 6) for x in (v / n)]
    except Exception as e:  # model hiccup → no embedding this frame
        log.debug("embed failed: %s", e)
        return None


def crop_jpeg(
    bgr: np.ndarray,
    box: tuple[float, float, float, float],
    pad: float = 0.35,
    quality: int = 90,
) -> bytes | None:
    """Head-and-shoulders snapshot around a pixel box, encoded as JPEG."""
    h, w = bgr.shape[:2]
    x1, y1, x2, y2 = box
    bw, bh = x2 - x1, y2 - y1
    x1 = max(0, int(x1 - bw * pad))
    y1 = max(0, int(y1 - bh * pad))
    x2 = min(w, int(x2 + bw * pad))
    y2 = min(h, int(y2 + bh * pad))
    if x2 - x1 < 16 or y2 - y1 < 16:
        return None
    ok, buf = cv2.imencode(".jpg", bgr[y1:y2, x1:x2], [cv2.IMWRITE_JPEG_QUALITY, quality])
    return buf.tobytes() if ok else None
