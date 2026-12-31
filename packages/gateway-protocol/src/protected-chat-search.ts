import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedAutomationIdSchema } from "./protected-automation.js";
import { id, node } from "./protected-fields.js";

export const ProtectedChatSearchRequestSchema = node({
  query: Type.String({ minLength: 2, maxLength: 200, pattern: "\\S" }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
});
export type ProtectedChatSearchRequest = Static<typeof ProtectedChatSearchRequestSchema>;
export const isProtectedChatSearchRequest = (value: unknown): value is ProtectedChatSearchRequest =>
  Value.Check(ProtectedChatSearchRequestSchema, value);
/** Best match first, at most three from one chat. `incomplete` means that some chats could not be read, so matches can be missing. */
export const ProtectedChatSearchResponseSchema = node({
  matches: Type.Array(
    node({
      chatId: ProtectedAutomationIdSchema,
      messageId: id,
      role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
      createdAt: Type.Integer({ minimum: 0 }),
      snippet: Type.String(),
    }),
  ),
  incomplete: Type.Boolean(),
});
export type ProtectedChatSearchResponse = Static<typeof ProtectedChatSearchResponseSchema>;
