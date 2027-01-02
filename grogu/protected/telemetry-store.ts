import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { isMissingPathError } from "../../src/infra/errors.js";
import { resolveRuntimeWorkerThreadExecArgv } from "../../src/infra/runtime-worker-url.js";
import { createOwnedWorkerTaskPool, WorkerTaskError } from "../../src/infra/worker-task-pool.js";
import { VERSION, resolveRuntimeServiceCommit } from "../../src/version.js";
import {
  prepareTelemetryWrite,
  protectedTelemetryRetentionMs,
  telemetryDatabaseName,
  type AutomationPushUpdate,
  type TelemetryWorkerCommand,
  type TelemetryWrite,
  type TelemetryWriteResult,
} from "./telemetry-contract.js";
import { ingestFailureHandoff } from "./telemetry-failure-handoff.js";
import { createTelemetryFailureLog } from "./telemetry-failure-log.js";

class RejectedTelemetryBatch extends Error {}

export async function hasProtectedTelemetryDatabase(stateDir: string): Promise<boolean> {
  try {
    await lstat(path.resolve(stateDir, "telemetry", telemetryDatabaseName));
    return true;
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
}

export function createProtectedTelemetryWriter(stateDir: string) {
  const directory = path.resolve(stateDir, "telemetry");
  const workerUrl = new URL("./telemetry-store.worker.ts", import.meta.url);
  const pool = createOwnedWorkerTaskPool<TelemetryWorkerCommand, TelemetryWriteResult>({
    workerUrl,
    workerOptions: {
      execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl),
      workerData: directory,
    },
    workerClass: "singleton",
    validateResult(result) {
      if (result !== "committed" && result !== "rejected" && result !== "push_event_not_found") {
        throw new Error("Protected telemetry worker did not report a terminal write result");
      }
    },
  });
  const failureLog = createTelemetryFailureLog(directory);
  const version = resolveRuntimeServiceCommit() ?? VERSION;
  const submit = (command: TelemetryWorkerCommand) => pool.run(command, { timeoutMs: 30_000 });
  let needsReplay = true;
  async function replay() {
    await failureLog.replay(async ({ id, records, ...metadata }) => {
      await submit({ id, records, replay: metadata });
    });
    needsReplay = false;
  }
  let tail: Promise<unknown> = Promise.resolve();
  // Later events can reference spans from an earlier batch saved for replay.
  function serialize<T>(operation: () => Promise<T>) {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  }
  async function commit(records: unknown) {
    const id = randomUUID();
    let result: TelemetryWriteResult;
    try {
      if (needsReplay) {
        await replay();
      }
      result = await submit({ id, records });
    } catch (error) {
      const code = failureCode(error);
      const reason = code === "overloaded" || code === "unavailable" ? "admission" : "write";
      needsReplay = true;
      try {
        await failureLog.append({
          id,
          atMs: Date.now(),
          version,
          reason,
          records: prepareTelemetryWrite(records),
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
    if (result !== "committed") {
      throw new RejectedTelemetryBatch(
        "Protected telemetry batch was rejected; failure receipt committed",
      );
    }
  }
  return {
    write(records: TelemetryWrite) {
      return serialize(() => commit(records));
    },
    updateAutomationPush(pushUpdate: AutomationPushUpdate, assertCurrent?: () => void) {
      return serialize(async () => {
        if (needsReplay) {
          await replay();
        }
        assertCurrent?.();
        const result = await submit({ pushUpdate });
        if (result === "rejected") {
          throw new Error("Push telemetry update was rejected");
        }
        return result;
      });
    },
    ingestFailures(assertCurrent?: () => void) {
      return serialize(() =>
        ingestFailureHandoff(stateDir, async (failures) => {
          assertCurrent?.();
          try {
            await commit({ traces: [], spans: [], events: [], failures });
          } catch (error) {
            if (!(error instanceof RejectedTelemetryBatch)) {
              throw error;
            }
          }
        }),
      );
    },
    prune(now: number, hostStartedAtMs: number, assertCurrent?: () => void): Promise<void> {
      return serialize(async () => {
        assertCurrent?.();
        const result = await submit({
          pruneBeforeMs: Math.max(0, now - protectedTelemetryRetentionMs),
          hostStartedAtMs,
        });
        if (result !== "committed") {
          throw new Error("Protected telemetry retention did not commit");
        }
      });
    },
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
