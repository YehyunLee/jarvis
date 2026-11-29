"""
Multi-face tracking + persistent identity.

While visible → soft track (IoU + appearance).
When the same face returns after a gap → rematch registry by appearance
and keep the same UUID label until a gallery name is assigned.

Known people: gallery/<Name>.jpg (or gallery/<Name>/*.jpg)
Unknown people: Face-<uid> (stable), e.g. Face-a3f2
"""

from __future__ import annotations

import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import cv2
import numpy as np

log = logging.getLogger("jarvis-edge")

GALLERY_DIR = Path(__file__).resolve().parent / "gallery"
REGISTRY_PATH = Path(__file__).resolve().parent / "data" / "face_registry.json"

IOU_MATCH = 0.28
HIST_MATCH = 0.52  # active-track appearance continuity
GALLERY_MATCH = 0.62  # known-name threshold
REGISTRY_MATCH = 0.56  # re-identify enrolled unknowns
TRACK_TTL_S = 4.0  # soft track while briefly lost
REGISTRY_TTL_S = 7 * 24 * 3600  # keep unknowns ~1 week
ENROLL_HITS = 3  # frames before committing a new face to registry
MAX_REGISTRY = 80


def _iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    area_a = max(0.0, ax2 - ax1) * max(0.0, ay2 - ay1)
    area_b = max(0.0, bx2 - bx1) * max(0.0, by2 - by1)
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


def face_histogram(bgr: np.ndarray, box: tuple[float, float, float, float]) -> np.ndarray | None:
    h, w = bgr.shape[:2]
    x1, y1, x2, y2 = box
    x1i = max(0, int(x1))
    y1i = max(0, int(y1))
    x2i = min(w, int(x2))
    y2i = min(h, int(y2))
    if x2i - x1i < 12 or y2i - y1i < 12:
        return None
    crop = bgr[y1i:y2i, x1i:x2i]
    crop = cv2.resize(crop, (64, 64), interpolation=cv2.INTER_AREA)
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [24, 32], [0, 180, 0, 256])
    cv2.normalize(hist, hist, 0, 1, cv2.NORM_MINMAX)
    return hist.astype(np.float32)


def hist_score(a: np.ndarray | None, b: np.ndarray | None) -> float:
    if a is None or b is None:
        return 0.0
    return float(cv2.compareHist(a, b, cv2.HISTCMP_CORREL))


def _blend_hist(old: np.ndarray | None, new: np.ndarray | None) -> np.ndarray | None:
    if new is None:
        return old
    if old is None:
        return new
    blended = (0.65 * old + 0.35 * new).astype(np.float32)
    cv2.normalize(blended, blended, 0, 1, cv2.NORM_MINMAX)
    return blended


def _new_uid() -> str:
    return uuid.uuid4().hex[:4]


def _display_for(uid: str, name: str | None) -> str:
    if name:
        return name
    return f"Face-{uid}"


@dataclass
class RegisteredFace:
    uid: str
    hist: np.ndarray
    name: str | None = None  # gallery name when known
    hits: int = 1
    last_seen: float = field(default_factory=time.time)
    created_at: float = field(default_factory=time.time)

    @property
    def identity(self) -> str:
        return _display_for(self.uid, self.name)


@dataclass
class Track:
    track_id: int
    box: tuple[float, float, float, float]
    hist: np.ndarray | None
    uid: str
    name: str | None = None
    hits: int = 1
    enrolled: bool = False
    last_seen: float = field(default_factory=time.monotonic)

    @property
    def identity(self) -> str:
        return _display_for(self.uid, self.name)


class FaceIdentityTracker:
    def __init__(self, gallery_dir: Path = GALLERY_DIR) -> None:
        self._next_track = 1
        self._tracks: list[Track] = []
        self._registry: dict[str, RegisteredFace] = {}
        self._gallery: dict[str, list[np.ndarray]] = {}
        self._load_gallery(gallery_dir)
        self._load_registry()

    def _load_gallery(self, gallery_dir: Path) -> None:
        self._gallery = {}
        if not gallery_dir.is_dir():
            gallery_dir.mkdir(parents=True, exist_ok=True)
            log.info("Face gallery empty — put Name.jpg in %s", gallery_dir)
            return
        for path in sorted(gallery_dir.rglob("*")):
            if path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}:
                continue
            name = path.stem if path.parent == gallery_dir else path.parent.name
            name = name.strip()
            if not name or name.startswith("."):
                continue
            img = cv2.imread(str(path))
            if img is None:
                continue
            gh, gw = img.shape[:2]
            hist = face_histogram(img, (0, 0, gw, gh))
            if hist is None:
                continue
            self._gallery.setdefault(name, []).append(hist)
            log.info("Gallery enrolled · %s (%s)", name, path.name)
        log.info("Gallery identities: %s", list(self._gallery.keys()) or ["(none)"])

    def reload_gallery(self) -> list[str]:
        self._load_gallery(GALLERY_DIR)
        return list(self._gallery.keys())

    def _hist_to_list(self, hist: np.ndarray) -> list[float]:
        return hist.astype(np.float32).reshape(-1).tolist()

    def _hist_from_list(self, data: list[float]) -> np.ndarray:
        arr = np.asarray(data, dtype=np.float32)
        # 24×32 HSV hist
        if arr.size == 24 * 32:
            return arr.reshape(24, 32)
        return arr.reshape(-1, 1)

    def _load_registry(self) -> None:
        self._registry = {}
        if not REGISTRY_PATH.is_file():
            return
        try:
            raw = json.loads(REGISTRY_PATH.read_text())
            now = time.time()
            for item in raw.get("faces", []):
                uid = str(item.get("uid") or "").strip()
                hist_data = item.get("hist")
                if not uid or not isinstance(hist_data, list):
                    continue
                last_seen = float(item.get("last_seen") or now)
                if now - last_seen > REGISTRY_TTL_S:
                    continue
                face = RegisteredFace(
                    uid=uid,
                    hist=self._hist_from_list(hist_data),
                    name=item.get("name"),
                    hits=int(item.get("hits") or 1),
                    last_seen=last_seen,
                    created_at=float(item.get("created_at") or last_seen),
                )
                self._registry[uid] = face
            log.info("Face registry loaded · %d identities", len(self._registry))
        except Exception as e:
            log.warning("Face registry load failed: %s", e)
            self._registry = {}

    def _save_registry(self) -> None:
        try:
            REGISTRY_PATH.parent.mkdir(parents=True, exist_ok=True)
            faces = sorted(
                self._registry.values(),
                key=lambda f: f.last_seen,
                reverse=True,
            )[:MAX_REGISTRY]
            payload = {
                "faces": [
                    {
                        "uid": f.uid,
                        "name": f.name,
                        "hits": f.hits,
                        "last_seen": f.last_seen,
                        "created_at": f.created_at,
                        "hist": self._hist_to_list(f.hist),
                    }
                    for f in faces
                ]
            }
            REGISTRY_PATH.write_text(json.dumps(payload))
        except Exception as e:
            log.warning("Face registry save failed: %s", e)

    def _match_gallery(self, hist: np.ndarray | None) -> str | None:
        if hist is None or not self._gallery:
            return None
        best_name: str | None = None
        best = GALLERY_MATCH
        for name, hists in self._gallery.items():
            for g in hists:
                s = hist_score(hist, g)
                if s > best:
                    best = s
                    best_name = name
        return best_name

    def _match_registry(self, hist: np.ndarray | None) -> RegisteredFace | None:
        if hist is None or not self._registry:
            return None
        best: RegisteredFace | None = None
        best_s = REGISTRY_MATCH
        for face in self._registry.values():
            s = hist_score(hist, face.hist)
            if s > best_s:
                best_s = s
                best = face
        return best

    def _enroll_or_update(self, track: Track) -> None:
        if track.hist is None:
            return
        now = time.time()
        existing = self._registry.get(track.uid)
        if existing is None:
            self._registry[track.uid] = RegisteredFace(
                uid=track.uid,
                hist=track.hist.copy(),
                name=track.name,
                hits=track.hits,
                last_seen=now,
            )
            track.enrolled = True
            log.info("Face registered · %s", track.identity)
        else:
            existing.hist = _blend_hist(existing.hist, track.hist)  # type: ignore[assignment]
            existing.hits += 1
            existing.last_seen = now
            if track.name:
                existing.name = track.name
            track.enrolled = True
        # Cap size
        if len(self._registry) > MAX_REGISTRY:
            oldest = sorted(self._registry.values(), key=lambda f: f.last_seen)
            for drop in oldest[: len(self._registry) - MAX_REGISTRY]:
                self._registry.pop(drop.uid, None)
        self._save_registry()

    def _prune(self) -> None:
        now = time.monotonic()
        self._tracks = [t for t in self._tracks if now - t.last_seen <= TRACK_TTL_S]

    def update(
        self,
        bgr: np.ndarray,
        detections: list[dict[str, Any]],
        frame_w: int,
        frame_h: int,
    ) -> list[dict[str, Any]]:
        """Attach track_id + stable identity to each face detection (pixel boxes expected)."""
        self._prune()
        now = time.monotonic()
        used_tracks: set[int] = set()
        out: list[dict[str, Any]] = []

        prepared: list[tuple[dict[str, Any], tuple[float, float, float, float], np.ndarray | None]] = []
        for det in detections:
            box = (
                det["x1"] * frame_w,
                det["y1"] * frame_h,
                det["x2"] * frame_w,
                det["y2"] * frame_h,
            )
            hist = face_histogram(bgr, box)
            prepared.append((det, box, hist))

        for det, box, hist in prepared:
            best_t: Track | None = None
            best_score = 0.0
            for t in self._tracks:
                if t.track_id in used_tracks:
                    continue
                iou = _iou(box, t.box)
                hs = hist_score(hist, t.hist)
                score = iou * 0.65 + max(0.0, hs) * 0.35
                if iou >= IOU_MATCH or hs >= HIST_MATCH:
                    if score > best_score:
                        best_score = score
                        best_t = t

            if best_t is None:
                gallery_name = self._match_gallery(hist)
                registered = None if gallery_name else self._match_registry(hist)
                if gallery_name:
                    # Prefer existing registry entry that already carries this name
                    for face in self._registry.values():
                        if face.name == gallery_name:
                            registered = face
                            break
                    uid = registered.uid if registered else _new_uid()
                    name = gallery_name
                elif registered is not None:
                    uid = registered.uid
                    name = registered.name
                else:
                    uid = _new_uid()
                    name = None

                best_t = Track(
                    track_id=self._next_track,
                    box=box,
                    hist=hist,
                    uid=uid,
                    name=name,
                    enrolled=registered is not None or gallery_name is not None,
                )
                self._next_track += 1
                self._tracks.append(best_t)
                if best_t.enrolled:
                    self._enroll_or_update(best_t)
            else:
                best_t.box = box
                best_t.hist = _blend_hist(best_t.hist, hist)
                best_t.hits += 1
                best_t.last_seen = now
                # Promote unknown → gallery name when enrolled photos match
                if not best_t.name:
                    gallery_name = self._match_gallery(hist)
                    if gallery_name:
                        best_t.name = gallery_name
                # Commit new faces to the persistent registry after a few hits
                if not best_t.enrolled and best_t.hits >= ENROLL_HITS:
                    self._enroll_or_update(best_t)
                elif best_t.enrolled and best_t.hits % 8 == 0:
                    self._enroll_or_update(best_t)

            used_tracks.add(best_t.track_id)
            labeled = dict(det)
            labeled["track_id"] = best_t.track_id
            labeled["face_uid"] = best_t.uid
            labeled["identity"] = best_t.identity
            labeled["label"] = "face"
            labeled["category"] = "face"
            out.append(labeled)

        return out


_tracker: FaceIdentityTracker | None = None


def get_tracker() -> FaceIdentityTracker:
    global _tracker
    if _tracker is None:
        _tracker = FaceIdentityTracker()
    return _tracker
