/**
 * Visual cortex — connects what the camera sees to what JARVIS remembers.
 *
 *   face identity (who is in view, every frame)
 *        │
 *        ▼
 *   VisualCortex  ── arrivals / departures / new people / name + note changes
 *        │            joined with face memory (name, first met, last visit, notes)
 *        ▼
 *   { type: "vision_context", text }  ──WS──▶ display ──▶ live voice session
 *
 * The backend writes every word the agent hears about the scene. The display
 * only forwards the text into whichever voice provider is running.
 */

const ARRIVE_MS = 1200; // steady this long before we say someone is here
const LEAVE_MS = 8000; // gone this long before we say they left
const TICK_MS = 1000;
const HEARD_TTL_MS = 10 * 60 * 1000; // a voice-loaded profile stays loaded this long after they last spoke

function ago(iso) {
  if (!iso) return null;
  const ms = Date.now() - Date.parse(iso);
  const min = Math.round(ms / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  if (d < 14) return `${d} day${d === 1 ? "" : "s"} ago`;
  return `on ${new Date(iso).toDateString()}`;
}

/** One person, in plain words, from their memory record */
function describePerson(m, verb = "") {
  if (!m) return "someone whose face isn't clear yet";
  const who = (m.name || `someone you don't know by name yet (saved as ${m.identity})`) + verb;
  const bits = [];
  if (m.met_just_now) bits.push("you're meeting them for the first time — their face was just saved");
  else {
    if (m.previous_visit) bits.push(`you last saw them ${ago(m.previous_visit)}`);
    if (m.first_met) bits.push(`you first met ${ago(m.first_met)}`);
  }
  if (m.notes?.length) bits.push(`you remember: ${m.notes.join("; ")}`);
  if (m.last_mood && !m.met_just_now) {
    bits.push(`last time they seemed ${m.last_mood.mood} (${ago(m.last_mood.at)}) — a gentle check-in might be kind`);
  }
  if (m.style) bits.push(`how to talk with them: ${m.style}`);
  return bits.length ? `${who} — ${bits.join("; ")}` : who;
}

class VisualCortex {
  /**
   * @param {{ faces: import("./face-identity").FaceIdentity, emit: (msg: object) => void }} opts
   */
  constructor({ faces, emit, onRecognised = () => {} }) {
    this.faces = faces;
    this.emit = emit;
    /** (uid, via "face"|"voice") — the main AI just recognised someone; the HUD shows them */
    this.onRecognised = onRecognised;
    /** uid → { firstSeen, lastSeen, announced } */
    this.present = new Map();
    this.unknownSince = 0;
    /** uid → last time their profile was loaded by VOICE (not on camera) */
    this.heard = new Map();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  /** Called with face identity's inView() after every face frame */
  observe(inView) {
    const now = Date.now();
    let unknown = false;
    for (const f of inView) {
      if (!f.face_uid) {
        unknown = true;
        continue;
      }
      const p = this.present.get(f.face_uid);
      if (p) p.lastSeen = now;
      else this.present.set(f.face_uid, { firstSeen: now, lastSeen: now, announced: false });
    }
    this.unknownSince = unknown ? this.unknownSince || now : 0;
    this.tick();
  }

  tick() {
    const now = Date.now();
    for (const [uid, p] of this.present) {
      if (!p.announced && now - p.firstSeen >= ARRIVE_MS && now - p.lastSeen < 2000) {
        p.announced = true;
        const m = this.faces.memoryOf(this.faces.people.get(uid));
        if (!m) continue;
        const heardAt = this.heard.get(uid);
        if (m.name && heardAt && now - heardAt < HEARD_TTL_MS) {
          this.send("arrive", `${m.name} — whose voice you've been hearing — is now on camera too.`);
          this.onRecognised(uid, "face");
          continue; // profile already loaded by voice
        }
        const line = m.met_just_now
          ? `A new person just came into view — you've never seen them before; a photo of them was saved. If it feels natural, say hi and ask their name, then save it with code_act (action name_face).`
          : `${describePerson(m, " just came into view")}.${m.name ? " Greet them like you know them if it fits — don't recite this." : " If it feels natural, ask their name and save it with code_act (action name_face)."}`;
        this.send("arrive", line);
        this.onRecognised(uid, "face");
        const person = this.faces.people.get(uid);
        if (person) person.firstMeeting = false; // only introduce them once
      }
      if (now - p.lastSeen > LEAVE_MS) {
        this.present.delete(uid);
        if (p.announced) {
          const m = this.faces.memoryOf(this.faces.people.get(uid));
          this.send("leave", `${m?.name || m?.identity || "Someone"} has left the camera view.`);
        }
      }
    }
  }

  /** Is this person's profile already loaded (on camera, or recently by voice)? */
  loaded(uid) {
    if (this.present.get(uid)?.announced) return true;
    const t = this.heard.get(uid);
    return !!t && Date.now() - t < HEARD_TTL_MS;
  }

  /**
   * Recognised by VOICE. Face and voice are one person: hearing them loads the same
   * profile seeing them does (name, memories, last visit, mood, how to talk with
   * them) — once, unless they're already loaded by face.
   */
  heardPerson(uid, { faceInView = null } = {}) {
    const person = this.faces.people.get(uid);
    const m = this.faces.memoryOf(person);
    if (!m) return;
    const was = this.heard.get(uid);
    this.heard.set(uid, Date.now());
    if (this.present.get(uid)?.announced) return; // face already loaded them
    if (was && Date.now() - was < HEARD_TTL_MS) return; // already loaded by voice
    const where = faceInView && faceInView.uid !== uid ? ` (${faceInView.name || "someone else"} is the face on camera)` : "";
    const line = m.name
      ? `${describePerson(m, ` is the one speaking — you know their voice`)}${where}. Talk with them like you know them — don't recite this.`
      : `You're hearing a voice you don't have a name for yet${where}. If it feels natural, ask who's speaking and save it with code_act (action name_face).`;
    this.send("voice", line, "Voice");
    this.onRecognised(uid, "voice");
  }

  /** Something changed about a person (name or note) — tell the agent */
  personUpdated(uid, what) {
    const m = this.faces.memoryOf(this.faces.people.get(uid));
    if (m) this.send("memory", `Memory updated (${what}): ${describePerson(m)}.`);
  }

  /** Everyone JARVIS knows by name — sent at the start of every voice session */
  roster() {
    const named = [...this.faces.people.values()]
      .filter((p) => p.name)
      .sort((a, b) => (b.hits || 0) - (a.hits || 0))
      .map((p) => {
        const notes = (p.notes || []).slice(-3).map((n) => n.text);
        return notes.length ? `${p.name} (you remember: ${notes.join("; ")})` : p.name;
      });
    const unnamed = this.faces.people.size - named.length;
    let text = named.length ? `People you know (by face and/or voice): ${named.join(", ")}.` : "You don't know anyone by name yet.";
    if (unnamed) text += ` Plus ${unnamed} ${unnamed === 1 ? "person" : "people"} you've seen or heard but don't have a name for.`;
    return text;
  }

  /** Who is in view right now, with memories — for `look` and session start */
  snapshot() {
    const people = this.faces.inView().map((f) => ({
      identity: f.identity,
      recognised: !f.pending,
      memory: f.memory,
    }));
    const known = people.filter((p) => p.memory);
    let text;
    if (!people.length) text = "Nobody is in the camera view right now.";
    else {
      const lines = known.map((p) => describePerson(p.memory));
      const pending = people.length - known.length;
      if (pending) lines.push(`${pending} face${pending === 1 ? "" : "s"} you can't identify yet`);
      text = `In view right now: ${lines.join(". ")}.`;
    }
    return { people, text };
  }

  send(event, text, tag = "Vision") {
    console.log(`[Cortex] ${event} · ${text}`);
    this.emit({ type: "vision_context", event, text: `[${tag}] ${text}`, at: Date.now() });
  }

  /** From the mood engine — how the person seems, and how to respond */
  sendMood(text) {
    this.send("mood", text, "Mood");
  }
}

module.exports = { VisualCortex, describePerson };
