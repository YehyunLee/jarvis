/**
 * Memory store — what Mekkana heard, refined into memories, and how she finds them.
 *
 *   LAYER 1  raw lines      "archive"   what was said, by whom, when (evidence only)
 *   LAYER 2  consolidation  episodes    lines grouped by time gap → memory_writer model
 *                                       writes title + ordered narrative + facts + plans
 *   LAYER 3  memories       episodes / facts — what search answers from
 *
 * Search is hybrid and INDEXED — no item-by-item scan of the archive:
 *   • vectors   HNSW (approximate nearest neighbour) over lines, narratives, facts
 *   • keywords  SQLite FTS5 inverted indexes (porter stemming) + bm25
 *   • ontology  concept tags (ontology.json, is-a hierarchy) in an indexed table;
 *               a query concept expands to its descendants (school → exam, homework)
 *   • people    who spoke / was there / was mentioned, indexed by person
 *   • time      indexed timestamps ("today", "yesterday", "last week", "on Monday")
 * Ranked lists are fused with reciprocal rank fusion.
 *
 * Models come from infra (text_embedding, memory_writer) — never named here.
 */

const fs = require("fs");
const { agentName } = require("./agent");
const path = require("path");
const { HierarchicalNSW } = require("hnswlib-node");
const infra = require("./infra");
const { norm } = require("./wake-match");

const DATA_DIR = path.join(__dirname, "data");
const HNSW_PATH = path.join(DATA_DIR, "memory.hnsw");
const ONTOLOGY_PATH = path.join(__dirname, "ontology.json");

const EPISODE_GAP_MS = 5 * 60 * 1000; // quiet this long → the episode is over
const EPISODE_MAX_LINES = 60;
const KIND = { line: 0, episode: 1, fact: 2 };
const KIND_NAME = ["line", "episode", "fact"];
const label = (kind, id) => id * 4 + KIND[kind];
const unlabel = (l) => ({ kind: KIND_NAME[l % 4], id: Math.floor(l / 4) });
const RRF_K = 60;

const STOP = new Set(
  ("a an the and or but if of to in on at for with about from by as is are was were be been being do does did " +
    "i me my you your we our us he she it they them their his her its this that these those there here what who " +
    "whom which when where why how did say said says tell told talk talked talking mention mentioned remember " +
    "anything something someone anyone everyone any some all just really very can could would should will " +
    "mekkana jarvis know think thing things stuff again ever")
    .split(" ")
);

// ── ontology ──────────────────────────────────────────────────────
function loadOntology() {
  const raw = JSON.parse(fs.readFileSync(ONTOLOGY_PATH, "utf8")).concepts || {};
  const parent = new Map();
  const word = new Map(); // single word → concepts
  const phrase = new Map(); // first word → [{ words, concept }]
  for (const [c, def] of Object.entries(raw)) {
    parent.set(c, def.parent || null);
    for (const t of [c.replace(/_/g, " "), ...(def.terms || [])]) {
      const ws = norm(t).split(" ").filter(Boolean);
      if (!ws.length) continue;
      if (ws.length === 1) {
        if (!word.has(ws[0])) word.set(ws[0], new Set());
        word.get(ws[0]).add(c);
      } else {
        if (!phrase.has(ws[0])) phrase.set(ws[0], []);
        phrase.get(ws[0]).push({ words: ws, concept: c });
      }
    }
  }
  // concept → itself + all descendants (computed once; queries just look it up)
  const below = new Map([...parent.keys()].map((c) => [c, new Set([c])]));
  for (const c of parent.keys()) {
    for (let p = parent.get(c); p; p = parent.get(p)) below.get(p)?.add(c);
  }
  return { parent, word, phrase, below };
}

/** "I'll" → "I", "Iris's" → "Iris", "we're" → "we" (before tagging, so "I'll" isn't "ill") */
const uncontract = (text) => String(text || "").replace(/\b(\w+)['’](ll|re|ve|d|s|m|t)\b/gi, "$1");

/** Light stemming so "tests" hits "test", "drawings" hits "drawing" */
const stem = (w) => (w.length > 4 && w.endsWith("ies") ? w.slice(0, -3) + "y" : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

// ── time words → [since, until] (seconds) ─────────────────────────
function timeWindow(text, now = new Date()) {
  const t = norm(text);
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const s = (d) => d.getTime() / 1000;
  const today = day(now);
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  if (/\bthis morning\b/.test(t)) return [s(today), s(today) + 12 * 3600];
  if (/\bthis afternoon\b/.test(t)) return [s(today) + 12 * 3600, s(today) + 18 * 3600];
  if (/\b(this evening|tonight)\b/.test(t)) return [s(today) + 17 * 3600, s(today) + 30 * 3600];
  if (/\blast night\b/.test(t)) return [s(addDays(today, -1)) + 17 * 3600, s(today) + 6 * 3600];
  if (/\btoday\b/.test(t)) return [s(today), s(addDays(today, 1))];
  if (/\byesterday\b/.test(t)) return [s(addDays(today, -1)), s(today)];
  if (/\b(earlier|just now|a minute ago|a few minutes ago)\b/.test(t)) return [s(now) - 3 * 3600, s(now)];
  if (/\bthis week\b/.test(t)) return [s(addDays(today, -today.getDay())), s(addDays(today, 1))];
  if (/\blast week\b/.test(t)) return [s(addDays(today, -today.getDay() - 7)), s(addDays(today, -today.getDay()))];
  const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const m = t.match(/\b(?:on |last )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (m && /\b(on|last)\s/.test(t.slice(Math.max(0, (m.index || 0) - 5), (m.index || 0) + 5))) {
    const back = (today.getDay() - days.indexOf(m[1]) + 7) % 7 || 7;
    const d = addDays(today, -back);
    return [s(d), s(addDays(d, 1))];
  }
  return null;
}

class MemoryStore {
  /** @param {{ faces: object, log?: (s: string) => void, indexPath?: string }} opts */
  constructor({ faces, log, indexPath = HNSW_PATH, selfTick = true }) {
    this.indexPath = indexPath;
    this.faces = faces; // FaceIdentity (people + db)
    this.db = faces.db.db; // same SQLite file as people
    this.log = log || (() => {});
    this.onto = loadOntology();
    this.meta = new Map(); // hnsw label → { t, uids:Set } (for search-time filtering)
    this.embedQueue = [];
    this.embedding = false;
    this.consolidating = Promise.resolve();
    this.open = null; // { ids, start, last } — the episode being heard right now
    this.schema();
    this.loadVectors();
    if (selfTick) {
      this.timer = setInterval(() => this.tick(), 30_000);
      this.timer.unref?.();
    }
    this.backfill(); // before any new line arrives, so nothing is consolidated twice
  }

  // ── schema / indexes ────────────────────────────────────────────
  schema() {
    const cols = this.db.prepare("PRAGMA table_info(archive)").all().map((c) => c.name);
    if (!cols.includes("episode_id")) this.db.exec("ALTER TABLE archive ADD COLUMN episode_id INTEGER");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS archive_t ON archive(t);
      CREATE INDEX IF NOT EXISTS archive_episode ON archive(episode_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(text, content='archive', content_rowid='id', tokenize='porter unicode61');

      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        start_t REAL NOT NULL, end_t REAL NOT NULL,
        title TEXT NOT NULL, narrative TEXT NOT NULL,
        mood TEXT, people TEXT NOT NULL DEFAULT '[]', lines INTEGER NOT NULL DEFAULT 0,
        writer TEXT, created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS episodes_t ON episodes(start_t);
      CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(title, narrative, content='episodes', content_rowid='id', tokenize='porter unicode61');

      CREATE TABLE IF NOT EXISTS facts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        episode_id INTEGER NOT NULL, uid TEXT, person TEXT,
        kind TEXT NOT NULL, text TEXT NOT NULL, when_text TEXT, t REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS facts_uid ON facts(uid, t);
      CREATE INDEX IF NOT EXISTS facts_episode ON facts(episode_id);
      CREATE INDEX IF NOT EXISTS facts_kind_t ON facts(kind, t);
      CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(text, person, content='facts', content_rowid='id', tokenize='porter unicode61');

      CREATE TABLE IF NOT EXISTS mem_people (kind TEXT NOT NULL, ref_id INTEGER NOT NULL, uid TEXT NOT NULL, role TEXT, t REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS mem_people_uid ON mem_people(uid, t);
      CREATE INDEX IF NOT EXISTS mem_people_ref ON mem_people(kind, ref_id);

      CREATE TABLE IF NOT EXISTS mem_concepts (kind TEXT NOT NULL, ref_id INTEGER NOT NULL, concept TEXT NOT NULL, t REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS mem_concepts_c ON mem_concepts(concept, t);
      CREATE INDEX IF NOT EXISTS mem_concepts_ref ON mem_concepts(kind, ref_id);

      CREATE TABLE IF NOT EXISTS mem_vectors (label INTEGER PRIMARY KEY, vec BLOB NOT NULL);
    `);
  }

  // ── vector index (HNSW) ─────────────────────────────────────────
  loadVectors() {
    const dim = infra.embeddingDim();
    const rows = this.db.prepare("SELECT label, vec FROM mem_vectors").all();
    this.hnsw = new HierarchicalNSW("cosine", dim);
    const cap = Math.max(1024, rows.length * 2);
    let loaded = false;
    if (fs.existsSync(this.indexPath)) {
      try {
        this.hnsw.readIndexSync(this.indexPath, true);
        loaded = this.hnsw.getCurrentCount() === rows.length;
        if (loaded && this.hnsw.getMaxElements() < cap) this.hnsw.resizeIndex(cap);
      } catch {
        loaded = false;
      }
    }
    if (!loaded) {
      // one-time rebuild at startup from the stored vectors (not a search)
      this.hnsw = new HierarchicalNSW("cosine", dim);
      this.hnsw.initIndex({ maxElements: cap, m: 16, efConstruction: 200, allowReplaceDeleted: true });
      for (const r of rows) this.hnsw.addPoint(Array.from(new Float32Array(r.vec.buffer, r.vec.byteOffset, dim)), r.label);
      if (rows.length) this.saveSoon();
    }
    this.hnsw.setEf(64);
    // per-label filter info (time + people) so search can filter inside the graph walk
    for (const r of rows) this.meta.set(r.label, this.metaFor(unlabel(r.label)));
    this.log(`[Memory] index: ${rows.length} vectors · ${this.count("episodes")} episodes · ${this.count("facts")} facts`);
  }

  count(table) {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  }

  metaFor({ kind, id }) {
    const t =
      kind === "line"
        ? this.db.prepare("SELECT t FROM archive WHERE id = ?").get(id)?.t
        : kind === "episode"
          ? this.db.prepare("SELECT start_t AS t FROM episodes WHERE id = ?").get(id)?.t
          : this.db.prepare("SELECT t FROM facts WHERE id = ?").get(id)?.t;
    const uids = new Set(this.db.prepare("SELECT uid FROM mem_people WHERE kind = ? AND ref_id = ?").all(kind, id).map((r) => r.uid));
    return { t: t || 0, uids };
  }

  saveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        this.hnsw.writeIndexSync(this.indexPath);
      } catch (e) {
        this.log(`[Memory] index save failed: ${e.message}`);
      }
    }, 2000);
    this.saveTimer.unref?.();
  }

  /** Queue texts for embedding; vectors go into SQLite + the HNSW graph */
  enqueueVectors(items) {
    this.embedQueue.push(...items);
    if (!this.embedding) void this.drainVectors();
  }

  async drainVectors() {
    this.embedding = true;
    try {
      while (this.embedQueue.length) {
        const batch = this.embedQueue.splice(0, 32);
        let vecs;
        try {
          vecs = await infra.embedText(batch.map((b) => b.text));
        } catch (e) {
          this.log(`[Memory] embedding unavailable (${e.message}) — will retry`);
          this.embedQueue.unshift(...batch);
          setTimeout(() => void this.drainVectors(), 15000).unref?.();
          return;
        }
        const ins = this.db.prepare("INSERT OR REPLACE INTO mem_vectors (label, vec) VALUES (?, ?)");
        batch.forEach((b, i) => {
          const l = label(b.kind, b.id);
          const v = Float32Array.from(vecs[i]);
          ins.run(l, Buffer.from(v.buffer));
          if (this.hnsw.getCurrentCount() >= this.hnsw.getMaxElements()) this.hnsw.resizeIndex(this.hnsw.getMaxElements() * 2);
          this.hnsw.addPoint(Array.from(v), l, true);
          this.meta.set(l, this.metaFor({ kind: b.kind, id: b.id }));
        });
        this.saveSoon();
      }
    } finally {
      this.embedding = false;
    }
  }

  // ── marks: concepts + people (written once, looked up by index) ──
  concepts(text) {
    const out = new Set();
    const ws = norm(uncontract(text)).split(" ").filter(Boolean);
    for (let i = 0; i < ws.length; i++) {
      for (const w of new Set([ws[i], stem(ws[i])])) for (const c of this.onto.word.get(w) || []) out.add(c);
      for (const p of this.onto.phrase.get(ws[i]) || []) {
        if (p.words.every((w, k) => ws[i + k] === w || stem(ws[i + k] || "") === w)) out.add(p.concept);
      }
    }
    return out;
  }

  /** Known people named in the text → uids */
  mentioned(text) {
    const names = new Map();
    for (const p of this.faces.people.values()) if (p.name) names.set(norm(p.name).split(" ")[0], p.uid);
    const out = new Set();
    for (const w of norm(uncontract(text)).split(" ")) {
      const uid = names.get(w) || names.get(stem(w));
      if (uid) out.add(uid);
    }
    return out;
  }

  mark(kind, id, t, text, people /* Map uid→role */) {
    const c = this.db.prepare("INSERT INTO mem_concepts (kind, ref_id, concept, t) VALUES (?, ?, ?, ?)");
    for (const concept of this.concepts(text)) c.run(kind, id, concept, t);
    const p = this.db.prepare("INSERT INTO mem_people (kind, ref_id, uid, role, t) VALUES (?, ?, ?, ?, ?)");
    for (const [uid, role] of people) p.run(kind, id, uid, role, t);
  }

  // ── LAYER 1: a heard line ───────────────────────────────────────
  /** Store what someone said (who may be null); indexes it and adds it to the open episode */
  addHeard(uid, text, tag = "heard") {
    const id = this.faces.db.archive(uid, text, tag);
    const t = this.db.prepare("SELECT t FROM archive WHERE id = ?").get(id).t;
    this.db.prepare("INSERT INTO archive_fts (rowid, text) VALUES (?, ?)").run(id, text);
    const people = new Map([...this.mentioned(text)].map((u) => [u, "mentioned"]));
    if (uid) people.set(uid, "spoke");
    this.mark("line", id, t, text, people);
    this.enqueueVectors([{ kind: "line", id, text }]);

    const now = t * 1000;
    if (this.open && (now - this.open.last > EPISODE_GAP_MS || this.open.ids.length >= EPISODE_MAX_LINES)) this.closeEpisode();
    if (!this.open) this.open = { ids: [], start: now, last: now };
    this.open.ids.push(id);
    this.open.last = now;
    return id;
  }

  tick() {
    if (this.open && Date.now() - this.open.last > EPISODE_GAP_MS) this.closeEpisode();
  }

  closeEpisode() {
    const ids = this.open?.ids || [];
    this.open = null;
    if (ids.length) this.consolidating = this.consolidating.then(() => this.consolidate(ids)).catch((e) => this.log(`[Memory] consolidation failed: ${e.message}`));
    return this.consolidating;
  }

  /** Startup: lines never consolidated (e.g. backend restarted mid-episode) → episodes */
  backfill() {
    const rows = this.db.prepare("SELECT id, t FROM archive WHERE episode_id IS NULL ORDER BY t").all();
    if (!rows.length) return;
    let group = [];
    let last = 0;
    const groups = [];
    for (const r of rows) {
      if (group.length && (r.t - last) * 1000 > EPISODE_GAP_MS) (groups.push(group), (group = []));
      group.push(r.id);
      last = r.t;
    }
    // the most recent group may still be going on — keep it open
    if (group.length && Date.now() - last * 1000 <= EPISODE_GAP_MS) this.open = { ids: group, start: rows.find((r) => r.id === group[0]).t * 1000, last: last * 1000 };
    else if (group.length) groups.push(group);
    // lines indexed before marks existed (older archive rows)
    const unmarked = this.db.prepare("SELECT a.id, a.uid, a.text, a.t FROM archive a WHERE a.episode_id IS NULL AND NOT EXISTS (SELECT 1 FROM mem_concepts c WHERE c.kind = 'line' AND c.ref_id = a.id) AND NOT EXISTS (SELECT 1 FROM mem_people p WHERE p.kind = 'line' AND p.ref_id = a.id)").all();
    for (const r of unmarked) {
      this.db.prepare("INSERT OR IGNORE INTO archive_fts (rowid, text) VALUES (?, ?)").run(r.id, r.text);
      const people = new Map([...this.mentioned(r.text)].map((u) => [u, "mentioned"]));
      if (r.uid) people.set(r.uid, "spoke");
      this.mark("line", r.id, r.t, r.text, people);
      if (!this.meta.has(label("line", r.id))) this.enqueueVectors([{ kind: "line", id: r.id, text: r.text }]);
    }
    for (const g of groups) this.consolidating = this.consolidating.then(() => this.consolidate(g)).catch((e) => this.log(`[Memory] consolidation failed: ${e.message}`));
    if (groups.length) this.log(`[Memory] consolidating ${groups.length} earlier episode(s)`);
  }

  /** Newest facts or plans (kind = "fact" | "plan"), via the (kind, t) index */
  recent(kind, limit = 6) {
    return this.db
      .prepare("SELECT person, text, when_text, t FROM facts WHERE kind = ? ORDER BY t DESC LIMIT ?")
      .all(kind, limit)
      .map((r) => ({ who: r.person || null, text: r.text, when: r.when_text || null, t: r.t }));
  }

  nameOf(uid) {
    return (uid && this.faces.people.get(uid)?.name) || null;
  }

  uidOf(name) {
    const n = norm(name).split(" ")[0];
    for (const p of this.faces.people.values()) if (p.name && norm(p.name).split(" ")[0] === n) return p.uid;
    return null;
  }

  // ── LAYER 2: consolidation → episode ────────────────────────────
  async consolidate(ids) {
    const q = this.db.prepare(`SELECT id, uid, text, t, topic FROM archive WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY t, id`);
    const lines = q.all(...ids);
    if (!lines.length) return null;
    const fmt = (t) => new Date(t * 1000).toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false });
    // her own executions are "action" lines: what she did, not something said
    const me = agentName();
    const speaker = (l) => (l.topic === "action" || l.topic === "lookup" ? `${me} (did)` : this.nameOf(l.uid) || "Someone");
    const transcript = lines.map((l) => `[${fmt(l.t)}] ${speaker(l)}: ${l.text}`).join("\n");
    const known = [...this.faces.people.values()].filter((p) => p.name).map((p) => `${p.name}${p.style ? ` (${p.style})` : ""}`);

    let out = null;
    try {
      out = await infra.writeJson("memory_writer", {
        system:
          "You turn overheard household conversation into a clean memory, like a thoughtful person remembering their day. " +
          "Write in the third person, past tense, in the order things happened, using people's names. Never assume anyone's gender: use names, or 'they' if a pronoun is needed. Be faithful: only what was said, no guesses. " +
          "Speech-to-text may contain small errors; fix obvious ones silently. Ignore filler and noise. " +
          `Lines from '${me} (did)' are things the assistant (${me}) did (looked something up, checked the computer, saved a memory) with the result — include them as part of what happened.`,
        user:
          `People in this home: ${known.join(", ") || "unknown"}. The assistant is ${me}.\n` +
          `Date: ${new Date(lines[0].t * 1000).toDateString()}\n\nTranscript:\n${transcript}\n\n` +
          'Return JSON: {"title": short title (max 8 words), "narrative": 1-5 sentences telling what happened, ' +
          '"mood": one or two words for the overall mood, "people": [names who took part], ' +
          '"facts": [{"person": name, "fact": lasting fact about them worth remembering}], ' +
          '"plans": [{"who": name(s), "what": what is planned, "when": when, as said}]}. Use [] when there are none.',
      });
    } catch (e) {
      this.log(`[Memory] memory_writer unavailable (${e.message}) — storing a plain episode`);
    }
    const plain = !out?.narrative;
    if (plain) {
      // fallback: still structured (who, when, topics), narrative = the lines in order
      const topics = [...this.concepts(lines.map((l) => l.text).join(" "))].slice(0, 3).map((c) => c.replace(/_/g, " "));
      out = {
        title: topics.length ? `Talk about ${topics.join(", ")}` : "Conversation",
        narrative: lines.map((l) => `${speaker(l)} said "${l.text}"`).join(" Then "),
        mood: null,
        people: [...new Set(lines.map(speaker))],
        facts: [],
        plans: [],
      };
    }
    const start = lines[0].t;
    const end = lines[lines.length - 1].t;
    const title = String(out.title || "Conversation").slice(0, 120);
    const narrative = String(out.narrative).slice(0, 2000);
    const peopleNames = (Array.isArray(out.people) ? out.people : []).map(String).slice(0, 12);
    const writer = plain ? "plain" : infra.describe().memory_writer;

    const ep = Number(
      this.db
        .prepare("INSERT INTO episodes (start_t, end_t, title, narrative, mood, people, lines, writer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(start, end, title, narrative, out.mood ? String(out.mood).slice(0, 40) : null, JSON.stringify(peopleNames), lines.length, writer, Date.now() / 1000).lastInsertRowid
    );
    this.db.prepare("INSERT INTO episodes_fts (rowid, title, narrative) VALUES (?, ?, ?)").run(ep, title, narrative);
    this.db.prepare(`UPDATE archive SET episode_id = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(ep, ...ids);

    // who was there: speakers + named participants + anyone mentioned
    const people = new Map();
    for (const l of lines) if (l.uid) people.set(l.uid, "spoke");
    for (const n of peopleNames) {
      const u = this.uidOf(n);
      if (u && !people.has(u)) people.set(u, "present");
    }
    for (const u of this.mentioned(`${title} ${narrative}`)) if (!people.has(u)) people.set(u, "mentioned");
    this.mark("episode", ep, start, `${title} ${narrative} ${lines.map((l) => l.text).join(" ")}`, people);

    // LAYER 3 extras: facts + plans, each its own searchable memory
    const vecs = [{ kind: "episode", id: ep, text: `${title}. ${narrative}` }];
    const addFact = (kind, person, text, whenText) => {
      if (!text) return;
      const uid = person ? this.uidOf(person) : null;
      const id = Number(
        this.db
          .prepare("INSERT INTO facts (episode_id, uid, person, kind, text, when_text, t) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(ep, uid, person || null, kind, text.slice(0, 400), whenText || null, start).lastInsertRowid
      );
      this.db.prepare("INSERT INTO facts_fts (rowid, text, person) VALUES (?, ?, ?)").run(id, text, person || "");
      const fp = new Map(uid ? [[uid, "about"]] : []);
      for (const u of this.mentioned(text)) if (!fp.has(u)) fp.set(u, "mentioned");
      this.mark("fact", id, start, `${text} ${whenText || ""}`, fp);
      vecs.push({ kind: "fact", id, text: `${person ? person + ": " : ""}${text}${whenText ? ` (${whenText})` : ""}` });
    };
    for (const f of Array.isArray(out.facts) ? out.facts : []) addFact("fact", f?.person && String(f.person), String(f?.fact || "").trim());
    for (const p of Array.isArray(out.plans) ? out.plans : []) addFact("plan", p?.who && String(p.who), String(p?.what || "").trim(), p?.when && String(p.when));
    this.enqueueVectors(vecs);
    this.log(`[Memory] episode #${ep} "${title}" — ${lines.length} line(s), ${vecs.length - 1} fact/plan(s) (${writer})`);
    return ep;
  }

  // ── search ──────────────────────────────────────────────────────
  /**
   * @param {string} query what they asked ("what did Iris say about school?")
   * @param {{ k?: number }} opts
   */
  async search(query, { k = 5 } = {}) {
    const window = timeWindow(query);
    const [since, until] = window || [0, 1e12];
    const people = [...this.mentioned(query)];
    const isPersonWord = (w) => people.some((u) => [w, stem(w)].includes(norm(this.nameOf(u) || "").split(" ")[0]));
    const words = [...new Set(norm(query).split(" ").filter((w) => w.length > 1 && !STOP.has(w) && !isPersonWord(w)))];
    const concepts = new Set();
    for (const c of this.concepts(words.join(" "))) for (const d of this.onto.below.get(c) || [c]) concepts.add(d);
    const ftsQuery = words
      .filter((w) => !/^(today|yesterday|tonight|morning|afternoon|evening|week|last|earlier|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/.test(w))
      .map((w) => `"${w.replace(/"/g, "")}"`)
      .join(" OR ");

    const lists = [];
    const inPeople = (uids) => !people.length || people.some((u) => uids.has(u));

    // vectors — HNSW walk, filtered by time/people as it goes
    if (words.length) {
      try {
        const [qv] = await infra.embedText([query], { query: true });
        const n = Math.min(40, this.hnsw.getCurrentCount());
        if (n > 0) {
          const filter = (l) => {
            const m = this.meta.get(l);
            return !!m && m.t >= since && m.t <= until && inPeople(m.uids);
          };
          const r = this.hnsw.searchKnn(qv, n, filter);
          lists.push({ name: "vector", hits: r.neighbors.map(unlabel) });
        }
      } catch (e) {
        this.log(`[Memory] vector search unavailable (${e.message})`);
      }
    }

    // keywords — FTS5 inverted indexes, bm25
    if (ftsQuery) {
      const fts = (sql) => {
        try {
          return this.db.prepare(sql).all(ftsQuery, since, until);
        } catch {
          return [];
        }
      };
      const hits = [
        ...fts("SELECT 'episode' AS kind, e.id, bm25(episodes_fts) AS s FROM episodes_fts JOIN episodes e ON e.id = episodes_fts.rowid WHERE episodes_fts MATCH ? AND e.start_t BETWEEN ? AND ? ORDER BY s LIMIT 20"),
        ...fts("SELECT 'fact' AS kind, f.id, bm25(facts_fts) AS s FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid WHERE facts_fts MATCH ? AND f.t BETWEEN ? AND ? ORDER BY s LIMIT 20"),
        ...fts("SELECT 'line' AS kind, a.id, bm25(archive_fts) AS s FROM archive_fts JOIN archive a ON a.id = archive_fts.rowid WHERE archive_fts MATCH ? AND a.t BETWEEN ? AND ? ORDER BY s LIMIT 20"),
      ].sort((a, b) => a.s - b.s);
      lists.push({ name: "keyword", hits: hits.map((h) => ({ kind: h.kind, id: h.id })) });
    }

    // ontology — concept marks (query concept + its descendants)
    if (concepts.size) {
      const cs = [...concepts];
      const hits = this.db
        .prepare(`SELECT kind, ref_id AS id, COUNT(*) AS n, MAX(t) AS t FROM mem_concepts WHERE concept IN (${cs.map(() => "?").join(",")}) AND t BETWEEN ? AND ? GROUP BY kind, ref_id ORDER BY n DESC, t DESC LIMIT 40`)
        .all(...cs, since, until);
      lists.push({ name: "ontology", hits });
    }

    // people / time only ("what did Iris say today?") — newest first, by index
    if (people.length && !words.length) {
      const hits = this.db
        .prepare(`SELECT kind, ref_id AS id FROM mem_people WHERE uid IN (${people.map(() => "?").join(",")}) AND t BETWEEN ? AND ? ORDER BY t DESC LIMIT 40`)
        .all(...people, since, until);
      lists.push({ name: "people", hits });
    } else if (window && !words.length) {
      const hits = this.db.prepare("SELECT 'episode' AS kind, id FROM episodes WHERE start_t BETWEEN ? AND ? ORDER BY start_t DESC LIMIT 20").all(since, until);
      lists.push({ name: "time", hits });
    }

    // fuse (reciprocal rank fusion); a raw line votes for its episode once consolidated
    const score = new Map();
    const evidence = new Map(); // episode id → [line ids]
    const epOfLine = this.db.prepare("SELECT episode_id FROM archive WHERE id = ?");
    const topicOf = this.db.prepare("SELECT topic FROM archive WHERE id = ?");
    const epOfFact = this.db.prepare("SELECT episode_id FROM facts WHERE id = ?");
    const peopleOf = this.db.prepare("SELECT uid FROM mem_people WHERE kind = ? AND ref_id = ?");
    for (const list of lists) {
      const seen = new Set();
      list.hits.forEach((h, rank) => {
        let key = `${h.kind}:${h.id}`;
        if (h.kind === "line" && topicOf.get(h.id)?.topic === "lookup") return; // her own memory lookups aren't answers
        if (h.kind === "line") {
          const ep = epOfLine.get(h.id)?.episode_id;
          if (ep) {
            if (!evidence.has(ep)) evidence.set(ep, []);
            if (evidence.get(ep).length < 2 && !evidence.get(ep).includes(h.id)) evidence.get(ep).push(h.id);
            key = `episode:${ep}`;
          }
        }
        if (seen.has(key)) return;
        seen.add(key);
        // people filter as a hard constraint (point lookups on an index)
        if (people.length && !["vector", "people"].includes(list.name)) {
          const [kind, id] = key.split(":");
          const uids = new Set(peopleOf.all(kind, Number(id)).map((r) => r.uid));
          if (!inPeople(uids)) return;
        }
        score.set(key, (score.get(key) || 0) + 1 / (RRF_K + rank + 1));
        // a fact also lifts its episode a little
        if (h.kind === "fact") {
          const ep = epOfFact.get(h.id)?.episode_id;
          if (ep) score.set(`episode:${ep}`, (score.get(`episode:${ep}`) || 0) + 0.5 / (RRF_K + rank + 1));
        }
      });
    }

    const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, k);
    const results = ranked.map(([key, s]) => this.describe(key, s, evidence));
    return { query, window, people: people.map((u) => this.nameOf(u)), concepts: [...concepts].slice(0, 8), lists: lists.map((l) => `${l.name}:${l.hits.length}`), results };
  }

  describe(key, score, evidence) {
    const [kind, idStr] = key.split(":");
    const id = Number(idStr);
    const when = (t) => new Date(t * 1000).toLocaleString("en-CA", { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    if (kind === "episode") {
      const e = this.db.prepare("SELECT * FROM episodes WHERE id = ?").get(id);
      const facts = this.db.prepare("SELECT person, kind, text, when_text FROM facts WHERE episode_id = ? LIMIT 6").all(id);
      const quotes = (evidence.get(id) || []).map((lid) => this.db.prepare("SELECT uid, text FROM archive WHERE id = ?").get(lid)).filter(Boolean).map((l) => ({ who: this.nameOf(l.uid), text: l.text }));
      return { kind, id, score, when: when(e.start_t), title: e.title, narrative: e.narrative, mood: e.mood, people: JSON.parse(e.people || "[]"), facts, quotes };
    }
    if (kind === "fact") {
      const f = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id);
      return { kind, id, score, when: when(f.t), person: f.person, type: f.kind, text: f.text, when_text: f.when_text };
    }
    const l = this.db.prepare("SELECT * FROM archive WHERE id = ?").get(id);
    if (l.topic === "action") return { kind: "action", id, score, when: when(l.t), text: l.text.replace(/^[^"]{1,40} did (?=")/, "") };
    return { kind: "line", id, score, when: when(l.t), who: this.nameOf(l.uid), text: l.text };
  }

  /** Spoken-friendly summary of search results for the agent */
  static summarize(r) {
    if (!r.results.length) return `Nothing in memory matches "${r.query}".`;
    return r.results
      .map((x) => {
        if (x.kind === "episode") {
          const extra = x.facts.length ? ` Noted: ${x.facts.map((f) => `${f.person ? f.person + " — " : ""}${f.text}${f.when_text ? ` (${f.when_text})` : ""}`).join("; ")}.` : "";
          return `${x.when} — ${x.title}: ${x.narrative}${extra}`;
        }
        if (x.kind === "action") return `${x.when} — You did: ${x.text}`;
        if (x.kind === "fact") return `${x.when} — ${x.type === "plan" ? "Plan" : "Fact"}: ${x.person ? x.person + " — " : ""}${x.text}${x.when_text ? ` (${x.when_text})` : ""}`;
        return `${x.when} — ${x.who || "Someone"} said: "${x.text}" (not yet consolidated)`;
      })
      .join("\n");
  }
}

module.exports = { MemoryStore, timeWindow, loadOntology };
