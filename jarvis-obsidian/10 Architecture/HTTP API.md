---
tags: [architecture, reference, api]
---
# HTTP API

## World backend (:3001)
| Method | Path | Purpose |
|---|---|---|
| GET | `/site` | Full screen picture: `hud, ui, telemetry, windows, displays_online, last_mutation` |
| PATCH/POST | `/site` | Change the screen (any [[Site State Model]] fields). `entity_id` optional. |
| POST | `/tool` | Run a tool. `set_site`/`navigate` and `set_hud` are applied by the backend; others are fanned out to displays as `tool_call`. |
| GET | `/faces` | everyone in the face DB + who is in view |
| GET | `/faces/:uid/photo` | profile snapshot |
| PUT | `/faces/:uid` `{"name": "…"}` | name someone |
| DELETE | `/faces/:uid` | forget someone (DB rows + photos) |
| POST | `/faces/reload-gallery` | re-read `data/gallery/` |
| POST | `/tool` `name_face {name, uid?}` | name a person (no uid = most prominent face in view) |
| WS | `/vision/ws` | camera frames in, labelled boxes out ([[Face Identity]]) |
| GET | `/world` | Raw world state |
| GET | `/host/metrics` · POST `/host/code_act` | [[Code-Act Widgets]] |
| GET | `/host/widgets` · `/host/widgets/active` · DELETE `/host/widgets/active` | saved widgets |
| POST | `/voice/elevenlabs/signed-url` | [[Voice Agents]] |
| WS | `/voice/openai` | OpenAI Realtime proxy |
| GET | `/health` | liveness |

```bash
curl localhost:3001/site
curl -X PATCH localhost:3001/site -H 'content-type: application/json' \
  -d '{"page":"vision","caption":"Have a look","hud":{"boxes":true}}'
```

## Vision service (:8010) — model logic only, called by the backend
| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | detector + embedder status |
| POST | `/detect` | one JPEG → detections |
| WS | `/ws` | frame stream |
| POST | `/embed` | still image → faces + embeddings (backend uses it for gallery photos) |
| POST | `/crop` | frame + normalised box → snapshot JPEG |
