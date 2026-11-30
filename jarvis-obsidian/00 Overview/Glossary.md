---
tags: [overview]
---
# Glossary

- **Display** — a browser tab running the frontend. Several can be open; all render the same [[Site State Model|site state]].
- **World** — the backend's state: entities, windows, surfaces, anchors, `hud`, `ui`. See [[World Backend]].
- **Entity** — a participant in the world: a `user` (a display) or an `agent` (an AI). Entities act on the world; they don't own it.
- **HUD chrome / hud flags** — the 13 on/off overlays: reticle, boxes, minimap, perception, acquisition, biometrics, gauges, sensor, agent/voice/emotion/tone logs, threat. Max 2 "bubbles" and 2 logs at once.
- **ui** — the rest of the screen: page, ribbon, panel positions, orb, caption, widget, settings. See [[Site State Model]].
- **Telemetry** — what a display senses (vision, perception, logs, viewport). Memory only.
- **Intent / `ui_patch`** — a change the display asks the backend to make. See [[Message Protocol]].
- **Soul** — an agent persona JSON (`*.soul.json`). See [[Agent Souls]].
- **Code-act** — the agent measures the host, writes a widget as HTML, saves and mounts it. See [[Code-Act Widgets]].
- **Spatial window / panel** — an HTML panel floating in 3D in the [[AR Scene]].
- **Orb** — the arc-reactor status button; tap to wake, hold for settings, drag to move.
- **Rail / ribbon** — the 56px left navigation (Home, Chat, Logs, Vision, Settings).
