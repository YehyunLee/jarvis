/**
 * WebSocket bridge to the backend-owned world.
 * This client is the *user* entity's eyes — not an owner of world state.
 * Vite proxies /ws → :3001
 */

import { toolBuffer, ToolCall, ToolResponse } from "./tool-buffer";

export type WorldStateSnapshot = {
  windows: Array<{
    id: string;
    title?: string;
    position?: { x: number; y: number; z: number };
    created_at?: number;
  }>;
  surfaces: Array<{
    id: string;
    kind?: string;
    is_stale?: boolean;
    position?: { x: number; y: number; z: number };
  }>;
  anchors: Array<{
    window_id: string;
    surface_id?: string | null;
    world_position?: { x: number; y: number; z: number };
  }>;
  session_active: boolean;
  platform: string | null;
  last_updated: number;
  /** Agent-owned HUD chrome toggles */
  hud?: {
    reticle?: boolean;
    boxes?: boolean;
    minimap?: boolean;
    perception?: boolean;
    acquisition?: boolean;
    biometrics?: boolean;
    gauges?: boolean;
    sensor?: boolean;
    agent_log?: boolean;
    voice_log?: boolean;
    emotion_log?: boolean;
    tone_log?: boolean;
    threat?: boolean;
  };
  summary?: {
    windows: number;
    surfaces: number;
    surfaces_active: number;
    anchors: number;
    session_active: boolean;
    platform: string | null;
    hud?: Record<string, boolean>;
    last_updated: number;
  };
};

type WorldListener = (state: WorldStateSnapshot) => void;

export class AgentWSClient {
  private ws: WebSocket | null = null;
  private url: string;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private worldState: WorldStateSnapshot | null = null;
  private worldListeners = new Set<WorldListener>();
  private entityId: string | null = null;

  constructor(url?: string) {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    this.url = url ?? `${proto}//${window.location.host}/ws`;
  }

  getEntityId(): string | null {
    return this.entityId;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.ws = new WebSocket(this.url);

        this.ws.onopen = () => {
          console.log("[WS] Connected as user entity");
          this.reconnectAttempts = 0;
          // Announce: we are a user entity in the world (backend owns state)
          const stored =
            typeof localStorage !== "undefined"
              ? localStorage.getItem("jarvis_user_entity_id")
              : null;
          this.send({
            type: "identify",
            kind: "user",
            id: stored || undefined,
            meta: { client: "frontend-web" },
          });
          this.send({ type: "get_world_state" });
          resolve();
        };

        this.ws.onmessage = (event) => {
          try {
            const message = JSON.parse(event.data);
            this.handleMessage(message);
          } catch (error) {
            console.error("[AgentWSClient] Failed to parse message:", error);
          }
        };

        this.ws.onerror = (error) => {
          console.error("[AgentWSClient] WebSocket error:", error);
          reject(error);
        };

        this.ws.onclose = () => {
          console.log("[AgentWSClient] Disconnected");
          this.attemptReconnect();
        };
      } catch (error) {
        reject(error);
      }
    });
  }

  private handleMessage(message: any) {
    if (message.type === "hello" && message.entity_id) {
      this.entityId = message.entity_id;
      try {
        localStorage.setItem("jarvis_user_entity_id", message.entity_id);
      } catch {
        /* ignore */
      }
      console.log(`[WS] Entity id=${message.entity_id} kind=${message.kind}`);
      return;
    }

    if (message.type === "tool_call") {
      const toolCall: ToolCall = {
        id: message.id,
        name: message.name,
        args: message.args || {},
      };
      console.log("[WS] Tool call (from entity):", message.from_entity, toolCall);
      toolBuffer.pushToolCall(toolCall);
      return;
    }

    if (message.type === "world_state" && message.state) {
      this.worldState = message.state as WorldStateSnapshot;
      for (const listener of this.worldListeners) {
        listener(this.worldState);
      }
    }
  }

  getWorldState(): WorldStateSnapshot | null {
    return this.worldState;
  }

  onWorldState(listener: WorldListener): () => void {
    this.worldListeners.add(listener);
    if (this.worldState) listener(this.worldState);
    return () => {
      this.worldListeners.delete(listener);
    };
  }

  sendToolResponse(response: ToolResponse) {
    this.send({
      type: "tool_response",
      toolCallId: response.toolCallId,
      success: response.success,
      result: response.result,
      error: response.error,
    });
  }

  sendStateUpdate(type: string, data: any) {
    this.send({ type, ...data });
  }

  private send(payload: Record<string, unknown>) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  disconnect() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  private attemptReconnect() {
    if (this.reconnectAttempts < this.maxReconnectAttempts) {
      this.reconnectAttempts++;
      const delay = Math.pow(2, this.reconnectAttempts) * 1000;
      console.log(`[AgentWSClient] Reconnecting in ${delay}ms...`);
      setTimeout(() => {
        this.connect().catch(() => {});
      }, delay);
    } else {
      console.error("[AgentWSClient] Max reconnection attempts reached");
    }
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }
}

export const agentWSClient = new AgentWSClient();
