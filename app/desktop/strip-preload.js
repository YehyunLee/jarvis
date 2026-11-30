// The browser chrome's only bridge to the main process
const { contextBridge, ipcRenderer } = require("electron");

const send = (type, extra = {}) => ipcRenderer.send("strip", { type, ...extra });

contextBridge.exposeInMainWorld("strip", {
  onTabs: (fn) => ipcRenderer.on("tabs", (_e, state) => fn(state)),
  select: (id) => send("select", { id }),
  close: (id) => send("close", { id }),
  newTab: () => send("new"),
  hide: () => send("hide"),
  navigate: (url) => send("navigate", { url }),
  back: () => send("back"),
  forward: () => send("forward"),
  reload: () => send("reload"),
  openBookmark: (url) => send("bookmark", { url }),
  addAccount: (label) => send("addAccount", { label }),
  setDefaultAccount: (id) => send("defaultAccount", { id }),
  setTabAccount: (id) => send("tabAccount", { id }),
  signIn: (id) => send("signIn", { id }),
  menu: (open) => send("menu", { open }),
});
