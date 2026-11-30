---
tags: [component, voice]
---
# Voice Agents

`app/frontend/src/lib/voice/*`, `contexts/VoiceAgentContext.tsx`

| Provider | Transport | Tools declared in |
|---|---|---|
| **ElevenLabs** (default) | `@elevenlabs/client`, signed URL from `POST /voice/elevenlabs/signed-url` | ElevenLabs server ([[ElevenLabs Agent]]) + `buildElevenLabsClientTools()` |
| **OpenAI Realtime** | WS via backend proxy `/voice/openai` | `OPENAI_JARVIS_TOOLS` |
| **Gemini Live** | `@google/genai` in browser | `gemini-session.ts` declarations |
| LiveKit | optional | — |

- Persona prompt: `getAgentSystemPrompt()` = soul `system_prompt` + tools policy notes + HUD safety suffix ([[Agent Souls]]). All providers receive it.
- Tools run in the browser (`executeJarvisTool`) but screen changes go **through the backend**: `set_hud`, `set_site` → `POST /tool`; `get_site` → `GET /site`.
- Wake: [[Wake Word]]. Greeting varies (random pick from `acknowledgments`).
