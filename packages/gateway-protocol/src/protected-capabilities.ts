import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedAttachmentPolicySchema } from "./protected-attachments.js";
import { ProtectedConversationCapabilitiesSchema } from "./protected-conversations.js";
import { id, node } from "./protected-fields.js";
import { ProtectedServerModelAccountCapabilitiesSchema } from "./protected-model-accounts.js";
import { ProtectedPersonalConnectionsSettingsSchema } from "./protected-personal-connection-read.js";

export const protectedMeCapabilities = node({
  modelAccounts: Type.Optional(ProtectedServerModelAccountCapabilitiesSchema),
  modelDefaults: Type.Optional(Type.Literal(true)),
  copilotConnect: Type.Boolean(),
  openaiConnect: Type.Boolean(),
  admin: Type.Boolean(),
  accessInvites: Type.Optional(Type.Literal(true)),
  push: Type.Optional(Type.Literal(true)),
  pushStatus: Type.Optional(Type.Literal(true)),
  ownerPushTest: Type.Optional(Type.Literal(true)),
  feedback: Type.Optional(Type.Boolean()),
  telemetry: Type.Optional(Type.Boolean()),
  ownerUsageV2: Type.Optional(Type.Literal(true)),
  ownerAutomationUsage: Type.Optional(Type.Literal(true)),
  ownerAutomationInventory: Type.Optional(Type.Literal(true)),
  ownerAutomationInventoryByPerson: Type.Optional(Type.Literal(true)),
  memory: Type.Optional(node({ review: Type.Boolean(), delete: Type.Optional(Type.Boolean()) })),
  sharing: Type.Optional(Type.Boolean()),
  sideChats: Type.Optional(Type.Boolean()),
  firstTurn: Type.Optional(Type.Boolean()),
  chatWarm: Type.Optional(Type.Literal(true)),
  chatSearch: Type.Optional(Type.Literal(true)),
  chatActivity: Type.Optional(Type.Literal(true)),
  runStream: Type.Optional(Type.Literal(true)),
  files: Type.Optional(Type.Boolean()),
  filesOrigin: Type.Optional(Type.String()),
  artifactRetention: Type.Optional(Type.Boolean()),
  artifactSharing: Type.Optional(Type.Literal(true)),
  shareCards: Type.Optional(Type.Literal(true)),
  shareCardTitles: Type.Optional(Type.Literal(true)),
  personalConnectionsStatus: Type.Optional(Type.Literal(true)),
  personalConnectionsStatusV2: Type.Optional(Type.Literal(true)),
  personalConnectionsSettings: Type.Optional(ProtectedPersonalConnectionsSettingsSchema),
  personalConnectionReadApproval: Type.Optional(Type.Literal(true)),
  foregroundCalendarList: Type.Optional(Type.Literal(true)),
  foregroundGmailSearch: Type.Optional(Type.Literal(true)),
  ownerGmailConnection: Type.Optional(Type.Literal(true)),
  foregroundRecentMessages: Type.Optional(Type.Literal(true)),
  foregroundMessagesConversation: Type.Optional(Type.Literal(true)),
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

const personalConnectionStatus = node({
  id,
  kind: Type.Union([Type.Literal("seaglass"), Type.Literal("calendar"), Type.Literal("gmail")]),
  state: Type.Union([
    Type.Literal("connected"),
    Type.Literal("unavailable"),
    Type.Literal("reauthorization_required"),
  ]),
});
export const ProtectedPersonalConnectionsStatusSchema = node({
  connections: Type.Array(personalConnectionStatus),
});
export type ProtectedPersonalConnectionsStatus = Static<
  typeof ProtectedPersonalConnectionsStatusSchema
>;
export const isProtectedPersonalConnectionsStatus = (
  value: unknown,
): value is ProtectedPersonalConnectionsStatus =>
  Value.Check(ProtectedPersonalConnectionsStatusSchema, value);

export const ProtectedPersonalConnectionsStatusV2Schema = node({
  connections: Type.Array(
    Type.Union([
      personalConnectionStatus,
      node({
        id,
        kind: Type.Literal("gmail"),
        state: Type.Literal("reauthorization_required"),
        nextStep: node({
          kind: Type.Union([Type.Literal("contact_administrator"), Type.Literal("sign_in")]),
        }),
      }),
      node({
        id,
        kind: Type.Literal("gmail"),
        state: Type.Literal("disconnected"),
        nextStep: node({ kind: Type.Literal("sign_in") }),
      }),
    ]),
  ),
});
export type ProtectedPersonalConnectionsStatusV2 = Static<
  typeof ProtectedPersonalConnectionsStatusV2Schema
>;
export const isProtectedPersonalConnectionsStatusV2 = (
  value: unknown,
): value is ProtectedPersonalConnectionsStatusV2 =>
  Value.Check(ProtectedPersonalConnectionsStatusV2Schema, value);
