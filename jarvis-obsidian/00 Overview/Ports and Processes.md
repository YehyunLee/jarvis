---
tags: [overview, ops]
---
# Ports and Processes

| Service | Port | Started by | Vite proxy path |
|---|---|---|---|
| Vite dev server (display) | 5173 | `npm run dev:client` | — |
| World backend | 3001 (`AGENT_PORT`) | `npm run dev:server` | `/ws` (WS), `/tool`, `/world`, `/site`, `/host`, `/voice` (WS), `/health`, `/mock` |
| Vision service | 8010 | `npm run dev:vision` | `/vision/*` → strips prefix, WS on `/vision/ws` |


`npm run dev` in `app/frontend` runs all three with `concurrently` (web, agent, yolo).

## Persistent data
| Path | Owner | Content |
|---|---|---|
| `app/backend/data/world_state.json` | [[World Backend]] | hud, ui, windows, surfaces, anchors, entities |
| `app/backend/data/widgets/` | [[Code-Act Widgets]] | saved widget HTML + index |
| `app/vision-yolo/data/faces.db` | [[Face Identity]] | SQLite: `faces`, `face_samples` |
| `app/vision-yolo/data/faces/<uid>/` | [[Face Identity]] | snapshot photos |
| `app/agents/*.json` (+ `frontend/public/agents/` copy) | [[Agent Souls]] | persona, wake, voice, credentials |
