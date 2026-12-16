import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedModelAttachmentsSchema } from "./protected-attachments.js";
import { ProtectedAutomationModelSchema } from "./protected-automation.js";
import {
  id,
  node,
  ProtectedModelContextSizesSchema,
  ProtectedModelThinkingSchema,
  ProtectedProviderSchema,
  ProtectedThinkLevelSchema,
} from "./protected-fields.js";

export const PROTECTED_SHARED_CHAT_ACCOUNT_ID = "owner-shared-chat";
export const ProtectedSharedCopilotModelRefSchema = node({
  provider: Type.Literal("github-copilot"),
  id: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" }),
});
export const ProtectedSharedChatModelSchema = node({
  ...ProtectedSharedCopilotModelRefSchema.properties,
  label: Type.String(),
  attachments: Type.Optional(ProtectedModelAttachmentsSchema),
  // Reasoning and context size choices from the shared account's catalog. Older saved defaults omit them.
  thinking: Type.Optional(ProtectedModelThinkingSchema),
  contextSizes: Type.Optional(ProtectedModelContextSizesSchema),
});
export type ProtectedSharedChatModel = Static<typeof ProtectedSharedChatModelSchema>;
export const isProtectedSharedChatModel = (value: unknown): value is ProtectedSharedChatModel =>
  Value.Check(ProtectedSharedChatModelSchema, value);
export const ProtectedSharedChatModelPatchSchema = node({
  defaultModel: Type.Union([ProtectedSharedCopilotModelRefSchema, Type.Null()]),
});
export type ProtectedSharedChatModelPatch = Static<typeof ProtectedSharedChatModelPatchSchema>;
export const isProtectedSharedChatModelPatch = (
  value: unknown,
): value is ProtectedSharedChatModelPatch =>
  Value.Check(ProtectedSharedChatModelPatchSchema, value);

// Member-owned starting choices for new chats and new automation drafts on every device.
// They never rewrite an existing chat or automation; each send or save still names its model.
export const ProtectedChatModelDefaultSchema = node({
  provider: ProtectedProviderSchema,
  id,
  accountGrantId: Type.Optional(id),
  thinking: Type.Optional(ProtectedThinkLevelSchema),
  contextSize: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
});
export const ProtectedAutomationModelDefaultSchema = node({
  ...ProtectedAutomationModelSchema.properties,
  thinking: Type.Optional(ProtectedThinkLevelSchema),
});
export const ProtectedModelDefaultsSchema = node({
  chat: Type.Union([ProtectedChatModelDefaultSchema, Type.Null()]),
  automation: Type.Union([ProtectedAutomationModelDefaultSchema, Type.Null()]),
  sharedChatModel: Type.Optional(ProtectedSharedChatModelSchema),
});
// Omitted fields stay unchanged; null clears that default.
export const ProtectedModelDefaultsPatchSchema = Type.Object(
  {
    chat: Type.Optional(ProtectedModelDefaultsSchema.properties.chat),
    automation: Type.Optional(ProtectedModelDefaultsSchema.properties.automation),
  },
  { additionalProperties: false, minProperties: 1 },
);
export type ProtectedChatModelDefault = Static<typeof ProtectedChatModelDefaultSchema>;
export type ProtectedAutomationModelDefault = Static<typeof ProtectedAutomationModelDefaultSchema>;
export type ProtectedModelDefaults = Static<typeof ProtectedModelDefaultsSchema>;
export type ProtectedModelDefaultsPatch = Static<typeof ProtectedModelDefaultsPatchSchema>;
export const isProtectedChatModelDefault = (value: unknown): value is ProtectedChatModelDefault =>
  Value.Check(ProtectedChatModelDefaultSchema, value);
export const isProtectedAutomationModelDefault = (
  value: unknown,
): value is ProtectedAutomationModelDefault =>
  Value.Check(ProtectedAutomationModelDefaultSchema, value);
export const isProtectedModelDefaultsPatch = (
  value: unknown,
): value is ProtectedModelDefaultsPatch => Value.Check(ProtectedModelDefaultsPatchSchema, value);
