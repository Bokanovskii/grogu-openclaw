import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ProtectedPersonalConnectionsStatus } from "@openclaw/gateway-protocol/protected";
import type { TObject } from "typebox";
import { Memory } from "typebox/system";
import { Value } from "typebox/value";
import type { McpElicitationHandler } from "../../src/agents/mcp-client-elicitation.js";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { isPlainObject } from "../../src/infra/plain-object.js";

type ObjectArguments = Omit<TObject, "required"> & { required: TObject["required"] | undefined };
export type PersonalMcpReadTool = { name: string; arguments: ObjectArguments };

type ConnectionStatus = ProtectedPersonalConnectionsStatus["connections"][number];
type ApproveRead = (
  operation: Readonly<{
    profileId: string;
    sessionHash: string;
    runId: string;
    connectionId: string;
    provider: ConnectionStatus["kind"];
    tool: string;
    arguments: Record<string, unknown>;
    signal: AbortSignal;
  }>,
) => ReturnType<McpElicitationHandler>;

type Connector = {
  id: string;
  profileId: string;
  client: Pick<Client, "callTool">;
  revoked: AbortSignal;
  readTools: readonly PersonalMcpReadTool[];
  foreground?: { kind: ConnectionStatus["kind"]; approveRead: ApproveRead };
};

export type ObservedPersonalConnection = ConnectionStatus & { revoked?: AbortSignal };
export type ProtectedPersonalConnectionSource = Readonly<
  Omit<Connector, "foreground"> & {
    kind: ConnectionStatus["kind"];
    approveRead?: ApproveRead;
    observeStatus: (this: void, signal: AbortSignal) => Promise<ConnectionStatus["state"]>;
  }
>;

type RunAuthority = {
  profileId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};
type ForegroundRunAuthority = RunAuthority & { sessionHash: string; runId: string };

export type PersonalMcpRead = <T>(request: {
  connectionId: string;
  tool: string;
  input: unknown;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
  release: (text: string) => T;
}) => Promise<T>;

const operationMs = 10_000;
const replyBytes = 32 * 1024;
const unavailable = () => new Error("Personal connection or read tool is unavailable.");
const ended = () => new Error("The personal connection or chat run has ended.");

export function composeProtectedPersonalConnection(source?: ProtectedPersonalConnectionSource) {
  if (!source) {
    return {};
  }
  const { id, profileId, kind, client, readTools, revoked, observeStatus, approveRead } = source;
  return {
    ...(approveRead
      ? {
          bindPrivatePersonalRead: createPersonalMcpBroker([
            { id, profileId, client, readTools, revoked, foreground: { kind, approveRead } },
          ]).bindPrivateRead,
        }
      : {}),
    async readPersonalConnectionsStatus(
      admittedProfileId: string,
      requestSignal: AbortSignal,
    ): Promise<ObservedPersonalConnection[]> {
      if (admittedProfileId !== profileId || revoked.aborted) {
        return [];
      }
      const signal = AbortSignal.any([requestSignal, revoked, AbortSignal.timeout(operationMs)]);
      try {
        const state = await racePromiseWithAbortSignal(() => observeStatus(signal), signal);
        signal.throwIfAborted();
        return [{ id, kind, state, revoked }];
      } catch (error) {
        if (revoked.aborted) {
          return [];
        }
        throw error;
      }
    },
  };
}

export function snapshotPersonalMcpReadTools(tools: readonly PersonalMcpReadTool[]) {
  const contracts = new Map<string, ObjectArguments>();
  for (const tool of tools) {
    if (
      !tool.name ||
      contracts.has(tool.name) ||
      !("additionalProperties" in tool.arguments) ||
      tool.arguments.additionalProperties !== false
    ) {
      throw new Error("Invalid personal MCP read tool contract.");
    }
    // TypeBox refinements contain local validation functions, not wire schema data.
    contracts.set(tool.name, Memory.Clone(tool.arguments));
  }
  return contracts;
}

/** The operator supplies already-connected, account-bound clients and fixed local read contracts. */
export function createPersonalMcpBroker(connectors: readonly Connector[]) {
  type BoundConnector = Omit<Connector, "readTools"> & { readTools: Map<string, ObjectArguments> };
  const members = new Map<string, Map<string, BoundConnector>>();
  const clientOwners = new Map<Connector["client"], string>();
  for (const connector of connectors) {
    const connections = members.get(connector.profileId) ?? new Map<string, BoundConnector>();
    const clientOwner = clientOwners.get(connector.client);
    if (
      !connector.profileId ||
      !connector.id ||
      !connector.readTools.length ||
      connections.has(connector.id) ||
      (clientOwner !== undefined && clientOwner !== connector.profileId)
    ) {
      throw new Error("Invalid personal MCP connection binding.");
    }
    const { client } = connector;
    connections.set(connector.id, {
      ...connector,
      ...(connector.foreground ? { foreground: { ...connector.foreground } } : {}),
      client: { callTool: client.callTool.bind(client) },
      readTools: snapshotPersonalMcpReadTools(connector.readTools),
    });
    clientOwners.set(client, connector.profileId);
    members.set(connector.profileId, connections);
  }

  const prepareCall = (connection: BoundConnector | undefined, name: string, input: unknown) => {
    const tool = connection?.readTools.get(name);
    if (!connection || !tool || connection.revoked.aborted) {
      throw unavailable();
    }
    let args: unknown;
    try {
      args = structuredClone(input);
    } catch {
      throw new Error("Invalid personal connection read arguments.");
    }
    if (!isPlainObject(args) || !Value.Check(tool, args)) {
      throw new Error("Invalid personal connection read arguments.");
    }
    return { name, arguments: args };
  };
  return {
    // The operator-admitted local transport does not grant foreground HTTP access.
    bindRun(authority: RunAuthority) {
      const connections = members.get(authority.profileId);
      if (!connections) {
        return undefined;
      }
      return {
        list: () =>
          withinRun(
            authority,
            [],
            async () => {},
            () =>
              [...connections.values()]
                .filter(({ foreground, revoked }) => !foreground && !revoked.aborted)
                .map(({ id, readTools }) => ({ id, tools: [...readTools.keys()] })),
          ),
        async read(connectionId: string, name: string, input: unknown) {
          assertRun(authority);
          const connection = connections.get(connectionId);
          if (!connection || connection.foreground) {
            throw unavailable();
          }
          const call = prepareCall(connection, name, input);
          return withinRun(
            authority,
            [connection.revoked],
            (check, signal, deadline) => readText(connection.client, call, signal, deadline, check),
            (text) => text,
          );
        },
      };
    },
    bindPrivateRead(authority: ForegroundRunAuthority): PersonalMcpRead | undefined {
      const { profileId, sessionHash, runId } = authority;
      const connections = members.get(profileId);
      if (!connections || ![...connections.values()].some(({ foreground }) => foreground)) {
        return undefined;
      }
      let used = false;
      return async ({ connectionId, tool: name, input, ...delivery }) => {
        const connection = connections.get(connectionId);
        if (used || !connection?.foreground) {
          throw unavailable();
        }
        const call = prepareCall(connection, name, input);
        used = true;
        const { kind, approveRead } = connection.foreground;
        return withinRun(
          {
            ...authority,
            assertCurrent() {
              authority.assertCurrent();
              delivery.assertCurrent();
            },
            async revalidate() {
              await authority.revalidate();
              await delivery.revalidate();
            },
          },
          [delivery.signal, connection.revoked],
          async (check, signal, deadline, verify) => {
            check();
            let approval: Awaited<ReturnType<ApproveRead>> | undefined;
            try {
              approval = await approveRead({
                profileId,
                sessionHash,
                runId,
                connectionId,
                provider: kind,
                tool: name,
                arguments: structuredClone(call.arguments),
                signal,
              });
            } catch {
              check();
              throw new Error("Personal connection approval did not complete.");
            }
            if (
              approval?.action !== "accept" ||
              approval.content?.approval_choice !== "ALLOW_ONCE"
            ) {
              throw new Error("Personal connection approval was not granted.");
            }
            await verify();
            return readText(connection.client, call, signal, deadline, check);
          },
          delivery.release,
        );
      };
    },
  };
}

function assertRun(authority: RunAuthority) {
  try {
    authority.signal.throwIfAborted();
    authority.assertCurrent();
  } catch {
    throw ended();
  }
}

async function withinRun<T, Released>(
  authority: RunAuthority,
  revocationSignals: AbortSignal[],
  operation: (
    check: () => void,
    signal: AbortSignal,
    deadline: number,
    verify: () => Promise<void>,
  ) => Promise<T>,
  release: (result: T) => Released,
): Promise<Released> {
  const deadline = performance.now() + operationMs;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), operationMs);
  const signal = AbortSignal.any([authority.signal, timeout.signal, ...revocationSignals]);
  const cancellation = () =>
    authority.signal.aborted || revocationSignals.some((revoked) => revoked.aborted)
      ? ended()
      : new Error("The personal connection request timed out.");
  const check = () => {
    if (signal.aborted || performance.now() >= deadline) {
      throw cancellation();
    }
    assertRun(authority);
  };
  const verify = async () => {
    check();
    try {
      await authority.revalidate();
    } catch {
      throw ended();
    }
    check();
  };
  try {
    const result = await racePromiseWithAbortSignal(
      async () => {
        await verify();
        const value = await operation(check, signal, deadline, verify);
        await verify();
        return value;
      },
      signal,
      cancellation,
    );
    check();
    return release(result);
  } finally {
    clearTimeout(timer);
  }
}

async function readText(
  client: Connector["client"],
  call: { name: string; arguments: Record<string, unknown> },
  signal: AbortSignal,
  deadline: number,
  check: () => void,
) {
  check();
  let reply: Awaited<ReturnType<Client["callTool"]>>;
  try {
    reply = await client.callTool(call, undefined, {
      signal,
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
    });
  } catch {
    check();
    throw new Error("The personal connection read failed.");
  }
  check();
  if (reply.isError || !Array.isArray(reply.content) || !reply.content.length) {
    throw new Error("The personal connection read failed.");
  }
  const parts: string[] = [];
  let bytes = 0;
  for (const item of reply.content) {
    if (item.type !== "text" || typeof item.text !== "string") {
      throw new Error("The personal connection returned unsupported content.");
    }
    bytes += Buffer.byteLength(item.text) + (parts.length ? 1 : 0);
    if (bytes > replyBytes) {
      throw new Error("The personal connection reply exceeds 32 KiB.");
    }
    parts.push(item.text);
  }
  return parts.join("\n");
}
