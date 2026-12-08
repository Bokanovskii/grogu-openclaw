import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  ProtectedAutomationDraftSchema,
  ProtectedAutomationIdSchema,
  ProtectedAutomationPatchRequestSchema,
} from "./protected-automation.js";
import { id, node, researchTopicShortTitle } from "./protected-fields.js";

export const protectedConversationsCapability = "automation-conversations-v1";
/** Negotiates `conversations.topicDetail`: GET /research/topics/:id and /research/outcomes/:id. */
export const protectedResearchTopicDetailCapability = "research-topic-detail-v1";
const requestId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9._-]+$" });
const topicId = Type.String({ minLength: 1, maxLength: 96, pattern: "^[a-z0-9][a-z0-9._-]*$" });
const revision = Type.String({ minLength: 1, maxLength: 16, pattern: "^[1-9]\\d*$" });

export const ProtectedConversationCapabilitiesSchema = node({
  main: Type.Boolean(),
  replies: Type.Boolean(),
  research: Type.Boolean(),
  topics: Type.Boolean(),
  outcomes: Type.Boolean(),
  close: Type.Boolean(),
  createAndStart: Type.Boolean(),
  topicDetail: Type.Optional(Type.Literal(true)),
});
export const ProtectedMainConversationSchema = node({ chatId: id });
export const ProtectedAutomationAlertSchema = node({
  automationId: ProtectedAutomationIdSchema,
  resultId: id,
  runId: id,
  topicId: Type.Optional(topicId),
  automationName: Type.Optional(Type.String()),
  topicTitle: Type.Optional(Type.String()),
  topicShortTitle: Type.Optional(researchTopicShortTitle),
  audience: Type.Union([Type.Literal("owner"), Type.Literal("follower")]),
});
export const ProtectedAutomationReplyRequestSchema = node({
  requestId,
  resultId: id,
  topicId: Type.Optional(topicId),
  destination: Type.Union([Type.Literal("main"), Type.Literal("latest"), Type.Literal("new")]),
  mainMessageId: Type.Optional(id),
});
export const ProtectedAutomationReplyContextSchema = node({
  bindingId: id,
  automationId: ProtectedAutomationIdSchema,
  resultId: id,
  topicId: Type.Optional(topicId),
});
export const ProtectedAutomationReplyResponseSchema = node({
  chatId: id,
  context: ProtectedAutomationReplyContextSchema,
  created: Type.Boolean(),
});
export const ProtectedAutomationReplyAvailabilitySchema = node({
  latestChatId: Type.Union([id, Type.Null()]),
});
export const ProtectedResearchStateSchema = node({
  automationId: ProtectedAutomationIdSchema,
  version: revision,
  enabled: Type.Boolean(),
  managed: Type.Literal("research"),
});
export const ProtectedResearchTopicSchema = node({
  id: topicId,
  title: Type.String({ minLength: 1, maxLength: 240 }),
  shortTitle: Type.Optional(researchTopicShortTitle),
  revision,
  lane: Type.Union([Type.Literal("member"), Type.Literal("isolated")]),
  status: Type.Union([Type.Literal("active"), Type.Literal("completion_pending")]),
  workState: Type.Union([
    Type.Literal("ready"),
    Type.Literal("monitoring"),
    Type.Literal("waiting"),
  ]),
  updatedAtMs: Type.Integer({ minimum: 0 }),
  lastFindingAtMs: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  lastCheckedAtMs: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  createdAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
});
export const ProtectedResearchTopicsResponseSchema = node({
  topics: Type.Array(ProtectedResearchTopicSchema, { maxItems: 50 }),
  nextCursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
});
const nullableTimestamp = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
export const PROTECTED_RESEARCH_TOPIC_HISTORY_CAPABILITY = "research-topic-history-v1";
const topicHistorySource = Type.Union([
  node({
    kind: Type.Literal("automation"),
    id: Type.String({ minLength: 1, maxLength: 128 }),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  }),
  node({
    kind: Type.Union([Type.Literal("chat"), Type.Literal("scheduled-session")]),
    id: Type.String({ minLength: 1, maxLength: 128 }),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  }),
]);
export const ProtectedResearchTopicDetailSchema = node({
  id: topicId,
  title: Type.String({ minLength: 1, maxLength: 240 }),
  shortTitle: Type.Optional(researchTopicShortTitle),
  revision,
  lane: Type.Union([Type.Literal("member"), Type.Literal("isolated")]),
  status: Type.Union([
    Type.Literal("active"),
    Type.Literal("completion_pending"),
    Type.Literal("expired"),
  ]),
  workState: Type.Union([
    Type.Literal("ready"),
    Type.Literal("monitoring"),
    Type.Literal("waiting"),
  ]),
  brief: Type.String({ maxLength: 65_536 }),
  why: Type.String({ maxLength: 1_000 }),
  notes: Type.String({ maxLength: 4_000 }),
  priority: Type.Union([Type.Literal("high"), Type.Literal("normal"), Type.Literal("low")]),
  purpose: Type.Union([Type.Literal("answer"), Type.Literal("decision"), Type.Literal("watch")]),
  completionRule: Type.Union([Type.String({ minLength: 1, maxLength: 2_000 }), Type.Null()]),
  monitoringReason: Type.String({ maxLength: 1_000 }),
  notifyBar: Type.String({ maxLength: 1_000 }),
  aliases: Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { maxItems: 32 }),
  tags: Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { maxItems: 32 }),
  origin: Type.Union([Type.Literal("owner"), Type.Literal("noticed"), Type.Literal("automation")]),
  createdAtMs: Type.Integer({ minimum: 0 }),
  updatedAtMs: Type.Integer({ minimum: 0 }),
  lastCheckedAtMs: nullableTimestamp,
  nextDueAtMs: nullableTimestamp,
  expiresAtMs: Type.Optional(nullableTimestamp),
  lastNotifiedAtMs: nullableTimestamp,
  serviceCount: Type.Integer({ minimum: 0 }),
  linkedConversationCount: Type.Integer({ minimum: 0 }),
  learnedFetchFlow: Type.Optional(Type.String({ minLength: 1, maxLength: 4_000 })),
  relatedAutomations: Type.Optional(
    Type.Array(
      node({
        id: Type.String({ minLength: 1, maxLength: 128 }),
        name: Type.String({ minLength: 1, maxLength: 160 }),
      }),
      { maxItems: 50 },
    ),
  ),
  history: Type.Optional(
    Type.Array(
      node({
        atMs: Type.Integer({ minimum: 0 }),
        source: topicHistorySource,
        text: Type.String({ minLength: 1, maxLength: 1_000 }),
      }),
      { maxItems: 8 },
    ),
  ),
});
export const ProtectedResearchTopicDetailResponseSchema = node({
  topic: ProtectedResearchTopicDetailSchema,
});
export const ProtectedTopicOutcomeFilterSchema = Type.Union([
  Type.Literal("all"),
  Type.Literal("evidence-completed"),
  Type.Literal("closed-by-member"),
]);
export const ProtectedTopicOutcomeSchema = node({
  id,
  topicId,
  title: Type.String({ minLength: 1, maxLength: 240 }),
  outcome: Type.Union([Type.Literal("evidence-completed"), Type.Literal("closed-by-member")]),
  summary: Type.String({ maxLength: 2000 }),
  completedAtMs: Type.Integer({ minimum: 0 }),
  automationId: Type.Optional(ProtectedAutomationIdSchema),
  resultId: Type.Optional(id),
  main: Type.Optional(node({ chatId: id, messageId: id })),
});
export const ProtectedTopicOutcomesResponseSchema = node({
  outcomes: Type.Array(ProtectedTopicOutcomeSchema, { maxItems: 50 }),
  nextCursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
});
export const ProtectedTopicOutcomeResponseSchema = node({
  outcome: ProtectedTopicOutcomeSchema,
});
export const ProtectedCloseTopicRequestSchema = node({
  requestId,
  expectedRevision: revision,
  lane: Type.Union([Type.Literal("member"), Type.Literal("isolated")]),
  confirm: Type.Literal(true),
});
export const ProtectedCloseTopicResponseSchema = node({
  outcome: ProtectedTopicOutcomeSchema,
});
export const ProtectedAutomationStartRequestSchema = node({
  requestId,
  draft: ProtectedAutomationDraftSchema,
  start: Type.Boolean(),
});
export const ProtectedAutomationCreationReceiptSchema = node({
  requestId,
  automationId: ProtectedAutomationIdSchema,
  status: Type.Union([
    Type.Literal("started"),
    Type.Literal("saved-not-started"),
    Type.Literal("draft"),
  ]),
  version: revision,
  enabled: Type.Boolean(),
  definition: ProtectedAutomationDraftSchema,
  nextCheckAt: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  error: Type.Optional(node({ code: Type.String(), message: Type.String() })),
});
export const ProtectedAutomationProposalSchema = Type.Union([
  node({
    id,
    kind: Type.Literal("create"),
    draft: ProtectedAutomationDraftSchema,
  }),
  node({
    id,
    kind: Type.Literal("update"),
    automationId: ProtectedAutomationIdSchema,
    expectedVersion: revision,
    draft: ProtectedAutomationDraftSchema,
    patch: ProtectedAutomationPatchRequestSchema,
  }),
]);
export type ProtectedAutomationProposal = Static<typeof ProtectedAutomationProposalSchema>;
export const ProtectedAutomationConversationEventSchema = Type.Union([
  node({
    type: Type.Literal("automation-created"),
    receipt: ProtectedAutomationCreationReceiptSchema,
  }),
  node({
    type: Type.Literal("automation-proposal"),
    receipt: ProtectedAutomationProposalSchema,
  }),
]);
export type ProtectedConversationCapabilities = Static<
  typeof ProtectedConversationCapabilitiesSchema
>;
export type ProtectedAutomationAlert = Static<typeof ProtectedAutomationAlertSchema>;
export type ProtectedAutomationReplyRequest = Static<typeof ProtectedAutomationReplyRequestSchema>;
export type ProtectedAutomationReplyContext = Static<typeof ProtectedAutomationReplyContextSchema>;
export type ProtectedAutomationReplyResponse = Static<
  typeof ProtectedAutomationReplyResponseSchema
>;
export type ProtectedAutomationReplyAvailability = Static<
  typeof ProtectedAutomationReplyAvailabilitySchema
>;
export type ProtectedResearchState = Static<typeof ProtectedResearchStateSchema>;
export type ProtectedResearchTopic = Static<typeof ProtectedResearchTopicSchema>;
export type ProtectedResearchTopicDetail = Static<typeof ProtectedResearchTopicDetailSchema>;
export type ProtectedTopicOutcome = Static<typeof ProtectedTopicOutcomeSchema>;
export type ProtectedTopicOutcomeFilter = Static<typeof ProtectedTopicOutcomeFilterSchema>;
export type ProtectedCloseTopicRequest = Static<typeof ProtectedCloseTopicRequestSchema>;
export type ProtectedAutomationStartRequest = Static<typeof ProtectedAutomationStartRequestSchema>;
export type ProtectedAutomationCreationReceipt = Static<
  typeof ProtectedAutomationCreationReceiptSchema
>;
export const isProtectedAutomationReplyRequest = (
  value: unknown,
): value is ProtectedAutomationReplyRequest =>
  Value.Check(ProtectedAutomationReplyRequestSchema, value);
export const isProtectedCloseTopicRequest = (value: unknown): value is ProtectedCloseTopicRequest =>
  Value.Check(ProtectedCloseTopicRequestSchema, value);
export const isProtectedResearchTopicDetail = (
  value: unknown,
): value is ProtectedResearchTopicDetail => Value.Check(ProtectedResearchTopicDetailSchema, value);
export const isProtectedAutomationStartRequest = (
  value: unknown,
): value is ProtectedAutomationStartRequest =>
  Value.Check(ProtectedAutomationStartRequestSchema, value);
