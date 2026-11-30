/**
 * Standby wake — "greeting + name" from the agent soul JSON.
 *
 * Robustness (Chrome SpeechRecognition is flaky by design):
 * - Mic permission is checked once, not on every restart, and retried if it fails.
 * - A rolling transcript (last few seconds, across results) is matched, so
 *   "hey" and "Jarvis" landing in separate results still wake.
 * - Fuzzy name match: soul asr_aliases + 1-edit misspellings + split words
 *   ("jar vis"); greeting may be up to two words before the name.
 * - Single recognizer at a time; restarts back off on repeated errors; a
 *   watchdog restarts a recognizer that silently stops delivering events.
 */

import {
  agentActivationPhrases,
  agentSleepPhrases,
  agentWakeExample,
  getActiveAgentSoul,
} from "../agent-soul";

export type WakeWordHandlers = {
  onWake: () => void;
  onSleep?: () => void;
  onError?: (err: string) => void;
  onListening?: (example: string) => void;
};

/** How far back (ms) the rolling transcript reaches */
const WINDOW_MS = 4000;
/** Restart a recognizer that has produced no events for this long */
const STALL_MS = 40000;
const WAKE_COOLDOWN_MS = 2500;

const BASE_GREETINGS = [
  "hey", "hi", "hello", "ok", "okay", "yo", "hiya", "heya",
  // common ASR renderings of "hey"
  "hay", "a", "eh", "he", "hate",
  "morning", "afternoon", "evening", "night",
];

function normalizeSpeech(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\w\s']/g, " ")
    .replace(/'/g, "") // that's → thats, jarvis's → jarviss (alias / 1-edit match)
    .replace(/\s+/g, " ")
    .trim();
}

function words(s: string): string[] {
  const n = normalizeSpeech(s);
  return n ? n.split(" ") : [];
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

type WakeMatcher = {
  wake: (text: string) => boolean;
  sleep: (text: string) => boolean;
};

export function buildWakeMatcher(): WakeMatcher {
  const soul = getActiveAgentSoul();
  const name = normalizeSpeech(soul.wake.name || "");
  const realNames = [soul.wake.name || "", ...(soul.wake.names || [])].map(normalizeSpeech).filter(Boolean);
  const activation = agentActivationPhrases().map(normalizeSpeech).filter(Boolean);
  const sleepPhrases = agentSleepPhrases().map(normalizeSpeech).filter(Boolean);

  const names = new Set<string>([name, ...(soul.wake.asr_aliases || []).map(normalizeSpeech)]);
  const greetings = new Set<string>(BASE_GREETINGS);
  for (const p of activation) {
    const w = p.split(" ");
    if (w.length > 1) {
      names.add(w[w.length - 1]);
      greetings.add(w[0]);
      if (w.length > 2) greetings.add(w[w.length - 2]); // "good morning jarvis" → morning
    }
  }
  names.delete("");

  const isName = (tok: string | undefined) => {
    if (!tok) return false;
    if (names.has(tok)) return true;
    // One-letter slips of a real name ("jarvas", "mekanna") — long names only
    return realNames.some((n) => n.length >= 5 && tok.length >= 4 && editDistance(tok, n) <= 1);
  };

  const wake = (text: string) => {
    const n = normalizeSpeech(text);
    if (!n) return false;
    if (activation.some((p) => ` ${n} `.includes(` ${p} `))) return true;
    const w = n.split(" ");
    for (let i = 0; i < w.length; i++) {
      const joined = i + 1 < w.length ? w[i] + w[i + 1] : undefined; // "jar vis"
      if (!isName(w[i]) && !isName(joined)) continue;
      // greeting right before the name, or with one filler word between
      if (greetings.has(w[i - 1] ?? "") || greetings.has(w[i - 2] ?? "")) return true;
      // name on its own as a short utterance ("Jarvis?")
      if (i === 0 && w.length <= (isName(joined) ? 3 : 2)) return true;
    }
    return false;
  };

  const sleep = (text: string) => {
    const n = ` ${normalizeSpeech(text)} `;
    return sleepPhrases.some((p) => n.includes(` ${p} `));
  };

  return { wake, sleep };
}

export function wakeWordSupported(): boolean {
  return SpeechRecognitionCtor() != null;
}

export function wakePhraseExample(): string {
  return agentWakeExample();
}

type BrowserRecog = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort?: () => void;
  onresult: ((ev: {
    resultIndex: number;
    results: ArrayLike<{
      isFinal: boolean;
      length: number;
      [i: number]: { transcript: string };
    }>;
  }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
  onaudiostart?: (() => void) | null;
};

function SpeechRecognitionCtor(): (new () => BrowserRecog) | null {
  const w = window as Window & {
    SpeechRecognition?: new () => BrowserRecog;
    webkitSpeechRecognition?: new () => BrowserRecog;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

/** One-time mic check so SpeechRecognition can run (Chrome/Safari) */
async function requestMic(): Promise<"ok" | "denied" | "error"> {
  if (!navigator.mediaDevices?.getUserMedia) return "error";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: false,
    });
    stream.getTracks().forEach((t) => t.stop());
    return "ok";
  } catch (err) {
    const name = (err as { name?: string })?.name;
    return name === "NotAllowedError" || name === "SecurityError" ? "denied" : "error";
  }
}

export function startWakeWordListener(handlers: WakeWordHandlers): () => void {
  const Ctor = SpeechRecognitionCtor();
  if (!Ctor) {
    handlers.onError?.(
      "Wake word needs Chrome or Edge (SpeechRecognition). Tap the orb to wake."
    );
    return () => {};
  }
  if (!agentActivationPhrases().length) {
    handlers.onError?.("No activation_phrases in agent soul JSON");
    return () => {};
  }

  const matcher = buildWakeMatcher();
  let stopped = false;
  let recog: BrowserRecog | null = null;
  let micReady = false;
  let restartTimer = 0;
  let errorStreak = 0;
  let lastEventAt = Date.now();
  let startedAt = 0;
  let wakeLockUntil = 0;
  let announced = false;
  let lastErrorShown = "";
  /** Final results from the last few seconds, across result boundaries */
  let finals: { text: string; at: number }[] = [];

  const reportOnce = (msg: string) => {
    if (msg === lastErrorShown) return;
    lastErrorShown = msg;
    handlers.onError?.(msg);
  };

  const schedule = (ms: number) => {
    window.clearTimeout(restartTimer);
    if (stopped) return;
    restartTimer = window.setTimeout(() => void arm(), ms);
  };

  const backoff = () => Math.min(4000, 300 * 2 ** Math.min(errorStreak, 4));

  /** Detach and kill the current recognizer without triggering its restart */
  const dropRecognizer = () => {
    const r = recog;
    recog = null;
    if (!r) return;
    r.onend = null;
    r.onresult = null;
    r.onerror = null;
    r.onstart = null;
    try {
      r.abort?.();
    } catch {
      /* ignore */
    }
  };

  const arm = async () => {
    if (stopped) return;
    if (!micReady) {
      const mic = await requestMic();
      if (stopped) return;
      if (mic !== "ok") {
        reportOnce(
          mic === "denied"
            ? `Mic blocked for wake — allow the microphone, then say “${wakePhraseExample()}”`
            : "Mic unavailable for wake — retrying"
        );
        schedule(mic === "denied" ? 5000 : 2000);
        return;
      }
      micReady = true;
    }

    dropRecognizer();
    const r = new Ctor();
    recog = r;
    r.continuous = true;
    r.interimResults = true;
    r.lang = "en-US";
    r.maxAlternatives = 3;

    r.onstart = () => {
      lastEventAt = startedAt = Date.now();
      lastErrorShown = "";
      if (!announced) {
        announced = true;
        handlers.onListening?.(wakePhraseExample());
      }
    };
    r.onaudiostart = () => {
      lastEventAt = Date.now();
    };

    r.onresult = (ev) => {
      if (recog !== r) return;
      const now = Date.now();
      lastEventAt = now;
      errorStreak = 0;
      finals = finals.filter((f) => now - f.at < WINDOW_MS);

      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const result = ev.results[i];
        // every alternative counts — the 2nd guess is often the right one
        const alts: string[] = [];
        for (let j = 0; j < result.length; j++) {
          const t = result[j]?.transcript?.trim();
          if (t) alts.push(t);
        }
        if (!alts.length) continue;
        if (result.isFinal) {
          finals.push({ text: alts[0], at: now });
          if (matcher.sleep(alts.join(" | "))) handlers.onSleep?.();
        } else {
          interim += ` ${alts[0]}`;
        }
        // check each alternative in context of the recent transcript
        const context = finals
          .slice(0, result.isFinal ? -1 : undefined)
          .map((f) => f.text)
          .join(" ");
        for (const alt of alts) {
          if (fireIfWake(`${context} ${alt}`)) return;
        }
      }
      fireIfWake(`${finals.map((f) => f.text).join(" ")} ${interim}`);
    };

    const fireIfWake = (text: string): boolean => {
      if (Date.now() < wakeLockUntil || !matcher.wake(text)) return false;
      wakeLockUntil = Date.now() + WAKE_COOLDOWN_MS;
      finals = [];
      console.debug("[wake-word] wake ←", text.trim());
      handlers.onWake();
      return true;
    };

    r.onerror = (ev) => {
      if (recog !== r) return;
      lastEventAt = Date.now();
      switch (ev.error) {
        case "no-speech":
        case "aborted":
          return; // benign — onend restarts
        case "not-allowed":
        case "service-not-allowed":
          micReady = false; // re-check permission before the next try
          errorStreak = 4;
          reportOnce(`Mic blocked for wake — allow the microphone, then say “${wakePhraseExample()}”`);
          return;
        case "audio-capture":
          errorStreak++;
          reportOnce("Mic busy or unplugged — wake will retry");
          return;
        case "network":
          errorStreak++;
          return; // Chrome's speech service hiccup — retry with backoff
        default:
          errorStreak++;
          console.warn("[wake-word]", ev.error);
      }
    };

    r.onend = () => {
      if (recog !== r || stopped) return;
      recog = null;
      // A session that ran a while is healthy — don't penalise the restart
      if (Date.now() - startedAt > 5000) errorStreak = 0;
      schedule(errorStreak ? backoff() : 250);
    };

    try {
      r.start();
    } catch (err) {
      console.warn("[wake-word] start failed:", err);
      errorStreak++;
      dropRecognizer();
      schedule(backoff());
    }
  };

  // Chrome sometimes stops delivering events without ever firing onend
  const watchdog = window.setInterval(() => {
    if (stopped || !recog) return;
    if (Date.now() - lastEventAt > STALL_MS) {
      console.debug("[wake-word] stalled — restarting");
      dropRecognizer();
      schedule(200);
    }
  }, 5000);

  // Background tabs lose the recognizer; re-arm as soon as we're visible again
  const onVisible = () => {
    if (document.visibilityState === "visible" && !recog && !stopped) schedule(100);
  };
  document.addEventListener("visibilitychange", onVisible);

  void arm();

  return () => {
    stopped = true;
    window.clearTimeout(restartTimer);
    window.clearInterval(watchdog);
    document.removeEventListener("visibilitychange", onVisible);
    dropRecognizer();
  };
}
