/**
 * JARVIS backend — the world lives here.
 *
 * Users and agents are entities inside that world (not owners of it).
 *   Backend  — owns world state
 *   User     — entity (via frontend): senses / reports
 *   Agent    — entity: observes GET /world, actuates POST /tool
 *
 * Local: node server.js (AGENT_PORT / 3001)
 * Vercel: export default server
 */

const WebSocket = require("ws");
const http = require("http");
const ToolQueue = require("./queue");
const { WorldState } = require("./world-state");
const { attachOpenAIVoiceProxy } = require("./voice-openai-proxy");
const { collectMetrics, runCodeAct } = require("./host-metrics");
const {
  listWidgets,
  getWidget,
  getActiveWidget,
  clearActiveWidget,
} = require("./agent-widgets");
const { createSpatialWidget } = require("./spatial-widgets");
const { loadPanelData, PANEL_KINDS } = require("./panel-data");
const { serveFrontend, frontendBuilt } = require("./static");
// Python models: our own child process over private pipes (no port) — warm up now
require("./model-pipe").start();
const { FaceIdentity } = require("./face-identity");
const { attachVisionGateway } = require("./vision-gateway");
const { VisualCortex, describePerson } = require("./vision-cortex");
const { resolveAction } = require("./code-act");
const { TurnRouter } = require("./turn-router");
const { MemoryStore } = require("./memory-store");
const infra = require("./infra");
const { Kernel } = require("./kernel/kernel");
const { programs: kernelPrograms, pickProgram } = require("./kernel/programs");
const { daemons: kernelDaemons } = require("./kernel/daemons");
const { personCardHtml, cardsHeight } = require("./person-card");
const { planMove } = require("./panel-move");
const { MoodEngine } = require("./mood-engine");
const { attachVoiceTone } = require("./voice-tone");
const { voiceProfile } = require("./voice-profile");
const { VoiceIdentity } = require("./voice-identity");
const { analyze: analyzeVoice } = require("./voice-tone");
const { Activation, attachActivation } = require("./activation");

const PORT = process.env.AGENT_PORT || 3001;

const toolQueue = new ToolQueue();
const world = new WorldState();
const clients = new Set();

// Face identity is backend logic: Python only returns detections + embeddings
const faces = new FaceIdentity();
// Visual cortex: joins who is in view with face memory and tells the voice agent
const cortex = new VisualCortex({ faces, emit: (msg) => broadcast(msg), onRecognised: (uid, via) => autoPeopleCard(uid, via) });
// Emotional intelligence: face + voice → mood → agent hints + emotional memory
const emotionReading = () => world.getUi()?.settings?.emotion_reading !== false;
// Voice identity: same person records as faces, recognised by voiceprint
const voices = new VoiceIdentity({ faces, cortex });
/** Who we're dealing with: the face in view, else whoever is talking */
const personHere = () => faces.currentPerson() || voices.currentSpeaker();
const mood = new MoodEngine({ faces, cortex, enabled: emotionReading, who: personHere });
// Turn router: during a session, decide locally whether what was said is for
// Mekkana (→ provider, tokens) or not (→ archive, zero tokens). Same for every provider.
// Memory: heard lines → consolidated episodes/facts, searchable by vector + ontology + keyword
const memory = new MemoryStore({ faces, log: (s) => console.log(s), selfTick: false });
// the agent's own bookmarks (sites that served tasks) — same SQLite file, FTS-indexed
const { WebBookmarks } = require("./web-bookmarks");
const webBookmarks = new WebBookmarks(faces.db.db);
require("./web-agent").useBookmarks(webBookmarks);
webBookmarks.onChange((list) => require("./desktop-bridge").notify("bookmarks", list));
setTimeout(() => require("./desktop-bridge").notify("bookmarks", webBookmarks.top()), 1500); // the desktop app's bar on start

// ── AI kernel: the chat agent (init, PID 1) delegates; subagents run as processes ──
/** Where home is — a site setting she learns by asking (never assumed) */
/** "Darcy" is a person, not a city — names of people she knows never count as places */
function isPersonName(place) {
  const p = String(place || "").trim().toLowerCase();
  if (!p) return false;
  return [...faces.people.values()].some((x) => x.name && (x.name.toLowerCase() === p || x.name.split(" ")[0].toLowerCase() === p)) || /^(mekkana|jarvis|me|us|them|him|her)$/i.test(p);
}

const home = {
  askedAt: 0,
  isPersonName,
  get: () => world.getUi()?.settings?.home_place || null,
  markAsked() {
    this.askedAt = Date.now();
  },
  /** she asked recently and still doesn't know — the next city they name is the answer */
  waitingForAnswer() {
    return !this.get() && Date.now() - this.askedAt < 5 * 60000;
  },
  /** check the place exists (geocoder), then remember it */
  async set(place, by = "agent") {
    const w = await infra.weather(String(place));
    if (world.patchSite({ settings: { home_place: String(place).trim() } }, by)) broadcastSite();
    world.save?.();
    this.askedAt = 0;
    console.log(`[Home] set to ${place} (${w.place})`);
    return w.place;
  },
};

const kernel = new Kernel({ services: { infra, memory, faces, home }, log: (s) => console.log(s) });
for (const prog of kernelPrograms) kernel.register(prog);

/**
 * Task delivery: a finished child of init reaches the conversation only while
 * she's awake; otherwise it waits (zombie) until she is. The display acks each
 * result (task_ack → reap); unacked results are re-sent by reaperd.
 */
const taskSent = new Map(); // pid → last sent at
const inlineWaiting = new Set(); // code_act pids whose caller is still waiting for an inline answer
function deliverPending() {
  if (activation.voiceState !== "active") return;
  for (const r of kernel.unreaped(1)) {
    if (inlineWaiting.has(r.pid)) continue;
    if (Date.now() - (taskSent.get(r.pid) || 0) < 20_000) continue;
    taskSent.set(r.pid, Date.now());
    const ok = r.state === "exited";
    const text = ok
      ? String(r.result?.text || "Done.")
      : r.state === "killed"
        ? `Cancelled (${r.error || "stopped"}).`
        : `It didn't work out: ${r.error || r.state}.`;
    broadcast({ type: "task_result", pid: r.pid, program: r.program, title: r.title, ok, text });
  }
}
/**
 * Every execution is memorized: each top-level code_act run (and the subagent
 * work it spawned) becomes an "action" line in memory — same pipeline as what
 * she hears, so episodes tell what she did and search can find it.
 * (Asking what's running, or "nothing to do", isn't worth remembering.)
 */
const NOT_MEMORABLE = new Set(["none", "tasks"]);
function memorizeExecution(p) {
  if (p.ppid !== 1 || p.program !== "code_act") return;
  const r = p.result || {};
  if (p.state === "exited" && NOT_MEMORABLE.has(r.action)) return;
  const asked = String(p.title || "").slice(0, 200);
  const did = r.action ? `${r.action}${r.via ? ` (${r.via})` : ""}` : p.program;
  const outcome =
    p.state !== "exited"
      ? `${p.state}${p.error ? `: ${p.error}` : ""}`
      : r.action === "search_memory" // don't copy old memories into new ones
        ? `${r.raw?.results?.length || 0} result(s)`
        : String(r.text || "done").replace(/\s+/g, " ").slice(0, 400);
  const who = voices.currentSpeaker?.() || personHere() || null;
  try {
    // memory lookups are memorized too, but tagged so they never crowd out real answers in search
    const tag = r.action === "search_memory" ? "lookup" : "action";
    memory.addHeard(null, `${agentName()} did "${asked}"${who?.name ? ` for ${who.name}` : ""} → ${did} → ${outcome}`, tag);
  } catch (e) {
    console.warn(`[Memory] couldn't memorize task #${p.pid}: ${e.message}`);
  }
}

kernel.on("exit", (p) => {
  memorizeExecution(p);
  if (p.ppid === 1) deliverPending();
  broadcast({ type: "task_event", pid: p.pid, program: p.program, state: p.state, title: p.title });
});
kernel.on("start", (p) => broadcast({ type: "task_event", pid: p.pid, program: p.program, state: "running", title: p.title }));
kernel.on("message", (m) => broadcast({ type: "task_event", pid: m.pid, program: m.program, state: "running", note: m.msg }));
for (const d of kernelDaemons({ deliverPending })) kernel.daemon(d);

/**
 * code_act — the agent's ONE tool, run as a subagent process (ppid 1).
 * The agent only says what's wanted, in plain words. This program decides:
 *   1. local intent rules (free, instant)        resolveAction()
 *   2. the action planner model (infra)          when the rules don't recognise it
 *   3. real work → a child process               think / browser / memory.search
 * and does it. Quick results go back inline; longer ones arrive as [Task] later.
 */
const PLANNABLE = {
  name_face: "someone tells you their name or introduces a person in view — args: name",
  remember_person: "save a lasting fact about a person — args: fact, name (omit = person in view)",
  correct_note: "fix or forget something remembered — args: wrong, fact (omit fact to forget), name",
  recall_person: "what is remembered about someone — args: name",
  search_memory: "anything said or done earlier — args: query",
  look: "who/what the camera sees right now — no args",
  metrics: "computer CPU / memory / system stats widget — no args",
  set_home: "they say which city they live in / where home is — args: place",
  show_panel: "put a panel on screen with live data — args: panel (weather|news|calendar|notes|clock|help), place (weather), topic (news), when (today|tomorrow)",
  move_panel: "move a screen panel relative to their view — args: direction (left|right|up|down|closer|farther|front|center), target, amount (small|medium|large)",
  standby: "they say goodbye / go to sleep / that's all — no args",
  set_style: "how to talk with someone — args: style, name",
  emotion_reading: "stop/resume reading their mood — args: enabled (true|false)",
  look_to_talk: "turn waking-by-looking on/off — args: enabled (true|false)",
  archive: "just log something on record — args: text, topic",
  tasks: "what is running in the background — no args",
  cancel_task: "stop a background task — args: pid (omit = newest)",
  delegate: "real work: weather for a place, news headlines, look something up on the web, research, think a problem through, plan — args: task, program (weather|news|browser|think)",
};

async function planAction(query, signal) {
  const people = [...faces.people.values()].filter((p) => p.name).map((p) => p.name).join(", ");
  return infra.writeJson("action_planner", {
    signal,
    temperature: 0,
    system:
      "You map one request from a voice assistant to exactly one action from a catalog, with its arguments. " +
      'If the request needs no action at all (just conversation), answer {"action": "none"}.',
    user:
      `People in the home: ${people || "unknown"}. The assistant is ${agentName()}.\n` +
      `Catalog:\n${Object.entries(PLANNABLE).map(([k, v]) => `- ${k}: ${v}`).join("\n")}\n\n` +
      `Request: ${query}\n\nReturn JSON {"action": name, "args": {...}}`,
  });
}

kernel.register({
  name: "code_act",
  describe: "the agent's one tool — works out what a plain-language request needs, and does it",
  resource: "cpu",
  nice: 0, // interactive: ahead of background work
  timeoutMs: 240000,
  async main(ctx, { query, hint }) {
    let { action, args } = resolveAction({ query, ...(hint || {}) });
    let via = hint?.action ? "hint" : "rules";
    if (action === "unknown") {
      ctx.log("rules didn't recognise it — asking the planner");
      let plan = null;
      try {
        plan = await planAction(query, ctx.signal);
      } catch (e) {
        ctx.log(`planner unavailable (${e.message})`);
      }
      if (plan?.action === "none") {
        return { text: "Nothing to do for that — just answer them yourself.", action: "none", via: "planner", raw: { ok: true, kind: "none", action: "none", detail: "Nothing to do for that — just answer them yourself." } };
      }
      if (plan?.action && PLANNABLE[plan.action]) {
        ({ action, args } = resolveAction({ ...(plan.args || {}), query, action: plan.action }));
        via = "planner";
      } else {
        action = "delegate";
        args = { task: query };
        via = "fallback";
      }
    }
    ctx.log(`${via} → ${action} ${JSON.stringify(args).slice(0, 200)}`);

    if (action === "delegate") {
      const task = String(args.task || query);
      // a dedicated real source (weather, news) beats a generic web hunt
      const picked = pickProgram(task);
      const program = ["weather", "news"].includes(picked) ? picked : ["think", "browser", "weather", "news", "memory.search"].includes(args.program) ? args.program : picked;
      const who = voices.currentSpeaker?.()?.name || personHere()?.name || null;
      const child = ctx.spawn(program, { task, query: task, who }, { title: task });
      ctx.send(`${program} #${child}`);
      const r = await ctx.wait(child);
      if (r.code !== 0) throw new Error(r.error || `${program} failed`);
      const text = String(r.result?.text || "Done.");
      return { text, action: program, via, raw: { ok: true, kind: "task", action: program, detail: text } };
    }
    const r = await codeAct({ ...args, action, query }, "agent");
    return { text: String(r.detail || r.speech || (r.ok ? "Done." : "That didn't work.")), action, via, ok: r.ok !== false, raw: r };
  },
});

const INLINE_MS = 1500;
/** Run code_act as a process; answer inline if it's quick, else hand back a pid */
async function codeActProcess(body, entity) {
  const query = String(body.query || body.intent || "").trim();
  // only non-agent callers (e.g. Claude Code via /tool) may hint an action
  const hint = body.action ? { ...body } : null;
  const pid = kernel.spawn("code_act", { query, hint }, { nice: 0, title: query || String(body.action || "code_act") });
  inlineWaiting.add(pid);
  const done = await Promise.race([kernel.exited(pid), new Promise((r) => setTimeout(() => r(null), INLINE_MS))]);
  inlineWaiting.delete(pid);
  if (done) {
    kernel.reap(pid); // answered inline — nothing to deliver later
    if (done.state === "exited") return { ...(done.result?.raw || { ok: true, detail: done.result?.text }), pid };
    return { ok: false, status: 500, kind: "task", pid, detail: `That didn't work: ${done.error || done.state}.` };
  }
  return {
    ok: true,
    kind: "pending",
    pid,
    detail: `Working on it in the background (task #${pid}). Tell them briefly you're on it and keep talking — the result will arrive as a [Task] message.`,
  };
}

const turns = new TurnRouter({
  faces,
  voices,
  sendTurn: (turn) => broadcast({ type: "user_turn", ...turn }),
  archive: (uid, text) => memory.addHeard(uid, text, "heard"),
  analyzeVoice,
  log: (s) => console.log(s),
});
const voiceTone = attachVoiceTone({
  mood,
  voices,
  enabled: emotionReading,
  onAudio: (buf) => turns.onAudio(buf),
  onControl: (msg) => {
    if (msg?.type === "agent_done") turns.agentDone();
  },
});

// Activation: the backend decides when to wake (wake word · look-to-talk · link)
const activation = new Activation({
  voices,
  faces,
  analyzeVoice,
  send: (call) => sendToolCall(call, { entityId: "activation" }),
  greeting: (person) => wakeGreeting(person),
  lookToTalk: () => world.getUi()?.settings?.look_to_talk !== false,
  voiceOn: () => world.getUi()?.settings?.voice_channel !== false,
  log: (s) => console.log(s),
  onStateChange: (prev, next) => {
    sessionScreen(prev, next);
    if (next === "active") turns.sessionLive(); // hand over the request that woke her
  },
  // Most of the time she just listens: encode who spoke + remember (0 tokens)
  onHeard: (text, clip) => turns.remember(text, clip, "standby"),
  onWake: (w) => turns.woke(w),
});

/**
 * Screen while she's talking: the face / detection squares go away when a
 * voice session starts and come back on standby (only if they were on before).
 */
let boxesHiddenForSession = false;
/** Someone explicitly changed the boxes mid-session → respect it, don't auto-restore */
function noteBoxesChange(patch) {
  const hud = patch?.hud && typeof patch.hud === "object" ? patch.hud : patch;
  if (hud && (hud.boxes !== undefined || hud.clear !== undefined)) boxesHiddenForSession = false;
}
function sessionScreen(prev, next) {
  if (prev === "standby" && next !== "standby") turns.sessionStart();
  if (prev === "standby" && next !== "standby") {
    if (world.getHud()?.boxes) {
      boxesHiddenForSession = true;
      world.setHud({ boxes: false }, "activation");
      broadcastSite();
      console.log("[Wake] session → hiding face boxes");
    }
  } else if (next === "standby" && boxesHiddenForSession) {
    boxesHiddenForSession = false;
    world.setHud({ boxes: true }, "activation");
    broadcastSite();
    console.log("[Wake] standby → face boxes back");
  }
}
const wakeStream = attachActivation(activation);

const { soulPath, agentName, soul: agentSoul } = require("./agent"); // the active agent's file (agents/index.json)
/** First thing she says after a wake — warm and personal for her person, friendly for others */
function wakeGreeting(person) {
  let soul = {};
  try {
    soul = JSON.parse(require("fs").readFileSync(soulPath(), "utf8"));
  } catch {
    /* defaults */
  }
  const acks = soul.wake?.acknowledgments || ["Hey — I'm here.", "Hi.", "Mm-hm?"];
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  if (!person?.name) return pick(acks);
  const n = person.name.split(" ")[0];
  if (/child|kid|young/i.test(person.style || "")) return pick([`Hi ${n}! What's up?`, `Hey ${n}! What shall we do?`]);
  const primary = soul.relationship?.primary_person;
  if (primary && person.name.toLowerCase() === String(primary).toLowerCase()) {
    return pick(soul.wake?.acknowledgments_primary || [`Hey you.`, `Hi, ${n}.`]);
  }
  return pick([`Hi ${n}.`, `Hey ${n} — what's up?`, `Oh, hi ${n}.`]);
}

/** Voice for the next session: time of day, who's here, how they seem */
function currentVoiceProfile() {
  const people = faces
    .inView()
    .map((f) => f.memory)
    .filter(Boolean);
  return voiceProfile({ mood: mood.snapshot().mood, people });
}

const visionOn = () => world.getUi()?.settings?.vision_channel !== false;
const visionGateway = attachVisionGateway({
  identity: faces,
  enabled: visionOn,
  onFaces: (inView) => {
    world.setTelemetry({ faces: inView }, "vision");
    cortex.observe(inView);
    refreshPeopleCard();
  },
});

/** Who a memory tool is about: uid or name if given, else the person in view */
function targetPerson(args) {
  const ref = args.uid || args.name || args.person;
  if (ref) return faces.find(ref);
  return personHere();
}

/** look — what the camera sees right now, joined with memory */
function lookResult() {
  const snap = cortex.snapshot();
  const t = world.telemetry || {};
  const objects = (t.detections?.boxes || [])
    .filter((b) => b.label && b.label !== "face")
    .slice(0, 8)
    .map((b) => b.label);
  const extra = [];
  if (objects.length) extra.push(`Objects: ${[...new Set(objects)].join(", ")}.`);
  const ms = mood.snapshot();
  if (ms.enabled && ms.mood !== "calm") extra.push(`They seem ${ms.mood}.`);
  return { ...snap, objects, text: [snap.text, ...extra].join(" ") };
}

/**
 * Vision + memory actions. Each returns { ok, detail } — `detail` is the
 * sentence the voice agent gets back.
 */
const VISION_ACTIONS = {
  look() {
    if (!visionOn()) return { ok: false, detail: "My vision channel is switched off in Settings, so I can't see right now." };
    const r = lookResult();
    return { ok: true, detail: r.text, people: r.people, objects: r.objects };
  },
  name_face(args) {
    const name = String(args.name || "").trim().slice(0, 64) || null;
    // The face in view; if there's none, whoever is talking (named by voice)
    const person = args.uid ? faces.find(String(args.uid)) : personHere();
    if (!person) {
      return {
        ok: false,
        status: 404,
        detail: "I can't place who that is yet — no clear face, and I haven't caught enough of their voice. Ask them to face the camera or keep talking for a few seconds, then try again.",
      };
    }
    if (!name) return { ok: false, status: 400, detail: "What name should I save?" };
    // Face and voice are one person: if someone already goes by this name and the two
    // records are the two senses (one has a face, the other only a voice), link them
    const same = faces.find(name);
    if (same && same.uid !== person.uid && !(person.samples?.length && same.samples?.length)) {
      const into = same.samples?.length ? same : person;
      const from = into === same ? person : same;
      const merged = voices.merge(from.uid, into.uid);
      if (merged) {
        if (merged.name !== name) faces.rename(merged.uid, name);
        cortex.personUpdated(merged.uid, "name");
        return {
          ok: true,
          uid: merged.uid,
          name,
          detail: `Linked — that voice is ${name}, the same person as the face I know. I'll recognise ${name} by face and voice now.`,
        };
      }
    }
    const before = person.name;
    faces.rename(person.uid, name);
    cortex.personUpdated(person.uid, "name");
    return {
      ok: true,
      uid: person.uid,
      name,
      detail: before && before !== name
        ? `Updated: the face in view was ${before}, now saved as ${name}.`
        : `Saved — ${args.uid ? "that person" : person.samples?.length ? "the face in view" : "that voice"} is ${name}. I'll recognise them from now on${person.voice?.length && person.samples?.length ? " by face and voice" : ""}.`,
    };
  },
  remember_person(args) {
    const fact = String(args.fact || args.note || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (!fact) return { ok: false, status: 400, detail: "What should I remember?" };
    const person = targetPerson(args);
    if (!person) return { ok: false, status: 404, detail: "I can't see or find that person, so I couldn't save it." };
    faces.addNote(person.uid, fact);
    cortex.personUpdated(person.uid, "new note");
    return { ok: true, uid: person.uid, detail: `Remembered about ${person.name || "them"}: ${fact}` };
  },
  /**
   * archive — something was said that needs no reply (thinking aloud, talking
   * to someone else, small talk, a passing detail). File it quietly; the agent
   * stays silent. Who said it: the person in view / talking, if known.
   */
  archive(args) {
    const text = String(args.text || args.fact || "").replace(/\s+/g, " ").trim().slice(0, 1000);
    if (!text) return { ok: false, status: 400, detail: "Nothing to archive." };
    const person = targetPerson(args);
    const id = memory.addHeard(person?.uid, text, String(args.topic || "").slice(0, 80) || "noted");
    console.log(`[Archive] #${id} ${person?.name || "unknown"}: ${text.slice(0, 80)}`);
    return { ok: true, silent: true, id, uid: person?.uid || null, detail: "Archived. No reply needed — stay quiet." };
  },
  /** Hand work to a subagent; returns at once (she keeps talking) */
  delegate(args) {
    const task = String(args.task || args.query || "").trim();
    if (!task) return { ok: false, status: 400, detail: "What should I work on?" };
    const program = kernel.programs.has(args.program) ? args.program : pickProgram(task);
    const who = voices.currentSpeaker?.()?.name || personHere()?.name || null;
    const pid = kernel.spawn(program, { task, query: task, who }, { title: task });
    return { ok: true, silent_card: true, pid, program, detail: `Started task #${pid} (${program}) in the background: "${task}". Tell them briefly you're on it and keep talking; the result will come to you as a [Task] message when it's done.` };
  },
  /** What's running in the background (ps) */
  tasks() {
    const ps = kernel.ps();
    const mine = ps.processes.filter((p) => p.ppid === 1 || ps.processes.some((q) => q.pid === p.ppid));
    const recent = kernel.history(5).filter((h) => !mine.some((m) => m.pid === h.pid));
    const live = mine.length ? mine.map((p) => `#${p.pid} ${p.program} — ${p.state} ${p.run_s}s: ${p.title}`).join("; ") : "nothing running";
    const done = recent.length ? ` Recently: ${recent.map((h) => `#${h.pid} ${h.program} ${h.state}: ${h.title}`).join("; ")}.` : "";
    return { ok: true, silent_card: true, detail: `Background: ${live}.${done}`, ps: ps };
  },
  /** Cancel a background task (SIGTERM); no pid = the newest running one */
  cancel_task(args) {
    let pid = Number(args.pid) || null;
    if (!pid) pid = kernel.ps().processes.filter((p) => p.ppid === 1).sort((a, b) => b.pid - a.pid)[0]?.pid || null;
    if (!pid) return { ok: false, status: 404, detail: "Nothing is running in the background." };
    const ok = kernel.kill(pid, "SIGTERM", "cancelled by user");
    return { ok, silent_card: true, pid, detail: ok ? `Cancelled task #${pid}.` : `Task #${pid} isn't running.` };
  },
  /** Search what she heard and remembered (episodes, facts, lines) */
  async search_memory(args) {
    const q = String(args.query || args.text || "").trim();
    if (!q) return { ok: false, status: 400, detail: "What should I look for?" };
    const r = await memory.search(q, { k: Number(args.k) || 5 });
    console.log(`[Memory] search "${q}" → ${r.results.length} (${r.lists.join(" ")}${r.concepts.length ? " · " + r.concepts.join(",") : ""})`);
    return { ok: true, silent_card: true, detail: MemoryStore.summarize(r), results: r.results };
  },
  /** Fix or forget one thing remembered about a person (closest matching note) */
  correct_note(args) {
    const person = targetPerson(args);
    if (!person) return { ok: false, status: 404, detail: "I can't see or find that person." };
    const notes = (person.notes || []).map((n) => n.text); // full list — indexes match the DB
    if (!notes.length) return { ok: false, status: 404, detail: `I don't have any notes about ${person.name || "them"} to fix.` };
    const clean = (x) => String(x || "").replace(/\s+/g, " ").trim().slice(0, 300);
    const wrong = clean(args.wrong);
    const fact = args.fact === null ? null : clean(args.fact || args.note);
    if (!wrong && !fact) return { ok: false, status: 400, detail: "What should I fix?" };
    const words = (x) => new Set(x.toLowerCase().match(/[a-z0-9']+/g)?.filter((w) => w.length > 2 && !/^(the|and|has|have|not|but|its|it's|that)$/.test(w)) || []);
    const probe = words(wrong || fact);
    let best = -1;
    let bestScore = 0;
    notes.forEach((n, i) => {
      const nw = words(n);
      let score = 0;
      for (const w of probe) if (nw.has(w)) score++;
      if (wrong && n.toLowerCase().includes(wrong.toLowerCase())) score += 10;
      if (score > bestScore) [best, bestScore] = [i, score];
    });
    if (best < 0) {
      if (!fact) return { ok: false, status: 404, detail: `I couldn't find "${wrong}" in what I remember.` };
      faces.addNote(person.uid, fact); // nothing to replace — just remember the right thing
      cortex.personUpdated(person.uid, "new note");
      return { ok: true, uid: person.uid, detail: `Remembered about ${person.name || "them"}: ${fact}` };
    }
    const old = notes[best];
    let next = fact;
    if (fact && wrong) {
      // keep the note's wording: "has an annoying brother" → "has an annoying little sister"
      const at = old.toLowerCase().indexOf(wrong.toLowerCase());
      if (at >= 0) next = old.slice(0, at) + fact.replace(/^(a|an|my)\s+/i, "") + old.slice(at + wrong.length);
    }
    faces.editNote(person.uid, best, next || null);
    cortex.personUpdated(person.uid, next ? "corrected note" : "forgot a note");
    return {
      ok: true,
      uid: person.uid,
      detail: next ? `Fixed — ${person.name || "they"}: ${next} (was: ${old}).` : `Forgotten: ${old}.`,
    };
  },
  set_style(args) {
    const style = String(args.style || "").replace(/\s+/g, " ").trim().slice(0, 240) || null;
    const person = targetPerson(args);
    if (!person) return { ok: false, status: 404, detail: "I can't see or find that person." };
    faces.setStyle(person.uid, style);
    cortex.personUpdated(person.uid, "speaking style");
    return {
      ok: true,
      uid: person.uid,
      detail: style ? `Got it — with ${person.name || "them"}: ${style}.` : `Cleared how I talk with ${person.name || "them"}.`,
    };
  },
  recall_person(args) {
    const m = faces.memoryOf(targetPerson(args));
    if (!m) return { ok: false, status: 404, detail: `I don't have any memory of ${args.name || "anyone in view"}.` };
    return { ok: true, memory: m, detail: describePerson(m) };
  },
};

/**
 * Move a panel relative to the viewer's view. Backend decides where (from the
 * camera pose the display reports); the display only applies the placement.
 */
function movePanel(args, byEntity) {
  const plan = planMove(args, { spatial: world.telemetry?.spatial, ui: world.getUi() });
  if (!plan.ok) return { ok: false, status: 400, detail: plan.detail };
  if (plan.place) {
    sendToolCall({ id: `move-${Date.now()}`, name: "place_window", args: plan.place }, { entityId: byEntity || "agent" });
    // optimistic: keep world + spatial telemetry in step until the display reports back
    world.applyWindowMoved({ window_id: plan.place.window_id, world_position: plan.place.position, by_entity: byEntity }, { persist: true });
    const p = world.telemetry?.spatial?.panels?.find((x) => x.id === plan.place.window_id);
    if (p) p.pos = plan.place.position;
    broadcastWorldState();
  }
  if (plan.uiPatch && world.patchSite(plan.uiPatch, byEntity || "agent")) broadcastSite();
  return { ok: true, detail: plan.detail, place: plan.place, ui_patch: plan.uiPatch };
}

/**
 * Person card on the HUD (backend-owned widget), kept live: while it is on
 * screen it is redrawn whenever who is in view (or what we know about them)
 * changes. "look" cards follow whoever is in view; name/recall cards keep
 * their person and update the IN VIEW tag, name and notes.
 */
let peopleCard = null; // { mode: "live"|"fixed", uids, speech, html, key }
const CARD_MAX = 4;

const boxArea = (b) => (b ? Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1) : 0);

/** The main people in view that the AI remembers — biggest (closest) face first */
function cardMemories(card, inViewList) {
  if (card.mode === "fixed") return card.uids.map((u) => faces.memoryOf(faces.people.get(u))).filter(Boolean);
  const best = new Map(); // uid → largest box this frame
  for (const f of inViewList) {
    if (!f.face_uid) continue; // still being recognised
    const a = boxArea(f.box);
    if (!best.has(f.face_uid) || a > best.get(f.face_uid)) best.set(f.face_uid, a);
  }
  const all = [...best.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([uid]) => faces.memoryOf(faces.people.get(uid)))
    .filter(Boolean);
  // Face and voice are one person: whoever is talking (known by voice) belongs on the card too
  const sp = voices.currentSpeaker();
  if (sp && !best.has(sp.uid)) {
    const m = faces.memoryOf(sp);
    if (m) all.push(m);
  }
  const named = all.filter((m) => m.name);
  return named.length ? named : all; // known names first; else whoever it has met
}

function cardKey(memories, inView) {
  return JSON.stringify(
    memories.slice(0, CARD_MAX).map((m) => [m.uid, m.name, (m.notes || []).length, m.style, inView.has(m.uid)])
  );
}

function renderPeopleCard(card, byEntity) {
  const list = faces.inView();
  const inView = new Set(list.map((f) => f.face_uid).filter(Boolean));
  const memories = cardMemories(card, list).slice(0, CARD_MAX);
  const key = cardKey(memories, inView);
  if (card.html && key === card.key) return; // nothing visible changed
  card.key = key;

  // Nobody the AI remembers in view → no card, no frame. Someone comes back
  // into view → the card comes back (the view is the cue).
  if (!memories.length) {
    if (!card.hidden) {
      card.hidden = true;
      if (world.patchSite({ widget: { visible: false } }, byEntity || "vision")) broadcastSite();
    }
    return;
  }

  const title = memories.length === 1 ? (memories[0].name || memories[0].identity).toUpperCase() : `${memories.length} PEOPLE`;
  const html = personCardHtml(faces, memories, { inView });
  const changed = world.patchSite(
    {
      widget: {
        visible: true,
        intent: "system",
        title,
        html,
        height: cardsHeight(memories),
        speech: card.speech,
        primary_label: "PERSON",
        primary_value: title.slice(0, 32),
        primary_pct: 0,
      },
    },
    byEntity || "vision"
  );
  card.html = html;
  card.hidden = false;
  if (changed) broadcastSite();
}

/**
 * Is the screen still ours to drive? Stop when the user closes the card or
 * the agent puts something else in the widget.
 */
function peopleCardOwned() {
  const w = world.getUi()?.widget;
  if (!peopleCard || !w) return false;
  if (peopleCard.hidden) return !w.visible || w.html === peopleCard.html;
  return !!w.visible && w.html === peopleCard.html;
}

function refreshPeopleCard() {
  if (!peopleCard) return;
  if (!peopleCardOwned()) {
    peopleCard = null;
    return;
  }
  renderPeopleCard(peopleCard);
}

/**
 * Recognising someone (face or voice) puts their card — identity + profile — on
 * the HUD by itself, following the room live. It never covers another panel the
 * AI or user has on screen; if the card is already up it just updates.
 */
function autoPeopleCard(uid, via) {
  if (peopleCard && peopleCardOwned()) return refreshPeopleCard();
  const w = world.getUi()?.widget;
  if (w?.visible) return; // something else is on screen — don't take it over
  const m = faces.memoryOf(faces.people.get(uid));
  console.log(`[Card] ${m?.name || m?.identity || uid} recognised by ${via} → person card`);
  peopleCard = { mode: "live", uids: [], speech: "", html: "", key: "", hidden: false };
  renderPeopleCard(peopleCard, "vision");
}

function showPeopleOnHud(action, r, byEntity) {
  // Recalling someone who isn't here pins their card; everything else
  // follows the room live.
  const here = new Set(faces.inView().map((f) => f.face_uid).filter(Boolean));
  const recalledUid = action === "recall_person" ? r.memory?.uid : null;
  const mode = recalledUid && !here.has(recalledUid) ? "fixed" : "live";
  const uids = recalledUid ? [recalledUid] : [];
  peopleCard = { mode, uids, speech: r.detail || "", html: "", key: "", hidden: false };
  renderPeopleCard(peopleCard, byEntity || "agent");
}

/**
 * code_act — the agent's single action tool. Backend resolves what the user
 * said into an action and does it. Metrics keep their widget payload.
 */
/**
 * Text channel — one typed turn. Same Agent (persona from the agent file), same
 * knowledge of who's here (Vision / Voice), answered by the text_chat LLM in
 * infra. Each turn is remembered like anything else she hears.
 */
async function textTurn(text, history) {
  text = text.replace(/\s+/g, " ").trim().slice(0, 4000);
  if (!text) return { ok: false, error: "empty" };
  if (world.getUi()?.settings?.text_channel === false) {
    return { ok: false, error: "The Text channel is switched off in Settings." };
  }
  const s = agentSoul();
  const who = voices.currentSpeaker() || (visionOn() ? faces.currentPerson() : null);
  const m = who ? faces.memoryOf(who) : null;
  const here = visionOn() ? cortex.snapshot().text : "Your vision channel is off — you can't see right now.";
  const system = [
    String(s.soul?.system_prompt || `You are ${agentName()}.`).trim(),
    `This is the TEXT channel: the person is typing to you in the chat, not speaking. Reply in plain written text — no stage directions, no [voice cues].`,
    `[Context] ${cortex.roster()} ${here}${m?.name ? ` The person typing is most likely ${describePerson(m)}.` : ""}`,
  ].join("\n\n");
  const past = (Array.isArray(history) ? history : [])
    .slice(-16)
    .filter((h) => h && (h.role === "user" || h.role === "assistant") && typeof h.text === "string" && h.text.trim())
    .map((h) => ({ role: h.role, content: h.text.slice(0, 4000) }));
  const t0 = Date.now();
  const reply = await infra.chat("text_chat", [{ role: "system", content: system }, ...past, { role: "user", content: text }]);
  console.log(`[Text] ${m?.name || "someone"}: ${text.slice(0, 60)} → ${reply.length} chars in ${Date.now() - t0} ms`);
  memory.addHeard(who?.uid, text, "text");
  return { ok: true, text: reply || "…" };
}

/** A preset panel with REAL data (panel-data.js), pushed to every display */
async function showPanel(kind, opts = {}, byEntity = "agent") {
  const key = String(kind || "").toLowerCase();
  if (!PANEL_KINDS.includes(key)) return { ok: false, status: 400, detail: `No ${kind} panel — there are: ${PANEL_KINDS.join(", ")}.` };
  if (key === "weather" && opts.place && home.waitingForAnswer()) await home.set(opts.place, byEntity).catch(() => {});
  const { data, spoken, error, needHome } = await loadPanelData(key, { ...opts, memory, home });
  if (needHome) return { ok: true, panel: key, need: "home_place", detail: spoken }; // ask first, no empty panel
  const w = createSpatialWidget(key, data);
  sendToolCall(
    { id: `panel-${key}-${Date.now()}`, name: "render_html_file", args: { html_file: w.render(), title: opts.title || w.title, widget_key: w.kind, panel: w.kind, layout: opts.layout || "arc" } },
    { entityId: byEntity }
  );
  broadcastWorldState();
  return { ok: !error, panel: key, detail: error ? `The ${key} panel is up but its source failed: ${error}` : `${w.title} panel is up. ${spoken || ""}`.trim() };
}

async function codeAct(body, byEntity) {
  const { action, args, query } = resolveAction(body);
  console.log(`[CodeAct] ${JSON.stringify(query)} → ${action}`);
  if (action === "unknown") {
    return {
      ok: false,
      status: 400,
      kind: "none",
      action,
      detail: `Not sure what to do with "${query}". Pass action: name_face | remember_person | recall_person | look | metrics.`,
    };
  }
  if (action === "look_to_talk") {
    const enabled = args.enabled !== false;
    if (world.patchSite({ settings: { look_to_talk: enabled } }, byEntity || "agent")) broadcastSite();
    return {
      ok: true,
      kind: "screen",
      action,
      detail: enabled
        ? "Look-to-talk is on — just look at me and start talking."
        : "Look-to-talk is off — say \"Hey Jarvis\" when you need me.",
    };
  }
  if (action === "emotion_reading") {
    const enabled = args.enabled !== false;
    if (world.patchSite({ settings: { emotion_reading: enabled } }, byEntity || "agent")) broadcastSite();
    if (!enabled) mood.reset();
    return {
      ok: true,
      kind: "screen",
      action,
      detail: enabled
        ? "Okay — I'll pay attention to how you're feeling again."
        : "Done — I've stopped reading your face and voice for mood. Nothing about it is sent or saved.",
    };
  }
  if (action === "standby") {
    // Backend decides; the display ends the voice session after the goodbye
    sendToolCall({ id: `standby-${Date.now()}`, name: "standby", args: { reason: "agent" } }, { entityId: byEntity || "agent" });
    return {
      ok: true,
      kind: "screen",
      action,
      detail: "Going to standby now. Say a short goodbye (one line) — the session closes when you finish; they wake you with your name.",
    };
  }
  if (action === "set_home") {
    if (!args.place || isPersonName(args.place)) return { ok: false, kind: "screen", action, detail: "Which city? Ask them." };
    try {
      const full = await home.set(args.place, byEntity || "agent");
      const saved = `Got it — home is ${full}. I'll use it for weather from now on.`;
      if (/\b(weather|forecast|show|screen|panel)\b/i.test(query)) {
        const p = await showPanel("weather", { when: /\btomorrow\b/i.test(query) ? "tomorrow" : undefined }, byEntity || "agent");
        return { ...p, kind: "screen", action, detail: `${saved} ${p.detail}` };
      }
      return { ok: true, kind: "screen", action, detail: saved };
    } catch (e) {
      return { ok: false, kind: "screen", action, detail: `I couldn't find a place called "${args.place}" — ask them to say the city again.` };
    }
  }
  if (action === "show_panel") {
    if (isPersonName(args.place)) delete args.place;
    const r = await showPanel(args.panel, { place: args.place, topic: args.topic, when: args.when }, byEntity || "agent");
    return { ...r, kind: "screen", action, speech: r.detail };
  }
  if (action === "move_panel") {
    const r = movePanel(args, byEntity);
    return { ...r, kind: "screen", action, speech: r.detail };
  }
  if (action !== "metrics") {
    const r = await VISION_ACTIONS[action](args);
    if (r.ok && !r.silent && !r.silent_card) showPeopleOnHud(action, r, byEntity);
    return { ...r, kind: "vision", action, speech: r.detail };
  }
  const result = await runCodeAct(query || "system", { save: body.save !== false });
  if (result.widget?.id) {
    world.touch("code_act_widget", byEntity || "agent");
    world.save();
  }
  return { ...result, kind: "metrics", action };
}

const availableTools = [
  {
    name: "render_html_file",
    description:
      "Render a spatial panel: your own html_file, or panel= preset (weather|news|stats|calendar|notes|clock|help) which the backend fills with live data (place / topic / when args). Same panel kind replaces itself. Default layout=arc.",
    parameters: {
      html_file: { type: "string" },
      title: { type: "string" },
      panel: {
        type: "string",
        description: "weather|news|stats|help|calendar|clock|notes",
      },
      widget_key: {
        type: "string",
        description: "Stable id for dedupe; defaults to panel kind or title",
      },
      layout: { type: "string", description: "free (default spawn)|arc|ring" },
      radius: { type: "number" },
      yaw: { type: "number" },
      arc_degrees: { type: "number" },
      x: { type: "number" },
      y: { type: "number" },
      z: { type: "number" },
      nx: { type: "number" },
      ny: { type: "number" },
      nz: { type: "number" },
    },
  },
  {
    name: "layout_windows",
    description: "Arrange panels: ring (full circle) or arc (frontal). Planes face the user.",
    parameters: {
      mode: { type: "string", description: "arc|ring|free" },
      radius: { type: "number" },
      y: { type: "number" },
      arc_degrees: { type: "number" },
      yaw: { type: "number" },
    },
  },
  {
    name: "spin_layout",
    description: "Rotate the ring/arc carousel (TV remote equivalent of swipe).",
    parameters: { degrees: { type: "number", description: "Signed degrees; + = right" } },
  },
  {
    name: "focus_panel",
    description: "Highlight a panel by index, id, or title (large for Browser/TV).",
    parameters: {
      index: { type: "number" },
      id: { type: "string" },
      title: { type: "string" },
    },
  },
  {
    name: "next_panel",
    description: "Focus the next panel in the carousel",
    parameters: {},
  },
  {
    name: "prev_panel",
    description: "Focus the previous panel in the carousel",
    parameters: {},
  },
  {
    name: "open_url",
    description: "Open a web page in a spatial browser panel (smart TV / desktop browser mode).",
    parameters: {
      url: { type: "string" },
      title: { type: "string" },
    },
  },
  {
    name: "set_view_mode",
    description: "Accessibility preset on the same camera shell (browser = larger text). Camera always on.",
    parameters: { mode: { type: "string", description: "ar|browser" } },
  },
  {
    name: "set_text_scale",
    description: "Accessibility: enlarge panel emphasis (1 = normal, 1.5–2 for TV/seniors).",
    parameters: { scale: { type: "number" } },
  },
  {
    name: "announce",
    description: "Large on-screen announcement (good for TV / older users).",
    parameters: {
      message: { type: "string" },
      duration_ms: { type: "number" },
    },
  },
  {
    name: "show_toast",
    description: "Short status toast on the HUD",
    parameters: { message: { type: "string" }, duration_ms: { type: "number" } },
  },
  {
    name: "spawn_card",
    description: "Push a simple readable card into the scene",
    parameters: {
      title: { type: "string" },
      body: { type: "string" },
      accent: { type: "string" },
    },
  },
  {
    name: "shake_windows",
    description: "Attention FX: shake panels",
    parameters: { intensity: { type: "number" }, duration_ms: { type: "number" } },
  },
  {
    name: "pulse_windows",
    description: "Attention FX: pulse panel scale",
    parameters: { times: { type: "number" } },
  },
  {
    name: "flash_screen",
    description: "Attention FX: brief screen flash",
    parameters: { color: { type: "string" }, duration_ms: { type: "number" } },
  },
  {
    name: "glitch",
    description: "Attention FX: brief glitch",
    parameters: { duration_ms: { type: "number" } },
  },
  {
    name: "spawn_sphere",
    description: "Draw a 3D sphere in the scene",
    parameters: {
      radius: { type: "number" },
      color: { type: "string" },
      x: { type: "number" },
      y: { type: "number" },
      z: { type: "number" },
    },
  },
  {
    name: "list_windows",
    description: "List current panel ids in the scene",
    parameters: {},
  },
  {
    name: "clear_windows",
    description: "Clear all spatial panels",
    parameters: {},
  },
  {
    name: "set_hud",
    description:
      "Toggle HUD chrome visibility. The agent alone decides what the operator sees. Pass clear:true to hide chrome. Keep sparse (usually ≤2 panels).",
    parameters: {
      clear: { type: "boolean" },
      reticle: { type: "boolean", description: "Deprecated — use boxes" },
      boxes: {
        type: "boolean",
        description: "Show YOLO / face detection boxes on ego cam",
      },
      minimap: { type: "boolean", description: "Ego camera PIP" },
      perception: { type: "boolean" },
      acquisition: { type: "boolean" },
      biometrics: { type: "boolean" },
      gauges: { type: "boolean" },
      sensor: { type: "boolean" },
      agent_log: { type: "boolean", description: "System / tool evidence" },
      voice_log: { type: "boolean", description: "Voice chat transcript window" },
      emotion_log: { type: "boolean", description: "Facial / emotion log" },
      tone_log: { type: "boolean", description: "Voice tone / affect log" },
      threat: { type: "boolean", description: "Red Terminator threat wash — rare" },
    },
  },
  {
    name: "code_act",
    description:
      "The agent's action tool — the backend decides and does it. query = what the user said; optional action: name_face (\"I am Darcy\" → name the face in view) | remember_person (fact) | archive (text, topic — file something away on record) | search_memory (query — what was said / happened earlier: 'what did Iris say about school?', 'what did we plan for the weekend?') | delegate (task, program think|browser|memory.search — longer work in the background; returns at once, result arrives later as a [Task] message) | tasks (what's running in the background) | cancel_task (pid — stop a background task) | correct_note (fix or forget something remembered: wrong = the mistaken part, fact = the right version, or fact null to forget) | recall_person (name) | look | metrics (host CPU/memory widget) | move_panel (target, direction left|right|up|down|closer|farther|front|center, amount) | standby (user says go standby / sleep / goodbye — ends the voice session) | set_style (how to speak with a person: style, name) | emotion_reading (enabled true/false) | look_to_talk (enabled true/false — wake by looking at the camera and talking).",
    parameters: {
      query: { type: "string" },
      action: { type: "string", description: "name_face|remember_person|archive|search_memory|delegate|tasks|cancel_task|correct_note|recall_person|look|metrics" },
      name: { type: "string" },
      fact: { type: "string" },
      target: { type: "string" },
      direction: { type: "string" },
      amount: { type: "string" },
    },
  },
  {
    name: "move_panel",
    description:
      "Move a panel relative to the user's current view. target = panel title/kind (omit = the panel they're looking at; HUD overlays: widget, minimap, compass, perception, biometrics, acquisition, gauges, sensor). direction = left|right|up|down|closer|farther|front|center. amount = small|medium|large.",
    parameters: {
      target: { type: "string" },
      direction: { type: "string" },
      amount: { type: "string" },
    },
  },
  {
    name: "name_face",
    description:
      "Give a person a name. Without uid, names the most prominent face currently in view (e.g. 'remember me as Darcy'). Empty name clears it.",
    parameters: {
      name: { type: "string" },
      uid: { type: "string", description: "face uid from GET /faces (optional)" },
    },
  },
  {
    name: "look",
    description:
      "See through the camera: who is in view (with everything you remember about them — name, when you met, last visit, notes) and what objects are visible.",
    parameters: {},
  },
  {
    name: "remember_person",
    description:
      "Save a fact about a person to long-term memory (e.g. 'likes espresso', 'works on JARVIS'). Without name/uid, it is about the person in view.",
    parameters: {
      fact: { type: "string" },
      name: { type: "string", description: "person's name (optional)" },
      uid: { type: "string", description: "face uid (optional)" },
    },
  },
  {
    name: "recall_person",
    description: "Look up what you remember about someone by name, even if they're not in view. No name = person in view.",
    parameters: { name: { type: "string" } },
  },
  {
    name: "set_site",
    description:
      "Control the screen. The backend owns all site state; the display just renders it. Any subset of: page (ar|chat|logs|vision|settings), rail_open, hud {flag:bool, clear}, panels {panelId:{x,y}} in % of viewport (null resets one), reset_panels, orb {x,y}|null, caption (string, \"\" hides), widget {title, html, visible:false hides}, settings {layout_mode: free|arc|ring, text_scale}. Read GET /site first to see what is on screen.",
    parameters: {
      page: { type: "string", description: "ar|chat|logs|vision|settings" },
      rail_open: { type: "boolean" },
      hud: { type: "object" },
      panels: { type: "object" },
      reset_panels: { type: "boolean" },
      orb: { type: "object" },
      caption: { type: "string" },
      widget: { type: "object" },
      settings: { type: "object" },
    },
  },
];

function broadcast(message) {
  const raw = JSON.stringify(message);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(raw);
  }
}

function broadcastWorldState() {
  broadcast({ type: "world_state", state: world.toJSON() });
}

/** Lightweight screen-state push (hud + ui) — sent on every site change */
function broadcastSite() {
  broadcast({ type: "site_state", hud: world.getHud(), ui: world.getUi() });
}

function sendToolCall(toolCall, { entityId } = {}) {
  if (entityId) world.touchEntity(entityId);
  console.log("[World] Tool call from entity:", entityId || "anonymous", toolCall.name);
  toolQueue.enqueue(toolCall);
  broadcast({
    type: "tool_call",
    id: toolCall.id,
    name: toolCall.name,
    args: toolCall.args || {},
    from_entity: entityId || null,
  });
}

function sendToClient(ws, message) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) req.destroy();
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(body));
}

function handleWorldEvent(msg) {
  const type = msg.type;
  let changed = false;

  switch (type) {
    case "session_start":
      changed = world.applySessionStart(msg);
      break;
    case "session_end":
      changed = world.applySessionEnd(msg);
      break;
    case "scene_state":
      changed = world.applySceneState(msg);
      break;
    case "surface_scan":
      changed = world.applySurfaceScan(msg);
      break;
    case "window_anchored":
      changed = world.applyWindowAnchored(msg);
      break;
    case "window_moved":
      changed = world.applyWindowMoved(msg, { persist: true });
      break;
    case "window_dragging":
      changed = world.applyWindowMoved(msg, { persist: false });
      break;
    case "window_closed":
      changed = world.applyWindowClosed(msg);
      break;
    case "get_world_state":
      return { broadcast: true, force: true };
    default:
      return { broadcast: false };
  }

  return { broadcast: changed };
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    json(res, 200, {
      ok: true,
      clients: clients.size,
      world: world.toJSON().summary,
    });
    return;
  }

  // the agent's bookmarks (Settings → Browser)
  if (url.pathname === "/browser/bookmarks") {
    if (req.method === "GET") return json(res, 200, { bookmarks: webBookmarks.top(100) });
    if (req.method === "DELETE") {
      const u = url.searchParams.get("url");
      if (u) webBookmarks.remove(u);
      else webBookmarks.db.exec("DELETE FROM web_bookmarks"), webBookmarks.changed();
      return json(res, 200, { ok: true, bookmarks: webBookmarks.top(100) });
    }
  }

  if (req.method === "GET" && url.pathname === "/host/metrics") {
    try {
      const metrics = await collectMetrics();
      json(res, 200, { ok: true, metrics });
    } catch (err) {
      json(res, 500, { ok: false, error: err.message || "metrics failed" });
    }
    return;
  }

  // Code-act: write widget as code, save under agent data/widgets/, return html
  if (req.method === "POST" && url.pathname === "/host/code_act") {
    const body = await readJsonBody(req);
    try {
      const result = await codeActProcess(body, body.by_entity);
      // vision actions report failure in `detail` for the agent to say — still 200
      json(res, 200, result);
    } catch (err) {
      json(res, 500, { ok: false, error: err.message || "code_act failed" });
    }
    return;
  }

  // Agent-saved widgets (written as code)
  if (req.method === "GET" && url.pathname === "/host/widgets") {
    json(res, 200, { ok: true, ...listWidgets() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/host/widgets/active") {
    const w = getActiveWidget();
    json(res, 200, { ok: true, widget: w });
    return;
  }

  const widgetMatch = url.pathname.match(/^\/host\/widgets\/([^/]+)$/);
  if (req.method === "GET" && widgetMatch) {
    const w = getWidget(decodeURIComponent(widgetMatch[1]));
    if (!w) {
      json(res, 404, { ok: false, error: "widget not found" });
      return;
    }
    json(res, 200, { ok: true, widget: w });
    return;
  }

  if (req.method === "DELETE" && url.pathname === "/host/widgets/active") {
    clearActiveWidget();
    world.touch("code_act_widget_clear", "agent");
    world.save();
    json(res, 200, { ok: true });
    return;
  }

  // Screen state for agents: what is shown (hud, ui) + what the display senses
  // /proc — the kernel's process table (read-only; work is started via code_act "delegate")
  if (req.method === "GET" && url.pathname === "/kernel/ps") {
    json(res, 200, kernel.ps({ all: url.searchParams.get("all") === "1" }));
    return;
  }
  const procMatch = url.pathname.match(/^\/kernel\/proc\/(\d+)$/);
  if (req.method === "GET" && procMatch) {
    const p = kernel.proc(Number(procMatch[1]));
    json(res, p ? 200 : 404, p || { error: "no such process" });
    return;
  }

  if (req.method === "GET" && url.pathname === "/site") {
    json(res, 200, world.site());
    return;
  }

  if ((req.method === "PATCH" || req.method === "POST") && url.pathname === "/site") {
    const body = await readJsonBody(req);
    const entityId = body.entity_id || req.headers["x-entity-id"] || "agent-http";
    const { entity_id: _ignored, ...patch } = body;
    world.upsertEntity({ id: String(entityId), kind: "agent", meta: { via: "http" } });
    const changed = world.patchSite(patch, String(entityId));
    if (changed) broadcastSite();
    json(res, 200, { ok: true, changed, hud: world.getHud(), ui: world.getUi() });
    return;
  }

  // ── Face database (backend-owned) ─────────────────────────────
  // Wake clip ("Hi Jarvis") → who said it → greeting by name. Body: 16 kHz mono PCM16.
  if (req.method === "POST" && url.pathname === "/voice/identify") {
    const chunks = [];
    for await (const c of req) {
      chunks.push(c);
      if (chunks.reduce((n, b) => n + b.length, 0) > 16000 * 2 * 8) break;
    }
    const clip = Buffer.concat(chunks);
    let found = null;
    try {
      const r = await analyzeVoice(clip);
      found = voices.identifyWake(r?.embedding);
    } catch (e) {
      found = voices.identifyWake(null); // model down → fall back to the face in view
    }
    const m = faces.memoryOf(found?.person);
    console.log(`[Voices] wake → ${m?.name || m?.identity || "unknown"} (${found?.via || "no match"})`);
    json(res, 200, {
      person: m ? { uid: m.uid, name: m.name, identity: m.identity } : null,
      via: found?.via || null,
      score: found?.score ?? null,
      greeting: wakeGreeting(found?.person),
    });
    return;
  }

  // How JARVIS should sound for the next voice session (backend decides)
  if (req.method === "GET" && url.pathname === "/voice/profile") {
    json(res, 200, { ...currentVoiceProfile(), mood: mood.snapshot() });
    return;
  }
  if (req.method === "GET" && url.pathname === "/mood") {
    json(res, 200, mood.snapshot());
    return;
  }

  if (req.method === "GET" && url.pathname === "/faces") {
    json(res, 200, { faces: faces.list(), in_view: faces.inView() });
    return;
  }
  const facePhoto = url.pathname.match(/^\/faces\/([0-9a-f]{6,32})\/photo$/);
  if (req.method === "GET" && facePhoto) {
    const file = faces.db.photoPath(facePhoto[1]);
    if (!file) return json(res, 404, { error: "no photo" });
    res.writeHead(200, { "Content-Type": "image/jpeg", "Access-Control-Allow-Origin": "*" });
    require("fs").createReadStream(file).pipe(res);
    return;
  }
  const faceItem = url.pathname.match(/^\/faces\/([0-9a-f]{6,32})$/);
  if (faceItem && (req.method === "PUT" || req.method === "PATCH")) {
    // Same path the AI uses (code_act → name_face / remember_person), so the
    // live voice agent hears about the change immediately.
    const body = await readJsonBody(req);
    const uid = faceItem[1];
    if (!faces.people.has(uid)) return json(res, 404, { ok: false, error: "unknown face" });
    const results = [];
    if (body.name !== undefined) {
      results.push(await codeActProcess({ action: "name_face", uid, name: body.name, query: `name ${uid} ${body.name}` }, "http"));
    }
    if (body.fact) {
      results.push(await codeActProcess({ action: "remember_person", uid, fact: body.fact, query: `remember ${body.fact}` }, "http"));
    }
    const ok = results.length > 0 && results.every((r) => r.ok);
    json(res, ok ? 200 : 400, { ok, uid, name: faces.people.get(uid)?.name ?? null, results: results.map((r) => r.detail) });
    return;
  }
  if (faceItem && req.method === "DELETE") {
    const who = faces.memoryOf(faces.people.get(faceItem[1]));
    voices.forget(faceItem[1]);
    if (!faces.delete(faceItem[1])) return json(res, 404, { error: "unknown face" });
    cortex.send("memory", `${who?.identity || "A face"} was deleted from your memory — you no longer know them.`);
    json(res, 200, { ok: true, uid: faceItem[1] });
    return;
  }
  if (req.method === "POST" && url.pathname === "/faces/reload-gallery") {
    json(res, 200, { gallery: (await faces.loadGallery()) || [] });
    return;
  }

  if (req.method === "GET" && url.pathname === "/world") {
    json(res, 200, world.toJSON());
    return;
  }

  // ElevenLabs signed conversation URL (keeps API key off the browser WS URL)
  if (req.method === "POST" && url.pathname === "/voice/elevenlabs/signed-url") {
    const body = await readJsonBody(req);
    const apiKey = (body.apiKey || "").trim();
    const agentId = (body.agentId || "").trim();
    if (!apiKey || !agentId) {
      json(res, 400, { error: "apiKey and agentId required" });
      return;
    }
    try {
      const elRes = await fetch(
        `https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(agentId)}`,
        { headers: { "xi-api-key": apiKey } }
      );
      const data = await elRes.json().catch(() => ({}));
      if (!elRes.ok) {
        json(res, elRes.status, {
          error: data.detail?.message || data.detail || data.error || "ElevenLabs signed-url failed",
        });
        return;
      }
      json(res, 200, { signed_url: data.signed_url });
    } catch (err) {
      json(res, 502, { error: err.message || "ElevenLabs unreachable" });
    }
    return;
  }

  // Entity (agent) actuation — agent is a participant, not the state owner
  if (req.method === "POST" && url.pathname === "/tool") {
    const body = await readJsonBody(req);
    if (!body.name) {
      json(res, 400, {
        error: "name required",
        tools: availableTools.map((t) => t.name),
        example: {
          entity_id: "agent-1",
          name: "render_html_file",
          args: { html_file: "<h1>Hello</h1>", title: "Hello" },
        },
      });
      return;
    }
    const entityId = body.entity_id || body.agent_id || "agent-default";
    world.upsertEntity({
      id: entityId,
      kind: "agent",
      meta: { via: "http" },
    });
    const args = { ...(body.args || {}) };
    if (body.name === "render_html_file") {
      if (args.panel) {
        // presets always carry real data
        const r = await showPanel(String(args.panel), { place: args.place, topic: args.topic, when: args.when, title: args.title, layout: args.layout }, entityId);
        json(res, r.ok ? 200 : r.status || 502, { ...r, entity_id: entityId, tool: body.name });
        return;
      }
      if (!args.html_file) {
        json(res, 400, { error: "render_html_file needs html_file (your own HTML) or panel (" + PANEL_KINDS.join("|") + ")" });
        return;
      }
    }
    // Screen state is backend-owned: apply here, then push to every display
    if (VISION_ACTIONS[body.name] || ["move_panel", "emotion_reading"].includes(body.name)) {
      // same path as code_act, so the HUD card + AI notice happen too
      const r = await codeActProcess({ ...args, action: body.name, query: args.query || body.name }, entityId);
      json(res, r.ok ? 200 : r.status || 404, r);
      return;
    }
    if (body.name === "code_act") {
      const r = await codeActProcess(args, entityId);
      json(res, r.ok ? 200 : r.status || 500, r);
      return;
    }
    if (body.name === "set_site" || body.name === "navigate") {
      noteBoxesChange(args);
      const changed = world.patchSite(args, entityId);
      if (changed) broadcastSite();
      json(res, 200, { ok: true, entity_id: entityId, tool: body.name, changed, hud: world.getHud(), ui: world.getUi() });
      return;
    }
    if (body.name === "set_hud") {
      noteBoxesChange(args);
      world.setHud(args, entityId);
      broadcastSite();
    }
    sendToolCall(
      {
        id: body.id || `tool-${Date.now()}`,
        name: body.name,
        args,
      },
      { entityId }
    );
    broadcastWorldState();
    json(res, 200, {
      ok: true,
      entity_id: entityId,
      tool: body.name,
      hud: body.name === "set_hud" ? world.getHud() : undefined,
      world: world.toJSON().summary,
    });
    return;
  }

  if (serveFrontend(req, res, url.pathname)) return;
  json(res, 404, { error: "not found" });
});

const wss = new WebSocket.Server({ noServer: true });
const wssOpenAI = new WebSocket.Server({ noServer: true });
attachOpenAIVoiceProxy(wssOpenAI);

server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (pathname === "/voice/wake") {
    wakeStream.handleUpgrade(req, socket, head);
    return;
  }
  if (pathname === "/voice/tone") {
    voiceTone.handleUpgrade(req, socket, head);
    return;
  }
  if (pathname === "/vision/ws") {
    visionGateway.handleUpgrade(req, socket, head);
    return;
  }
  if (pathname === "/voice/openai") {
    wssOpenAI.handleUpgrade(req, socket, head, (ws) => {
      wssOpenAI.emit("connection", ws, req);
    });
    return;
  }
  // World socket: /ws or bare upgrade
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  // Default: treat socket as a user entity until/unless they identify otherwise
  const defaultId = `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  ws.entityId = defaultId;
  ws.entityKind = "user";
  world.upsertEntity({ id: defaultId, kind: "user", meta: { via: "ws" } });
  clients.add(ws);
  console.log(`[World] Entity joined: ${defaultId} (user)`);

  sendToClient(ws, { type: "tools", tools: availableTools });
  sendToClient(ws, {
    type: "hello",
    entity_id: defaultId,
    kind: "user",
  });
  sendToClient(ws, { type: "world_state", state: world.toJSON() });
  sendToClient(ws, { type: "site_state", hud: world.getHud(), ui: world.getUi() });
  broadcastWorldState();

  ws.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());

      // Entity announces itself: { type: "identify", kind: "user"|"agent", id?: string, meta?: {} }
      if (message.type === "identify") {
        const kind = message.kind === "agent" ? "agent" : "user";
        const id = message.id || ws.entityId;
        if (ws.entityId && ws.entityId !== id) {
          world.setEntityOffline(ws.entityId);
        }
        ws.entityId = id;
        ws.entityKind = kind;
        world.upsertEntity({ id, kind, meta: message.meta || { via: "ws" } });
        sendToClient(ws, { type: "hello", entity_id: id, kind });
        broadcastWorldState();
        return;
      }

      if (message.type === "tool_response") {
        if (ws.entityId) world.touchEntity(ws.entityId);
        toolQueue.completeToolCall(message.toolCallId, {
          success: message.success,
          result: message.result,
          error: message.error,
        });
        return;
      }

      if (message.type === "get_world_state") {
        sendToClient(ws, { type: "world_state", state: world.toJSON() });
        return;
      }

      // Display reports a user intent (click / drag / key) — backend decides
      if (message.type === "ui_patch" && message.patch) {
        noteBoxesChange(message.patch);
        if (ws.entityId) world.touchEntity(ws.entityId);
        const changed = world.patchSite(message.patch, ws.entityId);
        if (changed) broadcastSite();
        else sendToClient(ws, { type: "site_state", hud: world.getHud(), ui: world.getUi() });
        return;
      }

      // Display reports what it senses — stored for agents, not broadcast
      if (message.type === "telemetry" && message.data) {
        world.setTelemetry(message.data, ws.entityId);
        if (message.data.biometrics) {
          mood.onFace(message.data.biometrics);
          voices.onFace(message.data.biometrics);
          activation.onFace(message.data.biometrics);
        }
        if (message.data.voice_state) activation.setVoiceState(message.data.voice_state);
        return;
      }

      // the display delivered a background result to the agent → reap the zombie
      if (message.type === "task_ack" && Number.isFinite(Number(message.pid))) {
        kernel.reap(Number(message.pid));
        taskSent.delete(Number(message.pid));
        return;
      }

      // "/?wake=1" (phone shortcut) or a wake button — backend decides
      // Text channel: typed chat → the text_chat LLM directly (no voice session)
      if (message.type === "text_turn") {
        const id = message.id;
        void textTurn(String(message.text || ""), message.history).then(
          (r) => sendToClient(ws, { type: "text_reply", id, ...r }),
          (e) => sendToClient(ws, { type: "text_reply", id, ok: false, error: String(e?.message || e) })
        );
        return;
      }

      if (message.type === "wake_request") {
        void activation.trigger(String(message.source || "link").slice(0, 16));
        return;
      }

      if (message.type === "get_vision_context") {
        const snap = cortex.snapshot();
        const ms = mood.snapshot();
        const moodLine = ms.enabled && ms.mood !== "calm" ? ` [Mood] They seem ${ms.mood} right now.` : "";
        const sp = voices.currentSpeaker();
        const inView = new Set(faces.inView().map((f) => f.face_uid).filter(Boolean));
        const voiceLine = !sp?.name
          ? ""
          : inView.has(sp.uid)
            ? ` [Voice] ${sp.name} is the one who just woke you.`
            : ` [Voice] ${describePerson(faces.memoryOf(sp), " is the one who just woke you — you know their voice")}.`;
        const seen = visionOn() ? snap.text : "Your vision channel is switched off — you can't see anyone right now; go by voice and what you're told.";
        const text = `[Vision] ${cortex.roster()} ${seen}${voiceLine}${moodLine}`;
        sendToClient(ws, { type: "vision_context", event: "snapshot", text, at: Date.now() });
        return;
      }

      if (message.type === "get_site") {
        sendToClient(ws, { type: "site_state", hud: world.getHud(), ui: world.getUi() });
        return;
      }

      if (ws.entityId) world.touchEntity(ws.entityId);
      // User/agent entity mutations are attributed on the world record
      const attributed = { ...message, by_entity: ws.entityId || null };
      const result = handleWorldEvent(attributed);
      if (result.broadcast || result.force) {
        broadcastWorldState();
      }
    } catch (error) {
      console.error("[World] Failed to parse message:", error);
    }
  });

  ws.on("close", () => {
    if (ws.entityId) {
      world.setEntityOffline(ws.entityId);
      console.log(`[World] Entity left: ${ws.entityId}`);
      broadcastWorldState();
    }
    clients.delete(ws);
  });

  ws.on("error", (error) => {
    console.error("[World] WebSocket error:", error);
  });
});

// Desktop app: no port — the HUD reaches this same server through virtual
// connections over the private IPC channel (desktop-bridge.js)
require("./desktop-bridge").serveInternally(server);
// Paired phone apps: their one link in (the only network hop — another device)
const phoneLink = require("./link").startLink(server, require("./desktop-bridge"));

if (require.main === module && process.env.MEKKANA_INTERNAL === "1") {
  console.log("[World] internal mode — no port; the desktop app connects over its private channel");
} else if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[World] HTTP + WebSocket on http://localhost:${PORT}`);
    if (frontendBuilt()) console.log(`[World] App (built frontend) on http://localhost:${PORT}/`);
    console.log(`[World] Agent API: GET /world  GET|PATCH /site  GET /faces  POST /tool  WS /ws  WS /vision/ws`);
    console.log(`[World] Voice: POST /voice/elevenlabs/signed-url  WS /voice/openai`);
  });
}

module.exports = server;
