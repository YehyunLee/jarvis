/**
 * Agent-owned code-act widgets — written as HTML code and saved under data/widgets/.
 * The agent (backend world) owns these; the frontend only mirrors what's saved.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = path.join(__dirname, "data");
const WIDGETS_DIR = path.join(DATA_DIR, "widgets");
const INDEX_PATH = path.join(WIDGETS_DIR, "index.json");

function ensureDir() {
  fs.mkdirSync(WIDGETS_DIR, { recursive: true });
}

function readIndex() {
  ensureDir();
  try {
    if (!fs.existsSync(INDEX_PATH)) return { schema: "jarvis.agent.widgets/v1", widgets: [] };
    const raw = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
    if (!Array.isArray(raw.widgets)) raw.widgets = [];
    return raw;
  } catch {
    return { schema: "jarvis.agent.widgets/v1", widgets: [] };
  }
}

function writeIndex(index) {
  ensureDir();
  fs.writeFileSync(INDEX_PATH, JSON.stringify(index, null, 2));
}

/**
 * Persist a code-act widget (HTML written as code).
 * @returns {{ id, path, file, title, intent, query, savedAt }}
 */
function saveWidget({ html, title, intent, query, metrics }) {
  if (!html || !String(html).trim()) {
    throw new Error("Cannot save empty widget html");
  }
  ensureDir();
  const id = `w_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const file = `${id}.html`;
  const abs = path.join(WIDGETS_DIR, file);
  fs.writeFileSync(abs, String(html), "utf8");

  const entry = {
    id,
    file,
    path: `data/widgets/${file}`,
    title: String(title || intent || "WIDGET").slice(0, 48),
    intent: intent || "system",
    query: String(query || "").slice(0, 160),
    savedAt: new Date().toISOString(),
    metricsSnapshot: metrics
      ? {
          cpu: metrics.cpu?.percent,
          mem: metrics.memory?.percent,
          cores: metrics.cpu?.cores,
          hostname: metrics.hostname,
        }
      : undefined,
  };

  const index = readIndex();
  // Keep latest per intent at front; cap history
  index.widgets = [
    entry,
    ...index.widgets.filter((w) => w.id !== id),
  ].slice(0, 40);
  index.activeId = id;
  writeIndex(index);

  console.log(`[Agent] Saved widget ${id} → ${entry.path}`);
  return entry;
}

function listWidgets() {
  return readIndex();
}

function getWidget(id) {
  const index = readIndex();
  const meta = index.widgets.find((w) => w.id === id);
  if (!meta) return null;
  const abs = path.join(WIDGETS_DIR, meta.file);
  if (!fs.existsSync(abs)) return { ...meta, html: null, missing: true };
  return { ...meta, html: fs.readFileSync(abs, "utf8") };
}

function getActiveWidget() {
  const index = readIndex();
  if (!index.activeId) return null;
  return getWidget(index.activeId);
}

function setActiveWidget(id) {
  const index = readIndex();
  if (!index.widgets.some((w) => w.id === id)) return null;
  index.activeId = id;
  writeIndex(index);
  return getWidget(id);
}

function clearActiveWidget() {
  const index = readIndex();
  index.activeId = null;
  writeIndex(index);
}

module.exports = {
  saveWidget,
  listWidgets,
  getWidget,
  getActiveWidget,
  setActiveWidget,
  clearActiveWidget,
  WIDGETS_DIR,
};
