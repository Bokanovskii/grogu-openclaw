import { Type, type Static, type TProperties } from "typebox";
import { Value } from "typebox/value";

export const id = Type.String({ minLength: 1, maxLength: 256 });
export const protectedAgentId = Type.String({ pattern: "^[a-z][a-z0-9-]{0,47}$" });
export const researchTopicShortTitle = Type.String({ minLength: 1, maxLength: 40, pattern: "\\S" });
export const node = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
export const ProtectedProviderSchema = Type.Union([
  Type.Literal("sparky"),
  Type.Literal("github-copilot"),
  Type.Literal("anthropic"),
  Type.Literal("openai"),
]);
export const ProtectedCredentialSchema = node({
  accessToken: Type.String({ minLength: 1, maxLength: 16000 }),
  refreshToken: Type.Optional(Type.String({ minLength: 1, maxLength: 16000 })),
  expiresAt: Type.Optional(Type.Integer()),
  generation: Type.Optional(Type.Integer({ minimum: 0 })),
  accountId: Type.Optional(id),
});
export const ProtectedThinkLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("adaptive"),
  Type.Literal("max"),
  Type.Literal("ultra"),
]);
export const ProtectedServiceStatusSchema = node({
  status: Type.Union([
    Type.Literal("ready"),
    Type.Literal("maintenance"),
    Type.Literal("unavailable"),
  ]),
});
export type ProtectedServiceStatus = Static<typeof ProtectedServiceStatusSchema>;
export const isProtectedServiceStatus = (value: unknown): value is ProtectedServiceStatus =>
  Value.Check(ProtectedServiceStatusSchema, value);
export const ProtectedReplyPostSchema = node({
  postId: id,
  text: Type.String({ minLength: 1, maxLength: 4000, pattern: "\\S" }),
  automationName: Type.Optional(Type.String({ maxLength: 160 })),
  postedAt: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
});
export type ProtectedReplyPost = Static<typeof ProtectedReplyPostSchema>;

export const ProtectedSteerSchema = node({
  id,
  text: Type.String({ minLength: 1, maxLength: 16000 }),
  replyTo: Type.Optional(ProtectedReplyPostSchema),
});
export const isProtectedSteer = (value: unknown): value is Static<typeof ProtectedSteerSchema> =>
  Value.Check(ProtectedSteerSchema, value);
export const ProtectedAgentSelectionSchema = node({
  selectedAgentId: protectedAgentId,
});
export type ProtectedAgentSelection = Static<typeof ProtectedAgentSelectionSchema>;
export const isProtectedAgentSelection = (value: unknown): value is ProtectedAgentSelection =>
  Value.Check(ProtectedAgentSelectionSchema, value);
export const ProtectedRenewSchema = node({ credential: ProtectedCredentialSchema });
export const isProtectedRenew = (value: unknown): value is Static<typeof ProtectedRenewSchema> =>
  Value.Check(ProtectedRenewSchema, value);
