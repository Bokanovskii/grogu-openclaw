import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import {
  ensureProtectedFeedbackSchema,
  toRun,
  type FeedbackDatabase,
} from "./protected-feedback.js";

export function readProtectedOwnerReportTelemetry(
  database: OpenClawStateDatabase,
  input: { profileId: string; chatId: string; automationRunId?: string },
) {
  ensureProtectedFeedbackSchema(database);
  const { db } = database;
  const k = getNodeSqliteKysely<FeedbackDatabase>(db);
  const runs = k
    .selectFrom("protected_feedback_runs")
    .where("profile_id", "=", input.profileId)
    .where((eb) =>
      input.automationRunId
        ? eb.or([
            eb("chat_id", "=", input.chatId),
            eb.and([eb("id", "=", input.automationRunId), eb("origin", "=", "automation")]),
          ])
        : eb("chat_id", "=", input.chatId),
    );
  const runRows = executeSqliteQuerySync(
    db,
    runs.selectAll().orderBy("created_at").orderBy("id"),
  ).rows;
  const requests = executeSqliteQuerySync(
    db,
    k
      .selectFrom("protected_feedback_requests")
      .selectAll()
      .where("run_id", "in", runs.select("id"))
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
    runs: runRows.map((row) =>
      Object.assign(toRun(row), { feature: row.origin ?? "unclassified" }),
    ),
    requests,
  };
}
