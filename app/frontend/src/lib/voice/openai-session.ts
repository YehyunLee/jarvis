import { EventEmitter } from "eventemitter3";
import { OPENAI_JARVIS_TOOLS } from "../jarvis-tools";
import { agentCaptionTag, getAgentSystemPrompt } from "../agent-soul";
import { hudToneLog, hudVoiceLog, setSpeechCaption } from "../hud-bus";
import { getWakeInstruction, wakeAnswerModeActive } from "./wake-greeting";
import type { CreateSessionOpts, VoiceSession } from "./types";

function voiceWsUrl() {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/voice/openai`;
}

export function createOpenAISession(opts: CreateSessionOpts): VoiceSession {
  const apiKey = opts.credentials.apiKey?.trim();
  if (!apiKey) throw new Error("OpenAI API key required");
  const model =
    opts.credentials.model?.trim() || "gpt-4o-realtime-preview";

  const bus = new EventEmitter();
  let ws: WebSocket | null = null;
  let ready = false;
  let liveCaption = "";
  const seenCalls = new Set<string>(); // both function-call events fire for one call
  const emitToolCall = (id: string, name: string, args: Record<string, unknown>) => {
    if (seenCalls.has(id)) return;
    seenCalls.add(id);
    bus.emit("toolcall", { id, name, args });
  };

  const send = (obj: unknown) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };

  const session: VoiceSession = {
    provider: "openai",
    inputSampleRate: 24000,
    managesMic: false,
    async connect() {
      await new Promise<void>((resolve, reject) => {
        ws = new WebSocket(voiceWsUrl());
        const timer = window.setTimeout(() => {
          reject(new Error("OpenAI proxy timeout"));
          try {
            ws?.close();
          } catch {
            /* ignore */
          }
        }, 15000);

        ws.onopen = () => {
          ws!.send(JSON.stringify({ type: "auth", apiKey, model }));
        };

        ws.onerror = () => {
          window.clearTimeout(timer);
          reject(new Error("OpenAI WebSocket failed — is the backend running?"));
        };

        ws.onclose = () => {
          ready = false;
          bus.emit("close");
        };

        ws.onmessage = (ev) => {
          let msg: any;
          try {
            msg = JSON.parse(String(ev.data));
          } catch {
            return;
          }

          if (msg.type === "proxy.error") {
            window.clearTimeout(timer);
            bus.emit("error", new Error(msg.error || "proxy error"));
            reject(new Error(msg.error || "proxy error"));
            return;
          }

          if (msg.type === "proxy.ready") {
            // Woken with a request → no hello; the request comes as the first turn
            const answering = wakeAnswerModeActive();
            // Configure session (support both legacy + nested audio shapes)
            send({
              type: "session.update",
              session: {
                modalities: ["audio", "text"],
                instructions: getAgentSystemPrompt(undefined, "openai"),
                voice: "alloy",
                input_audio_format: "pcm16",
                output_audio_format: "pcm16",
                input_audio_transcription: { model: "whisper-1" },
                // The backend routes turns (sendText); OpenAI never hears the mic,
                // so it can't respond to speech that wasn't for Mekkana.
                turn_detection: null,
                tools: OPENAI_JARVIS_TOOLS,
                tool_choice: "auto",
              },
            });
            ready = true;
            window.clearTimeout(timer);
            bus.emit("open");
            // Siri-style wake acknowledgment
            if (!answering) {
              send({
                type: "response.create",
                response: {
                  modalities: ["audio", "text"],
                  instructions: getWakeInstruction(),
                },
              });
            }
            resolve();
            return;
          }

          if (msg.type === "error") {
            const errMsg =
              msg.error?.message || msg.message || "OpenAI realtime error";
            bus.emit("error", new Error(errMsg));
            return;
          }

          if (
            msg.type === "conversation.item.input_audio_transcription.completed"
          ) {
            const text = String(msg.transcript || "").trim();
            if (text) {
              hudVoiceLog(`YOU · ${text.slice(0, 120)}`);
              bus.emit("transcript", text);
            }
            return;
          }

          if (
            msg.type === "response.audio_transcript.delta" ||
            msg.type === "response.output_audio_transcript.delta"
          ) {
            const chunk = String(msg.delta || "");
            if (chunk) {
              liveCaption = `${liveCaption}${chunk}`.trim();
              // stays up while speaking; VoiceAgentContext clears it when playback ends
              if (liveCaption) setSpeechCaption(liveCaption, { holdMs: 60000 });
            }
            return;
          }

          if (
            msg.type === "response.audio_transcript.done" ||
            msg.type === "response.output_audio_transcript.done"
          ) {
            const text = String(msg.transcript || liveCaption || "").trim();
            liveCaption = "";
            if (text) {
              hudVoiceLog(`${agentCaptionTag()} · ${text.slice(0, 160)}`, "sys");
              setSpeechCaption(text, { holdMs: 60000 });
            }
            return;
          }

          if (
            msg.type === "input_audio_buffer.speech_started"
          ) {
            hudToneLog("MODE · LISTENING");
            return;
          }

          if (msg.type === "output_audio_buffer.started") {
            hudToneLog("MODE · SPEAKING");
            return;
          }

          // Audio deltas (legacy + newer names)
          if (
            msg.type === "response.audio.delta" ||
            msg.type === "response.output_audio.delta"
          ) {
            const b64 = msg.delta as string;
            if (b64) {
              const bin = atob(b64);
              const buf = new ArrayBuffer(bin.length);
              const view = new Uint8Array(buf);
              for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
              bus.emit("audio", buf, 24000);
            }
            return;
          }

          // Function call completed
          if (msg.type === "response.function_call_arguments.done") {
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(msg.arguments || "{}");
            } catch {
              /* ignore */
            }
            emitToolCall(msg.call_id || `oai-${Date.now()}`, msg.name || "", args);
            return;
          }

          // Newer item-based function calls
          if (
            msg.type === "response.output_item.done" &&
            msg.item?.type === "function_call"
          ) {
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(msg.item.arguments || "{}");
            } catch {
              /* ignore */
            }
            emitToolCall(msg.item.call_id || msg.item.id || `oai-${Date.now()}`, msg.item.name || "", args);
          }
        };
      });
    },
    async disconnect() {
      ready = false;
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      ws = null;
      bus.emit("close");
    },
    sendPcmBase64() {
      /* mic goes to the backend's turn router, never straight to OpenAI */
    },
    sendText(text: string) {
      send({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      });
      send({ type: "response.create" });
    },
    sendContext(text: string) {
      if (!ready) return;
      // System note in the conversation — no response.create, so it won't speak
      send({
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
      });
    },
    sendToolResult(callId, _name, result) {
      send({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: JSON.stringify(result ?? { success: true }),
        },
      });
      send({ type: "response.create" });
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
