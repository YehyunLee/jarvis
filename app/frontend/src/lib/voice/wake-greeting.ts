/**
 * Wake lines — derived from active agent soul JSON.
 */

import {
  agentFirstMessage,
  getAgentWakeInstruction,
} from "../agent-soul";

/** Spoken first line after wake */
export function getWakeGreeting(): string {
  return agentFirstMessage();
}

/** Instruction after connect — from soul JSON */
export function getWakeInstruction(): string {
  return getAgentWakeInstruction();
}
