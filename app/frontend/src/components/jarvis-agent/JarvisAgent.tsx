/**
 * Real Gemini Live agent — press the orb to wake.
 * Tool calls go into the AR scene AND the world backend (not Wizard-of-Oz).
 */

import { useEffect, useRef } from "react";
import {
  FunctionDeclaration,
  LiveServerToolCall,
  Modality,
  Type,
} from "@google/genai";
import { useLiveAPIContext } from "../../contexts/LiveAPIContext";
import type { JarvisSceneAPI } from "../ar-scene/ARScene";

const AGENT_ENTITY =
  (typeof localStorage !== "undefined" &&
    localStorage.getItem("jarvis_agent_entity_id")) ||
  "gemini-live";

const renderHtmlDecl: FunctionDeclaration = {
  name: "render_html_file",
  description:
    "Display a complete HTML document as a spatial AR panel in front of the user. Call this when you want to show visuals, answers, weather, lists, or any UI.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      html_file: {
        type: Type.STRING,
        description: "Full HTML document string including html/head/body.",
      },
      title: {
        type: Type.STRING,
        description: "Short panel title",
      },
      panel: {
        type: Type.STRING,
        description: "Optional preset: weather | news | stats | help | calendar",
      },
    },
    required: ["html_file"],
  },
};

const layoutDecl: FunctionDeclaration = {
  name: "layout_windows",
  description: "Arrange all panels: arc, ring, or leave free.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      mode: { type: Type.STRING, description: "arc | ring | free" },
      radius: { type: Type.NUMBER },
    },
  },
};

const announceDecl: FunctionDeclaration = {
  name: "announce",
  description: "Show a large on-screen announcement to the user.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      message: { type: Type.STRING },
    },
    required: ["message"],
  },
};

const clearDecl: FunctionDeclaration = {
  name: "clear_windows",
  description: "Clear all AR panels from the scene.",
  parameters: { type: Type.OBJECT, properties: {} },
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
    console.warn("[JarvisAgent] world tool post failed:", err);
  }
}

export function JarvisAgent() {
  const { client, setConfig, setModel, connected } = useLiveAPIContext();
  const greetedRef = useRef(false);

  useEffect(() => {
    setModel("models/gemini-2.0-flash-exp");
    setConfig({
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
      } as any,
      systemInstruction: {
        parts: [
          {
            text: `You are JARVIS, a spatial AR assistant. The user sees you through a camera HUD.
You actuate the world by calling tools — panels appear in 3D around them.
Rules:
- Prefer render_html_file for visual answers (complete HTML, JARVIS neon aesthetic, no heavy top padding).
- Use announce for short status lines.
- Use layout_windows (arc/ring) when many panels would clutter.
- Use clear_windows when starting a fresh topic if asked.
- Speak briefly and clearly; the HTML carries detail.
- You are a real agent, not a demo. Act.`,
          },
        ],
      },
      tools: [
        { googleSearch: {} },
        {
          functionDeclarations: [
            renderHtmlDecl,
            layoutDecl,
            announceDecl,
            clearDecl,
          ],
        },
      ],
    });
  }, [setConfig, setModel]);

  useEffect(() => {
    const onToolCall = async (toolCall: LiveServerToolCall) => {
      if (!toolCall.functionCalls?.length) return;
      const api = scene();

      for (const fc of toolCall.functionCalls) {
        const args = (fc.args || {}) as Record<string, unknown>;
        try {
          if (fc.name === "render_html_file") {
            const html = String(args.html_file || "");
            const title =
              typeof args.title === "string" ? args.title : "JARVIS";
            if (html && api) {
              await api.createHTMLWindow(html, { title, layout: "free" });
            }
            await postWorldTool("render_html_file", {
              html_file: html,
              title,
              panel: args.panel,
            });
          } else if (fc.name === "layout_windows") {
            const mode =
              args.mode === "ring" || args.mode === "free" ? args.mode : "arc";
            api?.layoutWindows({
              mode,
              radius: typeof args.radius === "number" ? args.radius : undefined,
            });
            await postWorldTool("layout_windows", args);
          } else if (fc.name === "announce") {
            const message = String(args.message || "");
            api?.announce(message);
            await postWorldTool("announce", { message });
          } else if (fc.name === "clear_windows") {
            api?.clearWindows();
            await postWorldTool("clear_windows", {});
          }
        } catch (err) {
          console.error("[JarvisAgent] tool failed", fc.name, err);
        }
      }

      client.sendToolResponse({
        functionResponses: toolCall.functionCalls.map((fc) => ({
          id: fc.id,
          name: fc.name,
          response: { output: { success: true } },
        })),
      });
    };

    client.on("toolcall", onToolCall);
    return () => {
      client.off("toolcall", onToolCall);
    };
  }, [client]);

  // First wake greeting — proves the agent is alive
  useEffect(() => {
    if (!connected) {
      greetedRef.current = false;
      return;
    }
    if (greetedRef.current) return;
    greetedRef.current = true;
    scene()?.announce("JARVIS online");
    try {
      client.send(
        [
          {
            text: "You just came online in the user's AR HUD. Briefly greet them and offer to help. Use announce with a short hello, then speak.",
          },
        ],
        true
      );
    } catch (err) {
      console.warn("[JarvisAgent] greeting send failed:", err);
    }
  }, [connected, client]);

  return null;
}

export default JarvisAgent;
