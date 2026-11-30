---
tags: [component, voice]
---
# Wake Word

`app/frontend/src/lib/voice/wake-word.ts` — browser `SpeechRecognition` (Chrome/Edge). Decision: [[ADR-004 Robust wake word]].

- Runs only while no voice session is live (the orb stops it before connecting so the provider gets the mic).
- **Matching:** "greeting + name". Greeting = hey/hi/hello/ok/yo/… (+ ASR slips "a", "hay"), up to 2 words before the name. Name = soul `wake.name` + `asr_aliases` + 1-edit misspellings + split words ("jar vis"). Name alone works as a short utterance ("Jarvis?").
- **Rolling transcript** of the last 4 s, so "hey" and "Jarvis" in separate results still match. All recognition alternatives are checked.
- **Sleep phrases** (final results only): "Goodbye Jarvis", "That's all"…
- **Resilience:** mic permission checked once (retried if denied); single recognizer; error backoff 0.3→4 s; watchdog restarts after 40 s of silence from the API; re-arms when the tab becomes visible.
- Cooldown 2.5 s between wakes.
