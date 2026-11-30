/**
 * Web agent — a real browser Mekkana drives on her own (infra "browser_agent").
 *
 * Playwright + Chromium with its OWN profile (backend/data/browser-profile), so it
 * never touches or kills the browser you use. Each step: look at the page (title,
 * url, readable text, numbered links) → the planner model (infra "browser_planner")
 * picks one move: search | open | click | back | answer | fail. The answer must
 * come from what was actually read on the page — never from the model's memory.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const infra = require("./infra");

const ROOT = path.join(__dirname, "..");
let ctxPromise = null; // one persistent browser context, opened lazily

/** Chromium to run: infra "chromium" path, else Playwright's own, else the newest cached build */
function chromiumPath(provider) {
  const { chromium } = require("playwright-core");
  if (provider.chromium && provider.chromium !== "auto") return provider.chromium;
  try {
    const p = chromium.executablePath();
    if (p && fs.existsSync(p)) return p;
  } catch {
    /* fall through */
  }
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const builds = fs.existsSync(cache)
    ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
    : [];
  for (const b of builds) {
    for (const d of fs.readdirSync(path.join(cache, b)).filter((x) => x.startsWith("chrome-"))) {
      const app = fs.readdirSync(path.join(cache, b, d)).find((x) => x.endsWith(".app"));
      const exe = app && path.join(cache, b, d, app, "Contents/MacOS", app.replace(/\.app$/, ""));
      if (exe && fs.existsSync(exe)) return exe;
      const linux = path.join(cache, b, d, "chrome");
      if (fs.existsSync(linux)) return linux;
    }
  }
  throw new Error("no Chromium found — run `npx playwright-core install chromium` in app/backend");
}

async function context() {
  if (ctxPromise) {
    const c = await ctxPromise.catch(() => null);
    if (c && c.browser()?.isConnected?.() !== false) return c;
    ctxPromise = null;
  }
  const { chromium } = require("playwright-core");
  const { cap, provider } = infra.resolve("browser_agent");
  const profile = path.resolve(ROOT, provider.profile_dir || "backend/data/browser-profile");
  fs.mkdirSync(profile, { recursive: true });
  // a lock left by a crashed run (owner pid gone) would block every launch
  try {
    const lock = path.join(profile, "SingletonLock");
    const owner = Number(String(fs.readlinkSync(lock)).split("-").pop());
    let alive = false;
    try {
      process.kill(owner, 0);
      alive = true;
    } catch (e) {
      alive = e.code === "EPERM";
    }
    if (!alive) for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) fs.rmSync(path.join(profile, f), { force: true });
  } catch {
    /* no lock */
  }
  ctxPromise = chromium.launchPersistentContext(profile, {
    executablePath: chromiumPath(provider),
    headless: cap.headless !== false,
    viewport: { width: 1280, height: 900 },
    locale: "en-CA",
  });
  const c = await ctxPromise;
  c.on("close", () => (ctxPromise = null));
  return c;
}

/** What the planner sees of the page */
async function observe(page) {
  const url = page.url();
  if (url === "about:blank") return { url, title: "(blank page)", text: "", links: [] };
  const data = await page.evaluate(() => {
    const seen = new Set();
    const links = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const r = a.getBoundingClientRect();
      const text = (a.innerText || a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (!text || text.length < 3 || r.width === 0 || r.height === 0) continue;
      if (!/^https?:/.test(a.href)) continue;
      // in-page anchors ("Skip to content") go nowhere new
      if (a.href.split("#")[0] === location.href.split("#")[0]) continue;
      let href = a.href;
      // search-engine redirect → the real destination (Bing: /ck/a?...&u=a1<base64url>)
      try {
        const u = new URL(href);
        const enc = u.searchParams.get("u");
        if (/bing\.com$/.test(u.hostname) && u.pathname.startsWith("/ck/") && enc && enc.startsWith("a1")) {
          href = atob(enc.slice(2).replace(/-/g, "+").replace(/_/g, "/"));
        }
      } catch {}
      if (seen.has(href)) continue;
      seen.add(href);
      links.push({ text: text.slice(0, 90), href });
      if (links.length >= 40) break;
    }
    const text = (document.body?.innerText || "").replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
    return { title: document.title, text, links };
  });
  return { url, title: data.title, text: data.text.slice(0, 5000), links: data.links };
}

const SYSTEM =
  "You drive a web browser to get a task done for Mekkana, a home voice assistant. One move per turn, as JSON.\n" +
  'Moves: {"action":"search","query":...} (web search) | {"action":"open","url":...} | {"action":"click","link":N} (a numbered link) | ' +
  '{"action":"back"} | {"action":"answer","answer":...,"evidence":"short quote from the page"} | {"action":"fail","reason":...}.\n' +
  "Rules: answer ONLY from text you can see on the current page — never from your own knowledge. " +
  "Read the page text first: if it already contains the fact (search result snippets count), answer NOW. " +
  "For latest / most recent / last / current questions: compare the dates you can see and answer with the NEWEST one, saying its date; if dates aren't visible, open a results or schedule page that shows them. " +
  "Otherwise click the most promising result link — don't search the same thing again; change the query only if the results are off-topic. " +
  "The answer is spoken aloud: one to three short natural sentences, with the concrete facts (numbers, names, dates). " +
  'Always include "thought": one short line on why.';

/**
 * Run one web task. Returns { success, result, title, url, steps, error }.
 * onStep(text) gets a live line per move.
 */
async function runWebTask(task, { signal, onStep = () => {} } = {}) {
  const { cap } = infra.resolve("browser_agent");
  const maxSteps = Number(cap.max_steps) || 8;
  const searchUrl = cap.search_url || "https://www.bing.com/search?q=";
  const c = await context();
  const page = await c.newPage();
  const abort = () => page.close().catch(() => {});
  signal?.addEventListener("abort", abort, { once: true });
  const steps = [];
  const tried = new Set();
  try {
    for (let i = 0; i < maxSteps; i++) {
      if (signal?.aborted) throw new Error("cancelled");
      const view = await observe(page);
      const links = view.links.map((l, n) => `[${n}] ${l.text} — ${l.href.slice(0, 100)}`).join("\n");
      const move = await infra.writeJson(cap.planner || "browser_planner", {
        signal,
        temperature: 0,
        system: SYSTEM,
        user:
          `Task: ${task}\nToday: ${new Date().toDateString()}\n` +
          `Moves so far: ${steps.length ? steps.join(" → ") : "none"} (step ${i + 1} of ${maxSteps}${i === maxSteps - 1 ? " — LAST: answer or fail now" : ""})\n\n` +
          `Current page: ${view.title}\nURL: ${view.url}\n\nPage text:\n${view.text || "(empty)"}\n\nLinks:\n${links || "(none)"}`,
      });
      const a = String(move?.action || "").toLowerCase();
      const why = move?.thought ? ` (${String(move.thought).slice(0, 100)})` : "";
      if (a === "answer" && move.answer) {
        steps.push("answer");
        onStep(`answer from ${view.title}${why}`);
        return { success: true, result: String(move.answer), evidence: move.evidence || null, title: view.title, url: view.url, steps };
      }
      if (a === "fail") {
        steps.push("fail");
        return { success: false, error: String(move.reason || "couldn't find it"), title: view.title, url: view.url, steps };
      }
      let target = null;
      const label = a === "search" ? `search "${move.query}"` : a === "open" ? `open ${move.url}` : `${a} ${move.link ?? ""}`;
      if (a !== "back" && tried.has(label)) {
        steps.push(`(repeat of ${label} refused — click a result or answer)`);
        continue;
      }
      tried.add(label);
      if (a === "search" && move.query) {
        target = searchUrl + encodeURIComponent(String(move.query));
        steps.push(`search "${move.query}"`);
      } else if (a === "open" && /^https?:\/\//.test(String(move.url || ""))) {
        target = String(move.url);
        steps.push(`open ${new URL(target).hostname}`);
      } else if (a === "click" && view.links[Number(move.link)]) {
        const l = view.links[Number(move.link)];
        target = l.href;
        steps.push(`click "${l.text.slice(0, 40)}"`);
      } else if (a === "back") {
        steps.push("back");
        onStep(`back${why}`);
        await page.goBack({ timeout: 15000 }).catch(() => {});
        continue;
      } else {
        steps.push(`(bad move ${a || "?"})`);
        continue;
      }
      onStep(`${steps[steps.length - 1]}${why}`);
      await page.goto(target, { timeout: 20000, waitUntil: "domcontentloaded" }).catch((e) => steps.push(`(load failed: ${e.message.split("\n")[0].slice(0, 60)})`));
      await page.waitForTimeout(800);
    }
    return { success: false, error: `ran out of steps (${maxSteps}) without finding it`, steps };
  } finally {
    signal?.removeEventListener("abort", abort);
    await page.close().catch(() => {});
  }
}

async function closeBrowser() {
  const c = ctxPromise && (await ctxPromise.catch(() => null));
  ctxPromise = null;
  await c?.close().catch(() => {});
}

module.exports = { runWebTask, closeBrowser };
