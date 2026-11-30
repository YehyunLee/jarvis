/**
 * The Python model service as a PRIVATE child process — no port.
 *
 * The backend starts app/vision-yolo/pipe_worker.py itself and talks to it over two
 * inherited pipes (fd 3 → Python, fd 4 ← Python). Only this process can reach it.
 * It restarts with backoff if it dies, and exits with us.
 *
 *   modelFetch(path, {method, headers, body})  → a standard Response (like fetch)
 *   modelSocket(path)                          → a ws-like stream (open / message / close)
 *
 * Set JARVIS_VISION_HTTP (e.g. a Jetson on the LAN) to use a remote model box over
 * HTTP instead — then this module just forwards to fetch / ws.
 */

const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "vision-yolo");
const REMOTE = process.env.JARVIS_VISION_HTTP || null;

let child = null;
let ready = false;
let readyWaiters = [];
let restarts = 0;
let stopping = false;
let nextId = 1;
const calls = new Map(); // id → { resolve, reject, timer }
const sockets = new Map(); // id → PipeSocket

/* ── framing ─────────────────────────────────────────────────────────────── */

function frame(header, body = Buffer.alloc(0)) {
  const h = Buffer.from(JSON.stringify(header));
  const out = Buffer.alloc(8 + h.length + body.length);
  out.writeUInt32BE(h.length, 0);
  h.copy(out, 4);
  out.writeUInt32BE(body.length, 4 + h.length);
  body.copy(out, 8 + h.length);
  return out;
}

function send(header, body) {
  if (!child?.stdio[3]?.writable) throw new Error("model service isn't running");
  child.stdio[3].write(frame(header, body));
}

function parser(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 4) return;
      const hl = buf.readUInt32BE(0);
      if (buf.length < 8 + hl) return;
      const bl = buf.readUInt32BE(4 + hl);
      if (buf.length < 8 + hl + bl) return;
      const header = JSON.parse(buf.subarray(4, 4 + hl).toString());
      const body = buf.subarray(8 + hl, 8 + hl + bl);
      buf = buf.subarray(8 + hl + bl);
      onFrame(header, Buffer.from(body));
    }
  };
}

/* ── the child ───────────────────────────────────────────────────────────── */

function python() {
  const venv = path.join(DIR, ".venv/bin/python");
  return fs.existsSync(venv) ? venv : "python3";
}

function start() {
  if (REMOTE || child || stopping) return;
  const started = Date.now();
  child = spawn(python(), ["-u", path.join(DIR, "pipe_worker.py")], {
    cwd: DIR,
    stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"], // logs go to our output; fd 3/4 are the private pipes
  });
  child.stdio[4].on(
    "data",
    parser((h, body) => {
      if (h.t === "ready") {
        ready = true;
        restarts = 0;
        console.log("[Models] ready (private pipes, no port)");
        for (const w of readyWaiters.splice(0)) w.resolve();
      } else if (h.t === "res") {
        const c = calls.get(h.id);
        if (!c) return;
        calls.delete(h.id);
        clearTimeout(c.timer);
        c.resolve(new Response(h.status === 204 ? null : body, { status: h.status, headers: h.headers || {} }));
      } else if (h.t === "ws_open_ok") sockets.get(h.id)?._open();
      else if (h.t === "ws_msg") sockets.get(h.id)?._message(h.binary ? body : body.toString(), !!h.binary);
      else if (h.t === "ws_closed") sockets.get(h.id)?._closed(h.code);
    })
  );
  child.on("exit", (code, signal) => {
    child = null;
    ready = false;
    for (const [, c] of calls) c.reject(new Error("model service restarted"));
    calls.clear();
    for (const [, s] of sockets) s._closed(1011);
    if (stopping) return;
    if (Date.now() - started > 60000) restarts = 0;
    const wait = Math.min(30000, 1000 * 2 ** restarts++);
    console.log(`[Models] exited (${signal || code}) — restarting in ${wait / 1000}s`);
    setTimeout(start, wait);
  });
}

function whenReady(timeoutMs = 120000) {
  if (ready) return Promise.resolve();
  start();
  return new Promise((resolve, reject) => {
    const w = { resolve, reject };
    readyWaiters.push(w);
    setTimeout(() => {
      readyWaiters = readyWaiters.filter((x) => x !== w);
      reject(new Error("model service not ready"));
    }, timeoutMs);
  });
}

function stop() {
  stopping = true;
  child?.kill("SIGTERM");
}
for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => (stop(), process.exit(0)));
process.once("exit", () => child?.kill("SIGTERM"));

/* ── fetch-like calls ────────────────────────────────────────────────────── */

async function modelFetch(p, { method = "GET", headers = {}, body = null, signal, timeoutMs = 120000 } = {}) {
  if (REMOTE) return fetch(`${REMOTE.replace(/\/$/, "")}${p}`, { method, headers, body, signal });
  // FormData / strings / buffers → bytes + the right content-type
  let bytes = Buffer.alloc(0);
  const hdrs = { ...headers };
  if (body != null) {
    const req = new Request("http://pipe/", { method: "POST", body, headers: hdrs });
    bytes = Buffer.from(await req.arrayBuffer());
    for (const [k, v] of req.headers) hdrs[k] = v;
  }
  await whenReady();
  const u = new URL(p, "http://pipe");
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => (calls.delete(id), reject(new Error(`model call ${u.pathname} timed out`))), timeoutMs);
    calls.set(id, { resolve, reject, timer });
    signal?.addEventListener("abort", () => (calls.delete(id), clearTimeout(timer), reject(new Error("aborted"))), { once: true });
    try {
      send({ t: "req", id, method, path: u.pathname, query: u.search.slice(1), headers: hdrs }, bytes);
    } catch (e) {
      calls.delete(id);
      clearTimeout(timer);
      reject(e);
    }
  });
}

/* ── streams (/ws camera frames, /wake audio) ────────────────────────────── */

class PipeSocket extends EventEmitter {
  constructor(p) {
    super();
    this.id = nextId++;
    this.readyState = 0; // CONNECTING
    sockets.set(this.id, this);
    const u = new URL(p, "http://pipe");
    whenReady()
      .then(() => send({ t: "ws_open", id: this.id, path: u.pathname, query: u.search.slice(1) }))
      .catch((e) => (this.emit("error", e), this._closed(1011)));
  }
  _open() {
    this.readyState = 1;
    this.emit("open");
  }
  _message(data, isBinary) {
    this.emit("message", data, isBinary);
  }
  _closed(code) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    sockets.delete(this.id);
    this.emit("close", code);
  }
  send(data, opts = {}) {
    if (this.readyState !== 1) return;
    const binary = opts.binary ?? Buffer.isBuffer(data);
    try {
      send({ t: "ws_send", id: this.id, binary }, Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
    } catch {}
  }
  close() {
    if (this.readyState === 3) return;
    try {
      send({ t: "ws_close", id: this.id });
    } catch {}
    this._closed(1000);
  }
}

function modelSocket(p) {
  if (REMOTE) {
    const WebSocket = require("ws");
    return new WebSocket(`${REMOTE.replace(/^http/, "ws").replace(/\/$/, "")}${p}`);
  }
  return new PipeSocket(p);
}

module.exports = { modelFetch, modelSocket, start, stop, isReady: () => ready };
