import {
  isProtectedForegroundRecentMessagesInput,
  type ProtectedForegroundRecentMessagesInput,
} from "@openclaw/gateway-protocol/protected";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import { isExactProtectedMainChat } from "./chats.js";
import {
  MAIN_CONNECTOR_TOOL_NAMES,
  type MainConnectorBindings,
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
export type SyntheticMainConnectorHost = Readonly<{
  owner: ProtectedAdmissionIdentity;
  model: string;
  operationsForRequest: (requestId: string) => SyntheticOperations | undefined;
}>;

export type LocalMainConnectorHost = Pick<SyntheticMainConnectorHost, "owner" | "model">;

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
  requestId: string | undefined;
  runId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
}>;

const notReleased = () => new Error("The private connection read was not released.");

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
        !isExactProtectedMainChat(turn.sessionEntry, turn.profileId) ||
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
            throw notReleased();
          }
          used.add(name);
          return await read(signal);
        },
      };
    },
  };
}
