import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ProtectedAutomationIdSchema } from "./protected-automation.js";
import {
  id,
  node,
  protectedAgentId,
  ProtectedCredentialSchema,
  ProtectedProviderSchema,
} from "./protected-fields.js";

export const ProtectedSpecialistTaskSchema = node({
  account: Type.Optional(Type.Literal("server")),
  accountGrantId: Type.Optional(id),
  taskId: id,
  attemptId: id,
  parentRunId: id,
  agentId: protectedAgentId,
  provider: ProtectedProviderSchema,
  model: id,
  state: Type.Union([Type.Literal("running"), Type.Literal("complete"), Type.Literal("failed")]),
  runId: Type.Optional(id),
  requestId: Type.Optional(id),
  replacesAttemptId: Type.Optional(id),
});
export type ProtectedSpecialistTask = Static<typeof ProtectedSpecialistTaskSchema>;
export const ProtectedSpecialistRetryRequestSchema = node({
  account: Type.Optional(Type.Literal("server")),
  accountGrantId: Type.Optional(id),
  requestId: ProtectedAutomationIdSchema,
  attemptId: id,
  credential: Type.Optional(ProtectedCredentialSchema),
});
export type ProtectedSpecialistRetryRequest = Static<typeof ProtectedSpecialistRetryRequestSchema>;
export const isProtectedSpecialistRetryRequest = (
  value: unknown,
): value is ProtectedSpecialistRetryRequest =>
  Value.Check(ProtectedSpecialistRetryRequestSchema, value);
export const ProtectedSpecialistRetryReceiptSchema = Type.Union([
  node({ requestId: id, state: Type.Literal("not-admitted") }),
  node({
    requestId: id,
    state: ProtectedSpecialistTaskSchema.properties.state,
    task: ProtectedSpecialistTaskSchema,
  }),
]);
export type ProtectedSpecialistRetryReceipt = Static<typeof ProtectedSpecialistRetryReceiptSchema>;
export const isProtectedSpecialistRetryReceipt = (
  value: unknown,
): value is ProtectedSpecialistRetryReceipt =>
  Value.Check(ProtectedSpecialistRetryReceiptSchema, value);
