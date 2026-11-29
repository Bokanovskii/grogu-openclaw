import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedAutomationIdSchema } from "./protected-automation.js";
import { id, node } from "./protected-fields.js";

export const ProtectedAttachmentInputSchema = node({
  name: Type.String({ minLength: 1, maxLength: 128 }),
  mimeType: Type.String({ minLength: 1, maxLength: 100 }),
  data: Type.String({ minLength: 1, maxLength: 2796204 }),
});
export const ProtectedAttachmentSchema = node({
  id,
  name: Type.String({ minLength: 1, maxLength: 128 }),
  mimeType: Type.String({ minLength: 1, maxLength: 100 }),
  size: Type.Integer({ minimum: 1 }),
  kind: Type.Union([Type.Literal("image"), Type.Literal("document")]),
});
export const ProtectedAttachmentPolicySchema = node({
  maxAttachments: Type.Integer({ minimum: 1 }),
  maxTotalBytes: Type.Integer({ minimum: 1 }),
  maxFileBytes: Type.Integer({ minimum: 1 }),
  maxImageBytes: Type.Integer({ minimum: 1 }),
  maxRequestBytes: Type.Integer({ minimum: 1 }),
  imageMimeTypes: Type.Array(Type.String()),
  documentMimeTypes: Type.Array(Type.String()),
});
export const ProtectedModelAttachmentsSchema = node({
  inputs: Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")])),
  maxImages: Type.Integer({ minimum: 0 }),
});
export const ProtectedTurnReceiptResponseSchema = node({
  requestId: ProtectedAutomationIdSchema,
  state: Type.Union([Type.Literal("running"), Type.Literal("saved"), Type.Literal("not-admitted")]),
  runId: Type.Optional(id),
  messageId: Type.Optional(id),
});
export type ProtectedAttachmentInput = Static<typeof ProtectedAttachmentInputSchema>;
export type ProtectedAttachment = Static<typeof ProtectedAttachmentSchema>;
export type ProtectedAttachmentPolicy = Static<typeof ProtectedAttachmentPolicySchema>;
export type ProtectedModelAttachments = Static<typeof ProtectedModelAttachmentsSchema>;
export type ProtectedTurnReceiptResponse = Static<typeof ProtectedTurnReceiptResponseSchema>;
export const isProtectedAttachment = (value: unknown): value is ProtectedAttachment =>
  Value.Check(ProtectedAttachmentSchema, value);
export const isProtectedTurnReceiptResponse = (
  value: unknown,
): value is ProtectedTurnReceiptResponse => Value.Check(ProtectedTurnReceiptResponseSchema, value);
