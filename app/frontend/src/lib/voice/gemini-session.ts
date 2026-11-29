import {
  FunctionDeclaration,
  LiveServerToolCall,
  Modality,
  Type,
} from "@google/genai";
import { EventEmitter } from "eventemitter3";
import { GenAILiveClient } from "../genai-live-client";
import { executeJarvisTool } from "../jarvis-tools";
import { getAgentSystemPrompt } from "../agent-soul";
import type { CreateSessionOpts, VoiceSession } from "./types";

const renderHtmlDecl: FunctionDeclaration = {
  name: "render_html_file",
  description:
    "Display a complete HTML document as a spatial AR panel in front of the user.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      html_file: { type: Type.STRING },
      title: { type: Type.STRING },
      panel: { type: Type.STRING },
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
      mode: { type: Type.STRING },
      radius: { type: Type.NUMBER },
    },
  },
};

const announceDecl: FunctionDeclaration = {
  name: "announce",
  description: "Show a large on-screen announcement.",
  parameters: {
    type: Type.OBJECT,
    properties: { message: { type: Type.STRING } },
    required: ["message"],
  },
};

const clearDecl: FunctionDeclaration = {
  name: "clear_windows",
  description: "Clear all AR panels.",
  parameters: { type: Type.OBJECT, properties: {} },
};

const setHudDecl: FunctionDeclaration = {
  name: "set_hud",
  description:
    "Show or hide HUD chrome. All panels/logs are OFF by default — only enable when the user asks. clear:true hides everything.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      clear: { type: Type.BOOLEAN },
      reticle: { type: Type.BOOLEAN },
      boxes: {
        type: Type.BOOLEAN,
        description: "Show YOLO / face detection boxes on ego cam",
      },
      focus_x: { type: Type.NUMBER },
      focus_y: { type: Type.NUMBER },
      focus_label: { type: Type.STRING },
      minimap: { type: Type.BOOLEAN },
      perception: { type: Type.BOOLEAN },
      acquisition: { type: Type.BOOLEAN },
      biometrics: { type: Type.BOOLEAN },
      gauges: { type: Type.BOOLEAN },
      sensor: { type: Type.BOOLEAN },
      agent_log: { type: Type.BOOLEAN },
      voice_log: { type: Type.BOOLEAN },
      emotion_log: { type: Type.BOOLEAN },
      tone_log: { type: Type.BOOLEAN },
      threat: { type: Type.BOOLEAN },
    },
  },
};

const codeActDecl: FunctionDeclaration = {
  name: "code_act",
  description:
    "Measure real host CPU/memory/system stats and show an AR panel. Use when the user asks for CPU usage, RAM, load, or system stats.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description: 'e.g. "cpu usage", "memory", "system stats"',
      },
    },
    required: ["query"],
  },
};

export function createGeminiSession(opts: CreateSessionOpts): VoiceSession {
  const apiKey = opts.credentials.apiKey?.trim();
  if (!apiKey) throw new Error("Gemini API key required");

  const bus = new EventEmitter();
  const client = new GenAILiveClient({ apiKey });
  let connected = false;

  const onOpen = () => {
    connected = true;
    bus.emit("open");
  };
  const onClose = () => {
    connected = false;
    bus.emit("close");
  };
  const onError = (e: ErrorEvent) =>
    bus.emit("error", new Error(e.message || "Gemini error"));
  const onAudio = (data: ArrayBuffer) => bus.emit("audio", data, 24000);
  const onTool = async (toolCall: LiveServerToolCall) => {
    const fcs = toolCall.functionCalls || [];
    if (!fcs.length) return;
    // Gemini expects one batched tool response for the whole call
    const functionResponses = [];
    for (const fc of fcs) {
      const result = await executeJarvisTool({
        id: fc.id || `g-${Date.now()}`,
        name: fc.name || "",
        args: (fc.args || {}) as Record<string, unknown>,
      });
      functionResponses.push({
        id: fc.id,
        name: fc.name,
        response: { output: result },
      });
    }
    client.sendToolResponse({ functionResponses });
  };

  client.on("open", onOpen);
  client.on("close", onClose);
  client.on("error", onError);
  client.on("audio", onAudio);
  client.on("toolcall", onTool);

  const session: VoiceSession = {
    provider: "gemini",
    inputSampleRate: 16000,
    managesMic: false,
    async connect() {
      client.disconnect();
      const ok = await client.connect("models/gemini-2.0-flash-exp", {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
        } as any,
        systemInstruction: {
          parts: [{ text: getAgentSystemPrompt() }],
        },
        tools: [
          { googleSearch: {} },
          {
            functionDeclarations: [
              renderHtmlDecl,
              layoutDecl,
              announceDecl,
              clearDecl,
              setHudDecl,
              codeActDecl,
            ],
          },
        ],
      });
      if (!ok && client.status !== "connected") {
        throw new Error("Gemini Live failed to connect");
      }
      connected = true;
      bus.emit("open");
    },
    async disconnect() {
      client.disconnect();
      connected = false;
      bus.emit("close");
    },
    sendPcmBase64(data: string) {
      if (!connected) return;
      client.sendRealtimeInput([
        { mimeType: "audio/pcm;rate=16000", data },
      ]);
    },
    sendText(text: string) {
      client.send([{ text }], true);
    },
    on(event, handler) {
      bus.on(event, handler as any);
    },
    off(event, handler) {
      bus.off(event, handler as any);
    },
  };

  return session;
}
