---
tags: [architecture, principle]
---
# Backend Owns the Screen

> The backend keeps the state; the frontend is a thin display. The AI controls the site through the backend.

Decision record: [[ADR-001 Backend is the source of truth]].

```mermaid
flowchart TB
  subgraph Display["Each display (browser)"]
    direction TB
    UI["Components<br/>Shell · panels · orb · settings"]
    Bus["HUD Bus"]
    Sync["Site Sync"]
    UI -- "setUi / setHudChrome (local, optimistic)" --> Bus
    Bus -- "intent" --> Sync
    Sync -- "withRemote(apply)" --> Bus
    Bus -- "events" --> UI
  end
  World[("World backend<br/>hud + ui (persisted)<br/>telemetry (memory)")]
  Agent(["AI agents"])
  Sync -- "ui_patch" --> World
  Sync -- "telemetry 4 Hz" --> World
  World -- "site_state → every display" --> Sync
  Agent -- "PATCH /site · POST /tool set_site" --> World
  Agent -- "GET /site" --> World
```

## How a change happens
1. Something wants the screen to change — a user click, a drag, a key, or an AI tool call.
2. **User:** the component calls a [[HUD Bus]] setter. It applies locally at once (so it feels instant) and emits an **intent**. [[Site Sync]] sends it as `ui_patch`.
   **AI:** it calls `PATCH /site` or `POST /tool {name:"set_site"}`.
3. The [[World Backend]] validates and clamps the patch (page names, position range, panel budget), saves it, and broadcasts `site_state` to **every** display.
4. Each display applies it inside `withRemote()` so nothing echoes back.

## What the backend holds
| Kind | Examples | Stored |
|---|---|---|
| Shown (`hud`, `ui`) | page, ribbon, 13 hud flags, panel & orb positions, caption, code-act widget, layout/text scale | `world_state.json` |
| Sensed (`telemetry`) | perception, acquisition, biometrics, gauges, sensor, focus, detections, logs (80/channel), viewport | memory |
| World | floating windows, surfaces, anchors, entities | `world_state.json` |

Full field list: [[Site State Model]].

## Still local to the browser
Chat sessions, voice provider + API keys, which settings tile is open, the landing START (needs a real click for mic permission). See [[Known Issues]].
