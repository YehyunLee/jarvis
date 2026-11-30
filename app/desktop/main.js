/**
 * Mekkana desktop — one window, two halves:
 *
 *   left   the HUD (the React app the backend serves on :3001, or Vite :5173 with --dev)
 *   right  the TASK BROWSER: real Chromium tabs the agent's browser subagents drive,
 *          in plain view, so you can watch and take over (logins, CAPTCHAs, payments)
 *
 * How the backend drives it:
 *   - Chrome DevTools Protocol on 127.0.0.1:9333 (Playwright connectOverCDP)
 *   - a tiny control API on 127.0.0.1:9334 to open / focus / close task tabs
 *     (each browser subagent gets its own tab)
 * Both listen on localhost only.
 *
 * It starts the whole stack (start.js) unless it's already running.
 * Cmd/Ctrl+B shows or hides the task browser.
 */

const { app, BaseWindow, WebContentsView, ipcMain, session, Menu, shell } = require("electron");
const { spawn, execFileSync } = require("child_process");
const http = require("http");
const path = require("path");

const DEV = process.argv.includes("--dev");
const ROOT = path.join(__dirname, "..", "..");
const APP_URL = DEV ? "http://localhost:5173" : "http://localhost:3001";
const CDP_PORT = Number(process.env.MEKKANA_CDP_PORT || 9333);
const CONTROL_PORT = Number(process.env.MEKKANA_CONTROL_PORT || 9334);
const STRIP_H = 40;
const TASK_PARTITION = "persist:mekkana-tasks"; // task tabs never share cookies with the HUD

// The agent attaches over CDP — localhost only
app.commandLine.appendSwitch("remote-debugging-port", String(CDP_PORT));
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");

let win = null;
let hud = null;
let strip = null;
let stack = null; // start.js child, if we launched it
const tabs = new Map(); // id → { view, title, url, by }
let active = null;
let paneOpen = false;
let nextId = 1;

/* ── the stack ───────────────────────────────────────────────────────────── */

const up = (url) =>
  new Promise((resolve) => {
    const req = http.get(url, (res) => (res.resume(), resolve(res.statusCode < 500)));
    req.on("error", () => resolve(false));
    req.setTimeout(1500, () => (req.destroy(), resolve(false)));
  });

function nodeBinary() {
  // the backend's native modules are built for the system Node, not Electron's
  for (const p of [process.env.MEKKANA_NODE, "/opt/homebrew/bin/node", "/usr/local/bin/node"]) if (p) try { execFileSync(p, ["-v"]); return p; } catch {}
  try {
    return execFileSync("/bin/sh", ["-lc", "command -v node"], { encoding: "utf8" }).trim() || "node";
  } catch {
    return "node";
  }
}

async function ensureStack() {
  if (await up("http://127.0.0.1:3001/health")) return console.log("[desktop] stack already running");
  console.log("[desktop] starting the stack (start.js)…");
  stack = spawn(nodeBinary(), [path.join(ROOT, "start.js"), ...(DEV ? ["--dev"] : [])], { cwd: ROOT, stdio: "inherit" });
  stack.on("exit", (code) => {
    console.log(`[desktop] stack exited (${code})`);
    stack = null;
  });
  for (let i = 0; i < 240; i++) {
    if ((await up("http://127.0.0.1:3001/health")) && (!DEV || (await up(APP_URL)))) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("the stack didn't come up on :3001");
}

/* ── layout ──────────────────────────────────────────────────────────────── */

function layout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  const right = paneOpen ? Math.round(width * 0.42) : 0;
  hud.setBounds({ x: 0, y: 0, width: width - right, height });
  strip.setBounds(paneOpen ? { x: width - right, y: 0, width: right, height: STRIP_H } : { x: 0, y: 0, width: 0, height: 0 });
  for (const [id, t] of tabs) {
    const show = paneOpen && id === active;
    t.view.setVisible(show);
    if (show) t.view.setBounds({ x: width - right, y: STRIP_H, width: right, height: height - STRIP_H });
  }
}

function pushState() {
  if (!strip) return;
  strip.webContents.send("tabs", {
    active,
    tabs: [...tabs].map(([id, t]) => ({ id, title: t.title || "New tab", url: t.url || "", by: t.by || null })),
  });
}

function setPane(open) {
  paneOpen = open;
  layout();
  pushState();
}

/* ── task tabs ───────────────────────────────────────────────────────────── */

function openTab({ url, by } = {}) {
  const id = String(nextId++);
  const view = new WebContentsView({
    webPreferences: { partition: TASK_PARTITION, sandbox: true, contextIsolation: true },
  });
  const t = { view, title: by ? `Task ${by}` : "New tab", url: "", by: by || null };
  tabs.set(id, t);
  win.contentView.addChildView(view);
  const wc = view.webContents;
  wc.on("page-title-updated", (_e, title) => ((t.title = title), pushState()));
  wc.on("did-navigate", (_e, u) => ((t.url = u), pushState()));
  wc.on("did-navigate-in-page", (_e, u) => ((t.url = u), pushState()));
  // popups open as another task tab instead of a stray window
  wc.setWindowOpenHandler(({ url: u }) => (openTab({ url: u, by: t.by }), { action: "deny" }));
  // a marker page the backend uses to find this exact tab over CDP
  const marker = `mekkana-tab-${id}`;
  wc.loadURL(url || `data:text/html,<title>${marker}</title><body style="background:%2302080c"></body>`);
  active = id;
  setPane(true);
  return { id, marker };
}

function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return false;
  win.contentView.removeChildView(t.view);
  t.view.webContents.close();
  tabs.delete(id);
  if (active === id) active = [...tabs.keys()].pop() || null;
  if (!tabs.size) paneOpen = false;
  layout();
  pushState();
  return true;
}

function focusTab(id) {
  if (!tabs.has(id)) return false;
  active = id;
  setPane(true);
  win.focus();
  return true;
}

/* ── control API (backend → desktop), localhost only ─────────────────────── */

function controlServer() {
  const json = (res, code, body) => (res.writeHead(code, { "Content-Type": "application/json" }), res.end(JSON.stringify(body)));
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {}
      const m = req.url.match(/^\/tabs(?:\/(\d+))?(\/focus)?$/);
      if (req.url === "/health") return json(res, 200, { ok: true, cdp: `http://127.0.0.1:${CDP_PORT}`, tabs: tabs.size });
      if (!m) return json(res, 404, { error: "not found" });
      if (req.method === "GET" && !m[1]) return json(res, 200, { tabs: [...tabs].map(([id, t]) => ({ id, title: t.title, url: t.url, by: t.by })) });
      if (req.method === "POST" && !m[1]) return json(res, 200, openTab(body));
      if (req.method === "POST" && m[1] && m[2]) return json(res, focusTab(m[1]) ? 200 : 404, { ok: tabs.has(m[1]) });
      if (req.method === "DELETE" && m[1]) return json(res, closeTab(m[1]) ? 200 : 404, { ok: true });
      json(res, 405, { error: "method not allowed" });
    });
  });
  srv.listen(CONTROL_PORT, "127.0.0.1", () => console.log(`[desktop] control API on http://127.0.0.1:${CONTROL_PORT} · CDP on :${CDP_PORT}`));
  srv.on("error", (e) => console.log(`[desktop] control API failed: ${e.message}`));
}

/* ── window ──────────────────────────────────────────────────────────────── */

async function createWindow() {
  win = new BaseWindow({ width: 1600, height: 950, minWidth: 900, minHeight: 600, backgroundColor: "#02080c", title: "Mekkana" });

  // HUD: camera + mic for the app itself only
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    const ok = wc === hud?.webContents && ["media", "microphone", "camera", "audioCapture", "videoCapture", "notifications", "clipboard-read"].includes(permission);
    cb(ok);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => wc === hud?.webContents && ["media", "microphone", "camera"].includes(permission));
  // task tabs: nothing sensitive is granted automatically
  session.fromPartition(TASK_PARTITION).setPermissionRequestHandler((_wc, _p, cb) => cb(false));

  hud = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true } });
  strip = new WebContentsView({ webPreferences: { preload: path.join(__dirname, "strip-preload.js"), contextIsolation: true, sandbox: true } });
  win.contentView.addChildView(hud);
  win.contentView.addChildView(strip);
  hud.webContents.setWindowOpenHandler(({ url }) => (shell.openExternal(url), { action: "deny" }));
  strip.webContents.loadFile(path.join(__dirname, "strip.html"));
  strip.webContents.on("did-finish-load", pushState);
  win.on("resize", layout);
  win.on("closed", () => (win = null));
  layout();

  hud.webContents.loadFile(path.join(__dirname, "starting.html"));
  try {
    await ensureStack();
    await hud.webContents.loadURL(APP_URL);
  } catch (e) {
    hud.webContents.loadURL(`data:text/html,<body style="background:%2302080c;color:%237dfff8;font:14px monospace;padding:40px">Couldn't start Mekkana: ${encodeURIComponent(e.message)}</body>`);
  }
}

ipcMain.on("strip", (_e, msg) => {
  if (msg?.type === "select") focusTab(String(msg.id));
  else if (msg?.type === "close") closeTab(String(msg.id));
  else if (msg?.type === "new") openTab({ url: "https://www.bing.com" });
  else if (msg?.type === "hide") setPane(false);
});

Menu.setApplicationMenu(
  Menu.buildFromTemplate([
    { role: "appMenu" },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Task browser", accelerator: "CmdOrCtrl+B", click: () => setPane(!paneOpen) },
        { label: "Reload HUD", accelerator: "CmdOrCtrl+R", click: () => hud?.webContents.reload() },
        { label: "HUD DevTools", accelerator: "Alt+CmdOrCtrl+I", click: () => hud?.webContents.openDevTools({ mode: "detach" }) },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ])
);

app.whenReady().then(() => {
  controlServer();
  createWindow();
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => stack?.kill("SIGTERM")); // start.js stops every service it started
