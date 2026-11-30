/**
 * Daemons — long-lived background services, supervised by the kernel
 * (restarted with backoff if they crash).
 *
 *   memoryd   closes finished conversations into episodes (memory consolidation)
 *   reaperd   delivers finished tasks that are still waiting (zombies) once she's awake
 */

function daemons({ deliverPending }) {
  return [
    {
      name: "memoryd",
      describe: "memory consolidation — quiet conversations become episodes",
      intervalMs: 30_000,
      run: ({ services }) => services.memory.tick(),
    },
    {
      name: "reaperd",
      describe: "delivers finished background tasks to the conversation when she's awake",
      intervalMs: 5_000,
      run: () => deliverPending(),
    },
  ];
}

module.exports = { daemons };
