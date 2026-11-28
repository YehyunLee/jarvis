/**
 * Unified voice agent — Gemini / OpenAI / ElevenLabs / LiveKit.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import { AudioStreamer } from "../lib/audio-streamer";
import { audioContext } from "../lib/utils";
import VolMeterWorket from "../lib/worklets/vol-meter";
import {
  announceOnline,
  executeJarvisTool,
  type JarvisToolCall,
} from "../lib/jarvis-tools";
import { createVoiceSession } from "../lib/voice/create-session";
import type { VoiceSession } from "../lib/voice/types";
import type { VoiceCredentials, VoiceProviderId } from "../lib/voice-providers";

export type VoiceAgentContextValue = {
  provider: VoiceProviderId;
  connected: boolean;
  connecting: boolean;
  volume: number;
  managesMic: boolean;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  /** For StatusOrb mic path when session does not own the mic */
  sendPcmBase64: (data: string) => void;
};

const VoiceAgentContext = createContext<VoiceAgentContextValue | undefined>(
  undefined
);

export type VoiceAgentProviderProps = {
  provider: VoiceProviderId;
  credentials: VoiceCredentials;
  children: ReactNode;
};

export const VoiceAgentProvider: FC<VoiceAgentProviderProps> = ({
  provider,
  credentials,
  children,
}) => {
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [volume, setVolume] = useState(0);
  const sessionRef = useRef<VoiceSession | null>(null);
  const streamerRef = useRef<AudioStreamer | null>(null);
  const greetedRef = useRef(false);

  // Audio out
  useEffect(() => {
    let cancelled = false;
    audioContext({ id: "voice-out" }).then((ctx) => {
      if (cancelled) return;
      const streamer = new AudioStreamer(ctx);
      streamerRef.current = streamer;
      streamer
        .addWorklet("vumeter-voice-out", VolMeterWorket, (ev: any) => {
          setVolume(ev.data.volume);
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
      streamerRef.current?.stop();
      streamerRef.current = null;
    };
  }, []);

  const tearDownSession = useCallback(async () => {
    const s = sessionRef.current;
    sessionRef.current = null;
    if (s) {
      try {
        await s.disconnect();
      } catch {
        /* ignore */
      }
    }
    streamerRef.current?.stop();
    setConnected(false);
    setConnecting(false);
    greetedRef.current = false;
  }, []);

  const connect = useCallback(async () => {
    await tearDownSession();
    setConnecting(true);
    try {
      const session = createVoiceSession(provider, { credentials });
      sessionRef.current = session;

      const onOpen = () => {
        setConnected(true);
        setConnecting(false);
        if (!greetedRef.current) {
          greetedRef.current = true;
          announceOnline();
          if (provider !== "openai" && provider !== "elevenlabs") {
            session.sendText?.(
              "You just came online in the user's AR HUD. Briefly greet them and offer to help."
            );
          }
        }
      };
      const onClose = () => {
        setConnected(false);
        setConnecting(false);
      };
      const onError = (err: Error) => {
        console.error(`[VoiceAgent:${provider}]`, err);
        setConnecting(false);
      };
      const onAudio = (pcm: ArrayBuffer, _rate: number) => {
        streamerRef.current?.addPCM16(new Uint8Array(pcm));
      };
      const onTool = async (call: JarvisToolCall) => {
        const result = await executeJarvisTool(call);
        session.sendToolResult?.(call.id, call.name, result);
      };
      const onVolume = (v: number) => setVolume(v);

      session.on("open", onOpen);
      session.on("close", onClose);
      session.on("error", onError);
      session.on("audio", onAudio);
      session.on("toolcall", onTool);
      session.on("volume", onVolume);

      await session.connect();
      setConnected(true);
      setConnecting(false);
      if (!greetedRef.current) {
        greetedRef.current = true;
        announceOnline();
      }
    } catch (err) {
      setConnecting(false);
      setConnected(false);
      sessionRef.current = null;
      throw err;
    }
  }, [provider, credentials, tearDownSession]);

  const disconnect = useCallback(async () => {
    await tearDownSession();
  }, [tearDownSession]);

  const sendPcmBase64 = useCallback((data: string) => {
    sessionRef.current?.sendPcmBase64(data);
  }, []);

  const managesMic = useMemo(() => {
    // Known without instantiating
    return provider === "elevenlabs" || provider === "livekit";
  }, [provider]);

  const value = useMemo(
    () => ({
      provider,
      connected,
      connecting,
      volume,
      managesMic,
      connect,
      disconnect,
      sendPcmBase64,
    }),
    [
      provider,
      connected,
      connecting,
      volume,
      managesMic,
      connect,
      disconnect,
      sendPcmBase64,
    ]
  );

  return (
    <VoiceAgentContext.Provider value={value}>
      {children}
    </VoiceAgentContext.Provider>
  );
};

export function useVoiceAgent() {
  const ctx = useContext(VoiceAgentContext);
  if (!ctx) throw new Error("useVoiceAgent must be used within VoiceAgentProvider");
  return ctx;
}
