import type { DatabaseSync } from "node:sqlite";
import { sql } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import { readProtectedAutomationUsageTotals } from "./protected-automation-usage.js";
import { readProtectedReportChatStoredData } from "./protected-feedback-chat.js";
import {
  protectedUsageMaxPercentileSamples,
  readProtectedProviderRequestTotals,
} from "./protected-feedback-request-usage.js";
import {
  ensureProtectedFeedbackSchema,
  protectedFeedbackDayMs,
  protectedFeedbackRetentionDays,
  protectedFeedbackRetentionMs,
  toRun,
  type FeedbackDatabase,
  type ProtectedModelRequestMetadata,
  type ProtectedStoredDataEntry,
  type ProtectedTelemetryRun,
} from "./protected-feedback.js";
import { parseProtectedUsageCursor } from "./protected-usage-cursor.js";

export function readProtectedResponseFeedbackStoredData(
  db: DatabaseSync,
  overheadBytes: number,
  profileId?: string,
): ProtectedStoredDataEntry[] {
  let query = getNodeSqliteKysely<FeedbackDatabase>(db)
    .selectFrom("protected_response_feedback")
    .select([
      "profile_id",
      sql<string>`'feedback:' || chat_id || ':' || response_id`.as("id"),
      sql<number>`length(CAST(profile_id AS BLOB)) + length(CAST(chat_id AS BLOB)) + length(CAST(response_id AS BLOB)) + 64`.as(
        "bytes",
      ),
    ]);
  if (profileId !== undefined) {
    query = query.where("profile_id", "=", profileId);
  }
  return executeSqliteQuerySync(db, query).rows.map((row) => ({
    id: row.id,
    profileId: row.profile_id,
    bytes: overheadBytes + row.bytes,
  }));
}

export function readProtectedFeedbackStoredData(
  database: OpenClawStateDatabase,
  overheadBytes: number,
): ProtectedStoredDataEntry[] {
  if (!Number.isSafeInteger(overheadBytes) || overheadBytes < 0) {
    throw new Error("Protected feedback storage overhead is invalid.");
  }
  const db = database.db;
  if (!tableExists(db, "protected_feedback_runs")) {
    return [];
  }
  ensureProtectedFeedbackSchema(database);
  const records = [
    ...executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<FeedbackDatabase>(db)
        .selectFrom("protected_feedback_runs")
        .select([
          "id",
          "profile_id",
          sql<number>`length(CAST(files_json AS BLOB)) + length(CAST(member_label AS BLOB)) + 36`.as(
            "bytes",
          ),
        ]),
    ).rows.map((row) => ({
      id: `run:${row.id}`,
      profileId: row.profile_id,
      bytes: overheadBytes + row.bytes,
    })),
    ...executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<FeedbackDatabase>(db)
        .selectFrom("protected_feedback_requests as q")
        .innerJoin("protected_feedback_runs as r", "r.id", "q.run_id")
        .select([
          "q.id",
          "r.profile_id",
          "q.provider",
          "q.model",
          "q.outcome",
          "q.usage_source",
          "q.wall_duration_ms",
          "q.input_tokens",
          "q.output_tokens",
          "q.cache_read_tokens",
          "q.cache_write_tokens",
          "q.reasoning_tokens",
        ]),
    ).rows.map((row) => {
      const request: ProtectedModelRequestMetadata = {
        requestId: row.id,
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
      };
      return {
        id: `request:${row.id}`,
        profileId: row.profile_id,
        bytes: overheadBytes + Buffer.byteLength(JSON.stringify(request), "utf8") + row.id.length,
      };
    }),
    ...executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<FeedbackDatabase>(db)
        .selectFrom("protected_feedback_reports")
        .select([
          "id",
          "profile_id",
          sql<number>`length(CAST(description AS BLOB)) + length(CAST(category AS BLOB)) + 160`.as(
            "bytes",
          ),
        ]),
    ).rows.map((row) => ({
      id: `report:${row.id}`,
      profileId: row.profile_id,
      bytes: overheadBytes + row.bytes,
    })),
    ...readProtectedReportChatStoredData(db, overheadBytes),
    ...readProtectedResponseFeedbackStoredData(db, overheadBytes),
  ];
  return records;
}

export type AdminTelemetryQuery = {
  now: number;
  days: 1 | 7 | 30 | 90 | "all";
  extended?: boolean;
  includeRequestCoverage?: boolean;
  member?: string;
  feature?: string;
  provider?: string;
  model?: string;
  cursor?: string;
};

type MetricRun = ProtectedTelemetryRun & {
  ratingUp: number;
  ratingDown: number;
  reportCount: number;
};
type Sum = { total: number | null; measured: number };
type Dist = { p50: number | null; p95: number | null; measured: number };
type Metrics = {
  runs: number;
  errors: number;
  stopped: number;
  members: number;
  ratingsUp: number;
  ratingsDown: number;
  reports: number;
  inputTokens: Sum;
  outputTokens: Sum;
  cacheReadTokens: Sum;
  cacheWriteTokens: Sum;
  reasoningSummaryChars: Sum;
  firstOutputMs: Dist;
  firstVisibleMs: Dist;
  completionMs: Dist;
};

function sumMetric(rows: readonly MetricRun[], key: keyof ProtectedTelemetryRun): Sum {
  const values = rows
    .map((row) => row[key])
    .filter((value): value is number => typeof value === "number");
  return {
    total: values.length === 0 ? null : values.reduce((total, value) => total + value, 0),
    measured: values.length,
  };
}

function distMetric(rows: readonly MetricRun[], key: keyof ProtectedTelemetryRun): Dist {
  const values = rows
    .map((row) => row[key])
    .filter((value): value is number => typeof value === "number")
    .toSorted((left, right) => left - right);
  const percentile = (fraction: number) =>
    values.length ? values[Math.max(0, Math.ceil(values.length * fraction) - 1)]! : null;
  return { p50: percentile(0.5), p95: percentile(0.95), measured: values.length };
}

function metrics(rows: readonly MetricRun[]): Metrics {
  return {
    runs: rows.length,
    errors: rows.filter((row) => row.status === "failed").length,
    stopped: rows.filter((row) => row.status === "stopped").length,
    members: new Set(rows.map((row) => row.personId)).size,
    ratingsUp: rows.reduce((total, row) => total + row.ratingUp, 0),
    ratingsDown: rows.reduce((total, row) => total + row.ratingDown, 0),
    reports: rows.reduce((total, row) => total + row.reportCount, 0),
    inputTokens: sumMetric(rows, "inputTokens"),
    outputTokens: sumMetric(rows, "outputTokens"),
    cacheReadTokens: sumMetric(rows, "cacheReadTokens"),
    cacheWriteTokens: sumMetric(rows, "cacheWriteTokens"),
    reasoningSummaryChars: sumMetric(rows, "reasoningSummaryChars"),
    firstOutputMs: distMetric(rows, "firstOutputMs"),
    firstVisibleMs: distMetric(rows, "firstVisibleMs"),
    completionMs: distMetric(rows, "completionMs"),
  };
}

function toPublicRun(run: MetricRun): ProtectedTelemetryRun {
  return {
    id: run.id,
    at: run.at,
    personId: run.personId,
    memberLabel: run.memberLabel,
    feature: run.feature,
    agentId: run.agentId,
    provider: run.provider,
    model: run.model,
    status: run.status,
    chatId: run.chatId,
    responseId: run.responseId,
    errorCode: run.errorCode,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    cacheReadTokens: run.cacheReadTokens,
    cacheWriteTokens: run.cacheWriteTokens,
    totalTokens: run.totalTokens,
    reasoningSummaryChars: run.reasoningSummaryChars,
    admissionMs: run.admissionMs,
    providerStartMs: run.providerStartMs,
    firstOutputMs: run.firstOutputMs,
    firstVisibleMs: run.firstVisibleMs,
    completionMs: run.completionMs,
  };
}

function cursorValue(cursor: string | undefined) {
  if (cursor === undefined) {
    return undefined;
  }
  const parsed = parseProtectedUsageCursor(cursor);
  if (!parsed) {
    throw new Error("Protected telemetry cursor is invalid.");
  }
  return parsed;
}

const observedFeature = sql<string>`coalesce(origin, 'unclassified')`;

function selectProtectedExtendedTelemetry(
  database: OpenClawStateDatabase,
  input: AdminTelemetryQuery,
) {
  const { db } = database;
  const k = getNodeSqliteKysely<FeedbackDatabase>(db);
  const rangeStart =
    input.days === "all"
      ? null
      : Date.parse(
          new Date(input.now - (input.days - 1) * protectedFeedbackDayMs)
            .toISOString()
            .slice(0, 10),
        );
  let filtered = k.selectFrom("protected_feedback_runs").where("created_at", "<=", input.now);
  if (rangeStart !== null) {
    filtered = filtered.where("created_at", ">=", rangeStart);
  }
  if (input.member) {
    filtered = filtered.where("profile_id", "=", input.member);
  }

  if (input.feature) {
    filtered = filtered.where(observedFeature, "=", input.feature);
  }
  const eligible = filtered;
  if (input.provider === "unattributed") {
    filtered = filtered.where("provider", "is", null);
  } else if (input.provider) {
    filtered = filtered.where("provider", "=", input.provider);
  }
  if (input.model === "unattributed") {
    filtered = filtered.where((eb) => eb.or([eb("provider", "is", null), eb("model", "is", null)]));
  } else if (input.model) {
    filtered = filtered.where((eb) =>
      eb.or([
        eb("model", "=", input.model!),
        sql<boolean>`provider || '/' || model = ${input.model}`,
      ]),
    );
  }
  return { db, rangeStart, eligible, filtered };
}

function readProtectedTelemetryPage(
  db: DatabaseSync,
  filtered: ReturnType<typeof selectProtectedExtendedTelemetry>["filtered"],
  input: AdminTelemetryQuery,
) {
  const cursor = cursorValue(input.cursor);
  const pageQuery = filtered
    .selectAll()
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(51);
  const rows = executeSqliteQuerySync(
    db,
    cursor
      ? pageQuery.where(sql<boolean>`(created_at, id) < (${cursor.at}, ${cursor.id})`)
      : pageQuery,
  ).rows;
  const page = rows.slice(0, 50);
  const last = page.at(-1);
  return {
    runs: page.map((row) => ({
      ...toPublicRun({ ...toRun(row), ratingUp: 0, ratingDown: 0, reportCount: 0 }),
      feature: row.origin ?? "unclassified",
      ...(row.created_at <= input.now - protectedFeedbackRetentionMs
        ? { chatId: null, responseId: null }
        : {}),
    })),
    nextCursor:
      last && rows.length > page.length
        ? Buffer.from(`${last.created_at}:${last.id}`, "utf8").toString("base64url")
        : null,
  };
}

export function listProtectedAdminTelemetryPage(
  database: OpenClawStateDatabase,
  input: AdminTelemetryQuery,
) {
  ensureProtectedFeedbackSchema(database);
  const { db, filtered } = selectProtectedExtendedTelemetry(database, input);
  return { pageOnly: true as const, ...readProtectedTelemetryPage(db, filtered, input) };
}

function listExtendedProtectedAdminTelemetry(
  database: OpenClawStateDatabase,
  input: AdminTelemetryQuery,
) {
  const { db, rangeStart, eligible, filtered } = selectProtectedExtendedTelemetry(database, input);
  const aggregate = filtered.select(({ fn }) => [
    fn.countAll<number>().as("runs"),
    fn.countAll<number>().filterWhere("status", "=", "failed").as("errors"),
    fn.countAll<number>().filterWhere("status", "=", "stopped").as("stopped"),
    fn.count<number>("profile_id").distinct().as("members"),
    sql<number>`count(*) filter (where exists (
        select 1 from protected_response_feedback as rating
        where rating.profile_id = protected_feedback_runs.profile_id
          and rating.chat_id = protected_feedback_runs.chat_id
          and rating.response_id = protected_feedback_runs.response_id
          and rating.rating = 'up'
      ))`.as("ratingsUp"),
    sql<number>`count(*) filter (where exists (
        select 1 from protected_response_feedback as rating
        where rating.profile_id = protected_feedback_runs.profile_id
          and rating.chat_id = protected_feedback_runs.chat_id
          and rating.response_id = protected_feedback_runs.response_id
          and rating.rating = 'down'
      ))`.as("ratingsDown"),
    sql<number>`count(*) filter (where exists (
      select 1 from protected_feedback_reports as report
      where report.run_id = protected_feedback_runs.id
    ) or exists (
      select 1 from protected_feedback_reports as report
      where report.profile_id = protected_feedback_runs.profile_id
        and report.chat_id = protected_feedback_runs.chat_id
        and report.response_id = protected_feedback_runs.response_id
        and report.run_id is null
    ))`.as("reports"),
    fn.min<number | null>("created_at").as("first"),
    fn.sum<number | null>("input_tokens").as("inputTokens"),
    fn.count<number>("input_tokens").as("measuredInput"),
    fn.sum<number | null>("output_tokens").as("outputTokens"),
    fn.count<number>("output_tokens").as("measuredOutput"),
    fn.sum<number | null>("cache_read_tokens").as("cacheReadTokens"),
    fn.count<number>("cache_read_tokens").as("measuredCacheRead"),
    fn.sum<number | null>("cache_write_tokens").as("cacheWriteTokens"),
    fn.count<number>("cache_write_tokens").as("measuredCacheWrite"),
    fn.sum<number | null>("reasoning_summary_chars").as("reasoningSummaryChars"),
    fn.count<number>("reasoning_summary_chars").as("measuredReasoning"),
    fn.count<number>("first_output_ms").as("measuredFirstOutput"),
    fn.count<number>("first_visible_ms").as("measuredFirstVisible"),
    fn.count<number>("completion_ms").as("measuredCompletion"),
  ]);
  const aggregateRow = executeSqliteQuerySync(db, aggregate).rows[0]!;
  type Aggregate = typeof aggregateRow;
  const latency = (
    column: "first_output_ms" | "first_visible_ms" | "completion_ms",
    measured: number,
  ) => {
    const percentile = (fraction: number) =>
      measured > 0 && measured <= protectedUsageMaxPercentileSamples
        ? (executeSqliteQuerySync(
            db,
            filtered
              .select(column)
              .where(column, "is not", null)
              .orderBy(column)
              .limit(1)
              .offset(Math.ceil(measured * fraction) - 1),
          ).rows[0]?.[column] ?? null)
        : null;
    return { p50: percentile(0.5), p95: percentile(0.95), measured };
  };
  const toMetrics = (row: Aggregate) => ({
    runs: row.runs,
    errors: row.errors,
    stopped: row.stopped,
    members: row.members,
    ratingsUp: row.ratingsUp,
    ratingsDown: row.ratingsDown,
    reports: row.reports,
    inputTokens: { total: row.inputTokens, measured: row.measuredInput },
    outputTokens: { total: row.outputTokens, measured: row.measuredOutput },
    cacheReadTokens: { total: row.cacheReadTokens, measured: row.measuredCacheRead },
    cacheWriteTokens: { total: row.cacheWriteTokens, measured: row.measuredCacheWrite },
    reasoningSummaryChars: { total: row.reasoningSummaryChars, measured: row.measuredReasoning },
    firstOutputMs: { p50: null, p95: null, measured: row.measuredFirstOutput },
    firstVisibleMs: { p50: null, p95: null, measured: row.measuredFirstVisible },
    completionMs: { p50: null, p95: null, measured: row.measuredCompletion },
  });
  const start = aggregateRow.first === null ? null : new Date(aggregateRow.first);
  const end = new Date(input.now);
  const bucket =
    rangeStart !== null
      ? "day"
      : start &&
          (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
            end.getUTCMonth() -
            start.getUTCMonth() >=
            120
        ? "year"
        : "month";
  const format = bucket === "year" ? "%Y-01-01" : bucket === "month" ? "%Y-%m-01" : "%Y-%m-%d";
  const bucketKey = sql<string>`strftime(${format}, created_at / 1000, 'unixepoch')`;
  const observations = executeSqliteQuerySync(
    db,
    filtered
      .select(bucketKey.as("period"))
      .select(({ fn }) => [
        fn.countAll<number>().as("runs"),
        fn.countAll<number>().filterWhere("status", "=", "failed").as("errors"),
        fn.sum<number | null>("input_tokens").as("inputTokens"),
        fn.count<number>("input_tokens").as("measuredInput"),
        fn.sum<number | null>("output_tokens").as("outputTokens"),
        fn.count<number>("output_tokens").as("measuredOutput"),
      ])
      .groupBy("period")
      .orderBy("period"),
  ).rows.map((row) => ({
    startAt: Date.parse(`${row.period}T00:00:00Z`),
    runs: row.runs,
    errors: row.errors,
    inputTokens: row.measuredInput === row.runs ? row.inputTokens : null,
    outputTokens: row.measuredOutput === row.runs ? row.outputTokens : null,
  }));
  const byStart = new Map(observations.map((row) => [row.startAt, row]));
  const series =
    rangeStart === null || input.days === "all"
      ? observations
      : Array.from({ length: input.days }, (_, i) => {
          const startAt = rangeStart + i * protectedFeedbackDayMs;
          return (
            byStart.get(startAt) ?? {
              startAt,
              runs: 0,
              errors: 0,
              inputTokens: null,
              outputTokens: null,
            }
          );
        });
  const truncatedGroups: string[] = [];
  const group = (dimension: string, key: ReturnType<typeof sql<string>>, label = key) => {
    const groupRows = executeSqliteQuerySync(
      db,
      aggregate
        .select([key.as("key"), label.as("label")])
        .groupBy("key")
        .orderBy("key")
        .limit(201),
    ).rows;
    if (groupRows.length === 201) {
      truncatedGroups.push(dimension);
    }
    return groupRows
      .slice(0, 200)
      .map((row) => ({ key: row.key, label: row.label, metrics: toMetrics(row) }));
  };
  return {
    generatedAt: input.now,
    retentionDays: null,
    days: input.days,
    range: { startAt: rangeStart ?? aggregateRow.first, endAt: input.now + 1, bucket },
    totals: {
      ...toMetrics(aggregateRow),
      firstOutputMs: latency("first_output_ms", aggregateRow.measuredFirstOutput),
      firstVisibleMs: latency("first_visible_ms", aggregateRow.measuredFirstVisible),
      completionMs: latency("completion_ms", aggregateRow.measuredCompletion),
    },
    daily:
      bucket === "day"
        ? series.map(({ startAt, ...point }) => ({
            day: new Date(startAt).toISOString().slice(0, 10),
            ...point,
          }))
        : [],
    series,
    groups: {
      feature: group(
        "feature",
        observedFeature,
        sql<string>`case ${observedFeature} when 'chat' then 'Chat' when 'automation' then 'Automation' else 'Unclassified' end`,
      ),
      member: group(
        "member",
        sql<string>`profile_id`,
        sql<string>`coalesce(max(nullif(member_label, '')), 'Member')`,
      ),
      provider: group("provider", sql<string>`coalesce(provider, 'unattributed')`),
      model: group("model", sql<string>`coalesce(provider || '/' || model, 'unattributed')`),
    },
    truncatedGroups,
    ...readProtectedTelemetryPage(db, filtered, input),
    features: [
      { id: "chat", label: "Chat" },
      { id: "automation", label: "Automation" },
      { id: "unclassified", label: "Unclassified" },
    ],
    automation: readProtectedAutomationUsageTotals(db, {
      startAt: rangeStart,
      endAt: input.now + 1,
      ...(input.member ? { member: input.member } : {}),
      filteredOut: Boolean(
        input.provider || input.model || (input.feature && input.feature !== "automation"),
      ),
    }),
    providerRequests: readProtectedProviderRequestTotals(db, eligible.select("id"), input),
  };
}

export function listProtectedAdminTelemetry(
  database: OpenClawStateDatabase,
  input: AdminTelemetryQuery,
) {
  ensureProtectedFeedbackSchema(database);
  if (input.extended || input.days === "all") {
    return listExtendedProtectedAdminTelemetry(database, input);
  }
  const startDay = new Date(input.now - (input.days - 1) * protectedFeedbackDayMs)
    .toISOString()
    .slice(0, 10);
  const cutoff = Date.parse(`${startDay}T00:00:00.000Z`);
  const queries = getNodeSqliteKysely<FeedbackDatabase>(database.db);
  let query = queries
    .selectFrom("protected_feedback_runs")
    .selectAll()
    .where("created_at", ">=", cutoff);
  if (input.member) {
    query = query.where("profile_id", "=", input.member);
  }
  if (input.feature) {
    query = query.where("feature", "=", input.feature);
  }
  if (input.provider === "unattributed") {
    query = query.where("provider", "is", null);
  } else if (input.provider) {
    query = query.where("provider", "=", input.provider);
  }
  if (input.model === "unattributed") {
    query = query.where((builder) =>
      builder.or([builder("provider", "is", null), builder("model", "is", null)]),
    );
  } else if (input.model) {
    query = query.where((builder) =>
      builder.or([
        builder("model", "=", input.model!),
        sql<boolean>`provider || '/' || model = ${input.model}`,
      ]),
    );
  }
  const runRows = executeSqliteQuerySync(database.db, query).rows;
  const baseRuns = runRows.map(toRun);
  const ratings = new Map<string, { up: number; down: number }>();
  const reportsByResponse = new Map<string, number>();
  const reportsByRun = new Map<string, number>();
  if (baseRuns.length) {
    const feedbackRows = executeSqliteQuerySync(
      database.db,
      queries
        .selectFrom("protected_response_feedback")
        .select(["profile_id", "chat_id", "response_id", "rating"])
        .where("updated_at", ">=", cutoff),
    ).rows;
    for (const row of feedbackRows) {
      ratings.set(JSON.stringify([row.profile_id, row.chat_id, row.response_id]), {
        up: row.rating === "up" ? 1 : 0,
        down: row.rating === "down" ? 1 : 0,
      });
    }
    const reportRows = executeSqliteQuerySync(
      database.db,
      queries
        .selectFrom("protected_feedback_reports")
        .select(["id", "run_id", "profile_id", "chat_id", "response_id"])
        .where("created_at", ">=", cutoff),
    ).rows;
    for (const row of reportRows) {
      const key = JSON.stringify([row.profile_id, row.chat_id, row.response_id]);
      reportsByResponse.set(key, (reportsByResponse.get(key) ?? 0) + 1);
      if (row.run_id) {
        reportsByRun.set(row.run_id, (reportsByRun.get(row.run_id) ?? 0) + 1);
      }
    }
  }
  const allRuns: MetricRun[] = baseRuns.map((run) => {
    const key = JSON.stringify([run.personId, run.chatId, run.responseId]);
    const responseRating = ratings.get(key);
    return Object.assign(run, {
      ratingUp: responseRating?.up ?? 0,
      ratingDown: responseRating?.down ?? 0,
      reportCount: reportsByRun.get(run.id) ?? reportsByResponse.get(key) ?? 0,
    });
  });
  const totals = metrics(allRuns);
  const daily: Array<{
    day: string;
    runs: number;
    errors: number;
    inputTokens: number | null;
    outputTokens: number | null;
  }> = [];
  for (let day = 0; day < input.days; day++) {
    const date = new Date(`${startDay}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + day);
    const key = date.toISOString().slice(0, 10);
    const rows = allRuns.filter((run) => new Date(run.at).toISOString().slice(0, 10) === key);
    const exactSum = (field: "inputTokens" | "outputTokens") =>
      rows.length > 0 && rows.every((run) => run[field] !== null)
        ? rows.reduce((total, run) => total + run[field]!, 0)
        : null;
    daily.push({
      day: key,
      runs: rows.length,
      errors: rows.filter((run) => run.status === "failed").length,
      inputTokens: exactSum("inputTokens"),
      outputTokens: exactSum("outputTokens"),
    });
  }
  const groupRuns = (keyFor: (run: MetricRun) => { key: string; label: string }) => {
    const groups = new Map<string, { label: string; values: MetricRun[] }>();
    for (const run of allRuns) {
      const key = keyFor(run);
      const group = groups.get(key.key) ?? { label: key.label, values: [] };
      group.values.push(run);
      groups.set(key.key, group);
    }
    return [...groups]
      .map(([key, group]) => ({ key, label: group.label, metrics: metrics(group.values) }))
      .toSorted((left, right) => left.label.localeCompare(right.label));
  };
  const allChatRuns = [...allRuns];
  const byTime = allChatRuns.toSorted(
    (left, right) => right.at - left.at || right.id.localeCompare(left.id),
  );
  const cursor = cursorValue(input.cursor);
  const afterCursor = cursor
    ? byTime.filter((run) => run.at < cursor.at || (run.at === cursor.at && run.id < cursor.id))
    : byTime;
  const page = afterCursor.slice(0, 50);
  const hasMore = afterCursor.length > page.length;
  const last = page.at(-1);
  return {
    generatedAt: input.now,
    retentionDays: protectedFeedbackRetentionDays,
    days: input.days,
    totals,
    daily,
    groups: {
      feature: groupRuns((run) => ({ key: run.feature, label: "Chat" })),
      member: groupRuns((run) => ({ key: run.personId, label: run.memberLabel || "Member" })),
      provider: groupRuns((run) =>
        run.provider
          ? { key: run.provider, label: run.provider }
          : { key: "unattributed", label: "Not attributed" },
      ),
      model: groupRuns((run) =>
        run.provider && run.model
          ? { key: `${run.provider}/${run.model}`, label: `${run.provider}/${run.model}` }
          : { key: "unattributed", label: "Not attributed" },
      ),
    },
    runs: page.map(toPublicRun),
    nextCursor:
      hasMore && last ? Buffer.from(`${last.at}:${last.id}`, "utf8").toString("base64url") : null,
    features: [{ id: "chat", label: "Chat" }],
  };
}
