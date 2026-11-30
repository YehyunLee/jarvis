"""
Speech emotion — model inference only.

wav2vec2 (superb/wav2vec2-base-superb-er, IEMOCAP) classifies a short clip of
the user's voice as neutral / happy / angry / sad and returns raw scores plus
simple prosody numbers. What that *means* (mood, how JARVIS should respond)
is decided in the Node backend.

Input: 16 kHz mono PCM16 (little-endian), ~1–4 s.
"""

from __future__ import annotations

import threading

import numpy as np

MODEL_ID = "superb/wav2vec2-base-superb-er"
SAMPLE_RATE = 16000
LABELS = {"neu": "neutral", "hap": "happy", "ang": "angry", "sad": "sad"}

_lock = threading.Lock()
_model = None
_extractor = None


def _load():
    global _model, _extractor
    if _model is None:
        import torch  # noqa: F401  (ensures torch backend)
        from transformers import AutoFeatureExtractor, AutoModelForAudioClassification

        _extractor = AutoFeatureExtractor.from_pretrained(MODEL_ID)
        _model = AutoModelForAudioClassification.from_pretrained(MODEL_ID)
        _model.eval()
    return _model, _extractor


def ready() -> bool:
    return _model is not None


def classify_pcm16(raw: bytes) -> dict:
    """Raw scores for one clip. Empty dict when the clip is too short."""
    audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if audio.size < SAMPLE_RATE // 2:
        return {}

    rms = float(np.sqrt(np.mean(audio**2)) + 1e-9)
    # zero-crossing rate ~ brightness / tension of the voice (prosody, not a decision)
    zcr = float(np.mean(np.abs(np.diff(np.sign(audio)))) / 2)

    import torch

    with _lock:
        model, extractor = _load()
        inputs = extractor(audio, sampling_rate=SAMPLE_RATE, return_tensors="pt")
        with torch.no_grad():
            logits = model(**inputs).logits[0]
        probs = torch.softmax(logits, dim=-1).tolist()

    scores = {
        LABELS.get(model.config.id2label[i], model.config.id2label[i]): round(p, 3)
        for i, p in enumerate(probs)
    }
    return {
        "scores": scores,
        "top": max(scores, key=scores.get),
        "rms": round(rms, 4),
        "zcr": round(zcr, 4),
        "seconds": round(audio.size / SAMPLE_RATE, 2),
    }
