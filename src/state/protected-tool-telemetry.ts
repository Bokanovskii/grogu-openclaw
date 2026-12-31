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
    // Size before a research lookup was fitted to the tool result budget.
    fullOutputBytes: Type.Optional(count),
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
// A receipt that fails validation is dropped from calls and named here, without
// its contents, so one bad receipt never costs the run row.
const rejectedCall = Type.Object(
  { index: count, tool: Type.Optional(name), field: name },
  { additionalProperties: false },
);
export const protectedToolEvidenceSchema = Type.Object(
  {
    calls: Type.Array(call, { maxItems: protectedToolCallLimit }),
    truncated: Type.Boolean(),
    rejected: Type.Optional(Type.Array(rejectedCall, { maxItems: protectedToolCallLimit })),
  },
  { additionalProperties: false },
);

export type ProtectedToolCall = Static<typeof call>;
export type ProtectedToolEvidence = Static<typeof protectedToolEvidenceSchema>;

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

const connectorReadStages = [
  "invalid-request",
  "connection-unavailable",
  "selection-unavailable",
  "contract-unavailable",
  "status-disconnected",
  "broker-refused",
  "approval-mismatch",
  "read-declined",
  "run-ended",
  "timeout",
  "control-failed",
  "control-refused",
  "admit-binding-mismatch",
  "reader-not-ready",
  "reader-binding-mismatch",
  "retire-unconfirmed",
  "read-failed",
  "refresh-failed",
  "credential-unavailable",
  "read-error-result",
  "read-unsupported-content",
  "read-too-large",
] as const;

export type ConnectorReadStage = MessagesReadFailureCode | (typeof connectorReadStages)[number];

export function isConnectorReadStage(value: unknown): value is ConnectorReadStage {
  return connectorReadStages.some((stage) => stage === value) || isMessagesReadFailureCode(value);
}

export function isMessagesReadTool(tool: unknown) {
  return tool === "recent_messages" || tool === "count_messages" || tool === "search_messages";
}

export function isGmailReadTool(tool: unknown) {
  return tool === "gmail_search_threads" || tool === "gmail_read_thread";
}

export const gmailReadAuthorityFailures = [
  "authority-canceled",
  "authority-check",
  "authority-response-revalidation",
  "authority-approval-revalidation",
  "authority-login",
  "authority-grant-read",
  "authority-grant-changed",
  "authority-grant-fence",
  "authority-credential-expired",
] as const;
export type GmailReadAuthorityFailure = (typeof gmailReadAuthorityFailures)[number];

export function isGmailReadFailureCode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (gmailReadAuthorityFailures.some((reason) => value === `gmail-read-${reason}`) ||
      /^gmail-(?:(?:read|refresh)-http-[45][0-9]{2}|prepare-(?:admission|revalidate|grant|pin)|invalid-request|connection-unavailable|refresh-failed|reauthorization-required|read-(?:timeout|network|unusable|empty-body|body-read-failed|not-json|invalid-reply|unexpected-shape|invalid-approval|authorization-lost|transport-failed|provider-error|schema-mismatch|too-large|stream-ended|initial-tool-call|approval-replay|not-confirmed))$/u.test(
        value,
      ))
  );
}

export function isProtectedConnectorCountTool(tool: string) {
  return isGmailReadTool(tool) || tool === "recent_messages" || tool === "search_messages";
}

/** Names the first field that makes one receipt invalid, or undefined when it is valid. */
function protectedToolCallRejection(input: unknown): string | undefined {
  if (!Value.Check(call, input)) {
    // Only schema-owned names leave this function; an unknown key is not echoed.
    const path = Value.Errors(call, input)[0]?.instancePath.split("/")[1];
    if (path && Object.hasOwn(call.properties, path)) {
      return path;
    }
    return path ? "additionalProperties" : "call";
  }
  const {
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
  } = input;
  if (
    postFailureCode !== undefined &&
    (tool !== "sessions_send" || operation !== "post" || toolFailure?.stage !== "host")
  ) {
    return "postFailureCode";
  }
  if (
    researchFailureCode !== undefined &&
    (tool !== "research_topics" || status !== "failed" || toolFailure?.stage !== "host")
  ) {
    return "researchFailureCode";
  }
  if (
    toolFailure?.validationIssue &&
    (status !== "failed" ||
      toolFailure.stage !== "host" ||
      toolFailure.reason !== "invalid_arguments")
  ) {
    return "validationIssue";
  }
  if (
    nativeFetchFailureCode !== undefined &&
    (tool !== "web_fetch" || status !== "failed" || toolFailure?.stage !== "sdk")
  ) {
    return "nativeFetchFailureCode";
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
          isGmailReadTool(tool) &&
          operation === tool &&
          status === "failed" &&
          toolFailure.reason === "error_result" &&
          isGmailReadFailureCode(hostFailureDetail)
        ) &&
        !(
          isMessagesReadTool(tool) &&
          operation === tool &&
          status === "failed" &&
          isMessagesReadFailureCode(hostFailureDetail)
        )))
  ) {
    return "hostFailureDetail";
  }
  if (requestedLimit === undefined && returnedCount === undefined) {
    return undefined;
  }
  const limitField = requestedLimit === undefined ? "returnedCount" : "requestedLimit";
  if (isProtectedConnectorCountTool(tool)) {
    return operation === tool && requestedLimit === undefined ? undefined : limitField;
  }
  if (tool !== "research_topics" || !["due", "list", "lookup"].includes(operation)) {
    return limitField;
  }
  if (operation === "lookup") {
    return (returnedCount ?? 0) <= (requestedLimit ?? 50) * researchLookupBatchLimit
      ? undefined
      : "returnedCount";
  }
  return (returnedCount ?? 0) <= (requestedLimit ?? 50) ? undefined : "returnedCount";
}

export function isProtectedToolEvidence(input: unknown): input is ProtectedToolEvidence {
  return (
    Value.Check(protectedToolEvidenceSchema, input) &&
    input.calls.every((entry) => protectedToolCallRejection(entry) === undefined)
  );
}

/** Keeps every valid receipt and names each rejected one by index, tool, and field. */
export function sanitizeProtectedToolEvidence(input: ProtectedToolEvidence): ProtectedToolEvidence {
  const calls: ProtectedToolCall[] = [];
  const rejected: NonNullable<ProtectedToolEvidence["rejected"]> = [...(input.rejected ?? [])];
  for (const [index, entry] of input.calls.slice(0, protectedToolCallLimit).entries()) {
    const field = protectedToolCallRejection(entry);
    if (field === undefined) {
      calls.push(entry);
      continue;
    }
    const tool = (entry as { tool?: unknown }).tool;
    rejected.push({
      index,
      ...(Value.Check(name, tool) && { tool }),
      field,
    });
  }
  return {
    calls,
    truncated: input.truncated === true || input.calls.length > protectedToolCallLimit,
    ...(rejected.length > 0 && { rejected: rejected.slice(0, protectedToolCallLimit) }),
  };
}

export function encodeProtectedToolEvidence(input: ProtectedToolEvidence | undefined) {
  if (!input) {
    return null;
  }
  const value = isProtectedToolEvidence(input) ? input : sanitizeProtectedToolEvidence(input);
  return JSON.stringify(value);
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
