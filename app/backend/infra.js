/**
 * Infra — the models behind each capability, resolved through their providers.
 *
 *   AGENT      personality / interaction      app/agents/*.soul.json
 *   INFRA      which model does what          app/infra/infra.json  ← this module
 *   PROVIDERS  who supplies the model         app/infra/infra.json "providers"
 *
 * Feature code asks for a capability (embedText, transcribe, writeJson) and
 * never names a model or URL. Swapping a model or provider is a config edit.
 */

const fs = require("fs");
const path = require("path");

const INFRA_PATH = process.env.JARVIS_INFRA || path.join(__dirname, "..", "infra", "infra.json");

let cache = { mtime: 0, cfg: null };
function config() {
  let mtime = 0;
  try {
    mtime = fs.statSync(INFRA_PATH).mtimeMs;
  } catch {
    /* ignore */
  }
  if (!cache.cfg || mtime !== cache.mtime) {
    cache = { mtime, cfg: JSON.parse(fs.readFileSync(INFRA_PATH, "utf8")) };
  }
  return cache.cfg;
}

/** { cap, provider, url } for a capability */
function resolve(name) {
  const cfg = config();
  const cap = cfg.capabilities?.[name];
  if (!cap) throw new Error(`infra: no capability "${name}"`);
  const provider = cfg.providers?.[cap.provider];
  if (!provider) throw new Error(`infra: capability "${name}" uses unknown provider "${cap.provider}"`);
  const url = (provider.env && process.env[provider.env]) || provider.url;
  return { cap, provider, url: url ? String(url).replace(/\/$/, "") : null };
}

/** A provider's config by name (e.g. a capability's fallback_provider) */
function provider(name) {
  const p = config().providers?.[name];
  if (!p) throw new Error(`infra: unknown provider "${name}"`);
  return p;
}

/** "pipe" = the local model child (private pipes, no port); "http" = a model box over the network */
function callModel(provider, url, p, opts) {
  if (provider.kind === "pipe") return require("./model-pipe").modelFetch(p, opts);
  return fetch(`${url}${p}`, opts);
}

/** Text → unit vectors. query=true for search queries (asymmetric models). */
async function embedText(texts, { query = false } = {}) {
  const { cap, provider, url } = resolve("text_embedding");
  if (provider.kind === "http" || provider.kind === "pipe") {
    const res = await callModel(provider, url, cap.endpoint || "/embed/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts, query, model: cap.model }),
    });
    if (!res.ok) throw new Error(`text_embedding ${res.status}`);
    return (await res.json()).vectors;
  }
  if (provider.kind === "ollama") {
    const res = await fetch(`${url}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: cap.model, input: texts }),
    });
    if (!res.ok) throw new Error(`text_embedding ${res.status}`);
    return (await res.json()).embeddings;
  }
  throw new Error(`text_embedding: provider kind "${provider.kind}" not supported`);
}

function embeddingDim() {
  return Number(resolve("text_embedding").cap.dim) || 384;
}

/** 16 kHz mono PCM16 → text */
async function transcribe(pcm, { hotwords = "" } = {}) {
  const { cap, provider, url } = resolve("speech_to_text");
  if (provider.kind !== "http" && provider.kind !== "pipe") throw new Error(`speech_to_text: provider kind "${provider.kind}" not supported`);
  const q = new URLSearchParams({ hotwords });
  const res = await callModel(provider, url, `${cap.endpoint || "/transcribe"}?${q}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: pcm,
  });
  if (!res.ok) throw new Error(`speech_to_text ${res.status}`);
  return String((await res.json()).text || "").trim();
}

/** Ask a capability's LLM for JSON (system + user prompt) */
async function writeJson(capability, { system, user, temperature = 0.2, signal }) {
  const { cap, provider, url } = resolve(capability);
  if (provider.kind === "ollama") {
    const res = await fetch(`${url}/api/chat`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(Number(cap.timeout_ms) || 120000)]) : AbortSignal.timeout(Number(cap.timeout_ms) || 120000),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cap.model,
        stream: false,
        format: "json",
        think: cap.think === true, // reasoning models: off unless the capability asks for it
        options: { temperature },
        messages: [
          ...(system ? [{ role: "system", content: system }] : []),
          { role: "user", content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${capability} ${res.status}`);
    return JSON.parse((await res.json()).message?.content || "{}");
  }
  throw new Error(`${capability}: provider kind "${provider.kind}" not supported`);
}

/** A plain chat turn: messages [{role, content}] → the model's reply text */
async function chat(capability, messages, { temperature = 0.7, signal } = {}) {
  const { cap, provider, url } = resolve(capability);
  const timeout = AbortSignal.timeout(Number(cap.timeout_ms) || 120000);
  if (provider.kind === "ollama") {
    const res = await fetch(`${url}/api/chat`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: cap.model, stream: false, think: cap.think === true, options: { temperature }, messages }),
    });
    if (!res.ok) throw new Error(`${capability}: ${provider.kind} ${res.status}`);
    return String((await res.json()).message?.content || "").trim();
  }
  throw new Error(`${capability}: provider kind "${provider.kind}" not supported`);
}

/** Call an HTTP capability's endpoint with a JSON body (e.g. browser_agent) */
async function callJson(capability, body, { signal } = {}) {
  const { cap, provider, url } = resolve(capability);
  if (provider.kind !== "http") throw new Error(`${capability}: provider kind "${provider.kind}" not supported`);
  const timeout = AbortSignal.timeout(Number(cap.timeout_ms) || 120000);
  const res = await fetch(`${url}${cap.endpoint || ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`${capability} ${res.status}`);
  return res.json();
}

const WMO = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "foggy", 48: "foggy",
  51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains", 80: "rain showers", 81: "rain showers",
  82: "heavy rain showers", 85: "snow showers", 86: "heavy snow showers", 95: "thunderstorms", 96: "thunderstorms with hail", 99: "thunderstorms with hail",
};

/** Weather for a named place: { place, current, today, tomorrow } (metric) */
async function weather(placeName, { signal } = {}) {
  const { provider } = resolve("weather");
  if (provider.kind !== "open_meteo") throw new Error(`weather: provider kind "${provider.kind}" not supported`);
  const timeout = AbortSignal.timeout(15000);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const g = await fetch(`${provider.geocode_url}/v1/search?${new URLSearchParams({ name: placeName, count: "1", language: "en", format: "json" })}`, { signal: sig }).then((r) => r.json());
  const place = g?.results?.[0];
  if (!place) throw new Error(`couldn't find a place called "${placeName}"`);
  const q = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: "temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation",
    daily: "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code",
    timezone: "auto",
    forecast_days: "2",
  });
  const f = await fetch(`${provider.url}/v1/forecast?${q}`, { signal: sig }).then((r) => r.json());
  if (!f?.current) throw new Error("no forecast returned");
  const day = (i) => ({ high: f.daily.temperature_2m_max[i], low: f.daily.temperature_2m_min[i], rain_chance: f.daily.precipitation_probability_max[i], sky: WMO[f.daily.weather_code[i]] || "mixed" });
  return {
    place: [place.name, place.admin1, place.country].filter(Boolean).join(", "),
    current: { temp: f.current.temperature_2m, feels_like: f.current.apparent_temperature, sky: WMO[f.current.weather_code] || "mixed", wind_kmh: f.current.wind_speed_10m, at: f.current.time },
    today: day(0),
    tomorrow: day(1),
    source: "Open-Meteo",
  };
}

/** What's configured (for /infra and logs) */
const newsCache = new Map(); // url → { t, xml }

/** Current headlines (optionally on a topic) from the "news" capability's RSS provider */
async function news({ topic = "", limit = 6, signal } = {}) {
  const { provider } = resolve("news");
  if (provider.kind !== "rss") throw new Error(`news: provider kind "${provider.kind}" not supported`);
  const timeout = AbortSignal.timeout(15000);
  const q = new URLSearchParams(provider.params || {});
  if (topic) q.set("q", topic);
  const url = `${provider.url}${topic ? "/search" : ""}?${q}`;
  const hit = newsCache.get(url);
  let xml;
  if (hit && Date.now() - hit.t < 5 * 60000) xml = hit.xml;
  else {
    const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) {
      if (hit) xml = hit.xml; // feed busy: the last real copy (< ~hour) beats nothing
      else throw new Error(res.status === 429 ? "the news feed is rate-limiting us — try again in a minute" : `news ${res.status}`);
    } else {
      xml = await res.text();
      newsCache.set(url, { t: Date.now(), xml });
    }
  }
  const tag = (s, t) => {
    const m = s.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`));
    return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim() : "";
  };
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, limit).map(([, s]) => {
    const source = tag(s, "source");
    let title = tag(s, "title");
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
    return { title, source, published: tag(s, "pubDate"), link: tag(s, "link") };
  });
  if (!items.length) throw new Error("no headlines came back");
  return { topic: topic || null, items, source: "Google News" };
}

function describe() {
  const cfg = config();
  return Object.fromEntries(
    Object.entries(cfg.capabilities || {}).map(([k, v]) => [k, `${v.model} @ ${v.provider}`])
  );
}

module.exports = { provider, embedText, embeddingDim, transcribe, writeJson, chat, callJson, weather, news, describe, resolve };
