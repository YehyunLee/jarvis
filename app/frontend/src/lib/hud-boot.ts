/**
 * Wake / sleep hooks. Chrome visibility is owned by the backend agent via set_hud.
 * Frontend only logs — it does not invent which panels appear.
 */

import { clearHudChrome, hudAgentLog } from "./hud-bus";

/** Voice up — chrome stays closed until the user asks the agent to show it */
export async function runJarvisBoot(providerLabel: string) {
  clearHudChrome();
  hudAgentLog(`BOOT · ${providerLabel}`, "sys");
  hudAgentLog("HUD STANDBY · PANELS CLOSED", "sys");
}

export function abortHudBoot() {
  clearHudChrome();
  hudAgentLog("HUD SLEEP", "sys");
}

/** Tools no longer auto-toggle chrome — agent must call set_hud */
export function pulseHudForTool(toolName: string) {
  if (toolName === "set_hud") return;
  hudAgentLog(`EXEC ${toolName}`, "tool");
}
