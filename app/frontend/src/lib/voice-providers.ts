/**
 * Voice agent providers — credentials & agent id come from JSON only
 * (public/agents/credentials.json + active *.soul.json). No .env.
 */

import {
  getCatalogProvider,
  getJsonVoiceCredentials,
} from "./agent-soul";

export type VoiceProviderId = "gemini" | "openai" | "elevenlabs" | "livekit";

export type VoiceCredentialField = {
  key: string;
  label: string;
  placeholder: string;
  secret?: boolean;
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
    live: true,
    fields: [
      {
        key: "apiKey",
        label: "API key",
        placeholder: "Set in public/agents/credentials.json → gemini.apiKey",
        secret: true,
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
        placeholder: "Set in credentials.json → openai.apiKey",
        secret: true,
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
    blurb: "Soul JSON + credentials.json — persona, wake, voice, agent id.",
    live: true,
    fields: [
      {
        key: "apiKey",
        label: "API key",
        placeholder: "Set in credentials.json → elevenlabs.apiKey",
        secret: true,
      },
      {
        key: "agentId",
        label: "Agent ID",
        placeholder: "From active *.soul.json → elevenlabs.agent_id",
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
        placeholder: "credentials.json → livekit.url",
      },
      {
        key: "token",
        label: "Access token",
        placeholder: "credentials.json → livekit.token",
        secret: true,
      },
    ],
  },
];

const PROVIDER_KEY = "jarvis_voice_provider";
const CREDS_PREFIX = "jarvis_voice_creds_";

export function getVoiceProviderDef(id: VoiceProviderId): VoiceProviderDef {
  return VOICE_PROVIDERS.find((p) => p.id === id) ?? VOICE_PROVIDERS[0];
}

export function readVoiceProvider(): VoiceProviderId {
  if (typeof localStorage === "undefined") {
    return getCatalogProvider();
  }
  const raw = localStorage.getItem(PROVIDER_KEY);
  if (raw && VOICE_PROVIDERS.some((p) => p.id === raw)) {
    return raw as VoiceProviderId;
  }
  return getCatalogProvider();
}

export function writeVoiceProvider(id: VoiceProviderId) {
  localStorage.setItem(PROVIDER_KEY, id);
}

export type VoiceCredentials = Record<string, string>;

/**
 * Merge: JSON credentials (source of truth) → optional localStorage UI overrides.
 * Agent id always from active soul JSON.
 */
export function readVoiceCredentials(id: VoiceProviderId): VoiceCredentials {
  const fromJson = getJsonVoiceCredentials(id);
  const out: VoiceCredentials = { ...fromJson };

  let stored: VoiceCredentials = {};
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(CREDS_PREFIX + id);
      if (raw) stored = JSON.parse(raw) as VoiceCredentials;
    } catch {
      /* ignore */
    }
  }

  // Fill any missing fields from localStorage (UI paste) — JSON wins when set
  for (const [k, v] of Object.entries(stored)) {
    if (!out[k]?.trim() && v?.trim()) out[k] = v.trim();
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
}

/** Required secrets present for wake */
export function hasVoiceCredentials(
  id: VoiceProviderId,
  creds: VoiceCredentials
): boolean {
  const def = getVoiceProviderDef(id);
  return def.fields
    .filter(
      (f) =>
        f.secret ||
        f.key === "apiKey" ||
        f.key === "agentId" ||
        f.key === "token" ||
        f.key === "url"
    )
    .filter((f) => f.key !== "model")
    .every((f) => Boolean(creds[f.key]?.trim()));
}

export function geminiApiKeyFrom(creds: VoiceCredentials): string {
  return creds.apiKey?.trim() || "";
}
