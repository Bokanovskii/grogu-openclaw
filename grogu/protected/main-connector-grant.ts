import {
  isProtectedForegroundGmailSearchInput,
  isProtectedForegroundRecentMessagesInput,
  type ProtectedForegroundRecentMessagesInput,
} from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import { isExactProtectedMainChat } from "./chats.js";
import { projectGmailResult } from "./gmail-mcp.js";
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
  gmail?: SyntheticReader & { query: string; pageSize: number };
  messages?: SyntheticReader & { operation: ProtectedForegroundRecentMessagesInput };
}>;
export type SyntheticMainConnectorHost = Readonly<{
  owner: ProtectedAdmissionIdentity;
  model: string;
  operationsForRequest: (requestId: string) => SyntheticOperations | undefined;
}>;

type Scope = Readonly<{
  profileId: string;
  chatId: string;
  sessionKey: string;
  storePath: string;
  lifecycleRevision: string;
  requestId: string;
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
  operations: SyntheticOperations,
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
  if (operations.calendar) {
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
  if (operations.gmail) {
    const { query, pageSize } = operations.gmail;
    if (!isProtectedForegroundGmailSearchInput({ query, limit: pageSize })) {
      throw new Error("Invalid synthetic Gmail search operation.");
    }
    const tool = "search_threads";
    add(
      "gmail_search_threads",
      operations.gmail,
      [
        {
          name: tool,
          arguments: Type.Object(
            { query: Type.Literal(query), pageSize: Type.Literal(pageSize) },
            { additionalProperties: false },
          ),
        },
      ],
      tool,
      { query, pageSize },
      (text) => {
        const result = projectGmailResult({ tool, query, pageSize }, JSON.parse(text));
        if (result.kind !== "search_page" || result.threads.length > pageSize) {
          throw notReleased();
        }
        return JSON.stringify(result);
      },
    );
  }
  if (operations.messages) {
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
      await scope.revalidate();
      return {
        names,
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
