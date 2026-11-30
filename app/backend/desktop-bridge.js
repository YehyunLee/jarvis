/**
 * Desktop bridge — when the Mekkana desktop app started this backend, it gave it a
 * private parent↔child IPC channel (process.send). Browser subagents use it to ask
 * the app for task tabs and to drive them; the app does the work with Electron's
 * own API. No ports, no tokens. Without the desktop app there's no channel and the
 * web agent uses its headless browser instead.
 */

let nextId = 1;
const waiting = new Map(); // id → { resolve, reject, timer }

if (typeof process.send === "function") {
  process.on("message", (msg) => {
    if (!msg || msg.type !== "desktop:reply") return;
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    clearTimeout(w.timer);
    msg.ok ? w.resolve(msg.result) : w.reject(new Error(msg.error || "desktop call failed"));
  });
  process.on("disconnect", () => {
    for (const [, w] of waiting) w.reject(new Error("the desktop app went away"));
    waiting.clear();
  });
}

/* ── virtual connections: the desktop app's HUD requests, no port ────────── */

const { Duplex } = require("stream");
const conns = new Map(); // cid → Duplex (our end of one HTTP / WebSocket connection)

/** Feed connections that arrive over the IPC channel into the normal HTTP server */
function serveInternally(server) {
  if (typeof process.send !== "function") return;
  process.on("message", (msg) => {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("tunnel:")) return;
    const { cid } = msg;
    if (msg.type === "tunnel:open") {
      const sock = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          if (process.connected) process.send({ type: "tunnel:data", cid, data: Buffer.from(chunk).toString("base64") });
          cb();
        },
        final(cb) {
          if (process.connected) process.send({ type: "tunnel:end", cid });
          cb();
        },
        destroy(err, cb) {
          conns.delete(cid);
          if (process.connected) process.send({ type: "tunnel:end", cid });
          cb(err);
        },
      });
      // what http / ws expect of a socket
      Object.assign(sock, { remoteAddress: "127.0.0.1", remotePort: 0, encrypted: false });
      sock.setTimeout = () => sock;
      sock.setNoDelay = () => sock;
      sock.setKeepAlive = () => sock;
      sock.ref = sock.unref = () => sock;
      conns.set(cid, sock);
      server.emit("connection", sock);
    } else if (msg.type === "tunnel:data") {
      conns.get(cid)?.push(Buffer.from(msg.data, "base64"));
    } else if (msg.type === "tunnel:end") {
      const s = conns.get(cid);
      conns.delete(cid);
      s?.push(null);
    }
  });
}

const desktopUp = () => typeof process.send === "function" && process.connected;

/* Bodies with a task browser: the desktop app (parent process), or linked phones */
const remoteBodies = [];
function registerBody(b) {
  if (!remoteBodies.includes(b)) remoteBodies.push(b);
}
function unregisterBody(b) {
  const i = remoteBodies.indexOf(b);
  if (i >= 0) remoteBodies.splice(i, 1);
}

/** Is there any task browser to drive? (desktop first, else a linked phone) */
const available = () => desktopUp() || remoteBodies.length > 0;
const where = () => (desktopUp() ? "desktop" : remoteBodies.length ? remoteBodies[remoteBodies.length - 1].name() : null);

/** Ask the body to do one thing (open, goto, eval, click, type, screenshot, …) */
function call(op, args = {}, timeoutMs = 30000) {
  if (!desktopUp()) {
    const phone = remoteBodies[remoteBodies.length - 1];
    return phone ? phone.call(op, args, timeoutMs) : Promise.reject(new Error("no task browser"));
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`desktop ${op} timed out`));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
    process.send({ type: "desktop:call", id, op, args });
  });
}

/** A task tab, shaped like the bits of a Playwright Page the web agent uses */
/** Tell the desktop app something (e.g. the bookmarks bar changed); no reply */
function notify(kind, payload) {
  if (desktopUp()) process.send({ type: "desktop:notify", kind, payload });
}

async function openTab(by, account) {
  const { id } = await call("open", { by, account });
  let current = "about:blank";
  return {
    id,
    url: () => current,
    async goto(url, { timeout = 20000 } = {}) {
      const r = await call("goto", { id, url, timeout_ms: timeout }, timeout + 5000);
      current = r.url || url;
      if (!r.ok) throw new Error(r.error || "load failed");
      return r;
    },
    async evaluate(fn) {
      const r = await call("eval", { id, script: `(${fn.toString()})()` });
      return r.result;
    },
    async goBack() {
      const r = await call("back", { id });
      current = r.url || current;
    },
    waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)),
    click: (x, y) => call("click", { id, x, y }),
    type: (text) => call("type", { id, text }),
    screenshot: () => call("screenshot", { id }),
    focus: () => call("focus", { id }).catch(() => {}),
    close: () => call("close", { id }).catch(() => {}),
  };
}

module.exports = { available, where, call, notify, openTab, serveInternally, registerBody, unregisterBody };
