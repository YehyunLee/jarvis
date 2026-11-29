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
  | "code_act";

export type JarvisToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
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

/** OpenAI Realtime / JSON-schema style tool list */
export const OPENAI_JARVIS_TOOLS = [
  {
    type: "function" as const,
    name: "render_html_file",
    description:
      "Display a complete HTML document as a spatial AR panel in front of the user.",
    parameters: {
      type: "object",
      properties: {
        html_file: {
          type: "string",
          description: "Full HTML document including html/head/body.",
        },
        title: { type: "string", description: "Short panel title" },
        panel: {
          type: "string",
          description: "Optional preset: weather | news | stats | help | calendar",
        },
      },
      required: ["html_file"],
    },
  },
  {
    type: "function" as const,
    name: "layout_windows",
    description: "Arrange all panels: arc, ring, or leave free.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["arc", "ring", "free"] },
        radius: { type: "number" },
      },
    },
  },
  {
    type: "function" as const,
    name: "announce",
    description: "Show a large on-screen announcement to the user.",
    parameters: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    type: "function" as const,
    name: "clear_windows",
    description: "Clear all AR panels from the scene.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function" as const,
    name: "set_hud",
    description:
      "Show or hide HUD chrome. Everything is OFF by default. Only enable panels/logs when the user asks. Pass clear:true to hide all chrome and all log windows.",
    parameters: {
      type: "object",
      properties: {
        clear: { type: "boolean" },
        reticle: {
          type: "boolean",
          description: "Deprecated — use boxes for vision overlays",
        },
        boxes: {
          type: "boolean",
          description:
            "Show YOLO / face detection boxes on the ego camera. Off by default — enable when user asks to show boxes.",
        },
        focus_x: {
          type: "number",
          description: "AI focus X as % of view (0=left, 100=right)",
        },
        focus_y: {
          type: "number",
          description: "AI focus Y as % of view (0=top, 100=bottom)",
        },
        focus_label: {
          type: "string",
          description: "Short label under the crosshair (e.g. TARGET, FACE)",
        },
        minimap: { type: "boolean", description: "Ego camera PIP" },
        perception: { type: "boolean" },
        acquisition: {
          type: "boolean",
          description:
            "T-800 Terminator acquisition display (wireframe + target analysis). Off by default — only when user asks.",
        },
        biometrics: { type: "boolean", description: "Face / pose lock card" },
        gauges: { type: "boolean", description: "Depth / bio side rails" },
        sensor: { type: "boolean" },
        agent_log: { type: "boolean", description: "System / tool evidence log" },
        voice_log: { type: "boolean", description: "Legacy — voice lines live in Logs page" },
        emotion_log: {
          type: "boolean",
          description: "Facial / expression evidence log",
        },
        tone_log: {
          type: "boolean",
          description: "Voice tone / affect recognition log",
        },
        threat: {
          type: "boolean",
          description: "Red Terminator threat wash — use only for real threats",
        },
      },
    },
  },
  {
    type: "function" as const,
    name: "code_act",
    description:
      "On-command only. Measure host CPU/memory/system, write a HUD widget as HTML code, mount it top-left, speak the summary. Never invent numbers. Do not also render_html_file for the same request.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'What to measure, e.g. "cpu usage", "memory", "system stats"',
        },
      },
      required: ["query"],
    },
  },
];

/** ElevenLabs client tool handlers (names must match agent config when private) */
export function buildElevenLabsClientTools() {
  return {
    render_html_file: async (params: {
      html_file?: string;
      title?: string;
      panel?: string;
      widget_key?: string;
    }) => {
      await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "render_html_file",
        args: params as Record<string, unknown>,
      });
      return "Panel rendered (deduped by kind)";
    },
    layout_windows: async (params: { mode?: string; radius?: number }) => {
      await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "layout_windows",
        args: params as Record<string, unknown>,
      });
      return "Layout applied";
    },
    announce: async (params: { message?: string }) => {
      await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "announce",
        args: params as Record<string, unknown>,
      });
      return "Announced";
    },
    clear_windows: async () => {
      await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "clear_windows",
        args: {},
      });
      return "Cleared";
    },
    set_hud: async (params: Record<string, unknown>) => {
      await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "set_hud",
        args: params,
      });
      return "HUD updated";
    },
    code_act: async (params: { query?: string }) => {
      const result = await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "code_act",
        args: params as Record<string, unknown>,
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
      const query = String(args.query || args.intent || args.action || "system");
      const res = await fetch("/host/code_act", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      const data = await res.json().catch(() => ({}));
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
