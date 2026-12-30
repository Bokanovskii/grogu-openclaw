import { Type, type Static, type TObject } from "typebox";
import { Value } from "typebox/value";
import { ProtectedActivitySchema } from "./protected-activity.js";
import {
  ProtectedAttachmentSchema,
  ProtectedModelAttachmentsSchema,
} from "./protected-attachments.js";
import {
  ProtectedAutomationCapabilitiesSchema,
  ProtectedAutomationIdSchema,
  ProtectedAutomationScheduleCatalogSchema,
} from "./protected-automation.js";
import { protectedMeCapabilities } from "./protected-capabilities.js";
import {
  ProtectedAutomationAlertSchema,
  ProtectedAutomationConversationEventSchema,
  ProtectedAutomationReplyContextSchema,
  ProtectedAutomationCreationReceiptSchema,
  ProtectedAutomationProposalSchema,
} from "./protected-conversations.js";
import {
  id,
  node,
  protectedAgentId,
  ProtectedThinkLevelSchema,
  ProtectedProviderSchema,
  ProtectedCredentialSchema,
  ProtectedModelContextSizesSchema,
  ProtectedModelThinkingSchema,
  ProtectedReplyPostSchema,
} from "./protected-fields.js";
import { ProtectedFileEventSchema, ProtectedFileReferenceSchema } from "./protected-files.js";
import {
  ProtectedAnsweringModelSchema,
  ProtectedDelegatedModelCatalogFields,
  ProtectedModelFallbackReasonSchema,
  ProtectedModelAccountGrantPartySchema,
} from "./protected-model-accounts.js";
import {
  ProtectedSharedChatModelSchema,
  ProtectedSharedCopilotModelRefSchema,
} from "./protected-model-defaults.js";
import {
  ProtectedLatestTurnIssueSchema,
  ProtectedTurnDiagnosticsSchema,
} from "./protected-turn-diagnostics.js";
import {
  ProtectedTurnErrorEventSchema,
  ProtectedTurnProgressEventSchema,
  ProtectedWidgetDraftEventSchema,
} from "./protected-turn-events.js";

export * from "./protected-access-invites.js";
export * from "./protected-activity.js";
export * from "./protected-automation.js";
export * from "./protected-conversations.js";
export * from "./protected-files.js";
export * from "./protected-attachments.js";
export {
  ProtectedErrorSchema,
  ProtectedTurnProgressEventSchema,
  type ProtectedTurnProgressEvent,
} from "./protected-turn-events.js";
export * from "./protected-scripts.js";
export {
  ProtectedThinkLevelSchema,
  ProtectedProviderSchema,
  ProtectedCredentialSchema,
  ProtectedServiceStatusSchema,
  type ProtectedServiceStatus,
  isProtectedServiceStatus,
  ProtectedSteerSchema,
  isProtectedSteer,
  ProtectedReplyPostSchema,
  type ProtectedReplyPost,
  ProtectedAgentSelectionSchema,
  type ProtectedAgentSelection,
  isProtectedAgentSelection,
  ProtectedRenewSchema,
  isProtectedRenew,
  ProtectedReportSubmissionSchema,
  protectedSendFailureCodes,
  isProtectedSendFailureEvent,
  type ProtectedReportClientFailure,
  type ProtectedReportSubmission,
  isProtectedReportSubmission,
} from "./protected-fields.js";
export * from "./protected-turn-diagnostics.js";
export * from "./protected-model-accounts.js";
export * from "./protected-model-defaults.js";
export * from "./protected-push.js";
export {
  ProtectedPersonalConnectionsStatusSchema,
  isProtectedPersonalConnectionsStatus,
  type ProtectedPersonalConnectionsStatus,
  ProtectedPersonalConnectionsStatusV2Schema,
  isProtectedPersonalConnectionsStatusV2,
  type ProtectedPersonalConnectionsStatusV2,
} from "./protected-capabilities.js";
export * from "./protected-personal-connection-read.js";

export {
  ProtectedMemoryNoteSchema,
  ProtectedMemoryListResponseSchema,
  ProtectedMemoryReadResponseSchema,
  type ProtectedMemoryNote,
  type ProtectedMemoryListResponse,
  type ProtectedMemoryReadResponse,
} from "./protected-memory.js";

export const ProtectedAgentToolSchema = Type.Union([
  Type.Literal("web_search"),
  Type.Literal("web_fetch"),
  Type.Literal("show_widget"),
  Type.Literal("sessions_list"),
  Type.Literal("sessions_history"),
  Type.Literal("sessions_send"),
]);
export const ProtectedAgentSchema = node({
  id: protectedAgentId,
  name: Type.String({ minLength: 1, maxLength: 80 }),
  description: Type.String({ minLength: 1, maxLength: 240 }),
  tools: Type.Array(ProtectedAgentToolSchema),
});
export const ProtectedAgentCatalogSchema = node({
  defaultAgentId: protectedAgentId,
  agents: Type.Array(ProtectedAgentSchema),
});
// agents-v1 shapes are sent only to requests that list that capability; the legacy shapes above stay exact.
export const ProtectedAgentSkillSchema = node({
  id: protectedAgentId,
  name: Type.String({ minLength: 1, maxLength: 80 }),
  description: Type.String({ minLength: 1, maxLength: 240 }),
});
export const ProtectedAgentPresentationSchema = node({
  icon: Type.String({ pattern: "^[a-z][a-z0-9-]{0,47}$" }),
  reasoningIndicator: Type.Union([Type.Literal("grogu-eater"), Type.Literal("standard")]),
  widgetWidth: Type.Union([Type.Literal("standard"), Type.Literal("wide")]),
});
export const ProtectedAgentV1Schema = node({
  ...ProtectedAgentSchema.properties,
  tools: Type.Array(Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$" }), { uniqueItems: true }),
  selectable: Type.Boolean(),
  examplePrompts: Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { maxItems: 4 }),
  skills: Type.Array(ProtectedAgentSkillSchema, { maxItems: 8 }),
  presentation: ProtectedAgentPresentationSchema,
});
export const ProtectedAgentCatalogV1Schema = node({
  defaultAgentId: protectedAgentId,
  agents: Type.Array(ProtectedAgentV1Schema),
});
export const PROTECTED_TURN_TEXT_LIMIT = 16_000;
export const ProtectedTurnRequestSchema = node({
  account: Type.Optional(Type.Literal("server")),
  accountGrantId: Type.Optional(id),
  text: Type.String({ maxLength: PROTECTED_TURN_TEXT_LIMIT }),
  timeZone: Type.Optional(
    Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z][A-Za-z0-9_+/-]*$" }),
  ),
  requestId: Type.Optional(ProtectedAutomationIdSchema),
  model: Type.Optional(id),
  provider: ProtectedProviderSchema,
  credential: Type.Optional(ProtectedCredentialSchema),
  thinking: Type.Optional(ProtectedThinkLevelSchema),
  contextSize: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  replyTo: Type.Optional(ProtectedReplyPostSchema),
});
export const ProtectedSourceSchema = node({ title: Type.String(), url: Type.String() });
export const ProtectedWidgetSchema = node({
  id,
  title: Type.String(),
  // The earlier widget of the same artifact in this chat (same title), when there is one.
  replaces: Type.Optional(id),
});
const protectedChatModelRef = node({
  provider: Type.String({ minLength: 1 }),
  id: Type.String({ minLength: 1 }),
});
const protectedSharedChatModel = Type.Union([ProtectedSharedCopilotModelRefSchema, Type.Null()]);
export const ProtectedChatModelFallbackSettingsSchema = node({
  enabled: Type.Boolean(),
  replacementModel: protectedSharedChatModel,
});
export const ProtectedChatModelFallbackStatusSchema = node({
  ...ProtectedChatModelFallbackSettingsSchema.properties,
  replacementModel: Type.Union([
    node({
      ...ProtectedSharedCopilotModelRefSchema.properties,
      label: Type.Optional(Type.String({ minLength: 1 })),
    }),
    Type.Null(),
  ]),
  defaultModel: Type.Optional(Type.Union([ProtectedSharedChatModelSchema, Type.Null()])),
  sparkyHealth: Type.Union([Type.Literal("unknown"), Type.Literal("up"), Type.Literal("down")]),
});
export type ProtectedChatModelFallbackStatus = Static<
  typeof ProtectedChatModelFallbackStatusSchema
>;
const protectedChatModelFallback = node({
  requestedModel: protectedChatModelRef,
  effectiveModel: node({
    ...protectedChatModelRef.properties,
    label: Type.Optional(Type.String({ minLength: 1 })),
  }),
  reason: Type.Literal("sparky_unavailable"),
});
const turnEventSequence = Type.Optional(
  Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
type SequencedEvents<T extends TObject[]> = {
  [K in keyof T]: TObject<T[K]["properties"] & { seq: typeof turnEventSequence }>;
};
function sequencedEvents<T extends TObject[]>(...events: T): SequencedEvents<T> {
  // Map preserves the variant order and length, which TypeBox's static union needs.
  return events.map((event) =>
    node({ ...event.properties, seq: turnEventSequence }),
  ) as SequencedEvents<T>;
}
const turnEventVariants = [
  ProtectedFileEventSchema,
  ...ProtectedAutomationConversationEventSchema.anyOf,
  node({
    type: Type.Literal("start"),
    runId: id,
    requestId: Type.Optional(id),
    chatId: Type.Optional(id),
  }),
  node({ type: Type.Literal("delta"), text: Type.String() }),
  node({ type: Type.Literal("answer-ready") }),
  node({ type: Type.Literal("answer-reset") }),
  node({ type: Type.Literal("reasoning"), text: Type.String() }),
  node({ type: Type.Literal("activity"), ...ProtectedActivitySchema.properties }),
  node({ type: Type.Literal("sources"), sources: Type.Array(ProtectedSourceSchema) }),
  node({ type: Type.Literal("widget"), ...ProtectedWidgetSchema.properties }),
  node({
    type: Type.Literal("usage"),
    contextTokens: Type.Integer({ minimum: 0 }),
    inputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    outputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    contextSize: Type.Optional(Type.Integer({ minimum: 1 })),
  }),
  ProtectedWidgetDraftEventSchema,
  ...ProtectedTurnProgressEventSchema.anyOf,
  node({
    type: Type.Literal("done"),
    chatVersion: Type.String(),
    replyMessageId: Type.Optional(id),
    takenSteeringIds: Type.Optional(Type.Array(Type.String(), { maxItems: 16 })),
    stopped: Type.Optional(Type.Literal(true)),
    // Saved times of this turn's user message and reply, matching createdAt on a later chat read.
    userCreatedAt: Type.Optional(Type.Integer({ minimum: 0 })),
    createdAt: Type.Optional(Type.Integer({ minimum: 0 })),
    answeringModel: Type.Optional(ProtectedAnsweringModelSchema),
    fallbackReason: Type.Optional(ProtectedModelFallbackReasonSchema),
    modelFallback: Type.Optional(protectedChatModelFallback),
    diagnostics: Type.Optional(ProtectedTurnDiagnosticsSchema),
  }),
  ...ProtectedTurnErrorEventSchema.anyOf,
] as const;
export const ProtectedTurnEventSchema = Type.Union(sequencedEvents(...turnEventVariants));
export const ProtectedMessageSchema = node({
  answeringModel: Type.Optional(ProtectedAnsweringModelSchema),
  fallbackReason: Type.Optional(ProtectedModelFallbackReasonSchema),
  modelFallback: Type.Optional(protectedChatModelFallback),
  requestedModel: Type.Optional(ProtectedAnsweringModelSchema),
  id,
  role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
  text: Type.String(),
  // Epoch ms when the message was written; older stored messages have none.
  createdAt: Type.Optional(Type.Integer({ minimum: 0 })),
  requestId: Type.Optional(id),
  replyToPostId: Type.Optional(id),
  attachments: Type.Optional(Type.Array(ProtectedAttachmentSchema)),
  agentId: Type.Optional(protectedAgentId),
  runId: Type.Optional(id),
  reasoning: Type.Optional(Type.String()),
  activity: Type.Optional(Type.Array(ProtectedActivitySchema)),
  activityOrder: Type.Optional(
    Type.Array(node({ activityId: id, reasoningOffset: Type.Integer({ minimum: 0 }) }), {
      maxItems: 128,
    }),
  ),
  durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  sources: Type.Optional(Type.Array(ProtectedSourceSchema)),
  widgets: Type.Optional(Type.Array(ProtectedWidgetSchema)),
  files: Type.Optional(Type.Array(ProtectedFileReferenceSchema)),
  status: Type.Optional(
    Type.Union([Type.Literal("complete"), Type.Literal("interrupted"), Type.Literal("failed")]),
  ),
  // Set on a parent-chat message a member sent back from a side chat.
  sideNote: Type.Optional(node({ chatId: id, title: Type.String() })),
  automationAlert: Type.Optional(ProtectedAutomationAlertSchema),
  postSource: Type.Optional(
    Type.Union([
      node({ kind: Type.Literal("chat"), chatId: id, title: Type.String() }),
      node({
        kind: Type.Literal("automation"),
        automationId: ProtectedAutomationIdSchema,
        runId: id,
        name: Type.Optional(Type.String()),
      }),
    ]),
  ),
  automationCreated: Type.Optional(ProtectedAutomationCreationReceiptSchema),
  automationProposal: Type.Optional(ProtectedAutomationProposalSchema),
});
export const ProtectedChatSummarySchema = node({
  id,
  title: Type.String(),
  version: Type.String(),
  updatedAt: Type.Number(),
  selectedAgentId: Type.Optional(protectedAgentId),
  activeRun: Type.Optional(node({ id })),
  automationRun: Type.Optional(node({ automationId: ProtectedAutomationIdSchema })),
  authoring: Type.Optional(
    node({
      kind: Type.Literal("automation"),
      automationId: Type.Optional(ProtectedAutomationIdSchema),
    }),
  ),
  main: Type.Optional(Type.Literal(true)),
  automationReply: Type.Optional(ProtectedAutomationReplyContextSchema),
  side: Type.Optional(
    node({
      parentId: id,
      forkedAt: node({ messageId: id, messageCount: Type.Integer({ minimum: 0 }) }),
    }),
  ),
});
export const ProtectedChatSchema = node({
  ...ProtectedChatSummarySchema.properties,
  messages: Type.Array(ProtectedMessageSchema),
});
export const ProtectedAgentSelectionResponseSchema = node({ chat: ProtectedChatSchema });
export const ProtectedModelSchema = node({
  ...ProtectedDelegatedModelCatalogFields,
  accountGrantId: Type.Optional(id),
  grantor: Type.Optional(ProtectedModelAccountGrantPartySchema),
  provider: ProtectedProviderSchema,
  id,
  label: Type.String(),
  attachments: Type.Optional(ProtectedModelAttachmentsSchema),
  vendor: Type.Optional(Type.String()),
  contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
  contextSizes: Type.Optional(ProtectedModelContextSizesSchema),
  thinking: Type.Optional(ProtectedModelThinkingSchema),
});
export const ProtectedModelsSchema = node({ models: Type.Array(ProtectedModelSchema) });
export const ProtectedProfileIconSchema = Type.Union([
  node({ kind: Type.Literal("emoji"), emoji: Type.String({ minLength: 1, maxLength: 32 }) }),
  node({
    kind: Type.Literal("image"),
    url: Type.String({
      pattern: "^/api/protected/v1/people/[A-Za-z0-9_.:%-]+/icon\\?v=[A-Za-z0-9_-]{1,128}$",
    }),
  }),
]);
const profileIconField = Type.Union([ProtectedProfileIconSchema, Type.Null()]);
const profileSetupFields = { setupRequired: Type.Boolean(), icon: profileIconField };
export const ProtectedMeSchema = node({
  user: node({ id, displayName: Type.String(), ...profileSetupFields }),
  disclosure: Type.String(),
  models: Type.Array(ProtectedModelSchema),
  capabilities: protectedMeCapabilities,
});
const protectedAutomationCatalogFields = {
  capabilities: node({
    automations: ProtectedAutomationCapabilitiesSchema,
  }),
  defaultAgentId: protectedAgentId,
  agents: Type.Array(ProtectedAgentSchema),
  models: Type.Array(ProtectedModelSchema, { minItems: 1 }),
  schedule: ProtectedAutomationScheduleCatalogSchema,
  limits: node({
    definitionBytes: Type.Integer({ minimum: 1 }),
    nameCodeUnits: Type.Integer({ minimum: 1 }),
    instructionsBytes: Type.Integer({ minimum: 1 }),
    whenToNotifyBytes: Type.Integer({ minimum: 1 }),
    doneWhenCodeUnits: Type.Integer({ minimum: 1 }),
  }),
};
export const ProtectedAutomationCatalogSchema = node(protectedAutomationCatalogFields);
export const ProtectedAutomationCatalogV1Schema = node({
  ...protectedAutomationCatalogFields,
  agents: Type.Array(ProtectedAgentV1Schema),
});
export const ProtectedAccountNameSchema = node({
  displayName: Type.String({ minLength: 1, maxLength: 40 }),
});
export const ProtectedDirectorySettingsSchema = node({
  description: Type.String({ maxLength: 140 }),
  hidden: Type.Boolean(),
});
const protectedAccountUser = node({
  id,
  // Empty only while the account still needs first-time setup.
  displayName: Type.String({ maxLength: 40 }),
  ...profileSetupFields,
});
export const ProtectedAccountSchema = node({
  user: protectedAccountUser,
  directory: ProtectedDirectorySettingsSchema,
});
export const ProtectedAccountNameResponseSchema = node({ user: protectedAccountUser });
export const ProtectedAccountIconSchema = node({
  icon: Type.Union([
    node({ kind: Type.Literal("emoji"), emoji: Type.String({ minLength: 1, maxLength: 32 }) }),
    Type.Null(),
  ]),
});
export const ProtectedAccountIconResponseSchema = node({ icon: profileIconField });
export const ProtectedDirectorySettingsResponseSchema = node({
  directory: ProtectedDirectorySettingsSchema,
});
export const ProtectedPeopleSchema = node({
  people: Type.Array(
    node({
      id,
      ...ProtectedAccountNameSchema.properties,
      description: Type.String({ maxLength: 140 }),
      icon: profileIconField,
    }),
  ),
  nextCursor: Type.Union([id, Type.Null()]),
});
export const ProtectedAccessRequestStatusSchema = Type.Union([
  Type.Literal("open"),
  Type.Literal("approving"),
  Type.Literal("approved"),
  Type.Literal("denied"),
  Type.Literal("removed"),
  Type.Literal("withdrawn"),
]);
export const ProtectedPublicAccessRequestSchema = node({
  id,
  email: Type.String({ minLength: 3, maxLength: 254 }),
  name: Type.String({ maxLength: 80 }),
  note: Type.String({ maxLength: 1000 }),
  status: ProtectedAccessRequestStatusSchema,
  createdAt: Type.Integer(),
  updatedAt: Type.Integer(),
});
export const ProtectedAccessRequestSubmitSchema = node({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  name: Type.String({ minLength: 1, maxLength: 80 }),
  note: Type.String({ maxLength: 1000 }),
});
export const ProtectedAccessRequestEditSchema = node({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  note: Type.String({ maxLength: 1000 }),
});
export const ProtectedAccessRequestReceiptResultSchema = node({
  accepted: Type.Literal(true),
});
export const ProtectedAccessRequestEditResponseSchema = node({
  request: node({
    id,
    status: ProtectedAccessRequestStatusSchema,
  }),
});
export const ProtectedAccessRequestStatusResponseSchema = node({
  request: Type.Union([ProtectedPublicAccessRequestSchema, Type.Null()]),
});
export const ProtectedAdminRequestSchema = node({
  ...ProtectedPublicAccessRequestSchema.properties,
  policyState: Type.Optional(
    Type.Union([
      Type.Literal("pending"),
      Type.Literal("synced"),
      Type.Literal("failed"),
      Type.Literal("unknown"),
    ]),
  ),
});
export const ProtectedAdminRequestsResponseSchema = node({
  requests: Type.Array(ProtectedAdminRequestSchema),
  policyBlocked: Type.Boolean(),
  blockedPersonId: Type.Optional(id),
});
export const ProtectedAdminPolicyRetryResponseSchema = node({ queued: Type.Literal(true) });
export const ProtectedAdminPersonSchema = node({
  id,
  email: Type.Union([Type.String({ minLength: 3, maxLength: 254 }), Type.Null()]),
  issuer: Type.String({ minLength: 1 }),
  subject: Type.Optional(id),
  profileId: Type.Optional(id),
  lastActiveAt: Type.Optional(Type.Integer({ minimum: 0 })),
  status: Type.Union([Type.Literal("approved"), Type.Literal("removed")]),
  automationCounts: Type.Optional(
    Type.Union([
      node({
        total: Type.Integer({ minimum: 0 }),
        active: Type.Integer({ minimum: 0 }),
        paused: Type.Integer({ minimum: 0 }),
      }),
      Type.Null(),
    ]),
  ),
  revision: Type.Integer({ minimum: 1 }),
  policyState: Type.Optional(
    Type.Union([
      Type.Literal("pending"),
      Type.Literal("synced"),
      Type.Literal("failed"),
      Type.Literal("unknown"),
    ]),
  ),
});
export const ProtectedAdminPeopleResponseSchema = node({
  people: Type.Array(ProtectedAdminPersonSchema),
});
export const ProtectedDailyUsageSchema = node({
  day: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  messages: Type.Integer({ minimum: 0 }),
  tokens: Type.Integer({ minimum: 0 }),
  models: Type.Array(Type.String()),
  errors: Type.Integer({ minimum: 0 }),
  missingUsage: Type.Integer({ minimum: 0 }),
  missingMessages: Type.Integer({ minimum: 0 }),
});
export const ProtectedAdminUsageResponseSchema = node({
  daily: Type.Array(ProtectedDailyUsageSchema),
  chatCount: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  approximateStorageBytes: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  lastActiveAt: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  lastChatActivityAt: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
});
export const ProtectedOwnerActionResponseSchema = node({
  request: ProtectedPublicAccessRequestSchema,
  policy: Type.Optional(Type.Literal("sync_pending")),
});
export const ProtectedAdminPersonRemovalResponseSchema = node({
  person: ProtectedAdminPersonSchema,
  policy: Type.Union([Type.Literal("removal_pending"), Type.Literal("identity_unavailable")]),
});
export const ProtectedDevicePromptSchema = node({
  id,
  verificationUrl: Type.String(),
  userCode: Type.String(),
  intervalMs: Type.Integer(),
  expiresAt: Type.Integer(),
});
export const ProtectedDevicePollSchema = Type.Union([
  node({ status: Type.Literal("pending") }),
  node({ status: Type.Literal("authorized"), credential: ProtectedCredentialSchema }),
]);
export const ProtectedChatsSchema = node({ chats: Type.Array(ProtectedChatSummarySchema) });
export const ProtectedChatStorageSchema = node({
  limitBytes: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  usedBytes: Type.Integer({ minimum: 0 }),
  chats: Type.Array(
    node({
      id,
      title: Type.String(),
      updatedAt: Type.Number(),
      version: Type.String(),
      approximateBytes: Type.Integer({ minimum: 0 }),
    }),
  ),
});
export const ProtectedExportSchema = node({ chats: Type.Array(ProtectedChatSchema) });
export const ProtectedChatResponseSchema = node({
  chat: ProtectedChatSchema,
  mainHistoryIssue: Type.Optional(
    node({
      code: Type.Literal("main_history_migration"),
      message: Type.String(),
    }),
  ),
  // Sent on owned chat reads for latest-turn-issue-v1 clients.
  latestTurnIssue: Type.Optional(Type.Union([ProtectedLatestTurnIssueSchema, Type.Null()])),
  // Sent only to chat-pages-v1 clients that asked for a page; `start` indexes the chat's messages.
  page: Type.Optional(
    node({
      start: Type.Integer({ minimum: 0 }),
      total: Type.Integer({ minimum: 0 }),
      // The requested anchor message is gone, so this is the newest page instead.
      reset: Type.Optional(Type.Literal(true)),
    }),
  ),
  usage: Type.Optional(
    node({
      contextTokens: Type.Integer({ minimum: 0 }),
      inputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
      outputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
      contextSize: Type.Optional(Type.Integer({ minimum: 1 })),
      provider: ProtectedProviderSchema,
      model: id,
    }),
  ),
  // A reply that this signed-in session started and that is still running on the server.
  activeRun: Type.Optional(node({ id })),
  // The signed-in session's title work overlaps this owned chat read.
  titleWork: Type.Optional(Type.Literal(true)),
});
export const ProtectedCreateChatSchema = node({
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  selectedAgentId: Type.Optional(protectedAgentId),
});
export const ProtectedFirstTurnRequestSchema = node({
  ...ProtectedTurnRequestSchema.properties,
  ...ProtectedCreateChatSchema.properties,
  requestId: ProtectedAutomationIdSchema,
  setup: Type.Optional(Type.Literal("automation")),
});
export type ProtectedFirstTurnRequest = Static<typeof ProtectedFirstTurnRequestSchema>;
export const isProtectedFirstTurnRequest = (value: unknown): value is ProtectedFirstTurnRequest =>
  Value.Check(ProtectedFirstTurnRequestSchema, value);
export const ProtectedCreateSideChatSchema = node({
  requestId: ProtectedAutomationIdSchema,
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  selectedAgentId: Type.Optional(protectedAgentId),
});
export const ProtectedCreateSideChatResponseSchema = node({ chat: ProtectedChatSummarySchema });
export const ProtectedReturnSideChatSchema = node({
  requestId: ProtectedAutomationIdSchema,
  messageIds: Type.Array(id, { minItems: 1, maxItems: 3 }),
  note: Type.Optional(Type.String({ maxLength: 500 })),
});
export const ProtectedReturnSideChatResponseSchema = node({
  parent: node({ id, version: Type.String() }),
  message: ProtectedMessageSchema,
});
export const ProtectedDeleteChatResponseSchema = node({ deletedSideChats: Type.Array(id) });
export const ProtectedSteerResultSchema = node({ queued: Type.Literal(true) });
export const ProtectedStopResultSchema = node({ stopped: Type.Literal(true) });
export const ProtectedWidgetResponseSchema = node({
  id,
  title: Type.String(),
  html: Type.String(),
  version: id,
});
export const ProtectedFilesSchema = node({
  files: Type.Array(node({ id, name: Type.String(), size: Type.Integer({ minimum: 0 }) })),
});
export type ProtectedCredential = Static<typeof ProtectedCredentialSchema>;
export type ProtectedAgentTool = Static<typeof ProtectedAgentToolSchema>;
export type ProtectedAgent = Static<typeof ProtectedAgentSchema>;
export type ProtectedAgentSkill = Static<typeof ProtectedAgentSkillSchema>;
export type ProtectedAgentPresentation = Static<typeof ProtectedAgentPresentationSchema>;
export type ProtectedAgentV1 = Static<typeof ProtectedAgentV1Schema>;
export type ProtectedAgentCatalogV1 = Static<typeof ProtectedAgentCatalogV1Schema>;
export type ProtectedAgentCatalogDto = Static<typeof ProtectedAgentCatalogSchema>;
export type ProtectedAgentSelectionResponse = Static<typeof ProtectedAgentSelectionResponseSchema>;
export type ProtectedTurnEvent = Static<typeof ProtectedTurnEventSchema>;
export type ProtectedTurnRequest = Static<typeof ProtectedTurnRequestSchema>;
export type ProtectedChat = Static<typeof ProtectedChatSchema>;
export type ProtectedChatSummary = Static<typeof ProtectedChatSummarySchema>;
export type ProtectedCreateSideChatResponse = Static<typeof ProtectedCreateSideChatResponseSchema>;
export type ProtectedReturnSideChatResponse = Static<typeof ProtectedReturnSideChatResponseSchema>;
export type ProtectedDeleteChatResponse = Static<typeof ProtectedDeleteChatResponseSchema>;
export type ProtectedChatStorage = Static<typeof ProtectedChatStorageSchema>;
export type ProtectedMessage = Static<typeof ProtectedMessageSchema>;
export type ProtectedModel = Static<typeof ProtectedModelSchema>;
export type ProtectedMe = Static<typeof ProtectedMeSchema>;
export type ProtectedAutomationCatalog = Static<typeof ProtectedAutomationCatalogSchema>;
export type ProtectedAutomationCatalogV1 = Static<typeof ProtectedAutomationCatalogV1Schema>;
export type ProtectedAccount = Static<typeof ProtectedAccountSchema>;
export type ProtectedAccountName = Static<typeof ProtectedAccountNameSchema>;
export type ProtectedProfileIcon = Static<typeof ProtectedProfileIconSchema>;
export type ProtectedAccountIcon = Static<typeof ProtectedAccountIconSchema>;
export type ProtectedAccountIconResponse = Static<typeof ProtectedAccountIconResponseSchema>;
export type ProtectedAccountNameResponse = Static<typeof ProtectedAccountNameResponseSchema>;
export type ProtectedDirectorySettings = Static<typeof ProtectedDirectorySettingsSchema>;
export type ProtectedDirectorySettingsResponse = Static<
  typeof ProtectedDirectorySettingsResponseSchema
>;
export type ProtectedPeople = Static<typeof ProtectedPeopleSchema>;
export type ProtectedAccessRequestStatus = Static<typeof ProtectedAccessRequestStatusSchema>;
export type ProtectedPublicAccessRequest = Static<typeof ProtectedPublicAccessRequestSchema>;
export type ProtectedAccessRequestSubmit = Static<typeof ProtectedAccessRequestSubmitSchema>;
export type ProtectedAccessRequestEdit = Static<typeof ProtectedAccessRequestEditSchema>;
export type ProtectedAccessRequestReceiptResult = Static<
  typeof ProtectedAccessRequestReceiptResultSchema
>;
export type ProtectedAccessRequestEditResponse = Static<
  typeof ProtectedAccessRequestEditResponseSchema
>;
export type ProtectedAccessRequestStatusResponse = Static<
  typeof ProtectedAccessRequestStatusResponseSchema
>;
export type ProtectedAdminRequest = Static<typeof ProtectedAdminRequestSchema>;
export type ProtectedAdminRequestsResponse = Static<typeof ProtectedAdminRequestsResponseSchema>;
export type ProtectedAdminPolicyRetryResponse = Static<
  typeof ProtectedAdminPolicyRetryResponseSchema
>;
export type ProtectedAdminPerson = Static<typeof ProtectedAdminPersonSchema>;
export type ProtectedAdminPeopleResponse = Static<typeof ProtectedAdminPeopleResponseSchema>;
export type ProtectedDailyUsage = Static<typeof ProtectedDailyUsageSchema>;
export type ProtectedAdminUsageResponse = Static<typeof ProtectedAdminUsageResponseSchema>;
export type ProtectedOwnerActionResponse = Static<typeof ProtectedOwnerActionResponseSchema>;
export type ProtectedAdminPersonRemovalResponse = Static<
  typeof ProtectedAdminPersonRemovalResponseSchema
>;
export type ProtectedChatResponse = Static<typeof ProtectedChatResponseSchema>;
export type ProtectedDevicePrompt = Static<typeof ProtectedDevicePromptSchema>;
export type ProtectedDevicePoll = Static<typeof ProtectedDevicePollSchema>;
export const isProtectedTurnRequest = (value: unknown): value is ProtectedTurnRequest =>
  Value.Check(ProtectedTurnRequestSchema, value);
export const isProtectedCreateChat = (
  value: unknown,
): value is Static<typeof ProtectedCreateChatSchema> =>
  Value.Check(ProtectedCreateChatSchema, value);
export const isProtectedCreateSideChat = (
  value: unknown,
): value is Static<typeof ProtectedCreateSideChatSchema> =>
  Value.Check(ProtectedCreateSideChatSchema, value);
export const isProtectedReturnSideChat = (
  value: unknown,
): value is Static<typeof ProtectedReturnSideChatSchema> =>
  Value.Check(ProtectedReturnSideChatSchema, value);
export const isProtectedAccountName = (value: unknown): value is ProtectedAccountName =>
  Value.Check(ProtectedAccountNameSchema, value);
export const isProtectedDirectorySettings = (
  value: unknown,
): value is Static<typeof ProtectedDirectorySettingsSchema> =>
  Value.Check(ProtectedDirectorySettingsSchema, value);
export const isProtectedAccountIcon = (value: unknown): value is ProtectedAccountIcon =>
  Value.Check(ProtectedAccountIconSchema, value);
