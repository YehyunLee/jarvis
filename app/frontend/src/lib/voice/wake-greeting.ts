/**
 * Wake lines — derived from active agent soul JSON.
 */

import {
  agentWakeGreeting,
  getAgentWakeInstruction,
} from "../agent-soul";

/** Greeting chosen by the backend for this wake (e.g. "Hey Darcy — what's up?") */
let backendGreeting: { text: string; at: number } | null = null;

export function setBackendWakeGreeting(text: string | undefined | null) {
  backendGreeting = text?.trim() ? { text: text.trim(), at: Date.now() } : null;
}

/**
 * Woken with a request ("Mekkana, what should I bring?"): no hello — the
 * request arrives as the first turn and she answers it directly.
 */
let answerMode: number | null = null;
export function setWakeAnswerMode() {
  answerMode = Date.now();
  backendGreeting = null;
}
/** True once for the session being opened (then cleared) */
export function takeWakeAnswerMode(): boolean {
  const on = answerMode != null && Date.now() - answerMode < 20000;
  answerMode = null;
  return on;
}
export function wakeAnswerModeActive() {
  return answerModeActive();
}
function answerModeActive() {
  return answerMode != null && Date.now() - answerMode < 20000;
}

/** Spoken first line after wake — the backend's (knows who woke it), else from the soul */
export function getWakeGreeting(): string {
  if (answerModeActive()) return ""; // say nothing first; answer the request
  if (backendGreeting && Date.now() - backendGreeting.at < 20000) {
    const t = backendGreeting.text;
    backendGreeting = null;
    return t;
  }
  return agentWakeGreeting();
}

/** Instruction after connect — says the backend's greeting when it knows who woke it */
export function getWakeInstruction(): string {
  if (backendGreeting && Date.now() - backendGreeting.at < 20000) {
    const t = backendGreeting.text;
    backendGreeting = null;
    return `${getAgentWakeInstruction()} Open with this hello (it's who just woke you): "${t}"`;
  }
  return getAgentWakeInstruction();
}
