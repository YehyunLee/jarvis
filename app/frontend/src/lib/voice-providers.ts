/**
 * Voice agent providers the user can pick for the wake orb.
 * Gemini Live is wired end-to-end; others store credentials and are ready for bridges.
 */

export type VoiceProviderId = "gemini" | "openai" | "elevenlabs" | "livekit";

export type VoiceCredentialField = {
  key: string;
  label: string;
  placeholder: string;
  secret?: boolean;
  envFallback?: string;
};

export type VoiceProviderDef = {
  id: VoiceProviderId;
  label: string;
  short: string;
  blurb: string;
  /** Orb can actually connect today */
  live: boolean;
  fields: VoiceCredentialField[];
};

export const VOICE_PROVIDERS: VoiceProviderDef[] = [
  {
    id: "gemini",
    label: "Gemini",
    short: "Gemini Live",
    blurb: "Google Gemini Live — mic in, voice + AR tools out.",
    live: true, // wired
    fields: [
      {
        key: "apiKey",
        label: "API key",
        placeholder: "AIza… or VITE_GEMINI_API_KEY",
        secret: true,
        envFallback: "VITE_GEMINI_API_KEY",
      },
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    short: "Realtime",
    blurb: "OpenAI Realtime API — proxied WebSocket + AR tools.",
    live: true,
    fields: [
      {
        key: "apiKey",
        label: "API key",
        placeholder: "sk-… or VITE_OPENAI_API_KEY",
        secret: true,
        envFallback: "VITE_OPENAI_API_KEY",
      },
      {
        key: "model",
        label: "Model (optional)",
        placeholder: "gpt-4o-realtime-preview",
      },
    ],
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    short: "Conv. AI",
    blurb: "ElevenLabs Conversational AI — signed URL + client tools.",
    live: true,
    fields: [
      {
        key: "apiKey",
        label: "API key",
        placeholder: "xi-… or VITE_ELEVENLABS_API_KEY",
        secret: true,
        envFallback: "VITE_ELEVENLABS_API_KEY",
      },
      {
        key: "agentId",
        label: "Agent ID",
        placeholder: "agent_… or VITE_ELEVENLABS_AGENT_ID",
        envFallback: "VITE_ELEVENLABS_AGENT_ID",
      },
    ],
  },
  {
    id: "livekit",
    label: "LiveKit",
    short: "Agents",
    blurb: "LiveKit Agents — join room, mic + remote audio + data tools.",
    live: true,
    fields: [
      {
        key: "url",
        label: "Server URL",
        placeholder: "wss://… or VITE_LIVEKIT_URL",
        envFallback: "VITE_LIVEKIT_URL",
      },
      {
        key: "token",
        label: "Access token",
        placeholder: "eyJ… or VITE_LIVEKIT_TOKEN",
        secret: true,
        envFallback: "VITE_LIVEKIT_TOKEN",
      },
    ],
  },
];

const PROVIDER_KEY = "jarvis_voice_provider";
const CREDS_PREFIX = "jarvis_voice_creds_";

function env(name?: string): string {
  if (!name) return "";
  return (import.meta.env[name] as string | undefined)?.trim() || "";
}

export function getVoiceProviderDef(id: VoiceProviderId): VoiceProviderDef {
  return VOICE_PROVIDERS.find((p) => p.id === id) ?? VOICE_PROVIDERS[0];
}

export function readVoiceProvider(): VoiceProviderId {
  if (typeof localStorage === "undefined") return "gemini";
  const raw = localStorage.getItem(PROVIDER_KEY);
  if (raw && VOICE_PROVIDERS.some((p) => p.id === raw)) {
    return raw as VoiceProviderId;
  }
  return "gemini";
}

export function writeVoiceProvider(id: VoiceProviderId) {
  localStorage.setItem(PROVIDER_KEY, id);
}

export type VoiceCredentials = Record<string, string>;

export function readVoiceCredentials(id: VoiceProviderId): VoiceCredentials {
  const def = getVoiceProviderDef(id);
  const out: VoiceCredentials = {};

  let stored: VoiceCredentials = {};
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(CREDS_PREFIX + id);
      if (raw) stored = JSON.parse(raw) as VoiceCredentials;
    } catch {
      /* ignore */
    }
  }

  // Migrate legacy Gemini key
  if (id === "gemini" && !stored.apiKey && typeof localStorage !== "undefined") {
    const legacy = localStorage.getItem("jarvis_gemini_api_key")?.trim();
    if (legacy) stored.apiKey = legacy;
  }

  for (const field of def.fields) {
    const fromStore = stored[field.key]?.trim() || "";
    const fromEnv = env(field.envFallback);
    out[field.key] = fromStore || fromEnv;
  }
  return out;
}

export function writeVoiceCredentials(id: VoiceProviderId, creds: VoiceCredentials) {
  const cleaned: VoiceCredentials = {};
  for (const [k, v] of Object.entries(creds)) {
    const t = v.trim();
    if (t) cleaned[k] = t;
  }
  localStorage.setItem(CREDS_PREFIX + id, JSON.stringify(cleaned));
  if (id === "gemini") {
    if (cleaned.apiKey) localStorage.setItem("jarvis_gemini_api_key", cleaned.apiKey);
    else localStorage.removeItem("jarvis_gemini_api_key");
  }
}

/** Required secrets present for wake */
export function hasVoiceCredentials(id: VoiceProviderId, creds: VoiceCredentials): boolean {
  const def = getVoiceProviderDef(id);
  return def.fields
    .filter((f) => f.secret || f.key === "apiKey" || f.key === "agentId" || f.key === "token" || f.key === "url")
    .filter((f) => {
      // optional model for openai
      if (f.key === "model") return false;
      return true;
    })
    .every((f) => Boolean(creds[f.key]?.trim()));
}

export function geminiApiKeyFrom(creds: VoiceCredentials): string {
  return creds.apiKey?.trim() || "";
}
