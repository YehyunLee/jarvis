/**
 * The HUD inside the phone app — the same React HUD the desktop app shows.
 *
 * It runs in a WebView at https://hud.mekkana/ (a made-up origin: nothing is ever
 * fetched from there). Before the page's own code runs, HUD_BRIDGE gives it the
 * same `window.mekkanaDesktop` interface the desktop app's preload does, so the
 * HUD's existing socket shim works unchanged; it also routes same-app fetch()
 * calls. Everything goes to this shell over the WebView message bridge, and the
 * shell forwards it over the one link to the Mac.
 */

import type { BrainLink } from "./link";

export const HUD_ORIGIN = "https://hud.mekkana/";

/** Injected before the HUD's own scripts */
export const HUD_BRIDGE = `(function () {
  if (window.mekkanaDesktop) return;
  var post = function (m) { window.ReactNativeWebView.postMessage(JSON.stringify(m)); };
  var n = 1, fetches = {}, sockets = {};
  var toB64 = function (bytes) { var s = ""; for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
  var fromB64 = function (b64) { var s = atob(b64), out = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };

  // the shell calls this with replies from the Mac
  window.__mekkana = function (m) {
    if (m.k === "fetch_res") {
      var f = fetches[m.id]; if (!f) return; delete fetches[m.id];
      if (m.error) return f.reject(new TypeError(m.error));
      var h = new Headers(); Object.keys(m.headers || {}).forEach(function (k) { [].concat(m.headers[k]).forEach(function (v) { try { h.append(k, v); } catch (e) {} }); });
      var nobody = m.status === 204 || m.status === 304;
      f.resolve(new Response(nobody ? null : fromB64(m.body || ""), { status: m.status, headers: h }));
    } else if (m.k === "ws_open") { var s = sockets[m.id]; s && s.onOpen(m.protocol || ""); }
    else if (m.k === "ws_msg") { var s2 = sockets[m.id]; s2 && s2.onMessage(m.binary ? fromB64(m.data) : m.data, !!m.binary); }
    else if (m.k === "ws_closed") { var s3 = sockets[m.id]; delete sockets[m.id]; s3 && s3.onClose(m.code || 1000, m.reason || ""); }
  };

  // same-app fetch() → the Mac; anything else (cloud APIs) as normal
  var nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var req = new Request(input, init), u = new URL(req.url, location.href);
    if (u.host !== location.host) return nativeFetch(input, init);
    var id = n++;
    var bodyP = (req.method === "GET" || req.method === "HEAD") ? Promise.resolve(null) : req.arrayBuffer().then(function (b) { return toB64(new Uint8Array(b)); });
    return bodyP.then(function (body) {
      var headers = {}; req.headers.forEach(function (v, k) { headers[k] = v; });
      return new Promise(function (resolve, reject) {
        fetches[id] = { resolve: resolve, reject: reject };
        post({ k: "fetch", id: id, method: req.method, path: u.pathname + u.search, headers: headers, body: body });
      });
    });
  };

  // the interface the HUD's socket shim (lib/desktop-sockets.ts) looks for
  window.mekkanaDesktop = {
    internal: true,
    ws: {
      open: function (path, protocols, h) { var id = n++; sockets[id] = h; post({ k: "ws_open", id: id, path: path, protocols: protocols || [] }); return id; },
      send: function (id, data, binary) { post({ k: "ws_send", id: id, binary: !!binary, data: binary ? toB64(data) : data }); },
      close: function (id) { post({ k: "ws_close", id: id }); }
    }
  };
})(); true;`;

/** The HUD page, fetched from the Mac over the link with its JS and CSS inlined */
export async function loadHudHtml(link: BrainLink): Promise<string> {
  const index = await link.http("GET", "/", {}, null, true);
  if (index.status !== 200 || !index.text) throw new Error(`HUD page: ${index.status}`);
  let html = index.text;
  const assets = [...html.matchAll(/<(script|link)\b[^>]*(?:src|href)="(\/assets\/[^"]+)"[^>]*>(?:<\/script>)?/g)];
  for (const [tag, kind, src] of assets) {
    const r = await link.http("GET", src, {}, null, true);
    if (r.status !== 200 || r.text == null) throw new Error(`HUD asset ${src}: ${r.status}`);
    const inline =
      kind === "script"
        ? `<script type="module">${r.text.replace(/<\/script/gi, "<\\/script")}</script>`
        : `<style>${r.text.replace(/<\/style/gi, "<\\/style")}</style>`;
    html = html.replace(tag, () => inline);
  }
  return html;
}

/** Message from the HUD WebView → over the link → reply injected back */
export function handleHudMessage(raw: string, link: BrainLink, reply: (m: object) => void, hudSockets: Map<number, number>) {
  let m: any;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.k === "fetch") {
    link
      .http(m.method, m.path, m.headers || {}, m.body || null)
      .then((r) => reply({ k: "fetch_res", id: m.id, status: r.status, headers: r.headers, body: r.body }))
      .catch((e) => reply({ k: "fetch_res", id: m.id, error: String(e.message || e) }));
  } else if (m.k === "ws_open") {
    const linkId = link.socketOpen(m.path, m.protocols || [], {
      onOpen: (protocol) => reply({ k: "ws_open", id: m.id, protocol }),
      onMessage: (data, binary) => reply({ k: "ws_msg", id: m.id, data, binary }),
      onClose: (code, reason) => {
        hudSockets.delete(m.id);
        reply({ k: "ws_closed", id: m.id, code, reason });
      },
    });
    hudSockets.set(m.id, linkId);
  } else if (m.k === "ws_send") {
    const linkId = hudSockets.get(m.id);
    if (linkId) link.socketSend(linkId, m.data, !!m.binary);
  } else if (m.k === "ws_close") {
    const linkId = hudSockets.get(m.id);
    if (linkId) link.socketClose(linkId);
    hudSockets.delete(m.id);
  }
}
