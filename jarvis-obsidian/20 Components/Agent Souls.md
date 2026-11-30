---
tags: [component, voice, config]
---
# Agent Souls

`app/agents/*.soul.json` (copied to `app/frontend/public/agents/` — keep both in sync), loaded by `lib/agent-soul.ts`. `index.json` picks the active soul + provider.

| Field | Used for |
|---|---|
| `wake.name`, `activation_phrases`, `asr_aliases`, `sleep_phrases` | [[Wake Word]] |
| `wake.first_message`, `acknowledgments` | spoken greeting (random) |
| `soul.system_prompt` | **the only persona text the models see** |
| `tools_policy.notes` | appended to the prompt |
| `voice.*` | TTS voice |
| `elevenlabs.agent_id` | [[ElevenLabs Agent]] |
| `personality`, `speech`, `relationship` | documentation only — not sent to models |

`policies/hud-safety.json` → `system_suffix` appended to every prompt (panel budget, no unprompted panels…).

Active souls: **JARVIS** (warm, witty friend — [[ADR-003 Human, personable speech]]) and **Mekkana Teknacryte**.
