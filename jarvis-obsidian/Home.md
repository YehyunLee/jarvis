---
tags: [moc]
---
# JARVIS — Wiki

JARVIS is a voice + vision AR assistant that runs in a browser (phone, desktop or TV). A Node **world backend** owns everything on screen; the React frontend is a **thin display**; a Python **vision service** recognises faces; **voice agents** (ElevenLabs, OpenAI, Gemini) talk to the user and drive the screen through the backend.

> **Language rule:** all web and app logic is JavaScript / TypeScript (React frontend, Node backend). Python is reserved for model logic — detection, embeddings, inference. See [[System Overview#Language boundary]].

> Start with [[System Overview]], then [[Backend Owns the Screen]].

## Map
**Overview** — [[System Overview]] · [[Ports and Processes]] · [[Running Locally]] · [[Glossary]]

**Architecture** — [[Backend Owns the Screen]] · [[Site State Model]] · [[Message Protocol]] · [[HTTP API]]

**Components**
- Display: [[Frontend Shell]] · [[HUD Bus]] · [[Site Sync]] · [[AR Scene]]
- Backend: [[World Backend]] · [[Code-Act Widgets]]
- Perception: [[Vision Service]] · [[Face Identity]]
- Voice: [[Voice Agents]] · [[Wake Word]] · [[Agent Souls]] · [[ElevenLabs Agent]]

**Flows** — [[Flow - Wake to Conversation]] · [[Flow - AI Changes the Screen]] · [[Flow - User Drags a Panel]] · [[Flow - New Face Enrolled]]

**Decisions** — [[ADR-001 Backend is the source of truth]] · [[ADR-002 SFace embeddings for face identity]] · [[ADR-003 Human, personable speech]] · [[ADR-004 Robust wake word]]

**Operations** — [[Known Issues]] · [[Changelog]]

## Repo layout
```
jarvis/
  app/
    frontend/          React + Vite + Three.js display        → [[Frontend Shell]]
    backend/           Node world server (:3001)               → [[World Backend]]
    vision-yolo/       FastAPI face/person service (:8010)     → [[Vision Service]]
    agents/            soul JSON, policies, credentials        → [[Agent Souls]]
    elevenlabs-agent/  ElevenLabs agent + tool configs (CLI)   → [[ElevenLabs Agent]]
  legacy/backend-fastapi/   old Python backend (unused)
  jarvis-obsidian/     this vault
```
