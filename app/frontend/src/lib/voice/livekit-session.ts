import { EventEmitter } from "eventemitter3";
import {
  Room,
  RoomEvent,
  Track,
  type RemoteTrack,
  type RemoteTrackPublication,
  type RemoteParticipant,
} from "livekit-client";
import type { JarvisToolCall } from "../jarvis-tools";
import type { CreateSessionOpts, VoiceSession } from "./types";

export function createLiveKitSession(opts: CreateSessionOpts): VoiceSession {
  const url = opts.credentials.url?.trim();
  const token = opts.credentials.token?.trim();
  if (!url) throw new Error("LiveKit server URL required");
  if (!token) throw new Error("LiveKit access token required");

  const bus = new EventEmitter();
  let room: Room | null = null;
  const audioEls: HTMLAudioElement[] = [];

  const attachTrack = (track: RemoteTrack) => {
    if (track.kind !== Track.Kind.Audio) return;
    const el = track.attach() as HTMLAudioElement;
    el.autoplay = true;
    el.setAttribute("playsinline", "true");
    document.body.appendChild(el);
    audioEls.push(el);
    el.play().catch(() => {});
  };

  const session: VoiceSession = {
    provider: "livekit",
    inputSampleRate: 48000,
    managesMic: true,
    async connect() {
      room = new Room({
        adaptiveStream: true,
        dynacast: true,
      });

      room.on(
        RoomEvent.TrackSubscribed,
        (
          track: RemoteTrack,
          _pub: RemoteTrackPublication,
          _participant: RemoteParticipant
        ) => {
          attachTrack(track);
        }
      );

      room.on(RoomEvent.DataReceived, (payload, _participant) => {
        try {
          const text = new TextDecoder().decode(payload);
          const msg = JSON.parse(text);
          if (msg?.type === "tool" || msg?.type === "toolcall") {
            const call: JarvisToolCall = {
              id: String(msg.id || `lk-${Date.now()}`),
              name: String(msg.name || ""),
              args: (msg.args || {}) as Record<string, unknown>,
            };
            bus.emit("toolcall", call);
          }
        } catch {
          /* ignore non-JSON */
        }
      });

      room.on(RoomEvent.Disconnected, () => bus.emit("close"));
      room.on(RoomEvent.Connected, () => bus.emit("open"));

      await room.connect(url, token);
      await room.localParticipant.setMicrophoneEnabled(true);

      // Attach already-subscribed remote audio
      for (const p of room.remoteParticipants.values()) {
        for (const pub of p.trackPublications.values()) {
          if (pub.track) attachTrack(pub.track as RemoteTrack);
        }
      }

      bus.emit("open");
    },
    async disconnect() {
      for (const el of audioEls) {
        try {
          el.remove();
        } catch {
          /* ignore */
        }
      }
      audioEls.length = 0;
      try {
        await room?.disconnect();
      } catch {
        /* ignore */
      }
      room = null;
      bus.emit("close");
    },
    sendPcmBase64() {
      /* LiveKit owns mic */
    },
    sendText(text: string) {
      const data = new TextEncoder().encode(
        JSON.stringify({ type: "user_text", text })
      );
      room?.localParticipant.publishData(data, { reliable: true });
    },
    async sendToolResult(callId, name, result) {
      const data = new TextEncoder().encode(
        JSON.stringify({
          type: "tool_result",
          id: callId,
          name,
          result,
        })
      );
      await room?.localParticipant.publishData(data, { reliable: true });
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
