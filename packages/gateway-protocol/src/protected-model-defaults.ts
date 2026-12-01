import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedAutomationModelSchema } from "./protected-automation.js";
import { id, node, ProtectedProviderSchema, ProtectedThinkLevelSchema } from "./protected-fields.js";

// Member-owned starting choices for new chats and new automation drafts on every device.
// They never rewrite an existing chat or automation; each send or save still names its model.
export const PROTECTED_MODEL_DEFAULTS_CAPABILITY = "model-defaults-v1";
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
