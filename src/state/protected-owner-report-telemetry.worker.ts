import { sql } from "kysely";
import { parseProtectedWorkerStartFailure } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import {
  ensureProtectedFeedbackSchema,
  parseProtectedTurnDiagnostics,
  toRun,
  type FeedbackDatabase,
} from "./protected-feedback.js";
import { isNotProtectedOwnerPrivateChat } from "./protected-sharing.js";
import { parseProtectedToolEvidence } from "./protected-tool-telemetry.js";

export type ProtectedReportTelemetryQuery = { ownerProfileId: string } & (
  | { reportProfileId: string; chatId: string; automationRunId?: string }
  | {
      chatId?: string;
      runId?: string;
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
  let runs = k
    .selectFrom("protected_feedback_runs as run")
    .where((eb) =>
      eb.or([
        eb("run.profile_id", "=", input.ownerProfileId),
        isNotProtectedOwnerPrivateChat(db, "run.profile_id", "run.chat_id"),
      ]),
    );
  const report = "reportProfileId" in input;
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
    runs = runs.where((eb) =>
      eb.or([eb("run.profile_id", "=", input.ownerProfileId), eb("run.chat_id", "is not", null)]),
    );
    if (chatId !== undefined) {
      runs = runs.where("run.chat_id", "=", chatId);
    }
    if (runId !== undefined) {
      runs = runs.where("run.id", "=", runId);
    }
    if (from !== undefined && to !== undefined) {
      runs = runs.where("run.created_at", ">=", from).where("run.created_at", "<", to);
    }
    if (cursor) {
      runs = runs.where(sql<boolean>`(run.created_at, run.id) < (${cursor.at}, ${cursor.id})`);
    }
  }
  const ordered = runs.selectAll().orderBy("run.created_at", "desc").orderBy("run.id", "desc");
  const pageSize = 50;
  const rows = executeSqliteQuerySync(db, report ? ordered : ordered.limit(pageSize + 1)).rows;
  const runRows = report ? rows : rows.slice(0, pageSize);
  const last = runRows.at(-1);
  const requests = executeSqliteQuerySync(
    db,
    k
      .selectFrom("protected_feedback_requests")
      .selectAll()
      .where("run_id", "in", report ? runs.select("run.id") : runRows.map((row) => row.id))
      .orderBy("run_id")
      .orderBy("id"),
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
  }));
  return {
    runs: runRows.map((row) => {
      const ownsRun = row.profile_id === input.ownerProfileId;
      const diagnostics = parseProtectedTurnDiagnostics(row.diagnostics_json);
      const toolCalls = ownsRun ? parseProtectedToolEvidence(row.tool_calls_json) : undefined;
      const workerFailure = row.chat_id
        ? parseProtectedWorkerStartFailure(row.error_diagnostic)
        : undefined;
      return {
        ...toRun(row),
        feature: row.origin ?? "unclassified",
        ...(diagnostics && { diagnostics }),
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
