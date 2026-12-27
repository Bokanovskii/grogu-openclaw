import { fork } from "node:child_process";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import { telemetryCatalog } from "./telemetry-catalog.js";
import { resolveProtectedTelemetryDatabase } from "./telemetry-store-path.js";

export const adminTelemetryTool = "admin_telemetry_sql";
type QueryReply = { failed: boolean; text: string };

export async function readAdminTelemetry(
  stateDir: string,
  sql: string,
  signal: AbortSignal,
): Promise<QueryReply> {
  signal.throwIfAborted();
  const filename = resolveProtectedTelemetryDatabase(path.resolve(stateDir, "telemetry"), false);
  if (!filename) {
    return {
      failed: true,
      text: JSON.stringify({ error: "No telemetry database has been recorded yet." }),
    };
  }
  return await new Promise((resolve, reject) => {
    const child = fork(new URL("./admin-telemetry-process.ts", import.meta.url), [], {
      env: {},
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let result: QueryReply | undefined;
    let error: Error | undefined;
    // Terminating a worker thread does not interrupt a synchronous SQLite call.
    const cancel = () => child.kill("SIGKILL");
    child.on("message", (message: unknown) => {
      if (
        !result &&
        isRecord(message) &&
        typeof message.failed === "boolean" &&
        typeof message.text === "string" &&
        Buffer.byteLength(message.text) <= MEMBER_WORKER_TOOL_RESULT_BYTES
      ) {
        result = { failed: message.failed, text: message.text };
      } else {
        error = new Error("The telemetry query process returned an invalid response.");
        cancel();
      }
    });
    child.once("error", (cause) => {
      error = cause;
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) {
        reject(signal.reason);
      } else if (code === 0 && result && !error) {
        resolve(result);
      } else {
        reject(new Error("The telemetry query process did not finish.", { cause: error }));
      }
    });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
    } else {
      child.send(
        { filename, sql, maxBytes: MEMBER_WORKER_TOOL_RESULT_BYTES, catalog: telemetryCatalog },
        (cause) => {
          if (cause) {
            error = cause;
            cancel();
          }
        },
      );
    }
  });
}
