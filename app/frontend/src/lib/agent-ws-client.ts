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

/** Written by the backend visual cortex; the display only forwards it */
export type VisionContext = {
  type: "vision_context";
  event: "arrive" | "leave" | "memory" | "snapshot";
  text: string;
  at: number;
};

/** A turn the backend's router decided is for Mekkana (everything else is archived) */
export type UserTurn = {
  type: "user_turn";
  text: string;
  speaker?: string | null;
  why?: string;
};

/** A background task (kernel process) finished — its result for the conversation */
export type TaskResult = { type: "task_result"; pid: number; program: string; title: string; ok: boolean; text: string };
/** Background task progress (for the HUD log; never spoken) */
export type TaskEvent = { type: "task_event"; pid: number; program: string; state: string; title?: string; note?: string };

/** Backend-owned screen state (snake_case, as stored by the backend) */
export type SiteSnapshot = {
  hud: Record<string, boolean>;
  ui: {
    page: string;
    rail_open: boolean;
    panels: Record<string, { x: number; y: number }>;
    orb: { x: number; y: number } | null;
    caption: { text: string; visible: boolean; at: number };
    widget: {
      visible: boolean;
      intent?: string;
      title?: string;
      html?: string;
      speech?: string;
      primary_label?: string;
      primary_value?: string;
      primary_pct?: number;
      height?: number;
    };
    settings: { layout_mode: string; text_scale: number };
    rev: number;
  };
};
type SiteListener = (site: SiteSnapshot) => void;
export type TextReply = { ok: boolean; text: string; error?: string };

export class AgentWSClient {
  private ws: WebSocket | null = null;
  private url: string;
  private reconnectAttempts = 0;
  private siteListeners = new Set<SiteListener>();
  private textTurns = new Map<string, (r: TextReply) => void>();
  private visionListeners = new Set<(ctx: VisionContext) => void>();
  private userTurnListeners = new Set<(turn: UserTurn) => void>();
  private taskResultListeners = new Set<(r: TaskResult) => void>();
  private taskEventListeners = new Set<(e: TaskEvent) => void>();
  private site: SiteSnapshot | null = null;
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
        this.closedByUser = false;
        const socket = new WebSocket(this.url);
        this.ws = socket;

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
          this.send({ type: "get_site" });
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
          // A replaced / deliberately closed socket must not spawn a reconnect
          if (this.ws !== socket && this.ws !== null) return;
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

    if (message.type === "vision_context" && typeof message.text === "string") {
      const ctx = message as VisionContext;
      for (const listener of this.visionListeners) listener(ctx);
      return;
    }

    if (message.type === "task_result" && typeof message.text === "string") {
      for (const listener of this.taskResultListeners) listener(message as TaskResult);
      return;
    }
    if (message.type === "task_event") {
      for (const listener of this.taskEventListeners) listener(message as TaskEvent);
      return;
    }

    if (message.type === "user_turn" && typeof message.text === "string") {
      for (const listener of this.userTurnListeners) listener(message as UserTurn);
      return;
    }

    if (message.type === "text_reply" && typeof message.id === "string") {
      const pending = this.textTurns.get(message.id);
      if (pending) {
        this.textTurns.delete(message.id);
        pending({ ok: !!message.ok, text: typeof message.text === "string" ? message.text : "", error: message.error });
      }
      return;
    }

    if (message.type === "site_state" && message.ui && message.hud) {
      this.site = { hud: message.hud, ui: message.ui };
      for (const listener of this.siteListeners) listener(this.site);
      return;
    }

    if (message.type === "world_state" && message.state) {
      this.worldState = message.state as WorldStateSnapshot;
      for (const listener of this.worldListeners) {
        listener(this.worldState);
      }
    }
  }

  /** Backend screen state — the display renders exactly this */
  onSite(listener: SiteListener): () => void {
    this.siteListeners.add(listener);
    if (this.site) listener(this.site);
    return () => {
      this.siteListeners.delete(listener);
    };
  }

  /** Visual cortex: the backend's words about who/what the camera sees */
  onVisionContext(listener: (ctx: VisionContext) => void): () => void {
    this.visionListeners.add(listener);
    return () => {
      this.visionListeners.delete(listener);
    };
  }

  /** Kernel: a background task finished (deliver to the agent, then ackTask) */
  onTaskResult(listener: (r: TaskResult) => void): () => void {
    this.taskResultListeners.add(listener);
    return () => {
      this.taskResultListeners.delete(listener);
    };
  }

  /** Kernel: background task progress (HUD log) */
  onTaskEvent(listener: (e: TaskEvent) => void): () => void {
    this.taskEventListeners.add(listener);
    return () => {
      this.taskEventListeners.delete(listener);
    };
  }

  /** Tell the kernel the result reached the agent (it reaps the process) */
  ackTask(pid: number) {
    this.send({ type: "task_ack", pid });
  }

  /** Turn router: what was said to Mekkana (the only way speech reaches a provider) */
  onUserTurn(listener: (turn: UserTurn) => void): () => void {
    this.userTurnListeners.add(listener);
    return () => {
      this.userTurnListeners.delete(listener);
    };
  }

  /** Ask the backend for "who is in view right now" (arrives as vision_context) */
  requestVisionContext() {
    this.send({ type: "get_vision_context" });
  }

  getSite(): SiteSnapshot | null {
    return this.site;
  }

  /** Ask the backend to change the screen (user click / drag / key) */
  /**
   * Text channel: one typed turn, answered by the backend's text LLM (no voice
   * session needed). history = earlier chat lines, oldest first.
   */
  textTurn(text: string, history: { role: "user" | "assistant"; text: string }[] = []): Promise<TextReply> {
    const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.textTurns.delete(id)) resolve({ ok: false, text: "", error: "No reply — is the backend running?" });
      }, 150000);
      this.textTurns.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.send({ type: "text_turn", id, text, history });
    });
  }

  sendUiPatch(patch: Record<string, unknown>) {
    this.send({ type: "ui_patch", patch });
  }

  /** Report what the display senses — stored by the backend for agents */
  sendTelemetry(data: Record<string, unknown>) {
    this.send({ type: "telemetry", data });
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

  private closedByUser = false;

  disconnect() {
    this.closedByUser = true;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  /** Thin display: never give up on the backend — back off up to 10s */
  private attemptReconnect() {
    if (this.closedByUser) return;
    this.reconnectAttempts++;
    const delay = Math.min(10000, Math.pow(2, this.reconnectAttempts) * 500);
    console.log(`[AgentWSClient] Reconnecting in ${delay}ms...`);
    setTimeout(() => {
      this.connect().catch(() => {});
    }, delay);
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }
}

export const agentWSClient = new AgentWSClient();
