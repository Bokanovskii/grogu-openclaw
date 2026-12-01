import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { id, node } from "./protected-fields.js";

export const PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY =
  "personal-connection-read-approval-v1";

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
