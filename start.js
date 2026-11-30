#!/usr/bin/env node
/**
 * Mekkana — one command runs everything.
 *
 *   node start.js           app on http://localhost:3001 (backend serves the built React app;
 *                           rebuilds it first if the source changed)
 *   node start.js --dev     development: Vite on http://localhost:5173 with hot reload
 *   node start.js --https   development over https (phones need it for the mic)
 *
 * Services:
 *   ollama   local LLMs (:11434) — started if it isn't running
 *   models   app/vision-yolo — Python model inference: vision, faces, voice, whisper, embeddings (:8010)
 *   backend  app/backend — world state, voice routing, memory, the AI kernel and its
 *            subagent swarm (code_act, think, weather, news, browser, memory.search) (:3001)
 *   web      Vite dev server (:5173) — only with --dev / --https
 *
 * A service that crashes is restarted (with backoff). Ctrl-C stops them all.
 */

const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const net = require("net");

const ROOT = __dirname;
const APP = path.join(ROOT, "app");
const args = new Set(process.argv.slice(2));
const HTTPS = args.has("--https");
const DEV = args.has("--dev") || HTTPS;

const COLORS = { ollama: 90, models: 33, backend: 35, web: 36, start: 32 };
const say = (name, line) => process.stdout.write(`\x1b[${COLORS[name] || 37}m[${name}]\x1b[0m ${line}\n`);

/* ── helpers ─────────────────────────────────────────────────────────────── */

const portBusy = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });

function whoHolds(port) {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).split("\n")[1]?.trim() || "?";
  } catch {
    return "?";
  }
}

const onPath = (bin) => {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

function newestMtime(p) {
  if (!fs.existsSync(p)) return 0;
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  let m = 0;
  for (const f of fs.readdirSync(p)) if (f !== "node_modules") m = Math.max(m, newestMtime(path.join(p, f)));
  return m;
}

function run(cmd, argv, opts) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, argv, { stdio: "inherit", ...opts });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${argv.join(" ")} exited ${code}`))));
  });
}

/* ── supervised services ─────────────────────────────────────────────────── */

const services = [];
let stopping = false;

function supervise(name, cmd, argv, { cwd = ROOT, env = {} } = {}) {
  const svc = { name, child: null, restarts: 0 };
  const startOnce = () => {
    if (stopping) return;
    const started = Date.now();
    const child = spawn(cmd, argv, { cwd, env: { ...process.env, FORCE_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    svc.child = child;
    const pipe = (stream) => {
      let buf = "";
      stream.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          say(name, buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on("exit", (code, signal) => {
      svc.child = null;
      if (stopping) return;
      if (Date.now() - started > 60000) svc.restarts = 0; // it ran fine for a while
      const wait = Math.min(30000, 1000 * 2 ** svc.restarts++);
      say(name, `exited (${signal || code}) — restarting in ${wait / 1000}s`);
      setTimeout(startOnce, wait);
    });
  };
  services.push(svc);
  startOnce();
}

function stopAll() {
  if (stopping) return;
  stopping = true;
  say("start", "stopping…");
  for (const s of services) s.child?.kill("SIGTERM");
  setTimeout(() => {
    for (const s of services) s.child?.kill("SIGKILL");
    process.exit(0);
  }, 4000).unref();
  const check = setInterval(() => services.every((s) => !s.child) && (clearInterval(check), process.exit(0)), 100);
}
process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);

/* ── boot ────────────────────────────────────────────────────────────────── */

(async () => {
  say("start", `Mekkana · ${DEV ? (HTTPS ? "development (https)" : "development") : "app"} mode`);

  // our ports must be free (another copy of the stack is usually the culprit)
  const ports = [
    [3001, "backend"],
    [8010, "models"],
    ...(DEV ? [[5173, "web"]] : []),
  ];
  const busy = [];
  for (const [port, name] of ports) if (await portBusy(port)) busy.push(`  :${port} (${name}) held by: ${whoHolds(port)}`);
  if (busy.length) {
    say("start", `ports already in use — is the stack already running?\n${busy.join("\n")}\nStop it (Ctrl-C there, or kill those processes) and try again.`);
    process.exit(1);
  }

  // first run: dependencies
  for (const dir of ["backend", "frontend"]) {
    if (!fs.existsSync(path.join(APP, dir, "node_modules"))) {
      say("start", `installing ${dir} dependencies…`);
      await run("npm", ["install", "--no-audit", "--no-fund"], { cwd: path.join(APP, dir) });
    }
  }

  // local LLMs
  if (await portBusy(11434)) say("ollama", "already running on :11434");
  else if (onPath("ollama")) {
    say("ollama", "starting `ollama serve`");
    supervise("ollama", "ollama", ["serve"]);
  } else say("ollama", "not installed — memory writing, planning and the browser subagent need it (https://ollama.com)");

  // Python model service
  const yolo = path.join(APP, "vision-yolo");
  const uvicorn = path.join(yolo, ".venv/bin/uvicorn");
  if (!fs.existsSync(uvicorn)) say("models", `no venv at ${path.relative(ROOT, yolo)}/.venv — create it: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`);
  else supervise("models", uvicorn, ["main:app", "--host", "127.0.0.1", "--port", "8010", ...(DEV ? ["--reload"] : [])], { cwd: yolo });

  // the React app: Vite in dev, otherwise a fresh build the backend serves
  const front = path.join(APP, "frontend");
  if (!DEV) {
    const dist = path.join(front, "dist/index.html");
    const srcTime = Math.max(...["src", "public", "index.html", "vite.config.ts", "package.json"].map((f) => newestMtime(path.join(front, f))));
    if (!fs.existsSync(dist) || fs.statSync(dist).mtimeMs < srcTime) {
      say("start", "building the frontend…");
      await run("npm", ["run", "build"], { cwd: front });
    } else say("start", "frontend build is up to date");
  }

  // backend (serves the app itself when not in dev)
  supervise("backend", process.execPath, ["server.js"], { cwd: path.join(APP, "backend") });

  if (DEV) supervise("web", "npx", ["vite", "--clearScreen", "false"], { cwd: front, env: HTTPS ? { JARVIS_HTTPS: "1" } : {} });

  say("start", DEV ? `open ${HTTPS ? "https" : "http"}://localhost:5173  (Ctrl-C stops everything)` : "open http://localhost:3001  (Ctrl-C stops everything)");
})().catch((e) => {
  say("start", `failed: ${e.message}`);
  stopAll();
});
