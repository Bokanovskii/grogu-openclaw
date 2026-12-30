import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { id, node } from "./protected-fields.js";

export const ProtectedFetchOutcomeSchema = Type.Union([
  Type.Literal("blocked"),
  Type.Literal("not_found"),
  Type.Literal("empty"),
  Type.Literal("javascript_shell"),
  Type.Literal("raw_html"),
]);
export const NativeFetchFailureCodeSchema = Type.Enum([
  "http",
  "invalid_url",
  "dns",
  "timeout",
  "connection",
  "tls",
  "response_body",
  "interrupted",
  "permission_denied",
  "blocked_address",
  "redirect",
  "body_too_large",
  "unclassified",
  "sdk_error_without_cause",
  "sdk_error_not_reported",
]);

const modelCallTimingValue = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const NativeSdkModelCallTimingSchema = node({
  model: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9._/-]{1,128}$" })),
  outcome: Type.Enum(["complete", "failed"]),
  startAtMs: Type.Optional(modelCallTimingValue),
  firstOutputAtMs: Type.Optional(modelCallTimingValue),
  endAtMs: modelCallTimingValue,
  inputTokens: Type.Optional(modelCallTimingValue),
  outputTokens: Type.Optional(modelCallTimingValue),
  cacheReadTokens: Type.Optional(modelCallTimingValue),
  cacheWriteTokens: Type.Optional(modelCallTimingValue),
  failureKind: Type.Optional(Type.Enum(["api", "transport", "unreported"])),
  httpStatus: Type.Optional(Type.Integer({ minimum: 400, maximum: 599 })),
});
export type NativeSdkModelCallTiming = Static<typeof NativeSdkModelCallTimingSchema>;
export const protectedModelCallTimingLimit = 128;
export const ProtectedModelCallTimingsSchema = node({
  calls: Type.Array(
    node({
      ...NativeSdkModelCallTimingSchema.properties,
      gapBeforeMs: Type.Optional(modelCallTimingValue),
    }),
    { maxItems: protectedModelCallTimingLimit },
  ),
  truncated: Type.Boolean(),
});
export type ProtectedModelCallTimings = Static<typeof ProtectedModelCallTimingsSchema>;

export const NativeSparkyGuestCloseSchema = node({
  stage: Type.Enum(["queued", "reading_body", "publishing", "waiting_for_headers"]),
  closer: Type.Enum(["sdk_peer", "guest", "host"]),
  closedAtMs: modelCallTimingValue,
  waitMs: modelCallTimingValue,
  bodyBytes: modelCallTimingValue,
  declaredBytes: Type.Union([modelCallTimingValue, Type.Null()]),
  connectionRequest: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  activeCount: Type.Integer({ minimum: 0, maximum: 1 }),
  queuedCount: Type.Integer({ minimum: 0, maximum: 8 }),
});
export type NativeSparkyGuestClose = Static<typeof NativeSparkyGuestCloseSchema>;
export const sparkyGuestCloseLimit = 64;

// Why a tool call failed, as recorded on its receipt and its activity row.
export const ProtectedToolFailureReasonSchema = Type.Enum([
  "invalid_arguments",
  "unavailable",
  "permission_denied",
  "timeout",
  "interrupted",
  "http_error",
  "result_too_large",
  "shell_session_gone",
  "path_not_found",
  "mcp_connection_closed",
  "mcp_internal_error",
  "rate_limited",
  "tool_reported_error",
  "sdk_error_without_cause",
  "sdk_error_not_reported",
  "error_result",
  "exception",
  "unknown",
]);

const toolFailureFields = {
  errorClass: Type.Enum([
    "Error",
    "TypeError",
    "RangeError",
    "TimeoutError",
    "AbortError",
    "ToolInputError",
    "ProtectedError",
    "MemberWorkerFailure",
    "non-Error",
    "other",
  ]),
  reason: ProtectedToolFailureReasonSchema,
  field: Type.Optional(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_-]{0,63}$" })),
  argumentIssue: Type.Optional(
    node({
      kind: Type.Enum(["empty_object", "malformed_json"]),
      reportedBytes: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      finishReason: Type.Optional(
        Type.Enum(["length", "stop", "tool_calls", "content_filter", "other"]),
      ),
    }),
  ),
};
export const NativeSdkToolFailureSchema = node(toolFailureFields);
export const ProtectedToolValidationRuleSchema = Type.Enum([
  "required",
  "additionalProperties",
  "type",
  "const",
  "enum",
  "anyOf",
  "oneOf",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "other",
]);
export const ProtectedToolFailureEvidenceSchema = node({
  stage: Type.Enum(["sdk", "host"]),
  ...toolFailureFields,
  validationIssue: Type.Optional(
    node({
      rule: ProtectedToolValidationRuleSchema,
      fieldPath: Type.Optional(
        Type.String({ maxLength: 255, pattern: "^[A-Za-z_][A-Za-z0-9_.-]*$" }),
      ),
      size: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      limit: Type.Optional(Type.Number()),
    }),
  ),
});
export type ProtectedToolFailureEvidence = Static<typeof ProtectedToolFailureEvidenceSchema>;

export const ProtectedWorkerRefusalSchema = Type.Union([
  Type.Literal("invalid-request"),
  Type.Literal("capacity"),
  Type.Literal("storage-full"),
  Type.Literal("not-found"),
  Type.Literal("workspace-missing"),
  Type.Literal("workspace-open-failed"),
  Type.Literal("conflict"),
  Type.Literal("not-ready"),
  Type.Literal("filesystem-unavailable"),
  Type.Literal("execution-failed"),
  Type.Literal("internal-error"),
]);
const workspaceOpenStage =
  "(cgroup|image-open|fallocate|mountpoint|mkfs|loop|mount|ownership|file-worker)";
export const WorkspaceOpenDiagnosticSchema = Type.String({
  pattern: `^${workspaceOpenStage}:(errno-(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])|io|timeout|value-error|refused)$`,
});
export const WorkspaceOpenCapacitySchema = Type.String({
  pattern: `^(admission:(image-maintenance|member-warm-custody|workspace-custody|memory-shrink|memory-pressure|scratch-reserve|startup-memory)|loop:busy|${workspaceOpenStage}:errno-28)$`,
});
export const ProtectedWorkerTerminationSchema = node({
  exitCode: Type.Integer({ minimum: 1, maximum: 255 }),
  errorClass: Type.Union([
    Type.Literal("boot_clock_outside_interval"),
    Type.Literal("guest_exchange_unconfirmed"),
  ]),
});
export const ProtectedWorkerAdmissionTerminationSchema = node({
  stage: Type.Union([Type.Literal("launch"), Type.Literal("bind"), Type.Literal("early-exit")]),
  exitCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
  signal: Type.Optional(Type.Integer({ minimum: 1, maximum: 127 })),
  stderr: Type.Optional(Type.Union([Type.Literal("runtime-failed"), Type.Literal("unclassified")])),
});
export const WorkerStartupOperationSchema = Type.Union([
  Type.Literal("control.reserve"),
  Type.Literal("readiness"),
  Type.Literal("readiness.native"),
  Type.Literal("readiness.nativeJournal"),
  Type.Literal("workspace.open"),
  Type.Literal("native.start"),
  Type.Literal("native.journal.restore"),
  Type.Literal("native.exchange"),
]);
export type WorkerStartupOperation = Static<typeof WorkerStartupOperationSchema>;
export const WorkerStartupControlPhaseSchema = Type.Union([
  Type.Literal("connect"),
  Type.Literal("write"),
  Type.Literal("reply"),
  Type.Literal("admission"),
]);
export const WorkerStartupTransportReasonSchema = Type.Union([
  Type.Literal("service-identity"),
  Type.Literal("endpoint-directory-custody"),
  Type.Literal("endpoint-socket-custody"),
  Type.Literal("endpoint-custody-timeout"),
  Type.Literal("endpoint-changed"),
  Type.Literal("request-size"),
  Type.Literal("request-too-deep"),
  Type.Literal("invalid-frame-size"),
  Type.Literal("trailing-frame-bytes"),
  Type.Literal("invalid-frame-encoding"),
]);
export const NativeJournalOpenReasonSchema = Type.Union([
  Type.Literal("provider_registry"),
  Type.Literal("github_identity"),
  Type.Literal("model_admission"),
  Type.Literal("journal_state"),
  Type.Literal("unexpected"),
]);
export const NativeSparePreparationPhaseSchema = Type.Union([
  Type.Literal("session"),
  Type.Literal("model-catalog"),
  Type.Literal("github-catalog"),
  Type.Literal("github-auth"),
  Type.Literal("github-tools"),
]);
export const NativeExchangeFailureReasonSchema = Type.Union([
  NativeJournalOpenReasonSchema,
  NativeSparePreparationPhaseSchema,
  Type.Literal("resume-miss"),
  Type.Literal("github-tools-unavailable"),
  Type.Literal("github-search-startup-timeout"),
  Type.Literal("invalid-native-reply"),
  Type.Literal("operation-cancelled"),
  Type.Literal("exchange-deadline"),
  Type.Literal("exchange-exception"),
]);
export const WorkerWorkspaceCloseRefusalSchema = Type.Union([
  Type.Literal("workspace-scratch-retained"),
  Type.Literal("workspace-close-unconfirmed"),
]);
// Report-reader evidence, separate from the member-facing issue schema.
export const protectedWorkerStartFailureSchema = Type.Union([
  node({
    operation: Type.Literal("control.reserve"),
    refusalReason: Type.Literal("capacity"),
    errorClass: Type.Literal("control_reserve"),
  }),
  node({
    operation: Type.Literal("workspace.open"),
    refusalReason: Type.Literal("capacity"),
    errorClass: Type.Literal("worker_refusal"),
    workspaceOpenDiagnostic: Type.Optional(WorkspaceOpenCapacitySchema),
  }),
  node({
    operation: Type.Literal("workspace.open"),
    refusalReason: Type.Literal("storage-full"),
    errorClass: Type.Literal("worker_refusal"),
    workspaceOpenDiagnostic: Type.Optional(
      Type.Union([
        Type.Literal("admission:scratch-reserve"),
        Type.Literal("admission:journal-limit"),
      ]),
    ),
  }),
  node({
    operation: Type.Literal("workspace.open"),
    refusalReason: Type.Literal("workspace-open-failed"),
    errorClass: Type.Literal("worker_refusal"),
    workspaceOpenDiagnostic: WorkspaceOpenDiagnosticSchema,
  }),
  node({
    operation: Type.Literal("workspace.close"),
    refusalReason: WorkerWorkspaceCloseRefusalSchema,
    errorClass: Type.Literal("worker_refusal"),
  }),
  node({
    operation: Type.Literal("native.start"),
    refusalReason: Type.Literal("execution-failed"),
    ...ProtectedWorkerTerminationSchema.properties,
  }),
  node({
    operation: Type.Literal("native.exchange"),
    refusalReason: Type.Literal("execution-failed"),
    errorClass: Type.Literal("worker_admission_failed"),
    ...ProtectedWorkerAdmissionTerminationSchema.properties,
  }),
  node({
    operation: Type.Literal("native.exchange"),
    refusalReason: NativeExchangeFailureReasonSchema,
    errorClass: Type.Literal("native_exchange_failed"),
    identityKind: Type.Optional(Type.Enum(["network", "timeout", "http"])),
    httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
  }),
  node({
    operation: WorkerStartupOperationSchema,
    refusalReason: ProtectedWorkerRefusalSchema,
    errorClass: Type.Literal("worker_refusal"),
  }),
  node({
    operation: WorkerStartupOperationSchema,
    refusalReason: Type.Literal("connection-lost"),
    errorClass: Type.Literal("control_disconnected"),
  }),
  node({
    operation: WorkerStartupOperationSchema,
    refusalReason: Type.Literal("control-timeout"),
    errorClass: Type.Literal("control_timeout"),
    controlPhase: WorkerStartupControlPhaseSchema,
  }),
  node({
    operation: WorkerStartupOperationSchema,
    refusalReason: WorkerStartupTransportReasonSchema,
    errorClass: Type.Literal("transport_refusal"),
  }),
  node({
    operation: WorkerStartupOperationSchema,
    refusalReason: Type.Literal("unknown"),
    errorClass: Type.Literal("unclassified"),
  }),
]);
export type ProtectedWorkerStartFailure = Static<typeof protectedWorkerStartFailureSchema>;
const workerStartFailurePrefix = "worker-start:";
export const serializeProtectedWorkerStartFailure = (value: ProtectedWorkerStartFailure) =>
  `${workerStartFailurePrefix}${JSON.stringify(value)}`;
export function parseProtectedWorkerStartFailure(value: string | null) {
  if (!value?.startsWith(workerStartFailurePrefix)) {
    return undefined;
  }
  const failure: unknown = JSON.parse(value.slice(workerStartFailurePrefix.length));
  if (!Value.Check(protectedWorkerStartFailureSchema, failure)) {
    throw new Error("Stored protected worker start failure is invalid.");
  }
  return failure;
}

export const ProtectedBrowserFailureEvidenceSchema = node({
  stage: Type.Union([
    Type.Literal("open"),
    Type.Literal("navigate"),
    Type.Literal("wait"),
    Type.Literal("click"),
    Type.Literal("snapshot"),
    Type.Literal("evaluate"),
    Type.Literal("action"),
  ]),
  rpcPhase: Type.Optional(
    Type.Union([
      Type.Literal("initialize"),
      Type.Literal("readiness"),
      Type.Literal("start"),
      Type.Literal("discover"),
    ]),
  ),
  errorClass: Type.Optional(
    Type.Union([
      Type.Literal("Error"),
      Type.Literal("TypeError"),
      Type.Literal("SyntaxError"),
      Type.Literal("ReferenceError"),
      Type.Literal("RangeError"),
      Type.Literal("TimeoutError"),
      Type.Literal("AbortError"),
      Type.Literal("McpError"),
      Type.Literal("other"),
    ]),
  ),
  cause: Type.Union([
    Type.Literal("no-page"),
    Type.Literal("closed"),
    Type.Literal("timeout"),
    Type.Literal("not-actionable"),
    Type.Literal("input-timeout"),
    Type.Literal("navigation-timeout"),
    Type.Literal("navigation-in-progress"),
    Type.Literal("target-missing"),
    Type.Literal("page-crashed"),
    Type.Literal("page-unresponsive"),
    Type.Literal("browser-restarted"),
    Type.Literal("network-error"),
    Type.Literal("backend-timeout"),
    Type.Literal("mcp-timeout"),
    Type.Literal("mcp-transport-closed"),
    Type.Literal("mcp-error"),
    Type.Literal("invalid-arguments"),
    Type.Literal("exception"),
    Type.Literal("error-result"),
    Type.Literal("sdk-error-not-reported"),
    Type.Literal("unknown"),
  ]),
  durationMs: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  errorMessage: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
});
export type ProtectedBrowserFailureEvidence = Static<typeof ProtectedBrowserFailureEvidenceSchema>;

export const ProtectedSdkIdentityFailureSchema = Type.Union([
  node({
    endpoint: Type.Literal("copilot_user"),
    kind: Type.Literal("http"),
    httpStatus: Type.Integer({ minimum: 400, maximum: 599 }),
    bodyBytes: Type.Integer({ minimum: 0, maximum: 1_024 }),
    bodyCode: Type.Optional(
      Type.Enum([
        "bad_credentials",
        "requires_authentication",
        "token_not_permitted",
        "integration_not_permitted",
        "internal_server_error",
        "service_unavailable",
        "bad_gateway",
        "gateway_timeout",
      ]),
    ),
  }),
  node({
    endpoint: Type.Literal("copilot_user"),
    kind: Type.Enum(["network", "timeout"]),
  }),
]);
export type ProtectedSdkIdentityFailure = Static<typeof ProtectedSdkIdentityFailureSchema>;

export const ProtectedTurnIssueSchema = node({
  phase: Type.Union([
    Type.Literal("admission"),
    Type.Literal("worker"),
    Type.Literal("sdk_session"),
    Type.Literal("provider_request"),
    Type.Literal("tool"),
    Type.Literal("stream"),
    Type.Literal("persistence"),
  ]),
  reason: Type.Union([
    Type.Literal("timeout"),
    Type.Literal("stall"),
    Type.Literal("rate_limit"),
    Type.Literal("overloaded"),
    Type.Literal("server_error"),
    Type.Literal("http_error"),
    Type.Literal("model_unavailable"),
    Type.Literal("model_access_revoked"),
    Type.Literal("context_window"),
    Type.Literal("auth"),
    Type.Literal("policy_block"),
    Type.Literal("plan_limit"),
    Type.Literal("tool_error"),
    Type.Literal("worker_died"),
    Type.Literal("worker_error"),
    Type.Literal("worker_unavailable"),
    Type.Literal("sdk_error"),
    Type.Literal("stream_error"),
    Type.Literal("stream_disconnected"),
    Type.Literal("no_response"),
    Type.Literal("disk_full"),
    Type.Literal("save_failed"),
    Type.Literal("delivery_failed"),
    Type.Literal("admission_rejected"),
    Type.Literal("interrupted"),
    Type.Literal("response_failed"),
  ]),
  summary: Type.String({ minLength: 1, maxLength: 200 }),
  httpStatus: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  toolName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  browserFailure: Type.Optional(ProtectedBrowserFailureEvidenceSchema),
});

export const ProtectedMissingToolsSchema = Type.Array(
  node({
    name: Type.String({ pattern: "^[A-Za-z0-9_./:-]{1,128}$" }),
    reason: Type.Optional(
      Type.Enum([
        "missing_from_sdk_catalog",
        "github_search_startup_timeout",
        "github_search_startup_failed",
      ]),
    ),
  }),
  { minItems: 1, maxItems: 96 },
);
export type ProtectedMissingTools = Static<typeof ProtectedMissingToolsSchema>;

const protectedTurnIssueIdentity = {
  runId: id,
  outcome: Type.Union([Type.Literal("failed"), Type.Literal("degraded")]),
  missingTools: Type.Optional(ProtectedMissingToolsSchema),
  webSearchUnavailable: Type.Optional(Type.Literal(true)),
};
const protectedTurnNoticeIdentity = {
  runId: id,
  outcome: Type.Literal("complete"),
};
const protectedLegacySearchNoticeIdentity = {
  ...protectedTurnNoticeIdentity,
  missingTools: Type.Optional(Type.Never()),
  webSearchUnavailable: Type.Literal(true),
};
const protectedMissingToolsNoticeIdentity = {
  ...protectedTurnNoticeIdentity,
  missingTools: ProtectedMissingToolsSchema,
  webSearchUnavailable: Type.Optional(Type.Never()),
};
export const ProtectedBrowserPreparationFailureSchema = node({
  phase: Type.Literal("browser-discovery"),
  durationMs: Type.Integer({ minimum: 0 }),
  message: Type.String({ minLength: 1, maxLength: 240 }),
});
export type ProtectedBrowserPreparationFailure = Static<
  typeof ProtectedBrowserPreparationFailureSchema
>;

export const ProtectedLatestTurnIssueSchema = Type.Union([
  node(protectedTurnIssueIdentity),
  node(protectedMissingToolsNoticeIdentity),
  node(protectedLegacySearchNoticeIdentity),
]);
const turnDiagnosticFacts = {
  durationMs: Type.Integer({ minimum: 0 }),
  browserPreparationFailure: Type.Optional(ProtectedBrowserPreparationFailureSchema),
  attempts: Type.Array(
    node({
      provider: Type.String(),
      model: Type.String(),
      durationMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
      issue: Type.Optional(ProtectedTurnIssueSchema),
    }),
  ),
};
const turnProblemDiagnostics = node({
  ...turnDiagnosticFacts,
  ...protectedTurnIssueIdentity,
  issue: ProtectedTurnIssueSchema,
});
export const ProtectedTurnDiagnosticsSchema = Type.Union([
  turnProblemDiagnostics,
  node({
    ...turnDiagnosticFacts,
    ...protectedMissingToolsNoticeIdentity,
    issue: Type.Optional(Type.Never()),
  }),
  node({
    ...turnDiagnosticFacts,
    ...protectedLegacySearchNoticeIdentity,
    issue: Type.Optional(Type.Never()),
  }),
  node({
    ...turnDiagnosticFacts,
    runId: id,
    outcome: Type.Literal("complete"),
    browserPreparationFailure: ProtectedBrowserPreparationFailureSchema,
    missingTools: Type.Optional(Type.Never()),
    webSearchUnavailable: Type.Optional(Type.Never()),
    issue: Type.Optional(Type.Never()),
  }),
]);

export type ProtectedTurnIssue = Static<typeof ProtectedTurnIssueSchema>;
export type ProtectedLatestTurnIssue = Static<typeof ProtectedLatestTurnIssueSchema>;
export type ProtectedTurnDiagnostics = Static<typeof ProtectedTurnDiagnosticsSchema>;
export const ProtectedChatTurnDiagnosticsResponseSchema = node({
  diagnostics: Type.Array(ProtectedTurnDiagnosticsSchema, { maxItems: 50 }),
});
export const isProtectedTurnDiagnostics = (value: unknown): value is ProtectedTurnDiagnostics =>
  Value.Check(ProtectedTurnDiagnosticsSchema, value);
