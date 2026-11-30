/**
 * Virtual connections from this app to the backend — no port.
 *
 * Each connection is a Duplex whose bytes travel over the private IPC channel the
 * backend was forked with; on the other side the backend hands its end straight to
 * its normal HTTP server (desktop-bridge.js serveInternally). So every request and
 * WebSocket the HUD makes is real HTTP — just never on the network.
 *
 *   fetchInternal(request)        → Response    (used by the mekkana:// scheme)
 *   openSocket(path, protocols)   → ws client   (relayed to the HUD's WebSockets)
 */

const http = require("http");
const { Duplex } = require("stream");
const WebSocket = require("ws");

let backend = null; // the forked backend (ChildProcess with an IPC channel)
let nextCid = 1;
const conns = new Map(); // cid → Duplex (our end)

function attach(child) {
  backend = child;
  child.on("message", (msg) => {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("tunnel:")) return;
    const s = conns.get(msg.cid);
    if (!s) return;
    if (msg.type === "tunnel:data") s.push(Buffer.from(msg.data, "base64"));
    else if (msg.type === "tunnel:end") {
      conns.delete(msg.cid);
      s.push(null);
    }
  });
  child.on("exit", () => {
    for (const [, s] of conns) s.destroy(new Error("backend restarted"));
    conns.clear();
    if (backend === child) backend = null;
  });
}

const ready = () => !!backend?.connected;

function connection() {
  if (!ready()) throw new Error("backend isn't running");
  const cid = nextCid++;
  const child = backend;
  const sock = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      if (child.connected) child.send({ type: "tunnel:data", cid, data: Buffer.from(chunk).toString("base64") });
      cb();
    },
    final(cb) {
      if (child.connected) child.send({ type: "tunnel:end", cid });
      cb();
    },
    destroy(err, cb) {
      if (conns.delete(cid) && child.connected) child.send({ type: "tunnel:end", cid });
      cb(err);
    },
  });
  sock.setTimeout = () => sock;
  sock.setNoDelay = () => sock;
  sock.setKeepAlive = () => sock;
  sock.ref = sock.unref = () => sock;
  conns.set(cid, sock);
  child.send({ type: "tunnel:open", cid });
  return sock;
}

/** A web Request (from protocol.handle) → the backend's HTTP server → a web Response */
async function fetchInternal(request) {
  const u = new URL(request.url);
  const body = ["GET", "HEAD"].includes(request.method) ? null : Buffer.from(await request.arrayBuffer());
  const headers = Object.fromEntries(request.headers);
  headers.host = "app";
  if (body) headers["content-length"] = String(body.length);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { method: request.method, path: u.pathname + u.search, headers, createConnection: connection },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (["connection", "transfer-encoding", "keep-alive"].includes(k)) continue;
            for (const one of [].concat(v)) h.append(k, one);
          }
          const status = res.statusCode || 200;
          resolve(new Response([101, 204, 304].includes(status) || request.method === "HEAD" ? null : Buffer.concat(chunks), { status, headers: h }));
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end(body || undefined);
  });
}

/** status code of a GET over a virtual connection (readiness checks) */
function ping(p = "/health") {
  return new Promise((resolve, reject) => {
    const req = http.request({ method: "GET", path: p, headers: { host: "app" }, createConnection: connection }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.setTimeout?.(3000, () => req.destroy(new Error("timeout")));
    req.end();
  });
}

/** A WebSocket to the backend over a virtual connection */
function openSocket(path, protocols) {
  return new WebSocket(`ws://app${path}`, protocols && protocols.length ? protocols : undefined, { createConnection: connection, perMessageDeflate: false });
}

module.exports = { attach, ready, ping, fetchInternal, openSocket };
