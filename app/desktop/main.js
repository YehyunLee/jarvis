/**
 * Mekkana desktop — the whole thing runs from here.
 *
 *   window   left: the HUD · right: the TASK BROWSER (real Chromium tabs her browser
 *            subagents drive, in plain view — watch, or take over for logins/CAPTCHAs)
 *   inside   this main process starts and supervises every service (app/stack.js)
 *            and drives the task tabs itself with Electron's own API: load, read,
 *            run script, click / type with real input events, screenshot
 *   bridge   the backend is forked with a private parent↔child IPC channel; its
 *            browser subagents ask for tabs over that channel. No debugging port,
 *            no control port, no token — nothing else on the machine can drive it,
 *            and only the task tabs can be driven, never the HUD.
 *
 *   no ports the HUD is served at mekkana://app/; its requests and WebSockets reach
 *            the backend's HTTP server through virtual connections over the same
 *            private channel (tunnel.js). The backend runs the Python models as its
 *            own child over private pipes. Nothing listens on the network.
 *
 * Outside this process only what must be separate programs: the backend (Node,
 * its native modules), the models (Python) and Ollama. Cmd/Ctrl+B toggles the browser.
 */

const { app, BaseWindow, WebContentsView, ipcMain, session, Menu, shell, protocol, dialog, clipboard } = require("electron");
const path = require("path");
const { startStack } = require("../stack");
const tunnel = require("./tunnel");
const agent = require("../backend/agent"); // name + persona come from the active agent file

// The HUD lives at mekkana://app/ — a secure origin (camera/mic allowed) whose
// requests never touch the network: they go to the backend over the private channel
protocol.registerSchemesAsPrivileged([
  { scheme: "mekkana", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

const DEV = process.argv.includes("--dev");
const STRIP_H = 104; // tabs + address bar + bookmarks bar
const TASK_PARTITION = "persist:mekkana-tasks"; // task tabs never share cookies with the HUD

let win = null;
let hud = null;
let strip = null;
let stack = null; // the services this app started
let quitting = false;
const tabs = new Map(); // id → { view, title, url, by }
let active = null;
let paneOpen = false; // the HUD's Browser page is showing
let browserRect = null; // where the HUD reserved room for the browser (window coords)
let menuOpen = false; // the profile menu drops down over the page
let nextId = 1;
let agentBookmarks = []; // the backend's list (sites her subagents found useful)

/* ── browser accounts: one profile (partition) each; you sign in, she picks ── */

const ACCOUNTS_FILE = path.join(__dirname, "..", "backend", "data", "browser-accounts.json");
const SETTINGS_FILE = path.join(__dirname, "..", "backend", "data", "browser-settings.json");
const SEARCH = {
  google: "https://www.google.com/search?q=",
  bing: "https://www.bing.com/search?q=",
  duckduckgo: "https://duckduckgo.com/?q=",
};
let browserSettings = { home: "", search: "google", bookmarksBar: true }; // home "" = the New Tab page
try {
  browserSettings = { ...browserSettings, ...JSON.parse(require("fs").readFileSync(SETTINGS_FILE, "utf8")) };
} catch {}
const saveBrowserSettings = () => {
  require("fs").mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  require("fs").writeFileSync(SETTINGS_FILE, JSON.stringify(browserSettings, null, 2));
};
const NEWTAB = path.join(__dirname, "newtab.html");
const isNewTab = (u) => /^file:/.test(u || "") && /\/newtab\.html$/.test(u);
/** What you typed (address bar / New Tab search): a URL, a bare domain, or a search */
function resolveTyped(raw) {
  let v = String(raw || "").trim();
  if (!v) return null;
  if (!/^[a-z]+:\/\//i.test(v)) v = /^[^\s]+\.[a-z]{2,}(\/.*)?$/i.test(v) ? `https://${v}` : `${SEARCH[browserSettings.search] || SEARCH.google}${encodeURIComponent(v)}`;
  return /^https?:\/\//i.test(v) ? v : null; // web pages only
}
const stripHeight = () => (browserSettings.bookmarksBar ? STRIP_H : STRIP_H - 30);
let accounts = { default: "default", list: [{ id: "default", label: "Default", partition: TASK_PARTITION }] };
try {
  accounts = JSON.parse(require("fs").readFileSync(ACCOUNTS_FILE, "utf8"));
} catch {}
const saveAccounts = () => {
  require("fs").mkdirSync(path.dirname(ACCOUNTS_FILE), { recursive: true });
  require("fs").writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2), { mode: 0o600 });
};
const accountFor = (idOrLabel) => {
  const k = String(idOrLabel || "").toLowerCase();
  return accounts.list.find((a) => a.id === k || a.label.toLowerCase() === k) || accounts.list.find((a) => a.id === accounts.default) || accounts.list[0];
};
const guarded = new Set();
function guardPartition(partition) {
  if (guarded.has(partition)) return;
  guarded.add(partition);
  session.fromPartition(partition).setPermissionRequestHandler((_wc, _p, cb) => cb(false)); // no camera/mic/etc for web pages
}
/* Who is signed in to Google in a profile — read from that profile's own session,
   the same account list Chrome's profile button shows */
const googleWho = new Map(); // account id → { email, name, photo } | null
async function refreshGoogleAccount(acct) {
  try {
    const r = await session.fromPartition(acct.partition).fetch("https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard", { method: "POST", credentials: "include" });
    const raw = await r.text();
    const data = JSON.parse(raw.slice(raw.indexOf("[")));
    const first = (data[1] || []).find((a) => Array.isArray(a) && a[3]);
    const who = first ? { name: first[2] || "", email: first[3], photo: first[4] || null } : null;
    const before = JSON.stringify(googleWho.get(acct.id) || null);
    googleWho.set(acct.id, who);
    if (JSON.stringify(who) !== before) pushState();
    return who;
  } catch {
    return googleWho.get(acct.id) || null;
  }
}
const refreshAllGoogle = () => Promise.all(accounts.list.map(refreshGoogleAccount));

/** Chrome-style "Sign in": Google's own sign-in page in that profile; you sign in yourself */
function signIn(accountId) {
  const acct = accountFor(accountId);
  openTab({ url: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.google.com%2F", account: acct.id });
}

function addAccount(label) {
  const clean = String(label || "").trim().slice(0, 30);
  if (!clean) return null;
  const id = clean.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `acct-${Date.now()}`;
  if (!accounts.list.some((a) => a.id === id)) accounts.list.push({ id, label: clean, partition: `persist:mekkana-acct-${id}` });
  saveAccounts();
  // you sign in yourself, in that account's own profile
  openTab({ url: "https://accounts.google.com/", account: id });
  pushState();
  return id;
}

/* ── layout ──────────────────────────────────────────────────────────────── */

function layout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  // the HUD is the main window, always full size; the browser views sit in the
  // area its Browser page reserves (chat stays in the HUD's right-most column)
  hud.setBounds({ x: 0, y: 0, width, height });
  const r = paneOpen && browserRect ? browserRect : null;
  strip.setVisible(!!r);
  if (r) strip.setBounds({ x: r.x, y: r.y, width: r.width, height: menuOpen ? Math.min(r.height, stripHeight() + 320) : stripHeight() });
  if (r && menuOpen) win.contentView.addChildView(strip); // keep the menu above the page
  for (const [id, t] of tabs) {
    const show = !!r && id === active;
    t.view.setVisible(show);
    if (show) t.view.setBounds({ x: r.x, y: r.y + stripHeight(), width: r.width, height: Math.max(0, r.height - stripHeight()) });
  }
}

function pushState() {
  if (!strip) return;
  const t = active ? tabs.get(active) : null;
  const nav = t?.view.webContents.navigationHistory;
  strip.webContents.send("tabs", {
    active,
    url: t && !isNewTab(t.url) ? t.url : "",
    canBack: !!nav?.canGoBack(),
    canForward: !!nav?.canGoForward(),
    tabs: [...tabs].map(([id, x]) => ({ id, title: isNewTab(x.url) ? "New Tab" : x.title || "New tab", url: isNewTab(x.url) ? "" : x.url || "", by: x.by || null, account: x.account })),
    accounts: accounts.list.map((a) => ({ id: a.id, label: a.label, google: googleWho.get(a.id) || null })),
    menuOpen,
    defaultAccount: accounts.default,
    agentName: agent.agentName(),
    bookmarksBar: browserSettings.bookmarksBar !== false,
    bookmarks: agentBookmarks.map((b) => ({ url: b.url, title: b.title, host: b.host, uses: b.uses })),
  });
}

/** Show / leave the browser — by switching the HUD's page (the HUD owns which page shows) */
function setPane(open) {
  if (!!open === paneOpen && (!open || browserRect)) return layout(), pushState();
  hud?.webContents.send("browser:show", !!open);
}

ipcMain.on("browser:bounds", (e, rect) => {
  if (e.sender !== hud?.webContents) return;
  browserRect = rect && rect.width > 0 && rect.height > 0 ? rect : null;
  paneOpen = !!browserRect;
  if (paneOpen && !tabs.size) openTab({ newTab: true });
  layout();
  pushState();
});

/* ── task tabs ───────────────────────────────────────────────────────────── */

function openTab({ url, by, account, newTab } = {}) {
  const id = String(nextId++);
  const acct = accountFor(account);
  guardPartition(acct.partition);
  const view = new WebContentsView({
    webPreferences: { partition: acct.partition, sandbox: true, contextIsolation: true, preload: path.join(__dirname, "newtab-preload.js") },
  });
  const t = { view, title: by ? `Task ${by}` : "New tab", url: "", by: by || null, account: acct.id };
  tabs.set(id, t);
  win.contentView.addChildView(view);
  const wc = view.webContents;
  wc.on("page-title-updated", (_e, title) => ((t.title = title), pushState()));
  wc.on("did-navigate", (_e, u) => ((t.url = u), pushState()));
  wc.on("did-navigate-in-page", (_e, u) => ((t.url = u), pushState()));
  // popups open as another task tab instead of a stray window
  wc.setWindowOpenHandler(({ url: u }) => (openTab({ url: u, by: t.by, account: t.account }), { action: "deny" }));
  wc.on("did-stop-loading", () => {
    pushState();
    // after signing in / out on a Google page, re-read who this profile is
    if (/(^|\.)google\.[a-z.]+$/.test((() => { try { return new URL(wc.getURL()).hostname; } catch { return ""; } })())) refreshGoogleAccount(acct);
  });
  if (newTab) wc.loadFile(NEWTAB);
  else wc.loadURL(url || `data:text/html,<title>starting…</title><body style="background:%2302080c"></body>`);
  active = id;
  setPane(true);
  return { id };
}

/* ── driving a tab from inside (what the backend's browser subagents call) ── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Load a URL; resolves when the DOM is ready (or after timeoutMs) */
function gotoTab(t, url, timeoutMs = 20000) {
  const wc = t.view.webContents;
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      wc.removeListener("dom-ready", onReady);
      wc.removeListener("did-fail-load", onFail);
      resolve({ ok, error: error || null, url: wc.getURL(), title: wc.getTitle() });
    };
    const onReady = () => finish(true);
    const onFail = (_e, code, desc, _u, isMainFrame) => isMainFrame && code !== -3 && finish(false, desc); // -3 = aborted by a redirect
    wc.on("dom-ready", onReady);
    wc.on("did-fail-load", onFail);
    setTimeout(() => finish(false, "timed out"), timeoutMs);
    wc.loadURL(url).catch(() => {});
  });
}

/** Real input events into the page (sites can't tell them from a person's) */
async function clickTab(t, x, y) {
  const wc = t.view.webContents;
  for (const type of ["mouseMove", "mouseDown", "mouseUp"]) {
    wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1 });
    await sleep(30);
  }
}
async function typeTab(t, text) {
  const wc = t.view.webContents;
  for (const ch of String(text)) {
    if (ch === "\n") {
      wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
      wc.sendInputEvent({ type: "char", keyCode: "\r" });
      wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    } else wc.sendInputEvent({ type: "char", keyCode: ch });
    await sleep(15);
  }
}

function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return false;
  win.contentView.removeChildView(t.view);
  t.view.webContents.close();
  tabs.delete(id);
  if (active === id) active = [...tabs.keys()].pop() || null;
  if (!tabs.size && paneOpen) return openTab({ newTab: true, account: t.account }), true;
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

/* ── the bridge: the backend's browser subagents ask, this process does ──── */

async function handleOp(op, a = {}) {
  if (op === "health") return { ok: true, tabs: tabs.size };
  if (op === "accounts") {
    await refreshAllGoogle();
    return { accounts: accounts.list.map((a) => ({ id: a.id, label: a.label, email: googleWho.get(a.id)?.email || null, name: googleWho.get(a.id)?.name || null })), default: accounts.default };
  }
  if (op === "open") return openTab(a);
  if (op === "list") return { tabs: [...tabs].map(([i, t]) => ({ id: i, title: t.title, url: t.url, by: t.by })) };
  const t = tabs.get(String(a.id));
  if (!t) throw new Error(`no tab ${a.id}`);
  const wc = t.view.webContents;
  switch (op) {
    case "close":
      return { ok: closeTab(String(a.id)) };
    case "focus":
      return { ok: focusTab(String(a.id)) };
    case "info":
      return { url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading() };
    case "goto":
      return gotoTab(t, String(a.url), Number(a.timeout_ms) || 20000);
    case "back":
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      await sleep(800);
      return { ok: true, url: wc.getURL() };
    case "eval": // runs in the PAGE (the tab's own sandboxed world)
      return { result: await wc.executeJavaScript(String(a.script), true) };
    case "click":
      await clickTab(t, a.x, a.y);
      return { ok: true };
    case "type":
      await typeTab(t, a.text || "");
      return { ok: true };
    case "screenshot": {
      const img = await wc.capturePage();
      return { png: img.toPNG().toString("base64"), size: img.getSize() };
    }
    default:
      throw new Error(`unknown op ${op}`);
  }
}

/** Each (re)start of the backend gets a fresh private channel */
function attachBackend(child) {
  tunnel.attach(child);
  child.on("message", async (msg) => {
    if (msg?.type === "desktop:notify" && msg.kind === "bookmarks") {
      agentBookmarks = Array.isArray(msg.payload) ? msg.payload : [];
      return pushState();
    }
    if (!msg || msg.type !== "desktop:call") return;
    let reply;
    try {
      reply = { type: "desktop:reply", id: msg.id, ok: true, result: await handleOp(msg.op, msg.args) };
    } catch (e) {
      reply = { type: "desktop:reply", id: msg.id, ok: false, error: String(e.message || e) };
    }
    if (child.connected) child.send(reply);
  });
  child.on("spawn", () => child.connected && child.send({ type: "desktop:hello" }));
}

/* ── window ──────────────────────────────────────────────────────────────── */

/** until the backend answers over the private channel */
async function waitForBackend() {
  let last = "";
  for (let i = 0; i < 240; i++) {
    if (tunnel.ready()) {
      try {
        if ((await tunnel.ping("/health")) === 200) return;
      } catch (e) {
        if (e.message !== last) console.log(`[desktop] backend not answering yet: ${(last = e.message)}`);
      }
    }
    await sleep(500);
  }
  throw new Error("the backend didn't come up");
}

/** until the HUD page answers */
async function waitFor(url) {
  for (let i = 0; i < 240; i++) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1500) })).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`${url} didn't come up`);
}

async function createWindow() {
  win = new BaseWindow({ width: 1600, height: 950, minWidth: 900, minHeight: 600, backgroundColor: "#02080c", title: agent.agentName() });

  // HUD: camera + mic for the app itself only
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    const ok = wc === hud?.webContents && ["media", "microphone", "camera", "audioCapture", "videoCapture", "notifications", "clipboard-read"].includes(permission);
    cb(ok);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => wc === hud?.webContents && ["media", "microphone", "camera"].includes(permission));
  // task tabs: nothing sensitive is granted automatically
  for (const a of accounts.list) guardPartition(a.partition);

  hud = new WebContentsView({ webPreferences: { preload: path.join(__dirname, "hud-preload.js"), contextIsolation: true, sandbox: true } });
  strip = new WebContentsView({ webPreferences: { preload: path.join(__dirname, "strip-preload.js"), contextIsolation: true, sandbox: true } });
  strip.setBackgroundColor("#00000000"); // see-through below the bars, so the profile menu floats over the page
  win.contentView.addChildView(hud);
  win.contentView.addChildView(strip);
  // the HUD's own errors show up in the app's log
  hud.webContents.on("did-fail-load", (_e, code, desc, url) => console.log(`[hud] failed to load ${url}: ${desc} (${code})`));
  hud.webContents.on("console-message", (e) => {
    const level = e.level ?? e.params?.level;
    if (level === "error" || level === 3) console.log(`[hud] ${e.message ?? e.params?.message}`);
  });
  hud.webContents.on("did-finish-load", () => console.log(`[hud] loaded ${hud.webContents.getURL()}`));
  hud.webContents.setWindowOpenHandler(({ url }) => (shell.openExternal(url), { action: "deny" }));
  strip.webContents.loadFile(path.join(__dirname, "strip.html"));
  strip.webContents.on("did-finish-load", pushState);
  win.on("resize", layout);
  win.on("closed", () => (win = null));
  layout();
  refreshAllGoogle(); // who's signed in to each profile, for the profile button

  hud.webContents.loadFile(path.join(__dirname, "starting.html"), { query: { name: agent.agentName() } });
  hud.webContents.on("page-title-updated", (e) => (e.preventDefault(), win?.setTitle(agent.agentName())));
  try {
    stack = await startStack({ dev: DEV, ipc: true, onBackend: attachBackend, log: (name, line) => console.log(`[${name}] ${line}`) });
    if (DEV) await waitFor(stack.url);
    else await waitForBackend();
    await hud.webContents.loadURL(stack.url);
  } catch (e) {
    hud.webContents.loadURL(`data:text/html,<body style="background:%2302080c;color:%237dfff8;font:14px monospace;padding:40px">Couldn't start ${agent.agentName()}: ${encodeURIComponent(e.message).replace(/%0A/g, '<br>')}</body>`);
  }
}

ipcMain.on("strip", (e, msg) => {
  if (e.sender !== strip?.webContents) return;
  const t = active ? tabs.get(active) : null;
  if (msg?.type === "select") focusTab(String(msg.id));
  else if (msg?.type === "close") closeTab(String(msg.id));
  else if (msg?.type === "new") openTab(browserSettings.home ? { url: browserSettings.home, account: t?.account } : { newTab: true, account: t?.account });
  else if (msg?.type === "hide") setPane(false);
  else if (msg?.type === "navigate") {
    const v = resolveTyped(msg.url);
    if (!v) return;
    if (t) t.view.webContents.loadURL(v).catch(() => {});
    else openTab({ url: v });
  } else if (msg?.type === "back") t?.view.webContents.navigationHistory.goBack();
  else if (msg?.type === "forward") t?.view.webContents.navigationHistory.goForward();
  else if (msg?.type === "reload") t?.view.webContents.reload();
  else if (msg?.type === "bookmark") /^https?:\/\//i.test(msg.url || "") && openTab({ url: msg.url, account: t?.account });
  else if (msg?.type === "addAccount") addAccount(msg.label);
  else if (msg?.type === "signIn") signIn(msg.id || t?.account);
  else if (msg?.type === "menu") {
    menuOpen = !!msg.open;
    if (menuOpen) refreshAllGoogle();
    layout();
    pushState();
  }
  else if (msg?.type === "defaultAccount" && accounts.list.some((a) => a.id === msg.id)) {
    accounts.default = msg.id;
    saveAccounts();
    pushState();
  } else if (msg?.type === "tabAccount" && t && accounts.list.some((a) => a.id === msg.id) && msg.id !== t.account) {
    // reopen this page in another account's profile
    const url = t.url;
    const old = active;
    openTab(isNewTab(url) ? { newTab: true, account: msg.id } : { url, account: msg.id });
    closeTab(old);
  }
});

Menu.setApplicationMenu(
  Menu.buildFromTemplate([
    { role: "appMenu" },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Browser", accelerator: "CmdOrCtrl+B", click: () => setPane(!paneOpen) },
        { label: "Pair a phone…", click: pairPhone },
        { label: "Reload HUD", accelerator: "CmdOrCtrl+R", click: () => hud?.webContents.reload() },
        { label: "HUD DevTools", accelerator: "Alt+CmdOrCtrl+I", click: () => hud?.webContents.openDevTools({ mode: "detach" }) },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ])
);

/* ── pairing the phone app (its one link to this Mac) ───────────────────── */

function pairPhone() {
  const { linkConfig, addresses } = require("../backend/link");
  const cfg = linkConfig();
  const { tailscale, lan } = addresses();
  const where = tailscale.length ? tailscale.map((a) => `${a}:${cfg.port}   (Tailscale — encrypted)`) : lan.map((a) => `${a}:${cfg.port}   (Wi-Fi — install Tailscale to encrypt it)`);
  dialog
    .showMessageBox(win, {
      type: "info",
      title: "Pair a phone",
      message: `Open ${agent.agentName()} on the phone and enter:`,
      detail: `Mac address:\n${where.join("\n") || "(no network found)"}\n\nPairing code:\n${cfg.code}\n\nThe phone's HUD and task browser then run through this one link.`,
      buttons: ["Copy code", "Done"],
      defaultId: 1,
    })
    .then(({ response }) => response === 0 && clipboard.writeText(cfg.code));
}

/* ── the New Tab page (its own bridge; answers only newtab.html) ─────────── */

const tabOf = (wc) => [...tabs.values()].find((x) => x.view.webContents === wc);
ipcMain.handle("newtab:state", (e) => {
  const t = tabOf(e.sender);
  if (!t || !isNewTab(e.sender.getURL())) throw new Error("not allowed");
  const acct = accountFor(t.account);
  return {
    agentName: agent.agentName(),
    engine: { google: "Google", bing: "Bing", duckduckgo: "DuckDuckGo" }[browserSettings.search] || "Google",
    bookmarks: agentBookmarks.slice(0, 8).map((b) => ({ url: b.url, title: b.title, host: b.host, uses: b.uses })),
    profile: { label: acct.label, google: googleWho.get(acct.id) || null },
  };
});
ipcMain.on("newtab:go", (e, text) => {
  const t = tabOf(e.sender);
  if (!t || !isNewTab(e.sender.getURL())) return;
  const v = resolveTyped(text);
  if (v) e.sender.loadURL(v).catch(() => {});
});

/* ── Settings → Browser (asked by the HUD's Settings panel) ───────────────── */

const settingsView = () => ({
  settings: browserSettings,
  engines: Object.keys(SEARCH),
  profiles: accounts.list.map((a) => ({ id: a.id, label: a.label, google: googleWho.get(a.id) || null, isDefault: a.id === accounts.default })),
});
ipcMain.handle("browser:settings", async (e, patch) => {
  if (e.sender !== hud?.webContents) throw new Error("not allowed");
  if (patch && typeof patch === "object") {
    if (typeof patch.home === "string" && (patch.home.trim() === "" || /^https?:\/\//i.test(patch.home.trim()))) browserSettings.home = patch.home.trim();
    if (typeof patch.search === "string" && SEARCH[patch.search]) browserSettings.search = patch.search;
    if (typeof patch.bookmarksBar === "boolean") browserSettings.bookmarksBar = patch.bookmarksBar;
    saveBrowserSettings();
    layout();
    pushState();
  } else await refreshAllGoogle();
  return settingsView();
});
ipcMain.handle("browser:profile", async (e, { op, id, label } = {}) => {
  if (e.sender !== hud?.webContents) throw new Error("not allowed");
  const acct = accounts.list.find((a) => a.id === id);
  if (op === "signIn" && acct) signIn(acct.id), setPane(true);
  else if (op === "add" && label) addAccount(label), setPane(true);
  else if (op === "default" && acct) (accounts.default = acct.id), saveAccounts();
  else if (op === "clear" && acct) {
    // cookies, cache, sign-ins and site storage for this profile only
    await session.fromPartition(acct.partition).clearStorageData();
    await session.fromPartition(acct.partition).clearCache();
    googleWho.set(acct.id, null);
  } else if (op === "remove" && acct && acct.id !== "default") {
    for (const [tid, x] of [...tabs]) if (x.account === acct.id) closeTab(tid);
    await session.fromPartition(acct.partition).clearStorageData();
    accounts.list = accounts.list.filter((a) => a.id !== acct.id);
    if (accounts.default === acct.id) accounts.default = "default";
    saveAccounts();
    googleWho.delete(acct.id);
  }
  pushState();
  return settingsView();
});

/* ── the HUD's WebSockets, relayed over virtual connections ──────────────── */

const hudSockets = new Map(); // id → ws client
ipcMain.on("hudws", (e, msg) => {
  if (e.sender !== hud?.webContents) return; // only the HUD
  const emit = (ev) => !e.sender.isDestroyed() && e.sender.send("hudws:event", { id: msg.id, ...ev });
  if (msg.op === "open") {
    let ws;
    try {
      ws = tunnel.openSocket(String(msg.path), msg.protocols);
    } catch (err) {
      emit({ kind: "error", message: String(err.message) });
      return emit({ kind: "close", code: 1006 });
    }
    hudSockets.set(msg.id, ws);
    ws.on("open", () => emit({ kind: "open", protocol: ws.protocol }));
    ws.on("message", (data, isBinary) => emit({ kind: "message", data: isBinary ? new Uint8Array(data) : data.toString(), binary: isBinary }));
    ws.on("error", (err) => emit({ kind: "error", message: String(err.message) }));
    ws.on("close", (code, reason) => {
      hudSockets.delete(msg.id);
      emit({ kind: "close", code, reason: reason.toString() });
    });
  } else if (msg.op === "send") {
    const ws = hudSockets.get(msg.id);
    if (ws?.readyState === 1) ws.send(msg.binary ? Buffer.from(msg.data) : msg.data, { binary: !!msg.binary });
  } else if (msg.op === "close") {
    const ws = hudSockets.get(msg.id);
    try {
      ws?.close(msg.code || 1000, msg.reason || "");
    } catch {
      ws?.terminate();
    }
  }
});

app.whenReady().then(() => {
  // every mekkana://app/… request → the backend's HTTP server, over the private channel
  protocol.handle("mekkana", (request) =>
    tunnel.fetchInternal(request).catch((err) => new Response(`backend unavailable: ${err.message}`, { status: 502 }))
  );
  createWindow();
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", (e) => {
  if (quitting || !stack) return;
  e.preventDefault(); // stop every service first, then really quit
  quitting = true;
  stack.stop().finally(() => app.quit());
});
