/**
 * Mekkana's AI kernel — background work as OS-style processes.
 *
 *   init (PID 1)   the chat agent. Everything she delegates is its child.
 *   programs       executables a process can run: think, browser, memory.search …
 *   processes      PID, PPID, state, nice (priority), resource class, timeout,
 *                  AbortSignal, log ring, result / exit code
 *   scheduler      priority run queue + resource slots (llm ×1, browser ×3, cpu ×4)
 *   wait()         a parent blocks on a child and RELEASES its slot while blocked
 *   signals        SIGTERM (abort, grace period) → SIGKILL; kill() reaches children
 *   zombies        exited processes keep their result until init reaps (delivers) it
 *   daemons        long-lived supervised services, restarted with backoff on crash
 *   /proc          ps(), proc(pid) — introspection
 *   process table  persisted (data/kernel.db); a backend restart = reboot:
 *                  anything that was running is marked "lost"
 *
 * Lifecycle:  NEW → READY ⇄ RUNNING → BLOCKED (waiting on child) → … → EXITED | FAILED | KILLED | LOST
 *                                                                        └─ zombie until reaped
 *
 * The kernel never talks to the user. It emits events; the backend decides how
 * results reach the conversation (see server.js "task delivery").
 */

const EventEmitter = require("events");
const path = require("path");
const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.join(__dirname, "..", "data");
const LOG_LINES = 50;
const KILL_GRACE_MS = 3000;
const DEFAULT_SLOTS = { llm: 1, browser: 3, cpu: 4 }; // browser: parallel pages in one Chromium
const TERMINAL = new Set(["exited", "failed", "killed", "lost"]);

class Kernel extends EventEmitter {
  /**
   * @param {{ dbPath?: string, slots?: Record<string, number>, services?: object, log?: (s: string) => void }} opts
   *   services — what programs may use (infra, memory, …), passed to every process context
   */
  constructor({ dbPath = path.join(DATA_DIR, "kernel.db"), slots = DEFAULT_SLOTS, services = {}, log } = {}) {
    super();
    this.log = log || (() => {});
    this.services = services;
    this.slots = { ...slots };
    this.used = Object.fromEntries(Object.keys(slots).map((k) => [k, 0]));
    this.programs = new Map();
    this.daemons = new Map();
    this.procs = new Map(); // live + zombie processes
    this.runQueue = []; // READY pids, ordered by (nice, seq)
    this.seq = 0;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS procs (
        pid INTEGER PRIMARY KEY, ppid INTEGER, program TEXT NOT NULL, args TEXT, title TEXT,
        state TEXT NOT NULL, nice INTEGER NOT NULL, resource TEXT,
        created REAL, started REAL, ended REAL, exit_code INTEGER,
        result TEXT, error TEXT, log TEXT, reaped INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS procs_state ON procs(state);
      CREATE INDEX IF NOT EXISTS procs_unreaped ON procs(reaped, ended);
    `);
    // reboot: whatever was in flight when the backend stopped is gone
    const lost = this.db.prepare("UPDATE procs SET state = 'lost', exit_code = -1, ended = ?, error = 'backend restarted' WHERE state NOT IN ('exited','failed','killed','lost')").run(Date.now() / 1000).changes;
    this.nextPid = Math.max(2, (this.db.prepare("SELECT MAX(pid) AS m FROM procs").get().m || 1) + 1);
    if (lost) this.log(`[Kernel] boot: ${lost} process(es) lost in the restart`);
    this.log(`[Kernel] boot · slots ${Object.entries(this.slots).map(([k, v]) => `${k}×${v}`).join(" ")}`);
  }

  // ── programs (executables) ──────────────────────────────────────
  /**
   * @param {{ name: string, describe: string, resource?: string, nice?: number, timeoutMs?: number,
   *           main: (ctx: object, args: object) => Promise<any> }} program
   */
  register(program) {
    this.programs.set(program.name, { resource: "cpu", nice: 10, timeoutMs: 120000, ...program });
  }

  // ── processes ───────────────────────────────────────────────────
  /** Start a process. Returns its PID immediately (the caller does not wait). */
  spawn(programName, args = {}, { ppid = 1, nice, title } = {}) {
    const prog = this.programs.get(programName);
    if (!prog) throw new Error(`no such program: ${programName}`);
    const pid = this.nextPid++;
    const p = {
      pid,
      ppid,
      program: programName,
      args,
      title: String(title || args.task || args.query || programName).slice(0, 160),
      state: "new",
      nice: nice ?? prog.nice,
      resource: prog.resource,
      timeoutMs: prog.timeoutMs,
      created: Date.now(),
      started: null,
      ended: null,
      exitCode: null,
      result: null,
      error: null,
      log: [],
      children: new Set(),
      abort: new AbortController(),
      waiters: [],
      seq: this.seq++,
    };
    this.procs.get(ppid)?.children.add(pid);
    this.procs.set(pid, p);
    this.persist(p);
    this.log(`[Kernel] spawn ${pid} (${programName}) ppid=${ppid} nice=${p.nice}: ${p.title}`);
    this.emit("spawn", this.view(p));
    this.ready(p);
    return pid;
  }

  ready(p) {
    p.state = "ready";
    this.runQueue.push(p.pid);
    this.runQueue.sort((a, b) => {
      const pa = this.procs.get(a);
      const pb = this.procs.get(b);
      return pa.nice - pb.nice || pa.seq - pb.seq;
    });
    this.schedule();
  }

  /** Scheduler: start READY processes whose resource class has a free slot (by priority) */
  schedule() {
    for (let i = 0; i < this.runQueue.length; ) {
      const p = this.procs.get(this.runQueue[i]);
      if (!p || p.state !== "ready") {
        this.runQueue.splice(i, 1);
        continue;
      }
      if (this.used[p.resource] < (this.slots[p.resource] ?? 1)) {
        this.runQueue.splice(i, 1);
        this.used[p.resource] = (this.used[p.resource] || 0) + 1;
        if (p.resume) {
          const r = p.resume;
          p.resume = null;
          p.state = "running";
          r(); // a woken waiter continues where it blocked
        } else {
          void this.run(p);
        }
        continue;
      }
      i++;
    }
  }

  release(p) {
    this.used[p.resource] = Math.max(0, (this.used[p.resource] || 0) - 1);
  }

  async run(p) {
    const prog = this.programs.get(p.program);
    p.state = "running";
    p.started = Date.now();
    this.persist(p);
    this.emit("start", this.view(p));
    const timer = p.timeoutMs ? setTimeout(() => this.kill(p.pid, "SIGTERM", "timeout"), p.timeoutMs) : null;
    timer?.unref?.();
    try {
      const result = await prog.main(this.context(p), p.args);
      if (p.state !== "killed") this.exit(p, 0, result);
    } catch (e) {
      if (p.state === "killed") return;
      if (p.terminating) this.finishKilled(p, "SIGTERM", p.terminating, 143);
      else this.exit(p, 1, null, e?.message || String(e));
    } finally {
      clearTimeout(timer);
    }
  }

  /** What a running program can do (its "syscalls") */
  context(p) {
    const kernel = this;
    return {
      pid: p.pid,
      signal: p.abort.signal,
      services: this.services,
      log: (line) => kernel.plog(p, line),
      /** progress message to init (shown on the HUD log; not spoken) */
      send: (msg) => kernel.emit("message", { pid: p.pid, program: p.program, msg: String(msg).slice(0, 300) }),
      /** fork + exec a child; returns its pid */
      spawn: (program, args, opts = {}) => kernel.spawn(program, args, { ...opts, ppid: p.pid, nice: opts.nice ?? p.nice }),
      /** block until the child exits; this process gives up its slot meanwhile */
      wait: (pid) => kernel.waitFor(p, pid),
    };
  }

  async waitFor(parent, pid) {
    const child = this.procs.get(pid);
    if (!child) throw new Error(`wait: no such process ${pid}`);
    if (!TERMINAL.has(child.state)) {
      parent.state = "blocked";
      this.release(parent);
      this.schedule(); // someone else can use the slot
      await new Promise((res) => child.waiters.push(res));
      if (TERMINAL.has(parent.state)) throw new Error("killed while waiting");
      // runnable again: back into the queue for a slot
      await new Promise((res, rej) => {
        parent.resume = res;
        parent.resumeReject = rej;
        this.ready(parent);
      });
      parent.resumeReject = null;
    }
    return { code: child.exitCode, result: child.result, error: child.error };
  }

  plog(p, line) {
    p.log.push(`${new Date().toISOString().slice(11, 19)} ${String(line).slice(0, 300)}`);
    if (p.log.length > LOG_LINES) p.log.shift();
  }

  exit(p, code, result, error = null) {
    if (TERMINAL.has(p.state)) return;
    const wasRunning = p.state === "running";
    p.state = code === 0 ? "exited" : "failed";
    p.exitCode = code;
    p.result = result ?? null;
    p.error = error;
    p.ended = Date.now();
    if (wasRunning) this.release(p);
    this.persist(p);
    this.log(`[Kernel] exit ${p.pid} (${p.program}) code=${code}${error ? ` · ${error}` : ""} · ${((p.ended - (p.started || p.created)) / 1000).toFixed(1)}s`);
    for (const w of p.waiters.splice(0)) w();
    this.emit("exit", this.view(p)); // zombie until reaped
    this.schedule();
  }

  /** Signals. SIGTERM: abort + grace; SIGKILL: gone now. Children first (process group). */
  kill(pid, sig = "SIGTERM", why = "signal") {
    const p = this.procs.get(pid);
    if (!p || TERMINAL.has(p.state)) return false;
    for (const c of p.children) this.kill(c, sig, `parent ${pid} ${why}`);
    if (sig === "SIGTERM" && p.state === "running") {
      p.terminating = why;
      p.abort.abort(new Error(why));
      this.plog(p, `SIGTERM (${why})`);
      setTimeout(() => this.kill(pid, "SIGKILL", why), KILL_GRACE_MS).unref?.();
      return true;
    }
    return this.finishKilled(p, sig, why, 137);
  }

  /** A process ended by a signal (SIGTERM honoured → 143, SIGKILL → 137) */
  finishKilled(p, sig, why, code) {
    if (TERMINAL.has(p.state)) return false;
    const pid = p.pid;
    const wasRunning = p.state === "running";
    if (!p.abort.signal.aborted) p.abort.abort(new Error(why));
    p.state = "killed";
    p.exitCode = code;
    p.error = why;
    p.ended = Date.now();
    if (wasRunning) this.release(p);
    this.runQueue = this.runQueue.filter((x) => x !== pid);
    if (p.resumeReject) {
      const rej = p.resumeReject;
      p.resume = p.resumeReject = null;
      rej(new Error("killed"));
    }
    this.persist(p);
    this.log(`[Kernel] kill ${pid} (${p.program}) ${sig} · ${why}`);
    for (const w of p.waiters.splice(0)) w();
    this.emit("exit", this.view(p));
    this.schedule();
    return true;
  }

  /** Resolves with the process view once it has exited (for callers outside the kernel) */
  exited(pid) {
    const p = this.procs.get(pid);
    if (!p) return Promise.resolve(this.proc(pid));
    if (TERMINAL.has(p.state)) return Promise.resolve(this.view(p));
    return new Promise((res) => p.waiters.push(() => res(this.view(p))));
  }

  /** init collected the result (it was delivered) — the zombie can go */
  reap(pid) {
    const p = this.procs.get(pid);
    this.db.prepare("UPDATE procs SET reaped = 1 WHERE pid = ?").run(pid);
    if (p && TERMINAL.has(p.state)) {
      this.procs.get(p.ppid)?.children.delete(pid);
      this.procs.delete(pid);
    }
  }

  /** Finished children of init that were never delivered (e.g. she was on standby) */
  unreaped(ppid = 1) {
    return this.db
      .prepare("SELECT pid, program, title, state, exit_code, result, error, ended FROM procs WHERE reaped = 0 AND ppid = ? AND ended IS NOT NULL ORDER BY ended")
      .all(ppid)
      .map((r) => ({ ...r, result: r.result ? JSON.parse(r.result) : null }));
  }

  persist(p) {
    this.db
      .prepare(
        `INSERT INTO procs (pid, ppid, program, args, title, state, nice, resource, created, started, ended, exit_code, result, error, log)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pid) DO UPDATE SET state = excluded.state, started = excluded.started, ended = excluded.ended,
           exit_code = excluded.exit_code, result = excluded.result, error = excluded.error, log = excluded.log`
      )
      .run(
        p.pid, p.ppid, p.program, JSON.stringify(p.args).slice(0, 4000), p.title, p.state, p.nice, p.resource,
        p.created / 1000, p.started ? p.started / 1000 : null, p.ended ? p.ended / 1000 : null, p.exitCode,
        p.result == null ? null : JSON.stringify(p.result).slice(0, 20000), p.error, JSON.stringify(p.log)
      );
  }

  // ── daemons (supervised services) ───────────────────────────────
  /**
   * @param {{ name: string, describe: string, intervalMs: number, run: (ctx: object) => Promise<void>|void }} d
   */
  daemon(d) {
    const s = { ...d, state: "running", runs: 0, crashes: 0, lastError: null, lastRun: null, backoffMs: d.intervalMs, timer: null };
    this.daemons.set(d.name, s);
    const loop = async () => {
      if (s.state === "stopped") return;
      try {
        s.lastRun = Date.now();
        await d.run({ name: d.name, services: this.services, log: (l) => this.log(`[${d.name}] ${l}`) });
        s.runs++;
        s.backoffMs = d.intervalMs;
      } catch (e) {
        s.crashes++;
        s.lastError = e?.message || String(e);
        s.backoffMs = Math.min(s.backoffMs * 2, 10 * 60 * 1000); // supervisor: back off, then restart
        this.log(`[Kernel] daemon ${d.name} crashed (${s.lastError}) — restarting in ${Math.round(s.backoffMs / 1000)}s`);
      }
      s.timer = setTimeout(loop, s.backoffMs);
      s.timer.unref?.();
    };
    s.timer = setTimeout(loop, d.startDelayMs ?? d.intervalMs);
    s.timer.unref?.();
    this.log(`[Kernel] daemon ${d.name} started (every ${Math.round(d.intervalMs / 1000)}s)`);
  }

  // ── /proc ───────────────────────────────────────────────────────
  view(p) {
    return {
      pid: p.pid,
      ppid: p.ppid,
      program: p.program,
      title: p.title,
      state: p.state,
      nice: p.nice,
      resource: p.resource,
      age_s: Math.round((Date.now() - p.created) / 1000),
      run_s: p.started ? Math.round(((p.ended || Date.now()) - p.started) / 1000) : 0,
      exit_code: p.exitCode,
      result: p.result,
      error: p.error,
      children: [...p.children],
    };
  }

  ps({ all = false } = {}) {
    const live = [...this.procs.values()].filter((p) => all || !TERMINAL.has(p.state)).map((p) => this.view(p));
    const daemons = [...this.daemons.values()].map((d) => ({
      name: d.name,
      describe: d.describe,
      state: d.state,
      runs: d.runs,
      crashes: d.crashes,
      last_error: d.lastError,
      last_run_s: d.lastRun ? Math.round((Date.now() - d.lastRun) / 1000) : null,
    }));
    return {
      init: { pid: 1, program: "init (chat agent)" },
      processes: live,
      run_queue: this.runQueue,
      slots: Object.fromEntries(Object.keys(this.slots).map((k) => [k, `${this.used[k] || 0}/${this.slots[k]}`])),
      daemons,
      programs: [...this.programs.values()].map((p) => ({ name: p.name, resource: p.resource, describe: p.describe })),
    };
  }

  proc(pid) {
    const p = this.procs.get(pid);
    if (p) return { ...this.view(p), args: p.args, log: p.log };
    const r = this.db.prepare("SELECT * FROM procs WHERE pid = ?").get(pid);
    return r ? { ...r, args: JSON.parse(r.args || "{}"), result: r.result ? JSON.parse(r.result) : null, log: JSON.parse(r.log || "[]") } : null;
  }

  /** Recent history (newest first), for "what have you been working on?" */
  history(limit = 10) {
    return this.db.prepare("SELECT pid, program, title, state, exit_code, ended FROM procs WHERE ppid = 1 ORDER BY pid DESC LIMIT ?").all(limit);
  }
}

module.exports = { Kernel, TERMINAL };
