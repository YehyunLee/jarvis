// The tab strip's only bridge to the main process
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("strip", {
  onTabs: (fn) => ipcRenderer.on("tabs", (_e, state) => fn(state)),
  select: (id) => ipcRenderer.send("strip", { type: "select", id }),
  close: (id) => ipcRenderer.send("strip", { type: "close", id }),
  newTab: () => ipcRenderer.send("strip", { type: "new" }),
  hide: () => ipcRenderer.send("strip", { type: "hide" }),
});
