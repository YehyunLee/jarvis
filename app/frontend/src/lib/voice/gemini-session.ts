import {
  FunctionDeclaration,
  LiveServerToolCall,
  Modality,
  Type,
} from "@google/genai";
import { EventEmitter } from "eventemitter3";
import { GenAILiveClient } from "../genai-live-client";
import { CODE_ACT_DESCRIPTION, executeJarvisTool } from "../jarvis-tools";
import { getAgentSystemPrompt } from "../agent-soul";
import type { CreateSessionOpts, VoiceSession } from "./types";

/** The agent has one tool: code_act (a subagent decides what to do) */
const codeActDecl: FunctionDeclaration = {
  name: "code_act",
  description: CODE_ACT_DESCRIPTION,
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: { type: Type.STRING, description: "what they want, in plain words (who and what it's about)" },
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
          parts: [{ text: getAgentSystemPrompt(undefined, "gemini") }],
        },
        // one tool — web lookups and everything else go through code_act's subagents
        tools: [{ functionDeclarations: [codeActDecl] }],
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
    sendPcmBase64() {
      /* mic goes to the backend's turn router, never straight to Gemini */
    },
    sendText(text: string) {
      client.send([{ text }], true);
    },
    sendContext(text: string) {
      if (!connected) return;
      client.send([{ text }], false); // turnComplete=false → context, not a prompt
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
