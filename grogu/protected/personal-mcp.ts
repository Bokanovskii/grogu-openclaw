import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type {
  ProtectedForegroundCalendarListApproval,
  ProtectedForegroundCalendarListInput,
  ProtectedPersonalConnectionRead,
  ProtectedPersonalConnectionReadAnswer,
  ProtectedPersonalConnectionReadApproval,
  ProtectedPersonalConnectionsStatus,
} from "@openclaw/gateway-protocol/protected";
import type { TObject } from "typebox";
import { Memory } from "typebox/system";
import { Value } from "typebox/value";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { isPlainObject } from "../../src/infra/plain-object.js";
import {
  appleCalendarEventListTool,
  createAppleCalendarReadPolicy,
} from "./personal-mcp-calendar-policy.js";

type ObjectArguments = Omit<TObject, "required"> & { required: TObject["required"] | undefined };
export type PersonalMcpReadTool = { name: string; arguments: ObjectArguments };

type ConnectionStatus = ProtectedPersonalConnectionsStatus["connections"][number];
type Connector = {
  id: string;
  profileId: string;
  client: Pick<Client, "callTool">;
  revoked: AbortSignal;
  readTools: readonly PersonalMcpReadTool[];
  syntheticForeground?: ProtectedPersonalConnectionReadApproval["provider"];
};

export type ObservedPersonalConnection = ConnectionStatus & { revoked?: AbortSignal };
export type ProtectedPersonalConnectionSource = Readonly<
  Omit<Connector, "syntheticForeground"> & {
    kind: ConnectionStatus["kind"];
    foregroundApproval?: "synthetic";
    observeStatus: (this: void, signal: AbortSignal) => Promise<ConnectionStatus["state"]>;
  }
>;

type RunAuthority = {
  profileId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};
type ReadDelivery = {
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};

export type SyntheticForegroundCalendarList = Readonly<
  Pick<Connector, "id" | "profileId" | "client" | "revoked"> & {
    selectedCalendarIds: readonly string[];
  }
>;

export function createSyntheticForegroundCalendarList(source: SyntheticForegroundCalendarList) {
  const { id, profileId, client, revoked, selectedCalendarIds } = source;
  const broker = createPersonalMcpBroker([
    {
      id,
      profileId,
      client,
      revoked,
      readTools: createAppleCalendarReadPolicy(selectedCalendarIds).filter(
        ({ name }) => name === appleCalendarEventListTool,
      ),
      syntheticForeground: "calendar",
    },
  ]);
  return {
    available: (member: string) => member === profileId && !revoked.aborted,
    prepare(authority: RunAuthority, input: ProtectedForegroundCalendarListInput) {
      const read = broker.bindPrivateRead(authority);
      if (!read) {
        throw unavailable();
      }
      const { approval, signal } = read.prepare({
        connectionId: id,
        tool: appleCalendarEventListTool,
        arguments: input,
      });
      const disclosure: ProtectedForegroundCalendarListApproval = {
        id: approval.id,
        expiresAt: approval.expiresAt,
        operation: { kind: "calendar_events", ...input },
      };
      return { disclosure, signal, complete: read.complete };
    },
  };
}

const operationMs = 10_000;
const approvalMs = 60_000;
const replyBytes = 32 * 1024;
const unavailable = () => new Error("Personal connection or read tool is unavailable.");
const ended = () => new Error("The personal connection or chat run has ended.");

export function composeProtectedPersonalConnection(source?: ProtectedPersonalConnectionSource) {
  if (!source) {
    return {};
  }
  const { id, profileId, kind, client, readTools, revoked, observeStatus, foregroundApproval } =
    source;
  return {
    ...(foregroundApproval === "synthetic" && kind !== "gmail"
      ? {
          canApprovePrivatePersonalRead: (admittedProfileId: string) =>
            admittedProfileId === profileId && !revoked.aborted,
          bindPrivatePersonalRead: createPersonalMcpBroker([
            { id, profileId, client, readTools, revoked, syntheticForeground: kind },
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
  async function readForRun<T>(
    authority: RunAuthority,
    operation: Omit<ProtectedPersonalConnectionRead, "arguments"> & { arguments: unknown },
    release: (text: string) => T,
  ): Promise<T> {
    assertRun(authority);
    const connection = members.get(authority.profileId)?.get(operation.connectionId);
    if (!connection || connection.syntheticForeground) {
      throw unavailable();
    }
    const call = prepareCall(connection, operation.tool, operation.arguments);
    return withinRun(
      authority,
      [connection.revoked],
      (check, signal, deadline) => readText(connection.client, call, signal, deadline, check),
      release,
    );
  }
  return {
    readForRun,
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
                .filter(
                  ({ syntheticForeground, revoked }) => !syntheticForeground && !revoked.aborted,
                )
                .map(({ id, readTools }) => ({ id, tools: [...readTools.keys()] })),
          ),
        read: (connectionId: string, tool: string, args: unknown) =>
          readForRun(authority, { connectionId, tool, arguments: args }, (text) => text),
      };
    },
    bindPrivateRead(authority: RunAuthority) {
      const connections = members.get(authority.profileId);
      if (
        !connections ||
        ![...connections.values()].some(({ syntheticForeground }) => syntheticForeground)
      ) {
        return undefined;
      }
      let used = false;
      let pending:
        | {
            id: string;
            expires: number;
            signal: AbortSignal;
            client: BoundConnector["client"];
            call: ReturnType<typeof prepareCall>;
          }
        | undefined;
      const clear = () => {
        pending?.signal.removeEventListener("abort", clear);
        pending = undefined;
      };
      return {
        prepare(operation: ProtectedPersonalConnectionRead) {
          assertRun(authority);
          const connection = connections.get(operation.connectionId);
          if (used || !connection?.syntheticForeground) {
            throw unavailable();
          }
          const call = prepareCall(connection, operation.tool, operation.arguments);
          const id = randomUUID();
          const signal = AbortSignal.any([
            authority.signal,
            connection.revoked,
            AbortSignal.timeout(approvalMs),
          ]);
          signal.throwIfAborted();
          used = true;
          pending = {
            id,
            expires: performance.now() + approvalMs,
            signal,
            client: connection.client,
            call,
          };
          signal.addEventListener("abort", clear, { once: true });
          const approval: ProtectedPersonalConnectionReadApproval = {
            id,
            expiresAt: Date.now() + approvalMs,
            provider: connection.syntheticForeground,
            operation: {
              connectionId: operation.connectionId,
              tool: call.name,
              arguments: structuredClone(call.arguments),
            },
          };
          return { approval, signal };
        },
        async complete<T>(
          answer: ProtectedPersonalConnectionReadAnswer,
          delivery: ReadDelivery & { release: (text: string | null) => T },
        ): Promise<T> {
          const approval = pending;
          if (!approval || answer.id !== approval.id) {
            throw unavailable();
          }
          // Take the operation before any await. The answer cannot replace its arguments.
          clear();
          const allowed = answer.decision === "allow_once";
          return withinRun(
            {
              ...authority,
              assertCurrent() {
                authority.assertCurrent();
                delivery.assertCurrent();
                if (performance.now() >= approval.expires) {
                  throw ended();
                }
              },
              async revalidate() {
                await authority.revalidate();
                await delivery.revalidate();
              },
            },
            [delivery.signal, approval.signal],
            (check, signal, deadline) =>
              allowed
                ? readText(approval.client, approval.call, signal, deadline, check)
                : Promise.resolve(null),
            delivery.release,
          );
        },
      };
    },
  };
}

export type PrivatePersonalRead = NonNullable<
  ReturnType<ReturnType<typeof createPersonalMcpBroker>["bindPrivateRead"]>
>;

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
  operation: (check: () => void, signal: AbortSignal, deadline: number) => Promise<T>,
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
        const value = await operation(check, signal, deadline);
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
