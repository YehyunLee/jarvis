---
tags: [decision, voice]
status: accepted
date: 2026-11-29
---
# ADR-004 — Robust wake word

**Context.** "Hey Jarvis" worked intermittently. Causes: `getUserMedia` on every recognizer restart (gaps; a single failure stopped the listener for good); per-result matching missed "hey" / "Jarvis" split across results; `asr_aliases` unused; listener recreated whenever the orb's callback changed; restart loop with no backoff.

**Decision.** One-time mic check with retry; rolling 4 s transcript across results and alternatives; fuzzy name matching (aliases, 1-edit, split words); single recognizer with detached handlers; exponential backoff; 40 s stall watchdog; re-arm on tab visible; stable `onWake` ref in the orb.

**Consequences.** 23/23 phrase tests pass (including "a jarvis", "hey jervis", "hey jar vis"; rejecting "hey davis", "harvest moon", mid-sentence mentions). "Hey Travis" now wakes (accepted trade-off). Still Chrome/Edge only.

See [[Wake Word]].
