---
tags: [component, frontend]
---
# Frontend Shell

`app/frontend/src/App.tsx`, `components/shell/*`

- **LandingScreen** → START (primes mic) → **JarvisShell**.
- **JarvisShell**: 56px **rail** + one page. Page and ribbon come from `ui.page` / `ui.rail_open` ([[Site State Model]]); clicks call `setUi()`.
  - `ar` (home): [[AR Scene]] + **ActiveHUD** (compass, panels in `HudDraggable`, detection boxes, code-act widget) + **StatusOrb**.
  - `chat` ChatPanel · `logs` LogsPanel (All/Agent/Voice/Emotion/Tone) · `vision` VisionDebugPanel · `settings` AgentConfigPanel (TV tiles).
- **HudDraggable**: position = `ui.panels[id]` or its default; drag is local, drop sends `setUi({panels})`.
- **StatusOrb**: position = `ui.orb`; tap wakes ([[Wake Word]]), hold 650 ms opens settings, double-click resets.
- **ToolExecutor**: connects the WS, starts [[Site Sync]], executes `tool_call`s.

Everything renders from the [[HUD Bus]]. Design canvas: board 01–10 in the Claude Design artifact.
