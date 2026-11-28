/**
 * ToolExecutor — runs agent tool calls against the AR / Browser scene
 */

import { useEffect, useRef } from "react";
import { toolBuffer, ToolCall, ToolResponse } from "../../lib/tool-buffer";
import { agentWSClient } from "../../lib/agent-ws-client";
import type { JarvisSceneAPI, JarvisViewMode } from "../ar-scene/ARScene";

export interface ToolExecutorProps {
  onToolCall?: (toolCall: ToolCall) => void;
}

function scene(): JarvisSceneAPI | undefined {
  return (window as any).jarvisScene as JarvisSceneAPI | undefined;
}

function reply(toolCallId: string, success: boolean, result?: unknown, error?: string) {
  const response: ToolResponse = { toolCallId, success, result, error };
  toolBuffer.submitToolResponse(response);
  agentWSClient.sendToolResponse(response);
}

function requireScene(): JarvisSceneAPI {
  const api = scene();
  if (!api) throw new Error("Scene not ready — open AR or Browser/TV first");
  return api;
}

async function runTool(toolCall: ToolCall): Promise<void> {
  const { name, args = {}, id } = toolCall;

  switch (name) {
    case "render_html_file": {
      const api = requireScene();
      const html = args.html_file as string;
      if (!html) throw new Error("html_file required");
      const opts: Record<string, unknown> = {
        title: typeof args.title === "string" ? args.title : undefined,
        layout: typeof args.layout === "string" ? args.layout : "free",
      };
      if (typeof args.radius === "number") opts.radius = args.radius;
      if (typeof args.y === "number") opts.y = args.y;
      if (typeof args.yaw === "number") opts.yaw = args.yaw;
      if (typeof args.arc_degrees === "number") opts.arc_degrees = args.arc_degrees;
      if (
        typeof args.x === "number" &&
        typeof args.y === "number" &&
        typeof args.z === "number"
      ) {
        opts.position = { x: args.x, y: args.y, z: args.z };
        opts.layout = "free";
      }
      if (
        typeof args.nx === "number" &&
        typeof args.ny === "number" &&
        typeof args.nz === "number"
      ) {
        opts.normal = { x: args.nx, y: args.ny, z: args.nz };
      }
      await api.createHTMLWindow(html, opts);
      reply(id, true, "HTML rendered successfully");
      return;
    }
    case "layout_windows": {
      const api = requireScene();
      const result = api.layoutWindows({
        mode: args.mode === "ring" || args.mode === "free" ? args.mode : "arc",
        radius: typeof args.radius === "number" ? args.radius : undefined,
        y: typeof args.y === "number" ? args.y : undefined,
        arc_degrees: typeof args.arc_degrees === "number" ? args.arc_degrees : undefined,
        yaw: typeof args.yaw === "number" ? args.yaw : undefined,
      });
      reply(id, true, result);
      return;
    }
    case "spin_layout": {
      const api = requireScene();
      const deg = typeof args.degrees === "number" ? args.degrees : 25;
      reply(id, true, api.spinLayout(deg));
      return;
    }
    case "focus_panel": {
      const api = requireScene();
      const target =
        typeof args.index === "number"
          ? args.index
          : typeof args.id === "string"
            ? args.id
            : typeof args.title === "string"
              ? args.title
              : undefined;
      reply(id, true, api.focusPanel(target));
      return;
    }
    case "next_panel": {
      reply(id, true, requireScene().nextPanel());
      return;
    }
    case "prev_panel": {
      reply(id, true, requireScene().prevPanel());
      return;
    }
    case "open_url": {
      const api = requireScene();
      const url = args.url as string;
      if (!url) throw new Error("url required");
      const result = await api.openUrl(
        url,
        typeof args.title === "string" ? args.title : undefined
      );
      reply(id, true, result);
      return;
    }
    case "set_view_mode": {
      const api = requireScene();
      const mode = (args.mode === "browser" ? "browser" : "ar") as JarvisViewMode;
      reply(id, true, api.setViewMode(mode));
      return;
    }
    case "set_text_scale": {
      const api = requireScene();
      const scale = typeof args.scale === "number" ? args.scale : 1.35;
      reply(id, true, api.setTextScale(scale));
      return;
    }
    case "announce":
    case "show_toast": {
      const api = requireScene();
      const message = String(args.message || args.text || "");
      if (!message) throw new Error("message required");
      const ms = typeof args.duration_ms === "number" ? args.duration_ms : undefined;
      if (name === "announce") api.announce(message, ms);
      else api.showToast(message, ms);
      reply(id, true, { message });
      return;
    }
    case "shake_windows": {
      requireScene().shakeWindows(
        typeof args.intensity === "number" ? args.intensity : undefined,
        typeof args.duration_ms === "number" ? args.duration_ms : undefined
      );
      reply(id, true, "ok");
      return;
    }
    case "pulse_windows": {
      requireScene().pulseWindows(typeof args.times === "number" ? args.times : undefined);
      reply(id, true, "ok");
      return;
    }
    case "flash_screen": {
      requireScene().flashScreen(
        typeof args.color === "string" ? args.color : undefined,
        typeof args.duration_ms === "number" ? args.duration_ms : undefined
      );
      reply(id, true, "ok");
      return;
    }
    case "glitch": {
      requireScene().glitch(typeof args.duration_ms === "number" ? args.duration_ms : undefined);
      reply(id, true, "ok");
      return;
    }
    case "spawn_card": {
      await requireScene().spawnCard({
        title: typeof args.title === "string" ? args.title : undefined,
        body: typeof args.body === "string" ? args.body : undefined,
        accent: typeof args.accent === "string" ? args.accent : undefined,
      });
      reply(id, true, "ok");
      return;
    }
    case "clear_windows": {
      const cleared = requireScene().clearWindows();
      reply(id, true, { cleared });
      return;
    }
    case "spawn_sphere": {
      const result = requireScene().spawnSphere({
        radius: typeof args.radius === "number" ? args.radius : undefined,
        color: typeof args.color === "string" ? args.color : undefined,
        x: typeof args.x === "number" ? args.x : undefined,
        y: typeof args.y === "number" ? args.y : undefined,
        z: typeof args.z === "number" ? args.z : undefined,
      });
      reply(id, true, result);
      return;
    }
    case "list_windows": {
      reply(id, true, { windows: requireScene().listWindows() });
      return;
    }
    default:
      reply(id, false, undefined, `Unknown tool: ${name}`);
  }
}

export function ToolExecutor({ onToolCall }: ToolExecutorProps) {
  const connectedRef = useRef(false);

  useEffect(() => {
    if (connectedRef.current) return;
    connectedRef.current = true;
    agentWSClient.connect().catch((error) => {
      console.error("[ToolExecutor] Failed to connect to agent:", error);
      connectedRef.current = false;
    });

    return () => {
      agentWSClient.disconnect();
      connectedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const onToolCallEvent = async (toolCall: ToolCall) => {
      console.log(`[ToolExecutor] Received tool call:`, toolCall);
      onToolCall?.(toolCall);
      try {
        await runTool(toolCall);
      } catch (error) {
        reply(
          toolCall.id,
          false,
          undefined,
          error instanceof Error ? error.message : String(error)
        );
      }
    };

    toolBuffer.on("toolcall", onToolCallEvent);
    return () => {
      toolBuffer.off("toolcall", onToolCallEvent);
    };
  }, [onToolCall]);

  return null;
}
