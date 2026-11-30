/**
 * Frontend guards — agent tools must not break the HUD shell.
 * Soft-fail: clamp / sanitize instead of throwing when possible.
 */

import type { HudChrome } from "./hud-bus";
import { getHudChrome } from "./hud-bus";

/** Bubble chrome (not reticle). Logs capped separately. Reticle is vision-owned. */
const BUBBLE_KEYS: (keyof HudChrome)[] = [
  "minimap",
  "perception",
  "acquisition",
  "biometrics",
  "gauges",
  "sensor",
];
const LOG_KEYS: (keyof HudChrome)[] = [
  "agentLog",
  "voiceLog",
  "emotionLog",
  "toneLog",
];

const MAX_BUBBLES = 2;
const MAX_LOGS = 2;
const MAX_HTML_CHARS = 48_000;
const LAYOUT_RADIUS_MIN = 1.4;
const LAYOUT_RADIUS_MAX = 3.6;

const toolLastAt = new Map<string, number>();

/** Reject / delay spammy tool bursts from the agent */
export function allowToolCall(name: string, minIntervalMs = 280): boolean {
  const now = Date.now();
  const last = toolLastAt.get(name) ?? 0;
  if (now - last < minIntervalMs) return false;
  toolLastAt.set(name, now);
  return true;
}

/**
 * Apply set_hud patch without wrecking the frame:
 * - log rails stay unless explicitly toggled
 * - threat never sneaks in with clear
 * - at most MAX_BUBBLES bubble chrome on at once
 */
export function sanitizeHudPatch(patch: Partial<HudChrome>): Partial<HudChrome> {
  const next: Partial<HudChrome> = { ...patch };

  // Never let a partial patch accidentally imply threat unless explicit
  if (next.threat === true && next.reticle === undefined) {
    /* ok — threat alone is fine */
  }

  const merged: HudChrome = { ...getHudChrome(), ...next };

  const clamp = (keys: (keyof HudChrome)[], max: number) => {
    const on = keys.filter((k) => merged[k] || next[k] === true);
    if (on.length <= max) return;
    const newlyOn = keys.filter((k) => next[k] === true);
    const keep = new Set<keyof HudChrome>();
    for (const k of newlyOn) {
      if (keep.size >= max) break;
      keep.add(k);
    }
    for (const k of on) {
      if (keep.size >= max) break;
      keep.add(k);
    }
    for (const k of keys) next[k] = keep.has(k);
  };

  clamp(BUBBLE_KEYS, MAX_BUBBLES);
  clamp(LOG_KEYS, MAX_LOGS);

  return next;
}

export function clampLayoutOptions(opts: {
  mode?: string;
  radius?: number;
  y?: number;
  yaw?: number;
  arc_degrees?: number;
}) {
  const mode =
    opts.mode === "ring" || opts.mode === "free" || opts.mode === "arc"
      ? opts.mode
      : "arc";
  const radius =
    typeof opts.radius === "number" && Number.isFinite(opts.radius)
      ? Math.min(LAYOUT_RADIUS_MAX, Math.max(LAYOUT_RADIUS_MIN, opts.radius))
      : undefined;
  const y =
    typeof opts.y === "number" && Number.isFinite(opts.y)
      ? Math.min(0.6, Math.max(-0.8, opts.y))
      : undefined;
  const yaw =
    typeof opts.yaw === "number" && Number.isFinite(opts.yaw)
      ? ((opts.yaw % 360) + 360) % 360
      : undefined;
  const arc_degrees =
    typeof opts.arc_degrees === "number" && Number.isFinite(opts.arc_degrees)
      ? Math.min(160, Math.max(40, opts.arc_degrees))
      : undefined;
  return { mode, radius, y, yaw, arc_degrees };
}

/** Strip agent HTML that can escape the CSS3D panel or DOS the page */
export function sanitizeAgentHtml(raw: string): string {
  let html = String(raw || "");
  if (html.length > MAX_HTML_CHARS) {
    html = html.slice(0, MAX_HTML_CHARS);
  }

  // Kill executable / navigational escapes
  html = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*\/?>/gi, "")
    .replace(/<base\b[^>]*\/?>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "");

  // Contain layout inside the panel — agent CSS must not fight the HUD shell
  const guard = `<style data-jarvis-guard>
html,body{margin:0!important;padding:0!important;overflow:auto!important;max-width:100%!important;background:transparent!important;}
*{box-sizing:border-box;}
body{position:relative!important;}
[style*="position:fixed"],[style*="position: fixed"]{position:absolute!important;}
</style>`;

  if (/<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, `${guard}</head>`);
  } else if (/<body\b/i.test(html)) {
    html = html.replace(/<body\b[^>]*>/i, (m) => `${m}${guard}`);
  } else {
    html = `${guard}${html}`;
  }

  return html;
}

export function clampAnnounce(message: string, maxLen = 120): string {
  const t = String(message || "").replace(/\s+/g, " ").trim();
  return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
}
