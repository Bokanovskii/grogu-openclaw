import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedAttachmentPolicySchema } from "./protected-attachments.js";
import { ProtectedConversationCapabilitiesSchema } from "./protected-conversations.js";
import { id, node } from "./protected-fields.js";
import { ProtectedServerModelAccountCapabilitiesSchema } from "./protected-model-accounts.js";

export const protectedMeCapabilities = node({
  modelAccounts: Type.Optional(ProtectedServerModelAccountCapabilitiesSchema),
  modelDefaults: Type.Optional(Type.Literal(true)),
  copilotConnect: Type.Boolean(),
  openaiConnect: Type.Boolean(),
  admin: Type.Boolean(),
  accessInvites: Type.Optional(Type.Literal(true)),
  feedback: Type.Optional(Type.Boolean()),
  telemetry: Type.Optional(Type.Boolean()),
  ownerUsageV2: Type.Optional(Type.Literal(true)),
  reportRecordRetention: Type.Optional(Type.Literal("no_expiry")),
  reportEvidenceRetentionDays: Type.Optional(Type.Integer({ minimum: 1 })),
  reportChat: Type.Optional(Type.Boolean()),
  memory: Type.Optional(node({ review: Type.Boolean(), delete: Type.Optional(Type.Boolean()) })),
  sharing: Type.Optional(Type.Boolean()),
  sideChats: Type.Optional(Type.Boolean()),
  firstTurn: Type.Optional(Type.Boolean()),
  files: Type.Optional(Type.Boolean()),
  artifactRetention: Type.Optional(Type.Boolean()),
  specialistRetry: Type.Optional(Type.Boolean()),
  personalConnectionsStatus: Type.Optional(Type.Literal(true)),
  personalConnectionReadApproval: Type.Optional(Type.Literal(true)),
  conversations: Type.Optional(ProtectedConversationCapabilitiesSchema),
  attachments: Type.Optional(ProtectedAttachmentPolicySchema),
  scripts: Type.Optional(
    node({
      available: Type.Boolean(),
      reason: Type.Union([
        Type.Literal("disabled"),
        Type.Literal("unavailable"),
        Type.Literal("ready"),
      ]),
    }),
  ),
});

export const PROTECTED_PERSONAL_CONNECTIONS_STATUS_CAPABILITY = "personal-connections-status-v1";
export const PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY =
  "personal-connection-read-approval-v1";
export const PROTECTED_CHAT_TITLE_WORK_CAPABILITY = "chat-title-work-v1";

export const ProtectedPersonalConnectionsStatusSchema = node({
  connections: Type.Array(
    node({
      id,
      kind: Type.Union([Type.Literal("seaglass"), Type.Literal("calendar"), Type.Literal("gmail")]),
      state: Type.Union([
        Type.Literal("connected"),
        Type.Literal("unavailable"),
        Type.Literal("reauthorization_required"),
      ]),
    }),
  ),
});
export type ProtectedPersonalConnectionsStatus = Static<
  typeof ProtectedPersonalConnectionsStatusSchema
>;
export const isProtectedPersonalConnectionsStatus = (
  value: unknown,
): value is ProtectedPersonalConnectionsStatus =>
  Value.Check(ProtectedPersonalConnectionsStatusSchema, value);

export const ProtectedPersonalConnectionReadSchema = node({
  connectionId: id,
  tool: id,
  arguments: Type.Record(Type.String(), Type.Unknown()),
});
export type ProtectedPersonalConnectionRead = Static<typeof ProtectedPersonalConnectionReadSchema>;

export const ProtectedPersonalConnectionReadApprovalSchema = node({
  id,
  expiresAt: Type.Integer({ minimum: 0 }),
  provider: Type.Union([Type.Literal("seaglass"), Type.Literal("calendar")]),
  operation: ProtectedPersonalConnectionReadSchema,
});
export type ProtectedPersonalConnectionReadApproval = Static<
  typeof ProtectedPersonalConnectionReadApprovalSchema
>;

export const ProtectedPersonalConnectionReadAnswerSchema = node({
  id,
  decision: Type.Union([Type.Literal("allow_once"), Type.Literal("deny")]),
});
export type ProtectedPersonalConnectionReadAnswer = Static<
  typeof ProtectedPersonalConnectionReadAnswerSchema
>;
export const isProtectedPersonalConnectionRead = (
  value: unknown,
): value is ProtectedPersonalConnectionRead =>
  Value.Check(ProtectedPersonalConnectionReadSchema, value);
export const isProtectedPersonalConnectionReadAnswer = (
  value: unknown,
): value is ProtectedPersonalConnectionReadAnswer =>
  Value.Check(ProtectedPersonalConnectionReadAnswerSchema, value);
