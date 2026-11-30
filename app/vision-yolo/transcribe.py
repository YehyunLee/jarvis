"""
Short-clip transcription — model inference only (faster-whisper "small", on CPU).

Used for name-based wake ("Hey Mekkana"): the backend cuts short speech bursts
from the standby mic and asks for their text; matching names and deciding to
wake happen in the Node backend. Runs on this machine.

Input: 16 kHz mono PCM16. `hotwords` nudges spelling of names (e.g. "Mekkana Jarvis").
"""

from __future__ import annotations

import threading

import numpy as np

MODEL_SIZE = "small"
_lock = threading.Lock()
_model = None


def _load():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel

        _model = WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8")
    return _model


def ready() -> bool:
    return _model is not None


def transcribe_pcm16(raw: bytes, hotwords: str = "") -> str:
    audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if audio.size < 16000 * 0.3:
        return ""
    with _lock:
        model = _load()
        segments, _ = model.transcribe(
            audio,
            language="en",
            beam_size=1,
            hotwords=hotwords or None,
            vad_filter=False,
            condition_on_previous_text=False,
        )
        return " ".join(s.text for s in segments).strip()
