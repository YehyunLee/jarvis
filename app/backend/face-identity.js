/**
 * Face identity — the backend decides who is who.
 *
 * Input per frame: face detections from the Python vision service, each with a
 * 128-d SFace `embedding` (model output). Output: the same detections with
 * `track_id`, `face_uid`, `identity`, `pending` — embeddings stripped. The
 * display only draws these labels.
 *
 * Rules (all here, none in Python or the browser):
 *   1. Continue live tracks by IoU + embedding similarity.
 *   2. New track → gallery photo match → face DB match (same uid).
 *   3. Still unknown after ENROLL_FRAMES steady, clear frames → new person:
 *      uid, embedding saved, snapshot photo taken.
 *   4. Known person from a new angle → extra sample + photo (max MAX_SAMPLES).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { FaceDB, DATA_DIR } = require("./face-db");

const GALLERY_DIR = path.join(DATA_DIR, "gallery");
const VISION_HTTP = process.env.JARVIS_VISION_HTTP || "http://127.0.0.1:8010";

// Cosine similarity on unit SFace vectors (OpenCV reference threshold 0.363)
const MATCH_SIM = 0.4;
const TRACK_SIM = 0.3;
const NEW_ANGLE_SIM = 0.62;
const IOU_MATCH = 0.28;
const TRACK_TTL_MS = 4000;
const ENROLL_FRAMES = 5;
const ENROLL_MIN_PX = 64;
const ENROLL_MIN_SCORE = 0.75;
const MAX_SAMPLES = 8;
const SAMPLE_COOLDOWN_MS = 3000;
const TOUCH_EVERY_MS = 5000;
const GALLERY_RETRY_MS = 10000;
/** Away longer than this → the next sighting is a new visit ("last saw you …") */
const VISIT_GAP_MS = 10 * 60 * 1000;

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function unit(v) {
  const out = Float32Array.from(v);
  const n = Math.sqrt(dot(out, out));
  if (n > 0) for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

function mean(vecs) {
  const out = new Float32Array(vecs[0].length);
  for (const v of vecs) for (let i = 0; i < v.length; i++) out[i] += v[i];
  return unit(out);
}

function iou(a, b) {
  const iw = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
  const ih = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
  return union > 0 ? inter / union : 0;
}

const identityOf = (p) => p.name || `Face-${p.uid.slice(0, 4)}`;

/** Most recent non-neutral mood from an earlier visit (for "how did it go?") */
function lastNotableMood(moods) {
  const m = [...(moods || [])].reverse().find((x) => x.mood && x.mood !== "calm");
  return m ? { mood: m.mood, at: new Date(m.t).toISOString(), context: m.context || null } : null;
}

/** Ask the Python service for a snapshot crop (image processing only). */
async function requestCrop(jpeg, box) {
  const q = new URLSearchParams({ x1: box.x1, y1: box.y1, x2: box.x2, y2: box.y2 });
  const form = new FormData();
  form.append("file", new Blob([jpeg], { type: "image/jpeg" }), "frame.jpg");
  const res = await fetch(`${VISION_HTTP}/crop?${q}`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`crop ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Ask the Python service to embed a still image (gallery photos). */
async function requestEmbed(jpeg, filename) {
  const form = new FormData();
  form.append("file", new Blob([jpeg]), filename);
  const res = await fetch(`${VISION_HTTP}/embed`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`embed ${res.status}`);
  const data = await res.json();
  const best = (data.faces || []).find((f) => Array.isArray(f.embedding));
  return best ? unit(best.embedding) : null;
}

class FaceIdentity {
  constructor({ db } = {}) {
    this.db = db || new FaceDB();
    this.people = this.db.loadPeople();
    this.tracks = [];
    this.nextTrack = 1;
    this.gallery = new Map(); // name → Float32Array[]
    this.galleryState = { loaded: false, loading: false, lastTry: 0 };
    fs.mkdirSync(GALLERY_DIR, { recursive: true });
    console.log(`[Faces] DB loaded · ${this.people.size} people`);
  }

  // ── gallery (named reference photos) ──────────────────────────
  async loadGallery() {
    const g = this.galleryState;
    if (g.loading) return;
    g.loading = true;
    g.lastTry = Date.now();
    try {
      const next = new Map();
      const files = [];
      for (const entry of fs.readdirSync(GALLERY_DIR, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          for (const f of fs.readdirSync(path.join(GALLERY_DIR, entry.name))) {
            files.push({ name: entry.name, file: path.join(GALLERY_DIR, entry.name, f) });
          }
        } else {
          files.push({ name: path.parse(entry.name).name, file: path.join(GALLERY_DIR, entry.name) });
        }
      }
      for (const { name, file } of files) {
        if (!/\.(jpe?g|png|webp)$/i.test(file) || name.startsWith(".")) continue;
        const emb = await requestEmbed(fs.readFileSync(file), path.basename(file));
        if (!emb) {
          console.warn(`[Faces] gallery photo has no usable face · ${path.basename(file)}`);
          continue;
        }
        if (!next.has(name)) next.set(name, []);
        next.get(name).push(emb);
      }
      this.gallery = next;
      g.loaded = true;
      console.log(`[Faces] gallery: ${[...next.keys()].join(", ") || "(none)"}`);
    } catch (e) {
      // Vision service not up yet — try again later
      if (!g.loaded) console.warn(`[Faces] gallery not loaded yet (${e.message}) — will retry`);
    } finally {
      g.loading = false;
    }
    return [...this.gallery.keys()];
  }

  maybeLoadGallery() {
    const g = this.galleryState;
    if (!g.loaded && !g.loading && Date.now() - g.lastTry > GALLERY_RETRY_MS) void this.loadGallery();
  }

  // ── matching ──────────────────────────────────────────────────
  matchGallery(emb) {
    let best = MATCH_SIM;
    let bestName = null;
    for (const [name, embs] of this.gallery) {
      for (const g of embs) {
        const s = dot(emb, g);
        if (s > best) [best, bestName] = [s, name];
      }
    }
    return bestName;
  }

  matchPerson(emb) {
    let best = MATCH_SIM;
    let bestP = null;
    for (const p of this.people.values()) {
      if (!p.samples.length) continue; // known by voice only
      const s = Math.max(...p.samples.map((e) => dot(emb, e)));
      if (s > best) [best, bestP] = [s, p];
    }
    return bestP;
  }

  personNamed(name) {
    for (const p of this.people.values()) if (p.name === name) return p;
    return null;
  }

  // ── persistence ───────────────────────────────────────────────
  snapshot(person, sampleId, frame) {
    if (!frame?.jpeg) return;
    requestCrop(frame.jpeg, frame.box)
      .then((jpg) => this.db.savePhoto(person.uid, sampleId, jpg))
      .catch((e) => console.warn(`[Faces] snapshot failed for ${person.uid}: ${e.message}`));
  }

  enroll(track) {
    const avg = mean(track.pending.length ? track.pending : [track.emb]);
    const existing = track.galleryName ? this.personNamed(track.galleryName) : this.matchPerson(avg);
    if (existing) return existing;
    let uid;
    do uid = crypto.randomBytes(4).toString("hex");
    while (this.people.has(uid));
    const sampleId = this.db.create(uid, track.galleryName, avg);
    const now = Date.now();
    const person = {
      uid,
      name: track.galleryName,
      hits: 1,
      samples: [avg],
      notes: [],
      createdAt: now,
      lastSeen: now,
      voice: [],
      moods: [],
      style: null,
      firstMeeting: true,
      lastTouch: now,
      lastSample: now,
    };
    this.people.set(uid, person);
    this.snapshot(person, sampleId, track.bestFrame);
    console.log(`[Faces] new face saved · ${identityOf(person)} (photo + embedding)`);
    return person;
  }

  maybeAddSample(person, emb, frame) {
    const now = Date.now();
    if (person.samples.length >= MAX_SAMPLES || now - (person.lastSample || 0) < SAMPLE_COOLDOWN_MS) return;
    if (Math.max(...person.samples.map((e) => dot(emb, e))) >= NEW_ANGLE_SIM) return;
    const sampleId = this.db.addSample(person.uid, emb);
    person.samples.push(emb);
    person.lastSample = now;
    this.snapshot(person, sampleId, frame);
    console.log(`[Faces] sample added · ${identityOf(person)} (${person.samples.length}/${MAX_SAMPLES})`);
  }

  touch(person) {
    person.hits += 1;
    const now = Date.now();
    if (person.lastSeen && now - person.lastSeen > VISIT_GAP_MS) {
      person.prevVisit = person.lastSeen; // they were away — remember when we last saw them
      person.firstMeeting = false;
    }
    person.lastSeen = now;
    if (now - (person.lastTouch || 0) >= TOUCH_EVERY_MS) {
      person.lastTouch = now;
      this.db.touch(person.uid, person.hits, person.name);
    }
  }

  // ── management (HTTP API / agent tools) ───────────────────────
  list() {
    return this.db.list();
  }

  /** What JARVIS remembers about a person — fed to the voice agent */
  memoryOf(person) {
    if (!person) return null;
    return {
      uid: person.uid,
      name: person.name || null,
      identity: identityOf(person),
      first_met: person.createdAt ? new Date(person.createdAt).toISOString() : null,
      met_just_now: !!person.firstMeeting,
      previous_visit: person.prevVisit ? new Date(person.prevVisit).toISOString() : null,
      times_seen: person.hits,
      notes: (person.notes || []).slice(-12).map((n) => n.text),
      style: person.style || null,
      last_mood: lastNotableMood(person.moods),
      senses: [person.samples?.length && "face", person.voice?.length && "voice"].filter(Boolean),
    };
  }

  addMood(uid, mood) {
    const moods = this.db.addMood(uid, mood);
    const p = this.people.get(uid);
    if (moods && p) p.moods = moods;
    return moods;
  }

  setStyle(uid, style) {
    const ok = this.db.setStyle(uid, style);
    const p = this.people.get(uid);
    if (ok && p) p.style = style;
    return ok;
  }

  /** Re-read people from the DB (after a merge) and re-point live tracks */
  reloadPeople() {
    const old = this.people;
    this.people = this.db.loadPeople();
    for (const [uid, p] of this.people) {
      const o = old.get(uid);
      if (o) Object.assign(p, { prevVisit: o.prevVisit, lastTouch: o.lastTouch, lastSample: o.lastSample, firstMeeting: false });
    }
    for (const t of this.tracks) {
      if (t.person) t.person = this.people.get(t.person.uid) || null;
    }
  }

  /** Find a person by uid or (case-insensitive) name */
  find(ref) {
    if (!ref) return null;
    const key = String(ref).trim().toLowerCase();
    if (this.people.has(key)) return this.people.get(key);
    for (const p of this.people.values()) if ((p.name || "").toLowerCase() === key) return p;
    return null;
  }

  addNote(uid, text) {
    const notes = this.db.addNote(uid, text);
    const p = this.people.get(uid);
    if (notes && p) p.notes = notes;
    return notes;
  }

  editNote(uid, index, text) {
    const notes = this.db.editNote(uid, index, text);
    const p = this.people.get(uid);
    if (notes && p) p.notes = notes;
    return notes;
  }

  clearNotes(uid) {
    const ok = this.db.clearNotes(uid);
    const p = this.people.get(uid);
    if (ok && p) p.notes = [];
    return ok;
  }

  rename(uid, name) {
    const ok = this.db.rename(uid, name);
    const p = this.people.get(uid);
    if (ok && p) p.name = name;
    return ok;
  }

  delete(uid) {
    this.people.delete(uid);
    for (const t of this.tracks) if (t.person?.uid === uid) t.person = null;
    return this.db.delete(uid);
  }

  /** The most prominent person currently tracked (for "remember me as …") */
  currentPerson() {
    const live = this.tracks
      .filter((t) => t.person && Date.now() - t.lastSeen < 1500)
      .sort((a, b) => (b.box.x2 - b.box.x1) * (b.box.y2 - b.box.y1) - (a.box.x2 - a.box.x1) * (a.box.y2 - a.box.y1));
    return live[0]?.person || null;
  }

  /** Who is in view right now — for world telemetry */
  inView() {
    return this.tracks
      .filter((t) => Date.now() - t.lastSeen < 1500)
      .map((t) => ({
        track_id: t.id,
        face_uid: t.person?.uid || "",
        identity: t.person ? identityOf(t.person) : t.galleryName || `Unknown-${t.id}`,
        pending: !t.person,
        box: t.box,
        memory: this.memoryOf(t.person),
      }));
  }

  // ── per frame ─────────────────────────────────────────────────
  /**
   * @param {object[]} detections face detections (normalised x1..y2, score, size_px, embedding)
   * @param {Buffer|null} jpeg the frame they came from (for snapshots)
   */
  update(detections, jpeg) {
    this.maybeLoadGallery();
    const now = Date.now();
    this.tracks = this.tracks.filter((t) => now - t.lastSeen <= TRACK_TTL_MS);
    const used = new Set();
    const out = [];

    for (const det of detections) {
      const { embedding, ...rest } = det;
      if (rest.category !== "face" && rest.label !== "face") {
        out.push(rest);
        continue;
      }
      const emb = Array.isArray(embedding) && embedding.length ? unit(embedding) : null;
      const box = { x1: det.x1, y1: det.y1, x2: det.x2, y2: det.y2 };
      const good = !!emb && (det.size_px ?? 0) >= ENROLL_MIN_PX && (det.score ?? 0) >= ENROLL_MIN_SCORE;
      const frame = good && jpeg ? { jpeg, box } : null;

      // 1) continue a live track
      let track = null;
      let bestScore = 0;
      for (const t of this.tracks) {
        if (used.has(t.id)) continue;
        const ov = iou(box, t.box);
        const sim = emb && t.emb ? dot(emb, t.emb) : 0;
        if (ov >= IOU_MATCH || sim >= TRACK_SIM) {
          const score = ov * 0.5 + Math.max(0, sim) * 0.5;
          if (score > bestScore) [bestScore, track] = [score, t];
        }
      }
      if (!track) {
        track = { id: this.nextTrack++, box, emb, person: null, galleryName: null, steady: 0, pending: [], bestFrame: null, bestArea: 0, lastSeen: now };
        this.tracks.push(track);
      } else {
        track.box = box;
        track.lastSeen = now;
        if (emb) track.emb = track.emb ? unit(track.emb.map((v, i) => 0.7 * v + 0.3 * emb[i])) : emb;
      }
      used.add(track.id);

      // 2) who is it?
      if (!track.person && emb) {
        track.galleryName = track.galleryName || this.matchGallery(emb);
        track.person = (track.galleryName && this.personNamed(track.galleryName)) || this.matchPerson(emb);
        if (!track.person && good) {
          track.steady += 1;
          track.pending.push(emb);
          const area = (box.x2 - box.x1) * (box.y2 - box.y1);
          if (area > track.bestArea) [track.bestArea, track.bestFrame] = [area, frame];
          if (track.steady >= ENROLL_FRAMES) {
            track.person = this.enroll(track);
            track.pending = [];
            track.bestFrame = null;
          }
        }
      }

      if (track.person) {
        if (track.galleryName && !track.person.name) track.person.name = track.galleryName;
        this.touch(track.person);
        if (good) this.maybeAddSample(track.person, emb, frame);
      }

      out.push({
        ...rest,
        label: "face",
        category: "face",
        track_id: track.id,
        face_uid: track.person?.uid || "",
        identity: track.person ? identityOf(track.person) : track.galleryName || `Unknown-${track.id}`,
        pending: !track.person,
      });
    }
    return out;
  }
}

module.exports = { FaceIdentity, GALLERY_DIR };
