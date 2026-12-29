import { Type, type Static, type TProperties } from "typebox";
import { Value } from "typebox/value";

export const id = Type.String({ minLength: 1, maxLength: 256 });
export const protectedAgentId = Type.String({ pattern: "^[a-z][a-z0-9-]{0,47}$" });
export const researchTopicShortTitle = Type.String({ minLength: 1, maxLength: 40, pattern: "\\S" });
export const node = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const reportUuid = Type.String({
  pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
});
const reportSubmissionFields = {
  submissionId: reportUuid,
  description: Type.Optional(Type.String({ maxLength: 2000 })),
};
const connectionSendFailureCodes = ["network_error", "timeout"] as const;
export const protectedSendFailureCodes = [...connectionSendFailureCodes, "http_error"] as const;
const connectionSendFailure = { code: Type.Enum(connectionSendFailureCodes) };
const httpSendFailure = {
  code: Type.Literal("http_error"),
  httpStatus: Type.Integer({ minimum: 400, maximum: 599 }),
};
const protectedReportClientFailure = Type.Union([
  node(connectionSendFailure),
  node(httpSendFailure),
]);
export type ProtectedReportClientFailure = Static<typeof protectedReportClientFailure>;
const sendFailureEvent = {
  kind: Type.Literal("send"),
  id: Type.String({ pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$" }),
  clientAt: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  build: Type.String({ pattern: "^(?:[0-9a-f]{7,40}|dev)$" }),
};
const protectedSendFailureEvent = Type.Union([
  node({ ...sendFailureEvent, ...connectionSendFailure }),
  node({ ...sendFailureEvent, ...httpSendFailure }),
]);
export function isProtectedSendFailureEvent(
  value: unknown,
): value is Static<typeof protectedSendFailureEvent> {
  return Value.Check(protectedSendFailureEvent, value);
}
export const ProtectedReportSubmissionSchema = Type.Union([
  node({
    ...reportSubmissionFields,
    chatId: reportUuid,
    responseId: Type.String({ pattern: "^[A-Za-z0-9._:-]{1,200}$" }),
  }),
  node({
    ...reportSubmissionFields,
    chatId: Type.Optional(reportUuid),
    requestId: reportUuid,
    clientFailure: Type.Optional(protectedReportClientFailure),
  }),
]);
export type ProtectedReportSubmission = Static<typeof ProtectedReportSubmissionSchema>;
export function isProtectedReportSubmission(value: unknown): value is ProtectedReportSubmission {
  return Value.Check(ProtectedReportSubmissionSchema, value);
}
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
// Flat enums keep nested automation proposals within the native worker's JSON depth limit.
export const ProtectedThinkLevelSchema = Type.Enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "adaptive",
  "max",
  "ultra",
]);
export const ProtectedModelContextSizesSchema = node({
  options: Type.Array(Type.Integer({ minimum: 1 }), {
    minItems: 2,
    maxItems: 2,
    uniqueItems: true,
  }),
  default: Type.Integer({ minimum: 1 }),
  longContextSurcharge: Type.Boolean(),
});
export const ProtectedModelThinkingSchema = node({
  levels: Type.Array(ProtectedThinkLevelSchema),
  default: ProtectedThinkLevelSchema,
  nativeChoices: Type.Optional(
    Type.Array(
      node({
        level: ProtectedThinkLevelSchema,
        aliases: Type.Array(ProtectedThinkLevelSchema),
      }),
    ),
  ),
  orchestrationLevels: Type.Optional(Type.Array(ProtectedThinkLevelSchema)),
});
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
