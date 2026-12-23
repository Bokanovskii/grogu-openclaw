import path from "node:path";
import { z } from "zod";
import { resolveRuntimeWorkerThreadExecArgv } from "../../src/infra/runtime-worker-url.js";
import { createOwnedWorkerTaskPool } from "../../src/infra/worker-task-pool.js";

const id = z.string().min(1);
const time = z.int().nonnegative();
const outcome = z.enum([
  "pending",
  "running",
  "complete",
  "failed",
  "stopped",
  "skipped",
  "refused",
]);
const trace = z.strictObject({
  trace_id: id,
  request_id: id.nullable(),
  feature: id,
  trigger: id.nullable(),
  started_at_ms: time,
  ended_at_ms: time.nullable(),
  outcome,
});
const span = z.strictObject({
  trace_id: id,
  span_id: id,
  parent_span_id: id.nullable(),
  kind: id,
  provider: id.nullable(),
  model: id.nullable(),
  operation: id.nullable(),
  started_at_ms: time.nullable(),
  ended_at_ms: time.nullable(),
  outcome,
});
const event = z.strictObject({
  event_id: id,
  trace_id: id,
  span_id: id.nullable(),
  at_ms: time,
  recorded_at_ms: time,
  source: id,
  type: id,
  schema_version: z.int().positive(),
  phase: id.nullable(),
  reason: id.nullable(),
  http_status: z.int().min(100).max(599).nullable(),
  facts: z.record(z.string(), z.json()),
});

export const telemetryWrite = z.strictObject({
  traces: z.array(trace),
  spans: z.array(span),
  events: z.array(event),
});
type TelemetryWrite = z.infer<typeof telemetryWrite>;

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
