/**
 * Agent data layer — souls / policies loaded from public/agents/*.json
 * Code has no agent persona; swap JSON to interchange agents.
 */

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type AgentSoul = {
  schema: string;
  id: string;
  name: string;
  full_name?: string;
  address_as?: string;
  role?: string;
  tagline?: string;
  version?: string;
  identity?: Record<string, unknown>;
  voice?: {
    provider?: string;
    voice_name?: string;
    voice_id?: string;
    model_id?: string;
    stability?: number;
    similarity_boost?: number;
    speed?: number;
  };
  wake: {
    pattern?: string;
    name: string;
    /** Exact spoken lines that wake the agent — source of truth */
    activation_phrases?: string[];
    examples?: string[];
    asr_aliases?: string[];
    /** Every name that wakes the agent (e.g. ["Mekkana", "Jarvis"]) */
    names?: string[];
    /** Greetings for the agent's primary person (backend picks) */
    acknowledgments_primary?: string[];
    sleep_phrases?: string[];
    first_message: string;
    acknowledgments?: string[];
  };
  soul: {
    core?: string;
    system_prompt: string;
    /** Extra prompt per voice provider (e.g. ElevenLabs v3 audio-tag guidance) */
    voice_notes?: Record<string, string>;
  };
  tools_policy?: {
    hud_default?: string;
    max_bubble_chrome?: number;
    max_log_windows?: number;
    max_spatial_panels?: number;
    notes?: string[];
  };
  elevenlabs?: {
    agent_id?: string;
    api_key?: string;
    config_path?: string;
    tags?: string[];
  };
  meta?: Record<string, unknown>;
};

type VoiceProviderIdLike = "gemini" | "openai" | "elevenlabs" | "livekit";

export type AgentCredentialsFile = {
  schema?: string;
  provider?: VoiceProviderIdLike;
  elevenlabs?: { apiKey?: string };
  gemini?: { apiKey?: string };
  openai?: { apiKey?: string; model?: string };
  livekit?: { url?: string; token?: string };
};

type AgentCatalogFile = {
  schema?: string;
  active: string;
  provider?: VoiceProviderIdLike;
  souls: string[];
  credentials?: string;
  policies?: {
    hud_safety?: string;
  };
  notes?: string;
};

type HudSafetyPolicy = {
  system_suffix?: string;
};

type CatalogState = {
  ready: boolean;
  error: string | null;
  activeId: string;
  provider: VoiceProviderIdLike;
  souls: Map<string, AgentSoul>;
  credentials: AgentCredentialsFile;
  hudSafetySuffix: string;
};

const AGENTS_BASE = "/agents";
const STORAGE_KEY = "jarvis_active_agent_id";
const PROVIDER_STORAGE_KEY = "jarvis_voice_provider";

let runtime: CatalogState = {
  ready: false,
  error: null,
  activeId: "",
  provider: "elevenlabs",
  souls: new Map(),
  credentials: {},
  hudSafetySuffix: "",
};

type Listener = () => void;
const listeners = new Set<Listener>();

function notify() {
  listeners.forEach((l) => l());
}

function readStoredActive(souls: Map<string, AgentSoul>): string | null {
  try {
    const id = localStorage.getItem(STORAGE_KEY)?.trim();
    if (id && souls.has(id)) return id;
  } catch {
    /* ignore */
  }
  return null;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`Failed to load ${url} (${res.status})`);
  return (await res.json()) as T;
}

function validateSoul(soul: AgentSoul, path: string): boolean {
  if (!soul?.id || !soul?.soul?.system_prompt || !soul?.wake?.name) {
    console.warn("[agent-soul] invalid soul JSON:", path);
    return false;
  }
  return true;
}

/** Load catalog + souls + credentials + policies from /agents (no .env). */
export async function loadAgentCatalog(): Promise<CatalogState> {
  const catalog = await fetchJson<AgentCatalogFile>(`${AGENTS_BASE}/index.json`);
  const souls = new Map<string, AgentSoul>();

  await Promise.all(
    (catalog.souls || []).map(async (file) => {
      const path = `${AGENTS_BASE}/${file.replace(/^\//, "")}`;
      const soul = await fetchJson<AgentSoul>(path);
      if (validateSoul(soul, path)) souls.set(soul.id, soul);
    })
  );

  let credentials: AgentCredentialsFile = {};
  const credFile = catalog.credentials || "credentials.json";
  try {
    credentials = await fetchJson<AgentCredentialsFile>(
      `${AGENTS_BASE}/${credFile.replace(/^\//, "")}`
    );
  } catch (err) {
    console.warn(
      "[agent-soul] credentials.json missing — copy credentials.example.json → credentials.json",
      err
    );
  }

  let hudSafetySuffix = "";
  const safetyPath = catalog.policies?.hud_safety;
  if (safetyPath) {
    try {
      const policy = await fetchJson<HudSafetyPolicy>(
        `${AGENTS_BASE}/${safetyPath.replace(/^\//, "")}`
      );
      hudSafetySuffix = (policy.system_suffix || "").trim();
    } catch (err) {
      console.warn("[agent-soul] hud-safety policy missing:", err);
    }
  }

  // index.json is source of truth; localStorage only if catalog.active is missing
  let activeId = catalog.active;
  if (!souls.has(activeId)) {
    activeId = readStoredActive(souls) || "";
  }
  if (!souls.has(activeId)) {
    const first = souls.keys().next().value as string | undefined;
    if (!first) throw new Error("No valid agent souls in /agents");
    console.warn(`[agent-soul] active "${catalog.active}" missing; using ${first}`);
    activeId = first;
  }
  try {
    localStorage.setItem(STORAGE_KEY, activeId);
  } catch {
    /* ignore */
  }

  const provider =
    (typeof localStorage !== "undefined" &&
      (localStorage.getItem(PROVIDER_STORAGE_KEY) as VoiceProviderIdLike | null)) ||
    catalog.provider ||
    credentials.provider ||
    "elevenlabs";

  runtime = {
    ready: true,
    error: null,
    activeId,
    provider,
    souls,
    credentials,
    hudSafetySuffix,
  };
  notify();
  return runtime;
}

export function isAgentCatalogReady(): boolean {
  return runtime.ready;
}

export function getActiveAgentId(): string {
  ensureReady();
  return runtime.activeId;
}

export function setActiveAgentId(id: string) {
  ensureReady();
  if (!runtime.souls.has(id)) throw new Error(`Unknown agent soul: ${id}`);
  runtime = { ...runtime, activeId: id };
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    /* ignore */
  }
  notify();
}

export function listAgentSouls(): AgentSoul[] {
  ensureReady();
  return Array.from(runtime.souls.values());
}

export function getAgentSoul(id?: string): AgentSoul {
  ensureReady();
  const key = id || runtime.activeId;
  const soul = runtime.souls.get(key);
  if (!soul) throw new Error(`No agent soul loaded for id=${key}`);
  return soul;
}

export function getActiveAgentSoul(): AgentSoul {
  return getAgentSoul();
}

function ensureReady() {
  if (!runtime.ready) {
    throw new Error(
      "Agent catalog not loaded yet — wrap the app in <AgentCatalogProvider>"
    );
  }
}

export function agentAddressName(soul?: AgentSoul): string {
  const s = soul || getActiveAgentSoul();
  return (s.address_as || s.wake.name || s.name || "Agent").trim();
}

export function agentDisplayName(soul?: AgentSoul): string {
  const s = soul || getActiveAgentSoul();
  return (s.full_name || s.name || agentAddressName(s)).trim();
}

export function agentCaptionTag(soul?: AgentSoul): string {
  return agentAddressName(soul).toUpperCase();
}

export function agentWakeExample(soul?: AgentSoul): string {
  const s = soul || getActiveAgentSoul();
  return (
    s.wake.activation_phrases?.[0] ||
    s.wake.examples?.[0] ||
    `Hey ${agentAddressName(s)}`
  );
}

/** Activation phrases from soul JSON (empty if none listed) */
export function agentActivationPhrases(soul?: AgentSoul): string[] {
  const s = soul || getActiveAgentSoul();
  const listed = (s.wake.activation_phrases || []).map((p) => p.trim()).filter(Boolean);
  if (listed.length) return listed;
  // Fallback: build from examples if older soul JSON
  return (s.wake.examples || []).map((p) => p.trim()).filter(Boolean);
}

export function agentSleepPhrases(soul?: AgentSoul): string[] {
  const s = soul || getActiveAgentSoul();
  return (s.wake.sleep_phrases || []).map((p) => p.trim()).filter(Boolean);
}

export function agentFirstMessage(soul?: AgentSoul): string {
  const s = soul || getActiveAgentSoul();
  return s.wake.first_message || s.wake.acknowledgments?.[0] || "…";
}

export function getAgentSystemPrompt(soul?: AgentSoul, provider?: string): string {
  ensureReady();
  const s = soul || getActiveAgentSoul();
  const voice = provider && s.soul.voice_notes?.[provider] ? `\n\n${s.soul.voice_notes[provider].trim()}` : "";
  const notes = s.tools_policy?.notes?.length
    ? `\nTools policy:\n${s.tools_policy.notes.map((n) => `- ${n}`).join("\n")}`
    : "";
  const safety = runtime.hudSafetySuffix
    ? `\n${runtime.hudSafetySuffix}`
    : "";
  return `${s.soul.system_prompt.trim()}${voice}${notes}${safety}`.trim();
}

export function getAgentWakeInstruction(soul?: AgentSoul): string {
  const s = soul || getActiveAgentSoul();
  const name = agentAddressName(s);
  const acks = (s.wake.acknowledgments || [s.wake.first_message])
    .map((a) => `"${a}"`)
    .join(" / ");
  return `They just said hello to you by name (something like "${agentWakeExample(s)}"). You're ${s.full_name || s.name}; they call you ${name}. Say a quick, natural hello the way a friend would — something like ${acks}, in your own words, and don't repeat the same one every time. Don't mention the HUD, interface, panels or AR, and don't offer a menu. Then let them talk. Keep all panels and logs closed.`;
}

/** A spoken wake greeting, varied so it doesn't sound canned. */
export function agentWakeGreeting(soul?: AgentSoul): string {
  const s = soul || getActiveAgentSoul();
  const pool = (s.wake.acknowledgments || []).map((a) => a.trim()).filter(Boolean);
  if (!pool.length) return agentFirstMessage(s);
  return pool[Math.floor(Math.random() * pool.length)];
}

export function getAgentElevenLabsId(soul?: AgentSoul): string | undefined {
  if (!runtime.ready && !soul) return undefined;
  try {
    return (soul || getActiveAgentSoul()).elevenlabs?.agent_id?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** TTS voice id from active soul JSON */
export function getAgentVoiceId(soul?: AgentSoul): string | undefined {
  if (!runtime.ready && !soul) return undefined;
  try {
    return (soul || getActiveAgentSoul()).voice?.voice_id?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Default voice provider from index.json / credentials.json (not .env) */
export function getCatalogProvider(): VoiceProviderIdLike {
  if (!runtime.ready) return "elevenlabs";
  return runtime.provider || "elevenlabs";
}

/** API keys / tokens from credentials.json (+ optional per-soul api_key) */
export function getJsonVoiceCredentials(
  provider: VoiceProviderIdLike
): Record<string, string> {
  if (!runtime.ready) return {};
  const c = runtime.credentials || {};
  const out: Record<string, string> = {};

  if (provider === "elevenlabs") {
    const soulKey = getActiveAgentSoul().elevenlabs?.api_key?.trim();
    const apiKey = soulKey || c.elevenlabs?.apiKey?.trim() || "";
    const agentId = getAgentElevenLabsId() || "";
    if (apiKey) out.apiKey = apiKey;
    if (agentId) out.agentId = agentId;
  } else if (provider === "gemini") {
    const apiKey = c.gemini?.apiKey?.trim() || "";
    if (apiKey) out.apiKey = apiKey;
  } else if (provider === "openai") {
    const apiKey = c.openai?.apiKey?.trim() || "";
    const model = c.openai?.model?.trim() || "";
    if (apiKey) out.apiKey = apiKey;
    if (model) out.model = model;
  } else if (provider === "livekit") {
    const url = c.livekit?.url?.trim() || "";
    const token = c.livekit?.token?.trim() || "";
    if (url) out.url = url;
    if (token) out.token = token;
  }
  return out;
}

type AgentCatalogContextValue = {
  ready: boolean;
  error: string | null;
  activeId: string;
  souls: AgentSoul[];
  active: AgentSoul | null;
  setActiveId: (id: string) => void;
  reload: () => Promise<void>;
};

const AgentCatalogContext = createContext<AgentCatalogContextValue | null>(
  null
);

export function AgentCatalogProvider({ children }: { children: ReactNode }) {
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [booting, setBooting] = useState(!runtime.ready);

  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (!runtime.ready) {
          setBooting(true);
          await loadAgentCatalog();
        }
        if (!cancelled) {
          setError(null);
          setBooting(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Agent catalog failed");
          setBooting(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const value = useMemo<AgentCatalogContextValue>(() => {
    void tick;
    return {
      ready: runtime.ready && !booting,
      error,
      activeId: runtime.activeId,
      souls: Array.from(runtime.souls.values()),
      active: runtime.ready ? runtime.souls.get(runtime.activeId) || null : null,
      setActiveId: setActiveAgentId,
      reload: async () => {
        setBooting(true);
        try {
          await loadAgentCatalog();
          setError(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : "reload failed");
        } finally {
          setBooting(false);
        }
      },
    };
  }, [tick, error, booting]);

  if (error && !runtime.ready) {
    return createElement(
      "div",
      {
        style: {
          color: "#ffb4b4",
          fontFamily: "monospace",
          padding: 24,
          background: "#0a0608",
          minHeight: "100vh",
        },
      },
      "Agent catalog error: ",
      error,
      createElement("div", { style: { marginTop: 12, opacity: 0.7 } },
        "Put interchangeable souls in public/agents/*.soul.json and list them in index.json")
    );
  }

  if (!value.ready) {
    return createElement(
      "div",
      {
        style: {
          color: "#9ad7d4",
          fontFamily: "monospace",
          padding: 24,
          background: "#02080c",
          minHeight: "100vh",
        },
      },
      "Loading agent…"
    );
  }

  return createElement(
    AgentCatalogContext.Provider,
    { value },
    children
  );
}

export function useAgentCatalog(): AgentCatalogContextValue {
  const ctx = useContext(AgentCatalogContext);
  if (!ctx) {
    throw new Error("useAgentCatalog must be used within AgentCatalogProvider");
  }
  return ctx;
}
