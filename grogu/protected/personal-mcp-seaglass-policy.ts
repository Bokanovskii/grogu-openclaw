import { Type } from "typebox";
import type { PersonalMcpReadTool } from "./personal-mcp.js";

const timestamp = Type.Optional(
  Type.Union([Type.Refine(Type.Number(), Number.isFinite), Type.Null()]),
);
const chatId = Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER });
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }));
const closed = { additionalProperties: false } as const;

const readTools: readonly PersonalMcpReadTool[] = [
  {
    name: "recent_messages",
    arguments: Type.Refine(
      Type.Object(
        {
          since_ts: timestamp,
          before_ts: timestamp,
          limit,
          offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
          chat_id: Type.Optional(Type.Union([chatId, Type.Null()])),
          include_text: Type.Optional(Type.Boolean()),
        },
        closed,
      ),
      ({ since_ts, before_ts }) => since_ts == null || before_ts == null || since_ts <= before_ts,
    ),
  },
  {
    name: "get_conversation",
    arguments: Type.Object({ chat_id: chatId, around_ts: timestamp, limit }, closed),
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
