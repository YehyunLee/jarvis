"""
Speaker embedding — model inference only (the voice equivalent of face_embed.py).

WavLM x-vector (microsoft/wavlm-base-plus-sv) turns a clip of someone talking
into a 512-d unit vector: same voice → vectors close together (cosine), even
across different words. Matching, enrolment and names live in the Node backend.

Input: 16 kHz mono PCM16 (little-endian).
"""

from __future__ import annotations

import threading

import numpy as np

MODEL_ID = "microsoft/wavlm-base-plus-sv"
SAMPLE_RATE = 16000

_lock = threading.Lock()
_model = None
_extractor = None


def _load():
    global _model, _extractor
    if _model is None:
        from transformers import AutoFeatureExtractor, WavLMForXVector

        _extractor = AutoFeatureExtractor.from_pretrained(MODEL_ID)
        _model = WavLMForXVector.from_pretrained(MODEL_ID)
        _model.eval()
    return _model, _extractor


def ready() -> bool:
    return _model is not None


def pcm16_to_float(raw: bytes) -> np.ndarray:
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def speech_only(audio: np.ndarray, frame: int = 400) -> np.ndarray:
    """Drop silent 25 ms frames so pauses don't dilute the voiceprint."""
    n = audio.size // frame
    if n == 0:
        return audio
    frames = audio[: n * frame].reshape(n, frame)
    energy = np.sqrt((frames**2).mean(axis=1))
    keep = energy > max(0.01, float(np.percentile(energy, 30)))
    return frames[keep].reshape(-1) if keep.any() else audio


def embed(audio: np.ndarray) -> list[float] | None:
    """512 unit floats, or None when there isn't ~0.5 s of speech."""
    audio = speech_only(audio)
    if audio.size < int(SAMPLE_RATE * 0.5):
        return None
    import torch

    with _lock:
        model, extractor = _load()
        inputs = extractor(audio, sampling_rate=SAMPLE_RATE, return_tensors="pt", padding=True)
        with torch.no_grad():
            vec = model(**inputs).embeddings[0]
        vec = torch.nn.functional.normalize(vec, dim=-1)
    return [round(float(v), 6) for v in vec.tolist()]
