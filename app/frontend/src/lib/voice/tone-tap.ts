/**
 * Tone tap — streams the user's mic (16 kHz mono PCM16) to the backend while
 * a voice session is live. This is the session's only ear: the backend hears
 * how they sound (mood, voice ID) and what they said (local transcription),
 * and routes each turn — to the AI provider if it's for Mekkana, otherwise
 * into the archive. Providers never get the raw mic. Sensing only here. Paused while the agent
 * speaks so JARVIS's own voice isn't scored as the user's.
 */

const TARGET_RATE = 16000;
const SEND_EVERY_SAMPLES = 4000; // 250 ms

export function startToneTap(opts: { isAgentSpeaking: () => boolean }): () => void {
  let stopped = false;
  let ws: WebSocket | null = null;
  let ctx: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let node: ScriptProcessorNode | null = null;

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (stopped) return cleanup();
      ctx = new AudioContext({ sampleRate: TARGET_RATE });
      const src = ctx.createMediaStreamSource(stream);
      node = ctx.createScriptProcessor(4096, 1, 1);
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${location.host}/voice/tone`);
      ws.binaryType = "arraybuffer";

      let pending = new Int16Array(SEND_EVERY_SAMPLES);
      let fill = 0;
      let agentWasSpeaking = false;
      node.onaudioprocess = (ev) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (opts.isAgentSpeaking()) {
          agentWasSpeaking = true;
          fill = 0; // drop partial chunk that overlaps the agent's voice
          return;
        }
        if (agentWasSpeaking) {
          agentWasSpeaking = false;
          ws.send(JSON.stringify({ type: "agent_done" })); // what comes next may be a follow-up
        }
        const input = ev.inputBuffer.getChannelData(0);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pending[fill++] = s < 0 ? s * 0x8000 : s * 0x7fff;
          if (fill === pending.length) {
            ws.send(pending.buffer);
            pending = new Int16Array(SEND_EVERY_SAMPLES);
            fill = 0;
          }
        }
      };
      src.connect(node);
      // ScriptProcessor only runs when connected to the destination; output is silent
      const mute = ctx.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(ctx.destination);
    } catch (err) {
      console.warn("[ToneTap] mic unavailable", err);
      cleanup();
    }
  })();

  function cleanup() {
    try {
      node?.disconnect();
    } catch {
      /* ignore */
    }
    stream?.getTracks().forEach((t) => t.stop());
    void ctx?.close().catch(() => {});
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    node = null;
    stream = null;
    ctx = null;
    ws = null;
  }

  return () => {
    stopped = true;
    cleanup();
  };
}
