/**
 * Backend-owned world ontology.
 *
 * The world is the source of truth. Users and agents are entities *in* it —
 * they do not own state. They observe and act; this module stores what is.
 */

const fs = require("fs");
const path = require("path");
const {
  defaultUi,
  defaultTelemetry,
  applyHudPatch,
  applyUiPatch,
  applyTelemetry,
} = require("./site-ui");

const DATA_DIR = path.join(__dirname, "data");
const STATE_PATH = path.join(DATA_DIR, "world_state.json");
const STALE_PURGE_SECONDS = 60;

function vec3(raw = {}) {
  return {
    x: Number(raw.x) || 0,
    y: Number(raw.y) || 0,
    z: Number(raw.z) || 0,
  };
}

function defaultHud() {
  return {
    reticle: false,
    boxes: false,
    minimap: false,
    perception: false,
    acquisition: false,
    biometrics: false,
    gauges: false,
    sensor: false,
    agent_log: false,
    voice_log: false,
    emotion_log: false,
    tone_log: false,
    threat: false,
  };
}

function emptyState() {
  return {
    entities: [], // user | agent — participants in the world, not owners of it
    windows: [],
    surfaces: [],
    anchors: [],
    /** Agent-owned HUD chrome — frontend mirrors this */
    hud: defaultHud(),
    /** Everything else on screen — page, panels, orb, caption, widget, settings */
    ui: defaultUi(),
    session_active: false,
    platform: null,
    last_updated: 0,
    last_mutation: null, // { type, by_entity, at }
  };
}

class WorldState {
  constructor() {
    this.state = emptyState();
    /** What the display is sensing — memory only, never persisted */
    this.telemetry = defaultTelemetry();
    this.load();
  }

  toJSON() {
    if (!this.state.hud) this.state.hud = defaultHud();
    return {
      ...this.state,
      summary: {
        entities: this.state.entities.length,
        entities_online: this.state.entities.filter((e) => e.online).length,
        windows: this.state.windows.length,
        surfaces: this.state.surfaces.length,
        surfaces_active: this.state.surfaces.filter((s) => !s.is_stale).length,
        anchors: this.state.anchors.length,
        session_active: this.state.session_active,
        platform: this.state.platform,
        hud: this.state.hud,
        last_updated: this.state.last_updated,
      },
    };
  }

  /**
   * Agent toggles which HUD chrome the user sees.
   */
  setHud(patch = {}, byEntity) {
    if (!this.state.hud) this.state.hud = defaultHud();
    this.state.hud = applyHudPatch(this.state.hud, patch);
    this.touch("set_hud", byEntity);
    this.save();
    return { ...this.state.hud };
  }

  /**
   * Change what the screen shows. `patch` may include `hud` (flags) plus any
   * ui field: page, rail_open, panels, reset_panels, orb, caption, widget, settings.
   * Returns true when anything changed.
   */
  patchSite(patch = {}, byEntity) {
    let changed = false;
    if (patch.hud && typeof patch.hud === "object") {
      const before = JSON.stringify(this.state.hud);
      this.state.hud = applyHudPatch(this.state.hud || defaultHud(), patch.hud);
      changed = JSON.stringify(this.state.hud) !== before;
    }
    const { ui, changed: uiChanged } = applyUiPatch(this.state.ui, patch);
    if (uiChanged) this.state.ui = ui;
    changed = changed || uiChanged;
    if (changed) {
      this.touch("set_site", byEntity);
      this.save();
    }
    return changed;
  }

  getUi() {
    return this.state.ui;
  }

  setTelemetry(data, byEntity) {
    this.telemetry = applyTelemetry(this.telemetry, data);
    this.telemetry.by_entity = byEntity || null;
  }

  /** Full screen picture for agents: what is shown + what the display senses */
  site() {
    return {
      hud: this.state.hud,
      ui: this.state.ui,
      telemetry: this.telemetry,
      windows: this.state.windows,
      session_active: this.state.session_active,
      platform: this.state.platform,
      displays_online: this.state.entities.filter((e) => e.kind === "user" && e.online).length,
      last_mutation: this.state.last_mutation,
      last_updated: this.state.last_updated,
    };
  }

  getHud() {
    if (!this.state.hud) this.state.hud = defaultHud();
    return { ...this.state.hud };
  }

  touch(mutationType, byEntity) {
    const at = Date.now() / 1000;
    this.state.last_updated = at;
    if (mutationType) {
      this.state.last_mutation = {
        type: mutationType,
        by_entity: byEntity || null,
        at,
      };
    }
  }

  load() {
    try {
      if (!fs.existsSync(STATE_PATH)) return;
      const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
      this.state = { ...emptyState(), ...raw };
      this.state.ui = applyUiPatch({ ...defaultUi(), ...(raw.ui || {}) }, {}).ui;
      if (!Array.isArray(this.state.entities)) this.state.entities = [];
      if (!this.state.hud || typeof this.state.hud !== "object") {
        this.state.hud = defaultHud();
      } else {
        this.state.hud = { ...defaultHud(), ...this.state.hud };
      }
      // Connections don't survive process restart
      this.state.entities = this.state.entities.map((e) => ({ ...e, online: false }));
      console.log(
        `[World] Restored: ${this.state.windows.length} windows, ${this.state.surfaces.length} surfaces, ${this.state.entities.length} entities`
      );
    } catch (e) {
      console.warn("[World] Could not load world_state.json:", e.message);
      this.state = emptyState();
    }
  }

  save() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const { summary, ...persist } = this.toJSON();
      void summary;
      fs.writeFileSync(STATE_PATH, JSON.stringify(persist, null, 2));
    } catch (e) {
      console.warn("[World] Could not save world_state.json:", e.message);
    }
  }

  /**
   * Upsert an entity (user or agent) living in the world.
   * @param {{ id: string, kind: "user"|"agent", meta?: object }} entity
   */
  upsertEntity(entity) {
    if (!entity?.id || !entity?.kind) return false;
    const now = Date.now() / 1000;
    const existing = this.state.entities.find((e) => e.id === entity.id);
    if (existing) {
      existing.kind = entity.kind;
      existing.online = true;
      existing.last_seen = now;
      if (entity.meta) existing.meta = { ...existing.meta, ...entity.meta };
    } else {
      this.state.entities.push({
        id: entity.id,
        kind: entity.kind, // "user" | "agent"
        online: true,
        joined_at: now,
        last_seen: now,
        meta: entity.meta || {},
      });
    }
    this.touch();
    this.save();
    return true;
  }

  touchEntity(id) {
    const e = this.state.entities.find((x) => x.id === id);
    if (!e) return false;
    e.last_seen = Date.now() / 1000;
    e.online = true;
    this.touch();
    return true;
  }

  setEntityOffline(id) {
    const e = this.state.entities.find((x) => x.id === id);
    if (!e) return false;
    e.online = false;
    e.last_seen = Date.now() / 1000;
    this.touch();
    this.save();
    return true;
  }

  applySessionStart(msg = {}) {
    this.state.session_active = true;
    this.state.platform = msg.platform || this.state.platform || "unknown";
    this.touch("session_start", msg.by_entity);
    this.save();
    console.log(`[World] Session start platform=${this.state.platform}`);
    return true;
  }

  applySessionEnd(msg = {}) {
    this.state.session_active = false;
    this.touch("session_end", msg.by_entity);
    this.save();
    console.log("[World] Session end");
    return true;
  }

  applySceneState(msg = {}) {
    const rawWindows = Array.isArray(msg.windows) ? msg.windows : [];
    const existingById = new Map(this.state.windows.map((w) => [w.id, w]));
    const updated = rawWindows.map((w) => {
      const prev = existingById.get(w.id);
      const pos = vec3(w.position || w.world_position || {});
      return {
        id: w.id,
        title: w.title || prev?.title || "Window",
        position: pos,
        created_at: prev?.created_at || Date.now() / 1000,
      };
    });
    const liveIds = new Set(rawWindows.map((w) => w.id));
    this.state.anchors = this.state.anchors.filter((a) => liveIds.has(a.window_id));
    this.state.windows = updated;
    this.touch("scene_state", msg.by_entity);
    this.save();
    return true;
  }

  applyWindowClosed(msg = {}) {
    const windowId = msg.window_id;
    if (!windowId) return false;
    this.state.windows = this.state.windows.filter((w) => w.id !== windowId);
    this.state.anchors = this.state.anchors.filter((a) => a.window_id !== windowId);
    this.touch("window_closed", msg.by_entity);
    this.save();
    return true;
  }

  applySurfaceScan(msg = {}) {
    const now = Date.now() / 1000;
    const raw = Array.isArray(msg.surfaces) ? msg.surfaces : [];
    const incomingIds = new Set(raw.map((s) => s.id));
    const existingMap = new Map(this.state.surfaces.map((s) => [s.id, s]));

    for (const s of raw) {
      const prev = existingMap.get(s.id);
      const polygon = Array.isArray(s.polygon) ? s.polygon.map(vec3) : [];
      existingMap.set(s.id, {
        id: s.id,
        kind: s.kind || "horizontal",
        position: vec3(s.position),
        normal: vec3(s.normal || { x: 0, y: 1, z: 0 }),
        polygon,
        polygon_vertex_count: polygon.length,
        detected_at: prev?.detected_at || now,
        last_updated: now,
        last_seen: now,
        device_last_changed: s.last_changed || 0,
        is_stale: false,
      });
    }

    for (const [sid, surface] of existingMap) {
      if (!incomingIds.has(sid)) surface.is_stale = true;
    }

    this.state.surfaces = [...existingMap.values()].filter(
      (s) => now - (s.last_seen || 0) < STALE_PURGE_SECONDS
    );
    this.touch("surface_scan", msg.by_entity);
    this.save();
    const stale = this.state.surfaces.filter((s) => s.is_stale).length;
    console.log(`[World] Surface scan: ${incomingIds.size} active, ${stale} stale`);
    return true;
  }

  applyWindowAnchored(msg = {}) {
    const windowId = msg.window_id;
    if (!windowId) return false;
    const pos = vec3(msg.world_position);
    this.state.anchors = this.state.anchors.filter((a) => a.window_id !== windowId);
    this.state.anchors.push({
      window_id: windowId,
      surface_id: msg.surface_id || null,
      world_position: pos,
    });

    const win = this.state.windows.find((w) => w.id === windowId);
    if (win) {
      win.position = pos;
      if (msg.title) win.title = msg.title;
    } else {
      this.state.windows.push({
        id: windowId,
        title: msg.title || "Window",
        position: pos,
        created_at: Date.now() / 1000,
      });
    }

    this.touch("window_anchored", msg.by_entity);
    this.save();
    return true;
  }

  applyWindowMoved(msg = {}, { persist = true } = {}) {
    const windowId = msg.window_id;
    const p = msg.world_position;
    if (!windowId || !p) return false;
    const pos = vec3(p);

    let found = false;
    for (const a of this.state.anchors) {
      if (a.window_id === windowId) {
        a.world_position = pos;
        found = true;
        break;
      }
    }
    if (!found) {
      this.state.anchors.push({
        window_id: windowId,
        surface_id: msg.surface_id || null,
        world_position: pos,
      });
    }

    const win = this.state.windows.find((w) => w.id === windowId);
    if (win) win.position = pos;

    this.touch(
      persist ? "window_moved" : "window_dragging",
      msg.by_entity
    );
    if (persist) this.save();
    return true;
  }
}

module.exports = { WorldState, STATE_PATH };
