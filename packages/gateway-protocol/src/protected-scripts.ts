import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { node } from "./protected-fields.js";

export const ProtectedScriptExecutionStatusSchema = node({
  state: Type.Union([
    Type.Literal("queued"),
    Type.Literal("running"),
    Type.Literal("exited"),
    Type.Literal("cancelled"),
    Type.Literal("failed"),
    Type.Literal("unknown"),
  ]),
  settled: Type.Boolean(),
  executionSettled: Type.Boolean(),
  workspaceClosed: Type.Boolean(),
  exitCode: Type.Union([Type.Integer({ minimum: 0, maximum: 255 }), Type.Null()]),
  textBytes: Type.Integer({ minimum: 0, maximum: 65536 }),
  textTruncated: Type.Boolean(),
});
export const ProtectedScriptActivitySchema = Type.Union([
  node({ kind: Type.Literal("status"), ...ProtectedScriptExecutionStatusSchema.properties }),
  node({
    kind: Type.Literal("output"),
    text: Type.String({ maxLength: 49152 }),
    offset: Type.Integer({ minimum: 0, maximum: 65536 }),
    totalBytes: Type.Integer({ minimum: 0, maximum: 65536 }),
    nextOffset: Type.Optional(Type.Integer({ minimum: 1, maximum: 65536 })),
  }),
  node({ kind: Type.Literal("error"), text: Type.String({ maxLength: 2000 }) }),
]);
export type ProtectedScriptExecutionStatus = Static<typeof ProtectedScriptExecutionStatusSchema>;
export type ProtectedScriptActivity = Static<typeof ProtectedScriptActivitySchema>;
export const isProtectedScriptActivity = (value: unknown): value is ProtectedScriptActivity =>
  Value.Check(ProtectedScriptActivitySchema, value);
