#!/usr/bin/env node
/**
 * Mekkana from the terminal (the desktop app — `npm run app` — runs the same stack
 * inside itself):
 *
 *   node start.js           app on http://localhost:3001 (backend serves the built React app)
 *   node start.js --dev     Vite on http://localhost:5173 with hot reload
 *   node start.js --https   dev over https (phones need it for the mic)
 *
 * The services themselves live in app/stack.js. Ctrl-C stops them all.
 */

const { startStack } = require("./app/stack");

const args = new Set(process.argv.slice(2));
const https = args.has("--https");
const dev = args.has("--dev") || https;

let stack = null;
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  console.log("[start] stopping…");
  await stack?.stop();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

startStack({ dev, https })
  .then((s) => {
    stack = s;
    console.log(`[start] open ${s.url}  (Ctrl-C stops everything)`);
  })
  .catch((e) => {
    console.log(`[start] ${e.message}`);
    process.exit(1);
  });
