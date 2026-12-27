import { fork } from "node:child_process";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import { telemetryCatalog } from "./telemetry-catalog.js";
import { resolveProtectedTelemetryDatabase } from "./telemetry-store-path.js";

export const adminTelemetryTool = "admin_telemetry_sql";
const adminTelemetryFailureCodes = [
  "telemetry_database_unavailable",
  "telemetry_access_revoked",
  "telemetry_sql_not_read_only",
  "telemetry_sql_multiple_statements",
  "telemetry_sql_prepare_failed",
  "telemetry_sql_execute_failed",
  "telemetry_sql_result_too_large",
] as const;
export type AdminTelemetryFailureCode = (typeof adminTelemetryFailureCodes)[number];
export type AdminTelemetryReply =
  | { failed: false; text: string }
  | { failed: true; text: string; code: AdminTelemetryFailureCode };

export function isAdminTelemetryFailureCode(value: unknown): value is AdminTelemetryFailureCode {
  return adminTelemetryFailureCodes.some((code) => code === value);
}

export async function readAdminTelemetry(
  stateDir: string,
  sql: string,
  signal: AbortSignal,
): Promise<AdminTelemetryReply> {
  signal.throwIfAborted();
  const filename = resolveProtectedTelemetryDatabase(path.resolve(stateDir, "telemetry"), false);
  if (!filename) {
    return {
      failed: true,
      code: "telemetry_database_unavailable",
      text: JSON.stringify({ error: "No telemetry database has been recorded yet." }),
    };
  }
  return await new Promise((resolve, reject) => {
    const child = fork(new URL("./admin-telemetry-process.ts", import.meta.url), [], {
      env: {},
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let result: AdminTelemetryReply | undefined;
    let error: Error | undefined;
    // Terminating a worker thread does not interrupt a synchronous SQLite call.
    const cancel = () => child.kill("SIGKILL");
    child.on("message", (message: unknown) => {
      if (
        !result &&
        isRecord(message) &&
        typeof message.text === "string" &&
        Buffer.byteLength(message.text) <= MEMBER_WORKER_TOOL_RESULT_BYTES
      ) {
        if (message.failed === false) {
          result = { failed: false, text: message.text };
          return;
        }
        if (message.failed === true && isAdminTelemetryFailureCode(message.code)) {
          result = { failed: true, text: message.text, code: message.code };
          return;
        }
      }
      error = new Error("The telemetry query process returned an invalid response.");
      cancel();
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
