"""
Text embeddings — model inference only (BAAI/bge-small-en-v1.5, 384-d, CPU).

Used by the backend's memory index: every remembered sentence gets a vector;
search queries get one too (with bge's query instruction). Indexing, ranking
and storage all happen in the Node backend.
"""

from __future__ import annotations

import threading
from typing import List

import numpy as np

MODEL_ID = "BAAI/bge-small-en-v1.5"  # default; the backend's infra config picks the model
DIM = 384
# bge models want this instruction on search queries (not on stored passages)
QUERY_PREFIX = {"bge": "Represent this sentence for searching relevant passages: "}

_lock = threading.Lock()
_models: dict = {}  # model id → (tokenizer, model)


def _load(model_id: str = MODEL_ID):
    if model_id not in _models:
        import torch
        from transformers import AutoModel, AutoTokenizer

        _models[model_id] = (AutoTokenizer.from_pretrained(model_id), AutoModel.from_pretrained(model_id).eval())
        torch.set_grad_enabled(False)
    return _models[model_id]


def ready() -> bool:
    return bool(_models)


def embed(texts: List[str], query: bool = False, model_id: str = MODEL_ID) -> List[List[float]]:
    """Unit-length vectors (cosine = dot product). query=True adds the model's search instruction."""
    if not texts:
        return []
    import torch

    with _lock:
        tok, model = _load(model_id)
        prefix = next((p for k, p in QUERY_PREFIX.items() if k in model_id.lower()), "") if query else ""
        batch = [prefix + t for t in texts]
        enc = tok(batch, padding=True, truncation=True, max_length=256, return_tensors="pt")
        with torch.no_grad():
            out = model(**enc).last_hidden_state[:, 0]  # bge uses the CLS token
        vecs = torch.nn.functional.normalize(out, p=2, dim=1).cpu().numpy().astype(np.float32)
    return vecs.tolist()
