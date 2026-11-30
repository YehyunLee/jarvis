/**
 * Voice profile — how JARVIS should sound for the session about to start.
 * Decided here (time of day, who is in view, current mood) and applied by the
 * display as ElevenLabs session overrides (tts speed / stability / similarity).
 */

const fs = require("fs");
const path = require("path");

const AGENT_CONFIG = path.join(__dirname, "..", "elevenlabs-agent", "agent_configs", "JARVIS.json");

function ttsModel() {
  try {
    return JSON.parse(fs.readFileSync(AGENT_CONFIG, "utf8")).conversation_config.tts.model_id;
  } catch {
    return null;
  }
}

/**
 * @param {{ mood?: string, people?: Array<{ style?: string|null }>, hour?: number }} ctx
 */
function voiceProfile({ mood = "calm", people = [], hour = new Date().getHours() } = {}) {
  const v3 = /v3/.test(ttsModel() || "");
  let speed = 1.0;
  let expressive = 0.5; // 0 = very expressive, 1 = very steady
  const why = [];

  if (hour >= 22 || hour < 6) {
    speed -= 0.06;
    expressive += 0.15;
    why.push("late — calmer and slower");
  } else if (hour < 10) {
    speed += 0.02;
    why.push("morning — a little brighter");
  }

  const child = people.some((p) => /child|kid|young/i.test(p.style || ""));
  if (child) {
    speed -= 0.06;
    why.push("talking with a child — slower and clearer");
  }

  if (mood === "tense") {
    speed -= 0.04;
    expressive += 0.2;
    why.push("they seem tense — steady and calm");
  } else if (mood === "down" || mood === "tired") {
    speed -= 0.05;
    expressive += 0.1;
    why.push(`they seem ${mood} — softer and slower`);
  } else if (mood === "happy") {
    speed += 0.03;
    expressive -= 0.15;
    why.push("they seem upbeat — livelier");
  }

  speed = Math.round(Math.min(1.1, Math.max(0.85, speed)) * 100) / 100;
  expressive = Math.min(1, Math.max(0, expressive));
  // eleven_v3 takes stability as three presets: 0 creative, 0.5 natural, 1 robust
  const stability = v3 ? (expressive < 0.4 ? 0 : expressive > 0.75 ? 1 : 0.5) : Math.round((0.3 + expressive * 0.4) * 100) / 100;

  return { tts: { speed, stability, similarity_boost: 0.85 }, model: ttsModel(), why };
}

module.exports = { voiceProfile };
