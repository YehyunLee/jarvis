/**
 * Rhythmic audio ball — moves to speech cadence / energy envelope,
 * not a raw recording oscilloscope.
 */

import { useEffect, useRef, type MutableRefObject } from "react";
import "./voice-scope.scss";

export type VoiceScopeProps = {
  /** Live time-domain buffer (mutated by MicAnalyser) — used for cadence */
  samplesRef: MutableRefObject<Uint8Array | null>;
  /** 0–1 mic energy */
  rms: number;
  /** Server / client VAD score when available */
  vad: number | null;
  active: boolean;
};

function envelopeFromSamples(samples: Uint8Array | null): number {
  if (!samples || samples.length < 8) return 0;
  let sum = 0;
  const step = Math.max(1, Math.floor(samples.length / 48));
  let n = 0;
  for (let i = 0; i < samples.length; i += step) {
    sum += Math.abs(samples[i] - 128);
    n++;
  }
  return Math.min(1, (sum / Math.max(1, n) / 128) * 2.4);
}

/** Zero-crossing density → speech cadence / “rhythm” 0–1 */
function cadenceFromSamples(samples: Uint8Array | null): number {
  if (!samples || samples.length < 16) return 0;
  let crossings = 0;
  let prev = samples[0] - 128;
  const step = Math.max(1, Math.floor(samples.length / 128));
  for (let i = step; i < samples.length; i += step) {
    const v = samples[i] - 128;
    if ((prev >= 0 && v < 0) || (prev < 0 && v >= 0)) crossings++;
    prev = v;
  }
  return Math.min(1, crossings / 28);
}

export function VoiceScope({ samplesRef, rms, vad, active }: VoiceScopeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rmsRef = useRef(rms);
  const vadRef = useRef(vad);
  const activeRef = useRef(active);
  rmsRef.current = rms;
  vadRef.current = vad;
  activeRef.current = active;

  const phys = useRef({
    y: 0,
    vy: 0,
    x: 0,
    phase: 0,
    smooth: 0,
    beat: 0,
    lastBeat: 0,
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let raf = 0;
    let lastT = performance.now();

    const draw = (now: number) => {
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const dt = Math.min(0.04, (now - lastT) / 1000);
      lastT = now;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (w < 2 || h < 2) {
        raf = requestAnimationFrame(draw);
        return;
      }

      if (canvas.width !== Math.floor(w * dpr)) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const curActive = activeRef.current;
      const samples = samplesRef.current;
      const env = curActive
        ? Math.max(
            rmsRef.current * 3.4,
            vadRef.current != null ? vadRef.current * 0.95 : 0,
            envelopeFromSamples(samples)
          )
        : 0;
      const cadence = curActive ? cadenceFromSamples(samples) : 0;
      const energy = Math.min(1, env);

      const p = phys.current;
      // Smooth energy so motion feels like rhythm, not sample jitter
      p.smooth += (energy - p.smooth) * Math.min(1, dt * 14);
      p.phase += dt * (1.2 + p.smooth * 9 + cadence * 6);

      // Beat kick on energy rises
      const rise = energy - p.beat;
      p.beat += (energy - p.beat) * Math.min(1, dt * 8);
      if (rise > 0.08 && now - p.lastBeat > 120) {
        p.vy -= 2.8 + rise * 10;
        p.lastBeat = now;
      }

      // Soft continuous lift from sustained speech + gravity bounce
      const floor = 0;
      const ceil = 1;
      p.vy += (-p.smooth * 18 + 14) * dt; // gravity tempered by voice lift
      p.vy *= 0.986;
      p.y += p.vy * dt;
      if (p.y > ceil) {
        p.y = ceil;
        p.vy *= -0.45;
      }
      if (p.y < floor) {
        p.y = floor;
        p.vy *= -0.55;
      }

      // Lateral sway locked to cadence phase (rhythm, not waveform)
      const sway =
        Math.sin(p.phase) * (0.08 + p.smooth * 0.28) +
        Math.sin(p.phase * 2.3) * p.smooth * 0.1;
      p.x += (sway - p.x) * Math.min(1, dt * 10);

      const cx = w * 0.5 + p.x * (w * 0.42);
      // y: 0 = bottom rest, 1 = top — invert for canvas
      const cy = h * (0.72 - p.y * 0.42 - p.smooth * 0.12);
      const radius = 5 + p.smooth * 11 + Math.max(0, -p.vy) * 0.35;

      // Chamber ring
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, Math.min(w, h) * 0.42, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(0, 255, 247, ${0.12 + p.smooth * 0.25})`;
      ctx.lineWidth = 1;
      ctx.stroke();

      // Orbit guide
      ctx.beginPath();
      ctx.ellipse(
        w / 2,
        h * 0.55,
        w * 0.32,
        h * 0.22,
        0,
        0,
        Math.PI * 2
      );
      ctx.strokeStyle = "rgba(0, 255, 247, 0.08)";
      ctx.stroke();

      // Soft floor glow
      const g = ctx.createRadialGradient(cx, h * 0.82, 2, cx, h * 0.82, 28);
      g.addColorStop(0, `rgba(0, 255, 247, ${0.08 + p.smooth * 0.2})`);
      g.addColorStop(1, "rgba(0, 255, 247, 0)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);

      // Ball glow
      const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius * 2.8);
      glow.addColorStop(0, `rgba(0, 255, 247, ${0.55 + p.smooth * 0.4})`);
      glow.addColorStop(0.45, `rgba(0, 220, 255, ${0.2 + p.smooth * 0.25})`);
      glow.addColorStop(1, "rgba(0, 255, 247, 0)");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(cx, cy, radius * 2.8, 0, Math.PI * 2);
      ctx.fill();

      // Core
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(180, 255, 255, ${0.75 + p.smooth * 0.25})`;
      ctx.shadowColor = "rgba(0, 255, 247, 0.9)";
      ctx.shadowBlur = 10 + p.smooth * 16;
      ctx.fill();
      ctx.shadowBlur = 0;

      // Hot rim when speaking
      if (p.smooth > 0.08) {
        ctx.beginPath();
        ctx.arc(cx, cy, radius + 1.5, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(0, 255, 247, ${0.35 + p.smooth * 0.5})`;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [samplesRef]);

  const vadLabel = vad == null ? "—" : vad.toFixed(2);
  const hot = active && (rms > 0.05 || (vad != null && vad > 0.2));

  return (
    <div className={`voice-scope ${active ? "live" : ""} ${hot ? "hot" : ""}`}>
      <div className="voice-scope-meta">
        <span className="voice-scope-tag">PULSE</span>
        <span className={`voice-scope-vad ${hot ? "open" : ""}`}>
          VAD {vadLabel}
        </span>
      </div>
      <canvas ref={canvasRef} className="voice-scope-canvas" aria-hidden />
    </div>
  );
}
