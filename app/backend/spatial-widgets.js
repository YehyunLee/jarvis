/**
 * Spatial AR widgets — OOP factory for the white/CSS3D panels the agent draws.
 * One kind = one live panel (no repeats). HTML is dark JARVIS chrome, not blank white.
 */

class SpatialWidget {
  /**
   * @param {{ kind: string, title: string }} opts
   */
  constructor({ kind, title }) {
    this.kind = String(kind || "panel").toLowerCase();
    this.title = String(title || this.kind.toUpperCase()).slice(0, 48);
  }

  /** Shared Mark II shell — dark void, cyan type */
  shell(bodyInner, extraCss = "") {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{height:100%;background:#02080c;color:#7dfff8;
    font-family:"Space Mono",ui-monospace,monospace}
  body{padding:16px 18px}
  h1{font-size:13px;letter-spacing:.22em;color:#00fff7;font-weight:400;
    margin-bottom:12px;text-shadow:0 0 8px rgba(0,255,247,.4)}
  .sub{font-size:10px;opacity:.55;letter-spacing:.08em;margin-bottom:10px}
  .hero{font-size:28px;color:#00fff7;letter-spacing:.04em;
    text-shadow:0 0 12px rgba(0,255,247,.45);margin:4px 0 8px}
  .row{display:flex;gap:10px;margin-top:10px;flex-wrap:wrap}
  .stat{flex:1;min-width:70px;padding:8px;background:rgba(0,255,247,.06);
    border:1px solid rgba(0,255,247,.28);font-size:10px;text-align:center}
  .stat strong{display:block;margin-top:4px;color:#e8fff9;font-weight:400;font-size:12px}
  .item{border-left:2px solid #00fff7;padding:6px 10px;margin:8px 0;
    background:rgba(0,255,247,.04)}
  .item h3{margin:0 0 2px;font-size:11px;color:#e8fff9;font-weight:400}
  .item p{margin:0;font-size:9px;opacity:.55}
  .bar-row{margin:8px 0}
  .label{font-size:9px;letter-spacing:.12em;opacity:.55;margin-bottom:3px}
  .bar{height:6px;background:rgba(0,255,247,.12);overflow:hidden}
  .bar>i{display:block;height:100%;background:#00fff7;box-shadow:0 0 6px rgba(0,255,247,.5)}
  .val{font-size:9px;opacity:.65;margin-top:2px}
  ${extraCss}
</style></head><body>
  <h1>${escapeHtml(this.title)}</h1>
  ${bodyInner}
</body></html>`;
  }

  /** @returns {string} */
  render() {
    return this.shell(`<p class="sub">Widget · ${escapeHtml(this.kind)}</p>`);
  }

  toToolPayload() {
    return {
      panel: this.kind,
      title: this.title,
      html_file: this.render(),
      widget_key: this.kind,
      layout: "arc",
    };
  }
}

class WeatherWidget extends SpatialWidget {
  constructor(data = {}) {
    super({ kind: "weather", title: "WEATHER" });
    this.temp = data.temp ?? "22°C";
    this.summary = data.summary ?? "Partly Cloudy · Toronto, ON";
    this.humidity = data.humidity ?? "65%";
    this.wind = data.wind ?? "12 km/h";
    this.sunrise = data.sunrise ?? "6:42 AM";
  }
  render() {
    return this.shell(`
      <div class="hero">${escapeHtml(this.temp)}</div>
      <p class="sub">${escapeHtml(this.summary)}</p>
      <div class="row">
        <div class="stat">Humidity<strong>${escapeHtml(this.humidity)}</strong></div>
        <div class="stat">Wind<strong>${escapeHtml(this.wind)}</strong></div>
        <div class="stat">Sunrise<strong>${escapeHtml(this.sunrise)}</strong></div>
      </div>`);
  }
}

class NewsWidget extends SpatialWidget {
  constructor(data = {}) {
    super({ kind: "news", title: "LIVE NEWS" });
    this.items = Array.isArray(data.items)
      ? data.items
      : [
          { h: "AI Breakthrough Surpasses Human Benchmarks", p: "2 min ago · Technology" },
          { h: "Space Mission Deploys Telescope Array", p: "15 min ago · Science" },
          { h: "Markets React to Economic Summit", p: "1 hr ago · Finance" },
        ];
  }
  render() {
    const items = this.items
      .slice(0, 5)
      .map(
        (it) =>
          `<div class="item"><h3>${escapeHtml(it.h || it.title || "—")}</h3><p>${escapeHtml(it.p || it.meta || "")}</p></div>`
      )
      .join("");
    return this.shell(items);
  }
}

class StatsWidget extends SpatialWidget {
  constructor(data = {}) {
    super({ kind: "stats", title: "SYSTEM STATS" });
    this.cpu = Number(data.cpu) || 72;
    this.mem = Number(data.mem) || 58;
    this.gpu = Number(data.gpu) || 45;
    this.memLabel = data.memLabel || "9.3GB / 16GB";
  }
  render() {
    return this.shell(`
      <div class="bar-row"><div class="label">CPU</div>
        <div class="bar"><i style="width:${clampPct(this.cpu)}%"></i></div>
        <div class="val">${this.cpu.toFixed(0)}%</div></div>
      <div class="bar-row"><div class="label">Memory</div>
        <div class="bar"><i style="width:${clampPct(this.mem)}%"></i></div>
        <div class="val">${escapeHtml(this.memLabel)}</div></div>
      <div class="bar-row"><div class="label">GPU</div>
        <div class="bar"><i style="width:${clampPct(this.gpu)}%"></i></div>
        <div class="val">${this.gpu.toFixed(0)}%</div></div>`);
  }
}

class HelpWidget extends SpatialWidget {
  constructor() {
    super({ kind: "help", title: "HOW TO USE" });
  }
  render() {
    return this.shell(`
      <div class="item"><h3>← → Spin panels</h3><p>Carousel</p></div>
      <div class="item"><h3>↑ ↓ Focus</h3><p>Choose a panel</p></div>
      <div class="item"><h3>Esc Close</h3><p>Focused panel</p></div>
      <p class="sub" style="margin-top:12px">Phone · desktop · smart TV</p>`);
  }
}

class CalendarWidget extends SpatialWidget {
  constructor(data = {}) {
    super({ kind: "calendar", title: "TODAY" });
    this.events = Array.isArray(data.events)
      ? data.events
      : [
          { when: "9:00 AM", what: "Morning briefing" },
          { when: "12:30 PM", what: "Lunch" },
          { when: "3:00 PM", what: "Systems check" },
          { when: "7:00 PM", what: "Evening review" },
        ];
  }
  render() {
    const rows = this.events
      .slice(0, 6)
      .map(
        (e) =>
          `<div class="item"><h3>${escapeHtml(e.when)}</h3><p>${escapeHtml(e.what)}</p></div>`
      )
      .join("");
    return this.shell(rows);
  }
}

class ClockWidget extends SpatialWidget {
  constructor() {
    super({ kind: "clock", title: "LOCAL TIME" });
  }
  render() {
    const now = new Date();
    const time = now.toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const date = now.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    return this.shell(`
      <div class="hero">${escapeHtml(time)}</div>
      <p class="sub">${escapeHtml(date)}</p>`);
  }
}

class NotesWidget extends SpatialWidget {
  constructor(data = {}) {
    super({ kind: "notes", title: "NOTES" });
    this.lines = Array.isArray(data.lines)
      ? data.lines
      : ["Operator notes", "Ask JARVIS to update"];
  }
  render() {
    const rows = this.lines
      .slice(0, 8)
      .map((l) => `<div class="item"><h3>${escapeHtml(l)}</h3></div>`)
      .join("");
    return this.shell(rows);
  }
}

const REGISTRY = {
  weather: WeatherWidget,
  news: NewsWidget,
  stats: StatsWidget,
  help: HelpWidget,
  calendar: CalendarWidget,
  clock: ClockWidget,
  notes: NotesWidget,
};

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function clampPct(n) {
  return Math.max(0, Math.min(100, Number(n) || 0));
}

/**
 * @param {string} kind
 * @param {object} [data]
 * @returns {SpatialWidget|null}
 */
function createSpatialWidget(kind, data) {
  const key = String(kind || "")
    .toLowerCase()
    .trim();
  const Cls = REGISTRY[key];
  if (!Cls) return null;
  return new Cls(data);
}

function listSpatialKinds() {
  return Object.keys(REGISTRY);
}

/** HTML for a preset panel kind (agent render_html_file panel=…) */
function panelHtml(kind, data) {
  const w = createSpatialWidget(kind, data);
  return w ? w.render() : null;
}

module.exports = {
  SpatialWidget,
  WeatherWidget,
  NewsWidget,
  StatsWidget,
  HelpWidget,
  CalendarWidget,
  ClockWidget,
  NotesWidget,
  createSpatialWidget,
  listSpatialKinds,
  panelHtml,
  REGISTRY,
};
