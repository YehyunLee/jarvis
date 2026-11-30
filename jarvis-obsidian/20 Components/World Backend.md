---
tags: [component, backend]
---
# World Backend

`app/backend/server.js`, `world-state.js`, `site-ui.js` — Node, HTTP + `ws` on :3001.

- **WorldState** holds entities, windows, surfaces, anchors, `hud`, `ui` (persisted to `data/world_state.json`) and `telemetry` (memory).
- `patchSite(patch, by)` → validates via `site-ui.js` → saves → caller broadcasts `site_state`.
- `setHud` enforces the panel budget server-side.
- `site()` → the `GET /site` payload.
- Tools: `render_html_file, layout_windows, announce, clear_windows, set_hud, set_site, code_act…` (see [[HTTP API]]).
- Also hosts the OpenAI voice proxy and ElevenLabs signed URLs ([[Voice Agents]]) and host metrics ([[Code-Act Widgets]]).

Protocol: [[Message Protocol]]. Principle: [[Backend Owns the Screen]].
