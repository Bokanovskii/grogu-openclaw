import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  NativeFetchFailureCodeSchema,
  ProtectedBrowserFailureEvidenceSchema,
  ProtectedFetchOutcomeSchema,
  ProtectedToolFailureEvidenceSchema,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";

export const protectedToolCallLimit = 128;
// research_topics lookup returns the union of up to this many queries, each
// capped by the per-query limit (grogu/plugins/research-topics/schema.ts).
const researchLookupBatchLimit = 20;

const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const name = Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" });
const call = Type.Object(
  {
    tool: name,
    operation: name,
    status: Type.Union([Type.Literal("done"), Type.Literal("failed"), Type.Literal("interrupted")]),
    durationMs: count,
    startedAtMs: Type.Optional(count),
    inputBytes: Type.Optional(count),
    outputBytes: Type.Optional(count),
    httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
    browserFailure: Type.Optional(ProtectedBrowserFailureEvidenceSchema),
    fetchOutcome: Type.Optional(ProtectedFetchOutcomeSchema),
    nativeFetchFailureCode: Type.Optional(NativeFetchFailureCodeSchema),
    toolFailure: Type.Optional(ProtectedToolFailureEvidenceSchema),
    hostFailureDetail: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    postFailureCode: Type.Optional(name),
    researchFailureCode: Type.Optional(
      Type.String({ pattern: "^research-(?:check|storage):[A-Za-z]{1,40}$" }),
    ),
    failure: Type.Optional(
      Type.Union([
        Type.Literal("sdk_error"),
        Type.Literal("tool_error"),
        Type.Literal("http_error"),
      ]),
    ),
    requestedLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    returnedCount: Type.Optional(
      Type.Integer({ minimum: 0, maximum: researchLookupBatchLimit * 50 }),
    ),
  },
  { additionalProperties: false },
);
const evidence = Type.Object(
  {
    calls: Type.Array(call, { maxItems: protectedToolCallLimit }),
    truncated: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type ProtectedToolCall = Static<typeof call>;
export type ProtectedToolEvidence = Static<typeof evidence>;

const messagesReadFailureCode = Type.Union([
  Type.Literal("database-open"),
  Type.Literal("database-permission"),
  Type.Literal("database-locked"),
  Type.Literal("database-schema"),
  Type.Literal("database-query"),
  Type.Literal("invalid-arguments"),
]);

export type MessagesReadFailureCode = Static<typeof messagesReadFailureCode>;

export function isMessagesReadFailureCode(value: unknown): value is MessagesReadFailureCode {
  return Value.Check(messagesReadFailureCode, value);
}

export function isMessagesReadTool(tool: unknown) {
  return tool === "recent_messages" || tool === "count_messages" || tool === "search_messages";
}

export function isProtectedConnectorCountTool(tool: string) {
  return (
    tool === "gmail_search_threads" ||
    tool === "gmail_read_thread" ||
    tool === "recent_messages" ||
    tool === "search_messages"
  );
}

export function isProtectedToolEvidence(input: unknown): input is ProtectedToolEvidence {
  return (
    Value.Check(evidence, input) &&
    input.calls.every(
      ({
        tool,
        operation,
        status,
        requestedLimit,
        returnedCount,
        toolFailure,
        hostFailureDetail,
        postFailureCode,
        researchFailureCode,
        nativeFetchFailureCode,
      }) => {
        if (
          postFailureCode !== undefined &&
          (tool !== "sessions_send" || operation !== "post" || toolFailure?.stage !== "host")
        ) {
          return false;
        }
        if (
          researchFailureCode !== undefined &&
          (tool !== "research_topics" || status !== "failed" || toolFailure?.stage !== "host")
        ) {
          return false;
        }
        if (
          nativeFetchFailureCode !== undefined &&
          (tool !== "web_fetch" || status !== "failed" || toolFailure?.stage !== "sdk")
        ) {
          return false;
        }
        if (
          hostFailureDetail !== undefined &&
          (toolFailure?.stage !== "host" ||
            (tool !== "research_topics" &&
              tool !== "sessions_send" &&
              !(tool === "sessions_history" && toolFailure.reason === "invalid_arguments") &&
              tool !== "script_input" &&
              tool !== "temporary_file_write" &&
              !(
                isMessagesReadTool(tool) &&
                operation === tool &&
                status === "failed" &&
                isMessagesReadFailureCode(hostFailureDetail)
              )))
        ) {
          return false;
        }
        if (requestedLimit === undefined && returnedCount === undefined) {
          return true;
        }
        if (isProtectedConnectorCountTool(tool)) {
          return operation === tool && requestedLimit === undefined;
        }
        if (tool !== "research_topics" || !["due", "list", "lookup"].includes(operation)) {
          return false;
        }
        if (operation === "lookup") {
          return (returnedCount ?? 0) <= (requestedLimit ?? 50) * researchLookupBatchLimit;
        }
        return (requestedLimit ?? 0) <= 50 && (returnedCount ?? 0) <= (requestedLimit ?? 50);
      },
    )
  );
}

export function encodeProtectedToolEvidence(input: ProtectedToolEvidence | undefined) {
  if (!input) {
    return null;
  }
  if (!isProtectedToolEvidence(input)) {
    throw new Error("Protected tool call evidence is invalid.");
  }
  return JSON.stringify(input);
}

export function parseProtectedToolEvidence(raw: string | null): ProtectedToolEvidence | undefined {
  if (raw === null) {
    return undefined;
  }
  const value: unknown = JSON.parse(raw);
  if (!isProtectedToolEvidence(value)) {
    throw new Error("Stored protected tool call evidence is invalid.");
  }
  return value;
}
