import { Type, type TObject } from "typebox";
import { Value } from "typebox/value";
import type { MessagesReadFailureCode } from "../../../src/state/protected-tool-telemetry.js";

export const MAIN_CONNECTOR_PLUGIN_ID = "alcove-main-connectors";

export function isMainConnectorLoopback(baseUrl: string | undefined) {
  return baseUrl !== undefined && /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(baseUrl);
}

export const MAIN_CONNECTOR_TOOL_NAMES = [
  "calendar_list_events",
  "gmail_search_threads",
  "gmail_read_thread",
  "recent_messages",
  "count_messages",
  "search_messages",
] as const;
export type MainConnectorToolName = (typeof MAIN_CONNECTOR_TOOL_NAMES)[number];
export const MAIN_CONNECTOR_MESSAGES_TOOL_NAMES = [
  "recent_messages",
  "count_messages",
  "search_messages",
] as const satisfies readonly MainConnectorToolName[];

const window =
  "Times use the owner's local time zone. Use day for one whole calendar day, or since and until for any other range; with neither, the window is the past 24 hours.";
export const MAIN_CONNECTOR_DESCRIPTIONS = {
  calendar_list_events:
    "Read up to 10 events from the first reviewed calendar over the next 7 days. Call only if useful for the user's request. This takes no arguments; filter the returned events here.",
  gmail_search_threads:
    "Search the owner's Gmail when a question depends on their own records, even if they do not say email. For a personal order, shipment, or card delivery, search Gmail for the merchant and shipping or tracking terms before guessing from the public web or asking for a tracking number. Open a matching thread with gmail_read_thread to verify tracking details. If the user asks to check tracking in a browser, use those details only on the official carrier site. Search returns up to 10 threads per page with sender, date, subject, snippet, and thread ID. Use Gmail query terms such as from:, subject:, or before:. An explicit query searches beyond the Inbox unless it includes in:inbox. With no query, list Inbox threads from the past 7 days. For another page pass nextPageToken as pageToken with the same query. For recent emails, show one row per thread in returned order with Sender, Subject, and Date. Mark missing fields as unavailable. Keep thread IDs and page tokens out of the reply.",
  gmail_read_thread:
    "Read the plain-text messages in one Gmail thread. Use a thread ID returned by gmail_search_threads. When asked to open recent emails without a selection, start with the first listed thread.",
  recent_messages: `Read the owner's Apple Messages in a time window, newest first: text, time, direction and chat_id; incoming messages carry the sender's handle and their Contacts name in sender, and chats names each chat_id by its group name or its members' Contacts names. Refer to people by sender and to chats by name; show a handle only when no name is given, and never show chat_id. ${window} Filter by chat_id or handle. If next_cursor is not null, pass it as cursor with the same filters for the next page.`,
  count_messages: `Count the owner's Apple Messages in a time window: total, incoming and outgoing. ${window} Filter by chat_id or handle. Use this for questions such as how many texts arrived today.`,
  search_messages: `Find the owner's Apple Messages whose text contains query (case-insensitive), newest first, with handle, sender and chats as in recent_messages. ${window} Filter by chat_id or handle. If next_cursor is not null, pass it as cursor with the same arguments for the next page.`,
} satisfies Record<MainConnectorToolName, string>;

const selection = {
  day: Type.Optional(
    Type.String({
      pattern: "^(today|yesterday|[0-9]{4}-[0-9]{2}-[0-9]{2})$",
      description: "today, yesterday, or a local calendar date YYYY-MM-DD.",
    }),
  ),
  since: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 40,
      description: "Inclusive ISO 8601 start: a date or a date-time. Not with day.",
    }),
  ),
  until: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 40,
      description:
        "Exclusive ISO 8601 end. A date-only value includes that whole day. Not with day.",
    }),
  ),
  chat_id: Type.Optional(
    Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "One chat." }),
  ),
  handle: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 256,
      description: "One contact's phone number or email, as returned in handle.",
    }),
  ),
};
const page = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Rows per page." })),
  cursor: Type.Optional(
    Type.String({
      pattern: "^-?[0-9]{1,19}:[0-9]{1,19}$",
      description: "next_cursor from the previous page.",
    }),
  ),
};
const closed = { additionalProperties: false } as const;
const none = Type.Object({}, closed);
export const GMAIL_THREAD_ID_MAX_LENGTH = 256;
export const GMAIL_PAGE_TOKEN_MAX_LENGTH = 1024;
export const MAIN_CONNECTOR_PARAMETERS = {
  calendar_list_events: none,
  gmail_search_threads: Type.Object(
    {
      query: Type.Optional(Type.String({ maxLength: 512, pattern: "\\S" })),
      pageToken: Type.Optional(
        Type.String({ minLength: 1, maxLength: GMAIL_PAGE_TOKEN_MAX_LENGTH }),
      ),
    },
    closed,
  ),
  gmail_read_thread: Type.Object(
    { threadId: Type.String({ minLength: 1, maxLength: GMAIL_THREAD_ID_MAX_LENGTH }) },
    closed,
  ),
  recent_messages: Type.Object({ ...selection, ...page }, closed),
  count_messages: Type.Object(selection, closed),
  search_messages: Type.Object(
    {
      query: Type.String({ minLength: 1, maxLength: 256, description: "Text to find." }),
      ...selection,
      ...page,
    },
    closed,
  ),
} satisfies Record<MainConnectorToolName, TObject>;

export type PersonalConnectionsSourceTool =
  | "gmail_read_thread"
  | "recent_messages"
  | "search_messages";

export function isPersonalConnectionsSourceTool(
  name: string,
): name is PersonalConnectionsSourceTool {
  return name === "gmail_read_thread" || name === "recent_messages" || name === "search_messages";
}

export const personalConnectionsTopicIds = Type.Array(
  Type.String({ pattern: "\\S", maxLength: 96 }),
  {
    minItems: 1,
    maxItems: 1,
    description:
      "One Research topic ID, for Personal Connections automation runs only. Required there for gmail_read_thread. Omit topicIds everywhere else.",
  },
);

export function connectorTopicSelectionProblem(
  name: string,
  args: unknown,
  bindTopicReads: boolean,
): string | undefined {
  if (typeof args !== "object" || args === null) {
    return;
  }
  if ("topicDeliveryContextId" in args) {
    return "Use topicIds with one current topic ID instead of topicDeliveryContextId.";
  }
  if (!("topicIds" in args)) {
    return bindTopicReads && name === "gmail_read_thread"
      ? "Set topicIds to one current Research topic ID for this Personal Connections read."
      : undefined;
  }
  if (!bindTopicReads || !isPersonalConnectionsSourceTool(name)) {
    return "Retry without topicIds. Only Personal Connections automation runs can bind an exact read.";
  }
  return Value.Check(personalConnectionsTopicIds, args.topicIds)
    ? undefined
    : "Set topicIds to an array with one current topic ID.";
}

export function personalConnectionsReadParameters(name: MainConnectorToolName) {
  return isPersonalConnectionsSourceTool(name)
    ? Type.Object(
        {
          ...MAIN_CONNECTOR_PARAMETERS[name].properties,
          topicIds: Type.Optional(personalConnectionsTopicIds),
        },
        closed,
      )
    : MAIN_CONNECTOR_PARAMETERS[name];
}

export type MainConnectorArguments = object;

export type MainConnectorReadOutcome =
  | Readonly<{ status: "ok"; text: string }>
  | Readonly<{
      status: "unavailable";
      message: string;
      gmailReadFailure?: string;
      messagesReadFailure?: MessagesReadFailureCode;
    }>;
export type MainConnectorBindings = Readonly<{
  bindTopicReads?: true;
  names: readonly MainConnectorToolName[];
  capabilities: readonly {
    name: string;
    access: "read" | "act";
    tools: readonly MainConnectorToolName[];
  }[];
  read: (
    name: MainConnectorToolName,
    args: MainConnectorArguments,
    signal?: AbortSignal,
  ) => Promise<MainConnectorReadOutcome>;
  assertReleaseCurrent: (name: MainConnectorToolName) => void;
}>;

const isoInstant =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/u;

// Mirrors the reader's window rules in this process's local time zone, which the reader shares.
function resolveInstant(value: string, end: boolean): number | undefined {
  const match = isoInstant.exec(value);
  if (!match) {
    return undefined;
  }
  const [, year, month, day, hour, minute, second, fraction, offset] = match;
  const [y, m, d] = [Number(year), Number(month) - 1, Number(day)];
  const offsetHours = offset && offset !== "Z" ? Number(offset.slice(1, 3)) : 0;
  const offsetMinutes = offset && offset.length > 3 ? Number(offset.slice(-2)) : 0;
  // Impossible fields go to the reader unchanged so its error names them.
  if (
    y < 1000 ||
    m < 0 ||
    m > 11 ||
    new Date(Date.UTC(y, m, d)).getUTCDate() !== d ||
    Number(hour ?? 0) > 23 ||
    Number(minute ?? 0) > 59 ||
    Number(second ?? 0) > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    return undefined;
  }
  if (hour === undefined) {
    return new Date(y, m, d + (end ? 1 : 0)).getTime();
  }
  const [h, mi, se, ms] = [
    Number(hour),
    Number(minute ?? 0),
    Number(second ?? 0),
    Math.floor(Number(`0.${fraction ?? 0}`) * 1000),
  ];
  if (offset === undefined) {
    return new Date(y, m, d, h, mi, se, ms).getTime();
  }
  const zoneMinutes = (offset.startsWith("-") ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
  return Date.UTC(y, m, d, h, mi, se, ms) - zoneMinutes * 60_000;
}

function localClock(atMs: number) {
  const at = new Date(atMs);
  const offset = -at.getTimezoneOffset();
  const pad = (value: number) => String(Math.abs(value)).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}${offset < 0 ? "-" : "+"}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

/** Explains a Messages window the reader would reject, so the model can fix it in one retry. */
export const messagesWindowFailureFields = {
  mixed_window: "day",
  inverted_window: "since",
  future_window: "since",
  invalid_day: "day",
  invalid_since: "since",
  invalid_until: "until",
} as const;
export type MessagesWindowFailureCode = keyof typeof messagesWindowFailureFields;
export function isMessagesWindowFailureCode(value: unknown): value is MessagesWindowFailureCode {
  return typeof value === "string" && Object.hasOwn(messagesWindowFailureFields, value);
}

export function rejectedMessagesWindow(args: { day?: unknown; since?: unknown; until?: unknown }) {
  const problems: MessagesWindowFailureCode[] = [];
  if (
    typeof args.day === "string" &&
    args.day !== "today" &&
    args.day !== "yesterday" &&
    resolveInstant(args.day, false) === undefined
  ) {
    problems.push("invalid_day");
  }
  if (typeof args.since === "string" && resolveInstant(args.since, false) === undefined) {
    problems.push("invalid_since");
  }
  if (typeof args.until === "string" && resolveInstant(args.until, true) === undefined) {
    problems.push("invalid_until");
  }
  const [first] = problems;
  return first === undefined ? undefined : { code: first, count: problems.length };
}

const messagesWindowProblemWithCode = <Code extends MessagesWindowFailureCode>(
  code: Code,
  message: string,
) => ({ code, field: messagesWindowFailureFields[code], message });

export function messagesWindowProblem(
  args: { day?: unknown; since?: unknown; until?: unknown },
  nowMs: number,
) {
  if (args.day !== undefined && (args.since !== undefined || args.until !== undefined)) {
    return messagesWindowProblemWithCode(
      "mixed_window",
      "Use day or since/until, not both. Remove day to read a custom range.",
    );
  }
  const since = typeof args.since === "string" ? resolveInstant(args.since, false) : undefined;
  const until = typeof args.until === "string" ? resolveInstant(args.until, true) : undefined;
  if (since === undefined) {
    return undefined;
  }
  const local = `Times without an offset are the owner's local time; it is now ${localClock(nowMs)}. Add Z or an offset only for times in another zone.`;
  const lastDay = `since "${localClock(nowMs - 86_400_000)}" for the last 24 hours`;
  if (until !== undefined && since >= until) {
    return messagesWindowProblemWithCode(
      "inverted_window",
      `since must be before until: since is ${localClock(since)} and until is ${localClock(until)}. Swap them, or remove until and send ${lastDay}. ${local}`,
    );
  }
  if (args.until === undefined && since >= nowMs) {
    return messagesWindowProblemWithCode(
      "future_window",
      `since ${localClock(since)} is in the future; without until the window ends now, and only past messages exist. Retry with an earlier since, for example ${lastDay}, or with day "today" and no since. ${local}`,
    );
  }
  return undefined;
}
