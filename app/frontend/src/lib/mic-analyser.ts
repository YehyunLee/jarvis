/**
 * Listen-only mic tap for waveform / VAD UI.
 * Does not record or send PCM — safe alongside sessions that manage their own mic.
 */

import { EventEmitter } from "eventemitter3";
import { audioContext } from "./utils";

export type MicAnalyserEvents = {
  frame: (timeDomain: Uint8Array, rms: number) => void;
  error: (err: Error) => void;
};

export class MicAnalyser extends EventEmitter {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private raf = 0;
  private running = false;
  private timeBuf: Uint8Array | null = null;

  async start() {
    if (this.running) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.ctx = await audioContext({ id: "mic-scope" });
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.55;
    this.source.connect(this.analyser);
    this.timeBuf = new Uint8Array(this.analyser.fftSize);
    this.running = true;
    const tick = () => {
      if (!this.running || !this.analyser || !this.timeBuf) return;
      this.analyser.getByteTimeDomainData(this.timeBuf);
      let sum = 0;
      for (let i = 0; i < this.timeBuf.length; i++) {
        const v = (this.timeBuf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / this.timeBuf.length);
      this.emit("frame", this.timeBuf, rms);
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    try {
      this.source?.disconnect();
    } catch {
      /* ignore */
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.source = null;
    this.analyser = null;
    this.timeBuf = null;
    this.ctx = null;
  }
}
