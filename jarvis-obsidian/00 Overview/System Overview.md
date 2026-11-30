---
tags: [overview, diagram]
---
# System Overview

```mermaid
flowchart LR
  subgraph Browser["Browser — thin display (Vite :5173)"]
    Shell["Frontend Shell<br/>pages · HUD · orb"]
    Bus["HUD Bus<br/>in-memory mirror"]
    Sync["Site Sync"]
    Scene["AR Scene<br/>Three.js + CSS3D"]
    Voice["Voice session<br/>ElevenLabs / OpenAI / Gemini"]
    Wake["Wake word<br/>SpeechRecognition"]
    Cam["Camera + MediaPipe"]
  end

  subgraph Backend["World backend — Node :3001"]
    World["World state<br/>hud · ui · windows · entities"]
    Tele["Telemetry<br/>(memory only)"]
    Host["Host metrics<br/>code_act"]
    VProxy["Voice proxy<br/>OpenAI WS · ElevenLabs signed URL"]
    Faces["Face identity<br/>faces.db + photos"]
  end

  subgraph Vision["Vision service — FastAPI :8010"]
    YuNet["YuNet faces"]
    YOLO["YOLOv8n persons"]
    SFace["SFace embeddings"]
  end

  Cloud(("Voice providers<br/>ElevenLabs · OpenAI · Gemini"))
  Ext(["External AI agent"])

  Shell <--> Bus
  Bus <--> Sync
  Sync -- "ui_patch · telemetry (WS /ws)" --> World
  World -- "site_state (WS)" --> Sync
  Sync --> Tele
  Wake -- "Hey Jarvis" --> Voice
  Voice <--> Cloud
  Voice -- "set_site · set_hud · code_act (POST /tool)" --> World
  Voice -. "OpenAI audio" .-> VProxy
  Cam -- "JPEG frames (WS /vision/ws)" --> Faces
  Faces -- "frames" --> YuNet
  YuNet --> SFace
  SFace -- "boxes + embeddings" --> Faces
  YOLO -- "person boxes" --> Faces
  Faces -- "labelled boxes" --> Bus
  Ext -- "GET /site · PATCH /site" --> World
  World --> Host
  Scene <--> Bus
```

## The three rules
1. **The backend owns the screen.** Everything shown lives in the world state; the browser renders it. See [[Backend Owns the Screen]].
2. **The browser reports, it doesn't decide.** User clicks become `ui_patch` intents; sensors become `telemetry`. See [[Message Protocol]].
3. **Agents act through the backend.** Any AI — the in-browser voice agent or an external one — reads `GET /site` and writes `PATCH /site` / `POST /tool`. See [[HTTP API]].

## Language boundary
| Layer | Language | Owns |
|---|---|---|
| Display | TypeScript (React, Vite, Three.js) | rendering, user input, sensing |
| World backend | JavaScript (Node) | **all** app state, storage, APIs, business rules |
| Vision service | Python | **model logic only** — detection (YuNet, YOLO), embeddings (SFace) |

Python takes frames in and returns model outputs. It owns no databases, app endpoints or rules — face identity moved to the backend on 2026-11-29 ([[Face Identity]]).

## Processes
| Process | Tech | Port | Note |
|---|---|---|---|
| Display | React 18 + Vite + Three.js | 5173 | [[Frontend Shell]] |
| World backend | Node + `ws` | 3001 | [[World Backend]] |
| Vision | FastAPI + OpenCV + Ultralytics | 8010 | [[Vision Service]] |

Details: [[Ports and Processes]].
