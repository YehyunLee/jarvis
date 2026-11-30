/**
 * The phone's ONE connection to the brain on the home Mac (another device, so the
 * only network hop — use the Mac's Tailscale address and it's encrypted end to end).
 * Everything the HUD does and every task-browser command rides on it.
 */

export type LinkStatus = "connecting" | "online" | "offline" | "refused";

type HttpResult = { status: number; headers: Record<string, string | string[]>; body: string; text?: string };
type SocketHandler = {
  onOpen: (protocol: string) => void;
  onMessage: (data: string, binary: boolean) => void; // binary data stays base64
  onClose: (code: number, reason: string) => void;
};
export type TabCall = { id: number; op: string; args: Record<string, unknown> };

export class BrainLink {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private calls = new Map<number, { resolve: (r: HttpResult) => void; reject: (e: Error) => void }>();
  private sockets = new Map<number, SocketHandler>();
  private retry = 0;
  private stopped = false;

  constructor(
    private host: string, // "100.x.y.z:7443"
    private code: string,
    private device: string,
    private onStatus: (s: LinkStatus) => void,
    private onTabCall: (c: TabCall) => void
  ) {}

  connect() {
    this.stopped = false;
    this.onStatus("connecting");
    const ws = new WebSocket(`ws://${this.host}/link?code=${encodeURIComponent(this.code)}`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ t: "hello", device: this.device, tabs: true }));
      this.onStatus("online");
    };
    ws.onmessage = (ev) => this.onFrame(String(ev.data));
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      for (const [, c] of this.calls) c.reject(new Error("link closed"));
      this.calls.clear();
      for (const [, h] of this.sockets) h.onClose(1006, "link closed");
      this.sockets.clear();
      if (this.stopped) return;
      // a bad pairing code is refused at the handshake; don't hammer the Mac
      const refused = ev.code === 1002 || /401/.test(ev.reason || "");
      this.onStatus(refused ? "refused" : "offline");
      const wait = Math.min(30000, 1000 * 2 ** this.retry++);
      setTimeout(() => !this.stopped && this.connect(), refused ? 30000 : wait);
    };
  }

  close() {
    this.stopped = true;
    this.ws?.close();
  }

  private send(m: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
    else throw new Error("not connected to the Mac");
  }

  private onFrame(raw: string) {
    let m: any;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.t === "http_res") {
      const c = this.calls.get(m.id);
      if (!c) return;
      this.calls.delete(m.id);
      c.resolve({ status: m.status, headers: m.headers || {}, body: m.body || "", text: m.text });
    } else if (m.t === "ws_open_ok") this.sockets.get(m.id)?.onOpen(m.protocol || "");
    else if (m.t === "ws_msg") this.sockets.get(m.id)?.onMessage(m.data, !!m.binary);
    else if (m.t === "ws_closed") {
      const h = this.sockets.get(m.id);
      this.sockets.delete(m.id);
      h?.onClose(m.code || 1000, m.reason || "");
    } else if (m.t === "tab_call") this.onTabCall({ id: m.id, op: m.op, args: m.args || {} });
  }

  /** One HTTP-style request into the backend (body base64). asText → utf-8 text back */
  http(method: string, path: string, headers: Record<string, string> = {}, body: string | null = null, asText = false): Promise<HttpResult> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      try {
        this.send({ t: "http", id, method, path, headers, body, as: asText ? "text" : undefined });
      } catch (e) {
        this.calls.delete(id);
        reject(e as Error);
      }
    });
  }

  socketOpen(path: string, protocols: string[], h: SocketHandler): number {
    const id = this.nextId++;
    this.sockets.set(id, h);
    try {
      this.send({ t: "ws_open", id, path, protocols });
    } catch {
      this.sockets.delete(id);
      setTimeout(() => h.onClose(1006, "not connected"), 0);
    }
    return id;
  }

  socketSend(id: number, data: string, binary: boolean) {
    try {
      this.send({ t: "ws_send", id, data, binary });
    } catch {}
  }

  socketClose(id: number) {
    try {
      this.send({ t: "ws_close", id });
    } catch {}
    this.sockets.delete(id);
  }

  tabReply(id: number, ok: boolean, result?: unknown, error?: string) {
    try {
      this.send({ t: "tab_reply", id, ok, result, error });
    } catch {}
  }
}
