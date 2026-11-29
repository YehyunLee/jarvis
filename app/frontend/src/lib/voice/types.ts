import type { VoiceCredentials, VoiceProviderId } from "../voice-providers";
import type { JarvisToolCall } from "../jarvis-tools";

export type VoiceSessionEvents = {
  open: () => void;
  close: () => void;
  error: (err: Error) => void;
  /** PCM16 mono playback chunk */
  audio: (pcm: ArrayBuffer, sampleRate: number) => void;
  toolcall: (call: JarvisToolCall) => void;
  volume: (v: number) => void;
  /** Voice activity score 0–1 when the provider exposes it */
  vad: (score: number) => void;
};

export type VoiceSession = {
  readonly provider: VoiceProviderId;
  /** Mic sample rate the session expects when managesMic is false */
  readonly inputSampleRate: number;
  /** If true, StatusOrb must NOT open a second mic */
  readonly managesMic: boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Push mic PCM16 base64 when managesMic is false */
  sendPcmBase64(data: string): void;
  sendText?(text: string): void;
  sendToolResult?(callId: string, name: string, result: unknown): void;
  on<K extends keyof VoiceSessionEvents>(
    event: K,
    handler: VoiceSessionEvents[K]
  ): void;
  off<K extends keyof VoiceSessionEvents>(
    event: K,
    handler: VoiceSessionEvents[K]
  ): void;
};

export type CreateSessionOpts = {
  credentials: VoiceCredentials;
};
