/**
 * Web agent — a real browser Mekkana drives on her own (infra "browser_agent").
 *
 * In the desktop app: a visible task tab the app drives itself (desktop-bridge.js,
 * private IPC — no ports). Otherwise: Playwright + Chromium, headless, with its OWN
 * profile (backend/data/browser-profile) — never touches the browser you use. Each step: look at the page (title,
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

/* ── where the page lives: the desktop app's visible tab, else headless ──── */

const bridge = require("./desktop-bridge");
let bookmarks = null; // WebBookmarks (server.js hands it over)
function useBookmarks(b) {
  bookmarks = b;
}

/** Which signed-in browser account to use: one named in the task, else the default */
async function pickAccount(task) {
  if (!bridge.available()) return null;
  let list = [];
  try {
    list = (await bridge.call("accounts", {}, 5000)).accounts || [];
  } catch {
    return null;
  }
  const t = String(task || "").toLowerCase();
  const named = list.find((a) => (a.label && t.includes(a.label.toLowerCase())) || (a.email && t.includes(a.email.toLowerCase())));
  return named ? named.id : null; // null = the app's default account
}

async function openPage(by, task) {
  const { cap, provider } = infra.resolve("browser_agent");
  if (provider.kind === "electron" && bridge.available()) {
    const body = bridge.where();
    const account = await pickAccount(task);
    const page = await bridge.openTab(by, account);
    return { page, where: body === "desktop" ? "desktop" : `phone (${body})`, close: () => page.close(), focus: () => page.focus() };
  }
  const fallback = provider.kind === "electron" ? infra.provider(cap.fallback_provider || "playwright_local") : provider;
  const c = await context(fallback);
  const page = await c.newPage();
  return { page, where: "headless", close: () => page.close().catch(() => {}), focus: async () => {} };
}

async function context(provider) {
  if (ctxPromise) {
    const c = await ctxPromise.catch(() => null);
    if (c && c.browser()?.isConnected?.() !== false) return c;
    ctxPromise = null;
  }
  const { chromium } = require("playwright-core");
  const { cap } = infra.resolve("browser_agent");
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

const systemPrompt = () =>
  `You drive a web browser to get a task done for ${require("./agent").agentName()}, a home voice assistant. One move per turn, as JSON.\n` +
  'Moves: {"action":"search","query":...} (web search) | {"action":"open","url":...} | {"action":"click","link":N} (a numbered link) | ' +
  '{"action":"back"} | {"action":"answer","answer":...,"evidence":"short quote from the page"} | ' +
  '{"action":"done","summary":...} (a doing-task is finished — e.g. the page they wanted is open; it stays on screen for them) | {"action":"fail","reason":...} | ' +
  '{"action":"handoff","reason":...} (the page needs the person: a login, a CAPTCHA / "are you human" check, a payment or a personal detail — never try to get past these yourself).\n' +
  "First decide what kind of task it is. A QUESTION needs an answer from a page. A DOING-task (open / show / go to a site, pull something up) is finished as soon as it's done — then use done right away; never keep clicking around. " +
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
/** "open google.ca", "go to https://…", "show me cbc.ca" → the address, else null */
function directSite(task) {
  const t = String(task || "").trim();
  if (!/^(please\s+)?(open|go to|navigate to|show( me)?|pull up|bring up|load|visit)\b/i.test(t)) return null;
  const m = t.match(/\b((?:https?:\/\/)?(?:[a-z0-9-]+\.)+(?:com|ca|org|net|io|ai|dev|app|gov|edu|co|uk|news|tv|me|info)(?:\/[^\s]*)?)\b/i);
  if (!m) return null;
  return /^https?:\/\//i.test(m[1]) ? m[1] : `https://${m[1]}`;
}

async function runWebTask(task, { signal, onStep = () => {}, by = null } = {}) {
  const { cap } = infra.resolve("browser_agent");
  const maxSteps = Number(cap.max_steps) || 8;
  const searchUrl = cap.search_url || "https://www.bing.com/search?q=";
  const tab = await openPage(by, task);
  const { page } = tab;
  onStep(`browsing in ${tab.where === "headless" ? "a headless browser" : `the ${tab.where} task browser`}`);
  let keepOpen = false; // a hand-off or a finished doing-task leaves the tab for the person
  const abort = () => tab.close();
  const site = directSite(task);
  if (site) {
    // a plain "open this site" needs no planning: go there and leave it up
    onStep(`open ${site} (direct)`);
    try {
      await page.goto(site, { timeout: 20000, waitUntil: "domcontentloaded" });
      const view = await observe(page);
      if (tab.where !== "headless") {
        keepOpen = true;
        await tab.focus();
      } else await tab.close();
      bookmarks?.record({ url: view.url, title: view.title, task });
      return { success: true, done: true, result: `${view.title || site} is open${tab.where === "headless" ? "" : " in the task browser"}.`, title: view.title, url: view.url, steps: [`open ${site}`] };
    } catch (e) {
      await tab.close();
      return { success: false, error: `couldn't open ${site}: ${e.message.split("\n")[0]}`, steps: [`open ${site}`] };
    }
  }
  signal?.addEventListener("abort", abort, { once: true });
  const steps = [];
  const tried = new Set();
  const marks = bookmarks?.relevant(task, 4) || [];
  if (marks.length) onStep(`bookmarks that may help: ${marks.map((b) => b.host).join(", ")}`);
  try {
    for (let i = 0; i < maxSteps; i++) {
      if (signal?.aborted) throw new Error("cancelled");
      const view = await observe(page);
      const links = view.links.map((l, n) => `[${n}] ${l.text} — ${l.href.slice(0, 100)}`).join("\n");
      const move = await infra.writeJson(cap.planner || "browser_planner", {
        signal,
        temperature: 0,
        system: systemPrompt(),
        user:
          `Task: ${task}\nToday: ${new Date().toDateString()}\n` +
          (marks.length ? `Your bookmarks for tasks like this (open one directly if it fits): ${marks.map((b) => `${b.title} — ${b.url}`).join(" | ")}\n` : "") +
          `Moves so far: ${steps.length ? steps.join(" → ") : "none"} (step ${i + 1} of ${maxSteps}${i === maxSteps - 1 ? " — LAST: answer or fail now" : ""})\n\n` +
          `Current page: ${view.title}\nURL: ${view.url}\n\nPage text:\n${view.text || "(empty)"}\n\nLinks:\n${links || "(none)"}`,
      });
      const a = String(move?.action || "").toLowerCase();
      const why = move?.thought ? ` (${String(move.thought).slice(0, 100)})` : "";
      if (a === "answer" && move.answer) {
        steps.push("answer");
        onStep(`answer from ${view.title}${why}`);
        bookmarks?.record({ url: view.url, title: view.title, task });
        return { success: true, result: String(move.answer), evidence: move.evidence || null, title: view.title, url: view.url, steps };
      }
      if (a === "done") {
        steps.push("done");
        onStep(`done on ${view.title}${why}`);
        if (tab.where !== "headless") {
          keepOpen = true;
          await tab.focus();
        }
        bookmarks?.record({ url: view.url, title: view.title, task });
        return { success: true, done: true, result: String(move.summary || `${view.title} is open.`), title: view.title, url: view.url, steps };
      }
      if (a === "handoff") {
        steps.push("handoff");
        const reason = String(move.reason || "it needs you");
        if (tab.where !== "headless") {
          keepOpen = true;
          await tab.focus();
          return { success: false, handoff: true, error: reason, title: view.title, url: view.url, steps, where: tab.where };
        }
        return { success: false, error: `${reason} (and there's no desktop app open to hand it to you)`, title: view.title, url: view.url, steps };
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
    if (!keepOpen) {
      // in the desktop app, leave the finished page up a moment so it can be seen
      if (tab.where !== "headless" && !signal?.aborted) setTimeout(() => tab.close(), 6000);
      else await tab.close();
    }
  }
}

async function closeBrowser() {
  const c = ctxPromise && (await ctxPromise.catch(() => null));
  ctxPromise = null;
  await c?.close().catch(() => {});
}

module.exports = { runWebTask, closeBrowser, useBookmarks };
