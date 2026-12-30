import { Type, type Static } from "typebox";
import { id, node } from "./protected-fields.js";
import { ProtectedScriptActivitySchema } from "./protected-scripts.js";

/** The `file` tool actions, in the same words as `ProtectedFileActionSchema`. */
export const ProtectedActivityFileActionSchema = Type.Union([
  Type.Literal("list"),
  Type.Literal("read"),
  Type.Literal("create"),
  Type.Literal("update"),
  Type.Literal("rename"),
  Type.Literal("delete"),
  Type.Literal("attach"),
  Type.Literal("detach"),
]);

// Facts about one tool call; every field is optional and bounded.
export const ProtectedActivityDetailSchema = node({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  // The host only, never a path or query.
  target: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
  skill: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  action: Type.Optional(ProtectedActivityFileActionSchema),
  // The exact number of results the tool returned; absent rather than capped.
  count: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
  httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
  // activity-files-v1 only: the changed file's base name, removed once that file is gone.
  file: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  // "unavailable" also requires activity-connector-failure-v1.
  failure: Type.Optional(Type.Union([Type.Literal("interrupted"), Type.Literal("unavailable")])),
  // Failed steps only: the reason the tool's receipt recorded, one of
  // `ProtectedToolFailureReasonSchema`. An open code rather than that enum, so installed clients
  // accept reasons added later instead of rejecting the whole chat.
  reason: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9_]{0,47}$" })),
  // Failed web_fetch rows only: the classified cause, such as `connection` or `blocked_address`.
  // An open code rather than an enum, so installed clients accept causes added later.
  fetchFailure: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9_]{0,47}$" })),
});

// What the tool was given and returned, in display order.
export const ProtectedActivityDetailsSchema = node({
  subject: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  facts: Type.Optional(
    Type.Array(
      node({
        label: Type.String({ minLength: 1, maxLength: 40 }),
        value: Type.String({ minLength: 1, maxLength: 2000 }),
        format: Type.Union([Type.Literal("text"), Type.Literal("code"), Type.Literal("link")]),
      }),
      { maxItems: 12 },
    ),
  ),
});

export const ProtectedActivitySchema = node({
  id,
  kind: Type.Union([
    Type.Literal("search"),
    Type.Literal("fetch"),
    Type.Literal("widget"),
    Type.Literal("tool"),
  ]),
  label: Type.String({ maxLength: 200 }),
  status: Type.Union([Type.Literal("running"), Type.Literal("done"), Type.Literal("failed")]),
  script: Type.Optional(ProtectedScriptActivitySchema),
  // Set only when the runtime timed start and result.
  durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  tool: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  // Owner reads only: when the tool's result was recorded.
  finishedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  detail: Type.Optional(ProtectedActivityDetailSchema),
  details: Type.Optional(ProtectedActivityDetailsSchema),
});
export type ProtectedActivity = Static<typeof ProtectedActivitySchema>;
export type ProtectedActivityDetail = Static<typeof ProtectedActivityDetailSchema>;

export const ProtectedChatActivitySchema = node({
  revision: Type.String(),
  running: Type.Array(
    node({
      chatId: id,
      id,
      startedAt: Type.Number(),
      message: Type.Optional(
        node({
          text: Type.String(),
          createdAt: Type.Number(),
          requestId: Type.Optional(id),
        }),
      ),
    }),
  ),
});
export type ProtectedChatActivity = Static<typeof ProtectedChatActivitySchema>;
