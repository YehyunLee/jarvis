"""
Wake word — model inference only (openWakeWord, pre-trained "hey_jarvis").

Runs on this machine; no audio leaves it. Each stream gets its own model
instance (openWakeWord keeps per-stream state). Returns a score per 80 ms
frame; the Node backend decides when that counts as a wake.

Input: 16 kHz mono PCM16, any chunk size.
"""

from __future__ import annotations

import numpy as np

WAKE_MODEL = "hey_jarvis"
FRAME = 1280  # 80 ms at 16 kHz — openWakeWord's native step

_ready = False


def warmup() -> None:
    global _ready
    from openwakeword.utils import download_models

    download_models([WAKE_MODEL])
    WakeStream()  # load once so the first stream is fast
    _ready = True


def ready() -> bool:
    return _ready


class WakeStream:
    """One live mic stream → wake scores."""

    def __init__(self) -> None:
        from openwakeword.model import Model

        self.model = Model(wakeword_models=[WAKE_MODEL], inference_framework="onnx")
        self.buf = np.zeros(0, dtype=np.int16)

    def feed(self, raw: bytes) -> float:
        """Add PCM16 bytes; return the highest wake score among complete frames (0 if none)."""
        self.buf = np.concatenate([self.buf, np.frombuffer(raw, dtype="<i2")])
        best = 0.0
        while self.buf.size >= FRAME:
            frame, self.buf = self.buf[:FRAME], self.buf[FRAME:]
            scores = self.model.predict(frame)
            best = max(best, float(max(scores.values())))
        return round(best, 4)

    def reset(self) -> None:
        self.model.reset()
        self.buf = np.zeros(0, dtype=np.int16)
