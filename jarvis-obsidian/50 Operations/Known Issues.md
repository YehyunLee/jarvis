---
tags: [ops]
---
# Known Issues

- [x] ~~`/site` not in the Vite proxy~~ — fixed 2026-11-29.
- [x] ~~Face DB is app logic in Python~~ — moved to the Node backend 2026-11-29 ([[Face Identity]]).
- [ ] **Vision logic still in the browser:** `human-perception.ts` (MediaPipe face + pose → expression, biometrics, acquisition states), `focus-tracker.ts` (turns detections into perception/acquisition/biometrics readouts), `yolo-focus-tracker.ts` (in-browser YOLO fallback). Per the thin-display rule these decisions should move to the backend.
- [ ] **Entity bloat.** Every WS connect adds a user entity and none are removed — `world_state.json` had 1,607. `world_state` broadcasts carry them all. Prune offline entities.
- [ ] **Still browser-only state:** chat sessions, voice provider + keys, open settings tile, landing START.
- [ ] **SFace model not committed** (`app/vision-yolo/face_recognition_sface_2021dec.onnx`, 38 MB). Commit it or download in `npm run setup`.
- [ ] **Restart needed after pulling:** the Node backend must be restarted to serve `/vision/ws`; until then the display gets no face labels.
- [ ] **`ARCHITECTURE.md` is stale** — describes the old FastAPI backend on :8000. This vault is current.
- [ ] **Soul JSON is duplicated** in `app/agents/` and `app/frontend/public/agents/`; edit both.
- [ ] **Unmounted components:** `VoiceScope`, `HudReticle`, `HudLogPane`, `HudConversationPane`.
- [ ] **Default panel positions collide:** Perception/Code-act, Sensor/Minimap, Load gauge under Acquisition.
- [ ] Wake word needs Chrome/Edge; Safari/Firefox → tap the orb.
- [ ] Not yet browser-tested end to end: [[Site Sync]] and the new [[Wake Word]] (backend and matcher are tested).
