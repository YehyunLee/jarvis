---
tags: [flow, voice]
---
# Flow — Wake to Conversation

```mermaid
sequenceDiagram
  actor U as User
  participant W as Wake word
  participant O as StatusOrb
  participant B as World backend
  participant V as Voice session
  participant P as Provider (ElevenLabs)
  U->>W: "Hey Jarvis"
  W->>W: rolling transcript matches greeting + name
  W->>O: onWake()
  O->>W: stop listener (free the mic)
  O->>B: POST /voice/elevenlabs/signed-url
  B-->>O: signed URL
  O->>V: connect(prompt = soul + policies, firstMessage = random greeting)
  V->>P: session
  P-->>U: "Hey — what's up?"
  U->>P: "Show me the vision page"
  P->>V: tool set_site {page:"vision"}
  V->>B: POST /tool set_site
  B-->>V: ok (page: vision)
  B-->>O: site_state → every display
  U->>P: "That's all"
  P-->>V: session ends → wake listener re-arms
```

Related: [[Wake Word]] · [[Voice Agents]] · [[Flow - AI Changes the Screen]]
