/**
 * ToolExecutor — runs agent tool calls against the AR / Browser scene
 */

import { useEffect, useRef } from "react";
import { toolBuffer, ToolCall, ToolResponse } from "../../lib/tool-buffer";
import { agentWSClient } from "../../lib/agent-ws-client";
import {
  allowToolCall,
  clampAnnounce,
  clampLayoutOptions,
  sanitizeAgentHtml,
} from "../../lib/agent-guard";
import {
  clearHudChrome,
  hudAgentLog,
  setHudChrome,
  setHudFocus,
  type HudChrome,
  withRemote,
  requestStandby,
  requestWake,
} from "../../lib/hud-bus";
import type { JarvisSceneAPI, JarvisViewMode } from "../ar-scene/ARScene";
import { executeJarvisTool } from "../../lib/jarvis-tools";
import { startSiteSync } from "../../lib/site-sync";

function applyHudFromArgs(
  args: Record<string, unknown>,
  opts?: { silent?: boolean }
) {
  if (args.clear === true || args.clear === "true") {
    clearHudChrome();
    const afterClear: Partial<HudChrome> = {};
    if (args.agent_log === false || args.agent_log === "false") {
      afterClear.agentLog = false;
    }
    if (args.voice_log === false || args.voice_log === "false") {
      afterClear.voiceLog = false;
    }
    if (args.emotion_log === false || args.emotion_log === "false") {
      afterClear.emotionLog = false;
    }
    if (args.tone_log === false || args.tone_log === "false") {
      afterClear.toneLog = false;
    }
    if (Object.keys(afterClear).length) setHudChrome(afterClear);
    if (!opts?.silent) hudAgentLog("HUD CLEAR · BACKEND", "sys");
    return { cleared: true };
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
    const v = args[key];
    if (typeof v === "boolean") patch[field] = v;
    else if (v === "true") patch[field] = true;
    else if (v === "false") patch[field] = false;
  }
  // setHudChrome enforces bubble budget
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
          ? String(args.focus_label).slice(0, 24)
          : "AIM",
    });
    if (args.reticle !== false && args.reticle !== "false") {
      setHudChrome({ reticle: true });
    }
  }
  if (!opts?.silent) {
    const on =
      Object.entries(next)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(",") || "none";
    hudAgentLog(`HUD ${on} · BACKEND`, "sys");
  }
  return next;
}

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

  if (!allowToolCall(name)) {
    reply(id, false, undefined, "throttled — frontend guard");
    return;
  }

  switch (name) {
    case "render_html_file": {
      const api = requireScene();
      const html = sanitizeAgentHtml(String(args.html_file || ""));
      if (!html) throw new Error("html_file required");
      const layout = clampLayoutOptions({
        mode: typeof args.layout === "string" ? args.layout : "free",
        radius: typeof args.radius === "number" ? args.radius : undefined,
        y: typeof args.y === "number" ? args.y : undefined,
        yaw: typeof args.yaw === "number" ? args.yaw : undefined,
        arc_degrees:
          typeof args.arc_degrees === "number" ? args.arc_degrees : undefined,
      });
      const widgetKey =
        typeof args.widget_key === "string"
          ? args.widget_key
          : typeof args.panel === "string"
            ? args.panel
            : typeof args.title === "string"
              ? args.title
              : undefined;
      const opts: Record<string, unknown> = {
        title:
          typeof args.title === "string" ? args.title.slice(0, 48) : undefined,
        widgetKey,
        layout: layout.mode,
      };
      if (layout.radius != null) opts.radius = layout.radius;
      if (layout.y != null) opts.y = layout.y;
      if (layout.yaw != null) opts.yaw = layout.yaw;
      if (layout.arc_degrees != null) opts.arc_degrees = layout.arc_degrees;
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
      const layout = clampLayoutOptions({
        mode: typeof args.mode === "string" ? args.mode : "arc",
        radius: typeof args.radius === "number" ? args.radius : undefined,
        y: typeof args.y === "number" ? args.y : undefined,
        arc_degrees:
          typeof args.arc_degrees === "number" ? args.arc_degrees : undefined,
        yaw: typeof args.yaw === "number" ? args.yaw : undefined,
      });
      const result = api.layoutWindows({
        mode: layout.mode as "arc" | "ring" | "free",
        radius: layout.radius,
        y: layout.y,
        arc_degrees: layout.arc_degrees,
        yaw: layout.yaw,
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
      const message = clampAnnounce(String(args.message || args.text || ""));
      if (!message) throw new Error("message required");
      const ms =
        typeof args.duration_ms === "number"
          ? Math.min(6000, Math.max(800, args.duration_ms))
          : undefined;
      if (name === "announce") api.announce(message, ms);
      else api.showToast(message, ms);
      reply(id, true, { message });
      return;
    }
    case "shake_windows": {
      // Soft FX only — clamp so agent cannot thrash the view
      requireScene().shakeWindows(
        typeof args.intensity === "number"
          ? Math.min(0.12, Math.max(0.02, args.intensity))
          : 0.06,
        typeof args.duration_ms === "number"
          ? Math.min(900, Math.max(200, args.duration_ms))
          : 400
      );
      reply(id, true, "ok");
      return;
    }
    case "pulse_windows": {
      requireScene().pulseWindows(
        typeof args.times === "number" ? Math.min(3, Math.max(1, args.times)) : 1
      );
      reply(id, true, "ok");
      return;
    }
    case "flash_screen": {
      requireScene().flashScreen(
        typeof args.color === "string" ? args.color : undefined,
        typeof args.duration_ms === "number"
          ? Math.min(500, Math.max(80, args.duration_ms))
          : 200
      );
      reply(id, true, "ok");
      return;
    }
    case "glitch": {
      requireScene().glitch(
        typeof args.duration_ms === "number"
          ? Math.min(600, Math.max(120, args.duration_ms))
          : 280
      );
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
    case "wake": {
      // Backend decided to wake and chose the greeting; the display just opens the session
      requestWake({
        source: String(args.source || "backend"),
        greeting: typeof args.greeting === "string" ? args.greeting : undefined,
        utterance: typeof args.utterance === "string" ? args.utterance : null,
        person: (args.person as { uid: string; name: string | null } | null) ?? null,
        via: (args.via as string | null) ?? null,
      });
      reply(id, true, { waking: true });
      return;
    }
    case "standby": {
      // Backend decided: end the voice session, back to wake-word standby
      requestStandby(String(args.reason || "agent"));
      reply(id, true, { standby: true });
      return;
    }
    case "place_window": {
      // Backend decided where; the display just puts it there
      const pos = args.position as { x: number; y: number; z: number } | undefined;
      const ok = !!pos && requireScene().placeWindow(String(args.window_id || ""), pos).ok;
      reply(id, ok, ok ? { placed: args.window_id } : undefined, ok ? undefined : "panel not found");
      return;
    }
    case "list_windows": {
      reply(id, true, { windows: requireScene().listWindows() });
      return;
    }
    case "set_hud": {
      // Backend already applied this; render it locally without echoing back
      const hud = withRemote(() => applyHudFromArgs(args as Record<string, unknown>));
      reply(id, true, { hud });
      return;
    }
    case "code_act": {
      const result = await executeJarvisTool({
        id,
        name: "code_act",
        args: args as Record<string, unknown>,
      });
      reply(id, result.success, { speech: result.detail }, result.detail);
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

    // Backend owns the screen: render its site_state, report local intents up,
    // stream telemetry. (Replaces the old hud-only world_state mirror.)
    const stopSync = startSiteSync();

    return () => {
      stopSync();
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
