---
tags: [decision, vision]
status: accepted
date: 2026-11-29
---
# ADR-002 — SFace embeddings for face identity

**Context.** Faces were "recognised" by HSV colour histograms of the crop. Lighting and head angle changed them, so the same person kept getting new UUIDs; a uid was also minted before any DB check.

**Decision.** Use OpenCV SFace 128-d embeddings aligned on YuNet landmarks; persist people in SQLite with snapshot photos; only mint a uid after 5 steady, clear frames and a second DB check.

**Update 2026-11-29.** Per the language rule, identity (tracking, matching, enrolment, DB, photos, names) moved to the Node backend; Python only computes embeddings and crops.

**Consequences.** Stable IDs across lighting, mirroring, leaving the frame and restarts (tested). Small faces (< 64 px) stay `Unknown`. Needs the 38 MB `face_recognition_sface_2021dec.onnx`. The old `face_registry.json` (histograms) can't be migrated.

See [[Face Identity]].
