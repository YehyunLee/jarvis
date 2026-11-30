/**
 * Voice-tone gateway — the display streams the user's mic (16 kHz mono PCM16)
 * while they talk; the backend decides which clips are speech, sends those to
 * the Python speech-emotion model, and hands the scores to the mood engine.
 *
 *   display ──PCM16 frames──▶ WS /voice/tone (Node) ──clip──▶ Python /voice/emotion
 *                                    └──▶ MoodEngine.onVoice(scores)
 */

const WebSocket = require("ws");

const VISION_HTTP = process.env.JARVIS_VISION_HTTP || "http://127.0.0.1:8010";
const SAMPLE_RATE = 16000;
const CLIP_SECONDS = 2.5;
const CLIP_BYTES = SAMPLE_RATE * 2 * CLIP_SECONDS;
const SPEECH_RMS = 0.012; // below this the clip is silence / room noise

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

async function analyze(clip) {
  const res = await fetch(`${VISION_HTTP}/voice/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: clip,
  });
  if (!res.ok) throw new Error(`voice/analyze ${res.status}`);
  return res.json();
}

/**
 * @param {{ mood: object, voices: object, enabled: () => boolean }} opts
 *   enabled = emotion reading; voice identity runs regardless (like faces)
 */
function attachVoiceTone({ mood, voices, enabled, onAudio, onControl }) {
  const wss = new WebSocket.Server({ noServer: true });

  wss.on("connection", (ws) => {
    let chunks = [];
    let size = 0;
    let busy = false;
    let warned = false;

    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        try {
          onControl?.(JSON.parse(data.toString())); // e.g. { type: "agent_done" }
        } catch {
          /* ignore */
        }
        return;
      }
      onAudio?.(Buffer.from(data)); // turn router: what was said, and is it for her?
      chunks.push(Buffer.from(data));
      size += data.length;
      if (size < CLIP_BYTES) return;
      const clip = Buffer.concat(chunks).subarray(0, CLIP_BYTES);
      chunks = [];
      size = 0;
      if (busy || rmsOf(clip) < SPEECH_RMS) return; // silence, or still working on the last one
      busy = true;
      analyze(clip)
        .then((r) => {
          if (enabled() && r?.emotion?.scores) mood.onVoice(r.emotion);
          if (r?.embedding) voices.observe(r.embedding);
        })
        .catch((e) => {
          if (!warned) console.warn(`[Tone] speech-emotion unavailable: ${e.message}`);
          warned = true;
        })
        .finally(() => {
          busy = false;
        });
    });
  });

  return {
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    },
  };
}

module.exports = { attachVoiceTone, analyze, rmsOf, SAMPLE_RATE };
