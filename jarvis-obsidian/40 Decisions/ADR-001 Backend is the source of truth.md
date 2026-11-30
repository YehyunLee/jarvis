---
tags: [decision]
status: accepted
date: 2026-11-29
---
# ADR-001 — Backend is the source of truth for the screen

**Context.** Most screen state (page, panel positions, caption, settings) lived only in the browser (React state, localStorage). The AI could not see or change it, and user toggles silently diverged from the backend's HUD flags.

**Decision.** The world backend stores everything the screen shows (`hud`, `ui`) and what it senses (`telemetry`). Displays render backend state, send user intents as `ui_patch`, and stream telemetry. Agents use `GET/PATCH /site` and `set_site`.

**Consequences.**
- Any AI, any number of displays, one consistent screen.
- Optimistic local apply + 800 ms guard keeps it responsive.
- A display without the backend can't persist changes (by design).
- Still local: chat sessions, provider/keys, settings dialog, START gesture.

See [[Backend Owns the Screen]].
