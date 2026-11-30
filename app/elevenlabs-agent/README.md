# Mekkana Teknacryte · ElevenLabs Conversational AI

Intimate platonic AI companion (voice + HUD tools). JARVIS config kept as a secondary agent.

## Agents

| Name | ID | Voice |
|------|-----|-------|
| **Mekkana Teknacryte** (active) | `agent_1301m8jhyy4ff8793hc8zjca3651` | Mekkana - 1 (`95XPUDALaQL1LY3I023E`) |
| JARVIS | `agent_6601m8j99eezfes9qqc1qg1qygq6` | Eric |

- **ASR:** `scribe_realtime`
- **Wake / address as:** `Code` — e.g. `Hey Code` (soul: Mekkana Teknacryte)
- **First message:** `I'm here.`
- **Tools (client):** `set_hud`, `render_html_file`, `layout_windows`, `announce`, `clear_windows`, `code_act`

## CLI workflow

```bash
cd app/elevenlabs-agent
elevenlabs auth login          # once
elevenlabs tools push          # after editing tool_configs/
elevenlabs agents push         # after editing agent configs
elevenlabs agents pull         # sync live config back
```

## App wiring

Frontend `.env.local`:

```
VITE_ELEVENLABS_API_KEY=xi-…
VITE_ELEVENLABS_AGENT_ID=agent_1301m8jhyy4ff8793hc8zjca3651
```

Standby → say “Hey Code” → companion owns the mic.

## Soul JSON (runtime source of truth)

Frontend loads interchangeable agents from **`public/agents/`** at runtime:

- `index.json` — active id + soul file list
- `*.soul.json` — persona / wake / prompt / ElevenLabs id
- `policies/hud-safety.json` — shared HUD tool rules

Swap agents by editing JSON only — no TypeScript changes.
