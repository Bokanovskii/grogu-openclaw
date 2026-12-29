import type { DatabaseSync } from "node:sqlite";
import { sql } from "kysely";
import {
  isProtectedTurnDiagnostics,
  type ProtectedTurnDiagnostics,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";
import * as feedbackContract from "./protected-feedback-contract.js";
import type { ProtectedReportFailure } from "./protected-report-failure.js";
import {
  isProtectedRunDetails,
  storedRunFacts,
  type ProtectedRunDetails,
} from "./protected-run-details.js";
import { isActiveMember } from "./protected-sharing.js";
import {
  encodeProtectedToolEvidence,
  parseProtectedToolEvidence,
  type ProtectedToolEvidence,
} from "./protected-tool-telemetry.js";

export type ProtectedFeedbackRating = "up" | "down";
export type ProtectedFeedbackStatus = "open" | "reviewed";
export type ProtectedFeedbackEvidenceState = "available" | "deleted" | "member_removed";

export type FeedbackDatabase = {
  user_profiles: { id: string; display_name: string | null };
  protected_feedback_runs: {
    id: string;
    profile_id: string;
    member_label: string;
    created_at: number;
    feature: string;
    origin: "chat" | "automation" | "research" | null;
    agent_id: string | null;
    provider: string | null;
    model: string | null;
    status: "complete" | "failed" | "stopped";
    chat_id: string | null;
    response_id: string | null;
    error_code: string | null;
    error_diagnostic: string | null;
    diagnostics_json: string | null;
    tool_calls_json: string | null;
    request_id: string | null;
    run_details_json: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_write_tokens: number | null;
    total_tokens: number | null;
    reasoning_summary_chars: number | null;
    admission_ms: number | null;
    provider_start_ms: number | null;
    first_output_ms: number | null;
    first_visible_ms: number | null;
    completion_ms: number;
    files_json: string;
  };
  protected_feedback_requests: {
    id: string;
    run_id: string;
    provider: string | null;
    model: string | null;
    outcome: string | null;
    usage_source: string | null;
    wall_duration_ms: number | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_write_tokens: number | null;
    reasoning_tokens: number | null;
    output_limit_stops: number | null;
  };
  protected_feedback_reports: {
    id: string;
    submission_id: string;
    profile_id: string;
    chat_id: string;
    response_id: string;
    run_id: string | null;
    automation_id: string | null;
    automation_run_id: string | null;
    provider: string | null;
    model: string | null;
    agent_id: string | null;
    category: string;
    failure_json: string | null;
    description: string;
    status: ProtectedFeedbackStatus;
    evidence_state: ProtectedFeedbackEvidenceState;
    created_at: number;
    reviewed_at: number | null;
  };
  protected_response_feedback: {
    profile_id: string;
    chat_id: string;
    response_id: string;
    rating: ProtectedFeedbackRating | null;
    report_id: string | null;
    updated_at: number;
  };
  protected_report_chat_evidence: {
    report_id: string;
    reference: string | null;
  };
};

const ensureSchema = createOpenClawStateSchemaEnsurer({
  table: "protected_feedback_runs",
  migrateExistingTables: [
    "protected_feedback_runs",
    "protected_feedback_requests",
    "protected_feedback_reports",
  ],
  additionalTables: [
    "protected_feedback_requests",
    "protected_feedback_reports",
    "protected_response_feedback",
    "protected_report_chat_evidence",
  ],
  indexes: [
    "idx_protected_feedback_runs_created",
    "idx_protected_feedback_runs_profile",
    "idx_protected_feedback_runs_response",
    "idx_protected_feedback_runs_evidence",
    "idx_protected_feedback_requests_run",
    "idx_protected_feedback_reports_status",
    "idx_protected_feedback_reports_member",
    "idx_protected_feedback_reports_created",
    "idx_protected_feedback_reports_run",
    "idx_protected_response_feedback_chat",
  ],
  endMarker:
    "CREATE INDEX IF NOT EXISTS idx_protected_response_feedback_chat\n  ON protected_response_feedback(profile_id, chat_id, response_id);\n",
  operationLabel: "protected.feedback.schema",
});

export function ensureProtectedFeedbackSchema(database: OpenClawStateDatabase) {
  ensureSchema({ database, path: database.path });
}

export type ProtectedModelRequestMetadata = {
  requestId: string;
  provider: string | null;
  model: string | null;
  outcome: string | null;
  usageSource: string | null;
  wallDurationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  outputLimitStops?: number;
};

export type ProtectedProducedFile = {
  id: string;
  name: string;
  size: number;
  origin: "produced";
};

export type ProtectedReportChatReference = {
  source?: "sdk-journal" | "saved-chat";
  journalCount?: number;
  title: string;
  eventCount: number;
  digest: string;
  capturedAt: number;
  files: ProtectedProducedFile[];
};

export type ProtectedTurnTelemetryInput = {
  id: string;
  requestId?: string;
  refusedModel?: { provider: string; id: string };
  runDetails?: ProtectedRunDetails;
  profileId: string;
  memberLabel: string;
  createdAt: number;
  origin?: "chat" | "automation" | "research";
  agentId: string | null;
  status: "complete" | "failed" | "stopped";
  chatId: string | null;
  responseId: string | null;
  errorCode: string | null;
  errorDiagnostic?: string;
  diagnostics?: ProtectedTurnDiagnostics;
  toolCalls?: ProtectedToolEvidence;
  reasoningSummaryChars: number | null;
  admissionMs: number | null;
  providerStartMs: number | null;
  firstOutputMs: number | null;
  firstVisibleMs: number | null;
  completionMs: number;
  files: readonly ProtectedProducedFile[];
  requests: readonly ProtectedModelRequestMetadata[];
  storageOverheadBytes: number;
};

export type ProtectedStoredDataEntry = { id: string; profileId: string; bytes: number };
export type ProtectedStoredDataRetirement =
  | { removed: ProtectedStoredDataEntry; retained?: ProtectedStoredDataEntry; reusable?: never }
  | { removed: ProtectedStoredDataEntry; reusable: true; retained?: never };

export function protectedRatingStorageEntry(input: {
  profileId: string;
  chatId: string;
  responseId: string;
  storageOverheadBytes: number;
}): ProtectedStoredDataEntry {
  return {
    id: `feedback:${input.chatId}:${input.responseId}`,
    profileId: input.profileId,
    bytes:
      input.storageOverheadBytes +
      Buffer.byteLength(input.profileId) +
      Buffer.byteLength(input.chatId) +
      Buffer.byteLength(input.responseId) +
      64,
  };
}

export type ProtectedFeedbackValue = {
  responseId: string;
  rating: ProtectedFeedbackRating | null;
  reportId: string | null;
};

export type ProtectedReportSummary = {
  id: string;
  status: ProtectedFeedbackStatus;
  excerpt: string;
  createdAt: number;
  reviewedAt: number | null;
  member: { personId: string; displayName: string };
  provider: string | null;
  model: string | null;
  agentId: string | null;
  evidence: ProtectedFeedbackEvidenceState | "expired";
};

export type ProtectedReportRecord = ProtectedReportSummary & {
  description: string;
  chatId: string;
  responseId: string | null;
  failure?: ProtectedReportFailure;
  runId: string | null;
  automation?: { automationId: string; runId: string };
  metrics: ProtectedTelemetryRun | null;
  files: ProtectedProducedFile[];
  chatIncluded?: boolean;
  chatReference?: ProtectedReportChatReference | null;
};

export type ProtectedTelemetryRun = {
  id: string;
  at: number;
  personId: string;
  memberLabel: string;
  feature: string;
  agentId: string | null;
  provider: string | null;
  model: string | null;
  status: "complete" | "failed" | "stopped";
  chatId: string | null;
  responseId: string | null;
  errorCode: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  contextTokens: number | null;
  /** How the Send got its worker: claimed, joined, cold:<miss reason>, or none. */
  worker: string | null;
  /** Worker lookup until a claimed or newly started worker was ready for the Send. */
  queueWaitMs: number | null;
  /** Last reply text until the done event reached the client (journal commit and close). */
  deliveryMs: number | null;
  reasoningSummaryChars: number | null;
  admissionMs: number | null;
  providerStartMs: number | null;
  firstOutputMs: number | null;
  firstVisibleMs: number | null;
  completionMs: number | null;
};

type StoredRun = FeedbackDatabase["protected_feedback_runs"];
export const clearedProtectedRunEvidence = {
  chat_id: null,
  response_id: null,
  files_json: "[]",
  error_diagnostic: null,
  diagnostics_json: null,
  tool_calls_json: null,
  request_id: null,
  run_details_json: null,
};

export const protectedFeedbackDayMs = 24 * 60 * 60_000;
export const protectedFeedbackRetentionDays = 90;
export const protectedFeedbackRetentionMs = protectedFeedbackRetentionDays * protectedFeedbackDayMs;
export function readRetainedProtectedTurnEvidence(db: DatabaseSync, runId: string) {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Protected turn evidence requires an admitted database.");
  }
  if (!schema.tables.has("protected_feedback_runs")) {
    return undefined;
  }
  const row = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<FeedbackDatabase>(db)
      .selectFrom("protected_feedback_runs")
      .select(["tool_calls_json", "error_diagnostic", "status", "chat_id"])
      .where("id", "=", runId),
  ).rows[0];
  const toolEvidence = parseProtectedToolEvidence(row?.tool_calls_json ?? null);
  const sdkErrorDiagnostic =
    row?.status === "failed" &&
    row.chat_id &&
    row.error_diagnostic?.startsWith(feedbackContract.sdkErrorDiagnosticPrefix)
      ? row.error_diagnostic
      : undefined;
  return toolEvidence || sdkErrorDiagnostic ? { toolEvidence, sdkErrorDiagnostic } : undefined;
}
const nonNegativeInteger = (value: number | null) =>
  value === null || (Number.isSafeInteger(value) && value >= 0);

export class ProtectedTurnTelemetryRejected extends Error {
  constructor(readonly reason: "diagnostics_run_mismatch" | "invalid_contract") {
    super(`Protected turn telemetry rejected: ${reason}`);
  }
}

function assertTelemetry(input: ProtectedTurnTelemetryInput) {
  if (input.diagnostics !== undefined) {
    if (!isProtectedTurnDiagnostics(input.diagnostics)) {
      throw new ProtectedTurnTelemetryRejected("invalid_contract");
    }
    if (input.diagnostics.runId !== input.id) {
      throw new ProtectedTurnTelemetryRejected("diagnostics_run_mismatch");
    }
  }
  if (
    !feedbackContract.uuidPattern.test(input.id) ||
    (input.requestId !== undefined && !feedbackContract.uuidPattern.test(input.requestId)) ||
    (input.runDetails !== undefined && !isProtectedRunDetails(input.runDetails)) ||
    !input.profileId ||
    input.memberLabel.length > 200 ||
    !Number.isSafeInteger(input.createdAt) ||
    !Number.isSafeInteger(input.completionMs) ||
    input.completionMs < 0 ||
    !nonNegativeInteger(input.reasoningSummaryChars) ||
    !nonNegativeInteger(input.admissionMs) ||
    !nonNegativeInteger(input.providerStartMs) ||
    !nonNegativeInteger(input.firstOutputMs) ||
    !nonNegativeInteger(input.firstVisibleMs) ||
    !Number.isSafeInteger(input.storageOverheadBytes) ||
    input.storageOverheadBytes < 0 ||
    Buffer.byteLength(input.errorDiagnostic ?? "", "utf8") > 1024 ||
    input.requests.some(
      (request) =>
        !feedbackContract.uuidPattern.test(request.requestId) ||
        !nonNegativeInteger(request.wallDurationMs) ||
        !nonNegativeInteger(request.inputTokens) ||
        !nonNegativeInteger(request.outputTokens) ||
        !nonNegativeInteger(request.cacheReadTokens) ||
        !nonNegativeInteger(request.cacheWriteTokens) ||
        !nonNegativeInteger(request.reasoningTokens) ||
        !nonNegativeInteger(request.outputLimitStops ?? null),
    ) ||
    input.files.some(
      (file) =>
        !file.id ||
        file.id.length > 200 ||
        !file.name ||
        file.name.length > 200 ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.origin !== "produced",
    )
  ) {
    throw new ProtectedTurnTelemetryRejected("invalid_contract");
  }
}

function sumComplete(
  requests: readonly ProtectedModelRequestMetadata[],
  key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens",
) {
  if (requests.length === 0 || requests.some((request) => request[key] === null)) {
    return null;
  }
  const total = requests.reduce((sum, request) => sum + request[key]!, 0);
  return Number.isSafeInteger(total) ? total : null;
}

function uniqueAttribution(requests: readonly ProtectedModelRequestMetadata[]) {
  if (requests.length === 0 || requests.some((request) => !request.provider || !request.model)) {
    return { provider: null, model: null };
  }
  const first = requests[0]!;
  if (
    requests.some((request) => request.provider !== first.provider || request.model !== first.model)
  ) {
    return { provider: null, model: null };
  }
  return { provider: first.provider, model: first.model };
}

export { protectedReportRequestTarget } from "./protected-feedback-contract.js";

export function insertProtectedTurnTelemetry(
  db: DatabaseSync,
  input: ProtectedTurnTelemetryInput,
): ProtectedStoredDataEntry[] {
  assertTelemetry(input);
  const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
  const inputTokens = sumComplete(input.requests, "inputTokens");
  const outputTokens = sumComplete(input.requests, "outputTokens");
  const cacheReadTokens = sumComplete(input.requests, "cacheReadTokens");
  const cacheWriteTokens = sumComplete(input.requests, "cacheWriteTokens");
  const totalTokens =
    inputTokens !== null && outputTokens !== null
      ? Number.isSafeInteger(inputTokens + outputTokens)
        ? inputTokens + outputTokens
        : null
      : null;
  const attribution = uniqueAttribution(input.requests);
  const filesJson = JSON.stringify(input.files);
  const diagnosticsJson = input.diagnostics ? JSON.stringify(input.diagnostics) : null;
  const toolCallsJson = encodeProtectedToolEvidence(input.toolCalls);
  const runDetailsJson = input.runDetails ? JSON.stringify(input.runDetails) : null;
  executeSqliteQuerySync(
    db,
    queries.insertInto("protected_feedback_runs").values({
      id: input.id,
      profile_id: input.profileId,
      member_label: input.memberLabel,
      created_at: input.createdAt,
      feature: "chat",
      origin: input.origin ?? null,
      agent_id: input.agentId,
      provider: attribution.provider ?? input.refusedModel?.provider ?? null,
      model: attribution.model ?? input.refusedModel?.id ?? null,
      status: input.status,
      chat_id: input.chatId,
      response_id: input.responseId,
      error_code: input.errorCode,
      error_diagnostic: input.errorDiagnostic ?? null,
      diagnostics_json: diagnosticsJson,
      tool_calls_json: toolCallsJson,
      request_id: input.requestId ?? null,
      run_details_json: runDetailsJson,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      total_tokens: totalTokens,
      reasoning_summary_chars: input.reasoningSummaryChars,
      admission_ms: input.admissionMs,
      provider_start_ms: input.providerStartMs,
      first_output_ms: input.firstOutputMs,
      first_visible_ms: input.firstVisibleMs,
      completion_ms: input.completionMs,
      files_json: filesJson,
    }),
  );
  const requestEntries: ProtectedStoredDataEntry[] = [];
  for (const request of input.requests) {
    executeSqliteQuerySync(
      db,
      queries.insertInto("protected_feedback_requests").values({
        id: request.requestId,
        run_id: input.id,
        provider: request.provider,
        model: request.model,
        outcome: request.outcome,
        usage_source: request.usageSource,
        wall_duration_ms: request.wallDurationMs,
        input_tokens: request.inputTokens,
        output_tokens: request.outputTokens,
        cache_read_tokens: request.cacheReadTokens,
        cache_write_tokens: request.cacheWriteTokens,
        reasoning_tokens: request.reasoningTokens,
        output_limit_stops: request.outputLimitStops ?? null,
      }),
    );
    requestEntries.push({
      id: `request:${request.requestId}`,
      profileId: input.profileId,
      bytes:
        input.storageOverheadBytes +
        Buffer.byteLength(JSON.stringify(request), "utf8") +
        request.requestId.length,
    });
  }
  executeSqliteQuerySync(
    db,
    queries
      .updateTable("protected_feedback_reports")
      .set({
        run_id: input.id,
        provider: attribution.provider ?? input.refusedModel?.provider ?? null,
        model: attribution.model ?? input.refusedModel?.id ?? null,
        agent_id: input.agentId,
      })
      .where("profile_id", "=", input.profileId)
      .where("chat_id", "in", ["", input.chatId ?? ""])
      .where("response_id", "in", [
        input.responseId ?? "",
        input.origin === "chat" && input.requestId
          ? feedbackContract.protectedReportRequestTarget(input.requestId)
          : "",
      ])
      .where("run_id", "is", null),
  );
  return [
    {
      id: `run:${input.id}`,
      profileId: input.profileId,
      bytes:
        input.storageOverheadBytes +
        Buffer.byteLength(filesJson, "utf8") +
        Buffer.byteLength(input.memberLabel, "utf8") +
        Buffer.byteLength(input.errorDiagnostic ?? "", "utf8") +
        Buffer.byteLength(diagnosticsJson ?? "", "utf8") +
        Buffer.byteLength(toolCallsJson ?? "", "utf8") +
        Buffer.byteLength(runDetailsJson ?? "", "utf8") +
        (input.requestId?.length ?? 0) +
        input.id.length,
    },
    ...requestEntries,
  ];
}

export function parseProtectedTurnDiagnostics(
  value: string | null,
): ProtectedTurnDiagnostics | undefined {
  if (value === null) {
    return;
  }
  const diagnostics: unknown = JSON.parse(value);
  if (!isProtectedTurnDiagnostics(diagnostics)) {
    throw new Error("Stored protected turn diagnostics are invalid.");
  }
  return diagnostics;
}

type TurnDiagnosticsIdentity = { profileId: string; runId: string };

function turnDiagnosticsRow(db: DatabaseSync, input: TurnDiagnosticsIdentity) {
  return getNodeSqliteKysely<FeedbackDatabase>(db)
    .selectFrom("protected_feedback_runs")
    .select(["chat_id", "diagnostics_json", "error_code"])
    .where("id", "=", input.runId)
    .where("profile_id", "=", input.profileId);
}

export function readProtectedStoredTurnDiagnostics(
  database: OpenClawStateDatabase,
  input: TurnDiagnosticsIdentity & { overheadBytes: number },
) {
  ensureProtectedFeedbackSchema(database);
  const row = executeSqliteQuerySync(
    database.db,
    turnDiagnosticsRow(database.db, input).select([
      "files_json",
      "member_label",
      "error_diagnostic",
      "tool_calls_json",
      "request_id",
      "run_details_json",
    ]),
  ).rows[0];
  const diagnostics = row ? parseProtectedTurnDiagnostics(row.diagnostics_json) : undefined;
  const attempts =
    row && !diagnostics
      ? executeSqliteQuerySync(
          database.db,
          getNodeSqliteKysely<FeedbackDatabase>(database.db)
            .selectFrom("protected_feedback_requests")
            .select(["provider", "model", "wall_duration_ms"])
            .where("run_id", "=", input.runId)
            .where("provider", "is not", null)
            .where("model", "is not", null)
            .orderBy(sql.ref("rowid")),
        ).rows.flatMap(({ provider, model, wall_duration_ms }) =>
          provider && model ? [{ provider, model, durationMs: wall_duration_ms }] : [],
        )
      : [];
  return row
    ? {
        chatId: row.chat_id,
        errorCode: row.error_code,
        diagnostics,
        attempts,
        entry: {
          id: `run:${input.runId}`,
          profileId: input.profileId,
          bytes:
            input.overheadBytes +
            Buffer.byteLength(row.files_json) +
            Buffer.byteLength(row.member_label) +
            Buffer.byteLength(row.error_diagnostic ?? "") +
            Buffer.byteLength(row.diagnostics_json ?? "") +
            Buffer.byteLength(row.tool_calls_json ?? "") +
            Buffer.byteLength(row.run_details_json ?? "") +
            (row.request_id?.length ?? 0) +
            input.runId.length,
        },
      }
    : undefined;
}

export function replaceProtectedStoredTurnDiagnostics(
  database: OpenClawStateDatabase,
  input: TurnDiagnosticsIdentity & {
    chatId: string;
    previous: ProtectedTurnDiagnostics | undefined;
    diagnostics: ProtectedTurnDiagnostics;
    errorCode: string | undefined;
  },
) {
  const { profileId, runId, chatId, diagnostics, previous } = input;
  if (!isProtectedTurnDiagnostics(diagnostics) || diagnostics.runId !== runId) {
    throw new Error("Protected turn diagnostics are invalid.");
  }
  ensureProtectedFeedbackSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      if (!isActiveMember(db, profileId)) {
        return false;
      }
      const row = executeSqliteQuerySync(db, turnDiagnosticsRow(db, input)).rows[0];
      if (
        row?.chat_id !== chatId ||
        row.diagnostics_json !== (previous ? JSON.stringify(previous) : null)
      ) {
        return false;
      }
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<FeedbackDatabase>(db)
          .updateTable("protected_feedback_runs")
          .set({
            diagnostics_json: JSON.stringify(diagnostics),
            ...(diagnostics.outcome === "failed" && { status: "failed" }),
            ...(input.errorCode !== undefined && { error_code: input.errorCode }),
          })
          .where("id", "=", runId),
      );
      return true;
    },
    { path: database.path },
    { operationLabel: "protected.feedback.turnDiagnostics.replace" },
  );
}

export function readProtectedChatTurnDiagnostics(
  database: OpenClawStateDatabase,
  input: { profileId: string; chatId: string },
): ProtectedTurnDiagnostics[] {
  ensureProtectedFeedbackSchema(database);
  const { db } = database;
  const rows = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<FeedbackDatabase>(db)
      .selectFrom("protected_feedback_runs")
      .select("diagnostics_json")
      .where("profile_id", "=", input.profileId)
      .where("chat_id", "=", input.chatId)
      .where("diagnostics_json", "is not", null)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(50),
  ).rows;
  return rows.flatMap(
    ({ diagnostics_json }) => parseProtectedTurnDiagnostics(diagnostics_json) ?? [],
  );
}

export function recordProtectedTurnTelemetry(
  database: OpenClawStateDatabase,
  input: ProtectedTurnTelemetryInput,
): ProtectedStoredDataEntry[] {
  ensureProtectedFeedbackSchema(database);
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      return isActiveMember(db, input.profileId) ? insertProtectedTurnTelemetry(db, input) : [];
    },
    { path: database.path },
    { operationLabel: "protected.feedback.telemetry.record" },
  );
}

export const toRun = (row: StoredRun): ProtectedTelemetryRun => ({
  ...storedRunFacts(row.run_details_json),
  id: row.id,
  at: row.created_at,
  personId: row.profile_id,
  memberLabel: row.member_label,
  feature: row.feature,
  agentId: row.agent_id,
  provider: row.provider,
  model: row.model,
  status: row.status,
  chatId: row.chat_id,
  responseId: row.response_id,
  errorCode: row.error_code,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  cacheReadTokens: row.cache_read_tokens,
  cacheWriteTokens: row.cache_write_tokens,
  totalTokens: row.total_tokens,
  reasoningSummaryChars: row.reasoning_summary_chars,
  admissionMs: row.admission_ms,
  providerStartMs: row.provider_start_ms,
  firstOutputMs: row.first_output_ms,
  firstVisibleMs: row.first_visible_ms,
  completionMs: row.completion_ms,
});
