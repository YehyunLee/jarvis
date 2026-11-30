/**
 * Shared JARVIS AR tools — used by every voice provider.
 */

import type { JarvisSceneAPI } from "../components/ar-scene/ARScene";
import {
  allowToolCall,
  clampAnnounce,
  clampLayoutOptions,
  sanitizeAgentHtml,
} from "./agent-guard";
import {
  clearHudChrome,
  hudAgentLog,
  setHudChrome,
  setHudFocus,
  setSystemReadout,
  type HudChrome,
} from "./hud-bus";
import {
  agentDisplayName,
  agentFirstMessage,
  getAgentSystemPrompt,
} from "./agent-soul";

const AGENT_ENTITY =
  (typeof localStorage !== "undefined" &&
    (localStorage.getItem("jarvis_agent_entity_id") ||
      localStorage.getItem("jarvis_user_entity_id"))) ||
  "voice-agent";

/** Active agent system prompt — always from soul JSON */
export function getJarvisSystemPrompt(): string {
  return getAgentSystemPrompt();
}

export type JarvisToolName =
  | "render_html_file"
  | "layout_windows"
  | "announce"
  | "clear_windows"
  | "set_hud"
  | "set_site"
  | "get_site"
  | "code_act";

export type JarvisToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

/**
 * code_act — the agent's ONE tool. It carries only what's wanted, in plain
 * words; the backend runs it as a subagent process that decides what to do.
 */
export const CODE_ACT_DESCRIPTION =
  "Your one tool. Whenever they want something done, shown, changed, remembered, corrected, looked up or worked out — " +
  "or you need to check something (who's here, what was said earlier, how the computer is doing, what you're working on) — " +
  "pass what they want in plain words as query, with who and what it's about. Background subagents decide how and do it. " +
  "Quick things come straight back; longer work returns 'working on it' and the result arrives later as a [Task …] message.";

export const CODE_ACT_PROPERTIES = {
  query: { type: "string", description: "what they want, in plain words (who and what it's about)" },
};

function scene(): JarvisSceneAPI | undefined {
  return (window as any).jarvisScene as JarvisSceneAPI | undefined;
}

async function postWorldTool(name: string, args: Record<string, unknown>) {
  try {
    await fetch("/tool", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entity_id: AGENT_ENTITY,
        name,
        args,
      }),
    });
  } catch (err) {
    console.warn("[jarvis-tools] world tool post failed:", err);
  }
}

/** Voice-tool args (flat, model-friendly) → backend site patch */
function toSitePatch(args: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const k of ["page", "rail_open", "hud", "panels", "reset_panels", "caption"]) {
    if (args[k] !== undefined) patch[k] = args[k];
  }
  if (args.widget_visible === false || args.widget_visible === "false") {
    patch.widget = { visible: false };
  }
  const settings: Record<string, unknown> = {};
  if (args.layout_mode !== undefined) settings.layout_mode = args.layout_mode;
  if (args.text_scale !== undefined) settings.text_scale = Number(args.text_scale);
  if (Object.keys(settings).length) patch.settings = settings;
  return patch;
}

/** set_site — the backend applies it and pushes the new screen to every display */
async function setSiteViaBackend(args: Record<string, unknown>) {
  try {
    const res = await fetch("/tool", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entity_id: AGENT_ENTITY, name: "set_site", args: toSitePatch(args) }),
    });
    const data = await res.json();
    if (!res.ok) return { success: false, detail: data?.error || `HTTP ${res.status}` };
    const on = Object.entries(data.hud || {})
      .filter(([, v]) => v)
      .map(([k]) => k);
    return {
      success: true,
      detail: `${data.changed ? "Done" : "Already like that"}. Page: ${data.ui?.page}. Panels open: ${on.join(", ") || "none"}.`,
    };
  } catch (err) {
    return { success: false, detail: err instanceof Error ? err.message : "backend unreachable" };
  }
}

/** get_site — a compact description of the screen for the model */
async function readSiteFromBackend() {
  try {
    const res = await fetch("/site");
    const site = await res.json();
    const t = site.telemetry || {};
    const summary = {
      page: site.ui?.page,
      panels_open: Object.entries(site.hud || {})
        .filter(([, v]) => v)
        .map(([k]) => k),
      caption: site.ui?.caption?.visible ? site.ui.caption.text : null,
      widget: site.ui?.widget?.visible ? site.ui.widget.title : null,
      layout: site.ui?.settings,
      // who is in view — decided by the backend face identity
      people_in_view: (t.faces || []).map((f: { identity: string; pending?: boolean }) =>
        f.pending ? "unidentified face" : f.identity
      ),
      expression: t.biometrics?.expression ?? null,
      detections: (t.detections?.boxes || [])
        .slice(0, 6)
        .map((b: { label: string; score: number }) => `${b.label} ${Math.round(b.score * 100)}%`),
      floating_windows: (site.windows || []).map((w: { title?: string }) => w.title).filter(Boolean),
    };
    return { success: true, detail: JSON.stringify(summary) };
  } catch (err) {
    return { success: false, detail: err instanceof Error ? err.message : "backend unreachable" };
  }
}

/** OpenAI Realtime / JSON-schema style tool list */
/** The agent has one tool: code_act (a subagent decides what to do) */
export const OPENAI_JARVIS_TOOLS = [
  {
    type: "function" as const,
    name: "code_act",
    description: CODE_ACT_DESCRIPTION,
    parameters: { type: "object", properties: CODE_ACT_PROPERTIES, required: ["query"] },
  },
];

/** ElevenLabs client tool handlers (names must match agent config when private) */
export function buildElevenLabsClientTools() {
  return {
    code_act: async (params: { query?: string }) => {
      const result = await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "code_act",
        args: { query: String(params?.query || "") },
      });
      return result.detail || (result.success ? "Done" : "Failed");
    },
  };
}

function boolArg(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1) return true;
  if (v === "false" || v === 0) return false;
  return undefined;
}

export async function executeJarvisTool(
  call: JarvisToolCall
): Promise<{ success: boolean; detail?: string }> {
  const api = scene();
  const args = call.args || {};

  try {
    if (!allowToolCall(call.name)) {
      hudAgentLog(`THROTTLE ${call.name}`, "warn");
      return { success: false, detail: "throttled" };
    }
    hudAgentLog(`TOOL ${call.name}`, "tool");
    if (call.name === "set_site") {
      return await setSiteViaBackend(args);
    }
    if (call.name === "get_site") {
      return await readSiteFromBackend();
    }
    if (call.name === "render_html_file") {
      const html = sanitizeAgentHtml(String(args.html_file || ""));
      const title =
        typeof args.title === "string"
          ? args.title.slice(0, 48)
          : agentDisplayName();
      const widgetKey =
        typeof args.widget_key === "string"
          ? args.widget_key
          : typeof args.panel === "string"
            ? args.panel
            : title;
      if (html && api) {
        await api.createHTMLWindow(html, {
          title,
          widgetKey,
          layout: "arc",
        });
      }
      await postWorldTool("render_html_file", {
        html_file: html,
        title,
        panel: args.panel,
        widget_key: widgetKey,
      });
      hudAgentLog(`PANEL ${title} · ${widgetKey}`, "tool");
      // Do not auto-surface perception/acquisition — that floods the HUD shell
      return { success: true };
    }
    if (call.name === "layout_windows") {
      const layout = clampLayoutOptions({
        mode: typeof args.mode === "string" ? args.mode : undefined,
        radius: typeof args.radius === "number" ? args.radius : undefined,
      });
      api?.layoutWindows({
        mode: layout.mode as "arc" | "ring" | "free",
        radius: layout.radius,
      });
      await postWorldTool("layout_windows", layout);
      hudAgentLog(`LAYOUT ${layout.mode}`, "tool");
      return { success: true };
    }
    if (call.name === "announce") {
      const message = clampAnnounce(String(args.message || ""));
      if (!message) return { success: false, detail: "empty announce" };
      api?.announce(message);
      await postWorldTool("announce", { message });
      hudAgentLog(message, "info");
      return { success: true };
    }
    if (call.name === "clear_windows") {
      api?.clearWindows();
      await postWorldTool("clear_windows", {});
      hudAgentLog("CLEAR PANELS", "sys");
      return { success: true };
    }
    if (call.name === "code_act") {
      const query = String(args.query || args.intent || "");
      const res = await fetch("/host/code_act", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...args, query, by_entity: AGENT_ENTITY }),
      });
      const data = await res.json().catch(() => ({}));
      // Vision / memory actions: backend did the work; relay its sentence
      if (data?.kind && data.kind !== "metrics") {
        hudAgentLog(`CODE_ACT ${String(data.action || "?").toUpperCase()} · ${String(data.detail || "").slice(0, 90)}`, data.ok ? "tool" : "warn");
        return { success: Boolean(data.ok), detail: String(data.detail || "done") };
      }
      if (!res.ok || !data?.ok) {
        const err = data?.error || `code_act HTTP ${res.status}`;
        hudAgentLog(`CODE_ACT FAIL ${err}`, "warn");
        return { success: false, detail: err };
      }
      const metrics = data.metrics || {};
      const intent = (data.intent || "system") as "cpu" | "memory" | "system";
      const cpu = metrics.cpu || {};
      const mem = metrics.memory || {};
      const title = String(data.title || "SYSTEM").slice(0, 24);
      const primaryPct =
        intent === "memory"
          ? Number(mem.percent) || 0
          : Number(cpu.percent) || 0;
      const primaryValue = `${primaryPct.toFixed(1)}%`;
      const primaryLabel =
        intent === "memory" ? "MEMORY" : intent === "cpu" ? "CPU" : "LOAD";
      const lines = [
        {
          label: "CPU",
          value: `${Number(cpu.percent || 0).toFixed(1)}% · ${cpu.cores || "—"} cores`,
        },
        {
          label: "MEM",
          value: `${Number(mem.percent || 0).toFixed(1)}% · ${mem.usedGb ?? "—"}/${mem.totalGb ?? "—"} GB`,
        },
        {
          label: "LOAD",
          value: `${Number(cpu.load1 || 0).toFixed(2)} / ${Number(cpu.load5 || 0).toFixed(2)} / ${Number(cpu.load15 || 0).toFixed(2)}`,
        },
      ];
      const processes = Array.isArray(metrics.top)
        ? metrics.top.map((t: { name?: string; cpu?: number }) => ({
            name: String(t.name || "proc").slice(0, 28),
            cpu: Number(t.cpu) || 0,
          }))
        : [];
      // Widget is written as code (html from host) — only appears on this command
      const html = String(data.html || "");
      if (!html.trim()) {
        hudAgentLog("CODE_ACT FAIL empty widget html", "warn");
        return { success: false, detail: "code_act returned no widget html" };
      }
      setSystemReadout({
        visible: true,
        intent,
        title,
        primaryLabel,
        primaryValue,
        primaryPct,
        lines,
        processes,
        html,
        height: 0, // default size — don't inherit a person card's height
        speech: String(data.speech || ""),
      });
      const speech = String(data.speech || `${title} ready`);
      api?.announce(speech);
      const savedPath = data.widget?.path || data.widget?.id;
      hudAgentLog(
        savedPath
          ? `CODE_ACT ${title} · saved ${savedPath}`
          : `CODE_ACT ${title} · widget · ${query}`,
        "tool"
      );
      return {
        success: true,
        detail: savedPath ? `${speech} (saved ${savedPath})` : speech,
      };
    }
    if (call.name === "set_hud") {
      // Authority: backend world — POST /tool persists + fans out to the HUD
      await postWorldTool("set_hud", args);
      // Optimistic local apply (WS ToolExecutor will re-apply idempotently)
      if (args.clear === true || args.clear === "true") {
        clearHudChrome();
        const afterClear: Partial<HudChrome> = {};
        if (boolArg(args.agent_log) === false) afterClear.agentLog = false;
        if (boolArg(args.voice_log) === false) afterClear.voiceLog = false;
        if (boolArg(args.emotion_log) === false) afterClear.emotionLog = false;
        if (boolArg(args.tone_log) === false) afterClear.toneLog = false;
        if (Object.keys(afterClear).length) setHudChrome(afterClear);
        hudAgentLog("HUD CLEAR", "sys");
        return { success: true, detail: "chrome cleared" };
      }
      const patch: Partial<HudChrome> = {};
      const map: [string, keyof HudChrome][] = [
        ["reticle", "reticle"],
        ["boxes", "boxes"],
        ["minimap", "minimap"],
        ["perception", "perception"],
        ["acquisition", "acquisition"],
        ["biometrics", "biometrics"],
        ["gauges", "gauges"],
        ["sensor", "sensor"],
        ["agent_log", "agentLog"],
        ["voice_log", "voiceLog"],
        ["emotion_log", "emotionLog"],
        ["tone_log", "toneLog"],
        ["threat", "threat"],
      ];
      for (const [key, field] of map) {
        const v = boolArg(args[key]);
        if (v !== undefined) patch[field] = v;
      }
      const next = setHudChrome(patch);
      const fx =
        typeof args.focus_x === "number"
          ? args.focus_x
          : typeof args.focus_x === "string"
            ? Number(args.focus_x)
            : undefined;
      const fy =
        typeof args.focus_y === "number"
          ? args.focus_y
          : typeof args.focus_y === "string"
            ? Number(args.focus_y)
            : undefined;
      if (
        (fx != null && Number.isFinite(fx)) ||
        (fy != null && Number.isFinite(fy))
      ) {
        setHudFocus({
          x: fx,
          y: fy,
          source: "agent",
          label:
            typeof args.focus_label === "string"
              ? args.focus_label.slice(0, 24)
              : "AIM",
        });
        if (boolArg(args.reticle) !== false) {
          setHudChrome({ reticle: true });
        }
      }
      const on =
        Object.entries(next)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join(",") || "none";
      hudAgentLog(`HUD ${on}`, "sys");
      return { success: true, detail: on };
    }
    hudAgentLog(`UNKNOWN ${call.name}`, "warn");
    return { success: false, detail: `Unknown tool ${call.name}` };
  } catch (err) {
    console.error("[jarvis-tools] failed", call.name, err);
    hudAgentLog(
      `FAIL ${call.name}: ${err instanceof Error ? err.message : "error"}`,
      "warn"
    );
    return {
      success: false,
      detail: err instanceof Error ? err.message : "tool failed",
    };
  }
}

export function announceOnline() {
  const line = agentFirstMessage();
  // Spatial toast only — spoken first_message comes from the voice session
  scene()?.announce(line);
  hudAgentLog(`WAKE · ${line.toUpperCase()}`, "sys");
}
