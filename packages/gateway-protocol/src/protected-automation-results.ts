import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { researchTopicShortTitle } from "./protected-fields.js";
import { ProtectedTurnDiagnosticsSchema } from "./protected-turn-diagnostics.js";

const id = Type.String({ minLength: 1 });
const timestamp = Type.Integer({ minimum: 0 });

export const PROTECTED_SCHEDULED_PERSONAL_READ_FAILURES_CAPABILITY =
  "scheduled-personal-read-failures-v1";

const personalReadFailureCodes = [
  Type.Literal("personal_read_needs_review"),
  Type.Literal("personal_read_connection_unavailable"),
  Type.Literal("personal_read_reauthorization_required"),
] as const;
export type ProtectedScheduledPersonalReadFailure =
  (typeof personalReadFailureCodes)[number]["const"];

export function isProtectedScheduledPersonalReadFailure(
  code: unknown,
): code is ProtectedScheduledPersonalReadFailure {
  return personalReadFailureCodes.some((schema) => schema.const === code);
}

const lifecycleRunErrorCodes = [
  Type.Literal("interrupted"),
  Type.Literal("member_inactive"),
  Type.Literal("automation_disabled"),
  Type.Literal("definition_changed"),
  Type.Literal("quota_exceeded"),
  Type.Literal("provider_timeout"),
  Type.Literal("provider_busy"),
  Type.Literal("provider_rejected"),
  Type.Literal("provider_failed"),
  Type.Literal("plan_limit"),
  Type.Literal("model_unavailable"),
  Type.Literal("chat_too_long"),
  Type.Literal("turn_failed"),
  Type.Literal("result_failed"),
  ...personalReadFailureCodes,
] as const;
export type ProtectedAutomationRunError = (typeof lifecycleRunErrorCodes)[number]["const"];

export function isProtectedAutomationRunError(code: unknown): code is ProtectedAutomationRunError {
  return lifecycleRunErrorCodes.some((schema) => schema.const === code);
}

export const ProtectedProviderFailureReasonSchema = Type.Union([
  Type.Literal("rate_limit"),
  Type.Literal("overloaded"),
  Type.Literal("server_error"),
  Type.Literal("timeout"),
  Type.Literal("stall"),
  Type.Literal("model_unavailable"),
  Type.Literal("context_window"),
  Type.Literal("auth"),
  Type.Literal("policy_block"),
  Type.Literal("plan_limit"),
  Type.Literal("http_error"),
  Type.Literal("sdk_error"),
  Type.Literal("stream_error"),
  Type.Literal("no_response"),
  Type.Literal("disk_full"),
  Type.Literal("unclassified"),
]);
const providerFailureSchema = Type.Object(
  {
    reason: ProtectedProviderFailureReasonSchema,
    httpStatus: Type.Union([Type.Integer({ minimum: 100, maximum: 599 }), Type.Null()]),
  },
  { additionalProperties: false },
);
export type ProtectedProviderFailure = Static<typeof providerFailureSchema>;
export const isProtectedProviderFailure = (value: unknown): value is ProtectedProviderFailure =>
  Value.Check(providerFailureSchema, value);

/** One finished run kept for its owner. `text` is the private final text, never a published message. */
export const ProtectedAutomationFinishedRunSchema = Type.Object(
  {
    id,
    automationId: id,
    version: id,
    definitionRevision: Type.Integer({ minimum: 1 }),
    runId: id,
    runAtMs: timestamp,
    completedAtMs: timestamp,
    automationName: Type.String(),
    text: Type.String(),
  },
  { additionalProperties: false },
);

export const ProtectedAutomationRunListResponseSchema = Type.Object(
  { runs: Type.Array(ProtectedAutomationFinishedRunSchema) },
  { additionalProperties: false },
);

export const ProtectedAutomationRunResponseSchema = Type.Object(
  { run: ProtectedAutomationFinishedRunSchema },
  { additionalProperties: false },
);

export const ProtectedPublicAutomationRunSchema = Type.Object(
  {
    id,
    runAtMs: timestamp,
    completedAtMs: timestamp,
    text: Type.String(),
  },
  { additionalProperties: false },
);

export const ProtectedPublicAutomationRunListResponseSchema = Type.Object(
  { runs: Type.Array(ProtectedPublicAutomationRunSchema) },
  { additionalProperties: false },
);

export const ProtectedPublicAutomationRunResponseSchema = Type.Object(
  { run: ProtectedPublicAutomationRunSchema },
  { additionalProperties: false },
);

export const ProtectedAutomationLifecycleRunSchema = Type.Object(
  {
    id,
    automationId: id,
    profileId: id,
    definitionRevision: Type.Integer({ minimum: 1 }),
    trigger: Type.Union([Type.Literal("scheduled"), Type.Literal("manual")]),
    scheduledAtMs: timestamp,
    queuedAtMs: timestamp,
    status: Type.Union([
      Type.Literal("queued"),
      Type.Literal("running"),
      Type.Literal("succeeded"),
      Type.Literal("failed"),
      Type.Literal("skipped"),
    ]),
    runChatId: Type.Union([id, Type.Null()]),
    startedAtMs: Type.Union([timestamp, Type.Null()]),
    finishedAtMs: Type.Union([timestamp, Type.Null()]),
    errorCode: Type.Union([...lifecycleRunErrorCodes, Type.Null()]),
    providerFailure: Type.Optional(providerFailureSchema),
    diagnostics: Type.Optional(ProtectedTurnDiagnosticsSchema),
    resultId: Type.Union([id, Type.Null()]),
    delivery: Type.Union([Type.Literal("pending"), Type.Literal("delivered"), Type.Null()]),
  },
  { additionalProperties: false },
);

export const ProtectedAutomationLifecycleListResponseSchema = Type.Object(
  { runs: Type.Array(ProtectedAutomationLifecycleRunSchema) },
  { additionalProperties: false },
);

export const PROTECTED_AUTOMATION_INBOX_READ_CAPABILITY = "automation-inbox-read-v1";
export const PROTECTED_AUTOMATION_INBOX_DETAILS_CAPABILITY = "automation-inbox-details-v1";

export const ProtectedAutomationInboxEntrySchema = Type.Object(
  {
    runId: id,
    automationId: id,
    resultId: id,
    createdAtMs: timestamp,
    push: Type.Literal("not-started"),
    readAtMs: Type.Optional(Type.Union([timestamp, Type.Null()])),
    automationName: Type.Optional(Type.String()),
    topicTitle: Type.Optional(Type.String()),
    topicShortTitle: Type.Optional(researchTopicShortTitle),
    text: Type.Optional(Type.String()),
    // Present only after a confirmed native Main append, for automation-conversations-v1.
    main: Type.Optional(
      Type.Object({ chatId: id, messageId: id }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

export const ProtectedAutomationInboxResponseSchema = Type.Object(
  { entries: Type.Array(ProtectedAutomationInboxEntrySchema) },
  { additionalProperties: false },
);

export type ProtectedAutomationFinishedRun = Static<typeof ProtectedAutomationFinishedRunSchema>;
export type ProtectedPublicAutomationRun = Static<typeof ProtectedPublicAutomationRunSchema>;
export type ProtectedAutomationRunListResponse = Static<
  typeof ProtectedAutomationRunListResponseSchema
>;
export type ProtectedAutomationRunResponse = Static<typeof ProtectedAutomationRunResponseSchema>;
export type ProtectedAutomationLifecycleRun = Static<typeof ProtectedAutomationLifecycleRunSchema>;
export type ProtectedAutomationLifecycleListResponse = Static<
  typeof ProtectedAutomationLifecycleListResponseSchema
>;
export type ProtectedAutomationInboxResponse = Static<
  typeof ProtectedAutomationInboxResponseSchema
>;
