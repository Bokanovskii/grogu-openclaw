import { Type, type TObject } from "typebox";
import type { MessagesReadFailureCode } from "../../../src/state/protected-tool-telemetry.js";

export const MAIN_CONNECTOR_PLUGIN_ID = "alcove-main-connectors";
export const MAIN_CONNECTOR_RESULT_GUIDANCE =
  'Use only connector results with status "ok" as evidence, and respect the scope and limits of each read. If a needed read returns "unavailable", errors, or has no result, tell the user which connection you could not check. Never infer zero, no matches, or no activity from that read. You can still report results from other successful reads.';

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
  name: MainConnectorToolName,
): name is PersonalConnectionsSourceTool {
  return name === "gmail_read_thread" || name === "recent_messages" || name === "search_messages";
}

export function personalConnectionsReadParameters(name: MainConnectorToolName) {
  return isPersonalConnectionsSourceTool(name)
    ? Type.Object(
        {
          ...MAIN_CONNECTOR_PARAMETERS[name].properties,
          topicDeliveryContextId: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 512,
              description:
                "The topic's existing deliveryContextId. Binds this exact read to a Main topic alert. For Messages, use limit: 1 and narrow the time or query to the matching message.",
            }),
          ),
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
