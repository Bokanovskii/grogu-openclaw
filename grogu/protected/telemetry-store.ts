import path from "node:path";
import { resolveRuntimeWorkerThreadExecArgv } from "../../src/infra/runtime-worker-url.js";
import { createOwnedWorkerTaskPool } from "../../src/infra/worker-task-pool.js";
import type { TelemetryWrite } from "./telemetry-contract.js";

export function createProtectedTelemetryWriter(stateDir: string) {
  const directory = path.resolve(stateDir, "telemetry");
  const workerUrl = new URL("./telemetry-store.worker.ts", import.meta.url);
  const pool = createOwnedWorkerTaskPool<TelemetryWrite, undefined>({
    workerUrl,
    workerOptions: {
      execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl),
      workerData: directory,
    },
    workerClass: "singleton",
  });
  return {
    async write(records: TelemetryWrite): Promise<void> {
      // The worker acknowledges only after commit. Never fire-and-forget on admission failure.
      await pool.run(records, { timeoutMs: 30_000 });
    },
    async close(): Promise<void> {
      await pool.close();
    },
  };
}
