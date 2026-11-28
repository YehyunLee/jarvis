/**
 * Shared JARVIS AR tools — used by every voice provider.
 */

import type { JarvisSceneAPI } from "../components/ar-scene/ARScene";

const AGENT_ENTITY =
  (typeof localStorage !== "undefined" &&
    localStorage.getItem("jarvis_agent_entity_id")) ||
  "voice-agent";

export const JARVIS_SYSTEM_PROMPT = `You are JARVIS, a spatial AR assistant. The user sees you through a camera HUD.
You actuate the world by calling tools — panels appear in 3D around them.
Rules:
- Prefer render_html_file for visual answers (complete HTML, JARVIS neon aesthetic, no heavy top padding).
- Use announce for short status lines.
- Use layout_windows (arc/ring) when many panels would clutter.
- Use clear_windows when starting a fresh topic if asked.
- Speak briefly and clearly; the HTML carries detail.
- You are a real agent, not a demo. Act.`;

export type JarvisToolName =
  | "render_html_file"
  | "layout_windows"
  | "announce"
  | "clear_windows";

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
];

/** ElevenLabs client tool handlers (names must match agent config when private) */
export function buildElevenLabsClientTools() {
  return {
    render_html_file: async (params: {
      html_file?: string;
      title?: string;
      panel?: string;
    }) => {
      await executeJarvisTool({
        id: `el-${Date.now()}`,
        name: "render_html_file",
        args: params as Record<string, unknown>,
      });
      return "Panel rendered";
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
  };
}

export async function executeJarvisTool(
  call: JarvisToolCall
): Promise<{ success: boolean; detail?: string }> {
  const api = scene();
  const args = call.args || {};

  try {
    if (call.name === "render_html_file") {
      const html = String(args.html_file || "");
      const title = typeof args.title === "string" ? args.title : "JARVIS";
      if (html && api) {
        await api.createHTMLWindow(html, { title, layout: "free" });
      }
      await postWorldTool("render_html_file", {
        html_file: html,
        title,
        panel: args.panel,
      });
      return { success: true };
    }
    if (call.name === "layout_windows") {
      const mode =
        args.mode === "ring" || args.mode === "free" ? args.mode : "arc";
      api?.layoutWindows({
        mode,
        radius: typeof args.radius === "number" ? args.radius : undefined,
      });
      await postWorldTool("layout_windows", args);
      return { success: true };
    }
    if (call.name === "announce") {
      const message = String(args.message || "");
      api?.announce(message);
      await postWorldTool("announce", { message });
      return { success: true };
    }
    if (call.name === "clear_windows") {
      api?.clearWindows();
      await postWorldTool("clear_windows", {});
      return { success: true };
    }
    return { success: false, detail: `Unknown tool ${call.name}` };
  } catch (err) {
    console.error("[jarvis-tools] failed", call.name, err);
    return {
      success: false,
      detail: err instanceof Error ? err.message : "tool failed",
    };
  }
}

export function announceOnline() {
  scene()?.announce("JARVIS online");
}
