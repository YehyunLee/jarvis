/**
 * Mood engine — emotional intelligence lives in the backend.
 *
 *   display  ── facial blendshape scores (telemetry.biometrics.blendshapes)
 *   Python   ── speech-emotion scores for the user's voice (/voice/emotion)
 *        │
 *        ▼
 *   MoodEngine: smooth both, combine, require the mood to persist, then
 *     • tell the voice agent ("[Mood] … — keep it short and calm")
 *     • remember sustained moods on the person in view (emotional memory)
 *     • feed the voice profile (stability / speed) for the next session
 *
 * Respects ui.settings.emotion_reading (off → senses nothing, says nothing).
 */

const MOODS = ["calm", "happy", "tense", "down", "tired"];
const FACE_ALPHA = 0.05; // ~5 s window at 4 Hz telemetry
const VOICE_ALPHA = 0.35; // a few utterances
const VOICE_FRESH_MS = 20000;
const PERSIST_MS = 6000; // a mood must hold this long before it counts
const NOTIFY_GAP_MS = 45000; // don't nag the agent
const MIN_LEVEL = 0.42;
const REMEMBER_GAP_MS = 15 * 60 * 1000;

const HINTS = {
  happy: "they seem upbeat — match their energy; a bit of playfulness is welcome",
  tense: "they seem tense or frustrated — keep replies short, calm and practical; skip the jokes",
  down: "they seem a bit down — be gentle and warm; don't point it out bluntly (a light \"long day?\" at most)",
  tired: "they seem tired — keep it brief and low-key",
  calm: "they seem relaxed now — normal, friendly tone",
};

const clamp01 = (n) => Math.max(0, Math.min(1, n));
const avg = (b, a, c) => ((b[a] || 0) + (b[c] || 0)) / 2;
const zero = () => Object.fromEntries(MOODS.map((m) => [m, 0]));

/** Facial blendshapes → mood evidence (rough, deliberately conservative) */
function faceEvidence(b) {
  const smile = avg(b, "mouthSmileLeft", "mouthSmileRight");
  const frown = avg(b, "mouthFrownLeft", "mouthFrownRight");
  const browDown = avg(b, "browDownLeft", "browDownRight");
  const press = avg(b, "mouthPressLeft", "mouthPressRight");
  const sneer = avg(b, "noseSneerLeft", "noseSneerRight");
  const blink = avg(b, "eyeBlinkLeft", "eyeBlinkRight");
  const ev = {
    happy: clamp01(smile * 1.6),
    tense: clamp01(browDown * 1.1 + press * 0.7 + sneer * 0.8),
    down: clamp01(frown * 1.6 + (b.browInnerUp || 0) * 0.5),
    tired: clamp01((blink - 0.4) * 2.2),
  };
  ev.calm = clamp01(1 - Math.max(ev.happy, ev.tense, ev.down, ev.tired));
  return ev;
}

/** Speech-emotion scores → mood evidence */
function voiceEvidence(r) {
  const s = r.scores || {};
  return {
    calm: s.neutral || 0,
    happy: s.happy || 0,
    tense: s.angry || 0,
    down: s.sad || 0,
    tired: 0,
  };
}

function ema(state, ev, alpha) {
  for (const m of MOODS) state[m] = state[m] * (1 - alpha) + (ev[m] || 0) * alpha;
}

class MoodEngine {
  /**
   * @param {{ faces: object, cortex: object, enabled: () => boolean }} opts
   */
  constructor({ faces, cortex, enabled, who }) {
    this.faces = faces;
    this.who = who || (() => faces.currentPerson());
    this.cortex = cortex;
    this.enabled = enabled;
    this.face = zero();
    this.voice = zero();
    this.voiceAt = 0;
    this.faceAt = 0;
    this.current = "calm";
    this.since = Date.now();
    this.candidate = null;
    this.lastNotify = 0;
    this.remembered = new Map(); // uid → last remember time
    this.lastVoice = null;
  }

  /** From display telemetry (biometrics) */
  onFace(biometrics) {
    if (!this.enabled() || !biometrics?.blendshapes || !biometrics.faces) return;
    ema(this.face, faceEvidence(biometrics.blendshapes), FACE_ALPHA);
    this.faceAt = Date.now();
    this.evaluate();
  }

  /** From the Python speech-emotion model */
  onVoice(result) {
    if (!this.enabled() || !result?.scores) return;
    ema(this.voice, voiceEvidence(result), VOICE_ALPHA);
    this.voiceAt = Date.now();
    this.lastVoice = result;
    this.evaluate();
  }

  /** Combined mood levels right now */
  levels() {
    const now = Date.now();
    const faceOk = now - this.faceAt < 5000;
    const voiceOk = now - this.voiceAt < VOICE_FRESH_MS;
    const out = zero();
    const w = faceOk && voiceOk ? [0.45, 0.55] : faceOk ? [1, 0] : voiceOk ? [0, 1] : [0, 0];
    for (const m of MOODS) out[m] = this.face[m] * w[0] + this.voice[m] * w[1];
    return { levels: out, sources: { face: faceOk, voice: voiceOk } };
  }

  evaluate() {
    const { levels, sources } = this.levels();
    if (!sources.face && !sources.voice) return;
    let top = "calm";
    for (const m of MOODS) if (m !== "calm" && levels[m] >= MIN_LEVEL && levels[m] > levels[top]) top = m;
    if (top !== "calm" && levels[top] < levels.calm * 0.9) top = "calm";

    const now = Date.now();
    if (top === this.current) {
      this.candidate = null;
      return;
    }
    if (!this.candidate || this.candidate.mood !== top) {
      this.candidate = { mood: top, at: now };
      return;
    }
    if (now - this.candidate.at < PERSIST_MS) return;

    const prev = this.current;
    this.current = top;
    this.since = now;
    this.candidate = null;
    this.changed(prev, top, levels, sources);
  }

  changed(prev, mood, levels, sources) {
    const now = Date.now();
    const person = this.who();
    const who = person?.name || "the person you're talking with";
    const how = [sources.face && "face", sources.voice && "voice"].filter(Boolean).join(" + ");
    console.log(`[Mood] ${prev} → ${mood} (${how}) ${JSON.stringify(roundLevels(levels))}`);

    // Emotional memory: a sustained non-calm mood on someone we know
    if (person && mood !== "calm") {
      const last = this.remembered.get(person.uid) || 0;
      if (now - last > REMEMBER_GAP_MS) {
        this.remembered.set(person.uid, now);
        this.faces.addMood(person.uid, { mood, source: how });
      }
    }

    // Tell the agent — but not too often, and only about real changes
    if (mood === "calm" && now - this.lastNotify > 5 * 60 * 1000) return; // nothing to say
    if (now - this.lastNotify < NOTIFY_GAP_MS && mood !== "tense") return;
    this.lastNotify = now;
    const text = mood === "calm" ? `${cap(who)} ${HINTS.calm}.` : `${cap(who)}: ${HINTS[mood]}.`;
    this.cortex.sendMood?.(text);
  }

  /** For `look`, the voice profile and debugging */
  snapshot() {
    const { levels, sources } = this.levels();
    return {
      enabled: this.enabled(),
      mood: this.current,
      since: new Date(this.since).toISOString(),
      levels: roundLevels(levels),
      sources,
      voice: this.lastVoice ? { top: this.lastVoice.top, scores: this.lastVoice.scores } : null,
    };
  }

  reset() {
    this.face = zero();
    this.voice = zero();
    this.current = "calm";
    this.candidate = null;
  }
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const roundLevels = (l) => Object.fromEntries(Object.entries(l).map(([k, v]) => [k, Math.round(v * 100) / 100]));

module.exports = { MoodEngine, faceEvidence, HINTS };
