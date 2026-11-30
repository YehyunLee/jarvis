/**
 * Turn router — decides, on this machine and before any AI provider sees it,
 * whether something said during a voice session is for Mekkana.
 *
 *   session mic ──WS /voice/tone──▶ speech bursts ──▶ local whisper (Python)
 *        │                                              │
 *        │                     ┌──── for her ───────────┤
 *        │                     ▼                        ▼
 *        │        "user_turn" → display → provider.sendText()   archive (SQLite)
 *        │        (she thinks + speaks: tokens)                 (provider never sees it:
 *        │                                                       zero tokens)
 *
 * One path for every provider (ElevenLabs, OpenAI, Gemini): providers no longer
 * listen to the mic themselves; they only get the turns routed to them.
 *
 * "For her" (all local, no model):
 *   • her name is said ("Mekkana", "Jarvis")              → reply
 *   • it starts with someone else's name ("Iris, …")      → archive (talking to them)
 *   • only one person here                                → reply (it's just you two)
 *   • she spoke in the last FOLLOW_UP_MS, and it's the
 *     person she's talking with (in a group)              → reply
 *   • otherwise (others around, no cue)                   → archive
 *
 * Mostly she listens (multi-way conversations): every utterance — in a session
 * or on standby — is encoded (whose voice: WavLM x-vector → person) and
 * remembered (archive, per person). Only turns for her reach a provider.
 */

const { norm } = require("./wake-match");
const fs = require("fs");
const path = require("path");

const infra = require("./infra"); // speech_to_text comes from infra (model + provider)
const RATE = 16000;
const BURST = { rms: 0.015, endSilenceMs: 700, minMs: 350, maxMs: 15000 };
const FOLLOW_UP_MS = 10000;
// whisper fills silence/noise with these — not speech
const JUNK = /^(you|thank you\.?|thanks\.?|thanks for watching!?|bye\.?|uh+|um+|hmm+|mm+|ah+|oh\.?|\.+|okay\.?)$/i;

const { soulPath } = require("./agent"); // the active agent's file (agents/index.json)

/** Her names (+ ASR spellings) from the soul, re-read when the file changes */
let namesCache = { mtime: 0, names: [] };
function herNames() {
  let mtime = 0;
  try {
    mtime = fs.statSync(soulPath()).mtimeMs;
  } catch {
    /* ignore */
  }
  if (mtime !== namesCache.mtime) {
    let w = {};
    try {
      w = JSON.parse(fs.readFileSync(soulPath(), "utf8")).wake || {};
    } catch {
      /* ignore */
    }
    const names = [w.name, ...(w.names || []), ...(w.asr_aliases || [])].map(norm).filter(Boolean);
    namesCache = { mtime, names: [...new Set(names)] };
  }
  return namesCache.names;
}

function rmsOf(buf) {
  const n = Math.floor(buf.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

class TurnRouter {
  /**
   * @param {{ faces: object, voices: object, sendTurn: (turn: object) => void,
   *           archive: (uid: string|null, text: string) => number,
   *           analyzeVoice?: (pcm: Buffer) => Promise<any>, log?: (s: string) => void }} opts
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.burst = null;
    this.queue = Promise.resolve();
    this.lastAgentSpokeAt = 0;
    this.sessionStartedAt = 0;
    this.stats = { reply: 0, archive: 0, dropped: 0 };
    this.partner = null; // uid of who she's talking with (last one routed to her)
    this.pendingFirst = null; // { text, speaker, at } — the request that woke her
  }

  /**
   * She was woken. If it came with a request ("Mekkana, what should I bring?"),
   * hold it and hand it over as the first turn once the session is live.
   */
  woke({ person, utterance }) {
    this.partner = person?.uid || null;
    this.pendingFirst = utterance ? { text: utterance, speaker: person?.name || null, at: Date.now() } : null;
  }

  /** Session is live — deliver the request that woke her (if any) */
  sessionLive() {
    const p = this.pendingFirst;
    this.pendingFirst = null;
    if (!p || Date.now() - p.at > 20000) return;
    this.stats.reply++;
    this.log?.(`[Turn] → ${require("./agent").agentName()} (woke) ${p.speaker ? p.speaker + ": " : ""}"${p.text.slice(0, 80)}"`);
    this.sendTurn({ text: p.text, speaker: p.speaker, why: "woke her" });
  }

  /**
   * Listening: encode whose voice it is, then remember what they said.
   * Used on standby (most of the time) and for turns not meant for her.
   */
  /** Whose voice is this clip? (encodes it: enrols / refines voiceprints too) */
  async whoSaid(clip) {
    if (!clip || clip.length < RATE || !this.analyzeVoice) return null;
    try {
      const r = await this.analyzeVoice(clip);
      return r?.embedding ? this.voices.observe(r.embedding) : null;
    } catch {
      return null; // voice model down — words still count
    }
  }

  async remember(text, clip, why = "heard", knownSpeaker) {
    if (!text || text.length < 2 || JUNK.test(text)) {
      this.stats.dropped++;
      return null;
    }
    const person = (knownSpeaker !== undefined ? knownSpeaker : await this.whoSaid(clip)) || this.voices.currentSpeaker?.() || null;
    const uid = person?.uid || this.soleUid();
    const id = this.archive(uid, text);
    this.stats.archive++;
    const name = person?.name || (uid && this.faces.people.get(uid)?.name) || null;
    this.log?.(`[Heard] #${id} (${why}, 0 tokens) ${name ? name + ": " : ""}"${text.slice(0, 80)}"`);
    return id;
  }

  /** Voice session opened — the first thing said is for her (she was just woken) */
  sessionStart() {
    this.sessionStartedAt = Date.now();
    this.lastAgentSpokeAt = Date.now(); // her greeting
    this.burst = null;
  }

  /** She just finished speaking (display tells us) */
  agentDone() {
    this.lastAgentSpokeAt = Date.now();
  }

  /** PCM16 frames from the session mic (paused by the display while she speaks) */
  onAudio(buf) {
    const rms = rmsOf(buf);
    const ms = (buf.length / 2 / RATE) * 1000;
    if (!this.burst) {
      if (rms < BURST.rms) return;
      this.burst = { chunks: [buf], ms, silentMs: 0 };
      return;
    }
    const b = this.burst;
    b.chunks.push(buf);
    b.ms += ms;
    b.silentMs = rms < BURST.rms ? b.silentMs + ms : 0;
    if (b.silentMs >= BURST.endSilenceMs || b.ms >= BURST.maxMs) {
      this.burst = null;
      if (b.ms - b.silentMs >= BURST.minMs) {
        const clip = Buffer.concat(b.chunks);
        // in order, one at a time — turns must not overtake each other
        this.queue = this.queue.then(() => this.handle(clip)).catch(() => {});
      }
    }
  }

  async transcribe(clip) {
    return infra.transcribe(clip, { hotwords: herNames().slice(0, 4).join(" ") });
  }

  async handle(clip) {
    let text = "";
    let heardFrom = null;
    try {
      [text, heardFrom] = await Promise.all([this.transcribe(clip), this.whoSaid(clip)]);
    } catch (e) {
      this.log?.(`[Turn] transcriber down (${e.message}) — nothing routed`);
      return;
    }
    if (!text || text.length < 2 || JUNK.test(text)) {
      this.stats.dropped++;
      return;
    }
    const speaker = heardFrom || this.voices.currentSpeaker?.() || null;
    const d = this.decide(text, Date.now(), speaker?.uid || null);
    const who = speaker?.name || null;
    if (d.route === "reply") {
      this.stats.reply++;
      if (speaker?.uid) this.partner = speaker.uid;
      this.log?.(`[Turn] → ${require("./agent").agentName()} (${d.why}) ${who ? who + ": " : ""}"${text.slice(0, 80)}"`);
      this.sendTurn({ text, speaker: who, why: d.why });
    } else {
      await this.remember(text, clip, d.why, speaker);
    }
  }

  /** uid of the only known person in view, if exactly one */
  soleUid() {
    const uids = [...new Set(this.faces.inView().map((f) => f.face_uid).filter(Boolean))];
    return uids.length === 1 ? uids[0] : null;
  }

  /** @returns {{ route: "reply"|"archive", why: string }} */
  decide(text, now = Date.now(), speakerUid = null) {
    const words = norm(text).split(" ").filter(Boolean);
    const joined = words.join(" ");
    const names = herNames();
    if (names.some((n) => (n.includes(" ") ? joined.includes(n) : words.includes(n)))) {
      return { route: "reply", why: "her name" };
    }
    // "Iris, …" — opening with someone else's name means it's for them
    const others = [...this.faces.people.values()].map((p) => norm(p.name)).filter((n) => n && !names.includes(n));
    if (words.length && others.includes(words[0])) return { route: "archive", why: `talking to ${words[0]}` };

    const inView = new Set(this.faces.inView().map((f) => f.face_uid || `track-${f.track_id}`));
    if (inView.size <= 1) return { route: "reply", why: "just the two of you" };
    // In a group, a follow-up only counts from the person she's talking with
    if (now - this.lastAgentSpokeAt <= FOLLOW_UP_MS && speakerUid && speakerUid === this.partner) {
      return { route: "reply", why: "follow-up" };
    }
    return { route: "archive", why: `${inView.size} people here, not addressed` };
  }
}

module.exports = { TurnRouter, FOLLOW_UP_MS };
