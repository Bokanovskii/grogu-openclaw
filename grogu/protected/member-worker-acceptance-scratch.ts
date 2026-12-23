import type { ProtectedScriptExecutionStatus } from "@openclaw/gateway-protocol/protected";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const SCRIPT_WORKSPACE_BUSY = "script_workspace_busy";

const node = <T extends import("typebox").TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const path = Type.String({
  minLength: 1,
  maxLength: 1024,
  pattern: "^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(?:/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}){0,15}$",
});
const offset = Type.Integer({ minimum: 0, maximum: 256 * 1024 * 1024 });
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 49152 }));

export const TemporaryReadSchema = node({
  path,
  offset: Type.Optional(offset),
  limit,
});
export const TemporaryWriteSchema = node({
  path,
  text: Type.String({ maxLength: 49152 }),
});
export const ScriptExecuteSchema = node({
  language: Type.Union([Type.Literal("bash"), Type.Literal("python"), Type.Literal("node")]),
  path,
});
export const ScriptOutputSchema = node({
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 65536 })),
  limit,
});
export type TemporaryRead = Static<typeof TemporaryReadSchema>;
export type TemporaryWrite = Static<typeof TemporaryWriteSchema>;
export type ScriptExecute = Static<typeof ScriptExecuteSchema>;
export type ScriptOutput = Static<typeof ScriptOutputSchema>;
export type ScriptStatus = ProtectedScriptExecutionStatus;
export type ScriptText = { text: string; offset: number; nextOffset?: number; totalBytes: number };

export type ScriptBindings = {
  read: (input: TemporaryRead) => Promise<ScriptText>;
  write: (input: TemporaryWrite) => Promise<{ writtenBytes: number }>;
  execute: (input: ScriptExecute) => Promise<ScriptStatus>;
  status: () => Promise<ScriptStatus>;
  output: (input: ScriptOutput) => Promise<ScriptText>;
};

export const isTemporaryRead = (value: unknown): value is TemporaryRead =>
  Value.Check(TemporaryReadSchema, value);
export const isTemporaryWrite = (value: unknown): value is TemporaryWrite =>
  Value.Check(TemporaryWriteSchema, value);
export const isScriptExecute = (value: unknown): value is ScriptExecute =>
  Value.Check(ScriptExecuteSchema, value);
export const isScriptOutput = (value: unknown): value is ScriptOutput =>
  Value.Check(ScriptOutputSchema, value);
