/**
 * Site sync — makes the frontend a thin display of backend-owned state.
 *
 *   backend ──site_state──▶ applyRemote()  → hud-bus (no echo)
 *   hud-bus ──intent──────▶ ui_patch       → backend decides, pushes back
 *   hud-bus ──telemetry───▶ telemetry      → backend stores for agents
 *
 * Agents read the screen with GET /site and change it with PATCH /site or the
 * set_site tool; every open display follows.
 */

import { agentWSClient, type SiteSnapshot } from "./agent-ws-client";
import {
  HUD_FLAG_MAP,
  clearSpeechCaption,
  getHudChrome,
  getSpeechCaption,
  getSystemReadout,
  getUi,
  hideSystemReadout,
  onAcquisition,
  onBiometrics,
  onGauges,
  onHudFocus,
  onHudLog,
  onPerception,
  onSensor,
  onSiteIntent,
  onVisionDetections,
  setHudChrome,
  setSpeechCaption,
  setSystemReadout,
  setUi,
  withRemote,
  type HudChrome,
  type HudLogEntry,
  type ShellPageId,
  type SiteIntent,
  type SystemReadoutState,
  type UiPos,
} from "./hud-bus";

const PAGES: ShellPageId[] = ["ar", "chat", "browser", "logs", "vision", "settings"];
/** A field changed locally is not overwritten by a push older than this */
const LOCAL_GUARD_MS = 800;
const TELEMETRY_INTERVAL_MS = 250;

/** field key → time of last local change */
const touched = new Map<string, number>();

function markTouched(patch: SiteIntent) {
  const now = Date.now();
  for (const [k, v] of Object.entries(patch)) {
    if ((k === "hud" || k === "panels" || k === "settings") && v && typeof v === "object") {
      for (const sub of Object.keys(v as object)) touched.set(`${k}.${sub}`, now);
    } else {
      touched.set(k, now);
    }
  }
}

function guarded(key: string): boolean {
  const t = touched.get(key);
  return t != null && Date.now() - t < LOCAL_GUARD_MS;
}

function samePos(a: UiPos | null | undefined, b: UiPos | null | undefined) {
  if (!a || !b) return a == b;
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;
}

function scene(): any {
  return (window as any).jarvisScene;
}

/** Render backend state. Runs inside withRemote → no intents are re-sent. */
function applyRemote(site: SiteSnapshot) {
  withRemote(() => {
    // HUD flags
    const chrome = getHudChrome();
    const hudPatch: Partial<HudChrome> = {};
    for (const [camel, snake] of HUD_FLAG_MAP) {
      const v = site.hud?.[snake];
      if (typeof v === "boolean" && v !== chrome[camel] && !guarded(`hud.${snake}`)) {
        hudPatch[camel] = v;
      }
    }
    if (Object.keys(hudPatch).length) setHudChrome(hudPatch);

    const remote = site.ui;
    if (!remote) return;
    const local = getUi();

    // Page / ribbon / panels / orb / settings
    const page = PAGES.includes(remote.page as ShellPageId) ? (remote.page as ShellPageId) : "ar";
    const panels: Record<string, UiPos | null> = {};
    for (const [id, pos] of Object.entries(remote.panels || {})) {
      if (!guarded(`panels.${id}`) && !samePos(local.panels[id], pos)) panels[id] = pos;
    }
    for (const id of Object.keys(local.panels)) {
      if (!(id in (remote.panels || {})) && !guarded(`panels.${id}`)) panels[id] = null;
    }
    const layoutMode = (["free", "arc", "ring"] as const).find(
      (m) => m === remote.settings?.layout_mode
    );
    const textScale = Number(remote.settings?.text_scale);
    const settings: Partial<typeof local.settings> = {};
    if (layoutMode && layoutMode !== local.settings.layoutMode && !guarded("settings.layout_mode")) {
      settings.layoutMode = layoutMode;
    }
    if (Number.isFinite(textScale) && textScale !== local.settings.textScale && !guarded("settings.text_scale")) {
      settings.textScale = textScale;
    }

    const uiPatch: Parameters<typeof setUi>[0] = {};
    if (page !== local.page && !guarded("page")) uiPatch.page = page;
    if (remote.rail_open !== local.railOpen && !guarded("rail_open")) uiPatch.railOpen = remote.rail_open;
    if (Object.keys(panels).length) uiPatch.panels = panels;
    if (!samePos(remote.orb, local.orb) && !guarded("orb")) uiPatch.orb = remote.orb;
    if (Object.keys(settings).length) uiPatch.settings = settings;
    if (Object.keys(uiPatch).length) setUi(uiPatch);

    // Settings act on the 3D scene too
    if (settings.layoutMode && settings.layoutMode !== "free") {
      scene()?.layoutWindows?.({ mode: settings.layoutMode });
    }
    if (settings.textScale != null) scene()?.setTextScale?.(settings.textScale);

    // Caption
    const cap = getSpeechCaption();
    if (!guarded("caption")) {
      if (remote.caption?.visible && remote.caption.text && remote.caption.text !== cap.text) {
        setSpeechCaption(remote.caption.text);
      } else if (!remote.caption?.visible && cap.visible) {
        clearSpeechCaption();
      }
    }

    // Code-act widget
    const w = remote.widget;
    const current = getSystemReadout();
    if (w && !guarded("widget")) {
      if (
        w.visible &&
        (!current.visible || (w.html ?? "") !== current.html || Number(w.height || 0) !== (current.height || 0))
      ) {
        setSystemReadout({
          visible: true,
          intent: (["cpu", "memory", "system"].includes(String(w.intent))
            ? w.intent
            : "system") as SystemReadoutState["intent"],
          title: w.title || current.title,
          html: w.html ?? "",
          height: Number(w.height) || 0,
          speech: w.speech ?? "",
          primaryLabel: w.primary_label ?? current.primaryLabel,
          primaryValue: w.primary_value ?? current.primaryValue,
          primaryPct: Number(w.primary_pct ?? current.primaryPct) || 0,
        });
      } else if (!w.visible && current.visible) {
        hideSystemReadout();
      }
    }
  });
}

/**
 * One-time: move positions that older builds kept in localStorage up to the
 * backend, unless the backend already has its own.
 */
function migrateLocalPositions(site: SiteSnapshot) {
  try {
    const panels: Record<string, UiPos> = {};
    const drop: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith("jarvis_hud_pos_")) continue;
      drop.push(key);
      const id = key.slice("jarvis_hud_pos_".length);
      const pos = JSON.parse(localStorage.getItem(key) || "null");
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && !site.ui.panels?.[id]) {
        panels[id] = { x: pos.x, y: pos.y };
      }
    }
    const patch: SiteIntent = {};
    if (Object.keys(panels).length) patch.panels = panels;
    const orbRaw = localStorage.getItem("jarvis_orb_pos_v1");
    if (orbRaw) {
      drop.push("jarvis_orb_pos_v1");
      const orb = JSON.parse(orbRaw);
      if (!site.ui.orb && orb && Number.isFinite(orb.x) && Number.isFinite(orb.y)) {
        patch.orb = { x: orb.x, y: orb.y };
      }
    }
    const layout = localStorage.getItem("jarvis_layout_mode");
    const scale = localStorage.getItem("jarvis_text_scale");
    if (layout || scale) {
      drop.push("jarvis_layout_mode", "jarvis_text_scale");
      const s: Record<string, unknown> = {};
      if (layout && site.ui.settings?.layout_mode === "free") s.layout_mode = layout;
      if (scale && site.ui.settings?.text_scale === 1) s.text_scale = Number(scale);
      if (Object.keys(s).length) patch.settings = s;
    }
    if (Object.keys(patch).length) agentWSClient.sendUiPatch(patch);
    drop.forEach((k) => localStorage.removeItem(k));
  } catch {
    /* storage blocked — nothing to migrate */
  }
}

/** Stream what the display senses to the backend (throttled, changed slices only). */
function startTelemetry(): () => void {
  const pending: Record<string, unknown> = {};
  let logs: Omit<HudLogEntry, "id">[] = [];
  const put = (key: string) => (value: unknown) => {
    pending[key] = value;
  };
  const offs = [
    onPerception(put("perception")),
    onAcquisition(put("acquisition")),
    onSensor(put("sensor")),
    onGauges(put("gauges")),
    onBiometrics(put("biometrics")),
    onHudFocus(put("focus")),
    onVisionDetections(put("detections")),
    onHudLog((e) => {
      logs.push({ t: e.t, channel: e.channel, level: e.level, text: e.text });
    }),
  ];
  const sendViewport = () => {
    pending.viewport = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio };
  };
  sendViewport();
  window.addEventListener("resize", sendViewport);

  // Camera pose + 3D panel positions, only when they change (sensing, not deciding)
  let lastSpatial = "";
  const sampleSpatial = () => {
    const snap = (window as any).jarvisScene?.getSpatial?.();
    if (!snap) return;
    const key = JSON.stringify(snap);
    if (key !== lastSpatial) {
      lastSpatial = key;
      pending.spatial = snap;
    }
  };

  const timer = window.setInterval(() => {
    if (!agentWSClient.isConnected()) return;
    sampleSpatial();
    const data: Record<string, unknown> = { ...pending };
    if (logs.length) data.logs = logs;
    if (!Object.keys(data).length) return;
    for (const k of Object.keys(pending)) delete pending[k];
    logs = [];
    agentWSClient.sendTelemetry(data);
  }, TELEMETRY_INTERVAL_MS);

  return () => {
    offs.forEach((off) => off());
    window.removeEventListener("resize", sendViewport);
    window.clearInterval(timer);
  };
}

let stop: (() => void) | null = null;

export function startSiteSync(): () => void {
  if (stop) return stop;
  let migrated = false;
  const offSite = agentWSClient.onSite((site) => {
    applyRemote(site);
    if (!migrated) {
      migrated = true;
      migrateLocalPositions(site);
    }
  });
  const offIntent = onSiteIntent((patch) => {
    markTouched(patch);
    agentWSClient.sendUiPatch(patch);
  });
  const offTelemetry = startTelemetry();
  stop = () => {
    offSite();
    offIntent();
    offTelemetry();
    stop = null;
  };
  return stop;
}
