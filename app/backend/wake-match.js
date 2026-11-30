/**
 * Wake-phrase matching on transcribed text — "greeting + name" from the soul.
 * Names come from wake.names / wake.name / activation phrases, plus ASR
 * spellings (asr_aliases) and one-letter slips of the real names.
 */

const fs = require("fs");
const path = require("path");

const { soulPath } = require("./agent"); // the active agent's file (agents/index.json)
const BASE_GREETINGS = ["hi", "hey", "hello", "ok", "okay", "yo", "morning", "evening", "afternoon", "there", "oi", "hiya"];

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

function loadWake() {
  try {
    return JSON.parse(fs.readFileSync(soulPath(), "utf8")).wake || {};
  } catch {
    return {};
  }
}

/** Build a matcher from the soul (re-read each time the soul file changes) */
function buildWakeMatcher() {
  const w = loadWake();
  const real = [w.name, ...(w.names || [])].map(norm).filter(Boolean);
  const names = new Set([...real, ...(w.asr_aliases || []).map(norm)]);
  const greetings = new Set(BASE_GREETINGS);
  for (const p of (w.activation_phrases || []).map(norm)) {
    const t = p.split(" ");
    if (t.length > 1) {
      names.add(t[t.length - 1]);
      greetings.add(t[0]);
      if (t.length > 2) greetings.add(t[t.length - 2]);
    }
  }
  names.delete("");
  const isName = (tok) =>
    !!tok &&
    (names.has(tok) || real.some((n) => n.length >= 5 && tok.length >= 4 && editDistance(tok, n) <= 1));

  /** @returns the name heard, or null */
  return function match(text) {
    const words = norm(text).split(" ").filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      const joined = i + 1 < words.length ? words[i] + words[i + 1] : undefined; // "mek kana"
      if (!isName(words[i]) && !isName(joined)) continue;
      // greeting right before the name (or one filler word between)
      if (greetings.has(words[i - 1] ?? "") || greetings.has(words[i - 2] ?? "")) return words[i];
      // spoken to by name: first word ("Mekkana, what should I bring?", "Mekkana?")
      // or last word ("what do you think, Mekkana?") — not just mentioned mid-sentence
      if (i === 0) return words[i];
      const nameLen = isName(joined) && !isName(words[i]) ? 2 : 1;
      if (i + nameLen === words.length && words.length >= 3) return words[i];
    }
    return null;
  };
}

let cached = { mtime: 0, match: null };
function wakeMatcher() {
  let mtime = 0;
  try {
    mtime = fs.statSync(soulPath()).mtimeMs;
  } catch {
    /* ignore */
  }
  if (!cached.match || mtime !== cached.mtime) cached = { mtime, match: buildWakeMatcher() };
  return cached.match;
}

/** Names for the transcriber's hotwords ("Mekkana Jarvis") */
function wakeNames() {
  const w = loadWake();
  return [...new Set([w.name, ...(w.names || [])].filter(Boolean))];
}

/**
 * Is there a request beyond the wake words? ("Hey Mekkana" → no;
 * "Mekkana, what should I bring?" → yes) — then answer it instead of greeting.
 */
function hasRequest(text) {
  const w = loadWake();
  const skip = new Set([...BASE_GREETINGS, ...[w.name, ...(w.names || []), ...(w.asr_aliases || [])].map(norm)]);
  return norm(text).split(" ").filter((t) => t && !skip.has(t)).length >= 2;
}

module.exports = { wakeMatcher, wakeNames, hasRequest, norm };
