import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolveRuntimeWorkerThreadExecArgv } from "../../src/infra/runtime-worker-url.js";
import { createOwnedWorkerTaskPool, WorkerTaskError } from "../../src/infra/worker-task-pool.js";
import { VERSION, resolveRuntimeServiceCommit } from "../../src/version.js";
import {
  telemetryRecordsForRecovery,
  type TelemetryWorkerWrite,
  type TelemetryWrite,
  type TelemetryWriteResult,
} from "./telemetry-contract.js";
import { createTelemetryFailureLog } from "./telemetry-failure-log.js";

export function createProtectedTelemetryWriter(stateDir: string) {
  const directory = path.resolve(stateDir, "telemetry");
  const workerUrl = new URL("./telemetry-store.worker.ts", import.meta.url);
  const pool = createOwnedWorkerTaskPool<TelemetryWorkerWrite, TelemetryWriteResult>({
    workerUrl,
    workerOptions: {
      execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl),
      workerData: directory,
    },
    workerClass: "singleton",
    validateResult(result) {
      if (result !== "committed" && result !== "rejected") {
        throw new Error("Protected telemetry worker did not report a terminal write result");
      }
    },
  });
  const failureLog = createTelemetryFailureLog(directory);
  const version = resolveRuntimeServiceCommit() ?? VERSION;
  const submit = (batch: TelemetryWorkerWrite) => pool.run(batch, { timeoutMs: 30_000 });
  let hasPending = false;
  async function replay() {
    await failureLog.replay(async ({ id, records, ...metadata }) => {
      await submit({ id, records, replay: metadata });
    });
    hasPending = false;
  }
  let tail = replay().catch((error: unknown) => {
    hasPending = true;
    console.error("[protected-telemetry] failure log retained:", failureCode(error));
  });
  // Later events can reference spans from an earlier batch saved for replay.
  function serialize(operation: () => Promise<void>) {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  }
  function write(records: TelemetryWrite) {
    return serialize(async () => {
      const id = randomUUID();
      let result: TelemetryWriteResult;
      try {
        if (hasPending) {
          await replay();
        }
        result = await submit({ id, records });
      } catch (error) {
        const code = failureCode(error);
        const reason = code === "overloaded" || code === "unavailable" ? "admission" : "write";
        hasPending = true;
        try {
          await failureLog.append({
            id,
            atMs: Date.now(),
            version,
            reason,
            records: telemetryRecordsForRecovery(records),
          });
        } catch (receiptError) {
          console.error(
            "[protected-telemetry] write and failure log both failed:",
            code,
            failureCode(receiptError),
          );
          throw new Error("Protected telemetry write and failure log both failed", {
            cause: receiptError,
          });
        }
        throw new Error("Protected telemetry write was saved for replay", { cause: error });
      }
      if (result === "rejected") {
        throw new Error("Protected telemetry batch was rejected; failure receipt committed");
      }
    });
  }
  return {
    write,
    close(): Promise<void> {
      return serialize(() => pool.close());
    },
  };
}

function failureCode(error: unknown): string {
  if (error instanceof WorkerTaskError) {
    return error.code;
  }
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^(?:E[A-Z_]{1,39}|ERR_[A-Z_]{1,35})$/.test(error.code)
  ) {
    return error.code;
  }
  return "unknown";
}
