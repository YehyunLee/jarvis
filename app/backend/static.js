/**
 * Serves the built React app (app/frontend/dist) from this backend, so one
 * server on :3001 gives the browser both the page and the API — no Vite needed.
 * In development Vite (:5173) still serves the source with hot reload and
 * proxies API calls here; this only kicks in when dist/ exists.
 */

const fs = require("fs");
const path = require("path");

const DIST = path.join(__dirname, "..", "frontend", "dist");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".task": "application/octet-stream",
};

const enabled = () => fs.existsSync(path.join(DIST, "index.html"));

/** true if it answered the request with a file from dist/ */
function serveFrontend(req, res, pathname) {
  if (!["GET", "HEAD"].includes(req.method) || !enabled()) return false;
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  let file = path.normalize(path.join(DIST, rel));
  if (!file.startsWith(DIST)) return false; // no ../ escapes
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // single-page app: routes without a file extension get index.html
    if (path.extname(rel)) return false;
    file = path.join(DIST, "index.html");
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    "Content-Type": TYPES[ext] || "application/octet-stream",
    // hashed assets never change; index.html always revalidates
    "Cache-Control": rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
  });
  if (req.method === "HEAD") return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

module.exports = { serveFrontend, frontendBuilt: enabled, DIST };
