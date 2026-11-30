/**
 * Voice identity — the same pipeline as faces, for voices.
 *
 *   Python (/voice/analyze) → 512-d WavLM voiceprint per speech clip (model only)
 *   VoiceIdentity (here)    → match / enrol / link / merge, all on the SAME
 *                             person records as faces (face-db `faces` table),
 *                             so "Darcy" is one person with a face and a voice.
 *
 * Rules
 *   1. Clip matches a known voice clearly (score + margin) → that's the speaker.
 *      Add an extra voiceprint now and then (new tone / mic), up to MAX_VOICE.
 *   2. Unknown voice: collect clips; after ENROLL_CLIPS consistent ones →
 *        • exactly one recognised face in view with no voice on file (and, when lip
 *          telemetry is available, visibly talking) → it's their voice
 *        • otherwise → new person known by voice only (named later: "I'm Darcy")
 *   3. A voice-only person heard while exactly one voiceless face is in view → merge.
 *   4. Wake ("Hi Jarvis", ~1 s): stricter, relative decision; the face in view
 *      can confirm a middling match. Never guesses a name it isn't sure of.
 */

const crypto = require("crypto");

// Calibrated on WavLM-base-plus-sv (cosine on unit x-vectors)
const MATCH = 0.8; // session clips (~2.5 s)
const MARGIN = 0.05;
const AMBIGUOUS = 0.7; // above this but not a clear match → don't enrol a new voice
const CONSISTENT = 0.75; // enrolment clips must agree with each other
const ENROLL_CLIPS = 3;
const NEW_SAMPLE_BELOW = 0.9; // add a voiceprint only when it adds something
const SAMPLE_COOLDOWN_MS = 20000;
const MAX_VOICE = 10;
const WAKE_HIGH = 0.86; // model authors' same-speaker threshold
const WAKE_HIGH_MARGIN = 0.06;
const WAKE_LIKELY = 0.62;
const WAKE_LIKELY_MARGIN = 0.15;
const SPEAKER_TTL_MS = 30000;
// Wake phrase vs that person's earlier wake phrases (same words → much sharper)
const WAKE_TEXT_MATCH = 0.8;
const WAKE_TEXT_MARGIN = 0.06;
const MAX_WAKE = 8;
const WAKE_CONFIRM_MS = 60000; // a wake clip is learned once the speaker is confirmed within this
const LIPS_WINDOW_MS = 3500; // jaw movement this recent counts as "the face in view is talking"
const LIPS_RANGE = 0.12;
const MERGE_AFTER = 2; // voice-only person heard while that face talks, this many times

const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};
const unit = (v) => {
  const out = Float32Array.from(v);
  const n = Math.sqrt(dot(out, out)) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
};
const mean = (vs) => {
  const out = new Float32Array(vs[0].length);
  for (const v of vs) for (let i = 0; i < v.length; i++) out[i] += v[i];
  return unit(out);
};

class VoiceIdentity {
  /**
   * @param {{ faces: import("./face-identity").FaceIdentity, cortex: object }} opts
   */
  constructor({ faces, cortex }) {
    this.faces = faces;
    this.cortex = cortex;
    this.pending = [];
    this.speaker = null; // { person, at }
    this.lastSample = new Map();
    this.lips = []; // { t, jaw } from the display's facial blendshapes
    this.coSeen = new Map(); // "voiceUid:faceUid" → times heard while that face was talking
    const n = [...faces.people.values()].filter((p) => p.voice?.length).length;
    console.log(`[Voices] ${n} voice${n === 1 ? "" : "s"} on file`);
  }

  /** People with a voiceprint, best match first */
  rank(emb) {
    const out = [];
    for (const p of this.faces.people.values()) {
      if (!p.voice?.length) continue;
      out.push({ person: p, score: Math.max(...p.voice.map((v) => dot(emb, v))) });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /** Facial telemetry (jawOpen) — lets us tell whether the face in view is the one talking */
  onFace(biometrics) {
    const jaw = biometrics?.blendshapes?.jawOpen;
    if (typeof jaw !== "number" || !biometrics.faces) return;
    const now = Date.now();
    this.lips.push({ t: now, jaw });
    while (this.lips.length && now - this.lips[0].t > LIPS_WINDOW_MS) this.lips.shift();
  }

  faceTalking() {
    if (this.lips.length < 5) return false;
    const j = this.lips.map((x) => x.jaw);
    return Math.max(...j) - Math.min(...j) >= LIPS_RANGE;
  }

  /**
   * Could the one face in view be the voice we're hearing? With lip telemetry: only
   * if that face is visibly talking. Without it (the display isn't sending jaw
   * movement) the sole recognised face is the best evidence we have — waiting for a
   * signal that never comes would file a known person's voice as a stranger's.
   */
  faceMaySpeak() {
    const now = Date.now();
    const fresh = this.lips.length && now - this.lips[this.lips.length - 1].t < LIPS_WINDOW_MS;
    return fresh ? this.faceTalking() : true;
  }

  /** The one recognised face in view, if there is exactly one */
  soleFace() {
    const live = this.faces.inView().filter((f) => f.face_uid);
    return live.length === 1 ? this.faces.people.get(live[0].face_uid) || null : null;
  }

  currentSpeaker() {
    if (!this.speaker || Date.now() - this.speaker.at > SPEAKER_TTL_MS) return null;
    return this.faces.people.get(this.speaker.person.uid) || null;
  }

  setSpeaker(person, why) {
    const prev = this.currentSpeaker();
    this.speaker = { person, at: Date.now() };
    if (prev?.uid !== person.uid) {
      const face = this.soleFace();
      console.log(`[Voices] speaker → ${person.name || person.uid} (${why})`);
      // Only worth telling the agent when the camera doesn't already say it
      if (!face || face.uid !== person.uid) {
        const m = this.faces.memoryOf(person);
        this.cortex.send(
          "voice",
          m?.name
            ? `The voice you're hearing is ${m.name}'s${face ? ` (even though ${face.name || "someone else"} is the face in view)` : ""}.`
            : `You're hearing a voice you don't have a name for yet.`,
          "Voice"
        );
      }
    }
  }

  /** One speech clip from the live conversation */
  observe(embedding) {
    if (!Array.isArray(embedding) || !embedding.length) return null;
    const emb = unit(embedding);
    const ranked = this.rank(emb);
    const [best, second] = ranked;
    const face = this.soleFace();

    if (best && best.score >= MATCH && (!second || best.score - second.score >= MARGIN)) {
      this.pending = [];
      let person = best.person;
      // Voice-only person heard (more than once) while the only face in view — with no
      // voice on file — is visibly talking → same human, merge the records
      if (!person.samples.length && face && face.uid !== person.uid && !face.voice?.length && this.faceMaySpeak()) {
        const key = `${person.uid}:${face.uid}`;
        const n = (this.coSeen.get(key) || 0) + 1;
        this.coSeen.set(key, n);
        const namesClash = person.name && face.name && person.name !== face.name;
        if (n >= MERGE_AFTER && !namesClash) person = this.merge(person.uid, face.uid) || person;
      }
      this.setSpeaker(person, `voice ${best.score.toFixed(2)}`);
      this.maybeAddSample(person, emb, best.score);
      this.learnWake(person); // whoever talks right after the wake is who woke us
      return person;
    }
    if (best && best.score >= AMBIGUOUS) return null; // close to someone — don't create a duplicate

    // Unknown voice: collect consistent clips, then enrol
    this.pending.push(emb);
    if (this.pending.length > ENROLL_CLIPS + 1) this.pending.shift();
    if (this.pending.length < ENROLL_CLIPS) return null;
    for (let i = 0; i < this.pending.length; i++) {
      for (let j = i + 1; j < this.pending.length; j++) {
        if (dot(this.pending[i], this.pending[j]) < CONSISTENT) {
          this.pending = this.pending.slice(-1); // mixed speakers — start over
          return null;
        }
      }
    }
    const avg = mean(this.pending);
    this.pending = [];
    if (face && !face.voice?.length && this.faceMaySpeak()) {
      this.faces.db.addVoiceSample(face.uid, avg);
      face.voice = [...(face.voice || []), avg];
      console.log(`[Voices] learned ${face.name || face.uid}'s voice (linked to their face)`);
      this.cortex.send("voice", `You've just learned ${face.name ? `${face.name}'s` : "this person's"} voice — you'll recognise them by voice now, even off camera.`, "Voice");
      this.setSpeaker(face, "enrolled + face");
      this.learnWake(face);
      return face;
    }
    const person = this.createVoiceOnly(avg);
    this.cortex.send("voice", "A new voice — someone you haven't heard before. If it feels natural, ask who's speaking and save their name with code_act name_face.", "Voice");
    this.setSpeaker(person, "enrolled (voice only)");
    return person;
  }

  /**
   * Wake clip ("Hi Jarvis"): who said it? Returns { person, via, score } or null.
   */
  identifyWake(embedding) {
    const face = this.faces.currentPerson();
    const emb = Array.isArray(embedding) && embedding.length ? unit(embedding) : null;
    // Remember this wake clip; it's learned as soon as we're sure who said it
    this.lastWake = emb ? { emb, at: Date.now(), learned: false } : null;
    const result = this.decideWake(emb, face);
    // Learn the clip only with independent backup: the face in view visibly said it.
    // (Voice-only wake matches are confirmed later by their speech in conversation —
    // learning from the match itself would let one mistake reinforce itself.)
    if (result && result.via !== "voice" && this.faceTalking()) this.learnWake(result.person);
    return result;
  }

  decideWake(emb, face) {
    if (emb) {
      // 1) Same phrase, same speaker: compare with stored wake clips first
      const byWake = [];
      for (const p of this.faces.people.values()) {
        if (p.wake?.length) byWake.push({ person: p, score: Math.max(...p.wake.map((v) => dot(emb, v))) });
      }
      byWake.sort((a, b) => b.score - a.score);
      const [wb, ws] = byWake;
      if (wb && wb.score >= WAKE_TEXT_MATCH && (!ws || wb.score - ws.score >= WAKE_TEXT_MARGIN)) {
        this.setSpeaker(wb.person, `wake-phrase ${wb.score.toFixed(2)}`);
        return { person: wb.person, via: face?.uid === wb.person.uid ? "voice+face" : "voice", score: wb.score };
      }
      // 2) Against general voiceprints (shorter clip → stricter)
      const [best, second] = this.rank(emb);
      if (best) {
        const margin = second ? best.score - second.score : best.score;
        const high = best.score >= WAKE_HIGH && margin >= WAKE_HIGH_MARGIN;
        // A middling match needs backup: the face in view agrees, or a well-known voice
        // (several voiceprints) that clearly beats everyone else
        const faceAgrees = face && face.uid === best.person.uid;
        const wellKnown = best.person.voice.length >= 2 && margin >= WAKE_LIKELY_MARGIN;
        const likely = best.score >= WAKE_LIKELY && (faceAgrees || wellKnown);
        if (high || likely) {
          this.setSpeaker(best.person, `wake ${best.score.toFixed(2)}`);
          return { person: best.person, via: face?.uid === best.person.uid ? "voice+face" : "voice", score: best.score };
        }
      }
    }
    if (face) return { person: face, via: "face", score: null };
    return null;
  }

  /** Save the pending wake clip to the person who said it (once confirmed) */
  learnWake(person) {
    const w = this.lastWake;
    if (!w || w.learned || !person || Date.now() - w.at > WAKE_CONFIRM_MS) return;
    w.learned = true;
    if ((person.wake || []).some((v) => dot(v, w.emb) >= 0.97)) return; // nothing new
    this.faces.db.addVoiceSample(person.uid, w.emb, "wake");
    person.wake = [...(person.wake || []), w.emb].slice(-MAX_WAKE);
    console.log(`[Voices] learned ${person.name || person.uid}'s wake phrase (${person.wake.length})`);
  }

  maybeAddSample(person, emb, score) {
    if (person.voice.length >= MAX_VOICE || score >= NEW_SAMPLE_BELOW) return;
    const now = Date.now();
    if (now - (this.lastSample.get(person.uid) || 0) < SAMPLE_COOLDOWN_MS) return;
    this.lastSample.set(person.uid, now);
    this.faces.db.addVoiceSample(person.uid, emb);
    person.voice.push(emb);
  }

  createVoiceOnly(emb) {
    let uid;
    do uid = crypto.randomBytes(4).toString("hex");
    while (this.faces.people.has(uid));
    this.faces.db.createVoiceOnly(uid, emb);
    const now = Date.now();
    const person = {
      uid,
      name: null,
      hits: 1,
      samples: [],
      voice: [emb],
      wake: [],
      notes: [],
      moods: [],
      style: null,
      createdAt: now,
      lastSeen: now,
      firstMeeting: true,
    };
    this.faces.people.set(uid, person);
    console.log(`[Voices] new voice saved · ${uid}`);
    return person;
  }

  /** Same human found by two senses → one record (keeps `into`) */
  merge(from, into) {
    if (!this.faces.db.merge(from, into)) return null;
    this.faces.reloadPeople();
    const person = this.faces.people.get(into);
    console.log(`[Voices] merged ${from} into ${person?.name || into} (voice ↔ face)`);
    if (person) this.cortex.personUpdated?.(into, "voice linked to face");
    return person;
  }

  /** Delete hook: forget the speaker if it was them */
  forget(uid) {
    if (this.speaker?.person.uid === uid) this.speaker = null;
  }
}

module.exports = { VoiceIdentity };
