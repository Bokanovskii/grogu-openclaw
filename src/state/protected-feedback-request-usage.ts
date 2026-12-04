import type { DatabaseSync } from "node:sqlite";
import { sql, type SelectQueryBuilder } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { FeedbackDatabase } from "./protected-feedback.js";
import { isNotProtectedOwnerPrivateChat } from "./protected-sharing.js";

export const protectedUsageMaxPercentileSamples = 4096;

export function readProtectedProviderRequestTotals(
  db: DatabaseSync,
  eligible: SelectQueryBuilder<FeedbackDatabase, "protected_feedback_runs", { id: string }>,
  input: { now: number; includeRequestCoverage?: boolean; provider?: string; model?: string },
) {
  const k = getNodeSqliteKysely<FeedbackDatabase>(db);
  const since = input.includeRequestCoverage
    ? executeSqliteQuerySync(
        db,
        k
          .selectFrom("protected_feedback_runs as run")
          .select("run.created_at")
          .where(isNotProtectedOwnerPrivateChat(db, "run.profile_id", "run.chat_id"))
          .where("run.created_at", "<=", input.now)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("protected_feedback_requests as request")
                .select("request.id")
                .whereRef("request.run_id", "=", "run.id"),
            ),
          )
          .orderBy("run.created_at")
          .limit(1),
      ).rows[0]
    : undefined;
  let query = k.selectFrom("protected_feedback_requests").where("run_id", "in", eligible);
  if (input.provider === "unattributed") {
    query = query.where("provider", "is", null);
  } else if (input.provider) {
    query = query.where("provider", "=", input.provider);
  }
  if (input.model === "unattributed") {
    query = query.where(sql<boolean>`provider is null or model is null`);
  } else if (input.model) {
    query = query.where(sql<boolean>`provider || '/' || model = ${input.model}`);
  }
  const counts = executeSqliteQuerySync(
    db,
    query.select(({ fn }) => [
      fn.countAll<number>().as("total"),
      fn.sum<number | null>("input_tokens").as("inputTokens"),
      fn.sum<number | null>("output_tokens").as("outputTokens"),
      fn.sum<number | null>("cache_read_tokens").as("cacheReadTokens"),
      fn.sum<number | null>("cache_write_tokens").as("cacheWriteTokens"),
      fn.count<number>("input_tokens").as("measuredInput"),
      fn.count<number>("output_tokens").as("measuredOutput"),
      fn.count<number>("cache_read_tokens").as("measuredCacheRead"),
      fn.count<number>("cache_write_tokens").as("measuredCacheWrite"),
      fn.count<number>("wall_duration_ms").as("measuredWallDuration"),
    ]),
  ).rows[0]!;
  const group = (key: ReturnType<typeof sql<string>>) =>
    executeSqliteQuerySync(
      db,
      query
        .select(key.as("key"))
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .groupBy("key")
        .orderBy("key")
        .limit(200),
    ).rows;
  const latency = (percentile: number) =>
    counts.measuredWallDuration > 0 &&
    counts.measuredWallDuration <= protectedUsageMaxPercentileSamples
      ? (executeSqliteQuerySync(
          db,
          query
            .select("wall_duration_ms")
            .where("wall_duration_ms", "is not", null)
            .orderBy("wall_duration_ms")
            .limit(1)
            .offset(Math.ceil(counts.measuredWallDuration * percentile) - 1),
        ).rows[0]?.wall_duration_ms ?? null)
      : null;
  return {
    total: counts.total,
    ...(input.includeRequestCoverage ? { sinceAt: since?.created_at ?? null } : {}),
    inputTokens: { total: counts.inputTokens, measured: counts.measuredInput },
    outputTokens: { total: counts.outputTokens, measured: counts.measuredOutput },
    cacheReadTokens: { total: counts.cacheReadTokens, measured: counts.measuredCacheRead },
    cacheWriteTokens: { total: counts.cacheWriteTokens, measured: counts.measuredCacheWrite },
    wallDurationMs: {
      p50: latency(0.5),
      p95: latency(0.95),
      measured: counts.measuredWallDuration,
    },
    outcomes: group(sql<string>`coalesce(outcome, 'unattributed')`),
    byProvider: group(sql<string>`coalesce(provider, 'unattributed')`),
    byModel: group(sql<string>`coalesce(provider || '/' || model, 'unattributed')`),
    usageSources: group(sql<string>`coalesce(usage_source, 'unattributed')`),
  };
}
