import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { createLocalConnectionRpcClient } from "./local-connection-rpc.js";

export type LocalPersonalMcpBinding = Readonly<{
  profileId: string;
  connectionId: string;
  generation: string;
  runId: string;
}>;

export function matchesLocalPersonalMcpBinding(
  value: object,
  expected: LocalPersonalMcpBinding,
): boolean {
  const { profileId, connectionId, generation, runId } = expected;
  return (
    Object.keys(value).length === 4 &&
    "profileId" in value &&
    value.profileId === profileId &&
    "connectionId" in value &&
    value.connectionId === connectionId &&
    "generation" in value &&
    value.generation === generation &&
    "runId" in value &&
    value.runId === runId
  );
}

export function createBoundLocalPersonalMcpClient(
  { connectionId, generation, runId }: LocalPersonalMcpBinding,
  call: ReturnType<typeof createLocalConnectionRpcClient>,
): Pick<Client, "callTool"> {
  const unavailable = () => new Error("Local personal MCP binding is unavailable.");
  return {
    async callTool({ name, arguments: args }, _schema, options) {
      if (!options?.timeout || !Number.isSafeInteger(options.timeout) || options.timeout < 1) {
        throw unavailable();
      }
      const { signal, timeout } = options;
      signal?.throwIfAborted();
      const deadlineMs = Date.now() + timeout;
      const result = await call(
        { connectionId, generation, runId, tool: name, arguments: args ?? {} },
        { deadlineMs, signal },
      );
      if (signal?.aborted || Date.now() >= deadlineMs) {
        throw unavailable();
      }
      const parsed = CallToolResultSchema.safeParse(result);
      if (!parsed.success) {
        throw unavailable();
      }
      return parsed.data;
    },
  };
}
