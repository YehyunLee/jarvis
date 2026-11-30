---
tags: [component, voice, config]
---
# ElevenLabs Agent

`app/elevenlabs-agent/` — managed with the `elevenlabs` CLI (v0.5.5).

- `agents.json` — agent ids + current version ids.
- `agent_configs/JARVIS.json` — prompt (mirrors the soul), LLM `gemini-2.5-flash`, **temperature 0.7**, `first_message`, `tool_ids` (8).
- `tool_configs/*.json` + `tools.json` — client tools: `set_hud, render_html_file, layout_windows, announce, clear_windows, code_act, set_site, get_site`.

The app overrides the prompt and first message at connect time, but **temperature and the tool list only change on push**:
```bash
elevenlabs tools push
elevenlabs agents push --agent agent_6601m8j99eezfes9qqc1qg1qygq6
```
Last push: 2026-11-29 (warm persona, temperature 0.7, set_site/get_site). The CLI warns that some widget appearance fields aren't supported — harmless for voice.
