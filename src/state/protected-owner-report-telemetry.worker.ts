import { sql } from "kysely";
import { parseProtectedWorkerStartFailure } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import { hasProtectedScheduledDisclosure } from "./openclaw-state-protected-schema.js";
import type { ProtectedAutomationLifecycleDatabase } from "./protected-automation-lifecycle.types.js";
import { describeDeletedChatDiagnostics } from "./protected-feedback-chat.js";
import {
  ensureProtectedFeedbackSchema,
  parseProtectedTurnDiagnostics,
  toRun,
  type FeedbackDatabase,
} from "./protected-feedback.js";
import { parseProtectedRunDetails, protectedHealthRunLimit } from "./protected-run-details.js";
import { isMessagesReadTool, parseProtectedToolEvidence } from "./protected-tool-telemetry.js";

export type ProtectedReportTelemetryQuery = { ownerProfileId: string } & (
  | { reportProfileId: string; chatId: string; automationRunId?: string }
  | {
      chatId?: string;
      runId?: string;
      health?: true;
      from?: number;
      to?: number;
      cursor?: { at: number; id: string };
    }
);

export function readProtectedOwnerReportTelemetry(
  database: OpenClawStateDatabase,
  input: ProtectedReportTelemetryQuery,
) {
  ensureProtectedFeedbackSchema(database);
  const { db } = database;
  const k = getNodeSqliteKysely<FeedbackDatabase>(db);
  let runs = k.selectFrom("protected_feedback_runs as run");
  const report = "reportProfileId" in input;
  const health = !report && input.health === true;
  if (report) {
    const { chatId, automationRunId } = input;
    runs = runs
      .where("run.profile_id", "=", input.reportProfileId)
      .where((eb) =>
        automationRunId
          ? eb.or([
              eb("run.chat_id", "=", chatId),
              eb.and([
                eb("run.id", "=", automationRunId),
                eb("run.origin", "in", ["automation", "research"]),
              ]),
            ])
          : eb("run.chat_id", "=", chatId),
      );
  } else {
    const { chatId, runId, from, to, cursor } = input;
    runs = health
      ? runs.where((eb) =>
          // Deleted chats keep content-free telemetry without a chat link; fully
          // scrubbed rows (retention, member removal) clear all of it and stay hidden.
          eb.or([
            eb("run.chat_id", "is not", null),
            eb("run.diagnostics_json", "is not", null),
            eb("run.request_id", "is not", null),
            eb("run.tool_calls_json", "is not", null),
            eb("run.run_details_json", "is not", null),
          ]),
        )
      : runs.where((eb) =>
          eb.or([
            eb("run.profile_id", "=", input.ownerProfileId),
            eb("run.chat_id", "is not", null),
          ]),
        );
    if (chatId !== undefined) {
      runs = runs.where("run.chat_id", "=", chatId);
    }
    if (runId !== undefined) {
      runs = health
        ? runs.where((eb) =>
            eb.or([
              eb("run.id", "=", runId),
              eb("run.request_id", "=", runId),
              eb.exists(
                eb
                  .selectFrom("protected_feedback_requests as request")
                  .select("request.id")
                  .whereRef("request.run_id", "=", "run.id")
                  .where("request.id", "=", runId),
              ),
            ]),
          )
        : runs.where("run.id", "=", runId);
    }
    if (from !== undefined && to !== undefined) {
      runs = runs.where("run.created_at", ">=", from).where("run.created_at", "<", to);
    }
    if (cursor) {
      runs = runs.where(sql<boolean>`(run.created_at, run.id) < (${cursor.at}, ${cursor.id})`);
    }
  }
  const lookup = health && "runId" in input ? input.runId : undefined;
  const admissionRefused = sql<number>`case
    when run.agent_id is null and json_extract(run.diagnostics_json, '$.issue.phase') = 'admission'
    then 1 else 0 end`;
  const ordered = (
    lookup
      ? runs.orderBy(sql<number>`case
          when run.id = ${lookup} then 0
          when ${admissionRefused} = 1 then 2
          else 1
        end`)
      : runs
  )
    .selectAll()
    .select((lookup ? admissionRefused : sql<number>`0`).as("admission_refused"))
    .orderBy("run.created_at", "desc")
    .orderBy("run.id", "desc");
  const pageSize = lookup ? 3 : health ? protectedHealthRunLimit : 50;
  const rows = executeSqliteQuerySync(db, report ? ordered : ordered.limit(pageSize + 1)).rows;
  const runRows = report ? rows : rows.slice(0, pageSize);
  const last = runRows.at(-1);
  // Lifecycle rows have their own durable disclosure class. Never replace a
  // filtered turn row with a less specific lifecycle record for the same run.
  const lifecycle =
    !report &&
    health &&
    hasProtectedScheduledDisclosure(db) &&
    getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_automation_run_lifecycle")
      ? (() => {
          const lifecycleQueries = getNodeSqliteKysely<
            FeedbackDatabase & ProtectedAutomationLifecycleDatabase
          >(db);
          let outcomes = lifecycleQueries
            .selectFrom("protected_automation_run_lifecycle as outcome")
            .where("outcome.disclosure_class", "=", "normal")
            .where("outcome.private_target_json", "is", null)
            .where("outcome.finished_at_ms", "is not", null)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("protected_feedback_runs as retained")
                    .select("retained.id")
                    .whereRef("retained.id", "=", "outcome.id"),
                ),
              ),
            );
          if (lookup) {
            outcomes = outcomes.where("outcome.id", "=", lookup);
          } else if (input.from !== undefined && input.to !== undefined) {
            outcomes = outcomes
              .where("outcome.queued_at_ms", ">=", input.from)
              .where("outcome.queued_at_ms", "<", input.to);
          }
          return executeSqliteQuerySync(
            db,
            outcomes
              .select([
                "outcome.id as id",
                "outcome.profile_id as personId",
                "outcome.queued_at_ms as at",
                "outcome.started_at_ms as startedAt",
                "outcome.finished_at_ms as finishedAt",
                "outcome.status as status",
                "outcome.error_code as errorCode",
                "outcome.provider_failure_reason as providerReason",
              ])
              .orderBy("outcome.queued_at_ms", "desc")
              .orderBy("outcome.id", "desc")
              .limit(pageSize + 1),
          ).rows;
        })()
      : [];
  const requests = executeSqliteQuerySync(
    db,
    k
      .selectFrom("protected_feedback_requests")
      .selectAll()
      .where("run_id", "in", report ? runs.select("run.id") : runRows.map((row) => row.id))
      .orderBy("run_id")
      .orderBy(health ? sql.ref("rowid") : "id"),
  ).rows.map((row) => ({
    requestId: row.id,
    runId: row.run_id,
    provider: row.provider,
    model: row.model,
    outcome: row.outcome,
    usageSource: row.usage_source,
    wallDurationMs: row.wall_duration_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    reasoningTokens: row.reasoning_tokens,
    outputLimitStops: row.output_limit_stops,
  }));
  return {
    ...(health && { lifecycle }),
    runs: runRows.map((row) => {
      const ownsRun = row.profile_id === input.ownerProfileId;
      const diagnostics = parseProtectedTurnDiagnostics(row.diagnostics_json);
      const toolCalls = ownsRun ? parseProtectedToolEvidence(row.tool_calls_json) : undefined;
      const details = health ? parseProtectedRunDetails(row.run_details_json) : undefined;
      const workerFailure = row.chat_id
        ? parseProtectedWorkerStartFailure(row.error_diagnostic)
        : undefined;
      return {
        ...toRun(row),
        feature: row.origin ?? "unclassified",
        ...(health && {
          health: {
            requestId: row.request_id ?? row.id,
            ...(row.admission_refused === 1 && { admissionRefused: true }),
            feature:
              row.origin === "chat" || row.origin === null
                ? (details?.conversation ?? row.origin ?? "unclassified")
                : row.origin,
            landmarks: details?.landmarks,
            ...(ownsRun && details?.modelCalls && { modelCalls: details.modelCalls }),
            ...(ownsRun &&
              details?.sparkyGuestCloses && {
                sparkyGuestCloses: details.sparkyGuestCloses,
              }),
            ...(ownsRun &&
              details?.workerCleanupFailure && {
                workerCleanupFailure: details.workerCleanupFailure,
              }),
            ...(ownsRun &&
              (details?.journalFailure || details?.sdkIdentityFailures) && {
                sdkFailure: {
                  journal: details.journalFailure,
                  identity: details.sdkIdentityFailures,
                },
              }),
            tools: (toolCalls ?? parseProtectedToolEvidence(row.tool_calls_json))?.calls.map(
              ({
                tool,
                status,
                durationMs,
                startedAtMs,
                inputBytes,
                outputBytes,
                httpStatus,
                toolFailure,
                hostFailureDetail,
                browserFailure,
                nativeFetchFailureCode,
                researchFailureCode,
                postFailureCode,
              }) => {
                const errorClass = browserFailure?.errorClass;
                const browserReason =
                  browserFailure?.cause === "exception" &&
                  (errorClass === "TypeError" ||
                    errorClass === "SyntaxError" ||
                    errorClass === "ReferenceError" ||
                    errorClass === "RangeError")
                    ? `browser-js:${errorClass}`
                    : browserFailure?.cause;
                return {
                  tool,
                  status,
                  durationMs,
                  startedAtMs,
                  inputBytes,
                  outputBytes,
                  httpStatus,
                  reason:
                    browserReason ??
                    nativeFetchFailureCode ??
                    (ownsRun ? (researchFailureCode ?? postFailureCode) : undefined) ??
                    (isMessagesReadTool(tool) &&
                    toolFailure?.reason === "error_result" &&
                    hostFailureDetail === "invalid-arguments"
                      ? "invalid_arguments"
                      : toolFailure?.reason),
                };
              },
            ),
            owned: ownsRun,
          },
        }),
        ...(diagnostics && {
          diagnostics:
            row.chat_id === null ? describeDeletedChatDiagnostics(diagnostics) : diagnostics,
        }),
        ...(toolCalls && { toolCalls }),
        ...(workerFailure && { workerFailure }),
        ...(!workerFailure && ownsRun && row.chat_id && row.error_diagnostic
          ? { errorDiagnostic: row.error_diagnostic }
          : {}),
      };
    }),
    requests,
    nextCursor:
      last && rows.length > runRows.length
        ? Buffer.from(`${last.created_at}:${last.id}`, "utf8").toString("base64url")
        : null,
  };
}
