/**
 * Wake audio — while JARVIS is on standby, keep the last few seconds of mic
 * audio (16 kHz mono PCM16) in memory only. When the wake phrase is heard,
 * that clip goes to the backend, which decides who said it ("Hi Darcy").
 * Sensing only; nothing is sent until the wake phrase is detected.
 */

const RATE = 16000;
const KEEP_SECONDS = 4;

export type WakeAudio = {
  /** Last `seconds` of audio as PCM16, or null if the mic isn't running */
  takeClip: (seconds: number) => Int16Array | null;
  stop: () => void;
};

export function startWakeAudio(): WakeAudio {
  const ring = new Int16Array(RATE * KEEP_SECONDS);
  let write = 0;
  let filled = 0;
  let stopped = false;
  let ctx: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let node: ScriptProcessorNode | null = null;

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (stopped) return cleanup();
      ctx = new AudioContext({ sampleRate: RATE });
      const src = ctx.createMediaStreamSource(stream);
      node = ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = (ev) => {
        const input = ev.inputBuffer.getChannelData(0);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          ring[write] = s < 0 ? s * 0x8000 : s * 0x7fff;
          write = (write + 1) % ring.length;
        }
        filled = Math.min(ring.length, filled + input.length);
      };
      const mute = ctx.createGain();
      mute.gain.value = 0;
      src.connect(node);
      node.connect(mute).connect(ctx.destination);
    } catch (err) {
      console.warn("[WakeAudio] mic unavailable", err);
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
    node = null;
    stream = null;
    ctx = null;
  }

  return {
    takeClip(seconds) {
      if (!filled) return null;
      const n = Math.min(filled, Math.round(seconds * RATE));
      const out = new Int16Array(n);
      const start = (write - n + ring.length) % ring.length;
      for (let i = 0; i < n; i++) out[i] = ring[(start + i) % ring.length];
      return out;
    },
    stop() {
      stopped = true;
      cleanup();
    },
  };
}

/** Ask the backend who said the wake phrase; resolves fast or gives up */
export async function identifyWakeSpeaker(
  clip: Int16Array | null,
  timeoutMs = 1500
): Promise<{ greeting?: string; person?: { name: string | null } | null; via?: string | null } | null> {
  const ctl = new AbortController();
  const timer = window.setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch("/voice/identify", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: clip ? new Blob([clip.buffer as ArrayBuffer]) : new Blob([]),
      signal: ctl.signal,
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}
