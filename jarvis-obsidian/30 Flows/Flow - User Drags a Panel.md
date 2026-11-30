---
tags: [flow, frontend]
---
# Flow — User Drags a Panel

```mermaid
sequenceDiagram
  actor U as User
  participant H as HudDraggable
  participant Bus as HUD Bus
  participant S as Site Sync
  participant B as World backend
  participant D2 as Other display
  U->>H: drag (local only, no network)
  U->>H: release
  H->>Bus: setUi({panels:{perception:{x,y}}})
  Bus->>Bus: apply locally (instant)
  Bus->>S: intent
  S->>S: mark panels.perception (800 ms guard)
  S->>B: ui_patch
  B->>B: clamp + save
  B-->>S: site_state (same value — ignored)
  B-->>D2: site_state → panel moves there too
```

Related: [[Site Sync]] · [[HUD Bus]]
