---
tags: [component, backend, vision]
---
# Face Identity

`app/backend/face-identity.js`, `face-db.js`, `vision-gateway.js` — **backend (Node)**. Python only supplies embeddings ([[Vision Service]]). Decision: [[ADR-002 SFace embeddings for face identity]].

```mermaid
flowchart LR
  D[Display] -- JPEG frames --> G[Node vision gateway<br/>/vision/ws]
  G -- frames --> P[Python :8010<br/>YuNet + SFace]
  P -- boxes + embeddings --> G
  G --> I[face-identity.js<br/>track · match · enrol]
  I <--> DB[(faces.db + photos)]
  I -- crop request --> P
  G -- labelled boxes, no embeddings --> D
  I -- who is in view --> T[world telemetry.faces]
```

- **Embedding:** OpenCV SFace (128-d), aligned on YuNet landmarks — computed in Python, compared in Node. Cosine ≥ 0.40 = same person.
- **Tracking:** live tracks by IoU + embedding (≥ 0.30), kept 4 s after loss.
- **New person:** `Unknown-N` until 5 steady frames of a clear face (≥ 64 px, score ≥ 0.75) → re-check DB with the averaged embedding → new uid, embedding saved, snapshot photo (cropped by Python's `/crop`).
- **Known person:** matched instantly → `Face-xxxx` or their name; extra sample + photo from a new angle (< 0.62), max 8.
- **Names:** `data/gallery/<Name>.jpg`, `PUT /faces/:uid`, or the `name_face` tool ("remember me as Darcy" names whoever is in view).
- **Storage:** `app/backend/data/faces.db` (`faces`, `face_samples`), photos `app/backend/data/faces/<uid>/`.
- **Display:** `known-faces.ts` only formats the backend's `identity` string.

Flow: [[Flow - New Face Enrolled]].
