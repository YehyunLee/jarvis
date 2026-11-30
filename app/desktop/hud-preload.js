// The HUD's bridge for WebSockets to its own backend (no port): the page's
// same-app sockets are relayed by the main process over the private channel.
const { contextBridge, ipcRenderer } = require("electron");

const handlers = new Map(); // id → { onOpen, onMessage, onClose, onError }
let nextId = 1;

ipcRenderer.on("hudws:event", (_e, ev) => {
  const h = handlers.get(ev.id);
  if (!h) return;
  if (ev.kind === "open") h.onOpen(ev.protocol || "");
  else if (ev.kind === "message") h.onMessage(ev.data, ev.binary);
  else if (ev.kind === "error") h.onError(ev.message || "error");
  else if (ev.kind === "close") {
    handlers.delete(ev.id);
    h.onClose(ev.code || 1006, ev.reason || "");
  }
});

const showListeners = new Set();
ipcRenderer.on("browser:show", (_e, show) => showListeners.forEach((fn) => fn(!!show)));

contextBridge.exposeInMainWorld("mekkanaDesktop", {
  internal: true,
  // the Browser page: where to place the real browser views (null = page left)
  browser: {
    setBounds(rect) {
      ipcRenderer.send("browser:bounds", rect && { x: +rect.x, y: +rect.y, width: +rect.width, height: +rect.height });
    },
    onShow(fn) {
      showListeners.add(fn);
      return () => showListeners.delete(fn);
    },
    // Settings → Browser
    getSettings: () => ipcRenderer.invoke("browser:settings", null),
    setSettings: (patch) => ipcRenderer.invoke("browser:settings", patch),
    profile: (op, args) => ipcRenderer.invoke("browser:profile", { op, ...(args || {}) }),
  },
  ws: {
    open(path, protocols, h) {
      const id = nextId++;
      handlers.set(id, h);
      ipcRenderer.send("hudws", { op: "open", id, path, protocols: protocols || [] });
      return id;
    },
    send(id, data, binary) {
      ipcRenderer.send("hudws", { op: "send", id, data, binary });
    },
    close(id, code, reason) {
      ipcRenderer.send("hudws", { op: "close", id, code, reason });
    },
  },
});
