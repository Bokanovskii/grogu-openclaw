import path from "node:path";
import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  CallToolResultSchema,
  ListToolsResultSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { connectMcpClient, disposeMcpClient } from "../../src/agents/mcp-client-lifecycle.js";
import { McpStdioFrameDecoder } from "../../src/agents/mcp-stdio-frame-decoder.js";
import { OpenClawStdioClientTransport } from "../../src/agents/mcp-stdio-transport.js";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { isPlainObject } from "../../src/infra/plain-object.js";

type OperatorManifest = {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  stateDir: string;
  tools: readonly string[];
  catalog?: readonly string[];
};

const operationMs = 10_000;
const argumentBytes = 32 * 1024;
const frameBytes = 64 * 1024;

class LocalMcpUnavailableError extends Error {
  constructor(reason: string) {
    super(`Local MCP provider unavailable: ${reason}.`);
    this.name = "LocalMcpUnavailableError";
  }
}

class LocalMcpInputError extends LocalMcpUnavailableError {}

function isFixedString(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

/** One launch attempt per generation. Only the operator's installation owner can supply a manifest. */
export function createLocalPersonalMcpConnector(manifest: OperatorManifest, revoked: AbortSignal) {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new LocalMcpUnavailableError("unsupported process host");
  }
  if (!isPlainObject(manifest)) {
    throw new LocalMcpUnavailableError("invalid operator manifest");
  }
  const { command, args, env, stateDir, tools, catalog = tools } = manifest;
  if (
    !isFixedString(command) ||
    !path.isAbsolute(command) ||
    !isFixedString(stateDir) ||
    !path.isAbsolute(stateDir) ||
    !Array.isArray(args) ||
    ![...args].every(isFixedString) ||
    !isPlainObject(env) ||
    !Object.entries(env).every(
      ([key, value]) =>
        key !== "__proto__" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && isFixedString(value),
    ) ||
    !Array.isArray(tools) ||
    tools.length === 0 ||
    ![...tools].every((name) => isFixedString(name) && name.length > 0) ||
    new Set(tools).size !== tools.length ||
    !Array.isArray(catalog) ||
    ![...catalog].every((name) => isFixedString(name) && name.length > 0) ||
    new Set(catalog).size !== catalog.length ||
    !tools.every((name) => catalog.includes(name))
  ) {
    throw new LocalMcpUnavailableError("invalid operator manifest");
  }

  const reviewedTools = new Set(tools);
  const expectedCatalog = new Set(catalog);
  const transport = new OpenClawStdioClientTransport({
    command,
    args: [...args],
    // Node propagates this variable even with an explicit env unless the child supplies a value.
    env: { NODE_V8_COVERAGE: "", ...env },
    cwd: stateDir,
    exactEnv: true,
    stderr: "ignore",
    decoder: new McpStdioFrameDecoder(frameBytes),
  });
  const client = new Client(
    { name: "grogu-local-personal-mcp", version: "1" },
    { enforceStrictCapabilities: true },
  );
  const lifetime = new AbortController();
  let started = false;
  let ready = false;
  let busy = false;
  let shutdown: Promise<void> | undefined;

  function stop(): Promise<void> {
    if (!shutdown) {
      // Publish the join before retiring the connection. Close callbacks can reenter stop.
      shutdown = Promise.resolve().then(async () => {
        // Retirement cuts off delivery immediately; disposal still holds the process owner.
        void transport.retire().catch(() => undefined);
        const outcome = await disposeMcpClient({ client, transport, transportType: "stdio" });
        if (outcome !== "closed") {
          throw new LocalMcpUnavailableError("process teardown could not be confirmed");
        }
      });
      void shutdown.catch(() => {}); // The operator observes any cleanup failure through stop().
      lifetime.abort();
      revoked.removeEventListener("abort", onRevoked);
    }
    return shutdown;
  }

  function onRevoked() {
    void stop();
  }

  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Client uses callback properties.
  client.onclose = onRevoked;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Client uses callback properties.
  client.onerror = onRevoked;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP transport uses callback properties.
  transport.onexit = onRevoked;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    void stop();
  });

  async function run<T>(
    work: (signal: AbortSignal, check: () => void) => Promise<T>,
    timeoutMs: number,
    parent?: AbortSignal,
  ): Promise<T> {
    const deadline = performance.now() + timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any(
      parent ? [timeout, parent, lifetime.signal] : [timeout, lifetime.signal],
    );
    const failure = () =>
      new LocalMcpUnavailableError(
        timeout.aborted || performance.now() >= deadline
          ? "operation timed out"
          : signal.aborted
            ? "operation ended"
            : "provider or protocol failed",
      );
    const check = () => {
      if (signal.aborted || performance.now() >= deadline) {
        throw failure();
      }
    };
    try {
      check();
      const result = await racePromiseWithAbortSignal(() => work(signal, check), signal, failure);
      check();
      return result;
    } catch (error) {
      const unavailable = error instanceof LocalMcpUnavailableError ? error : failure();
      if (!(error instanceof LocalMcpInputError)) {
        void stop();
      }
      throw unavailable;
    }
  }

  return {
    signal: lifetime.signal,
    async start(): Promise<void> {
      if (started || lifetime.signal.aborted || revoked.aborted) {
        throw new LocalMcpUnavailableError("connection generation cannot start");
      }
      started = true;
      revoked.addEventListener("abort", onRevoked, { once: true });
      await run(async (signal) => {
        await connectMcpClient({ client, transport, timeoutMs: operationMs, signal });
        signal.throwIfAborted();
        const { tools: advertisedTools, nextCursor } = await client.request(
          { method: "tools/list", params: {} },
          ListToolsResultSchema,
          { signal, timeout: operationMs },
        );
        const names = new Set(advertisedTools.map(({ name }) => name));
        if (
          nextCursor !== undefined ||
          advertisedTools.length !== expectedCatalog.size ||
          names.size !== expectedCatalog.size ||
          [...names].some((name) => !expectedCatalog.has(name))
        ) {
          throw new LocalMcpUnavailableError(
            "provider tool list does not match the operator manifest",
          );
        }
        signal.throwIfAborted();
      }, operationMs);
      if (lifetime.signal.aborted) {
        throw new LocalMcpUnavailableError("connection generation ended");
      }
      ready = true;
    },
    async call(
      name: string,
      argumentsJson: string,
      { signal, timeoutMs = operationMs }: { signal?: AbortSignal; timeoutMs?: number } = {},
    ) {
      if (!ready || lifetime.signal.aborted || signal?.aborted || !reviewedTools.has(name)) {
        throw new LocalMcpUnavailableError("connection or tool is not available");
      }
      if (busy) {
        throw new LocalMcpUnavailableError("another call is active");
      }
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > operationMs) {
        throw new LocalMcpUnavailableError("invalid call deadline");
      }
      busy = true;
      try {
        const result = await run(
          async (operationSignal, check) => {
            if (
              typeof argumentsJson !== "string" ||
              argumentsJson.length > argumentBytes ||
              Buffer.byteLength(argumentsJson) > argumentBytes
            ) {
              throw new LocalMcpInputError("invalid or oversized tool arguments");
            }
            let payload: unknown;
            try {
              payload = JSON.parse(argumentsJson);
            } catch {
              throw new LocalMcpInputError("invalid tool arguments");
            }
            if (!isPlainObject(payload)) {
              throw new LocalMcpInputError("invalid tool arguments");
            }
            check();
            return await client.request(
              { method: "tools/call", params: { name, arguments: payload } },
              CallToolResultSchema,
              { signal: operationSignal, timeout: timeoutMs },
            );
          },
          timeoutMs,
          signal,
        );
        if (lifetime.signal.aborted || signal?.aborted) {
          void stop();
          throw new LocalMcpUnavailableError("operation ended");
        }
        return result;
      } finally {
        busy = false;
      }
    },
    stop,
  };
}
