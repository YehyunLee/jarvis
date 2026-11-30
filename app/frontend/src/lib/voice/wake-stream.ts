/**
 * Wake stream — on standby, stream the mic (16 kHz mono PCM16, 80 ms frames)
 * to the backend, which runs the "hey jarvis" model on this machine and
 * decides when to wake (also look-to-talk). Sensing only: this file never
 * decides anything. Nothing goes to Google or any cloud service.
 *
 * If the backend says its wake model is unavailable, `onUnavailable` fires so
 * the caller can fall back to the browser's own speech recognition.
 */

const RATE = 16000;
const FRAME = 1280; // 80 ms

export function startWakeStream(opts: { onUnavailable: () => void; onReady?: (engine: string) => void }): () => void {
  let stopped = false;
  let ws: WebSocket | null = null;
  let ctx: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let node: ScriptProcessorNode | null = null;
  let gaveUp = false;

  const giveUp = () => {
    if (gaveUp || stopped) return;
    gaveUp = true;
    cleanup();
    opts.onUnavailable();
  };

  void (async () => {
    try {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${location.host}/voice/wake`);
      ws.binaryType = "arraybuffer";
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.type === "wake_unavailable") giveUp();
          if (msg.type === "wake_ready") opts.onReady?.(msg.engine);
        } catch {
          /* ignore */
        }
      };
      ws.onerror = () => giveUp();
      ws.onclose = () => {
        if (!stopped) giveUp();
      };

      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (stopped) return cleanup();
      ctx = new AudioContext({ sampleRate: RATE });
      const src = ctx.createMediaStreamSource(stream);
      node = ctx.createScriptProcessor(2048, 1, 1);
      let frame = new Int16Array(FRAME);
      let fill = 0;
      node.onaudioprocess = (ev) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const input = ev.inputBuffer.getChannelData(0);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          frame[fill++] = s < 0 ? s * 0x8000 : s * 0x7fff;
          if (fill === FRAME) {
            ws.send(frame.buffer);
            frame = new Int16Array(FRAME);
            fill = 0;
          }
        }
      };
      const mute = ctx.createGain();
      mute.gain.value = 0;
      src.connect(node);
      node.connect(mute).connect(ctx.destination);
    } catch (err) {
      console.warn("[WakeStream] mic or backend unavailable", err);
      giveUp();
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
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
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
