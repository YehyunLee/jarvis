/**
 * Host code-act helpers — real Mac/Jetson system stats for JARVIS.
 * Safe, allowlisted collectors only (no arbitrary shell from the agent).
 */

const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

async function sampleCpuPercent(sampleMs = 220) {
  const a = cpuTimes();
  await sleep(sampleMs);
  const b = cpuTimes();
  const idle = b.idle - a.idle;
  const total = b.total - a.total;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, (1 - idle / total) * 100));
}

async function topProcesses(limit = 5) {
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-A", "-o", "%cpu=", "-o", "comm="],
      { timeout: 2500, maxBuffer: 512 * 1024 }
    );
    const rows = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^([\d.]+)\s+(.+)$/);
        if (!m) return null;
        return { cpu: Number(m[1]), name: m[2].split("/").pop() };
      })
      .filter((r) => r && Number.isFinite(r.cpu));
    rows.sort((a, b) => b.cpu - a.cpu);
    return rows.slice(0, limit);
  } catch {
    return [];
  }
}

async function collectMetrics() {
  const cpuPct = await sampleCpuPercent();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const memPct = totalMem > 0 ? (usedMem / totalMem) * 100 : 0;
  const load = os.loadavg();
  const tops = await topProcesses(5);
  return {
    platform: os.platform(),
    hostname: os.hostname(),
    arch: os.arch(),
    cpu: {
      percent: Math.round(cpuPct * 10) / 10,
      cores: os.cpus().length,
      model: os.cpus()[0]?.model || "CPU",
      load1: load[0],
      load5: load[1],
      load15: load[2],
    },
    memory: {
      percent: Math.round(memPct * 10) / 10,
      usedGb: Math.round((usedMem / 1e9) * 100) / 100,
      totalGb: Math.round((totalMem / 1e9) * 100) / 100,
    },
    top: tops,
    at: new Date().toISOString(),
  };
}

function normalizeQuery(q) {
  return String(q || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Map natural language / intent → which slice to emphasize.
 */
function resolveIntent(query) {
  const q = normalizeQuery(query);
  if (!q) return "system";
  if (/\bcpu\b|\bprocessor\b|\bcores?\b|\bload\b/.test(q)) return "cpu";
  if (/\bram\b|\bmemory\b|\bmem\b/.test(q)) return "memory";
  if (/\bdisk\b|\bstorage\b/.test(q)) return "system";
  if (/\bsystem\b|\bstats?\b|\bhost\b|\bmachine\b/.test(q)) return "system";
  return "system";
}

/** Widget written as code — Mark II suit panel for top-left HUD mount */
function metricsHtml(metrics, intent) {
  const cpu = metrics.cpu.percent;
  const mem = metrics.memory.percent;
  const title =
    intent === "cpu"
      ? "CPU USAGE"
      : intent === "memory"
        ? "MEMORY"
        : "SYSTEM";
  const hero = intent === "memory" ? mem : cpu;
  const tops = (metrics.top || [])
    .slice(0, 4)
    .map(
      (t) =>
        `<div class="row"><span>${escapeHtml(t.name)}</span><em>${t.cpu.toFixed(1)}%</em></div>`
    )
    .join("");

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{height:100%;background:transparent}
  body{font-family:"Space Mono",ui-monospace,monospace;color:#7dfff8;
    padding:12px 14px 14px;min-width:240px}
  .eyebrow{font-size:9px;letter-spacing:.28em;opacity:.45;margin-bottom:6px}
  h1{font-size:11px;letter-spacing:.24em;color:#00fff7;font-weight:400;margin-bottom:8px}
  .hero{font-size:36px;letter-spacing:.03em;color:#00fff7;line-height:1;
    text-shadow:0 0 14px rgba(0,255,247,.5)}
  .unit{font-size:11px;letter-spacing:.16em;opacity:.55;margin-left:6px}
  .sub{font-size:9px;opacity:.5;letter-spacing:.1em;margin:8px 0 10px}
  .bar{height:3px;background:rgba(0,255,247,.12);margin-bottom:12px;overflow:hidden}
  .bar>i{display:block;height:100%;width:${Math.min(100, hero)}%;background:#00fff7;
    box-shadow:0 0 8px rgba(0,255,247,.55)}
  .grid{display:grid;gap:5px;font-size:10px;margin-bottom:10px}
  .grid div{display:flex;justify-content:space-between;gap:10px}
  .grid em{font-style:normal;opacity:.45;letter-spacing:.12em}
  .grid strong{font-weight:400;color:#e8fff9}
  .toplabel{font-size:9px;letter-spacing:.18em;opacity:.45;margin-bottom:4px}
  .row{display:flex;justify-content:space-between;gap:8px;font-size:9px;
    padding:2px 0;border-top:1px solid rgba(0,255,247,.1)}
  .row span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .row em{font-style:normal;color:#00fff7}
</style></head><body>
  <div class="eyebrow">HOST · CODE-ACT</div>
  <h1>${title}</h1>
  <div><span class="hero">${hero.toFixed(1)}</span><span class="unit">%</span></div>
  <div class="sub">${escapeHtml(metrics.hostname)} · ${metrics.cpu.cores} cores</div>
  <div class="bar"><i></i></div>
  <div class="grid">
    <div><em>CPU</em><strong>${cpu.toFixed(1)}%</strong></div>
    <div><em>MEM</em><strong>${mem.toFixed(1)}% · ${metrics.memory.usedGb}/${metrics.memory.totalGb} GB</strong></div>
    <div><em>LOAD</em><strong>${metrics.cpu.load1.toFixed(2)} / ${metrics.cpu.load5.toFixed(2)} / ${metrics.cpu.load15.toFixed(2)}</strong></div>
  </div>
  <div class="toplabel">TOP</div>
  ${tops || '<div class="row"><span>—</span></div>'}
</body></html>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** How a person would say a percentage: "about 11 percent", "just under half" */
function sayPercent(p) {
  const n = Math.round(Number(p) || 0);
  if (n <= 2) return "barely anything";
  if (n >= 47 && n <= 53) return "about half";
  if (n >= 97) return "pretty much maxed out";
  return `about ${n} percent`;
}

function busyness(p) {
  const n = Number(p) || 0;
  if (n < 25) return "it's pretty relaxed";
  if (n < 60) return "it's moderately busy";
  if (n < 85) return "it's working hard";
  return "it's really struggling";
}

/** Spoken summary — rounded and conversational, never a wall of decimals */
function spokenSummary(metrics, intent) {
  const cpu = metrics.cpu.percent;
  const mem = metrics.memory.percent;
  const used = Math.round(Number(metrics.memory.usedGb) || 0);
  const total = Math.round(Number(metrics.memory.totalGb) || 0);
  if (intent === "memory") {
    return `Memory's at ${sayPercent(mem)} — roughly ${used} of ${total} gigs in use${mem > 85 ? ", so it's getting tight" : ""}.`;
  }
  if (intent === "cpu") {
    return `CPU's at ${sayPercent(cpu)} across ${metrics.cpu.cores} cores — ${busyness(cpu)}.`;
  }
  return `CPU's at ${sayPercent(cpu)} and memory's at ${sayPercent(mem)} — overall ${busyness(Math.max(cpu, mem * 0.8))}.`;
}

async function runCodeAct(query, { save = true } = {}) {
  const intent = resolveIntent(query);
  const metrics = await collectMetrics();
  const title =
    intent === "cpu" ? "CPU" : intent === "memory" ? "MEMORY" : "SYSTEM";
  const html = metricsHtml(metrics, intent);

  let saved = null;
  if (save) {
    // Lazy require — agent owns persistence of widgets written as code
    const { saveWidget } = require("./agent-widgets");
    saved = saveWidget({
      html,
      title,
      intent,
      query: String(query || ""),
      metrics,
    });
  }

  return {
    ok: true,
    intent,
    query: String(query || ""),
    metrics,
    title,
    html,
    speech: spokenSummary(metrics, intent),
    saved: Boolean(saved),
    widget: saved
      ? {
          id: saved.id,
          path: saved.path,
          file: saved.file,
          title: saved.title,
          savedAt: saved.savedAt,
        }
      : null,
  };
}

module.exports = {
  collectMetrics,
  runCodeAct,
  resolveIntent,
};
