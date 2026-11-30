---
tags: [flow, architecture]
---
# Flow — AI Changes the Screen

```mermaid
sequenceDiagram
  participant A as AI agent
  participant B as World backend
  participant D1 as Display 1
  participant D2 as Display 2
  A->>B: GET /site
  B-->>A: hud, ui, telemetry (faces, detections…)
  A->>B: PATCH /site {page:"vision", caption:"Look", hud:{boxes:true}}
  B->>B: validate · clamp · panel budget · save
  B-->>A: {changed:true, hud, ui}
  par broadcast
    B-->>D1: site_state
    B-->>D2: site_state
  end
  D1->>D1: applyRemote (withRemote — no echo)
  D2->>D2: applyRemote
```

Related: [[Backend Owns the Screen]] · [[HTTP API]]
