import { isDeepStrictEqual } from "node:util";
import { ProtectedTurnRequestSchema } from "@openclaw/gateway-protocol/protected";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type {
  NativeFetchFailureCodeSchema,
  ProtectedBrowserPreparationFailure,
  ProtectedTurnDiagnostics,
  ProtectedTurnIssue,
  ProtectedToolFailureEvidence,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import type { TerminalModelRequestMetadata } from "../../src/agents/model-request-telemetry.js";
import {
  journalCheckpointAttachmentShapeSchema,
  journalHistoryMismatchField,
  journalHistoryMismatchSchema,
  journalProjectionMismatches,
  type JournalCheckpointAttachmentShape,
  type JournalHistoryMismatch,
  type ProtectedRunDetails,
} from "../../src/state/protected-run-details.js";
import { AutomationNotificationIncomplete } from "./automation-run-tools.js";
import { NOTIFICATION_DECISION_TOOL_NAME } from "./automations-chat/contract.js";
import { ProtectedError, ProtectedRequestFieldError } from "./errors.js";
import {
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerRetirementError,
} from "./member-worker-contract.js";
import {
  NativeJournalOpenFailure,
  type NativeWorkerRequestFailure,
} from "./member-worker-native-session.js";
import { nativeBrowserFailureReason } from "./tool-events.js";

type Issue = ProtectedTurnIssue;
const noNativeReply = "The SDK did not return a final assistant reply.";
const terminalJournalMismatch = "The SDK final reply did not match the sealed journal.";
const journalProjectionMismatch =
  "The SDK journal did not preserve chat history and the completed turn.";
export const unclaimedSdkJournal = "Main did not claim a restored SDK journal.";
export const unadmittedSdkJournal = "Main did not admit an SDK journal.";
export const sdkFailureMessages = [
  unclaimedSdkJournal,
  unadmittedSdkJournal,
  "Native fallback started without an admitted model.",
  noNativeReply,
  terminalJournalMismatch,
  journalProjectionMismatch,
  "Exception message withheld.",
] as const;
export const sdkFailureCodes = [
  "ERR_INVALID_STATE",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "main_journal_resume_failed",
  "main_journal_open_failed",
  "operation_failed",
  "no_response",
  "sdk_error",
] as const;
export const sdkFailureClasses = [
  "MemberWorkerFailure",
  "NativeWorkerRequestFailure",
  "ProtectedError",
  "TypeError",
  "ToolInputError",
  "RangeError",
  "Error",
  "non-Error",
] as const;
const journalPublishReasons = {
  "The SDK journal publication lease is no longer current.": "lease_changed",
  "The SDK journal snapshot does not match the admitted session.": "snapshot_mismatch",
  "The SDK journal changed during snapshot transfer.": "snapshot_changed",
  "The SDK journal snapshot checksum did not match.": "checksum_mismatch",
  [journalProjectionMismatch]: "projection_mismatch",
  "The SDK journal generation was not acknowledged.": "commit_not_acknowledged",
} as const;
type ProjectedMessage = Readonly<Record<string, unknown>>;

function historyRole(message: ProjectedMessage | undefined): JournalHistoryMismatch["beforeRole"] {
  if (!message) {
    return "missing";
  }
  return message.role === "user" || message.role === "assistant" ? message.role : "other";
}

// Content-free shape of a history mismatch: counts, where the prefixes first
// diverge, and which message field names differ there (never their values).
export function journalHistoryMismatch(
  before: readonly ProjectedMessage[],
  projected: readonly ProjectedMessage[],
): JournalHistoryMismatch {
  let firstDiff = 0;
  while (
    firstDiff < before.length &&
    firstDiff < projected.length &&
    isDeepStrictEqual(before[firstDiff], projected[firstDiff])
  ) {
    firstDiff += 1;
  }
  const left = before[firstDiff];
  const right = projected[firstDiff];
  const fields = [...new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])]
    .filter((field) => left && right && !isDeepStrictEqual(left[field], right[field]))
    .filter((field) => Value.Check(journalHistoryMismatchField, field))
    .toSorted()
    .slice(0, 16);
  return {
    beforeCount: before.length,
    projectedCount: projected.length,
    firstDiff,
    beforeRole: historyRole(left),
    projectedRole: historyRole(right),
    fields,
  };
}
export class JournalProjectionMismatch extends Error {
  constructor(
    readonly mismatch: (typeof journalProjectionMismatches)[number],
    readonly history?: JournalHistoryMismatch,
    readonly checkpointAttachments?: JournalCheckpointAttachmentShape,
  ) {
    super(journalProjectionMismatch);
  }
}
const journalPublishFailureSchema = Type.Object(
  {
    phase: Type.Literal("journal_publish"),
    reason: Type.Enum([...Object.values(journalPublishReasons), "unknown"] as const),
    mismatch: Type.Optional(Type.Enum(journalProjectionMismatches)),
    history: Type.Optional(journalHistoryMismatchSchema),
    checkpointAttachments: Type.Optional(journalCheckpointAttachmentShapeSchema),
  },
  { additionalProperties: false },
);
export function journalPublishFailure(error: unknown): Static<typeof journalPublishFailureSchema> {
  if (error instanceof JournalProjectionMismatch) {
    return {
      phase: "journal_publish",
      reason: "projection_mismatch",
      mismatch: error.mismatch,
      ...(error.history && { history: error.history }),
      ...(error.checkpointAttachments && { checkpointAttachments: error.checkpointAttachments }),
    };
  }

  const message =
    error instanceof Error ? Object.getOwnPropertyDescriptor(error, "message")?.value : undefined;
  const known = Object.entries(journalPublishReasons).find(([text]) => text === message);
  return { phase: "journal_publish", reason: known?.[1] ?? "unknown" };
}

export function boundedNativeReplyFailure(
  reason?: string,
  journal?: ReturnType<typeof journalPublishFailure>,
) {
  if (journal?.reason === "projection_mismatch") {
    return journal.mismatch === "terminal_text"
      ? terminalJournalMismatch
      : journalProjectionMismatch;
  }
  return reason === "no_response" ? noNativeReply : undefined;
}

export const retainedSdkModelSchema = Type.Object(
  {
    provider: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }),
    model: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$" }),
  },
  { additionalProperties: false },
);
export const retainedSdkFailureSchema = Type.Object(
  {
    ...retainedSdkModelSchema.properties,
    code: Type.Enum(sdkFailureCodes),
    errorClass: Type.Enum(sdkFailureClasses),
    httpStatus: Type.Optional(Type.Integer({ minimum: 400, maximum: 599 })),
    frames: Type.Array(
      Type.String({
        pattern:
          "^(?:native-protected-turn|member-worker-native-session|member-worker-native-sparky|member-worker-contract|turns|http)\\.[cm]?[jt]s:[0-9]{1,6}:[0-9]{1,4}$",
      }),
      { maxItems: 4 },
    ),
    message: Type.Enum(sdkFailureMessages),
    journal: Type.Optional(journalPublishFailureSchema),
  },
  { additionalProperties: false },
);
export type RetainedSdkFailure = Static<typeof retainedSdkFailureSchema>;

export class ProtectedTurnAdmissionError extends ProtectedError {
  constructor(
    readonly original: ProtectedError,
    readonly diagnostics: ProtectedTurnDiagnostics,
  ) {
    super(original.status, original.code, original.message);
  }
}

export function providerTurnIssue(
  { reason, status, timeoutMs }: NativeWorkerRequestFailure["failure"],
  recoveringFinalAnswer = false,
): Issue {
  const provider = "provider_request";
  const http = status === null ? {} : { httpStatus: status };
  switch (reason) {
    case "rate_limit":
      return { phase: provider, reason, summary: "The model was rate limited.", ...http };
    case "overloaded":
      return { phase: provider, reason, summary: "The model service is busy.", ...http };
    case "server_error":
    case "http_error":
      return {
        phase: provider,
        reason,
        summary:
          status === null ? "The model service failed." : `The model returned HTTP ${status}.`,
        ...http,
      };
    case "timeout":
      return timeoutMs === undefined
        ? { phase: provider, reason, summary: "The model took too long to answer.", ...http }
        : {
            phase: "sdk_session",
            reason,
            timeoutMs,
            summary: `Stopped: worker timed out after ${timeoutMs / 1000} s.`,
            ...http,
          };
    case "stall":
      return { phase: "stream", reason, summary: "The model stopped sending a response.", ...http };
    case "model_unavailable":
      return { phase: provider, reason, summary: "The requested model was unavailable.", ...http };
    case "context_window":
      return { phase: provider, reason, summary: "This chat was too long for the model.", ...http };
    case "auth":
      return { phase: provider, reason, summary: "The model account rejected access.", ...http };
    case "policy_block":
      return {
        phase: provider,
        reason,
        summary: "The model provider blocked the request.",
        ...http,
      };
    case "plan_limit":
      return { phase: provider, reason, summary: "The model account ran out of usage.", ...http };
    case "no_response":
      return { phase: "sdk_session", reason, summary: "The model returned no response.", ...http };
    case "stream_error":
      return { phase: "stream", reason, summary: "The response stream failed.", ...http };
    case "stream_disconnected":
      return {
        phase: "stream",
        reason,
        summary: "The model's connection dropped mid-response.",
        ...http,
      };
    case "disk_full":
      return { phase: "worker", reason, summary: "The worker ran out of disk space.", ...http };
    default:
      return {
        phase: "sdk_session",
        reason: "sdk_error",
        summary: recoveringFinalAnswer
          ? "The model did not give a final answer. The attempt to recover the answer failed."
          : "The model session failed.",
        ...http,
      };
  }
}

export function workerCleanupFailure(error: unknown): ProtectedRunDetails["workerCleanupFailure"] {
  if (!(error instanceof MemberWorkerRetirementError)) {
    return;
  }
  let cause: unknown = error.cause;
  for (let depth = 0; depth < 4 && cause instanceof AggregateError; depth++) {
    cause = cause.cause;
  }
  if (cause instanceof MemberWorkerFailure && cause.operation === "workspace.close") {
    switch (cause.reason) {
      case "workspace-close-unconfirmed":
        return "workspace_close_unconfirmed";
      case "workspace-scratch-retained":
        return "workspace_scratch_retained";
      case "not-ready":
        return "worker_not_ready";
    }
  }
  if (cause instanceof MemberWorkerConnectionLost) {
    return "connection_lost";
  }
  if (cause instanceof MemberWorkerControlTimeout) {
    return "control_timeout";
  }
  return "retirement_unconfirmed";
}

const turnRequestFields = new Set(Object.keys(ProtectedTurnRequestSchema.properties));
/** Names the first rejected turn field from the fixed schema; client-only keys are never echoed. */
export function turnRequestField(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "body";
  }
  const failure = Value.Errors(ProtectedTurnRequestSchema, value)[0];
  const field =
    failure?.keyword === "required" && failure.instancePath === ""
      ? (failure.params as { requiredProperties?: string[] }).requiredProperties?.[0]
      : /^#\/properties\/([^/]+)/u.exec(failure?.schemaPath ?? "")?.[1];
  return field && turnRequestFields.has(field) ? field : "unknown_field";
}

export function turnErrorIssue(
  error: ProtectedError,
  phase: Issue["phase"],
  cause?: unknown,
): Issue {
  const primary = cause instanceof MemberWorkerRetirementError ? cause.primary : cause;
  if (primary instanceof MemberWorkerConnectionLost) {
    return { phase: "worker", reason: "worker_died", summary: "The private worker disconnected." };
  }
  if (primary instanceof NativeJournalOpenFailure && primary.sdkFailure.identityFailure) {
    const failure = primary.sdkFailure.identityFailure;
    if (failure.kind === "http") {
      return {
        phase: "sdk_session",
        reason: [401, 403].includes(failure.httpStatus) ? "auth" : "http_error",
        summary: primary.message,
      };
    }
    return {
      phase: "sdk_session",
      reason: failure.kind === "timeout" ? "timeout" : "sdk_error",
      summary: primary.message,
    };
  }
  if (
    cause instanceof MemberWorkerFailure &&
    cause.operation === "readiness.native" &&
    cause.reason === "not-ready"
  ) {
    return {
      phase: "worker",
      reason: "worker_unavailable",
      summary: "The private worker did not report native readiness (not-ready).",
    };
  }
  if (error instanceof AutomationNotificationIncomplete) {
    return {
      phase: "tool",
      reason: "delivery_failed",
      toolName: error.pending === "decide" ? NOTIFICATION_DECISION_TOOL_NAME : "sessions_send",
      summary: error.message,
    };
  }
  switch (error.code) {
    case "main_journal_resume_failed":
    case "main_journal_open_failed":
      return { phase: "sdk_session", reason: "sdk_error", summary: error.message };
    case "storage_full":
      return { phase: "persistence", reason: "disk_full", summary: "Storage is full." };
    case "save_failed":
    case "result_failed":
      return {
        phase: "persistence",
        reason: "save_failed",
        summary: "The result could not be saved.",
      };
    case "interrupted":
      return { phase, reason: "interrupted", summary: "The turn was interrupted." };
    case "release":
      return { phase, reason: "interrupted", summary: error.message };
    case "native_tool_not_admitted":
    case "native_tool_duplicate":
      return { phase: "tool", reason: "tool_error", summary: error.message };
    case "script_worker_failed":
      if (error instanceof MemberWorkerFailure && error.reason === "invalid-native-reply") {
        return {
          phase: "sdk_session",
          reason: "sdk_error",
          summary: "The private worker returned an invalid session reply.",
        };
      }
      return error instanceof MemberWorkerFailure &&
        ["capacity", "not-ready"].includes(error.reason)
        ? { phase: "worker", reason: "worker_unavailable", summary: "No private worker was ready." }
        : {
            phase: "worker",
            reason: "worker_error",
            summary: "The private worker could not run the request.",
          };
    case "script_unavailable":
    case "script_transport_unavailable":
    case "worker_busy":
      return {
        phase: "worker",
        reason: "worker_unavailable",
        summary: "The private worker was unavailable.",
      };
    case "provider_timeout":
      return providerTurnIssue({ reason: "timeout", status: null });
    case "provider_failed":
      if (error.providerRefusal) {
        return { ...providerTurnIssue(error.providerRefusal), summary: error.message };
      }
      break;
    case "provider_busy":
      if (error.providerRefusal) {
        return { ...providerTurnIssue(error.providerRefusal), summary: error.message };
      }
      return providerTurnIssue({ reason: "overloaded", status: null });
    case "provider_rate_limited":
    case "rate_limit":
      return providerTurnIssue({ reason: "rate_limit", status: null });
    case "model_unavailable":
    case "provider_unavailable":
    case "model_account_grant_unavailable":
      return providerTurnIssue({ reason: "model_unavailable", status: null });
    case "model_account_grant_revoked":
      return {
        phase: "admission",
        reason: "model_access_revoked",
        summary: "Access to this model was revoked.",
      };
    case "provider_credential_required":
    case "provider_credential_expired":
    case "model_account_reconnect_required":
      return { phase: "provider_request", reason: "auth", summary: error.message };
    case "provider_rejected":
      return providerTurnIssue({ reason: "auth", status: null });
    case "plan_limit":
    case "delegated_limit_reached":
      return providerTurnIssue({ reason: "plan_limit", status: null });
    case "chat_too_long":
      return providerTurnIssue({ reason: "context_window", status: null });
    case "operation_failed":
      if (phase === "stream") {
        return {
          phase,
          reason: "stream_error",
          summary: "The response stopped after the model began answering.",
        };
      }
      if (phase === "sdk_session") {
        return { phase, reason: "sdk_error", summary: "The model session failed." };
      }
      break;
    default:
      break;
  }
  if (phase === "persistence") {
    return { phase, reason: "save_failed", summary: "The result could not be saved." };
  }
  if (phase === "admission" && error instanceof ProtectedRequestFieldError) {
    return {
      phase,
      reason: "admission_rejected",
      summary: `The request field "${error.field}" was invalid.`,
    };
  }
  return phase === "admission"
    ? { phase, reason: "admission_rejected", summary: "The turn could not start." }
    : { phase, reason: "response_failed", summary: "The turn could not finish." };
}

function requestIssue(record: TerminalModelRequestMetadata): Issue | undefined {
  const status = record.httpStatus ?? null;
  if (status === 429 || record.outcome === "rate_limit") {
    return providerTurnIssue({ reason: "rate_limit", status });
  }
  if (record.outcome === "timeout" || status === 408) {
    return providerTurnIssue({ reason: "timeout", status });
  }
  if (status === 401 || status === 403) {
    return providerTurnIssue({ reason: "auth", status });
  }
  if (status !== null && status >= 400) {
    return providerTurnIssue({
      reason: status === 503 ? "overloaded" : status >= 500 ? "server_error" : "http_error",
      status,
    });
  }
  return undefined;
}

export function turnDiagnostics(
  runId: string,
  durationMs: number,
  requests: readonly TerminalModelRequestMetadata[],
  attemptIssues: ReadonlyMap<string, Issue>,
  issue?: Issue,
  degradedIssue?: Issue,
  notices?: {
    webSearchUnavailable?: true;
    browserPreparationFailure?: ProtectedBrowserPreparationFailure;
  },
): ProtectedTurnDiagnostics | undefined {
  const { webSearchUnavailable, browserPreparationFailure } = notices ?? {};
  const attempts = requests.flatMap((request) => {
    if (!request.provider || !request.model) {
      return [];
    }
    const failure = attemptIssues.get(request.requestId) ?? requestIssue(request);
    return [
      {
        provider: request.provider,
        model: request.model,
        durationMs: request.wallDurationMs === null ? null : Math.round(request.wallDurationMs),
        ...(failure && { issue: failure }),
      },
    ];
  });
  const primaryIssue =
    ((issue?.phase === "provider_request" && !issue.httpStatus) || issue?.reason === "sdk_error"
      ? attempts.at(-1)?.issue
      : undefined) ??
    issue ??
    attempts.find((attempt) => attempt.issue)?.issue ??
    degradedIssue;
  if (primaryIssue) {
    return {
      runId,
      durationMs,
      outcome: issue ? "failed" : "degraded",
      issue: primaryIssue,
      attempts,
      ...(webSearchUnavailable && { webSearchUnavailable }),
      ...(browserPreparationFailure && { browserPreparationFailure }),
    };
  }
  return webSearchUnavailable
    ? {
        runId,
        durationMs,
        outcome: "complete",
        attempts: [],
        webSearchUnavailable,
        ...(browserPreparationFailure && { browserPreparationFailure }),
      }
    : browserPreparationFailure
      ? { runId, durationMs, outcome: "complete", attempts: [], browserPreparationFailure }
      : undefined;
}

const toolHttpExplanations = new Map([
  [401, "was refused access"],
  [403, "was refused access"],
  [408, "timed out"],
  [429, "was rate limited"],
  [504, "timed out"],
]);
// Activity reasons are open codes, so unknown or inherited keys must not match.
const toolFailureExplanations = new Map<string, string>(
  Object.entries({
    invalid_arguments: "rejected the request details",
    unavailable: "was not available",
    permission_denied: "was refused permission",
    timeout: "timed out",
    interrupted: "was interrupted",
    result_too_large: "returned more data than could be shown",
    shell_session_gone: "could not find the shell session",
    path_not_found: "could not find the requested path",
    mcp_connection_closed: "lost its connection to the tool server",
    mcp_internal_error: "received an internal error from the tool server",
    rate_limited: "was rate limited",
    tool_reported_error: "was turned down by the tool server, which explained why",
    sdk_error_without_cause: "failed without a cause the SDK could identify",
    sdk_error_not_reported: "failed without error details from the SDK",
    error_result: "returned an error",
    http_error: "received an error",
    exception: "failed with an internal error",
  } satisfies Partial<Record<ProtectedToolFailureEvidence["reason"], string>>),
);

type NativeFetchFailureCode = Static<typeof NativeFetchFailureCodeSchema>;

// The SDK reports every web_fetch failure as an exception; the classified cause is specific.
// Saved rows carry the code as an open string, so codes this build does not know fall through.
const fetchFailureExplanations: ReadonlyMap<string, string> = new Map(
  Object.entries({
    invalid_url: "was given an invalid URL",
    dns: "could not resolve the server name",
    timeout: "timed out",
    connection: "could not connect to the server",
    tls: "could not make a secure connection to the server",
    response_body: "could not read the response body",
    interrupted: "was interrupted",
    permission_denied: "was refused permission to fetch the URL",
    blocked_address: "was blocked from fetching a private or reserved address",
    redirect: "could not follow a redirect",
    body_too_large: "received a response larger than its size limit",
  } satisfies Partial<Record<NativeFetchFailureCode, string>>),
);

export function toolTurnIssue(
  tool: string,
  status?: number,
  browserFailure?: Issue["browserFailure"],
  failureReason?: string,
  fetchFailure?: string,
): Issue {
  const toolName = /^[A-Za-z0-9_.:-]{1,128}$/u.test(tool) ? tool : undefined;
  const httpStatus =
    status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : undefined;
  const label = toolName ?? "The tool";
  const explanation =
    (httpStatus ? (toolHttpExplanations.get(httpStatus) ?? "received an error") : undefined) ??
    (fetchFailure && fetchFailureExplanations.get(fetchFailure)) ??
    (failureReason && toolFailureExplanations.get(failureReason)) ??
    "failed without a specific error";
  return {
    phase: "tool",
    reason: "tool_error",
    summary: browserFailure
      ? `${label} failed: ${nativeBrowserFailureReason(browserFailure.cause)}${browserFailure.rpcPhase ? ` during MCP ${browserFailure.rpcPhase}` : ""}.`
      : `${label} ${explanation}${httpStatus ? ` (HTTP ${httpStatus})` : ""}.`,
    ...(toolName && { toolName }),
    ...(httpStatus !== undefined && { httpStatus }),
    ...(browserFailure && { browserFailure }),
  };
}
