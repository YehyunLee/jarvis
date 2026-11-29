/**
 * Standby wake — activation phrases from agent soul JSON.
 * Browser-safe: mic permission first, then SpeechRecognition, with robust restart.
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

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeSpeech(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\w\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function phraseHits(text: string, phrases: string[]): boolean {
  if (!phrases.length) return false;
  const hay = normalizeSpeech(text);
  return phrases.some((phrase) => {
    const needle = normalizeSpeech(phrase);
    if (!needle) return false;
    if (hay.includes(needle)) return true;
    const re = new RegExp(
      `\\b${escapeRe(needle).replace(/\s+/g, "\\s+")}\\b`,
      "i"
    );
    return re.test(text);
  });
}

export function wakeWordSupported(): boolean {
  const w = window as Window & {
    SpeechRecognition?: new () => unknown;
    webkitSpeechRecognition?: new () => unknown;
  };
  return !!(w.SpeechRecognition || w.webkitSpeechRecognition);
}

export function wakePhraseExample(): string {
  return agentWakeExample();
}

/** Grant mic once so SpeechRecognition can run in Chrome/Safari browser mode */
async function ensureMicPermission(): Promise<boolean> {
  if (!navigator.mediaDevices?.getUserMedia) return false;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
      },
      video: false,
    });
    stream.getTracks().forEach((t) => t.stop());
    return true;
  } catch {
    return false;
  }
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
};

function SpeechRecognitionCtor(): (new () => BrowserRecog) | null {
  const w = window as Window & {
    SpeechRecognition?: new () => BrowserRecog;
    webkitSpeechRecognition?: new () => BrowserRecog;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function startWakeWordListener(handlers: WakeWordHandlers): () => void {
  const Ctor = SpeechRecognitionCtor();
  if (!Ctor) {
    handlers.onError?.(
      "Wake word needs Chrome or Edge (SpeechRecognition). Tap the orb to wake."
    );
    return () => {};
  }

  getActiveAgentSoul();
  const activation = agentActivationPhrases();
  const sleep = agentSleepPhrases();
  if (!activation.length) {
    handlers.onError?.("No activation_phrases in agent soul JSON");
    return () => {};
  }

  let stopped = false;
  let recog: BrowserRecog | null = null;
  let restartTimer = 0;
  let wakeLock = false;
  let starting = false;
  let announced = false;

  const arm = async () => {
    if (stopped || starting) return;
    starting = true;

    const micOk = await ensureMicPermission();
    if (stopped) {
      starting = false;
      return;
    }
    if (!micOk) {
      starting = false;
      handlers.onError?.(
        `Mic permission needed for “${wakePhraseExample()}” — allow microphone, then refresh`
      );
      return;
    }

    try {
      recog?.abort?.();
      recog?.stop();
    } catch {
      /* ignore */
    }

    const r = new Ctor();
    recog = r;
    r.continuous = true;
    r.interimResults = true;
    r.lang = "en-US";
    r.maxAlternatives = 3;

    r.onstart = () => {
      if (!announced) {
        announced = true;
        handlers.onListening?.(wakePhraseExample());
      }
    };

    r.onresult = (ev) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const result = ev.results[i];
        const parts: string[] = [];
        for (let j = 0; j < result.length; j++) {
          parts.push(result[j].transcript.trim());
        }
        const text = parts.join(" ");
        if (!text) continue;
        if (phraseHits(text, activation) && !wakeLock) {
          wakeLock = true;
          handlers.onWake();
          window.setTimeout(() => {
            wakeLock = false;
          }, 2500);
          return;
        }
        if (result.isFinal && phraseHits(text, sleep)) {
          handlers.onSleep?.();
        }
      }
    };

    r.onerror = (ev) => {
      // Benign — keep listening
      if (
        ev.error === "no-speech" ||
        ev.error === "aborted" ||
        ev.error === "audio-capture"
      ) {
        return;
      }
      if (ev.error === "not-allowed") {
        handlers.onError?.(
          `Mic blocked for wake — allow microphone, say “${wakePhraseExample()}”`
        );
        return;
      }
      if (ev.error === "network") {
        // Chrome sometimes throws network on Speech API — retry
        return;
      }
      console.warn("[wake-word]", ev.error);
    };

    r.onend = () => {
      starting = false;
      if (stopped) return;
      window.clearTimeout(restartTimer);
      restartTimer = window.setTimeout(() => {
        void arm();
      }, 320);
    };

    try {
      r.start();
      starting = false;
    } catch (err) {
      starting = false;
      console.warn("[wake-word] start failed:", err);
      window.clearTimeout(restartTimer);
      restartTimer = window.setTimeout(() => {
        void arm();
      }, 700);
    }
  };

  void arm();

  return () => {
    stopped = true;
    window.clearTimeout(restartTimer);
    try {
      recog?.abort?.();
      recog?.stop();
    } catch {
      /* ignore */
    }
    recog = null;
  };
}
