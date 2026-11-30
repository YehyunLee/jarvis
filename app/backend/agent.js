/**
 * The AGENT layer — who she is comes from the agent file, never from code.
 *
 * agents/index.json names the active agent ("active": "<id>"); its *.soul.json
 * gives the name, how to address her, wake words and persona. Change the agent
 * file (or the active id) and every prompt, log line and label follows.
 */

const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "agents");
let cache = { key: "", file: null, soul: {} };

function stamp(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** Absolute path of the active agent's soul file */
function soulPath() {
  let catalog = {};
  try {
    catalog = JSON.parse(fs.readFileSync(path.join(DIR, "index.json"), "utf8"));
  } catch {}
  const files = Array.isArray(catalog.souls) && catalog.souls.length ? catalog.souls : fs.readdirSync(DIR).filter((f) => f.endsWith(".soul.json"));
  for (const f of files) {
    const p = path.join(DIR, f);
    try {
      if (JSON.parse(fs.readFileSync(p, "utf8")).id === catalog.active) return p;
    } catch {}
  }
  return path.join(DIR, files[0] || "jarvis.soul.json");
}

/** The active agent's soul (re-read when index.json or the soul file changes) */
function soul() {
  const idx = path.join(DIR, "index.json");
  const key = `${stamp(idx)}`;
  if (cache.key !== key || !cache.file) {
    cache.file = soulPath();
    cache.key = key;
    cache.soulStamp = -1;
  }
  const s = stamp(cache.file);
  if (s !== cache.soulStamp) {
    try {
      cache.soul = JSON.parse(fs.readFileSync(cache.file, "utf8"));
    } catch {
      cache.soul = {};
    }
    cache.soulStamp = s;
  }
  return cache.soul;
}

/** What she's called in conversation (e.g. "Mekkana") */
function agentName() {
  const s = soul();
  return String(s.address_as || s.wake?.name || s.name || "the assistant").trim();
}

/** Her pronoun from the agent file (identity.pronouns), default "they" */
function agentPronoun() {
  const p = String(soul().identity?.pronouns || "").toLowerCase();
  return p.startsWith("she") ? "she" : p.startsWith("he") ? "he" : "they";
}

module.exports = { soul, soulPath, agentName, agentPronoun };
