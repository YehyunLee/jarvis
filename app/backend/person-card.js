/**
 * Person card — the HUD widget shown when the AI names, recalls or looks at
 * someone. Rendered here (backend owns the screen) and pushed as ui.widget.
 * Photos are inlined as data URIs because the widget runs in a sandboxed iframe.
 */

const fs = require("fs");

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function photoData(faces, uid) {
  try {
    const p = faces.db.photoPath(uid);
    if (!p) return null;
    return `data:image/jpeg;base64,${fs.readFileSync(p).toString("base64")}`;
  } catch {
    return null;
  }
}

function when(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
    " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function card(faces, m, inView) {
  const photo = photoData(faces, m.uid);
  const notes = (m.notes || []).slice(-5);
  return `
  <section class="p">
    <div class="ph">${photo ? `<img src="${photo}" alt="">` : `<span>?</span>`}</div>
    <div class="info">
      <div class="name">${esc(m.name || m.identity)}${m.name ? "" : ` <em>unnamed</em>`}</div>
      <div class="tag">${inView ? "IN VIEW · " : ""}ID ${esc(m.uid)}</div>
      <dl>
        <dt>FIRST MET</dt><dd>${esc(when(m.first_met))}</dd>
        <dt>SEEN</dt><dd>${esc(m.times_seen)}×</dd>
        ${m.previous_visit ? `<dt>LAST VISIT</dt><dd>${esc(when(m.previous_visit))}</dd>` : ""}
      </dl>
      ${notes.length ? `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : `<div class="none">No notes yet</div>`}
    </div>
  </section>`;
}

// Layout numbers for cardsHeight() — keep in step with the CSS below
const NOTE_CHARS_PER_LINE = 27; // ~200px of 12px mono beside the photo
const LINE = 16;

/** One card's height in px (the widget iframe is sized to fit, no empty space) */
function cardHeight(m) {
  const notes = (m.notes || []).slice(-5);
  const rows = 2 + (m.previous_visit ? 1 : 0); // FIRST MET, SEEN, LAST VISIT
  const notesH = notes.length
    ? notes.reduce((h, n) => h + LINE * Math.max(1, Math.ceil(String(n).length / NOTE_CHARS_PER_LINE)), 0)
    : 14;
  const info = 23 + 20 + rows * LINE + 6 + notesH;
  return 16 + Math.max(92, info);
}

/** Height of the whole card stack in px */
function cardsHeight(memories) {
  if (!memories.length) return 0;
  return memories.reduce((h, m) => h + cardHeight(m), 0) + 8 * (memories.length - 1);
}

/**
 * @param {object} faces FaceIdentity
 * @param {object[]} memories memoryOf() records
 * @param {{ inView?: Set<string> }} opts
 */
function personCardHtml(faces, memories, { inView = new Set() } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  body{margin:0;font:12px/1.35 "JetBrains Mono",ui-monospace,Menlo,monospace;color:#bff4ff;background:transparent}
  html,body{overflow:hidden}
  .p{display:flex;gap:10px;padding:8px;margin-bottom:8px}
  .p:last-child{margin-bottom:0}
  .ph{flex:0 0 76px;height:92px;overflow:hidden;display:grid;place-items:center;background:#001a22}
  .ph img{width:100%;height:100%;object-fit:cover;filter:saturate(.85) contrast(1.05)}
  .ph span{font-size:28px;color:#00e5ff}
  .info{min-width:0;flex:1}
  .name{font-size:17px;font-weight:700;letter-spacing:.04em;color:#e8fdff;text-transform:uppercase}
  .name em{font-size:10px;font-style:normal;color:#ffb347;letter-spacing:.1em}
  .tag{font-size:9px;letter-spacing:.14em;color:#00e5ff;opacity:.8;margin:2px 0 6px}
  dl{display:grid;grid-template-columns:auto 1fr;gap:1px 8px;margin:0 0 6px}
  dt{font-size:9px;letter-spacing:.12em;color:#00e5ff;opacity:.75}
  dd{margin:0;font-size:11px}
  ul{margin:0;padding-left:14px} li{margin:0;line-height:16px}
  .none{opacity:.55;font-size:10px}
  </style></head><body>${memories.map((m) => card(faces, m, inView.has(m.uid))).join("")}</body></html>`;
}

module.exports = { personCardHtml, cardsHeight };
