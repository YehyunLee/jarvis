---
tags: [flow, vision]
---
# Flow — New Face Enrolled

```mermaid
flowchart TD
  A[Face detected by YuNet] --> B[SFace embedding<br/>aligned on landmarks]
  B --> C{Continues a live track?}
  C -- yes --> D[update track]
  C -- no --> E[new track]
  D & E --> F{Gallery name match?}
  F -- yes --> K[identity = name]
  F -- no --> G{Face DB match ≥ 0.40?}
  G -- yes --> H[same uid → Face-xxxx / name]
  G -- no --> I[Unknown-N, count steady frames]
  I -- "5 clear frames" --> J[check DB again with averaged embedding]
  J -- still new --> N[new uid · snapshot photo · save embedding]
  J -- match --> H
  H --> S{new angle? sim < 0.62}
  S -- yes --> T[add sample + photo, max 8]
```

Related: [[Face Identity]] · [[Vision Service]]
