import {
  PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT,
  PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS,
  ProtectedForegroundMessagesConversationResultSchema,
  type ProtectedForegroundMessagesConversationResult,
  type ProtectedForegroundRecentMessagesInput,
  type ProtectedForegroundRecentMessagesResult,
} from "@openclaw/gateway-protocol/protected";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { PersonalMcpReadTool } from "./personal-mcp.js";

const timestamp = Type.Optional(
  Type.Union([Type.Refine(Type.Number(), Number.isFinite), Type.Null()]),
);
const chatId = Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER });
const readLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 50 }));
const closed = { additionalProperties: false } as const;
const instant = Type.Optional(Type.String({ minLength: 1, maxLength: 40 }));
// Windows resolve in the Mac's local time zone; a date-only until includes that day.
const selection = {
  day: Type.Optional(Type.String({ pattern: "^(today|yesterday|[0-9]{4}-[0-9]{2}-[0-9]{2})$" })),
  since: instant,
  until: instant,
  chat_id: Type.Optional(chatId),
  handle: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
};
const messageCursor = Type.String({ pattern: "^-?[0-9]{1,19}:[0-9]{1,19}$" });
const cursor = Type.Optional(messageCursor);
const oneWindow = (args: { day?: string; since?: string; until?: string }) =>
  args.day === undefined || (args.since === undefined && args.until === undefined);

const seaglassRecentMessagesTool = {
  name: "recent_messages",
  arguments: Type.Refine(
    Type.Object(
      { ...selection, limit: readLimit, cursor, include_text: Type.Optional(Type.Boolean()) },
      closed,
    ),
    oneWindow,
  ),
} satisfies PersonalMcpReadTool;

export const seaglassCountMessagesTool = {
  name: "count_messages",
  arguments: Type.Refine(Type.Object(selection, closed), oneWindow),
} satisfies PersonalMcpReadTool;

export const seaglassSearchMessagesTool = {
  name: "search_messages",
  arguments: Type.Refine(
    Type.Object(
      {
        ...selection,
        query: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        limit: readLimit,
        cursor,
        include_text: Type.Optional(Type.Literal(false)),
      },
      closed,
    ),
    (args) => oneWindow(args) && (args.query === undefined || args.include_text === undefined),
  ),
} satisfies PersonalMcpReadTool;

export const seaglassConversationTool = {
  name: "get_conversation",
  arguments: Type.Object({ chat_id: chatId, around_ts: timestamp, limit: readLimit }, closed),
} satisfies PersonalMcpReadTool;

/** Every operation the signed reader serves to its owner. */
export const seaglassOwnerReadTools = [
  seaglassCountMessagesTool,
  seaglassSearchMessagesTool,
  seaglassConversationTool,
];

// The messages-only MCP server has no search index.
export const seaglassMessagesOnlyPolicy = {
  readTools: [seaglassRecentMessagesTool, seaglassCountMessagesTool, seaglassConversationTool],
  catalog: [
    "recent_messages",
    "count_messages",
    "get_conversation",
    "search_messages",
    "index_status",
  ],
  unavailableTools: new Map([
    [
      "search_messages",
      "Search is unavailable in messages-only mode. Use recent_messages or get_conversation.",
    ],
  ]),
};

// Reply shapes of the signed Seaglass reader.
const finite = Type.Refine(Type.Number(), Number.isFinite);
const nullableText = Type.Union([Type.String(), Type.Null()]);
const handle = Type.Union([Type.String({ maxLength: 512 }), Type.Null()]);
const truncated = Type.Optional(Type.Literal(true));
const sender = Type.Optional(nullableText);
const pageMessage = Type.Object(
  {
    message_id: chatId,
    chat_id: chatId,
    ts: finite,
    is_from_me: Type.Boolean(),
    handle,
    sender,
    has_attachment: Type.Boolean(),
    text: Type.Optional(nullableText),
    text_truncated: truncated,
  },
  closed,
);
// Only the signed reader names chats; the messages-only MCP server omits them.
const chatName = Type.Union([Type.String({ maxLength: 256 }), Type.Null()]);
const page = {
  since: Type.String(),
  until: Type.String(),
  limit: Type.Integer({ minimum: 1, maximum: 50 }),
  next_cursor: Type.Union([messageCursor, Type.Null()]),
  chats: Type.Optional(
    Type.Array(Type.Object({ chat_id: chatId, name: chatName }, closed), { maxItems: 50 }),
  ),
  messages: Type.Array(pageMessage, { maxItems: 50 }),
};
const recentReply = Type.Object(
  {
    source: Type.Literal("live_chat_db"),
    newest_source_ts: Type.Union([finite, Type.Null()]),
    ...page,
  },
  closed,
);
const searchReply = Type.Object(
  {
    ...page,
    since: Type.Union([Type.String(), Type.Null()]),
    query: Type.String(),
    search_incomplete: Type.Optional(Type.Literal(true)),
    undecodable: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  closed,
);
const count = Type.Integer({ minimum: 0 });
const countReply = Type.Object(
  {
    source: Type.Optional(Type.Literal("live_chat_db")),
    since: Type.String(),
    until: Type.String(),
    total: count,
    incoming: count,
    outgoing: count,
    chat_id: Type.Optional(chatId),
    contact: Type.Optional(Type.Object({ handle: Type.String(), name: nullableText }, closed)),
  },
  closed,
);
const conversationReply = Type.Object(
  {
    chat_id: chatId,
    name: Type.Optional(chatName),
    n_messages: Type.Integer(),
    messages: Type.Array(
      Type.Object(
        {
          message_id: chatId,
          ts: finite,
          is_from_me: Type.Boolean(),
          handle: Type.Optional(handle),
          sender,
          text: nullableText,
          text_truncated: truncated,
          has_attachment: Type.Boolean(),
          attachment_kind: nullableText,
        },
        closed,
      ),
      { maxItems: 50 },
    ),
  },
  closed,
);

type PageReply = Static<typeof recentReply> | Static<typeof searchReply>;
const pageOrdered = (data: PageReply) =>
  data.messages.length <= data.limit &&
  data.messages.every(({ ts }, index, rows) => index === 0 || ts <= rows[index - 1]!.ts);

/** Checks one owner read against the reader's reply shape and returns it unchanged. */
export function checkSeaglassOwnerReply(name: string, text: string, query?: string) {
  const data: unknown = JSON.parse(text);
  const valid =
    name === seaglassSearchMessagesTool.name
      ? (Value.Check(recentReply, data) || Value.Check(searchReply, data)) &&
        ("query" in data
          ? data.query === query && (!data.search_incomplete || data.next_cursor !== null)
          : query === undefined) &&
        pageOrdered(data) &&
        data.messages.every((message) => message.text !== undefined)
      : name === seaglassCountMessagesTool.name
        ? Value.Check(countReply, data) && data.total === data.incoming + data.outgoing
        : name === seaglassConversationTool.name &&
          Value.Check(conversationReply, data) &&
          data.n_messages === data.messages.length;
  if (!valid) {
    throw new Error("Seaglass returned an invalid Messages reply.");
  }
  return text;
}

/** Arguments for the Settings recent-entries preview, which shows metadata only. */
export function seaglassForegroundRecentArguments({
  sinceTs,
  beforeTs,
  limit,
}: ProtectedForegroundRecentMessagesInput) {
  return {
    since: new Date(sinceTs * 1000).toISOString(),
    until: new Date(beforeTs * 1000).toISOString(),
    limit,
    include_text: false,
  };
}

export function projectSeaglassRecentMessages(
  text: string,
  { sinceTs, beforeTs, limit }: ProtectedForegroundRecentMessagesInput,
): ProtectedForegroundRecentMessagesResult {
  const data: unknown = JSON.parse(text);
  if (
    !Value.Check(recentReply, data) ||
    Date.parse(data.since) !== sinceTs * 1000 ||
    Date.parse(data.until) !== beforeTs * 1000 ||
    data.limit !== limit ||
    data.messages.length > PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS ||
    !pageOrdered(data) ||
    (data.next_cursor !== null && data.messages.length !== limit) ||
    data.messages.some(
      (message) => message.ts < sinceTs || message.ts >= beforeTs || message.text !== undefined,
    )
  ) {
    throw new Error("Seaglass returned invalid recent message metadata.");
  }
  return {
    messages: data.messages.map(({ ts, is_from_me }) => ({ ts, isFromMe: is_from_me })),
    hasMore: data.next_cursor !== null,
  };
}

export function projectSeaglassConversation(
  text: string,
  expectedChatId: number,
): ProtectedForegroundMessagesConversationResult {
  const data: unknown = JSON.parse(text);
  if (
    !Value.Check(conversationReply, data) ||
    data.chat_id !== expectedChatId ||
    data.n_messages !== data.messages.length ||
    data.messages.length > PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_LIMIT ||
    data.messages.some(
      ({ ts, has_attachment, attachment_kind }, index, rows) =>
        (index > 0 && ts < rows[index - 1]!.ts) || has_attachment !== (attachment_kind !== null),
    )
  ) {
    throw new Error("Seaglass returned invalid conversation metadata.");
  }
  const result = {
    messages: data.messages.map(({ ts, is_from_me }) => ({ ts, isFromMe: is_from_me })),
  };
  if (!Value.Check(ProtectedForegroundMessagesConversationResultSchema, result)) {
    throw new Error("Seaglass returned invalid conversation metadata.");
  }
  return result;
}
