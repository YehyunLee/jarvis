---
tags: [decision, voice]
status: accepted
date: 2026-11-29
---
# ADR-003 — Human, personable speech

**Context.** JARVIS sounded robotic: the prompt was mostly tool rules plus "precise, dry, 1–2 sentences"; greetings were fixed ("Yes?", "Listening.", "At your service."); temperature 0.4. The soul's `personality`/`speech` fields were never sent to any model.

**Decision.** Rewrite `system_prompt` as a warm, witty friend: contractions, varied openings, mood matching, memory of the conversation, occasional follow-ups, no robotic status words or read-out tool names. Six varied greetings picked at random. ElevenLabs temperature 0.7.

**Consequences.** Persona lives in `system_prompt` (the only field models see). Tool and safety rules unchanged.

See [[Agent Souls]] · [[ElevenLabs Agent]].
