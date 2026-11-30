/**
 * Real-time socket to the Jetson edge vision daemon (Mac-sim or Nano).
 * Proxied as /vision/ws → backend (:3001), which labels faces and forwards
 * frames to the Python model service (:8010).
 */

export type EdgeFocus = {
  label: string;
  /** Gallery name or stable Face-<uid> until named */
  identity?: string;
  category?: string;
  track_id?: number;
  /** Persistent unknown-face id from the edge registry */
  face_uid?: string;
  score: number;
  cx: number;
  cy: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
};

export type EdgeFocusMsg = {
  type: "focus";
  focus: EdgeFocus | null;
  detections?: EdgeFocus[];
  latency_ms?: number;
  platform?: string;
  t?: number;
  frames?: number;
};

export type EdgeReadyMsg = {
  type: "ready";
  platform: string;
  model: string;
  service?: string;
};

type EdgeHandler = {
  onReady?: (msg: EdgeReadyMsg) => void;
  onFocus?: (msg: EdgeFocusMsg) => void;
  onStatus?: (status: "connecting" | "open" | "closed" | "error") => void;
};

function visionWsUrl() {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  // Allow override for a real Jetson on the LAN
  const override = import.meta.env.VITE_JETSON_VISION_WS as string | undefined;
  if (override) return override;
  return `${proto}//${window.location.host}/vision/ws`;
}

export class JetsonVisionSocket {
  private ws: WebSocket | null = null;
  private handlers: EdgeHandler;
  private closed = false;
  private inflight = false;
  private reconnectTimer: number | null = null;
  private platform = "unknown";

  constructor(handlers: EdgeHandler = {}) {
    this.handlers = handlers;
  }

  get edgePlatform() {
    return this.platform;
  }

  get isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** True while waiting on an inference result — drop frames instead of queueing */
  get busy() {
    return this.inflight;
  }

  connect() {
    this.closed = false;
    this.handlers.onStatus?.("connecting");
    const url = visionWsUrl();
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      this.handlers.onStatus?.("open");
      ws.send(
        JSON.stringify({
          type: "hello",
          device: "hud",
          client: "jarvis-frontend",
        })
      );
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === "ready") {
        this.platform = String(msg.platform || "unknown");
        this.handlers.onReady?.(msg as EdgeReadyMsg);
        return;
      }
      if (msg.type === "focus") {
        this.inflight = false;
        this.handlers.onFocus?.(msg as EdgeFocusMsg);
        return;
      }
      if (msg.type === "pong") return;
      if (msg.type === "error") {
        this.inflight = false;
        console.warn("[jetson-vision]", msg.error);
      }
    };

    ws.onerror = () => {
      this.inflight = false;
      this.handlers.onStatus?.("error");
    };

    ws.onclose = () => {
      this.inflight = false;
      this.ws = null;
      this.handlers.onStatus?.("closed");
      if (!this.closed) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 1500);
      }
    };
  }

  /** Send a JPEG frame (binary) for realtime inference */
  sendJpeg(buf: ArrayBuffer, t = Date.now()) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (this.inflight) return false;
    this.inflight = true;
    // Prefix 8-byte little-endian timestamp then JPEG — daemon currently
    // treats whole binary as JPEG. Keep pure JPEG for simplicity.
    void t;
    this.ws.send(buf);
    // Safety: if no reply, clear busy
    window.setTimeout(() => {
      if (this.inflight) this.inflight = false;
    }, 2500);
    return true;
  }

  disconnect() {
    this.closed = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }
}
