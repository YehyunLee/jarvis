/**
 * Activation — the backend decides when JARVIS wakes up.
 *
 * Three triggers, one path:
 *   1. Wake word   display mic (standby) ──WS /voice/wake──▶ here
 *                  a) Python /wake: openWakeWord "hey jarvis" score ≥ WAKE_SCORE (instant)
 *                  b) short speech bursts → Python /transcribe (local whisper) →
 *                     "greeting + name" for any name in the soul ("Hey Mekkana")
 *   2. Look-to-talk  facing the camera + lips moving + voice on the mic, held briefly
 *                  (face points + jaw from display telemetry, mic level from the stream)
 *   3. Link        "/?wake=1" (Siri Shortcut / Google routine) → wake_request
 *
 * Standby is also where Mekkana spends most of her time listening: every
 * speech burst is transcribed locally; if it isn't for her it goes to
 * onHeard (who said it + archive) — no provider, no tokens.
 *
 *   trigger → who is it? (voiceprint of the last seconds of audio, else face)
 *          → greeting by name → tool_call "wake" → display opens the voice session
 *
 * The display never decides to wake; it only streams sensing and obeys "wake".
 */

const WebSocket = require("ws");
const { wakeMatcher, wakeNames, hasRequest } = require("./wake-match");
const infra = require("./infra");

// Speech bursts: every one is transcribed — checked for her name, else remembered
const BURST = { rms: 0.015, endSilenceMs: 600, minMs: 400, maxMs: 10000, prerollMs: 300 };
const MAX_QUEUED = 6; // bursts waiting for the transcriber (oldest dropped beyond this)

const { modelSocket } = require("./model-pipe"); // Python models over private pipes
const RATE = 16000;
const RING_SECONDS = 4;
const WAKE_SCORE = 0.5;
const COOLDOWN_AFTER_STANDBY_MS = 6000; // don't re-wake on the tail of "goodbye"
const LOOK = {
  yaw: 0.22, // |nose offset| / eye distance — facing the camera
  facingMs: 800,
  jawRange: 0.12, // lips moving
  micRms: 0.02, // someone is talking into the mic
  holdMs: 900, // all three together this long
};

class Activation {
  /**
   * @param {{ voices: object, faces: object, analyzeVoice: (pcm: Buffer) => Promise<any>,
   *           send: (call: object) => void, greeting: (person: object|null) => string,
   *           lookToTalk: () => boolean, log?: (s: string) => void }} opts
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.voiceState = "standby"; // reported by the display: standby | connecting | active
    this.lastStandbyAt = 0;
    this.ring = Buffer.alloc(RATE * 2 * RING_SECONDS);
    this.ringPos = 0;
    this.ringFilled = 0;
    this.micLevels = []; // { t, rms }
    this.face = []; // { t, yaw, jaw }
    this.lookSince = 0;
    this.busy = false;
    this.engine = "pending"; // openwakeword | unavailable
    this.burst = null; // { chunks, ms, silentMs }
    this.transcribing = false;
    this.heardQueue = []; // bursts waiting to be transcribed, in order
  }

  // ── display state ────────────────────────────────────────────
  setVoiceState(state) {
    if (!["standby", "connecting", "active"].includes(state)) return;
    const prev = this.voiceState;
    if (state === "standby" && prev !== "standby") this.lastStandbyAt = Date.now();
    this.voiceState = state;
    if (prev !== state) this.onStateChange?.(prev, state);
    if (state !== "standby") this.lookSince = 0;
  }

  // ── sensing in ───────────────────────────────────────────────
  /** Facial telemetry: head points (yaw) + jawOpen (lips) */
  onFace(b) {
    if (!b?.faces || !b.head) return;
    const { nose, eyeL, eyeR } = b.head;
    if (!nose || !eyeL || !eyeR) return;
    const eyeDist = Math.abs(eyeR.x - eyeL.x) || 1e-3;
    const yaw = (nose.x - (eyeL.x + eyeR.x) / 2) / eyeDist;
    const now = Date.now();
    this.face.push({ t: now, yaw, jaw: b.blendshapes?.jawOpen ?? 0 });
    while (this.face.length && now - this.face[0].t > 2500) this.face.shift();
    this.checkLook();
  }

  /** Standby audio from the display — kept a few seconds, never stored */
  onAudio(buf) {
    // ring buffer (for "who said it")
    let off = 0;
    while (off < buf.length) {
      const n = Math.min(buf.length - off, this.ring.length - this.ringPos);
      buf.copy(this.ring, this.ringPos, off, off + n);
      this.ringPos = (this.ringPos + n) % this.ring.length;
      off += n;
    }
    this.ringFilled = Math.min(this.ring.length, this.ringFilled + buf.length);
    // mic level (for look-to-talk)
    let sum = 0;
    const samples = Math.floor(buf.length / 2);
    for (let i = 0; i < samples; i++) {
      const v = buf.readInt16LE(i * 2) / 32768;
      sum += v * v;
    }
    const now = Date.now();
    const rms = samples ? Math.sqrt(sum / samples) : 0;
    this.micLevels.push({ t: now, rms });
    while (this.micLevels.length && now - this.micLevels[0].t > 1500) this.micLevels.shift();
    this.trackBurst(buf, rms, (samples / RATE) * 1000);
  }

  // ── trigger 1b: name-based wake ("Hey Mekkana") ─────────────
  /** Cut short bursts of speech out of the standby stream */
  trackBurst(buf, rms, ms) {
    if (this.voiceState !== "standby") {
      this.burst = null;
      return;
    }
    if (!this.burst) {
      if (rms < BURST.rms) return;
      const pre = this.lastSeconds(BURST.prerollMs / 1000);
      this.burst = { chunks: [pre.subarray(0, Math.max(0, pre.length - buf.length)), buf], ms: BURST.prerollMs + ms, silentMs: 0 };
      return;
    }
    const b = this.burst;
    b.chunks.push(buf);
    b.ms += ms;
    b.silentMs = rms < BURST.rms ? b.silentMs + ms : 0;
    if (b.silentMs >= BURST.endSilenceMs || b.ms >= BURST.maxMs) {
      this.burst = null;
      if (b.ms - b.silentMs >= BURST.minMs) void this.checkBurst(Buffer.concat(b.chunks));
    }
  }

  /** Queue a burst; transcribe in order, one at a time (none dropped unless far behind) */
  checkBurst(clip) {
    this.heardQueue.push(clip);
    if (this.heardQueue.length > MAX_QUEUED) this.heardQueue.shift();
    if (!this.transcribing) void this.drainHeard();
  }

  async drainHeard() {
    this.transcribing = true;
    try {
      while (this.heardQueue.length) {
        const clip = this.heardQueue.shift();
        // woke up meanwhile — what was queued is still worth remembering
        await this.hear(clip, { wakeAllowed: this.voiceState === "standby" });
      }
    } finally {
      this.transcribing = false;
    }
  }

  async hear(clip, { wakeAllowed }) {
    let text = "";
    try {
      text = await infra.transcribe(clip, { hotwords: wakeNames().join(" ") });
    } catch {
      return; /* transcriber down — openWakeWord / look-to-talk still work */
    }
    if (!text) return;
    if (wakeAllowed && wakeMatcher()(text)) {
      this.log?.(`[Wake] heard "${text}"`);
      await this.trigger("wake word", { clip, utterance: hasRequest(text) ? text : null });
      return;
    }
    await this.onHeard?.(text, clip); // listening: encode who said it + remember
  }

  lastSeconds(sec) {
    const bytes = Math.min(this.ringFilled, Math.round(sec * RATE) * 2);
    const out = Buffer.alloc(bytes);
    const start = (this.ringPos - bytes + this.ring.length) % this.ring.length;
    for (let i = 0; i < bytes; i++) out[i] = this.ring[(start + i) % this.ring.length];
    return out;
  }

  // ── trigger 2: look-to-talk ──────────────────────────────────
  checkLook() {
    if (!this.lookToTalk() || this.voiceState !== "standby") return;
    const now = Date.now();
    const recent = this.face.filter((f) => now - f.t <= LOOK.facingMs);
    const facing = recent.length >= 3 && recent.every((f) => Math.abs(f.yaw) <= LOOK.yaw);
    const jaws = this.face.filter((f) => now - f.t <= 1500).map((f) => f.jaw);
    const lips = jaws.length >= 4 && Math.max(...jaws) - Math.min(...jaws) >= LOOK.jawRange;
    const mic = this.micLevels.filter((m) => now - m.t <= 1000);
    const voice = mic.length >= 3 && mic.filter((m) => m.rms >= LOOK.micRms).length >= mic.length / 2;
    if (facing && lips && voice) {
      this.lookSince = this.lookSince || now;
      if (now - this.lookSince >= LOOK.holdMs) {
        this.lookSince = 0;
        void this.trigger("look", { clip: this.lastSeconds(2.5) });
      }
    } else {
      this.lookSince = 0;
    }
  }

  // ── the one wake path ────────────────────────────────────────
  async trigger(source, { clip = null, utterance = null } = {}) {
    // Voice switched off in settings (voice_channel: false) → nothing starts a voice session
    if (this.voiceOn && !this.voiceOn()) {
      if (!this.loggedOff) this.log?.(`[Wake] ${source} ignored — the voice channel is switched off (settings.voice_channel)`);
      this.loggedOff = true;
      return false;
    }
    this.loggedOff = false;
    if (this.voiceState !== "standby" || this.busy) return false;
    if (Date.now() - this.lastStandbyAt < COOLDOWN_AFTER_STANDBY_MS && source !== "link") return false;
    this.busy = true;
    try {
      let found = null;
      if (clip && clip.length > RATE) {
        try {
          const r = await this.analyzeVoice(clip);
          found = this.voices.identifyWake(r?.embedding);
        } catch {
          found = this.voices.identifyWake(null);
        }
      } else {
        found = this.voices.identifyWake(null); // face in view, if any
      }
      const m = this.faces.memoryOf(found?.person);
      // Spoken to with a request ("Mekkana, what should I bring?") → no hello,
      // she answers that directly (delivered as the first turn once connected)
      const greeting = utterance ? null : this.greeting(found?.person);
      this.setVoiceState("connecting");
      this.log?.(
        `[Wake] ${source} → ${m?.name || m?.identity || "unknown"} (${found?.via || "no match"}) · ${utterance ? `answering "${utterance}"` : `"${greeting}"`}`
      );
      this.onWake?.({ person: found?.person || null, utterance });
      this.send({
        id: `wake-${Date.now()}`,
        name: "wake",
        args: { source, greeting, utterance, person: m ? { uid: m.uid, name: m.name } : null, via: found?.via || null },
      });
      return true;
    } finally {
      this.busy = false;
    }
  }

  // ── trigger 1: wake word stream (display ⇄ here ⇄ Python) ────
  handleStream(client) {
    const upstream = modelSocket("/wake");
    let cooldownUntil = 0;
    upstream.on("open", () => {
      this.engine = "openwakeword";
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "wake_ready", engine: this.engine }));
    });
    upstream.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (typeof msg.score === "number" && msg.score >= WAKE_SCORE && Date.now() > cooldownUntil) {
        cooldownUntil = Date.now() + 3000;
        void this.trigger("wake word", { clip: this.lastSeconds(2.5) }).then((ok) => {
          if (ok && upstream.readyState === WebSocket.OPEN) upstream.send("reset");
        });
      }
    });
    const fail = () => {
      this.engine = "unavailable";
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "wake_unavailable" }));
        client.close();
      }
    };
    upstream.on("error", fail);
    upstream.on("close", () => {
      if (client.readyState === WebSocket.OPEN) fail();
    });
    client.on("message", (data, isBinary) => {
      if (!isBinary) return;
      const buf = Buffer.from(data);
      this.onAudio(buf);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(buf);
      this.checkLook();
    });
    client.on("close", () => {
      try {
        upstream.close();
      } catch {
        /* ignore */
      }
    });
  }
}

function attachActivation(activation) {
  const wss = new WebSocket.Server({ noServer: true });
  wss.on("connection", (ws) => activation.handleStream(ws));
  return {
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    },
  };
}

module.exports = { Activation, attachActivation };
