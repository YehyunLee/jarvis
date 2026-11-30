import type { VoiceProviderId } from "../voice-providers";
import { createGeminiSession } from "./gemini-session";
import { createOpenAISession } from "./openai-session";
import { createElevenLabsSession } from "./elevenlabs-session";
import { createLiveKitSession } from "./livekit-session";
import type { CreateSessionOpts, VoiceSession } from "./types";

export function createVoiceSession(
  provider: VoiceProviderId,
  opts: CreateSessionOpts
): VoiceSession {
  switch (provider) {
    case "gemini":
      return createGeminiSession(opts);
    case "openai":
      return createOpenAISession(opts);
    case "elevenlabs":
      return createElevenLabsSession(opts);
    case "livekit":
      return createLiveKitSession(opts);
    default:
      throw new Error(`Unknown voice provider: ${provider}`);
  }
}
