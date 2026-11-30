/**
 * move_panel — move a panel relative to the viewer's current view.
 *
 * The display reports what it senses (telemetry.spatial: camera pose + 3D
 * panel positions). This module decides which panel is meant and where it
 * goes; the result is either a 3D placement (sent to the display as a
 * `place_window` tool call) or a HUD overlay patch (ui.panels, % of screen).
 *
 *   directions: left | right | up | down | closer | farther | front | center
 *   amount:     small | medium | large  (or a number of metres / % for HUD)
 */

/** HUD overlay panels and their default spots (% of viewport) — mirrors App.tsx */
const HUD_PANELS = {
  minimap: { x: 72, y: 72 },
  compass: { x: 28, y: 2 },
  perception: { x: 2, y: 8 },
  biometrics: { x: 38, y: 10 },
  acquisition: { x: 72, y: 8 },
  "system-tl": { x: 2.5, y: 7 },
  "gauge-left": { x: 1, y: 28 },
  "gauge-right": { x: 92, y: 28 },
  sensor: { x: 72, y: 68 },
};

const HUD_ALIASES = [
  [/\b(widget|card|person card|profile|stats|cpu|memory widget|code widget|system)\b/, "system-tl"],
  [/\b(mini ?map|camera|ego ?cam|pip|video)\b/, "minimap"],
  [/\bcompass\b/, "compass"],
  [/\bperception\b/, "perception"],
  [/\bbiometrics?\b/, "biometrics"],
  [/\bacquisition|target\b/, "acquisition"],
  [/\bleft gauge\b/, "gauge-left"],
  [/\b(right gauge|gauges?)\b/, "gauge-right"],
  [/\bsensor\b/, "sensor"],
];

const DIRECTIONS = ["left", "right", "up", "down", "closer", "farther", "front", "center"];
const GENERIC = /^(it|this|that|the|panel|window|one|thing|screen|this one|that one|)$/i;

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const mul = (a, k) => ({ x: a.x * k, y: a.y * k, z: a.z * k });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const len = (a) => Math.sqrt(dot(a, a));
const norm = (a) => {
  const l = len(a);
  return l > 1e-6 ? mul(a, 1 / l) : { x: 0, y: 0, z: -1 };
};
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const round = (v) => ({ x: +v.x.toFixed(3), y: +v.y.toFixed(3), z: +v.z.toFixed(3) });
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function scale(amount) {
  if (typeof amount === "number" && Number.isFinite(amount)) return null; // explicit
  const a = String(amount || "").toLowerCase();
  if (/small|bit|little|slight|nudge/.test(a)) return 0.5;
  if (/large|lot|way|far|much/.test(a)) return 2;
  return 1;
}

function normDirection(d) {
  const s = String(d || "").toLowerCase();
  if (/\b(in front|front|ahead|where i'?m looking)\b/.test(s)) return "front";
  if (/\bleft\b/.test(s)) return "left";
  if (/\bright\b/.test(s)) return "right";
  if (/\b(up|higher|above|raise)\b/.test(s)) return "up";
  if (/\b(down|lower|below)\b/.test(s)) return "down";
  if (/\b(closer|nearer|near|toward me|towards me|bring)\b/.test(s)) return "closer";
  if (/\b(farther|further|away|back|push)\b/.test(s)) return "farther";
  if (/\b(center|centre|middle)\b/.test(s)) return "center";
  return DIRECTIONS.includes(s) ? s : null;
}

/** Which 3D panel: named match, else the one closest to where the viewer looks */
function pick3d(spatial, target) {
  const panels = spatial?.panels || [];
  if (!panels.length) return null;
  const t = String(target || "").trim().toLowerCase();
  if (t && !GENERIC.test(t)) {
    const hit = panels.find((p) =>
      [p.id, p.title, p.key].some((v) => v && (String(v).toLowerCase().includes(t) || t.includes(String(v).toLowerCase())))
    );
    return hit || null;
  }
  const v = spatial.view;
  if (!v) return panels[panels.length - 1];
  let best = null;
  let bestCos = -2;
  for (const p of panels) {
    const c = dot(norm(sub(p.pos, v.pos)), norm(v.fwd));
    if (c > bestCos) [bestCos, best] = [c, p];
  }
  return best;
}

function pickHud(target) {
  const t = String(target || "").toLowerCase();
  if (!t) return null;
  if (HUD_PANELS[t]) return t;
  for (const [re, id] of HUD_ALIASES) if (re.test(t)) return id;
  return null;
}

/**
 * @param {{ target?: string, direction: string, amount?: string|number }} args
 * @param {{ spatial?: object, ui: object }} state
 * @returns {{ ok: boolean, detail: string, place?: {window_id: string, position: object}, uiPatch?: object }}
 */
function planMove(args, { spatial, ui }) {
  const dir = normDirection(args.direction);
  if (!dir) return { ok: false, detail: "Which way? left, right, up, down, closer, farther, or in front of me." };
  const k = scale(args.amount);
  const target = args.target || "";

  // Named HUD overlay wins when the name clearly refers to one
  const hudId = pickHud(target);
  const panel = hudId ? null : pick3d(spatial, target);

  if (panel) {
    const view = spatial.view;
    if (!view) return { ok: false, detail: "I can't tell where you're looking yet." };
    const fwd = norm(view.fwd);
    const up = norm(view.up);
    const right = norm(cross(fwd, up));
    const toPanel = sub(panel.pos, view.pos);
    const dist = len(toPanel);
    const lateral = typeof args.amount === "number" ? args.amount : 0.5 * k;
    const depth = typeof args.amount === "number" ? args.amount : 0.6 * k;
    let pos;
    switch (dir) {
      case "left": pos = add(panel.pos, mul(right, -lateral)); break;
      case "right": pos = add(panel.pos, mul(right, lateral)); break;
      case "up": pos = add(panel.pos, mul(up, lateral)); break;
      case "down": pos = add(panel.pos, mul(up, -lateral)); break;
      case "closer": {
        const d = clamp(dist - depth, 0.8, 8);
        pos = add(view.pos, mul(norm(toPanel), d));
        break;
      }
      case "farther": {
        const d = clamp(dist + depth, 0.8, 8);
        pos = add(view.pos, mul(norm(toPanel), d));
        break;
      }
      default: {
        // front / center: straight ahead at a comfortable distance
        const d = clamp(dist || 2.5, 1.5, 4);
        pos = add(view.pos, mul(fwd, d));
      }
    }
    const name = panel.title || panel.key || panel.id;
    return {
      ok: true,
      detail: `Moved ${name} ${dir === "front" || dir === "center" ? "in front of you" : dir}.`,
      place: { window_id: panel.id, position: round(pos) },
    };
  }

  const id = hudId || (String(target).trim() ? null : "system-tl");
  if (!id) return { ok: false, detail: `I can't find a panel called "${target}".` };
  const cur = ui.panels?.[id] || HUD_PANELS[id] || { x: 50, y: 50 };
  const step = typeof args.amount === "number" ? args.amount : 12 * k;
  let { x, y } = cur;
  if (dir === "left") x -= step;
  else if (dir === "right") x += step;
  else if (dir === "up") y -= step;
  else if (dir === "down") y += step;
  else if (dir === "center" || dir === "front") [x, y] = [42, 38];
  else return { ok: false, detail: "HUD overlays are flat on screen — they can go left, right, up, down or to the center, not closer or farther." };
  return {
    ok: true,
    detail: `Moved the ${id.replace("-tl", "").replace("-", " ")} overlay ${dir === "front" ? "to the center" : dir}.`,
    uiPatch: { panels: { [id]: { x: clamp(x, 2, 96), y: clamp(y, 2, 96) } } },
  };
}

module.exports = { planMove, normDirection, DIRECTIONS };
