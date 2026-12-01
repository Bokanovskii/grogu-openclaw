import {
  PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS,
  type ProtectedForegroundRecentMessagesInput,
  type ProtectedForegroundRecentMessagesResult,
} from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PersonalMcpReadTool } from "./personal-mcp.js";

const timestamp = Type.Optional(
  Type.Union([Type.Refine(Type.Number(), Number.isFinite), Type.Null()]),
);
const chatId = Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER });
const nativeLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }));
const closed = { additionalProperties: false } as const;

export const seaglassRecentMessagesTool = {
  name: "recent_messages",
  arguments: Type.Refine(
    Type.Object(
      {
        since_ts: timestamp,
        before_ts: timestamp,
        limit: nativeLimit,
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
        chat_id: Type.Optional(Type.Union([chatId, Type.Null()])),
        include_text: Type.Optional(Type.Boolean()),
      },
      closed,
    ),
    ({ since_ts, before_ts }) => since_ts == null || before_ts == null || since_ts <= before_ts,
  ),
} satisfies PersonalMcpReadTool;

const readTools: readonly PersonalMcpReadTool[] = [
  seaglassRecentMessagesTool,
  {
    name: "get_conversation",
    arguments: Type.Object({ chat_id: chatId, around_ts: timestamp, limit: nativeLimit }, closed),
  },
];

export const seaglassMessagesOnlyPolicy = {
  readTools,
  catalog: ["recent_messages", "get_conversation", "search_messages", "index_status"],
  unavailableTools: new Map([
    [
      "search_messages",
      "Search is unavailable in messages-only mode. Use recent_messages or get_conversation.",
    ],
  ]),
};

// Messages-only recent_messages at b56b92d with include_text=false.
const finite = Type.Refine(Type.Number(), Number.isFinite);
const recentReply = Type.Object(
  {
    source: Type.Literal("live_chat_db"),
    observed_at_ts: finite,
    newest_source_ts: Type.Union([finite, Type.Null()]),
    since_ts: finite,
    before_ts: finite,
    limit: Type.Integer(),
    offset: Type.Literal(0),
    has_more: Type.Boolean(),
    next_offset: Type.Union([Type.Integer(), Type.Null()]),
    messages: Type.Array(
      Type.Object(
        {
          message_id: chatId,
          chat_id: chatId,
          ts: finite,
          is_from_me: Type.Boolean(),
          sender: Type.Union([Type.String({ maxLength: 512 }), Type.Null()]),
          has_attachment: Type.Boolean(),
        },
        closed,
      ),
      { maxItems: PROTECTED_FOREGROUND_RECENT_MESSAGES_MAX_ROWS },
    ),
  },
  closed,
);

export function projectSeaglassRecentMessages(
  text: string,
  { sinceTs, beforeTs, limit }: ProtectedForegroundRecentMessagesInput,
): ProtectedForegroundRecentMessagesResult {
  const data: unknown = JSON.parse(text);
  if (
    !Value.Check(recentReply, data) ||
    data.since_ts !== sinceTs ||
    data.before_ts !== beforeTs ||
    data.limit !== limit ||
    data.messages.length > limit ||
    data.next_offset !== (data.has_more ? limit : null) ||
    (data.has_more && data.messages.length !== limit) ||
    data.messages.some(
      ({ ts, is_from_me, sender }, index, rows) =>
        ts < sinceTs ||
        ts > beforeTs ||
        (index > 0 && ts > rows[index - 1]!.ts) ||
        (is_from_me && sender !== null),
    )
  ) {
    throw new Error("Seaglass returned invalid recent message metadata.");
  }
  return {
    messages: data.messages.map(({ ts, is_from_me }) => ({ ts, isFromMe: is_from_me })),
    hasMore: data.has_more,
  };
}
