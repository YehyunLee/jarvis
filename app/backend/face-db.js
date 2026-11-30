/**
 * Face database — people, their embedding samples and snapshot photos.
 *
 *   data/faces.db          SQLite (tables: faces, face_samples)
 *   data/faces/<uid>/*.jpg snapshot photos (first one = profile picture)
 *
 * Embeddings are 128 float32s (SFace, L2-normalised) produced by the Python
 * vision service; everything else about identity lives here in Node.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.join(__dirname, "data");
const DB_PATH = path.join(DATA_DIR, "faces.db");
const PHOTO_DIR = path.join(DATA_DIR, "faces");
const UID_RE = /^[0-9a-f]{6,32}$/;

function toBlob(vec) {
  const f = Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

function fromBlob(blob) {
  const b = Buffer.from(blob);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

const MAX_NOTES = 40;
const MAX_MOODS = 30;

function parseJsonArray(raw) {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function parseNotes(raw) {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((n) => n && typeof n.text === "string") : [];
  } catch {
    return [];
  }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class FaceDB {
  constructor(dbPath = DB_PATH) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS faces (
        uid        TEXT PRIMARY KEY,
        name       TEXT,
        created_at REAL NOT NULL,
        last_seen  REAL NOT NULL,
        hits       INTEGER NOT NULL DEFAULT 1,
        photo      TEXT
      );
      CREATE TABLE IF NOT EXISTS face_samples (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        uid        TEXT NOT NULL REFERENCES faces(uid) ON DELETE CASCADE,
        embedding  BLOB NOT NULL,
        photo      TEXT,
        created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS face_samples_uid ON face_samples(uid);
    `);
    // v2: what JARVIS remembers about each person (JSON array of {t, text})
    const cols = this.db.prepare("PRAGMA table_info(faces)").all().map((c) => c.name);
    if (!cols.includes("notes")) this.db.exec("ALTER TABLE faces ADD COLUMN notes TEXT NOT NULL DEFAULT '[]'");
    // v3: emotional memory (JSON array of {t, mood, source}) + how to speak with them
    if (!cols.includes("moods")) this.db.exec("ALTER TABLE faces ADD COLUMN moods TEXT NOT NULL DEFAULT '[]'");
    if (!cols.includes("style")) this.db.exec("ALTER TABLE faces ADD COLUMN style TEXT");
    // v4: voiceprints — same person record, second sense (WavLM x-vectors, 512-d)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS voice_samples (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        uid        TEXT NOT NULL REFERENCES faces(uid) ON DELETE CASCADE,
        embedding  BLOB NOT NULL,
        created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS voice_samples_uid ON voice_samples(uid);
    `);
    // v5: wake voiceprints ("Hey Jarvis" clips) kept apart from general speech
    const vcols = this.db.prepare("PRAGMA table_info(voice_samples)").all().map((c) => c.name);
    if (!vcols.includes("kind")) this.db.exec("ALTER TABLE voice_samples ADD COLUMN kind TEXT NOT NULL DEFAULT 'speech'");
    // v6: archive — things heard that needed no reply, filed quietly (who said it, if known)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS archive (
        id    INTEGER PRIMARY KEY AUTOINCREMENT,
        t     REAL NOT NULL,
        uid   TEXT,
        text  TEXT NOT NULL,
        topic TEXT
      );
      CREATE INDEX IF NOT EXISTS archive_uid ON archive(uid);
    `);
  }

  /** File something heard (no reply needed). Returns the row id. */
  archive(uid, text, topic) {
    return Number(
      this.db
        .prepare("INSERT INTO archive (t, uid, text, topic) VALUES (?, ?, ?, ?)")
        .run(Date.now() / 1000, uid || null, text, topic || null).lastInsertRowid
    );
  }

  /** Recent archive entries, newest first (optionally for one person / matching text) */
  archived({ uid, q, limit = 20 } = {}) {
    const where = [];
    const args = [];
    if (uid) (where.push("uid = ?"), args.push(uid));
    if (q) (where.push("(text LIKE ? OR topic LIKE ?)"), args.push(`%${q}%`, `%${q}%`));
    const sql = `SELECT id, t, uid, text, topic FROM archive ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY t DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.min(100, limit));
  }

  /** uid → { uid, name, hits, samples: Float32Array[] } */
  loadPeople() {
    const people = new Map();
    for (const r of this.db.prepare("SELECT uid, name, hits, created_at, last_seen, notes, moods, style FROM faces").all()) {
      people.set(r.uid, {
        uid: r.uid,
        name: r.name,
        hits: r.hits,
        createdAt: r.created_at * 1000,
        lastSeen: r.last_seen * 1000,
        notes: parseNotes(r.notes),
        moods: parseJsonArray(r.moods),
        style: r.style || null,
        samples: [],
        voice: [],
        wake: [],
      });
    }
    for (const r of this.db.prepare("SELECT uid, embedding FROM face_samples ORDER BY id").all()) {
      people.get(r.uid)?.samples.push(fromBlob(r.embedding));
    }
    for (const r of this.db.prepare("SELECT uid, embedding, kind FROM voice_samples ORDER BY id").all()) {
      const p = people.get(r.uid);
      if (p) (r.kind === "wake" ? p.wake : p.voice).push(fromBlob(r.embedding));
    }
    // A person needs at least one sense on file (face or voice)
    for (const [uid, p] of people) if (!p.samples.length && !p.voice.length && !p.wake.length) people.delete(uid);
    return people;
  }

  create(uid, name, embedding) {
    const now = Date.now() / 1000;
    this.db
      .prepare("INSERT INTO faces(uid, name, created_at, last_seen, hits, photo) VALUES (?,?,?,?,1,NULL)")
      .run(uid, name ?? null, now, now);
    return this.addSample(uid, embedding);
  }

  /** A person known only by voice so far (no face samples yet) */
  createVoiceOnly(uid, embedding) {
    const now = Date.now() / 1000;
    this.db
      .prepare("INSERT INTO faces(uid, name, created_at, last_seen, hits, photo) VALUES (?,NULL,?,?,1,NULL)")
      .run(uid, now, now);
    return this.addVoiceSample(uid, embedding);
  }

  addVoiceSample(uid, embedding, kind = "speech") {
    const r = this.db
      .prepare("INSERT INTO voice_samples(uid, embedding, created_at, kind) VALUES (?,?,?,?)")
      .run(uid, toBlob(embedding), Date.now() / 1000, kind);
    return Number(r.lastInsertRowid);
  }

  /**
   * Fold person `from` into person `into` (same human, found by two senses).
   * Samples, voiceprints, notes and moods move; `into` keeps its name unless it has none.
   */
  merge(from, into) {
    const a = this.db.prepare("SELECT * FROM faces WHERE uid = ?").get(from);
    const b = this.db.prepare("SELECT * FROM faces WHERE uid = ?").get(into);
    if (!a || !b) return false;
    const notes = [...parseNotes(b.notes), ...parseNotes(a.notes)].slice(-MAX_NOTES);
    const moods = [...parseJsonArray(b.moods), ...parseJsonArray(a.moods)].sort((x, y) => x.t - y.t).slice(-MAX_MOODS);
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE face_samples SET uid = ? WHERE uid = ?").run(into, from);
      this.db.prepare("UPDATE voice_samples SET uid = ? WHERE uid = ?").run(into, from);
      this.db
        .prepare(
          `UPDATE faces SET name = COALESCE(name, ?), style = COALESCE(style, ?), notes = ?, moods = ?,
             hits = hits + ?, created_at = MIN(created_at, ?), photo = COALESCE(photo, ?) WHERE uid = ?`
        )
        .run(a.name, a.style, JSON.stringify(notes), JSON.stringify(moods), a.hits, a.created_at, a.photo, into);
      this.db.prepare("DELETE FROM faces WHERE uid = ?").run(from);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /** @returns sample row id */
  addSample(uid, embedding) {
    const r = this.db
      .prepare("INSERT INTO face_samples(uid, embedding, photo, created_at) VALUES (?,?,NULL,?)")
      .run(uid, toBlob(embedding), Date.now() / 1000);
    return Number(r.lastInsertRowid);
  }

  /** Save a snapshot JPEG for a sample; becomes the profile photo if none yet. */
  savePhoto(uid, sampleId, jpeg) {
    if (!UID_RE.test(uid) || !jpeg?.length) return null;
    const exists = this.db.prepare("SELECT 1 FROM faces WHERE uid = ?").get(uid);
    if (!exists) return null; // deleted while the crop was in flight
    const rel = `${uid}/${stamp()}-${crypto.randomBytes(2).toString("hex")}.jpg`;
    fs.mkdirSync(path.join(PHOTO_DIR, uid), { recursive: true });
    fs.writeFileSync(path.join(PHOTO_DIR, rel), jpeg);
    this.db.prepare("UPDATE face_samples SET photo = ? WHERE id = ?").run(rel, sampleId);
    this.db.prepare("UPDATE faces SET photo = COALESCE(photo, ?) WHERE uid = ?").run(rel, uid);
    return rel;
  }

  touch(uid, hits, name) {
    this.db
      .prepare("UPDATE faces SET last_seen = ?, hits = ?, name = COALESCE(name, ?) WHERE uid = ?")
      .run(Date.now() / 1000, hits, name ?? null, uid);
  }

  /** Remember a fact about a person. Keeps the newest MAX_NOTES. */
  addNote(uid, text) {
    const row = this.db.prepare("SELECT notes FROM faces WHERE uid = ?").get(uid);
    if (!row) return null;
    const notes = parseNotes(row.notes);
    notes.push({ t: Date.now(), text });
    const kept = notes.slice(-MAX_NOTES);
    this.db.prepare("UPDATE faces SET notes = ? WHERE uid = ?").run(JSON.stringify(kept), uid);
    return kept;
  }

  /** Emotional memory — a sustained mood seen on this person. Keeps the newest MAX_MOODS. */
  addMood(uid, mood) {
    const row = this.db.prepare("SELECT moods FROM faces WHERE uid = ?").get(uid);
    if (!row) return null;
    const moods = parseJsonArray(row.moods);
    moods.push({ t: Date.now(), ...mood });
    const kept = moods.slice(-MAX_MOODS);
    this.db.prepare("UPDATE faces SET moods = ? WHERE uid = ?").run(JSON.stringify(kept), uid);
    return kept;
  }

  /** How JARVIS should speak with this person (free text), null clears */
  setStyle(uid, style) {
    return this.db.prepare("UPDATE faces SET style = ? WHERE uid = ?").run(style ?? null, uid).changes > 0;
  }

  /** Replace (text) or remove (null) one note by index */
  editNote(uid, index, text) {
    const row = this.db.prepare("SELECT notes FROM faces WHERE uid = ?").get(uid);
    if (!row) return null;
    const notes = parseNotes(row.notes);
    if (index < 0 || index >= notes.length) return null;
    if (text) notes[index] = { ...notes[index], t: Date.now(), text };
    else notes.splice(index, 1);
    this.db.prepare("UPDATE faces SET notes = ? WHERE uid = ?").run(JSON.stringify(notes), uid);
    return notes;
  }

  clearNotes(uid) {
    return this.db.prepare("UPDATE faces SET notes = '[]' WHERE uid = ?").run(uid).changes > 0;
  }

  rename(uid, name) {
    return this.db.prepare("UPDATE faces SET name = ? WHERE uid = ?").run(name ?? null, uid).changes > 0;
  }

  delete(uid) {
    this.db.prepare("DELETE FROM face_samples WHERE uid = ?").run(uid);
    this.db.prepare("DELETE FROM voice_samples WHERE uid = ?").run(uid);
    const n = this.db.prepare("DELETE FROM faces WHERE uid = ?").run(uid).changes;
    if (UID_RE.test(uid)) fs.rmSync(path.join(PHOTO_DIR, uid), { recursive: true, force: true });
    return n > 0;
  }

  list() {
    return this.db
      .prepare(
        `SELECT f.uid, f.name, f.created_at, f.last_seen, f.hits, f.photo, f.notes, f.moods, f.style,
                (SELECT COUNT(*) FROM face_samples s WHERE s.uid = f.uid) AS samples,
                (SELECT COUNT(*) FROM voice_samples v WHERE v.uid = f.uid) AS voice_samples
         FROM faces f ORDER BY f.last_seen DESC`
      )
      .all()
      .map((r) => ({
        ...r,
        notes: parseNotes(r.notes),
        moods: parseJsonArray(r.moods),
        identity: r.name || `Face-${r.uid.slice(0, 4)}`,
      }));
  }

  photoPath(uid) {
    if (!UID_RE.test(uid)) return null;
    const row = this.db.prepare("SELECT photo FROM faces WHERE uid = ?").get(uid);
    if (!row?.photo) return null;
    const p = path.resolve(PHOTO_DIR, row.photo);
    if (!p.startsWith(path.resolve(PHOTO_DIR) + path.sep) || !fs.existsSync(p)) return null;
    return p;
  }
}

module.exports = { FaceDB, DB_PATH, PHOTO_DIR, DATA_DIR, UID_RE };
