import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedAutomationIdSchema } from "./protected-automation.js";
import { id, node, ProtectedProviderSchema } from "./protected-fields.js";

export const PROTECTED_SERVER_MODEL_ACCOUNTS_CAPABILITY = "model-accounts-server-v1";
export const PROTECTED_CHAT_WARM_CAPABILITY = "chat-warm-v1";
const chatWarmModel = {
  provider: ProtectedProviderSchema,
  model: Type.Optional(id),
  accountGrantId: Type.Optional(id),
};
export const ProtectedChatWarmRequestSchema = Type.Union([
  node({ chatId: ProtectedAutomationIdSchema, ...chatWarmModel }),
  node({ draftRequestId: ProtectedAutomationIdSchema, ...chatWarmModel }),
]);
export type ProtectedChatWarmRequest = Static<typeof ProtectedChatWarmRequestSchema>;
export const isProtectedChatWarmRequest = (value: unknown): value is ProtectedChatWarmRequest =>
  Value.Check(ProtectedChatWarmRequestSchema, value);
export const PROTECTED_AUTOMATION_MODELS_CAPABILITY = "automations-models-v1";
export const PROTECTED_CHAT_FALLBACK_MODEL_CAPABILITY = "chat-fallback-model-v1";
export const PROTECTED_MODEL_ACCOUNT_DELEGATION_CAPABILITY = "model-account-delegation-v1";
export const PROTECTED_DELEGATED_MODEL_LIMITS_CAPABILITY = "delegated-model-limits-v1";
export const PROTECTED_MODEL_ACCOUNT_TOKEN_CAPABILITY = "model-account-token-v1";
export const PROTECTED_MODEL_ACCOUNT_TEST_MODEL = "gpt-6-luna";
export const ProtectedModelAccountGrantPartySchema = node({
  personId: id,
  displayName: Type.String({ minLength: 1, maxLength: 40 }),
});
export const ProtectedModelAccountTestRecipientResponseSchema = Type.Union([
  node({ recipient: Type.Null() }),
  node({
    recipient: ProtectedModelAccountGrantPartySchema,
    modelId: Type.Literal(PROTECTED_MODEL_ACCOUNT_TEST_MODEL),
  }),
]);
export const ProtectedModelAccountGrantSchema = node({
  id,
  grantor: ProtectedModelAccountGrantPartySchema,
  recipient: ProtectedModelAccountGrantPartySchema,
  provider: Type.Literal("github-copilot"),
  modelId: id,
  status: Type.Union([Type.Literal("ready"), Type.Literal("unavailable")]),
});
export const ProtectedModelAccountGrantsSchema = node({
  grants: Type.Array(ProtectedModelAccountGrantSchema),
  nextCursor: Type.Optional(id),
});
export const ProtectedModelAccountGrantRequestSchema = node({
  recipientPersonId: id,
  provider: Type.Literal("github-copilot"),
  modelId: id,
  regrantId: Type.Optional(id),
});
export const ProtectedModelAccountGrantResponseSchema = node({
  grant: ProtectedModelAccountGrantSchema,
});
const limitField = Type.Union([
  Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  Type.Null(),
]);
export const ProtectedDelegatedModelLimitsSchema = node({
  uncachedInput24h: limitField,
  output24h: limitField,
});
export type ProtectedDelegatedModelLimits = Static<typeof ProtectedDelegatedModelLimitsSchema>;
export const isProtectedDelegatedModelLimits = (
  value: unknown,
): value is ProtectedDelegatedModelLimits =>
  Value.Check(ProtectedDelegatedModelLimitsSchema, value);
const resetAt = Type.Integer({ minimum: 0 });
export const ProtectedDelegatedModelLimitErrorFields = {
  provider: Type.Literal("github-copilot"),
  modelId: id,
  limit: Type.Union([Type.Literal("uncachedInput24h"), Type.Literal("output24h")]),
  resetsAt: Type.Union([resetAt, Type.Null()]),
};
const delegatedModelLimitDetailsSchema = node(ProtectedDelegatedModelLimitErrorFields);
export type ProtectedDelegatedModelLimitDetails = Static<typeof delegatedModelLimitDetailsSchema>;
export const ProtectedDelegatedModelCatalogFields = {
  limitReached: Type.Optional(Type.Boolean()),
  resetsAt: Type.Optional(Type.Union([resetAt, Type.Null()])),
};
export const ProtectedModelAccountGrantWithUsageSchema = node({
  ...ProtectedModelAccountGrantSchema.properties,
  limits: ProtectedDelegatedModelLimitsSchema,
  usage: node({
    uncachedInput: Type.Integer({ minimum: 0 }),
    output: Type.Integer({ minimum: 0 }),
  }),
});
export const ProtectedModelAccountGrantLimitsResponseSchema = node({
  grant: ProtectedModelAccountGrantWithUsageSchema,
});
export const ProtectedGroupedModelAccountGrantsSchema = node({
  groups: Type.Array(
    node({
      recipient: ProtectedModelAccountGrantPartySchema,
      grants: Type.Array(ProtectedModelAccountGrantWithUsageSchema),
    }),
  ),
});
export type ProtectedModelAccountGrantWithUsage = Static<
  typeof ProtectedModelAccountGrantWithUsageSchema
>;
export type ProtectedModelAccountGrant = Static<typeof ProtectedModelAccountGrantSchema>;
export type ProtectedModelAccountGrants = Static<typeof ProtectedModelAccountGrantsSchema>;
export type ProtectedModelAccountGrantRequest = Static<
  typeof ProtectedModelAccountGrantRequestSchema
>;
export type ProtectedModelAccountGrantResponse = Static<
  typeof ProtectedModelAccountGrantResponseSchema
>;
export const isProtectedModelAccountGrantRequest = (
  value: unknown,
): value is ProtectedModelAccountGrantRequest =>
  Value.Check(ProtectedModelAccountGrantRequestSchema, value);
export const ProtectedAnsweringModelSchema = node({
  provider: ProtectedProviderSchema,
  id,
  accountGrantId: Type.Optional(id),
});
export const ProtectedModelFallbackReasonSchema = Type.Union([
  Type.Literal("rate_limit"),
  Type.Literal("server_error"),
  Type.Literal("overloaded"),
  Type.Literal("timeout"),
]);
export type ProtectedAnsweringModel = Static<typeof ProtectedAnsweringModelSchema>;
export type ProtectedModelFallbackReason = Static<typeof ProtectedModelFallbackReasonSchema>;
export const ProtectedServerModelAccountSchema = node({
  provider: Type.Literal("github-copilot"),
  storage: Type.Literal("server"),
  connected: Type.Boolean(),
  permitted: Type.Boolean(),
  status: Type.Union([
    Type.Literal("not-connected"),
    Type.Literal("not-permitted"),
    Type.Literal("ready"),
    Type.Literal("reconnect-required"),
  ]),
  credential: Type.Optional(
    Type.Union([Type.Literal("github-sign-in"), Type.Literal("personal-access-token")]),
  ),
  expiresAt: Type.Optional(Type.Integer({ minimum: 0 })),
  tokenLastFour: Type.Optional(Type.String({ minLength: 4, maxLength: 4 })),
  githubLogin: Type.Optional(Type.String({ minLength: 1, maxLength: 39 })),
});
export const ProtectedServerModelAccountsSchema = node({
  accounts: Type.Array(ProtectedServerModelAccountSchema),
});
export const ProtectedServerModelAccountConnectRequestSchema = node({
  storage: Type.Literal("server"),
  consent: Type.Literal(true),
  allowUse: Type.Literal(true),
});
export const ProtectedServerModelAccountPollSchema = Type.Union([
  node({ status: Type.Literal("pending") }),
  node({ status: Type.Literal("authorized"), account: ProtectedServerModelAccountSchema }),
]);
export const ProtectedServerModelAccountTokenRequestSchema = node({
  token: Type.String({ minLength: 1, maxLength: 512 }),
});
export const ProtectedServerModelAccountTokenResponseSchema = node({
  account: ProtectedServerModelAccountSchema,
});
export const ProtectedServerModelCatalogRequestSchema = node({
  account: Type.Literal("server"),
  accountGrantId: Type.Optional(id),
});
export const ProtectedServerModelAccountCapabilitiesSchema = node({
  server: Type.Boolean(),
  delegation: Type.Optional(Type.Boolean()),
  tokens: Type.Optional(Type.Boolean()),
  providers: Type.Array(Type.Literal("github-copilot")),
  administratorAccess: Type.Literal(true),
});
export type ProtectedServerModelAccount = Static<typeof ProtectedServerModelAccountSchema>;
export type ProtectedServerModelAccounts = Static<typeof ProtectedServerModelAccountsSchema>;
export type ProtectedServerModelAccountPoll = Static<typeof ProtectedServerModelAccountPollSchema>;
export type ProtectedServerModelAccountConnectRequest = Static<
  typeof ProtectedServerModelAccountConnectRequestSchema
>;
export const isProtectedServerModelAccountConnectRequest = (
  value: unknown,
): value is ProtectedServerModelAccountConnectRequest =>
  Value.Check(ProtectedServerModelAccountConnectRequestSchema, value);
export type ProtectedServerModelAccountTokenRequest = Static<
  typeof ProtectedServerModelAccountTokenRequestSchema
>;
export const isProtectedServerModelAccountTokenRequest = (
  value: unknown,
): value is ProtectedServerModelAccountTokenRequest =>
  Value.Check(ProtectedServerModelAccountTokenRequestSchema, value);
export const isProtectedServerModelCatalogRequest = (
  value: unknown,
): value is Static<typeof ProtectedServerModelCatalogRequestSchema> =>
  Value.Check(ProtectedServerModelCatalogRequestSchema, value);
