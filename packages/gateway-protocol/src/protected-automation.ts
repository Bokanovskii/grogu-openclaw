import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { id, node, protectedAgentId, ProtectedThinkLevelSchema } from "./protected-fields.js";
import { MAX_DATE_TIMESTAMP_MS } from "./schema/cron-shared.js";

export const ProtectedAutomationCapabilitiesSchema = node({
  models: Type.Optional(Type.Boolean()),
  modelSettings: Type.Optional(Type.Literal(true)),
  catalog: Type.Boolean(),
  draftValidation: Type.Boolean(),
  list: Type.Boolean(),
  create: Type.Boolean(),
  delete: Type.Optional(Type.Boolean()),
  deleteRunChats: Type.Optional(Type.Boolean()),
  scheduleControl: Type.Boolean(),
  run: Type.Boolean(),
  sharing: Type.Boolean(),
  notifications: Type.Boolean(),
  quietHours: Type.Optional(Type.Literal(true)),
  contextAccess: Type.Optional(Type.Boolean()),
  chat: Type.Optional(
    node({
      list: Type.Boolean(),
      read: Type.Boolean(),
      proposeCreate: Type.Boolean(),
      proposePatch: Type.Boolean(),
      authoring: Type.Optional(Type.Boolean()),
      authoringModels: Type.Optional(Type.Literal(true)),
    }),
  ),
  // Sent only to automations-public-v1 clients, like ProtectedAutomationRecord.publication.
  public: Type.Optional(
    node({ publish: Type.Boolean(), follow: Type.Boolean(), notifications: Type.Boolean() }),
  ),
});
export const ProtectedAutomationScheduleSchema = Type.Union([
  node({
    kind: Type.Literal("every"),
    everyMs: Type.Integer({ minimum: 1, maximum: MAX_DATE_TIMESTAMP_MS }),
  }),
  node({
    kind: Type.Literal("cron"),
    expr: Type.String({ minLength: 1, maxLength: 128 }),
    tz: Type.String({ minLength: 1, maxLength: 64 }),
  }),
]);
export const protectedAutomationPacingLimits = { minimumMs: 60_000, maximumMs: 2_592_000_000 };
const pacingDelayMs = Type.Integer({
  minimum: protectedAutomationPacingLimits.minimumMs,
  maximum: protectedAutomationPacingLimits.maximumMs,
});
const protectedAutomationPacing = node({ minMs: pacingDelayMs, maxMs: pacingDelayMs });
export type ProtectedAutomationPacing = Static<typeof protectedAutomationPacing>;

export function isValidProtectedAutomationPacing(
  schedule: ProtectedAutomationSchedule,
  pacing: ProtectedAutomationPacing,
): boolean {
  return (
    schedule.kind === "every" &&
    Number.isSafeInteger(pacing.minMs) &&
    Number.isSafeInteger(pacing.maxMs) &&
    pacing.minMs >= protectedAutomationPacingLimits.minimumMs &&
    pacing.maxMs <= protectedAutomationPacingLimits.maximumMs &&
    pacing.minMs <= schedule.everyMs &&
    schedule.everyMs <= pacing.maxMs
  );
}
export const ProtectedAutomationIdSchema = Type.String({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
});
export const ProtectedAutomationCronCatalogSchema = node({
  format: Type.Literal("5-field"),
  repeats: Type.Array(
    Type.Union([Type.Literal("daily"), Type.Literal("weekdays"), Type.Literal("saturday")]),
    { minItems: 1, uniqueItems: true },
  ),
  timeZones: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
    minItems: 1,
    uniqueItems: true,
  }),
  timePrecision: Type.Literal("minute"),
  staggerMs: Type.Literal(0),
  daylightSaving: node({
    nonexistentLocalTime: Type.Literal("skip"),
    repeatedLocalTime: Type.Literal("first"),
  }),
});
export const ProtectedAutomationScheduleCatalogSchema = node({
  kinds: Type.Array(Type.Union([Type.Literal("every"), Type.Literal("cron")]), {
    minItems: 1,
    maxItems: 2,
    uniqueItems: true,
  }),
  everyMs: Type.Optional(node({ minimum: Type.Integer(), maximum: Type.Integer() })),
  cron: Type.Optional(ProtectedAutomationCronCatalogSchema),
  pacing: Type.Optional(node({ minimumMs: pacingDelayMs, maximumMs: pacingDelayMs })),
});
export const ProtectedAutomationModelSchema = node({
  provider: Type.Enum(["sparky", "github-copilot"]),
  id,
  accountGrantId: Type.Optional(id),
});
const contextSize = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const fallbackModel = node({
  ...ProtectedAutomationModelSchema.properties,
  thinking: Type.Optional(ProtectedThinkLevelSchema),
  contextSize: Type.Optional(contextSize),
});
export const protectedAutomationIntradayLimits = {
  minuteList: { minimum: 0, maximum: 59 },
  step: { minimum: 2, maximum: 59 },
  hourRange: { minimum: 0, maximum: 23 },
} as const;
const intradayBounds = node({ minimum: Type.Integer(), maximum: Type.Integer() });
export const ProtectedIntradayAutomationScheduleCatalogSchema = node({
  ...ProtectedAutomationScheduleCatalogSchema.properties,
  cron: ProtectedAutomationCronCatalogSchema,
  intraday: node({ minuteList: intradayBounds, step: intradayBounds, hourRange: intradayBounds }),
});
const quietHoursTime = Type.String({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" });
/** Local push-silence window; alerts still land in Main. `start` is inclusive, `end` exclusive. */
export const ProtectedAutomationQuietHoursSchema = node({
  start: quietHoursTime,
  end: quietHoursTime,
  tz: Type.String({ minLength: 1, maxLength: 64 }),
});
export type ProtectedAutomationQuietHours = Static<typeof ProtectedAutomationQuietHoursSchema>;
const quietHoursMinute = (value: string) =>
  Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
export function isValidProtectedAutomationQuietHours(quietHours: ProtectedAutomationQuietHours) {
  if (quietHours.start === quietHours.end) {
    return false;
  }
  try {
    return Boolean(
      new Intl.DateTimeFormat("en-US", { timeZone: quietHours.tz }).resolvedOptions().timeZone,
    );
  } catch {
    return false;
  }
}
/** A window whose end is earlier than its start crosses midnight. */
export function isWithinProtectedAutomationQuietHours(
  quietHours: ProtectedAutomationQuietHours,
  nowMs: number,
) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: quietHours.tz,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(nowMs);
  const part = (type: "hour" | "minute") =>
    Number(parts.find((entry) => entry.type === type)?.value);
  const minute = part("hour") * 60 + part("minute");
  const start = quietHoursMinute(quietHours.start);
  const end = quietHoursMinute(quietHours.end);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}
export const ProtectedResearchTopicIdSchema = Type.String({
  pattern: "^[a-z0-9][a-z0-9._-]{0,95}$",
});
export const PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT = 16_384;
const howToCheck = Type.String({
  minLength: 1,
  maxLength: PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT,
  pattern: "\\S",
});
const howToCheckUpdatedFields = {
  atMs: Type.Integer({ minimum: 0 }),
  by: Type.Union([Type.Literal("member"), Type.Literal("run")]),
  runId: Type.Optional(ProtectedAutomationIdSchema),
};
export const ProtectedAutomationHowToCheckHistoryResponseSchema = node({
  versions: Type.Array(
    node({
      ...howToCheckUpdatedFields,
      revision: Type.Integer({ minimum: 1 }),
      howToCheck: Type.Union([howToCheck, Type.Null()]),
    }),
  ),
});
export const ProtectedAutomationHowToCheckRestoreRequestSchema = node({
  revision: Type.Integer({ minimum: 1 }),
});
export type ProtectedAutomationHowToCheckHistoryResponse = Static<
  typeof ProtectedAutomationHowToCheckHistoryResponseSchema
>;
const topicIds = Type.Optional(Type.Array(ProtectedResearchTopicIdSchema, { uniqueItems: true }));
const topicMoves = Type.Optional(
  Type.Array(
    node({ topicId: ProtectedResearchTopicIdSchema, fromId: ProtectedAutomationIdSchema }),
  ),
);
export const ProtectedTopicCheckerSchema = node({
  id: ProtectedAutomationIdSchema,
  name: Type.String({ minLength: 1, maxLength: 80 }),
  enabled: Type.Boolean(),
  nextCheckAt: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
});
export const ProtectedTopicCheckConflictSchema = node({
  topicId: ProtectedResearchTopicIdSchema,
  checkedBy: ProtectedTopicCheckerSchema,
});
export type ProtectedTopicChecker = Static<typeof ProtectedTopicCheckerSchema>;
export type ProtectedTopicCheckConflict = Static<typeof ProtectedTopicCheckConflictSchema>;
const protectedAutomationDraftFields = {
  name: Type.String({ minLength: 1, maxLength: 80, pattern: "\\S" }),
  instructions: Type.String({ minLength: 1, maxLength: 16_384, pattern: "\\S" }),
  howToCheck: Type.Optional(howToCheck),
  whenToNotify: Type.String({ minLength: 1, maxLength: 4_096, pattern: "\\S" }),
  doneWhen: Type.Optional(Type.String({ minLength: 1, maxLength: 2_000, pattern: "\\S" })),
  agentId: protectedAgentId,
  model: ProtectedAutomationModelSchema,
  fallbackModel: Type.Optional(fallbackModel),
  thinking: Type.Optional(ProtectedThinkLevelSchema),
  contextSize: Type.Optional(contextSize),
  contextAccess: Type.Optional(Type.Union([Type.Literal("isolated"), Type.Literal("member")])),
  schedule: ProtectedAutomationScheduleSchema,
  pacing: Type.Optional(protectedAutomationPacing),
  quietHours: Type.Optional(ProtectedAutomationQuietHoursSchema),
};
export const ProtectedAutomationDraftSchema = node(protectedAutomationDraftFields);
// Automations always run as Grogu; an omitted agentId resolves to `grogu`.
export const ProtectedAutomationCreateRequestSchema = node({
  ...protectedAutomationDraftFields,
  agentId: Type.Optional(protectedAgentId),
  topicIds,
  topicMoves,
});
export const ProtectedAutomationPatchRequestSchema = node({
  name: Type.Optional(protectedAutomationDraftFields.name),
  instructions: Type.Optional(protectedAutomationDraftFields.instructions),
  howToCheck: Type.Optional(Type.Union([howToCheck, Type.Null()])),
  whenToNotify: Type.Optional(protectedAutomationDraftFields.whenToNotify),
  doneWhen: Type.Optional(
    Type.Union([Type.String({ minLength: 1, maxLength: 2_000, pattern: "\\S" }), Type.Null()]),
  ),
  agentId: Type.Optional(protectedAgentId),
  model: Type.Optional(protectedAutomationDraftFields.model),
  fallbackModel: Type.Optional(Type.Union([fallbackModel, Type.Null()])),
  thinking: Type.Optional(Type.Union([ProtectedThinkLevelSchema, Type.Null()])),
  contextSize: Type.Optional(Type.Union([contextSize, Type.Null()])),
  contextAccess: Type.Optional(Type.Literal("member")),
  schedule: Type.Optional(ProtectedAutomationScheduleSchema),
  pacing: Type.Optional(Type.Union([protectedAutomationPacing, Type.Null()])),
  quietHours: Type.Optional(Type.Union([ProtectedAutomationQuietHoursSchema, Type.Null()])),
  enabled: Type.Optional(Type.Boolean()),
  topicIds,
  topicMoves,
});
export const ProtectedAutomationRecordSchema = node({
  ...protectedAutomationDraftFields,
  howToCheckUpdated: Type.Optional(node(howToCheckUpdatedFields)),
  thinking: ProtectedThinkLevelSchema,
  id: ProtectedAutomationIdSchema,
  version: Type.String({ minLength: 1, maxLength: 128 }),
  enabled: Type.Boolean(),
  state: Type.Union([Type.Literal("active"), Type.Literal("paused")]),
  /** Alcove owns this automation's definition; members may pause it or change its model. */
  managed: Type.Optional(Type.Literal(true)),
  topics: Type.Optional(
    Type.Array(node({ id: ProtectedResearchTopicIdSchema, title: Type.String() })),
  ),
  nextCheckAt: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  nextCheckReason: Type.Optional(
    Type.Union([Type.Literal("model"), Type.Literal("fallback"), Type.Literal("backoff")]),
  ),
  publication: Type.Optional(
    Type.Union([
      node({
        publishedAt: Type.Integer({ minimum: 0 }),
        followers: Type.Integer({ minimum: 0 }),
      }),
      Type.Null(),
    ]),
  ),
});
export const ProtectedAutomationListResponseSchema = node({
  automations: Type.Array(ProtectedAutomationRecordSchema),
});
export const ProtectedAutomationResponseSchema = node({
  automation: ProtectedAutomationRecordSchema,
  topicLinkError: Type.Optional(node({ code: Type.String(), message: Type.String() })),
});
export const ProtectedAutomationDeletePreviewSchema = node({
  version: Type.String({ minLength: 1, maxLength: 128 }),
  runChatCount: Type.Integer({ minimum: 0 }),
});
export const ProtectedAutomationDeleteOptionsSchema = node({
  deleteRunChats: Type.Optional(Type.Boolean()),
});
export type ProtectedAutomationDeletePreview = Static<
  typeof ProtectedAutomationDeletePreviewSchema
>;
export type ProtectedAutomationDeleteOptions = Static<
  typeof ProtectedAutomationDeleteOptionsSchema
>;
export const ProtectedAutomationRunResponseSchema = node({
  runId: id,
  status: Type.Literal("queued"),
});
export const ProtectedAutomationDraftValidationSchema = Type.Union([
  node({
    valid: Type.Literal(true),
    draft: ProtectedAutomationDraftSchema,
  }),
  node({
    valid: Type.Literal(false),
    errors: Type.Array(
      node({
        field: Type.String({ minLength: 1, maxLength: 32 }),
        code: Type.String({ minLength: 1, maxLength: 48 }),
        message: Type.String({ minLength: 1, maxLength: 160 }),
      }),
      { minItems: 1 },
    ),
  }),
]);
/** Owner-only inventory of every approved person's automations: metadata only, never content. */
const ownerAutomationCount = Type.Integer({ minimum: 0 });
export const ProtectedOwnerAutomationInventoryItemSchema = node({
  id: ProtectedAutomationIdSchema,
  person: node({
    id,
    email: Type.Union([Type.String({ minLength: 3, maxLength: 254 }), Type.Null()]),
  }),
  name: Type.String({ minLength: 1 }),
  enabled: Type.Boolean(),
  state: Type.Union([Type.Literal("active"), Type.Literal("paused")]),
  schedule: ProtectedAutomationScheduleSchema,
  model: node({ provider: ProtectedAutomationModelSchema.properties.provider, id }),
  nextCheckAt: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  lastRun: Type.Union([
    node({
      trigger: Type.Union([Type.Literal("scheduled"), Type.Literal("manual")]),
      status: Type.Union([
        Type.Literal("queued"),
        Type.Literal("running"),
        Type.Literal("succeeded"),
        Type.Literal("failed"),
        Type.Literal("skipped"),
      ]),
      scheduledAtMs: Type.Integer({ minimum: 0 }),
      queuedAtMs: Type.Integer({ minimum: 0 }),
      startedAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
      finishedAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
      errorCode: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
    }),
    Type.Null(),
  ]),
});
export const ProtectedOwnerAutomationInventoryResponseSchema = node({
  total: ownerAutomationCount,
  active: ownerAutomationCount,
  paused: ownerAutomationCount,
  items: Type.Array(ProtectedOwnerAutomationInventoryItemSchema),
  nextCursor: Type.Union([ProtectedAutomationIdSchema, Type.Null()]),
});
export type ProtectedOwnerAutomationInventoryItem = Static<
  typeof ProtectedOwnerAutomationInventoryItemSchema
>;
export type ProtectedOwnerAutomationInventoryResponse = Static<
  typeof ProtectedOwnerAutomationInventoryResponseSchema
>;
export type ProtectedAutomationCapabilities = Static<typeof ProtectedAutomationCapabilitiesSchema>;
export type ProtectedAutomationId = Static<typeof ProtectedAutomationIdSchema>;
export type ProtectedAutomationSchedule = Static<typeof ProtectedAutomationScheduleSchema>;
export type ProtectedAutomationCronCatalog = Static<typeof ProtectedAutomationCronCatalogSchema>;
export type ProtectedAutomationDraft = Static<typeof ProtectedAutomationDraftSchema>;
export type ProtectedAutomationCreateRequest = Static<
  typeof ProtectedAutomationCreateRequestSchema
>;
export type ProtectedAutomationPatchRequest = Static<typeof ProtectedAutomationPatchRequestSchema>;
export type ProtectedAutomationRecord = Static<typeof ProtectedAutomationRecordSchema>;
export type ProtectedAutomationListResponse = Static<typeof ProtectedAutomationListResponseSchema>;
export type ProtectedAutomationResponse = Static<typeof ProtectedAutomationResponseSchema>;
export type ProtectedAutomationRunResponse = Static<typeof ProtectedAutomationRunResponseSchema>;
export type ProtectedAutomationDraftValidation = Static<
  typeof ProtectedAutomationDraftValidationSchema
>;
export const isProtectedAutomationPatchRequest = (
  value: unknown,
): value is ProtectedAutomationPatchRequest =>
  Value.Check(ProtectedAutomationPatchRequestSchema, value);
