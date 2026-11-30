/**
 * The agent's bookmarks — sites her browser subagents found useful, remembered
 * with what they were used for, so the next similar task can go straight there.
 * (Different from a person's bookmarks: these are saved by the agent, ranked by
 * how often and how recently they helped.)
 *
 * Indexed, never scanned: FTS5 over title / host / the tasks it served, plus a
 * (uses, last) index for the bookmarks bar.
 */

class WebBookmarks {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS web_bookmarks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL UNIQUE, title TEXT, host TEXT, tasks TEXT NOT NULL DEFAULT '',
        uses INTEGER NOT NULL DEFAULT 0, last REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS web_bookmarks_rank ON web_bookmarks(uses DESC, last DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS web_bookmarks_fts USING fts5(title, host, tasks, content='web_bookmarks', content_rowid='id', tokenize='porter unicode61');
      CREATE TRIGGER IF NOT EXISTS web_bookmarks_ai AFTER INSERT ON web_bookmarks BEGIN
        INSERT INTO web_bookmarks_fts(rowid, title, host, tasks) VALUES (new.id, new.title, new.host, new.tasks);
      END;
      CREATE TRIGGER IF NOT EXISTS web_bookmarks_au AFTER UPDATE ON web_bookmarks BEGIN
        INSERT INTO web_bookmarks_fts(web_bookmarks_fts, rowid, title, host, tasks) VALUES ('delete', old.id, old.title, old.host, old.tasks);
        INSERT INTO web_bookmarks_fts(rowid, title, host, tasks) VALUES (new.id, new.title, new.host, new.tasks);
      END;
      CREATE TRIGGER IF NOT EXISTS web_bookmarks_ad AFTER DELETE ON web_bookmarks BEGIN
        INSERT INTO web_bookmarks_fts(web_bookmarks_fts, rowid, title, host, tasks) VALUES ('delete', old.id, old.title, old.host, old.tasks);
      END;
    `);
    this.listeners = new Set();
  }

  /** A page that just served a task: add it, or count another use */
  record({ url, title, task }) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(u.protocol)) return null;
    // search-result pages aren't destinations
    if (/(^|\.)(bing|google|duckduckgo|yahoo)\.[a-z.]+$/.test(u.hostname) && /\/search|[?&]q=/.test(u.pathname + u.search)) return null;
    const clean = `${u.origin}${u.pathname}${u.search}`;
    const host = u.hostname.replace(/^www\./, "");
    const now = Date.now() / 1000;
    const row = this.db.prepare("SELECT id, tasks FROM web_bookmarks WHERE url = ?").get(clean);
    const t = String(task || "").replace(/\s+/g, " ").trim().slice(0, 160);
    if (row) {
      const tasks = row.tasks.split("\n").filter(Boolean);
      if (t && !tasks.includes(t)) tasks.unshift(t);
      this.db.prepare("UPDATE web_bookmarks SET uses = uses + 1, last = ?, title = COALESCE(?, title), tasks = ? WHERE id = ?").run(now, title || null, tasks.slice(0, 8).join("\n"), row.id);
    } else {
      this.db.prepare("INSERT INTO web_bookmarks (url, title, host, tasks, uses, last) VALUES (?, ?, ?, ?, 1, ?)").run(clean, title || host, host, t, now);
    }
    this.changed();
    return clean;
  }

  /** Bookmarks that served tasks like this one (FTS, best first) */
  relevant(task, k = 5) {
    const words = String(task || "")
      .toLowerCase()
      .match(/[a-z0-9]{3,}/g);
    if (!words?.length) return [];
    const STOP = new Set(["the", "what", "when", "where", "who", "how", "for", "and", "with", "this", "that", "are", "is", "open", "show", "look", "find", "please", "today", "now", "right"]);
    const q = [...new Set(words.filter((w) => !STOP.has(w)))].map((w) => `"${w}"*`).join(" OR ");
    if (!q) return [];
    try {
      return this.db
        .prepare(
          `SELECT b.url, b.title, b.host, b.uses, b.tasks FROM web_bookmarks_fts f JOIN web_bookmarks b ON b.id = f.rowid
           WHERE web_bookmarks_fts MATCH ? ORDER BY bm25(web_bookmarks_fts) LIMIT ?`
        )
        .all(q, k)
        .map((r) => ({ ...r, tasks: r.tasks.split("\n").filter(Boolean) }));
    } catch {
      return [];
    }
  }

  /** For the bookmarks bar: most used, then most recent */
  top(limit = 12) {
    return this.db.prepare("SELECT url, title, host, uses FROM web_bookmarks ORDER BY uses DESC, last DESC LIMIT ?").all(limit);
  }

  remove(url) {
    this.db.prepare("DELETE FROM web_bookmarks WHERE url = ?").run(url);
    this.changed();
  }

  onChange(fn) {
    this.listeners.add(fn);
  }
  changed() {
    const list = this.top();
    for (const fn of this.listeners) fn(list);
  }
}

module.exports = { WebBookmarks };
