import { Type } from "typebox";
import { Value } from "typebox/value";
import type { createLocalPersonalMcpConnector } from "./personal-mcp-local.js";
import {
  createBoundLocalPersonalMcpClient,
  matchesLocalPersonalMcpBinding,
  type LocalPersonalMcpBinding,
} from "./personal-mcp-rpc-client.js";
import {
  createPersonalMcpBroker,
  snapshotPersonalMcpReadTools,
  type PersonalMcpReadTool,
} from "./personal-mcp.js";
import type { createSeaglassReaderConnector } from "./personal-reader-seaglass.js";

type RunAuthority = Parameters<ReturnType<typeof createPersonalMcpBroker>["bindRun"]>[0];

type RpcCall = ReturnType<
  typeof import("./local-connection-rpc.js").createLocalConnectionRpcClient
>;
type RpcHandler = Parameters<
  typeof import("./local-connection-rpc.js").listenLocalConnectionRpc
>[1];

const request = Type.Object(
  {
    connectionId: Type.String(),
    generation: Type.String(),
    runId: Type.String(),
    tool: Type.String({ minLength: 1 }),
    arguments: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false },
);
const ready = Type.Object(
  {
    action: Type.Literal("ready"),
    binding: Type.Object(
      {
        profileId: Type.String(),
        connectionId: Type.String(),
        generation: Type.String(),
        runId: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const unavailable = () => new Error("Local personal MCP binding is unavailable.");

function assertBinding(
  { profileId, connectionId, generation, runId }: LocalPersonalMcpBinding,
  run: RunAuthority,
) {
  if (run.profileId !== profileId || !profileId || !connectionId || !generation || !runId) {
    throw unavailable();
  }
}

/** Returns the broker handle, not a transport client that could be rebound to another run. */
export function bindLocalPersonalMcpRun(
  binding: LocalPersonalMcpBinding,
  authority: RunAuthority,
  connection: { revoked: AbortSignal; readTools: readonly PersonalMcpReadTool[]; call: RpcCall },
) {
  assertBinding(binding, authority);
  const { connectionId, profileId } = binding;
  const { revoked, readTools, call } = connection;
  const client = createBoundLocalPersonalMcpClient(binding, call);
  return createPersonalMcpBroker([
    { id: connectionId, profileId, client, revoked, readTools },
  ]).bindRun(authority);
}

/** Dispatches for one operator-bound connector and one already admitted run. */
export function createLocalPersonalMcpRpcDispatch(
  binding: LocalPersonalMcpBinding,
  authority: RunAuthority,
  connection: {
    revoked: AbortSignal;
    readTools: readonly PersonalMcpReadTool[];
    unavailableTools?: ReadonlyMap<string, string>;
    connector: Pick<
      ReturnType<typeof createLocalPersonalMcpConnector | typeof createSeaglassReaderConnector>,
      "call"
    >;
  },
): RpcHandler {
  assertBinding(binding, authority);
  const { connectionId, generation, runId } = binding;
  const { revoked, connector } = connection;
  const lifetime = AbortSignal.any([authority.signal, revoked]);
  const readTools = snapshotPersonalMcpReadTools(connection.readTools);
  const unavailableTools = new Map(connection.unavailableTools);
  const seen = new Set<string>();
  return async (payload, { requestId, deadlineMs, signal: requestSignal, guardRelease }) => {
    const signal = AbortSignal.any([requestSignal, lifetime]);
    const check = () => {
      if (signal.aborted || Date.now() >= deadlineMs) {
        throw unavailable();
      }
      authority.assertCurrent();
    };
    if (Value.Check(ready, payload)) {
      if (!matchesLocalPersonalMcpBinding(payload.binding, binding)) {
        throw unavailable();
      }
      check();
      await authority.revalidate();
      check();
      guardRelease(check);
      return { profileId: binding.profileId, connectionId, generation, runId };
    }
    if (
      !Value.Check(request, payload) ||
      payload.connectionId !== connectionId ||
      payload.generation !== generation ||
      payload.runId !== runId
    ) {
      throw unavailable();
    }
    const tool = readTools.get(payload.tool);
    const unavailableReason = unavailableTools.get(payload.tool);
    if (tool ? !Value.Check(tool, payload.arguments) : !unavailableReason) {
      throw unavailable();
    }
    check();
    if (seen.has(requestId)) {
      throw unavailable();
    }
    seen.add(requestId);
    await authority.revalidate();
    check();
    const result = unavailableReason
      ? { isError: true, content: [{ type: "text", text: unavailableReason }] }
      : await connector.call(payload.tool, JSON.stringify(payload.arguments), {
          signal,
          timeoutMs: deadlineMs - Date.now(),
        });
    check();
    await authority.revalidate();
    check();
    guardRelease(check);
    return result;
  };
}
