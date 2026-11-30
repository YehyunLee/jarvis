/**
 * Inside the Mekkana desktop app there is no backend port: the page is served on
 * mekkana://app and its requests are answered over a private channel. fetch()
 * already works that way; WebSockets can't be intercepted by the browser, so this
 * swaps in a WebSocket that relays same-app sockets (/ws, /vision/ws, /voice/…)
 * through the desktop bridge. Anything else (e.g. a cloud voice API) is untouched.
 * In a normal browser this does nothing.
 */

type Bridge = {
  internal: true;
  ws: {
    open(
      path: string,
      protocols: string[],
      h: {
        onOpen: (protocol: string) => void;
        onMessage: (data: string | Uint8Array, binary: boolean) => void;
        onClose: (code: number, reason: string) => void;
        onError: (message: string) => void;
      }
    ): number;
    send(id: number, data: string | Uint8Array, binary: boolean): void;
    close(id: number, code?: number, reason?: string): void;
  };
};

declare global {
  interface Window {
    mekkanaDesktop?: Bridge;
  }
}

const bridge = typeof window !== "undefined" ? window.mekkanaDesktop : undefined;
const NativeWebSocket = typeof window !== "undefined" ? window.WebSocket : undefined;

class DesktopWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readyState = 0;
  protocol = "";
  extensions = "";
  bufferedAmount = 0;
  binaryType: BinaryType = "blob";
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onclose: ((ev: CloseEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;

  private id: number;
  private sendChain: Promise<void> = Promise.resolve(); // keeps Blob sends in order

  constructor(url: string, protocols?: string | string[]) {
    super();
    this.url = url;
    const u = new URL(url, window.location.href);
    const list = protocols == null ? [] : Array.isArray(protocols) ? protocols : [protocols];
    this.id = bridge!.ws.open(u.pathname + u.search, list, {
      onOpen: (protocol) => {
        this.readyState = 1;
        this.protocol = protocol;
        this.fire("open", new Event("open"));
      },
      onMessage: (data, binary) => {
        let payload: unknown = data;
        if (binary) {
          const bytes = data as Uint8Array;
          const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          payload = this.binaryType === "arraybuffer" ? ab : new Blob([ab]);
        }
        this.fire("message", new MessageEvent("message", { data: payload }));
      },
      onError: () => this.fire("error", new Event("error")),
      onClose: (code, reason) => {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.fire("close", new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
      },
    });
  }

  private fire(type: "open" | "message" | "close" | "error", ev: Event) {
    const handler = (this as any)[`on${type}`];
    if (typeof handler === "function") handler.call(this, ev);
    this.dispatchEvent(ev);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (this.readyState !== 1) {
      if (this.readyState === 0) throw new DOMException("WebSocket is not open", "InvalidStateError");
      return;
    }
    this.sendChain = this.sendChain.then(async () => {
      if (typeof data === "string") return bridge!.ws.send(this.id, data, false);
      let bytes: Uint8Array;
      if (data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
      else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      else bytes = new Uint8Array(data as ArrayBuffer);
      bridge!.ws.send(this.id, bytes, true);
    });
  }

  close(code?: number, reason?: string) {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    bridge!.ws.close(this.id, code, reason);
  }
}

if (bridge?.internal && NativeWebSocket) {
  const Native = NativeWebSocket;
  const Shim = function (this: unknown, url: string | URL, protocols?: string | string[]) {
    const u = new URL(String(url), window.location.href);
    if (u.host === window.location.host) return new DesktopWebSocket(u.href, protocols);
    return new Native(url, protocols);
  } as unknown as typeof WebSocket;
  Object.assign(Shim, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  (Shim as any).prototype = Native.prototype;
  window.WebSocket = Shim;
}

export {};
