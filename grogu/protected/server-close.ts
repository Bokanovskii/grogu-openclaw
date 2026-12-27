import type { createProtectedServer } from "./server.js";

export async function closeProtectedServer(
  server: ReturnType<typeof createProtectedServer>,
  app: { shutdown: () => Promise<void> },
  stateDir: string,
) {
  const draining = app.shutdown();
  const listenerClosed = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await Promise.all([listenerClosed, draining]);
  await server.flushFailureHandoff().catch(() => {
    console.warn("[protected-telemetry] failure handoff could not be saved at shutdown");
  });
  const { closePreparedModelRuntimeSnapshots } =
    await import("../../src/agents/prepared-model-runtime.lifecycle.js");
  const { closeSessionTranscriptReconcileWorkerPool } =
    await import("../../src/config/sessions/session-transcript-reconcile-pool.js");
  const { closeOpenClawAgentDatabasesAsync } =
    await import("../../src/state/openclaw-agent-db-lifecycle.js");
  const { closeSkillsWatchers } = await import("../../src/skills/runtime/refresh.js");
  const { closeOpenClawStateDatabaseByPathAsync } =
    await import("../../src/state/openclaw-state-db-cache.js");
  const { resolveOpenClawStateSqlitePath } =
    await import("../../src/state/openclaw-state-db.paths.js");
  await closeSkillsWatchers();
  // Shared state still owns the lease releases from the agent database workers.
  await closePreparedModelRuntimeSnapshots();
  await closeSessionTranscriptReconcileWorkerPool();
  await closeOpenClawAgentDatabasesAsync(stateDir);
  await closeOpenClawStateDatabaseByPathAsync(
    resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
  );
}
