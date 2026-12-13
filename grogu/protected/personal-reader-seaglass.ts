import { Value } from "typebox/value";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { isPlainObject } from "../../src/infra/plain-object.js";
import {
  closeOwnedStdioProcess,
  createOwnedStdioProcess,
  OwnedStdioCleanupError,
} from "../../src/process/owned-stdio.js";
import {
  isMessagesReadFailureCode,
  type MessagesReadFailureCode,
} from "../../src/state/protected-tool-telemetry.js";
import { seaglassOwnerReadTools } from "./personal-mcp-seaglass-policy.js";

export const sealedSeaglassMode = "seaglass-native-one-shot-v1";
export const sealedSeaglassCommand =
  "/Library/PrivilegedHelperTools/ai.grogu.seaglass-reader/payload/bin/ai.grogu.seaglass-reader";
export const sealedSeaglassReadTools = seaglassOwnerReadTools;

const requestBytes = 16_384;
const stdoutBytes = 32 * 1024;
const stderrBytes = 4096;
const operationMs = 10_000;
const unavailable = () => new Error("Seaglass reader is unavailable.");

function canLaunchWithEmptyEnv() {
  // Node injects coverage and permission settings even with an explicit empty env.
  return (
    (process.platform === "darwin" || process.platform === "linux") &&
    !Object.hasOwn(process.env, "NODE_V8_COVERAGE") &&
    !process.permission
  );
}

/** One native child for the admitted operation. Readiness does not launch a child. */
export function createSeaglassReaderConnector(command: string, revoked: AbortSignal) {
  const owner = new AbortController();
  const lifetime = AbortSignal.any([owner.signal, revoked]);
  let ready = false;
  let operation: Promise<unknown> | undefined;
  let cleanupUnconfirmed = false;

  async function read(request: Buffer, timeoutMs: number, caller?: AbortSignal) {
    const deadline = performance.now() + timeoutMs;
    const ioFailed = new AbortController();
    const signal = AbortSignal.any([
      lifetime,
      ioFailed.signal,
      AbortSignal.timeout(timeoutMs),
      ...(caller ? [caller] : []),
    ]);
    function check() {
      if (signal.aborted || performance.now() >= deadline) {
        throw unavailable();
      }
    }

    try {
      check();
      const child = await createOwnedStdioProcess({
        argv: [command],
        cwd: "/",
        env: {},
        exactEnv: true,
        abortSignal: signal,
      });
      const terminate = () => child.kill("SIGKILL");
      signal.addEventListener("abort", terminate, { once: true });
      let success = false;
      let output: string | undefined;
      let failure: MessagesReadFailureCode | undefined;
      try {
        const stdout: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let size = 0;
        let stderr = 0;
        child.onError(() => ioFailed.abort());
        child.onStdout(
          () => {},
          (chunk) => {
            size += chunk.length;
            if (size > stdoutBytes) {
              ioFailed.abort();
            } else {
              stdout.push(chunk);
            }
          },
        );
        child.onStderr(
          () => {},
          (chunk) => {
            stderr += chunk.length;
            if (stderr > stderrBytes) {
              ioFailed.abort();
            } else {
              stderrChunks.push(chunk);
            }
          },
        );
        check();
        if (!child.stdin || !child.supportsRawOutput) {
          throw unavailable();
        }
        child.stdin.write(request, (error) => {
          if (error) {
            ioFailed.abort();
          }
        });
        child.stdin.end();
        const exit = await racePromiseWithAbortSignal(() => child.wait(), signal, unavailable);
        check();
        const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          Buffer.concat(stdout, size),
        );
        const diagnostic =
          exit.code === 1 && exit.signal === null && !line.length
            ? /^SEAGLASS_FAILURE:([a-z-]+)\nSeaglass reader could not complete the request\.\n$/u.exec(
                Buffer.concat(stderrChunks, stderr).toString("utf8"),
              )?.[1]
            : undefined;
        if (isMessagesReadFailureCode(diagnostic)) {
          failure = diagnostic;
        } else if (
          exit.code !== 0 ||
          exit.signal !== null ||
          stderr !== 0 ||
          !line.startsWith("{") ||
          !line.endsWith("}\n") ||
          line.indexOf("\n") !== line.length - 1
        ) {
          throw unavailable();
        } else {
          const parsed: unknown = JSON.parse(line);
          if (!isPlainObject(parsed)) {
            throw unavailable();
          }
          output = line.slice(0, -1);
        }
        success = true;
      } finally {
        try {
          if (await closeOwnedStdioProcess(child, { force: !success })) {
            success = false;
          }
        } catch {
          cleanupUnconfirmed = true;
        } finally {
          signal.removeEventListener("abort", terminate);
        }
      }
      check();
      if (success && !cleanupUnconfirmed && failure) {
        return {
          isError: true as const,
          content: [
            { type: "text" as const, text: "The Messages reader could not complete the read." },
          ],
          _meta: { messagesReadFailure: failure },
        };
      }
      if (!success || cleanupUnconfirmed || !output) {
        throw unavailable();
      }
      // The internal RPC broker accepts one text result. The child speaks no MCP.
      return { content: [{ type: "text" as const, text: output }] };
    } catch (error) {
      cleanupUnconfirmed ||= error instanceof OwnedStdioCleanupError;
      throw unavailable();
    }
  }

  return {
    signal: lifetime,
    async start() {
      if (ready || lifetime.aborted || !canLaunchWithEmptyEnv()) {
        throw unavailable();
      }
      ready = true;
    },
    async call(
      name: string,
      argumentsJson: string,
      { signal, timeoutMs = operationMs }: { signal?: AbortSignal; timeoutMs?: number } = {},
    ) {
      if (
        !ready ||
        operation ||
        lifetime.aborted ||
        signal?.aborted ||
        !canLaunchWithEmptyEnv() ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > operationMs ||
        Buffer.byteLength(argumentsJson) > requestBytes
      ) {
        throw unavailable();
      }
      const tool = sealedSeaglassReadTools.find((entry) => entry.name === name);
      let args: unknown;
      try {
        args = JSON.parse(argumentsJson);
      } catch {
        throw unavailable();
      }
      if (!tool || !isPlainObject(args) || !Value.Check(tool.arguments, args)) {
        throw unavailable();
      }
      const request = Buffer.from(JSON.stringify({ name, arguments: args }));
      if (request.length > requestBytes) {
        throw unavailable();
      }
      const pending = read(request, timeoutMs, signal);
      operation = pending;
      return await pending;
    },
    async stop() {
      owner.abort();
      await operation?.catch(() => undefined);
      if (cleanupUnconfirmed) {
        throw unavailable();
      }
    },
  };
}
