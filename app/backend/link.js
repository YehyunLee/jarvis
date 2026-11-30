/**
 * Phone link (opt-in: MEKKANA_LINK=1) — the one connection a paired phone app uses to reach the brain on
 * this Mac. It's another device, so this is the only network hop: a single
 * WebSocket, checked against a pairing code, ideally over Tailscale (encrypted).
 *
 * Inside the backend nothing changes: each request / socket the phone's HUD makes
 * is fed to the normal HTTP server through an in-process virtual connection, the
 * same way the desktop app's are. The phone's task-browser tabs register as a
 * "body" the browser subagents can drive (desktop-bridge.js).
 *
 * Frames (JSON, binary as base64):
 *   phone → Mac   hello {device} · http {id,method,path,headers,body} ·
 *                 ws_open {id,path,protocols} · ws_send {id,data,binary} · ws_close {id} ·
 *                 tab_reply {id,ok,result,error}
 *   Mac → phone   http_res {id,status,headers,body} · ws_open_ok / ws_msg / ws_closed ·
 *                 tab_call {id,op,args}
 */

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Duplex } = require("stream");
const WebSocket = require("ws");

const DATA = path.join(__dirname, "data");
const LINK_FILE = path.join(DATA, "link.json");

/** Two connected in-memory streams: what one writes, the other reads */
function duplexPair() {
  let a, b;
  const mk = () =>
    new Duplex({
      read() {},
      write(chunk, _e, cb) {
        (this === a ? b : a).push(chunk);
        cb();
      },
      final(cb) {
        (this === a ? b : a).push(null);
        cb();
      },
    });
  a = mk();
  b = mk();
  for (const s of [a, b]) {
    Object.assign(s, { remoteAddress: "127.0.0.1", remotePort: 0, encrypted: false });
    s.setTimeout = s.setNoDelay = s.setKeepAlive = s.ref = s.unref = () => s;
  }
  return [a, b];
}

/** A client-side connection straight into our own HTTP server (no port) */
function internalConnection(server) {
  const [client, srv] = duplexPair();
  server.emit("connection", srv);
  return client;
}

function linkConfig() {
  fs.mkdirSync(DATA, { recursive: true });
  try {
    return JSON.parse(fs.readFileSync(LINK_FILE, "utf8"));
  } catch {
    const cfg = { code: crypto.randomBytes(12).toString("hex"), port: 7443 };
    fs.writeFileSync(LINK_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    return cfg;
  }
}

/** Where a phone can reach us: Tailscale (encrypted) first, else the LAN */
function addresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === "IPv4" && !a.internal) out.push(a.address);
  }
  const ts = out.filter((a) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a));
  return { tailscale: ts, lan: out.filter((a) => !ts.includes(a)) };
}

/**
 * @param {http.Server} server  the backend's own HTTP server
 * @param {{ registerBody: Function, unregisterBody: Function }} bodies
 */
function startLink(server, bodies) {
  // off unless asked for (mobile is on hold; the desktop app stays port-free)
  if (process.env.MEKKANA_LINK !== "1") return null;
  const cfg = linkConfig();
  const port = Number(process.env.MEKKANA_LINK_PORT || cfg.port || 7443);
  const wss = new WebSocket.Server({ noServer: true, perMessageDeflate: false });
  const linkServer = http.createServer((_req, res) => (res.writeHead(404), res.end()));

  linkServer.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url, "http://link");
    const code = u.searchParams.get("code") || req.headers["x-mekkana-code"];
    const h = (s) => crypto.createHash("sha256").update(String(s)).digest();
    const ok = u.pathname === "/link" && !!code && crypto.timingSafeEqual(h(code), h(cfg.code));
    if (!ok) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => onPhone(ws, req));
  });

  function onPhone(phone, req) {
    const who = `${req.socket.remoteAddress}`;
    let device = "phone";
    const sockets = new Map(); // id → ws client into our own server
    const tabCalls = new Map(); // id → { resolve, reject, timer }
    let nextCall = 1;
    const send = (m) => phone.readyState === 1 && phone.send(JSON.stringify(m));

    const body = {
      name: () => device,
      call(op, args = {}, timeoutMs = 30000) {
        const id = nextCall++;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => (tabCalls.delete(id), reject(new Error(`phone ${op} timed out`))), timeoutMs);
          tabCalls.set(id, { resolve, reject, timer });
          send({ t: "tab_call", id, op, args });
        });
      },
    };

    phone.on("message", async (raw) => {
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m.t === "hello") {
        device = String(m.device || "phone").slice(0, 40);
        console.log(`[Link] ${device} connected from ${who}`);
        if (m.tabs) bodies.registerBody(body);
      } else if (m.t === "http") {
        const reqBody = m.body ? Buffer.from(m.body, "base64") : null;
        const headers = { ...(m.headers || {}), host: "app" };
        if (reqBody) headers["content-length"] = String(reqBody.length);
        const r = http.request({ method: m.method || "GET", path: m.path, headers, createConnection: () => internalConnection(server) }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            // as: "text" → utf-8 (the phone shell reads HTML / JS / CSS as text)
            send({ t: "http_res", id: m.id, status: res.statusCode, headers: res.headers, ...(m.as === "text" ? { text: buf.toString("utf8") } : { body: buf.toString("base64") }) });
          });
        });
        r.on("error", (e) => send({ t: "http_res", id: m.id, status: 502, headers: {}, body: Buffer.from(String(e.message)).toString("base64") }));
        r.end(reqBody || undefined);
      } else if (m.t === "ws_open") {
        const ws = new WebSocket(`ws://app${m.path}`, m.protocols?.length ? m.protocols : undefined, { createConnection: () => internalConnection(server), perMessageDeflate: false });
        sockets.set(m.id, ws);
        ws.on("open", () => send({ t: "ws_open_ok", id: m.id, protocol: ws.protocol }));
        ws.on("message", (d, bin) => send({ t: "ws_msg", id: m.id, binary: bin, data: bin ? Buffer.from(d).toString("base64") : d.toString() }));
        ws.on("close", (code, reason) => (sockets.delete(m.id), send({ t: "ws_closed", id: m.id, code, reason: reason.toString() })));
        ws.on("error", () => {});
      } else if (m.t === "ws_send") {
        const ws = sockets.get(m.id);
        if (ws?.readyState === 1) ws.send(m.binary ? Buffer.from(m.data, "base64") : m.data, { binary: !!m.binary });
      } else if (m.t === "ws_close") {
        sockets.get(m.id)?.close();
      } else if (m.t === "tab_reply") {
        const c = tabCalls.get(m.id);
        if (!c) return;
        tabCalls.delete(m.id);
        clearTimeout(c.timer);
        m.ok ? c.resolve(m.result) : c.reject(new Error(m.error || "phone call failed"));
      }
    });
    phone.on("close", () => {
      console.log(`[Link] ${device} disconnected`);
      bodies.unregisterBody(body);
      for (const [, ws] of sockets) ws.terminate();
      for (const [, c] of tabCalls) c.reject(new Error("phone disconnected"));
    });
  }

  const { tailscale, lan } = addresses();
  const host = process.env.MEKKANA_LINK_HOST || (tailscale[0] ? tailscale[0] : "0.0.0.0");
  linkServer.listen(port, host, () => {
    const where = tailscale.length ? tailscale.map((a) => `${a}:${port} (Tailscale)`) : lan.map((a) => `${a}:${port} (LAN — use Tailscale for encryption)`);
    console.log(`[Link] phone link on ${where.join(", ") || `${host}:${port}`} — pairing code in backend/data/link.json`);
  });
  linkServer.on("error", (e) => console.log(`[Link] not started: ${e.message}`));
  return { port, addresses: addresses(), code: cfg.code };
}

module.exports = { startLink, internalConnection, linkConfig, addresses };
