---
tags: [component, frontend]
---
# Site Sync

`app/frontend/src/lib/site-sync.ts` — started once by ToolExecutor.

1. **Down:** `agentWSClient.onSite` → `applyRemote()` → [[HUD Bus]] inside `withRemote`. Also applies layout/text scale to the [[AR Scene]].
2. **Up:** `onSiteIntent` → `sendUiPatch`. Fields changed locally are protected from stale pushes for 800 ms.
3. **Telemetry:** subscribes to sensor slices + logs, sends changed slices every 250 ms.
4. **Migration:** on first connect, copies old localStorage positions/settings up to the backend, then deletes them.

The WS client (`agent-ws-client.ts`) reconnects forever (backoff ≤10 s) and ignores `onclose` from replaced sockets.
