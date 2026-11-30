---
tags: [ops]
---
# Changelog

## 2026-11-29
- **Design canvas** updated to match the build (10 boards: viewport, zones, system, acquisition, microcopy, chat, logs, vision, settings, onboarding).
- **Persona** — warm, human speech; varied greetings; ElevenLabs temperature 0.7. [[ADR-003 Human, personable speech]]
- **Face identity** — SFace embeddings, SQLite face DB, snapshot photos, `/faces` API. [[ADR-002 SFace embeddings for face identity]]
- **Backend owns the screen** — `ui` + `telemetry` in the world, `GET/PATCH /site`, `set_site`/`get_site` tools, `site_state`/`ui_patch`/`telemetry` messages, server-side panel budget, infinite WS reconnect. [[ADR-001 Backend is the source of truth]]
- **ElevenLabs** — pushed tools `set_site`, `get_site` and new JARVIS version (verified live).
- **Wake word** — rewritten for reliability. [[ADR-004 Robust wake word]]
- **Face identity → backend** — Python returns embeddings only; Node owns tracking, matching, enrolment, `faces.db`, photos, `/faces` API, `name_face` tool and the `/vision/ws` gateway. Existing DB migrated. [[Face Identity]]
- **Wiki** — this vault.

## Earlier (git)
`f5c7fe4` agent configs, HUD policies, host metrics, spatial widgets · `2483d17` multi-provider voice, full-screen settings · `1b0dc1f` unify Vite + world backend · `a2a532b` drag-plane fix · `787c900` restructure into `app/`.
