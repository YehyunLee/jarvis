import { EventEmitter } from "eventemitter3";
import { Conversation } from "@elevenlabs/client";
import { buildElevenLabsClientTools } from "../jarvis-tools";
import {
  agentCaptionTag,
  getAgentElevenLabsId,
  getAgentSystemPrompt,
  getAgentVoiceId,
} from "../agent-soul";
import {
  clearSpeechCaption,
  hudAgentLog,
  hudToneLog,
  hudVoiceLog,
  setSpeechCaption,
} from "../hud-bus";
import { getWakeGreeting } from "./wake-greeting";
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

function classifyTone(vadScore: number, mode: string): string {
  if (mode === "speaking") {
    if (vadScore > 0.75) return "ASSERTIVE";
    if (vadScore > 0.45) return "ENGAGED";
    return "CALM";
  }
  if (vadScore > 0.55) return "EMPHATIC";
  if (vadScore > 0.25) return "ATTENTIVE";
  return "QUIET";
}

export function createElevenLabsSession(opts: CreateSessionOpts): VoiceSession {
  const apiKey = opts.credentials.apiKey?.trim();
  const agentId =
    opts.credentials.agentId?.trim() || getAgentElevenLabsId() || "";
  if (!apiKey) throw new Error("ElevenLabs API key required");
  if (!agentId) throw new Error("ElevenLabs Agent ID required (soul JSON or credentials)");

  const bus = new EventEmitter();
  let conversation: Awaited<ReturnType<typeof Conversation.startSession>> | null =
    null;
  let lastMode = "listening";
  let lastTone = "";
  let lastVadLog = 0;

  const session: VoiceSession = {
    provider: "elevenlabs",
    inputSampleRate: 16000,
    managesMic: true,
    async connect() {
      await navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
        stream.getTracks().forEach((t) => t.stop());
      });

      hudAgentLog("ELEVENLABS · SIGNING", "sys");
      const signedUrl = await fetchSignedUrl(apiKey, agentId);
      hudAgentLog("ELEVENLABS · CONNECTING", "sys");

      const voiceId = getAgentVoiceId();
      // How to sound this session — decided by the backend (time, who's here, mood)
      const profile = await fetch("/voice/profile")
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      const tts = profile?.tts as { speed?: number; stability?: number; similarity_boost?: number } | undefined;
      if (profile?.why?.length) hudAgentLog(`VOICE · ${profile.why.join(" · ")}`, "sys");
      conversation = await Conversation.startSession({
        signedUrl,
        connectionType: "websocket",
        clientTools: buildElevenLabsClientTools(),
        overrides: {
          tts: {
            ...(voiceId ? { voiceId } : {}),
            ...(tts?.speed != null ? { speed: tts.speed } : {}),
            ...(tts?.stability != null ? { stability: tts.stability } : {}),
            ...(tts?.similarity_boost != null ? { similarityBoost: tts.similarity_boost } : {}),
          },
          agent: {
            prompt: { prompt: getAgentSystemPrompt(undefined, "elevenlabs") },
            firstMessage: getWakeGreeting(),
          },
        },
        onConnect: () => {
          hudAgentLog("ELEVENLABS · LIVE", "sys");
          bus.emit("open");
        },
        onDisconnect: () => {
          hudAgentLog("ELEVENLABS · DOWN", "sys");
          bus.emit("close");
        },
        onError: (message) => {
          hudAgentLog(`ELEVENLABS ERR ${message || "error"}`, "warn");
          bus.emit("error", new Error(message || "ElevenLabs error"));
        },
        onModeChange: ({ mode }) => {
          lastMode = mode;
          bus.emit("speaking", mode === "speaking");
          bus.emit("volume", mode === "speaking" ? 0.35 : 0.08);
          if (mode === "listening") {
            hudToneLog("MODE · LISTENING");
            clearSpeechCaption();
          }
          if (mode === "speaking") hudToneLog("MODE · SPEAKING");
        },
        onVadScore: ({ vadScore }) => {
          bus.emit("vad", vadScore);
          // Don't overwrite speaking-mode volume — silence watchdog uses it
          if (lastMode !== "speaking") {
            bus.emit("volume", Math.max(0.05, vadScore * 0.85));
          }
          const now = Date.now();
          // Tone log only on meaningful state changes — keep AGENT LOG clean
          if (now - lastVadLog < 1800) return;
          const tone = classifyTone(vadScore, lastMode);
          if (tone === lastTone) return;
          lastTone = tone;
          lastVadLog = now;
          hudToneLog(
            `VAD ${vadScore.toFixed(2)} · ${tone}`,
            tone === "ASSERTIVE" || tone === "EMPHATIC" ? "warn" : "info"
          );
        },
        onMessage: ({ message, source }) => {
          const text = (message || "").trim();
          if (!text) return;
          // Voice chat is its own window — never dump into agent log
          if (source === "user") {
            clearSpeechCaption();
            bus.emit("vad", 0.9); // count as user activity for silence sleep
            hudVoiceLog(`YOU · ${text.slice(0, 120)}`);
            bus.emit("transcript", text);
          } else {
            hudVoiceLog(`${agentCaptionTag()} · ${text.slice(0, 160)}`, "sys");
            // Shown while speaking — cleared when the agent goes back to listening
            setSpeechCaption(text, { holdMs: 60000 });
          }
        },
      });
      // ElevenLabs never hears the mic: the backend's turn router sends only
      // the turns meant for Mekkana (sendText); everything else is archived
      // locally and costs nothing.
      conversation.setMicMuted(true);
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
    sendContext(text: string) {
      conversation?.sendContextualUpdate(text);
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
