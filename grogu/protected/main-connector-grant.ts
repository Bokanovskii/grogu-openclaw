import {
  isProtectedForegroundRecentMessagesInput,
  type ProtectedForegroundRecentMessagesInput,
} from "@openclaw/gateway-protocol/protected";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import { isExactProtectedMainChat, isExactProtectedOrdinaryChat } from "./chats.js";
import type { ExistingOrdinaryChatPrivacyTarget } from "./deployment-control.js";
import {
  MAIN_CONNECTOR_READ_NOT_RELEASED,
  MAIN_CONNECTOR_TOOL_NAMES,
  type MainConnectorBindings,
  type MainConnectorReadOutcome,
  type MainConnectorToolName,
} from "./main-connector-tools/contract.js";
import {
  appleCalendarEventListTool,
  createAppleCalendarReadPolicy,
  projectAppleCalendarEvents,
} from "./personal-mcp-calendar-policy.js";
import {
  projectSeaglassRecentMessages,
  seaglassRecentMessagesTool,
} from "./personal-mcp-seaglass-policy.js";
import { createPersonalMcpBroker, type PersonalMcpConnector } from "./personal-mcp.js";
import type { ProtectedTurn } from "./turns.js";

type SyntheticReader = Pick<PersonalMcpConnector, "client" | "revoked">;
type CalendarOperation = Parameters<typeof projectAppleCalendarEvents>[1];
type SyntheticOperations = Readonly<{
  calendar?: SyntheticReader & { selectedIds: readonly string[]; operation: CalendarOperation };
  messages?: SyntheticReader & { operation: ProtectedForegroundRecentMessagesInput };
}>;
export type LocalMainConnectorHost = Readonly<{
  owner: ProtectedAdmissionIdentity;
  model: string;
  ordinary?: ExistingOrdinaryChatPrivacyTarget & Readonly<{ sessionHash: string }>;
}>;

export type SyntheticMainConnectorHost = LocalMainConnectorHost &
  Readonly<{
    operationsForRequest: (requestId: string) => SyntheticOperations | undefined;
  }>;

export const PRIVATE_CONNECTOR_COPILOT_MODEL = "gpt-6-luna";

export type PrivateConnectorCopilotPilot = Readonly<{
  owner: ProtectedAdmissionIdentity;
  target: ExistingOrdinaryChatPrivacyTarget & { kind: "main" | "ordinary" };
  sessionHash: string;
  authProfileId: string;
  baseUrl: string;
}>;

export function matchesPrivateConnectorChat(
  entry: NonNullable<ProtectedTurn["sessionEntry"]>,
  profileId: string,
  ordinary: ExistingOrdinaryChatPrivacyTarget | undefined,
) {
  return ordinary
    ? isExactProtectedOrdinaryChat(entry, profileId, ordinary.chatId, ordinary.lifecycleRevision)
    : isExactProtectedMainChat(entry, profileId);
}

type BoundRead = Readonly<{
  read: (signal?: AbortSignal) => Promise<string>;
  assertCurrent: () => void;
}>;

type Scope = Readonly<{
  profileId: string;
  chatId: string;
  sessionKey: string;
  storePath: string;
  lifecycleRevision: string;
  ordinary?: ExistingOrdinaryChatPrivacyTarget;
  requestId: string | undefined;
  runId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
}>;

export type MainConnectorGrant = Readonly<{
  forTurn: (turn: ProtectedTurn) => Promise<MainConnectorBindings | undefined>;
}>;

export function createMainConnectorGrant(
  scope: Scope,
  operations: SyntheticOperations | undefined,
  gmail?: BoundRead & { revalidate: () => Promise<void> },
  calendar?: BoundRead,
  messages?: BoundRead,
): MainConnectorGrant | undefined {
  const reads = new Map<MainConnectorToolName, (signal?: AbortSignal) => Promise<string>>();
  const add = (
    name: MainConnectorToolName,
    source: SyntheticReader,
    contracts: PersonalMcpConnector["readTools"],
    tool: string,
    args: unknown,
    project: (text: string) => string,
  ) => {
    if (source.revoked.aborted) {
      return;
    }
    const broker = createPersonalMcpBroker([
      { ...source, id: name, profileId: scope.profileId, readTools: contracts },
    ]);
    reads.set(name, (signal) =>
      broker.readForRun(
        { ...scope, signal: signal ? AbortSignal.any([signal, scope.signal]) : scope.signal },
        { connectionId: name, tool, arguments: args },
        project,
        { singleText: true },
      ),
    );
  };
  if (operations?.calendar) {
    const selected = [...operations.calendar.selectedIds];
    const operation = { ...operations.calendar.operation };
    add(
      "calendar_list_events",
      operations.calendar,
      createAppleCalendarReadPolicy(selected),
      appleCalendarEventListTool,
      operation,
      (text) => projectAppleCalendarEvents(text, operation, selected),
    );
  }
  if (calendar) {
    reads.set("calendar_list_events", calendar.read);
  }
  if (gmail) {
    reads.set("gmail_search_threads", gmail.read);
  }
  if (operations?.messages) {
    const operation = { ...operations.messages.operation };
    if (!isProtectedForegroundRecentMessagesInput(operation)) {
      throw new Error("Invalid synthetic recent Messages operation.");
    }
    const { sinceTs, beforeTs, limit } = operation;
    add(
      "recent_messages",
      operations.messages,
      [seaglassRecentMessagesTool],
      seaglassRecentMessagesTool.name,
      { since_ts: sinceTs, before_ts: beforeTs, limit, offset: 0, include_text: false },
      (text) => JSON.stringify(projectSeaglassRecentMessages(text, operation)),
    );
  }
  if (messages) {
    reads.set("recent_messages", messages.read);
  }
  const names = Object.freeze(MAIN_CONNECTOR_TOOL_NAMES.filter((name) => reads.has(name)));
  if (!names.length) {
    return undefined;
  }
  const used = new Set<MainConnectorToolName>();
  return {
    async forTurn(turn) {
      if (
        turn.automationContextAccess !== undefined ||
        turn.researchPass ||
        turn.automationChat ||
        turn.automationDraft ||
        turn.mentionedAgents.length ||
        turn.specialistRetry ||
        !turn.privateReplay ||
        !turn.sessionEntry ||
        !matchesPrivateConnectorChat(turn.sessionEntry, turn.profileId, scope.ordinary) ||
        turn.profileId !== scope.profileId ||
        turn.id !== scope.chatId ||
        turn.target.lifecycleRevision !== scope.lifecycleRevision ||
        turn.target.sessionKey !== scope.sessionKey ||
        turn.target.storePath !== scope.storePath ||
        turn.target.nativeSessionId !== scope.chatId ||
        turn.input.requestId !== scope.requestId ||
        turn.runId !== scope.runId ||
        turn.signal !== scope.signal
      ) {
        return undefined;
      }
      if (gmail) {
        await gmail.revalidate();
      } else {
        await scope.revalidate();
      }
      return {
        names,
        assertReleaseCurrent(name) {
          scope.assertCurrent();
          if (name === "gmail_search_threads") {
            gmail?.assertCurrent();
          } else if (name === "calendar_list_events") {
            calendar?.assertCurrent();
          } else if (name === "recent_messages") {
            messages?.assertCurrent();
          }
        },
        async read(name, signal) {
          const read = reads.get(name);
          if (!read || used.has(name)) {
            throw new Error(MAIN_CONNECTOR_READ_NOT_RELEASED);
          }
          used.add(name);
          let outcome: MainConnectorReadOutcome;
          try {
            outcome = { status: "ok", text: await read(signal) };
          } catch {
            outcome = { status: "unavailable" };
          }
          await scope.revalidate();
          return outcome;
        },
      };
    },
  };
}
