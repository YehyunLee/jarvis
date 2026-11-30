/**
 * Real data for the preset panels — every number on a panel comes from here.
 *
 *   weather   infra.weather (Open-Meteo) for `place`, else home (site setting) — unknown → she asks
 *   news      infra.news (Google News RSS), optional topic
 *   stats     host-metrics.collectMetrics (this machine)
 *   calendar  plans Mekkana heard (memory facts, kind "plan")
 *   notes     facts Mekkana heard (memory facts, kind "fact")
 *   clock     the system clock
 *   help      static instructions (not data)
 *
 * A source that fails gives { error } and the panel says so — never sample data.
 */

const infra = require("./infra");
const { collectMetrics } = require("./host-metrics");

const ago = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};

const ASK_HOME =
  "You don't know where home is yet, so there's no weather to show. Ask them which city they live in — " +
  "when they tell you, call code_act again with that city and it will be remembered as home.";

const loaders = {
  async weather({ place, when, home }) {
    const where = place || home?.get();
    if (!where) {
      home?.markAsked();
      return { error: "Which city? Home isn't set yet.", needHome: true, spoken: ASK_HOME };
    }
    const w = await infra.weather(where);
    const r = Math.round;
    const tomorrow = /tomorrow/i.test(when || "");
    const day = tomorrow ? w.tomorrow : w.today;
    return {
      temp: `${r(w.current.temp)}°C`,
      summary: `${w.current.sky} · ${w.place}`,
      feels: `${r(w.current.feels_like)}°C`,
      wind: `${r(w.current.wind_kmh)} km/h`,
      dayLabel: tomorrow ? "Tomorrow" : "Today",
      range: `${r(day.high)}° / ${r(day.low)}° · ${day.rain_chance}%`,
      source: `Open-Meteo · ${new Date().toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit" })}`,
      spoken: `${w.place}: ${r(w.current.temp)} degrees, ${w.current.sky}.`,
    };
  },

  async news({ topic }) {
    const n = await infra.news({ topic: topic || "", limit: 5 });
    return {
      items: n.items.map((i) => ({ h: i.title, p: [i.source, i.published && ago(Date.parse(i.published))].filter(Boolean).join(" · ") })),
      source: `${n.source}${topic ? ` · ${topic}` : ""}`,
      spoken: `Top story: ${n.items[0].title}.`,
    };
  },

  async stats() {
    const m = await collectMetrics();
    return {
      cpu: m.cpu.percent,
      cores: m.cpu.cores,
      mem: m.memory.percent,
      memLabel: `${m.memory.usedGb.toFixed(1)} GB / ${m.memory.totalGb.toFixed(0)} GB`,
      top: (m.top || []).slice(0, 3).map((p) => p.name || p.command || String(p)),
      spoken: `CPU at ${Math.round(m.cpu.percent)} percent, memory ${Math.round(m.memory.percent)} percent.`,
    };
  },

  async calendar({ memory }) {
    const plans = memory?.recent("plan", 6) || [];
    return {
      events: plans.map((p) => ({ what: `${p.who ? `${p.who}: ` : ""}${p.text}`, when: p.when || `heard ${ago(p.t)}` })),
      spoken: plans.length ? `${plans.length} plan${plans.length > 1 ? "s" : ""} I've heard about.` : "I haven't heard about any plans yet.",
    };
  },

  async notes({ memory }) {
    const facts = memory?.recent("fact", 8) || [];
    return {
      lines: facts.map((f) => ({ text: `${f.who ? `${f.who}: ` : ""}${f.text}`, meta: `heard ${ago(f.t)}` })),
      spoken: facts.length ? `The latest things I've noted.` : "I haven't noted anything yet.",
    };
  },
};

/** { data, spoken } for a panel kind; data.error when the real source failed */
async function loadPanelData(kind, opts = {}) {
  const load = loaders[kind];
  if (!load) return { data: {}, spoken: null }; // clock / help: nothing to fetch
  try {
    const d = await load(opts);
    return { data: d, spoken: d.spoken || null, needHome: !!d.needHome };
  } catch (e) {
    return { data: { error: `Couldn't get ${kind}: ${e.message}` }, spoken: null, error: e.message };
  }
}

const PANEL_KINDS = ["weather", "news", "stats", "calendar", "notes", "clock", "help"];

module.exports = { loadPanelData, PANEL_KINDS, ASK_HOME };
