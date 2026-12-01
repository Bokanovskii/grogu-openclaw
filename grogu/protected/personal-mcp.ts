import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ProtectedPersonalConnectionsStatus } from "@openclaw/gateway-protocol/protected";
import type { TObject } from "typebox";
import { Memory } from "typebox/system";
import { Value } from "typebox/value";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { isPlainObject } from "../../src/infra/plain-object.js";

type ObjectArguments = Omit<TObject, "required"> & { required: TObject["required"] | undefined };
export type PersonalMcpReadTool = { name: string; arguments: ObjectArguments };

type Connector = {
  id: string;
  profileId: string;
  client: Pick<Client, "callTool">;
  revoked: AbortSignal;
  readTools: readonly PersonalMcpReadTool[];
};

type ConnectionStatus = ProtectedPersonalConnectionsStatus["connections"][number];
export type ObservedPersonalConnection = ConnectionStatus & { revoked?: AbortSignal };
export type ProtectedPersonalConnectionSource = Readonly<
  Connector & {
    kind: ConnectionStatus["kind"];
    observeStatus: (this: void, signal: AbortSignal) => Promise<ConnectionStatus["state"]>;
  }
>;

type RunAuthority = {
  profileId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};

export type PersonalMcpRun = {
  list: () => Promise<{ id: string; tools: string[] }[]>;
  read: (connectionId: string, tool: string, input: unknown) => Promise<string>;
};

const operationMs = 10_000;
const replyBytes = 32 * 1024;
const unavailable = () => new Error("Personal connection or read tool is unavailable.");
const ended = () => new Error("The personal connection or chat run has ended.");

export function composeProtectedPersonalConnection(source?: ProtectedPersonalConnectionSource) {
  if (!source) {
    return {};
  }
  const { id, profileId, kind, client, readTools, revoked, observeStatus } = source;
  return {
    personalMcp: createPersonalMcpBroker([{ id, profileId, client, readTools, revoked }]),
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

  return {
    bindRun(authority: RunAuthority): PersonalMcpRun | undefined {
      const { assertCurrent, revalidate, signal: runSignal } = authority;
      const connections = members.get(authority.profileId);
      if (!connections) {
        return undefined;
      }
      const assertRun = () => {
        try {
          runSignal.throwIfAborted();
          assertCurrent();
        } catch {
          throw ended();
        }
      };
      const withinRun = async <T>(
        operation: (check: () => void, signal: AbortSignal, deadline: number) => Promise<T>,
        revoked?: AbortSignal,
      ) => {
        const deadline = performance.now() + operationMs;
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), operationMs);
        const signal = AbortSignal.any(
          revoked ? [runSignal, timeout.signal, revoked] : [runSignal, timeout.signal],
        );
        const cancellation = () =>
          runSignal.aborted || revoked?.aborted
            ? ended()
            : new Error("The personal connection request timed out.");
        const check = () => {
          if (signal.aborted || performance.now() >= deadline) {
            throw cancellation();
          }
          assertRun();
        };
        try {
          const result = await racePromiseWithAbortSignal(
            async () => {
              const verify = async () => {
                check();
                try {
                  await revalidate();
                } catch {
                  throw ended();
                }
                check();
              };
              await verify();
              const value = await operation(check, signal, deadline);
              await verify();
              return value;
            },
            signal,
            cancellation,
          );
          check();
          return result;
        } finally {
          clearTimeout(timer);
        }
      };

      return {
        async list() {
          await withinRun(async () => {});
          assertRun();
          return [...connections.values()]
            .filter(({ revoked }) => !revoked.aborted)
            .map(({ id, readTools }) => ({ id, tools: [...readTools.keys()] }));
        },
        async read(connectionId, name, input) {
          assertRun();
          const connection = connections.get(connectionId);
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
          return withinRun(async (check, signal, deadline) => {
            check();
            let reply: Awaited<ReturnType<Client["callTool"]>>;
            try {
              reply = await connection.client.callTool({ name, arguments: args }, undefined, {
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
            let text = "";
            let bytes = 0;
            for (const [index, item] of reply.content.entries()) {
              if (item.type !== "text" || typeof item.text !== "string") {
                throw new Error("The personal connection returned unsupported content.");
              }
              bytes += Buffer.byteLength(item.text) + (index ? 1 : 0);
              if (bytes > replyBytes) {
                throw new Error("The personal connection reply exceeds 32 KiB.");
              }
              text += index ? `\n${item.text}` : item.text;
            }
            return text;
          }, connection.revoked);
        },
      };
    },
  };
}
