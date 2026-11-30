/**
 * The Mekkana stack — starts and supervises every service. Used by both
 *   start.js         (terminal: `npm start` / `npm run dev`)
 *   app/desktop      (the Electron app runs this inside its main process)
 *
 *   ollama   local LLMs (:11434) — started if it isn't running
 *   backend  app/backend — Mekkana herself. It runs the Python models
 *            (app/vision-yolo) as its own child over private pipes — no port.
 *            With `ipc`, it's forked with a private parent↔child channel so the
 *            desktop app can serve its browser subagents directly
 *   web      Vite dev server (:5173) — dev only
 *
 * Crashed services restart with backoff. stop() ends them all.
 */

const { spawn, fork, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const net = require("net");

const ROOT = path.join(__dirname, "..");
const APP = __dirname;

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
    execFileSync("/bin/sh", ["-lc", `command -v ${bin}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** The system Node — the backend's native modules are built for it (not Electron's) */
function nodeBinary() {
  if (!process.versions.electron) return process.execPath;
  for (const p of [process.env.MEKKANA_NODE, "/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    if (!p) continue;
    try {
      execFileSync(p, ["-v"]);
      return p;
    } catch {}
  }
  try {
    return execFileSync("/bin/sh", ["-lc", "command -v node"], { encoding: "utf8" }).trim() || "node";
  } catch {
    return "node";
  }
}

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

/**
 * @param {{ dev?: boolean, https?: boolean, ipc?: boolean,
 *           onBackend?: (child) => void, log?: (name, line) => void }} opts
 */
async function startStack({ dev = false, https = false, ipc = false, onBackend, log } = {}) {
  const COLORS = { ollama: 90, models: 33, backend: 35, web: 36, start: 32 };
  const say = log || ((name, line) => process.stdout.write(`\x1b[${COLORS[name] || 37}m[${name}]\x1b[0m ${line}\n`));
  const services = [];
  let stopping = false;

  function supervise(name, cmd, argv, { cwd = ROOT, env = {}, ipcChannel = false } = {}) {
    const svc = { name, child: null, restarts: 0 };
    const startOnce = () => {
      if (stopping) return;
      const started = Date.now();
      const opts = { cwd, env: { ...process.env, FORCE_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe", ...(ipcChannel ? ["ipc"] : [])] };
      // desktop: JSON IPC (Electron's and Node's V8 can't share structured clones) and no listening port
      const child = ipcChannel
        ? fork(argv[0], argv.slice(1), { ...opts, execPath: cmd, env: { ...opts.env, MEKKANA_INTERNAL: dev ? "0" : "1" } })
        : spawn(cmd, argv, opts);
      svc.child = child;
      for (const stream of [child.stdout, child.stderr]) {
        let buf = "";
        stream.on("data", (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            say(name, buf.slice(0, i));
            buf = buf.slice(i + 1);
          }
        });
      }
      if (ipcChannel) onBackend?.(child);
      child.on("exit", (code, signal) => {
        svc.child = null;
        if (stopping) return;
        if (Date.now() - started > 60000) svc.restarts = 0;
        const wait = Math.min(30000, 1000 * 2 ** svc.restarts++);
        say(name, `exited (${signal || code}) — restarting in ${wait / 1000}s`);
        setTimeout(startOnce, wait);
      });
    };
    services.push(svc);
    startOnce();
  }

  function stop() {
    stopping = true;
    for (const s of services) s.child?.kill("SIGTERM");
    return new Promise((resolve) => {
      const hard = setTimeout(() => {
        for (const s of services) s.child?.kill("SIGKILL");
        resolve();
      }, 4000);
      const check = setInterval(() => {
        if (services.every((s) => !s.child)) {
          clearInterval(check);
          clearTimeout(hard);
          resolve();
        }
      }, 100);
    });
  }

  say("start", `Mekkana · ${dev ? (https ? "development (https)" : "development") : "app"} mode`);

  const ports = [...(ipc && !dev ? [] : [[3001, "backend"]]), ...(dev ? [[5173, "web"]] : [])];
  const busy = [];
  for (const [port, name] of ports) if (await portBusy(port)) busy.push(`  :${port} (${name}) held by: ${whoHolds(port)}`);
  if (busy.length) throw new Error(`ports already in use — is the stack already running?\n${busy.join("\n")}`);

  for (const dir of ["backend", "frontend"]) {
    if (!fs.existsSync(path.join(APP, dir, "node_modules"))) {
      say("start", `installing ${dir} dependencies…`);
      await run("npm", ["install", "--no-audit", "--no-fund"], { cwd: path.join(APP, dir) });
    }
  }

  if (await portBusy(11434)) say("ollama", "already running on :11434");
  else if (onPath("ollama")) {
    say("ollama", "starting `ollama serve`");
    supervise("ollama", "ollama", ["serve"]);
  } else say("ollama", "not installed — memory writing, planning and the browser subagent need it (https://ollama.com)");

  if (!fs.existsSync(path.join(APP, "vision-yolo/.venv/bin/python")))
    say("models", "no venv at app/vision-yolo/.venv — create it: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt");

  const front = path.join(APP, "frontend");
  if (!dev) {
    const dist = path.join(front, "dist/index.html");
    const srcTime = Math.max(...["src", "public", "index.html", "vite.config.ts", "package.json"].map((f) => newestMtime(path.join(front, f))));
    if (!fs.existsSync(dist) || fs.statSync(dist).mtimeMs < srcTime) {
      say("start", "building the frontend…");
      await run("npm", ["run", "build"], { cwd: front });
    } else say("start", "frontend build is up to date");
  }

  supervise("backend", nodeBinary(), ["server.js"], { cwd: path.join(APP, "backend"), ipcChannel: ipc });
  if (dev) supervise("web", "npx", ["vite", "--clearScreen", "false"], { cwd: front, env: https ? { JARVIS_HTTPS: "1" } : {} });

  return { stop, url: dev ? `${https ? "https" : "http"}://localhost:5173` : ipc ? "mekkana://app/" : "http://localhost:3001" };
}

module.exports = { startStack, portBusy };
