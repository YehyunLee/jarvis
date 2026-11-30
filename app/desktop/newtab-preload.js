// The New Tab page's bridge — exposed ONLY on the app's own newtab.html, never to
// web pages that later load in the same tab.
const { contextBridge, ipcRenderer } = require("electron");

if (location.protocol === "file:" && /\/newtab\.html$/.test(location.pathname)) {
  contextBridge.exposeInMainWorld("newTab", {
    state: () => ipcRenderer.invoke("newtab:state"),
    go: (text) => ipcRenderer.send("newtab:go", String(text || "")),
  });
}
