---
tags: [architecture, reference]
---
# Site State Model

Source: `app/backend/site-ui.js` (validation) · `app/backend/world-state.js` (storage) · mirrored by `app/frontend/src/lib/hud-bus.ts`.

## `hud` — 13 flags
`reticle, boxes, minimap, perception, acquisition, biometrics, gauges, sensor, agent_log, voice_log, emotion_log, tone_log, threat`
- All `false` by default.
- Budget enforced **on the backend**: max 2 of `minimap, perception, acquisition, biometrics, gauges, sensor`; max 2 logs. Flags the patch just turned on win.
- `clear: true` turns everything off first.

## `ui`
| Field | Type | Notes |
|---|---|---|
| `page` | `ar \| chat \| logs \| vision \| settings` | `ar` = home HUD. Leaving home closes the ribbon. |
| `rail_open` | bool | home-only ribbon |
| `panels` | `{ [id]: {x, y} }` | % of viewport, clamped 2–96. ids `^[\w.-]{1,48}$`. `null` value resets one. |
| `reset_panels` | bool (patch only) | clears all positions |
| `orb` | `{x, y} \| null` | null = default dock (50, 92) |
| `caption` | `{text, visible, at}` | patch with a string; `""` hides. Max 280 chars. |
| `widget` | `{visible, intent, title, html, speech, primary_*}` | [[Code-Act Widgets]] |
| `settings` | `{layout_mode: free\|arc\|ring, text_scale: 0.75–2.2}` | applied to the [[AR Scene]] too |
| `rev` | number | increments on every change |

## `telemetry` (memory only)
`perception, acquisition, sensor, gauges, biometrics, focus, detections, viewport, logs{agent,voice,emotion,tone}, updated_at, by_entity`

## Frontend mirror (camelCase)
`UiState { page, railOpen, panels, orb, settings{layoutMode, textScale} }` + `HudChrome` flags (`agentLog` ↔ `agent_log` via `HUD_FLAG_MAP`).
