/**
 * code_act — the agent's one action tool. The backend decides what to do.
 *
 * The voice agent passes what the user said (`query`) and, when it knows,
 * an explicit `action` (+ `name` / `fact`). This module resolves that into a
 * concrete backend action:
 *
 *   "I am Darcy" / "call me Darcy"      → name_face        (face in view ↔ name)
 *   "remember that I like espresso"     → remember_person  (note on person in view)
 *   "what do you know about Darcy"      → recall_person
 *   "what do you see" / "who is here"   → look
 *   "cpu usage" / "memory" / "stats"    → metrics widget   (host-metrics.js)
 *   "show the weather / news / my plans" → show_panel      (panel-data.js — real data only)
 */

const { normDirection } = require("./panel-move");

const ACTIONS = [
  "name_face",
  "remember_person",
  "correct_note",
  "archive",
  "search_memory",
  "delegate",
  "tasks",
  "cancel_task",
  "recall_person",
  "look",
  "metrics",
  "show_panel",
  "set_home",
  "move_panel",
  "standby",
  "set_style",
  "emotion_reading",
  "look_to_talk",
];
// Background work (the kernel runs it as a subagent process)
const TASKS_RE = /\b(what are you (working on|doing in the background)|any(thing)? running|what'?s running|background tasks?|how'?s (that|the) task( going)?|status of (that|the) task)\b/i;
const CANCEL_RE = /\b(cancel|stop|kill|abort|never ?mind) (that|the|this|it|my)? ?(task|search|lookup|look-up|job|background|thing you'?re doing)\b/i;
const DELEGATE_RE = /\b(?:look (?:it |that )?up|look into|research|find out|figure out|work out|think (?:about|through)|dig into|check (?:online|the web|on the web)|search (?:the )?(?:web|internet|online) for|google|in the background)\b[,:]?\s*(.*)/i;
/** "look up the weather in Toronto" → "look up the weather in Toronto" (the whole ask is the task) */
function delegateFrom(text) {
  const m = String(text || "").match(DELEGATE_RE);
  return m ? String(text).trim().replace(/[.!?]+$/, "") : null;
}

// Asking about something said / happened earlier → search memory
const SEARCH_RE = /\b(what did (\w+ )?(say|said|mention|tell|talk)|did (anyone|someone|\w+) (say|mention|talk|tell)|when did (we|i|you|\w+) (talk|say|mention|discuss|plan)|who (said|mentioned|talked)|what (was|were) (we|they|\w+) (talking|saying|planning)|do you remember (what|when|who|if|where)|remind me (what|when|who)|what happened (today|yesterday|earlier|this|last|on)|what (are|were) (we|our) plans?|what did we plan)\b/i;
const LOOK_RE = /\blook[\s-]?(to|and)[\s-]?talk\b/i;
const EMOTION_OFF_RE = /\b(stop|don'?t|do not|turn off|disable|quit|no more)\b.*\b(read|reading|track|tracking|watch|watching|analy[sz]e|analy[sz]ing|detect|detecting)\b.*\b(emotions?|mood|moods|feelings?|face|expressions?)\b/i;
const EMOTION_ON_RE = /\b(start|turn on|enable|resume)\b.*\b(emotion|mood|feeling|expression)/i;
const STANDBY_RE = /\b(stand ?by|go to sleep|sleep now|goodbye|good night|that'?s all|you can rest|go away)\b/i;
const MOVE_VERB = /\b(move|put|bring|push|shift|slide|nudge|drag|place)\b/i;
const METRICS_RE = /\b(cpu|processor|cores?|load|ram|memory|mem|disk|storage|system|stats?|host|machine|usage|performance)\b/i;

// Words that follow "I am / I'm" but are not names ("I'm tired", "I'm back")
const NOT_NAMES = new Set(
  (
    "a an the not so very just really here there back home fine good great ok okay alright tired busy " +
    "ready done sure sorry happy sad hungry bored going trying looking working thinking leaving coming " +
    "talking asking wondering doing feeling getting still also at in on with from to now currently"
  ).split(" ")
);

const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);

function cleanName(raw) {
  const words = String(raw || "")
    .replace(/[^\p{L}\p{M}' -]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3);
  if (!words.length || NOT_NAMES.has(words[0].toLowerCase())) return null;
  // Stop at the first filler word: "I'm Darcy and I like coffee" → Darcy
  const out = [];
  for (const w of words) {
    if (NOT_NAMES.has(w.toLowerCase()) || /^(and|but|by|the)$/i.test(w)) break;
    out.push(cap(w));
  }
  return out.join(" ").slice(0, 64) || null;
}

/**
 * A correction to something remembered:
 *   "forget that I have a dog"                       → remove that note
 *   "it's not an annoying brother, it's an annoying little sister" → replace
 *   "that's wrong — I have an annoying little sister" → replace the closest note
 */
function correctionFrom(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  let m = t.match(/\bforget (?:that |about )?(.{3,200})/i);
  if (m) return { wrong: m[1].replace(/[.!?]+$/, ""), fact: null };
  m = t.match(/(?:\bnot|n't)(?: have| has| got)? (?:a |an |my )?(.{3,120}?)[,;—-]+ ?(?:it'?s |it is |but |i have |i've got |he has |she has |actually |rather )+(.{3,200})/i);
  if (m) return { wrong: m[1].trim(), fact: m[2].replace(/[.!?]+$/, "").trim() };
  m = t.match(/\b(?:that'?s (?:wrong|not right|not true)|correction|fix (?:that|the note))[,:;.— -]+(.{3,200})/i);
  if (m) return { fact: m[1].replace(/^(actually|it'?s)\s+/i, "").replace(/[.!?]+$/, "").trim() };
  return null;
}

const HOME_RE = /\b(?:(?:i|we) live in|home is(?: in)?|(?:i'?m|i am|we'?re|we are) (?:based |living )?in|(?:my|our) home(?: city)? is)\s+([A-Za-z][\w.'-]*(?:[\s,]+[A-Z][\w.'-]*)*)/i;
/** "we live in Ottawa" → "Ottawa" */
const HOME_AS_RE = /\b(?:save|set|make|use|remember|keep)\s+([A-Z][\w.'-]*(?:[\s,]+[A-Z][\w.'-]*)*)\s+as\s+(?:my |our |the |your )?home\b/;
function homeFrom(text) {
  const m = String(text || "").match(HOME_AS_RE) || String(text || "").match(HOME_RE);
  return m ? m[1].replace(/[.!?,]+$/, "").replace(/\s+(right now|now|today|these days|at the moment)$/i, "").trim() : null;
}

const SHOW_RE = /\b(show|display|put up|pull up|bring up|open)\b|\b(change|switch|set|update)\b.*\b(weather|forecast|news)\b.*\b(to|for)\b|\bput\b.*\bon (the |my )?(screen|display|hud)\b/i;
const PANEL_WORDS = [
  ["weather", /\b(weather|forecast)\b/i],
  ["news", /\b(news|headlines)\b/i],
  ["calendar", /\b(calendar|plans|schedule|agenda)\b/i],
  ["notes", /\b(notes|what you('ve)? noted)\b/i],
  ["clock", /\b(clock|the time)\b/i],
  ["help", /\b(help|how to use)\b/i],
];
/** "show the weather in Ottawa" → { panel: "weather", place: "Ottawa" } */
function panelFrom(text) {
  const t = String(text || "");
  const hit = PANEL_WORDS.find(([, re]) => re.test(t));
  if (!hit) return null;
  const out = { panel: hit[0] };
  const place = t.match(/\b(?:in|for|at|to)\s+([A-Z][\w.'-]*(?:[\s,]+[A-Z][\w.'-]*)*)/);
  if (hit[0] === "weather" && place) out.place = place[1].replace(/\s+(Today|Tomorrow|Tonight)$/, "");
  if (hit[0] === "weather" && /\btomorrow\b/i.test(t)) out.when = "tomorrow";
  const topic = t.match(/\b(?:news|headlines)\s+(?:about|on)\s+(.+?)[?.!]*$/i);
  if (hit[0] === "news" && topic) out.topic = topic[1];
  return out;
}

/**
 * @param {{ query?: string, action?: string, name?: string, fact?: string }} input
 * @returns {{ action: string, args: object }}
 */
function resolveAction(input = {}) {
  const query = String(input.query || input.intent || "").trim();
  const explicit = String(input.action || "").trim().toLowerCase();

  if (ACTIONS.includes(explicit)) {
    const args = { name: input.name, fact: input.fact, uid: input.uid };
    if (explicit === "name_face" && !args.name) args.name = nameFrom(query) || introducedName(query);
    if (explicit === "remember_person" && !args.fact) args.fact = factFrom(query) || query;
    if (explicit === "recall_person" && !args.name) args.name = recallFrom(query);
    if (explicit === "search_memory") args.query = input.query || query;
    if (explicit === "delegate") Object.assign(args, dropEmpty({ task: input.task || query, program: input.program }));
    if (explicit === "cancel_task") Object.assign(args, dropEmpty({ pid: input.pid }));
    if (explicit === "archive") Object.assign(args, dropEmpty({ text: input.text || query, topic: input.topic }));
    if (explicit === "correct_note") Object.assign(args, dropEmpty({ wrong: input.wrong }), input.fact === undefined ? correctionFrom(query) || {} : {});
    if (explicit === "set_home") Object.assign(args, dropEmpty({ place: input.place || homeFrom(query) }));
    if (explicit === "show_panel") {
      // a planner-supplied place/topic counts only if they actually said it ("place: weather" is a guess, not a place)
      const said = (v) => v && query.toLowerCase().includes(String(v).toLowerCase()) && !PANEL_WORDS.some(([, re]) => re.test(String(v)));
      Object.assign(args, dropEmpty({ panel: input.panel, when: input.when }), said(input.place) ? { place: input.place } : {}, said(input.topic) ? { topic: input.topic } : {}, panelFrom(query) || {});
    }
    if (explicit === "move_panel") Object.assign(args, moveFrom(query), dropEmpty({ target: input.target, direction: input.direction, amount: input.amount }));
    if (explicit === "set_style") Object.assign(args, dropEmpty({ style: input.style || styleFrom(query)?.style, name: input.name || styleFrom(query)?.name }));
    if (explicit === "look_to_talk") args.enabled = input.enabled !== undefined ? input.enabled !== false && input.enabled !== "false" : !/\b(off|stop|disable)\b/i.test(query);
    if (explicit === "emotion_reading") args.enabled = input.enabled !== undefined ? input.enabled !== false && input.enabled !== "false" : !EMOTION_OFF_RE.test(query);
    return { action: explicit, args, query };
  }

  const q = query.toLowerCase();
  if (LOOK_RE.test(query)) {
    return { action: "look_to_talk", args: { enabled: !/\b(off|stop|disable|don'?t|no)\b/i.test(query) }, query };
  }
  if (EMOTION_OFF_RE.test(query)) return { action: "emotion_reading", args: { enabled: false }, query };
  if (EMOTION_ON_RE.test(query)) return { action: "emotion_reading", args: { enabled: true }, query };
  if (STANDBY_RE.test(query)) return { action: "standby", args: {}, query };
  const st = styleFrom(query);
  if (st) return { action: "set_style", args: st, query };
  const homePlace = homeFrom(query);
  if (homePlace) return { action: "set_home", args: { place: homePlace }, query };
  const panel = SHOW_RE.test(query) ? panelFrom(query) : null;
  if (panel) return { action: "show_panel", args: panel, query };
  if (MOVE_VERB.test(query)) {
    const mv = moveFrom(query);
    if (mv.direction) return { action: "move_panel", args: { ...mv, ...dropEmpty({ target: input.target, amount: input.amount }) }, query };
  }
  const name = nameFrom(query);
  if (name) return { action: "name_face", args: { name }, query };

  if (SEARCH_RE.test(query)) return { action: "search_memory", args: { query }, query };
  if (TASKS_RE.test(query)) return { action: "tasks", args: {}, query };
  if (CANCEL_RE.test(query)) return { action: "cancel_task", args: {}, query };
  const work = delegateFrom(query);
  if (work) return { action: "delegate", args: { task: work }, query };

  const fix = correctionFrom(query);
  if (fix) return { action: "correct_note", args: { ...fix, name: input.name }, query };

  const fact = factFrom(query);
  if (fact) return { action: "remember_person", args: { fact, name: input.name }, query };

  if (/\b(what (do|can) you see|who('s| is) (here|there|this|that|in front|around|with me)|look at|can you see|do you (see|recognise|recognize|know) me|who am i)\b/.test(q)) {
    return { action: "look", args: {}, query };
  }

  const recall = recallFrom(query);
  if (recall) return { action: "recall_person", args: { name: recall }, query };

  if (!query || METRICS_RE.test(query)) return { action: "metrics", args: {}, query: query || "system" };
  return { action: "unknown", args: {}, query };
}

/** "this is my friend Sam" — only used when the agent explicitly asked to name someone */
function introducedName(text) {
  const m = String(text || "").match(/\b(?:this is|that's|that is|meet)\s+(?:my\s+\w+\s+)?([\p{L}][\p{L}\p{M}' -]{0,60})/iu);
  return m ? cleanName(m[1]) : null;
}

const dropEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));

/** "move the weather panel a bit to my left" → { target: "weather panel", direction: "left", amount: "small" } */
function moveFrom(text) {
  const s = String(text || "");
  const direction = normDirection(s);
  const amount = /\b(a (little )?bit|slightly|a little|nudge)\b/i.test(s) ? "small" : /\b(a lot|way|all the way|much)\b/i.test(s) ? "large" : undefined;
  const m = s.match(/\b(?:move|put|bring|push|shift|slide|nudge|drag|place)\s+(.*?)\s*(?:\b(?:a (?:little )?bit|slightly|a little|a lot|way|much)\b\s*)?(?:\b(?:to|towards?|toward|over|in|on)\b\s+)?(?:\b(?:the|my|your)\b\s+)?\b(left|right|up|down|higher|lower|closer|nearer|farther|further|away|back|front|center|centre|middle)\b/i);
  let target = m ? m[1] : "";
  target = target.replace(/\b(the|a|an|that|this|it|panel|window|over|please)\b/gi, " ").replace(/\s+/g, " ").trim();
  return dropEmpty({ target, direction: direction || undefined, amount });
}

/** "talk to Iris more simply" / "speak slower with me" → { name?, style } */
function styleFrom(text) {
  const m = String(text || "").match(/\b(?:talk|speak)\s+(?:to|with)\s+([\p{L}][\p{L}'-]*)\s+(.{3,200})/iu);
  if (!m) return null;
  const who = m[1].toLowerCase();
  const style = m[2].trim().replace(/[.!?]+$/, "");
  return who === "me" ? { style } : { name: cap(m[1]), style };
}

function nameFrom(text) {
  const m = String(text || "").match(
    /\b(?:i am|i'm|im|my name is|my name's|name's|call me|remember me as)\s+([\p{L}][\p{L}\p{M}' -]{0,60})/iu
  );
  return m ? cleanName(m[1]) : null;
}

function factFrom(text) {
  const m = String(text || "").match(/\b(?:remember|note|don't forget)(?: that)?\s+(?!me as\b)(.{3,300})/i);
  return m ? m[1].trim().replace(/[.!?]+$/, "") : null;
}

function recallFrom(text) {
  const m = String(text || "").match(
    /\b(?:what do you (?:know|remember) about|tell me about|who is|who's|do you remember)\s+([\p{L}][\p{L}\p{M}'-]{1,40})/iu
  );
  if (!m) return null;
  const w = m[1].toLowerCase();
  if (["this", "that", "here", "there", "me", "it", "he", "she", "they", "him", "her", "them"].includes(w)) return null;
  return cap(m[1]);
}

module.exports = { resolveAction, ACTIONS, nameFrom };
