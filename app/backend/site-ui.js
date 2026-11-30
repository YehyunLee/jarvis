/**
 * Site UI state — everything the screen shows, owned by the backend.
 *
 * The frontend is a thin display: it renders `ui` + `hud` from the world and
 * reports user intents (clicks, drags, keys) back as `ui_patch`. Agents read
 * the whole screen with GET /site and change it with PATCH /site or the
 * `set_site` tool.
 *
 *   ui         persisted   page, ribbon, panel positions, orb, caption, widget, settings
 *   telemetry  in memory   what the display is sensing (vision, perception, logs…)
 */

const PAGES = ["ar", "chat", "browser", "logs", "vision", "settings"];
const LAYOUTS = ["free", "arc", "ring"];

const HUD_KEYS = [
  "reticle",
  "boxes",
  "minimap",
  "perception",
  "acquisition",
  "biometrics",
  "gauges",
  "sensor",
  "agent_log",
  "voice_log",
  "emotion_log",
  "tone_log",
  "threat",
];
const BUBBLE_KEYS = ["minimap", "perception", "acquisition", "biometrics", "gauges", "sensor"];
const LOG_KEYS = ["agent_log", "voice_log", "emotion_log", "tone_log"];
const MAX_BUBBLES = 2;
const MAX_LOGS = 2;

const LOG_CHANNELS = ["agent", "voice", "emotion", "tone"];
const MAX_LOG_LINES = 80;
const TELEMETRY_KEYS = [
  "perception",
  "acquisition",
  "sensor",
  "gauges",
  "biometrics",
  "focus",
  "detections",
  "viewport",
  "faces",
  /** camera pose + 3D panel positions, from the display */
  "spatial",
  /** voice session: standby | connecting | active */
  "voice_state",
];

function defaultUi() {
  return {
    page: "ar",
    rail_open: false,
    /** HudDraggable positions, % of viewport: { [panelId]: { x, y } } */
    panels: {},
    /** Status orb position, % of viewport (null = default dock) */
    orb: null,
    caption: { text: "", visible: false, at: 0 },
    /** Code-act widget (top-left) */
    widget: {
      visible: false,
      intent: "system",
      title: "",
      html: "",
      speech: "",
      primary_label: "",
      primary_value: "",
      primary_pct: 0,
      /** content height in px, set by whoever renders the html (0 = default) */
      height: 0,
    },
    /** emotion_reading: may JARVIS read face + voice for mood (off → it senses nothing) */
    settings: { layout_mode: "free", text_scale: 1, emotion_reading: true, look_to_talk: true, voice_channel: true, vision_channel: true, text_channel: true, home_place: null },
    rev: 0,
  };
}

function defaultTelemetry() {
  return {
    perception: null,
    acquisition: null,
    sensor: null,
    gauges: null,
    biometrics: null,
    focus: null,
    detections: null,
    viewport: null,
    /** who is in view right now — set by the backend's face identity */
    faces: [],
    spatial: null,
    logs: { agent: [], voice: [], emotion: [], tone: [] },
    updated_at: 0,
  };
}

const clampPct = (n) => Math.min(96, Math.max(2, n));
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

function cleanPos(p) {
  if (!p || typeof p !== "object") return undefined;
  const x = Number(p.x);
  const y = Number(p.y);
  if (!isNum(x) || !isNum(y)) return undefined;
  return { x: clampPct(x), y: clampPct(y) };
}

function toBool(v) {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1) return true;
  if (v === "false" || v === 0) return false;
  return undefined;
}

/** Enforce the bubble / log budget — preferring keys the patch just turned on. */
function clampBudget(next, patch, keys, max) {
  const on = keys.filter((k) => next[k]);
  if (on.length <= max) return;
  const keep = new Set();
  for (const k of keys) if (patch[k] === true && keep.size < max) keep.add(k);
  for (const k of on) if (keep.size < max) keep.add(k);
  for (const k of keys) next[k] = keep.has(k);
}

/**
 * Apply a HUD patch (snake_case flags, optional clear) → new hud object.
 */
function applyHudPatch(current, patch = {}) {
  let next = { ...current };
  if (toBool(patch.clear) === true) {
    next = Object.fromEntries(HUD_KEYS.map((k) => [k, false]));
  }
  const normalized = {};
  for (const k of HUD_KEYS) {
    const v = toBool(patch[k]);
    if (v !== undefined) {
      next[k] = v;
      normalized[k] = v;
    }
  }
  clampBudget(next, normalized, BUBBLE_KEYS, MAX_BUBBLES);
  clampBudget(next, normalized, LOG_KEYS, MAX_LOGS);
  return next;
}

/**
 * Merge a UI patch into the current ui. Unknown / invalid fields are ignored.
 * Returns { ui, changed }.
 */
function applyUiPatch(current, patch = {}) {
  const ui = JSON.parse(JSON.stringify(current || defaultUi()));
  const before = JSON.stringify(ui);

  if (typeof patch.page === "string" && PAGES.includes(patch.page)) {
    ui.page = patch.page;
    if (patch.page !== "ar") ui.rail_open = false;
  }
  const rail = toBool(patch.rail_open);
  if (rail !== undefined) ui.rail_open = rail;

  if (patch.panels && typeof patch.panels === "object") {
    for (const [id, pos] of Object.entries(patch.panels)) {
      if (!/^[\w.-]{1,48}$/.test(id)) continue;
      if (pos === null) {
        delete ui.panels[id];
        continue;
      }
      const p = cleanPos(pos);
      if (p) ui.panels[id] = p;
    }
  }
  if (toBool(patch.reset_panels) === true) ui.panels = {};

  if (patch.orb === null) ui.orb = null;
  else if (patch.orb) {
    const p = cleanPos(patch.orb);
    if (p) ui.orb = p;
  }

  if (patch.caption !== undefined) {
    if (patch.caption === null || patch.caption === "") {
      ui.caption = { text: "", visible: false, at: Date.now() };
    } else {
      const text = String(
        typeof patch.caption === "object" ? patch.caption.text || "" : patch.caption
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 280);
      const vis =
        typeof patch.caption === "object" ? toBool(patch.caption.visible) : undefined;
      ui.caption = { text, visible: vis ?? Boolean(text), at: Date.now() };
    }
  }

  if (patch.widget !== undefined) {
    if (patch.widget === null || toBool(patch.widget?.visible) === false) {
      ui.widget = { ...ui.widget, visible: false };
    } else if (typeof patch.widget === "object") {
      const w = patch.widget;
      ui.widget = {
        ...ui.widget,
        visible: true,
        ...(typeof w.intent === "string" && { intent: w.intent.slice(0, 16) }),
        ...(typeof w.title === "string" && { title: w.title.slice(0, 64) }),
        ...(typeof w.html === "string" && { html: w.html.slice(0, 200000) }),
        ...(typeof w.speech === "string" && { speech: w.speech.slice(0, 500) }),
        ...(typeof w.primary_label === "string" && { primary_label: w.primary_label.slice(0, 32) }),
        ...(typeof w.primary_value === "string" && { primary_value: w.primary_value.slice(0, 32) }),
        ...(isNum(Number(w.primary_pct)) && { primary_pct: Number(w.primary_pct) }),
        // a new widget without a height gets the default size, not the last one's
        height: w.height != null && isNum(Number(w.height)) ? Math.max(0, Math.min(640, Math.round(Number(w.height)))) : 0,
      };
    }
  }

  if (patch.settings && typeof patch.settings === "object") {
    const s = patch.settings;
    if (LAYOUTS.includes(s.layout_mode)) ui.settings.layout_mode = s.layout_mode;
    const scale = Number(s.text_scale);
    if (isNum(scale)) ui.settings.text_scale = Math.min(2.2, Math.max(0.75, scale));
    const er = toBool(s.emotion_reading);
    if (er !== undefined) ui.settings.emotion_reading = er;
    const ltt = toBool(s.look_to_talk);
    if (ltt !== undefined) ui.settings.look_to_talk = ltt;
    const va = toBool(s.voice_channel);
    if (va !== undefined) ui.settings.voice_channel = va;
    const vi = toBool(s.vision_channel);
    if (vi !== undefined) ui.settings.vision_channel = vi;
    const tx = toBool(s.text_channel);
    if (tx !== undefined) ui.settings.text_channel = tx;
    if (s.home_place === null || typeof s.home_place === "string") ui.settings.home_place = String(s.home_place || "").trim().slice(0, 80) || null;
  }

  const changed = JSON.stringify(ui) !== before;
  if (changed) ui.rev = (ui.rev || 0) + 1;
  return { ui, changed };
}

/** Merge display telemetry (memory only). Logs append to per-channel rings. */
function applyTelemetry(current, data = {}) {
  const t = current || defaultTelemetry();
  for (const k of TELEMETRY_KEYS) {
    if (data[k] !== undefined) t[k] = data[k];
  }
  if (Array.isArray(data.logs)) {
    for (const entry of data.logs.slice(-200)) {
      const ch = LOG_CHANNELS.includes(entry?.channel) ? entry.channel : null;
      if (!ch) continue;
      t.logs[ch].push({
        t: Number(entry.t) || Date.now(),
        level: String(entry.level || "info").slice(0, 8),
        text: String(entry.text || "").slice(0, 500),
      });
      if (t.logs[ch].length > MAX_LOG_LINES) {
        t.logs[ch] = t.logs[ch].slice(-MAX_LOG_LINES);
      }
    }
  }
  t.updated_at = Date.now();
  return t;
}

module.exports = {
  PAGES,
  HUD_KEYS,
  defaultUi,
  defaultTelemetry,
  applyHudPatch,
  applyUiPatch,
  applyTelemetry,
};
