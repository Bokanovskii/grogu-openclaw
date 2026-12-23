import type { DatabaseSync } from "node:sqlite";
import { sql } from "kysely";
import { isProtectedTurnDiagnostics } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { uuidPattern } from "./protected-feedback-contract.js";
import type {
  FeedbackDatabase,
  ProtectedModelRequestMetadata,
  ProtectedStoredDataEntry,
  ProtectedTurnTelemetryInput,
} from "./protected-feedback.js";
import { isProtectedRunDetails, projectProtectedRunDetails } from "./protected-run-details.js";
import { encodeProtectedToolEvidence } from "./protected-tool-telemetry.js";

const nonNegativeInteger = (value: number | null) =>
  value === null || (Number.isSafeInteger(value) && value >= 0);

function assertTelemetry(input: ProtectedTurnTelemetryInput) {
  if (
    !uuidPattern.test(input.id) ||
    (input.requestId !== undefined && !uuidPattern.test(input.requestId)) ||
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
    (input.diagnostics !== undefined &&
      (!isProtectedTurnDiagnostics(input.diagnostics) || input.diagnostics.runId !== input.id)) ||
    input.requests.some(
      (request) =>
        !uuidPattern.test(request.requestId) ||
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
    throw new Error("Protected turn telemetry is invalid.");
  }
}

type RequestTotals = Pick<
  ProtectedModelRequestMetadata,
  | "provider"
  | "model"
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "reasoningTokens"
>;

function sumComplete(
  requests: readonly RequestTotals[],
  key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens",
) {
  if (requests.length === 0 || requests.some((request) => request[key] === null)) {
    return null;
  }
  const total = requests.reduce((sum, request) => sum + request[key]!, 0);
  return Number.isSafeInteger(total) ? total : null;
}

function uniqueAttribution(requests: readonly RequestTotals[]) {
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

function requestTotals(requests: readonly RequestTotals[]) {
  const inputTokens = sumComplete(requests, "inputTokens");
  const outputTokens = sumComplete(requests, "outputTokens");
  const attribution = uniqueAttribution(requests);
  return {
    provider: attribution.provider,
    model: attribution.model,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: sumComplete(requests, "cacheReadTokens"),
    cache_write_tokens: sumComplete(requests, "cacheWriteTokens"),
    total_tokens:
      inputTokens !== null &&
      outputTokens !== null &&
      Number.isSafeInteger(inputTokens + outputTokens)
        ? inputTokens + outputTokens
        : null,
  };
}

function encodeTurnTelemetryRun(input: ProtectedTurnTelemetryInput) {
  const fields = {
    member_label: input.memberLabel,
    agent_id: input.agentId,
    status: input.status,
    response_id: input.responseId,
    error_code: input.errorCode,
    error_diagnostic: input.errorDiagnostic ?? null,
    diagnostics_json: input.diagnostics ? JSON.stringify(input.diagnostics) : null,
    tool_calls_json: encodeProtectedToolEvidence(input.toolCalls),
    request_id: input.requestId ?? null,
    run_details_json: input.runDetails ? JSON.stringify(input.runDetails) : null,
    reasoning_summary_chars: input.reasoningSummaryChars,
    admission_ms: input.admissionMs,
    provider_start_ms: input.providerStartMs,
    first_output_ms: input.firstOutputMs,
    first_visible_ms: input.firstVisibleMs,
    completion_ms: input.completionMs,
    files_json: JSON.stringify(input.files),
  };
  const entry: ProtectedStoredDataEntry = {
    id: `run:${input.id}`,
    profileId: input.profileId,
    bytes:
      input.storageOverheadBytes +
      Buffer.byteLength(fields.files_json, "utf8") +
      Buffer.byteLength(fields.member_label, "utf8") +
      Buffer.byteLength(fields.error_diagnostic ?? "", "utf8") +
      Buffer.byteLength(fields.diagnostics_json ?? "", "utf8") +
      Buffer.byteLength(fields.tool_calls_json ?? "", "utf8") +
      Buffer.byteLength(fields.run_details_json ?? "", "utf8") +
      (fields.request_id?.length ?? 0) +
      input.id.length,
  };
  return { fields, entry };
}

/** The stored-data entry a run row holds once this telemetry is written as the run's result. */
export function protectedTurnTelemetryRunEntry(input: ProtectedTurnTelemetryInput) {
  return encodeTurnTelemetryRun(input).entry;
}

type RunAttempt = NonNullable<NonNullable<ProtectedTurnTelemetryInput["runDetails"]>["attempt"]>;

// A resume always follows the attempt it continues, even when both share a start time.
const isLaterAttempt = (attempt: RunAttempt, than: RunAttempt) =>
  attempt.startedAtMs > than.startedAtMs ||
  (attempt.startedAtMs === than.startedAtMs && Boolean(attempt.resumedFrom) && !than.resumedFrom);

/**
 * Writes one attempt's telemetry. A resumed automation run keeps one row: each attempt adds its
 * requests to the run's totals, and only the latest attempt's result replaces the run fields.
 * Returns the stored-data entries this write created or replaced.
 */
export function insertProtectedTurnTelemetry(
  db: DatabaseSync,
  input: ProtectedTurnTelemetryInput,
): ProtectedStoredDataEntry[] {
  assertTelemetry(input);
  const queries = getNodeSqliteKysely<FeedbackDatabase>(db);
  const { fields, entry } = encodeTurnTelemetryRun(input);
  const existing = executeSqliteQuerySync(
    db,
    queries
      .selectFrom("protected_feedback_runs")
      .select(["profile_id", "chat_id", "run_details_json"])
      .where("id", "=", input.id),
  ).rows[0];
  const storedAttempt = existing?.run_details_json
    ? projectProtectedRunDetails(JSON.parse(existing.run_details_json))?.attempt
    : undefined;
  const attempt = input.runDetails?.attempt;
  if (
    existing &&
    (existing.profile_id !== input.profileId ||
      existing.chat_id !== input.chatId ||
      // Without a resume mark, only the first attempt arriving after its resume may join the run.
      (!attempt?.resumedFrom &&
        !(attempt && storedAttempt?.resumedFrom && isLaterAttempt(storedAttempt, attempt))))
  ) {
    throw new Error("Protected turn telemetry already exists for a different run.");
  }
  const requestEntries: ProtectedStoredDataEntry[] = [];
  const insertRequests = () => {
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
  };
  let latest: boolean;
  let totals: ReturnType<typeof requestTotals>;
  if (existing) {
    insertRequests();
    totals = requestTotals(
      executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_feedback_requests")
          .select([
            "provider",
            "model",
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "cache_write_tokens",
            "reasoning_tokens",
          ])
          .where("run_id", "=", input.id)
          .orderBy(sql.ref("rowid")),
      ).rows.map((row) => ({
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read_tokens,
        cacheWriteTokens: row.cache_write_tokens,
        reasoningTokens: row.reasoning_tokens,
      })),
    );
    // A late write from an earlier attempt adds its usage but never replaces a later result.
    latest =
      attempt !== undefined &&
      (storedAttempt === undefined || isLaterAttempt(attempt, storedAttempt));
    executeSqliteQuerySync(
      db,
      queries
        .updateTable("protected_feedback_runs")
        .set({ ...totals, ...(latest ? fields : {}) })
        .where("id", "=", input.id),
    );
  } else {
    totals = requestTotals(input.requests);
    latest = true;
    executeSqliteQuerySync(
      db,
      queries.insertInto("protected_feedback_runs").values({
        id: input.id,
        profile_id: input.profileId,
        created_at: input.createdAt,
        feature: "chat",
        origin: input.origin ?? null,
        chat_id: input.chatId,
        ...totals,
        ...fields,
      }),
    );
    insertRequests();
  }
  executeSqliteQuerySync(
    db,
    queries
      .updateTable("protected_feedback_reports")
      .set({
        run_id: input.id,
        provider: totals.provider,
        model: totals.model,
        agent_id: input.agentId,
      })
      .where("profile_id", "=", input.profileId)
      .where("chat_id", "=", input.chatId ?? "")
      .where("response_id", "=", input.responseId ?? "")
      .where("run_id", "is", null),
  );
  return latest ? [entry, ...requestEntries] : requestEntries;
}
