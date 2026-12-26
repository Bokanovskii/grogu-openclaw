import { randomBytes, randomUUID } from "node:crypto";
import { toUSVString } from "node:util";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  PROTECTED_FOREGROUND_CALENDAR_MAX_CHOICES,
  PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT,
  type ProtectedForegroundCalendarChoices,
  type ProtectedForegroundCalendarListApproval,
  type ProtectedForegroundCalendarListInput,
  type ProtectedForegroundMessagesConversationApproval,
  type ProtectedForegroundMessagesConversationInput,
  type ProtectedForegroundRecentMessagesApproval,
  type ProtectedForegroundRecentMessagesInput,
  type ProtectedPersonalConnectionRead,
  type ProtectedPersonalConnectionReadAnswer,
  type ProtectedPersonalConnectionReadApproval,
  type ProtectedPersonalConnectionsStatus,
} from "@openclaw/gateway-protocol/protected";
import type { TObject } from "typebox";
import { Memory } from "typebox/system";
import { Value } from "typebox/value";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { isPlainObject } from "../../src/infra/plain-object.js";
import {
  isMessagesReadFailureCode,
  isMessagesReadTool,
} from "../../src/state/protected-tool-telemetry.js";
import type { LocalMainConnectorHost } from "./main-connector-grant.js";
import {
  appleCalendarEventListTool,
  createAppleCalendarReadPolicy,
  projectAppleCalendarEvents,
} from "./personal-mcp-calendar-policy.js";
import {
  connectorReadFailure,
  connectorReadFailureStage,
  createForegroundPersonalReadAdmission,
  messagesReadPhaseObserver,
  type ConnectorReadStage,
  type ForegroundPersonalReadLease,
  type ForegroundPersonalReadOperator,
} from "./personal-mcp-foreground-admission.js";
import {
  checkSeaglassOwnerReply,
  projectSeaglassConversation,
  projectSeaglassRecentMessages,
  seaglassConversationTool,
  seaglassForegroundRecentArguments,
  seaglassOwnerReadTools,
  seaglassSearchMessagesTool,
} from "./personal-mcp-seaglass-policy.js";

type ObjectArguments = Omit<TObject, "required"> & { required: readonly string[] | undefined };
export type PersonalMcpReadTool = { name: string; arguments: ObjectArguments };

type ConnectionStatus = ProtectedPersonalConnectionsStatus["connections"][number];
export type PersonalMcpConnector = {
  id: string;
  profileId: string;
  client: Pick<Client, "callTool">;
  revoked: AbortSignal;
  readTools: readonly PersonalMcpReadTool[];
  syntheticForeground?: ProtectedPersonalConnectionReadApproval["provider"];
};
type LocalForegroundConnector = Omit<PersonalMcpConnector, "client" | "syntheticForeground"> & {
  client?: never;
  syntheticForeground?: never;
  admission: ReturnType<typeof createForegroundPersonalReadAdmission>;
  provider: "calendar" | "seaglass";
};

export type ObservedPersonalConnection = ConnectionStatus & { revoked?: AbortSignal };
export type ProtectedPersonalConnectionSource = Readonly<
  Omit<PersonalMcpConnector, "syntheticForeground"> & {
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

type ForegroundCalendarSelection = Readonly<
  Pick<PersonalMcpConnector, "id" | "profileId" | "revoked"> & {
    selectedCalendars: readonly Readonly<{ calendarId: string; label: string }>[];
  }
>;
export type SyntheticForegroundCalendarList = ForegroundCalendarSelection &
  Readonly<Pick<PersonalMcpConnector, "client">>;
export type LocalForegroundCalendarList = ForegroundCalendarSelection &
  Readonly<{ operator: ForegroundPersonalReadOperator; main?: LocalMainConnectorHost }>;

export type SyntheticForegroundRecentMessages = Readonly<
  Pick<PersonalMcpConnector, "id" | "profileId" | "client" | "revoked">
>;
export type LocalForegroundRecentMessages = Omit<SyntheticForegroundRecentMessages, "client"> &
  Readonly<{ operator: ForegroundPersonalReadOperator; main?: LocalMainConnectorHost }>;

function bindForegroundSeaglass(
  source: SyntheticForegroundRecentMessages | LocalForegroundRecentMessages,
  readTools: readonly PersonalMcpReadTool[],
) {
  const { id, profileId, revoked } = source;
  const transport =
    "operator" in source
      ? {
          admission: createForegroundPersonalReadAdmission(profileId, id, source.operator),
          provider: "seaglass" as const,
        }
      : { client: source.client, syntheticForeground: "seaglass" as const };
  return {
    admission: transport.admission,
    broker: createPersonalMcpBroker([{ id, profileId, revoked, readTools, ...transport }]),
  };
}

function createForegroundConnectionStatus(
  kind: "calendar" | "seaglass",
  { id, profileId, revoked, operator }: LocalForegroundRecentMessages,
) {
  const { observeStatus, generation, sessionId } = operator;
  if (!observeStatus) {
    return undefined;
  }
  const binding = Object.freeze({ profileId, sessionId, connectionId: id, generation });
  return {
    id,
    kind,
    async observe(requestSignal: AbortSignal): Promise<ObservedPersonalConnection | undefined> {
      const signal = AbortSignal.any([requestSignal, revoked, AbortSignal.timeout(operationMs)]);
      try {
        const observed = await racePromiseWithAbortSignal(
          () => observeStatus(binding, signal),
          signal,
        );
        signal.throwIfAborted();
        if (
          observed?.state === "connected" &&
          observed.binding.profileId === binding.profileId &&
          observed.binding.sessionId === binding.sessionId &&
          observed.binding.connectionId === binding.connectionId &&
          observed.binding.generation === binding.generation
        ) {
          return { id, kind, state: "connected", revoked };
        }
      } catch {
        // Operator diagnostics are private; no observation grants no read.
      }
      return undefined;
    },
  };
}

const syntheticConnectionStatus = (revoked: AbortSignal) => ({
  observe: async () => !revoked.aborted,
});

function bindMainForegroundRead<Request = void>(
  authority: RunAuthority,
  revoked: AbortSignal,
  status: Readonly<{ observe: (signal: AbortSignal) => Promise<unknown> }>,
  prepare: (
    authority: RunAuthority,
    request: Request,
  ) => {
    approval: { id: string };
    complete: PrivatePersonalRead["complete"];
  },
) {
  const assertCurrent = () => {
    revoked.throwIfAborted();
    assertRun(authority);
  };
  const revalidate = async (signal: AbortSignal) => {
    if (!(await status.observe(signal))) {
      throw unavailable("status-disconnected");
    }
    assertCurrent();
  };
  return {
    assertCurrent,
    revalidate: () => revalidate(authority.signal),
    async read(request: Request, invocation?: AbortSignal) {
      assertCurrent();
      const signal = invocation
        ? AbortSignal.any([authority.signal, invocation])
        : authority.signal;
      const { approval, complete } = prepare({ ...authority, signal }, request);
      // The admitted Main turn authorizes the fixed operation, not a Settings approval.
      return await complete(
        { id: approval.id, decision: "allow_once" },
        {
          signal,
          assertCurrent,
          revalidate: () => revalidate(signal),
          release(text) {
            if (text === null) {
              throw unavailable("read-declined");
            }
            return text;
          },
        },
      );
    },
  };
}

export type OwnerMessagesRead = Readonly<{
  tool: "count_messages" | "search_messages";
  args: object;
}>;

export function createForegroundRecentMessages(
  source: SyntheticForegroundRecentMessages | LocalForegroundRecentMessages,
) {
  const { id, profileId, revoked } = source;
  const local = "operator" in source;
  const { admission, broker } = bindForegroundSeaglass(source, seaglassOwnerReadTools);
  const available = (member: string, sessionId: string) =>
    member === profileId && !revoked.aborted && (!admission || admission.sessionId === sessionId);
  const status = local ? createForegroundConnectionStatus("seaglass", source) : undefined;
  const prepare = (
    authority: RunAuthority,
    sessionId: string,
    tool: string,
    args: object,
    projectText: (text: string) => string,
  ) => {
    if (!available(authority.profileId, sessionId)) {
      throw unavailable("connection-unavailable");
    }
    if (admission && !admission.canPrepare()) {
      throw unavailable("retire-unconfirmed");
    }
    const read = broker.bindPrivateRead(authority, sessionId);
    if (!read) {
      throw unavailable("broker-refused");
    }
    const { approval, signal } = read.prepare(
      { connectionId: id, tool, arguments: { ...args } },
      projectText,
    );
    return { approval, signal, complete: read.complete };
  };
  return {
    available,
    status,
    // Native owner chats read through the reader's pinned registration session, not a browser login.
    prepareOwnerRead(authority: RunAuthority) {
      const sessionId = admission?.sessionId ?? "";
      if (!available(authority.profileId, sessionId)) {
        return undefined;
      }
      // The owner's assistant reads message text and handles, with model-chosen arguments.
      const bound = bindMainForegroundRead<OwnerMessagesRead>(
        authority,
        revoked,
        status ?? syntheticConnectionStatus(revoked),
        (current, { tool, args }) => {
          const query = "query" in args && typeof args.query === "string" ? args.query : undefined;
          return prepare(current, sessionId, tool, args, (text) =>
            checkSeaglassOwnerReply(tool, text, query),
          );
        },
      );
      return {
        ...bound,
        // The broker acquires the slot synchronously before its first await.
        readCountIfIdle({ since, until }: { since: string; until: string }, signal?: AbortSignal) {
          return admission?.isBusy()
            ? Promise.resolve(null)
            : bound.read({ tool: "count_messages", args: { since, until } }, signal);
        },
      };
    },
    prepare(
      authority: RunAuthority,
      sessionId: string,
      input: ProtectedForegroundRecentMessagesInput,
    ) {
      const { approval, signal, complete } = prepare(
        authority,
        sessionId,
        seaglassSearchMessagesTool.name,
        seaglassForegroundRecentArguments(input),
        (text) => JSON.stringify(projectSeaglassRecentMessages(text, input)),
      );
      const { sinceTs, beforeTs, limit } = input;
      const disclosure: ProtectedForegroundRecentMessagesApproval = {
        id: approval.id,
        expiresAt: approval.expiresAt,
        operation: { kind: "recent_messages", sinceTs, beforeTs, limit },
      };
      return { disclosure, signal, complete };
    },
  };
}

const reviewedChoiceMs = 120_000;
const maxReviewedChoiceSessions = 8;

function createReviewedChoices<T extends { label: string }>(
  profileId: string,
  selection: readonly T[],
) {
  // Snapshots only exist within this immutable source generation.
  const snapshots = new Map<
    string,
    { deadline: number; expiresAt: number; choices: ReadonlyMap<string, T> }
  >();
  const prune = (now: number) => {
    for (const [sessionHash, snapshot] of snapshots) {
      if (snapshot.deadline <= now) {
        snapshots.delete(sessionHash);
      }
    }
  };
  return {
    forgetChoices(matches: (scope: { profileId: string; sessionHash: string }) => boolean) {
      for (const sessionHash of snapshots.keys()) {
        if (matches({ profileId, sessionHash })) {
          snapshots.delete(sessionHash);
        }
      }
    },
    choices(sessionHash: string) {
      const now = performance.now();
      prune(now);
      let snapshot = snapshots.get(sessionHash);
      if (!snapshot) {
        if (snapshots.size >= maxReviewedChoiceSessions) {
          const oldest = snapshots.keys().next();
          if (!oldest.done) {
            snapshots.delete(oldest.value);
          }
        }
        snapshot = {
          deadline: now + reviewedChoiceMs,
          expiresAt: Date.now() + reviewedChoiceMs,
          choices: new Map(selection.map((entry) => [randomBytes(16).toString("hex"), entry])),
        };
        snapshots.set(sessionHash, snapshot);
      }
      return {
        expiresAt: snapshot.expiresAt,
        choices: Array.from(snapshot.choices, ([choiceId, { label }]) => ({ choiceId, label })),
      };
    },
    resolve(sessionHash: string, choiceId: string) {
      prune(performance.now());
      const snapshot = snapshots.get(sessionHash);
      const entry = snapshot?.choices.get(choiceId);
      return snapshot && entry ? { entry, expiresAt: snapshot.expiresAt } : undefined;
    },
  };
}

type ReviewedMessagesConversation = Readonly<{
  reviewedConversation: Readonly<{ chatId: number; label: string }>;
}>;
export type SyntheticForegroundMessagesConversation = SyntheticForegroundRecentMessages &
  ReviewedMessagesConversation &
  Readonly<{ sessionId: string }>;
export type LocalForegroundMessagesReader = LocalForegroundRecentMessages &
  Partial<ReviewedMessagesConversation> &
  Readonly<{
    operator: Required<Pick<ForegroundPersonalReadOperator, "observeStatus">>;
    mainOnly?: true;
  }>;
export type LocalForegroundMessagesConversation = LocalForegroundMessagesReader &
  ReviewedMessagesConversation;

export function createForegroundMessagesConversation(
  source: SyntheticForegroundMessagesConversation | LocalForegroundMessagesConversation,
) {
  const { id, profileId, revoked, reviewedConversation } = source;
  const local = "operator" in source;
  const sessionId = local ? source.operator.sessionId : source.sessionId;
  const { chatId, label } = reviewedConversation;
  if (
    !sessionId ||
    !Number.isSafeInteger(chatId) ||
    chatId <= 0 ||
    label.length > 80 ||
    label !== label.trim() ||
    !/^(?=.*\p{L})[\p{L}\p{M} .'\u2019-]+$/u.test(label)
  ) {
    throw new Error("Invalid reviewed Messages conversation.");
  }
  const reviewed = createReviewedChoices(profileId, [{ chatId, label }]);
  const { admission, broker } = bindForegroundSeaglass(source, [seaglassConversationTool]);
  const available = (member: string, login: string) =>
    member === profileId && login === sessionId && !revoked.aborted;
  return {
    available,
    forgetChoices: reviewed.forgetChoices,
    choices(member: string, login: string) {
      if (!available(member, login)) {
        throw unavailable("connection-unavailable");
      }
      return reviewed.choices(login);
    },
    prepare(
      authority: RunAuthority,
      login: string,
      { choiceId }: ProtectedForegroundMessagesConversationInput,
    ) {
      const selected = reviewed.resolve(login, choiceId);
      if (!selected) {
        throw unavailable("selection-unavailable");
      }
      if (!available(authority.profileId, login)) {
        throw unavailable("connection-unavailable");
      }
      if (admission && !admission.canPrepare()) {
        throw unavailable("retire-unconfirmed");
      }
      const read = broker.bindPrivateRead(
        {
          ...authority,
          assertCurrent() {
            authority.assertCurrent();
            if (!reviewed.resolve(login, choiceId)) {
              throw unavailable("selection-unavailable");
            }
          },
        },
        login,
      );
      if (!read) {
        throw unavailable("broker-refused");
      }
      const limit = PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT;
      const { chatId: selectedChatId, label: conversationLabel } = selected.entry;
      const { approval, signal } = read.prepare(
        {
          connectionId: id,
          tool: seaglassConversationTool.name,
          arguments: { chat_id: selectedChatId, limit },
        },
        (text) => JSON.stringify(projectSeaglassConversation(text, selectedChatId)),
      );
      const disclosure: ProtectedForegroundMessagesConversationApproval = {
        id: approval.id,
        expiresAt: Math.min(approval.expiresAt, selected.expiresAt),
        operation: { kind: "get_conversation", conversationLabel, limit },
      };
      return { disclosure, signal, complete: read.complete };
    },
  };
}

export function createForegroundCalendarList(
  source: SyntheticForegroundCalendarList | LocalForegroundCalendarList,
) {
  const { id, profileId, revoked, selectedCalendars } = source;
  const invalidSelection = () => new Error("Invalid reviewed Calendar selection.");
  // An empty selection is the default: the reader serves every granted calendar.
  if (selectedCalendars.length > PROTECTED_FOREGROUND_CALENDAR_MAX_CHOICES) {
    throw invalidSelection();
  }
  const selection = selectedCalendars.map(({ calendarId, label }) => ({ calendarId, label }));
  const ids = selection.map(({ calendarId }) => calendarId);
  if (ids.some((nativeId) => !nativeId || nativeId.length > 1024)) {
    throw invalidSelection();
  }
  const labels = new Set<string>();
  for (const { label } of selection) {
    const key = label.normalize("NFKC").toLowerCase();
    if (
      !key.trim() ||
      label !== label.trim() ||
      label.length > 80 ||
      toUSVString(label) !== label ||
      /[\p{Cc}\p{Cf}]/u.test(label) ||
      labels.has(key) ||
      ids.some((nativeId) => label.includes(nativeId))
    ) {
      throw invalidSelection();
    }
    labels.add(key);
  }
  const transport =
    "operator" in source
      ? {
          admission: createForegroundPersonalReadAdmission(profileId, id, source.operator),
          provider: "calendar" as const,
        }
      : { client: source.client, syntheticForeground: "calendar" as const };
  const { admission } = transport;
  const broker = createPersonalMcpBroker([
    {
      id,
      profileId,
      revoked,
      readTools: createAppleCalendarReadPolicy(ids).filter(
        ({ name }) => name === appleCalendarEventListTool,
      ),
      ...transport,
    },
  ]);
  const reviewed = createReviewedChoices(profileId, selection);
  const available = (member: string, sessionId: string) =>
    member === profileId && !revoked.aborted && (!admission || admission.sessionId === sessionId);
  const status =
    "operator" in source ? createForegroundConnectionStatus("calendar", source) : undefined;
  const prepare = (
    authority: RunAuthority,
    sessionHash: string,
    { calendarId }: Partial<(typeof selection)[number]>,
    window: Pick<ProtectedForegroundCalendarListInput, "start" | "end" | "limit">,
  ) => {
    if (!available(authority.profileId, sessionHash)) {
      throw unavailable("connection-unavailable");
    }
    if (admission && !admission.canPrepare()) {
      throw unavailable("retire-unconfirmed");
    }
    const read = broker.bindPrivateRead(authority, sessionHash);
    if (!read) {
      throw unavailable("broker-refused");
    }
    const args = { ...(calendarId !== undefined && { calendarId }), ...window };
    const { approval, signal } = read.prepare(
      { connectionId: id, tool: appleCalendarEventListTool, arguments: args },
      (text) => projectAppleCalendarEvents(text, args, ids),
    );
    return { approval, signal, complete: read.complete };
  };
  return {
    available,
    status,
    // Native owner chats read through the reader's pinned registration session, not a browser login.
    prepareOwnerRead(authority: RunAuthority) {
      const sessionHash = admission?.sessionId ?? "";
      if (!available(authority.profileId, sessionHash)) {
        return undefined;
      }
      return bindMainForegroundRead(
        authority,
        revoked,
        status ?? syntheticConnectionStatus(revoked),
        (current) => {
          const start = Date.now();
          // A reviewed selection keeps its first calendar; the default reads every calendar.
          return prepare(current, sessionHash, selection[0] ?? {}, {
            start: new Date(start).toISOString(),
            end: new Date(start + 7 * 86_400_000).toISOString(),
            limit: 50,
          });
        },
      );
    },
    forgetChoices: reviewed.forgetChoices,
    choices(member: string, sessionHash: string): ProtectedForegroundCalendarChoices {
      if (!available(member, sessionHash)) {
        throw unavailable("connection-unavailable");
      }
      return reviewed.choices(sessionHash);
    },
    prepare(
      authority: RunAuthority,
      sessionHash: string,
      { choiceId, start, end, limit }: ProtectedForegroundCalendarListInput,
    ) {
      const selected = reviewed.resolve(sessionHash, choiceId)?.entry;
      if (!selected) {
        throw unavailable("selection-unavailable");
      }
      const { approval, signal, complete } = prepare(authority, sessionHash, selected, {
        start,
        end,
        limit,
      });
      const disclosure: ProtectedForegroundCalendarListApproval = {
        id: approval.id,
        expiresAt: approval.expiresAt,
        operation: { kind: "calendar_events", calendarLabel: selected.label, start, end, limit },
      };
      return { disclosure, signal, complete };
    },
  };
}

const operationMs = 10_000;
const approvalMs = 60_000;
const replyBytes = 32 * 1024;
const unavailable = (stage: ConnectorReadStage) =>
  connectorReadFailure(stage, "Personal connection or read tool is unavailable.");
const ended = () =>
  connectorReadFailure("run-ended", "The personal connection or chat run has ended.");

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
export function createPersonalMcpBroker(
  connectors: readonly (PersonalMcpConnector | LocalForegroundConnector)[],
) {
  type BoundConnector = (PersonalMcpConnector | LocalForegroundConnector) & {
    contracts: Map<string, ObjectArguments>;
  };
  const privateProvider = (connection: BoundConnector) =>
    "admission" in connection ? connection.provider : connection.syntheticForeground;
  const members = new Map<string, Map<string, BoundConnector>>();
  const clientOwners = new Map<PersonalMcpConnector["client"], string>();
  for (const connector of connectors) {
    const connections = members.get(connector.profileId) ?? new Map<string, BoundConnector>();
    const clientOwner = connector.client && clientOwners.get(connector.client);
    if (
      !connector.profileId ||
      !connector.id ||
      !connector.readTools.length ||
      connections.has(connector.id) ||
      (clientOwner !== undefined && clientOwner !== connector.profileId)
    ) {
      throw new Error("Invalid personal MCP connection binding.");
    }
    const contracts = snapshotPersonalMcpReadTools(connector.readTools);
    if ("admission" in connector) {
      connections.set(connector.id, { ...connector, contracts });
    } else {
      const { client } = connector;
      connections.set(connector.id, {
        ...connector,
        client: { callTool: client.callTool.bind(client) },
        contracts,
      });
      clientOwners.set(client, connector.profileId);
    }
    members.set(connector.profileId, connections);
  }

  const prepareCall = (connection: BoundConnector | undefined, name: string, input: unknown) => {
    const tool = connection?.contracts.get(name);
    if (!connection || !tool || connection.revoked.aborted) {
      throw unavailable("contract-unavailable");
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
    options?: { singleText: true },
  ): Promise<T> {
    assertRun(authority);
    const connection = members.get(authority.profileId)?.get(operation.connectionId);
    if (!connection?.client || connection.syntheticForeground) {
      throw unavailable("connection-unavailable");
    }
    const call = prepareCall(connection, operation.tool, operation.arguments);
    return withinRun(
      authority,
      [connection.revoked],
      (check, signal, deadline) =>
        readText(connection.client, call, signal, deadline, check, options),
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
                .filter((connection) => !privateProvider(connection) && !connection.revoked.aborted)
                .map(({ id, contracts }) => ({ id, tools: [...contracts.keys()] })),
          ),
        read: (connectionId: string, tool: string, args: unknown) =>
          readForRun(authority, { connectionId, tool, arguments: args }, (text) => text),
      };
    },
    bindPrivateRead(authority: RunAuthority, sessionId?: string) {
      const connections = members.get(authority.profileId);
      if (!connections || ![...connections.values()].some(privateProvider)) {
        return undefined;
      }
      let used = false;
      let pending:
        | {
            id: string;
            expires: number;
            signal: AbortSignal;
            connection: BoundConnector;
            call: ReturnType<typeof prepareCall>;
            projectText: ((text: string) => string) | undefined;
          }
        | undefined;
      const clear = () => {
        pending?.signal.removeEventListener("abort", clear);
        pending = undefined;
      };
      return {
        prepare(
          operation: ProtectedPersonalConnectionRead,
          projectText?: (text: string) => string,
        ) {
          assertRun(authority);
          const connection = connections.get(operation.connectionId);
          const provider = connection && privateProvider(connection);
          if (
            used ||
            !connection ||
            !provider ||
            ("admission" in connection &&
              (connection.admission.sessionId !== sessionId ||
                !(connection.provider === "calendar"
                  ? operation.tool === appleCalendarEventListTool
                  : seaglassOwnerReadTools.some(({ name }) => name === operation.tool)) ||
                !projectText))
          ) {
            throw unavailable("broker-refused");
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
            connection,
            call,
            projectText,
          };
          signal.addEventListener("abort", clear, { once: true });
          const approval: ProtectedPersonalConnectionReadApproval = {
            id,
            expiresAt: Date.now() + approvalMs,
            provider,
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
            throw unavailable("approval-mismatch");
          }
          // Take the operation before any await. The answer cannot replace its arguments.
          clear();
          const allowed = answer.decision === "allow_once";
          const { connection } = approval;
          // Wait for an earlier read on this login before this read's deadline starts.
          let lease: ForegroundPersonalReadLease | undefined;
          const notePhase =
            privateProvider(connection) === "seaglass"
              ? messagesReadPhaseObserver.getStore()
              : undefined;
          if (allowed && "admission" in connection) {
            const waitStarted = performance.now();
            try {
              lease = await connection.admission.acquire(
                AbortSignal.any([delivery.signal, approval.signal]),
              );
            } catch (error) {
              if (connectorReadFailureStage(error) !== "unclassified") {
                throw error;
              }
              throw authority.signal.aborted ||
                delivery.signal.aborted ||
                connection.revoked.aborted
                ? ended()
                : connectorReadFailure(
                    "timeout",
                    "The personal read waited for an earlier read until its approval expired.",
                  );
            } finally {
              notePhase?.("messages_queue_ms", Math.round(performance.now() - waitStarted));
            }
            const waitMs = Math.round(performance.now() - waitStarted);
            if (waitMs > 0) {
              process.stderr.write(
                `${JSON.stringify({ event: "native-connector-read-queued", tool: approval.call.name, waitMs, at: Date.now() })}\n`,
              );
            }
          }
          let handedOff = false;
          try {
            return await withinRun(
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
              async (check, signal, deadline, verify) => {
                if (!allowed) {
                  return null;
                }
                if (lease && "admission" in connection) {
                  handedOff = true;
                  return connection.admission.run(
                    lease,
                    approval.id,
                    signal,
                    verify,
                    (client) =>
                      readText(client, approval.call, signal, deadline, check, {
                        projectText: approval.projectText,
                        admitReaderDiagnostic: connection.provider === "seaglass",
                        notePhase,
                      }),
                    notePhase,
                  );
                }
                if ("admission" in connection) {
                  throw unavailable("broker-refused");
                }
                return readText(connection.client, approval.call, signal, deadline, check, {
                  projectText: approval.projectText,
                });
              },
              delivery.release,
            );
          } finally {
            // The read owns the lease once started; otherwise the next waiter goes now.
            if (!handedOff) {
              lease?.release();
            }
          }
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
      : connectorReadFailure("timeout", "The personal connection request timed out.");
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
        let value: T;
        try {
          value = await operation(check, signal, deadline, verify);
        } catch (error) {
          if (isMessagesReadFailureCode(connectorReadFailureStage(error))) {
            await verify();
          }
          throw error;
        }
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
  client: PersonalMcpConnector["client"],
  call: { name: string; arguments: Record<string, unknown> },
  signal: AbortSignal,
  deadline: number,
  check: () => void,
  {
    projectText,
    singleText,
    admitReaderDiagnostic,
    notePhase,
  }: {
    projectText?: (text: string) => string;
    singleText?: true;
    admitReaderDiagnostic?: boolean;
    notePhase?: ReturnType<typeof messagesReadPhaseObserver.getStore>;
  } = {},
) {
  check();
  let reply: Awaited<ReturnType<Client["callTool"]>>;
  const rpcStarted = performance.now();
  try {
    reply = await client.callTool(call, undefined, {
      signal,
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
    });
  } catch {
    check();
    throw connectorReadFailure("read-failed", "The personal connection read failed.");
  } finally {
    notePhase?.("messages_rpc_ms", Math.round(performance.now() - rpcStarted));
  }
  check();
  if (reply.isError || !Array.isArray(reply.content) || !reply.content.length) {
    const reason = reply._meta?.messagesReadFailure;
    if (
      admitReaderDiagnostic &&
      isMessagesReadTool(call.name) &&
      reply.isError === true &&
      isMessagesReadFailureCode(reason)
    ) {
      throw connectorReadFailure(
        reason,
        reason === "invalid-arguments"
          ? "Messages rejected the arguments. Use day (today, yesterday, or YYYY-MM-DD) or ISO 8601 dates or date-times for since/until, not both. since must be before until. Use a chat ID or handle from a prior result and copy the previous next_cursor exactly."
          : "The Messages reader could not complete the read.",
      );
    }
    throw connectorReadFailure("read-error-result", "The personal connection read failed.");
  }
  // Projected reads use one JSON text item and never release its structured copy.
  if ((projectText || singleText) && reply.content.length !== 1) {
    throw connectorReadFailure(
      "read-unsupported-content",
      "The personal connection returned unsupported content.",
    );
  }
  const parts: string[] = [];
  let bytes = 0;
  for (const item of reply.content) {
    if (item.type !== "text" || typeof item.text !== "string") {
      throw connectorReadFailure(
        "read-unsupported-content",
        "The personal connection returned unsupported content.",
      );
    }
    bytes += Buffer.byteLength(item.text) + (parts.length ? 1 : 0);
    if (bytes > replyBytes) {
      throw connectorReadFailure("read-too-large", "The personal connection reply exceeds 32 KiB.");
    }
    parts.push(item.text);
  }
  const text = parts.join("\n");
  if (!projectText) {
    return text;
  }
  const projected = projectText(text);
  if (Buffer.byteLength(projected) > replyBytes) {
    throw connectorReadFailure("read-too-large", "The personal connection reply exceeds 32 KiB.");
  }
  return projected;
}
