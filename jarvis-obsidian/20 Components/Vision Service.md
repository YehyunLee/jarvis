---
tags: [component, vision]
---
# Vision Service

`app/vision-yolo/main.py` — FastAPI on :8010. **Python = model logic only** (see [[System Overview#Language boundary]]).

```mermaid
flowchart LR
  F[JPEG frame from Node gateway] --> Y{YuNet face?}
  Y -- yes --> L[landmarks] --> E[SFace embedding] --> R[boxes + embeddings]
  Y -- no --> P[YOLOv8n persons] --> R
  R --> WS[(WS reply to Node)]
```

Endpoints (called by the Node backend, not the browser): `WS /ws`, `POST /detect`, `POST /embed` (still image → faces + embeddings, for gallery photos), `POST /crop` (frame + box → snapshot JPEG), `GET /health`. No database, no identity, no app API.

- Face detector: **YuNet** (`face_detection_yunet_2023mar.onnx`), Haar fallback.
- Person fallback: **YOLOv8n** when no face.
- Aim point: horizontal centre, eye line ≈ 42 % down the face box.
- Identity: decided in the backend — [[Face Identity]].
- Browser side: `lib/vision/jetson-vision-socket.ts` streams frames to the **backend** `/vision/ws` (not to Python); `human-perception.ts` (MediaPipe Face Landmarker) gives expression/pose — **not** identity.
- Runs on Mac ("mac-sim") or Jetson (`JARVIS_EDGE_PLATFORM`).
