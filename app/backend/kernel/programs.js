/**
 * Programs — the executables Mekkana's kernel can run as processes (subagents).
 *
 *   think          reason about something in the background (forks memory.search
 *                  for context, waits on it, then thinks with subagent_reasoner)
 *   weather        real weather for a named place (infra "weather")
 *   news           current headlines (infra "news")
 *   browser        do something on the web in a real browser (web-agent.js)
 *   memory.search  look through what she heard (episodes, facts, lines)
 *
 * A program gets a context (pid, signal, log, send, spawn, wait, services) and
 * returns { text, ... } — text is what reaches the conversation when it's done.
 * Models come from infra (subagent_reasoner, browser_agent, …), never named here.
 */

const { MemoryStore } = require("../memory-store");
const { agentName } = require("../agent");

const programs = [
  {
    name: "memory.search",
    describe: "Search what was heard and remembered (episodes, facts, lines)",
    resource: "cpu",
    nice: 5,
    timeoutMs: 30000,
    async main(ctx, { query, k = 5 }) {
      ctx.log(`searching memory: ${query}`);
      const r = await ctx.services.memory.search(String(query || ""), { k });
      ctx.log(`${r.results.length} result(s) · ${r.lists.join(" ")}`);
      return { text: MemoryStore.summarize(r), hits: r.results.length };
    },
  },

  {
    name: "think",
    describe: "Think something through in the background (with memory as context)",
    resource: "llm",
    nice: 10,
    timeoutMs: 240000,
    async main(ctx, { task, who }) {
      const { infra, faces } = ctx.services;
      // fork a child to gather context, block on it (our llm slot is free meanwhile)
      const child = ctx.spawn("memory.search", { query: task, k: 4 });
      ctx.log(`waiting on child ${child} (memory.search)`);
      const mem = await ctx.wait(child);
      const context = mem.code === 0 ? mem.result?.text : "(memory unavailable)";
      const people = [...faces.people.values()].filter((p) => p.name).map((p) => p.name).join(", ");
      ctx.send("thinking…");
      ctx.log("reasoning");
      const out = await infra.writeJson("subagent_reasoner", {
        signal: ctx.signal,
        system:
          `You are the background mind of ${agentName()}, ${require("../agent").soul().tagline || "an AI companion in a family home"} ` +
          "Work the task out carefully, then give an answer she can say out loud in one to three short sentences — natural, no lists, no markdown. " +
          "Use what's in memory when it helps; never invent facts about people.",
        user:
          `Task${who ? ` (asked by ${who})` : ""}: ${task}\n` +
          `Now: ${new Date().toString()}\nPeople in the home: ${people || "unknown"}\n\n` +
          `What memory has that may be relevant:\n${context}\n\n` +
          'Return JSON: {"answer": what she should say, "confidence": "high"|"medium"|"low", "notes": one line on how you got there}',
      });
      if (!out?.answer) throw new Error("no answer produced");
      ctx.log(`done (${out.confidence || "?"}): ${String(out.notes || "").slice(0, 120)}`);
      return { text: String(out.answer), confidence: out.confidence || null };
    },
  },

  {
    name: "weather",
    describe: "Current weather and today/tomorrow forecast for a place",
    resource: "cpu",
    nice: 5,
    timeoutMs: 30000,
    async main(ctx, { task }) {
      const t = String(task || "");
      const m = t.match(/\b(?:in|for|at|around|over in)\s+([A-Z][\w.'-]*(?:[\s,]+[A-Z][\w.'-]*)*)/) || t.match(/\b(?:in|for|at)\s+([a-z][\w.'-]*(?:\s+[a-z][\w.'-]*)?)\s*[?.!]*$/i);
      const home = ctx.services.home;
      let named = m ? m[1].replace(/\s+(today|tomorrow|tonight|right now|now)$/i, "").trim() : null;
      if (home.isPersonName(named)) named = null; // "for Darcy" is who, not where
      if (named && home.waitingForAnswer()) {
        const saved = await home.set(named, "weather answer").catch(() => null);
        if (saved) ctx.log(`home set to ${saved}`);
      }
      const place = named || home.get();
      if (!place) {
        home.markAsked();
        ctx.log("no place named and home unknown — asking");
        const { ASK_HOME } = require("../panel-data");
        return { text: ASK_HOME, need: "home_place" };
      }
      ctx.log(`weather for ${place}`);
      const w = await ctx.services.infra.weather(place, { signal: ctx.signal });
      const c = w.current;
      const r = (x) => Math.round(x);
      const day = /\btomorrow\b/i.test(t) ? ["Tomorrow", w.tomorrow] : ["Today", w.today];
      const text =
        `${w.place}: ${r(c.temp)}°C right now (feels like ${r(c.feels_like)}°C), ${c.sky}, wind ${r(c.wind_kmh)} km/h. ` +
        `${day[0]}: high ${r(day[1].high)}°C, low ${r(day[1].low)}°C, ${day[1].sky}, ${day[1].rain_chance}% chance of rain or snow. (Open-Meteo)`;
      ctx.log(text);
      return { text, data: w };
    },
  },

  {
    name: "news",
    describe: "Current headlines, optionally on a topic (infra \"news\")",
    resource: "cpu",
    nice: 5,
    timeoutMs: 30000,
    async main(ctx, { task }) {
      const t = String(task || "");
      const m = t.match(/\b(?:news|headlines|stories)\s+(?:about|on|for|from|regarding)\s+(.+?)[?.!]*$/i) || t.match(/\b(?:about|on)\s+(.+?)\s+(?:news|headlines)\b/i) || t.match(/\b(?:latest|any)\s+(?:on|about)\s+(.+?)[?.!]*$/i);
      const topic = m ? m[1].replace(/\b(today|right now|lately|this week)\b/gi, "").trim() : "";
      ctx.log(`headlines${topic ? ` on ${topic}` : ""}`);
      const n = await ctx.services.infra.news({ topic, limit: 5, signal: ctx.signal });
      const text =
        `${topic ? `Headlines on ${topic}` : "Top headlines"} (${n.source}): ` +
        n.items.map((i, k) => `${k + 1}. ${i.title}${i.source ? ` — ${i.source}` : ""}`).join(" ");
      ctx.log(text);
      return { text, data: n };
    },
  },

  {
    name: "browser",
    describe: "Do something on the web in a real browser (search, open a site, read it)",
    resource: "browser",
    nice: 10,
    timeoutMs: 200000,
    async main(ctx, { task }) {
      const { runWebTask } = require("../web-agent");
      ctx.log(`browser task: ${task}`);
      ctx.send("on the web…");
      const r = await runWebTask(String(task), { signal: ctx.signal, onStep: (s) => ctx.log(s), by: ctx.pid });
      ctx.log(`steps: ${(r.steps || []).join(" → ")}`);
      if (r.handoff) {
        return { text: `Over to you: ${r.error}. It's open in the task browser${r.where && r.where.startsWith("phone") ? " on the phone" : ""} — I'll leave it there for you.`, url: r.url || null, handoff: true };
      }
      if (!r.success) throw new Error(r.error || "browser task failed");
      if (r.done) return { text: r.result, url: r.url || null, title: r.title || null, done: true };
      let host = "";
      try {
        host = new URL(r.url).hostname.replace(/^www\./, "");
      } catch {}
      return { text: `${r.result}${host ? ` (from ${host})` : ""}`, url: r.url || null, title: r.title || null, evidence: r.evidence || null };
    },
  },
];

/** Which program fits a delegated task (when she doesn't say) */
function pickProgram(task) {
  const t = String(task || "").toLowerCase();
  if (/\b(weather|forecast|temperature|how (cold|hot|warm)|rain(ing)?|snow(ing)?)\b/.test(t)) return "weather";
  if (/\b(news|headlines?|top stories)\b/.test(t)) return "news";
  if (/\b(look up|search (the )?(web|internet|online)|google|online|website|web ?site|browse|on the web|weather|news|stocks?|price of|open .*\.(com|org|ca))\b/.test(t)) return "browser";
  if (/\b(what did|did (anyone|someone|\w+) (say|mention)|remember when|what happened|earlier today|yesterday)\b/.test(t)) return "memory.search";
  return "think";
}

module.exports = { programs, pickProgram };
