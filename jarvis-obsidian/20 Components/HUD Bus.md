---
tags: [component, frontend]
---
# HUD Bus

`app/frontend/src/lib/hud-bus.ts` — an EventEmitter that every HUD component subscribes to.

| Slice | Setter | Reported as |
|---|---|---|
| chrome (13 flags) | `setHudChrome`, `clearHudChrome` | intent `{hud}` |
| ui (page, rail, panels, orb, settings) | `setUi` | intent `{page…}` |
| caption | `setSpeechCaption`, `clearSpeechCaption` | intent `{caption}` |
| code-act widget | `setSystemReadout`, `hideSystemReadout` | intent `{widget}` |
| perception, acquisition, sensor, gauges, biometrics, focus, visionDetections, logs | `update*`, `setHudFocus`, `setVisionDetections`, `hud*Log` | telemetry |

## Remote vs local
- Local calls apply immediately **and** emit `intent`.
- `withRemote(fn)` applies backend pushes without emitting intents (no echo loop).
- `onSiteIntent(fn)` — [[Site Sync]] listens here.
