import { EventEmitter } from "eventemitter3";
import { Conversation } from "@elevenlabs/client";
import { buildElevenLabsClientTools, JARVIS_SYSTEM_PROMPT } from "../jarvis-tools";
import type { CreateSessionOpts, VoiceSession } from "./types";

async function fetchSignedUrl(apiKey: string, agentId: string): Promise<string> {
  const res = await fetch("/voice/elevenlabs/signed-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey, agentId }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `ElevenLabs signed URL failed (${res.status})`);
  }
  const data = await res.json();
  if (!data.signed_url) throw new Error("No signed_url from backend");
  return data.signed_url as string;
}

export function createElevenLabsSession(opts: CreateSessionOpts): VoiceSession {
  const apiKey = opts.credentials.apiKey?.trim();
  const agentId = opts.credentials.agentId?.trim();
  if (!apiKey) throw new Error("ElevenLabs API key required");
  if (!agentId) throw new Error("ElevenLabs Agent ID required");

  const bus = new EventEmitter();
  let conversation: Awaited<ReturnType<typeof Conversation.startSession>> | null =
    null;

  const session: VoiceSession = {
    provider: "elevenlabs",
    inputSampleRate: 16000,
    managesMic: true,
    async connect() {
      const signedUrl = await fetchSignedUrl(apiKey, agentId);
      conversation = await Conversation.startSession({
        signedUrl,
        connectionType: "websocket",
        clientTools: buildElevenLabsClientTools(),
        overrides: {
          agent: {
            prompt: { prompt: JARVIS_SYSTEM_PROMPT },
            firstMessage:
              "JARVIS online. How can I help you in the AR HUD?",
          },
        },
        onConnect: () => bus.emit("open"),
        onDisconnect: () => bus.emit("close"),
        onError: (message) => bus.emit("error", new Error(message || "ElevenLabs error")),
        onModeChange: ({ mode }) => {
          bus.emit("volume", mode === "speaking" ? 0.35 : 0.08);
        },
      });
      bus.emit("open");
    },
    async disconnect() {
      try {
        await conversation?.endSession();
      } catch {
        /* ignore */
      }
      conversation = null;
      bus.emit("close");
    },
    sendPcmBase64() {
      /* SDK owns mic */
    },
    sendText(text: string) {
      conversation?.sendUserMessage(text);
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
