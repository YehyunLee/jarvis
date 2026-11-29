# Interchangeable agents (JSON only — no .env)

This folder is the **agent data plane**. Persona, wake phrases, voice, agent id, and API keys all live in JSON.

## Layout

```
public/agents/
  index.json                 # active soul + provider + file list
  credentials.json           # API keys (gitignored — copy from example)
  credentials.example.json
  *.soul.json                # one agent each (persona / wake / voice / agent_id)
  policies/hud-safety.json
```

## Credentials (replaces .env)

```bash
cp public/agents/credentials.example.json public/agents/credentials.json
# edit credentials.json → elevenlabs.apiKey
```

`agent_id` stays on the soul: `*.soul.json` → `elevenlabs.agent_id`.

## Swap agent

1. Edit `index.json` → `"active": "<soul-id>"`
2. Refresh

## Add agent

1. Copy a `*.soul.json`
2. Set `id`, wake `activation_phrases`, `soul.system_prompt`, `voice.voice_id`, `elevenlabs.agent_id`
3. List the file in `index.json` → `souls`

No TypeScript or `.env` changes required.
