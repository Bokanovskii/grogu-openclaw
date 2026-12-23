import { sql } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { ensureProtectedAdmissionSchema } from "./protected-admission.js";
import { recordProtectedAutomationUsage } from "./protected-automation-usage.js";
import {
  addProtectedDelegatedModelUsage,
  ensureProtectedDelegatedModelUsageSchema,
  type ProtectedDelegatedModelUsage,
} from "./protected-delegated-model-usage.js";
import { insertProtectedTurnTelemetry } from "./protected-feedback-telemetry-write.js";
import {
  ensureProtectedFeedbackSchema,
  type ProtectedStoredDataEntry,
  type ProtectedTurnTelemetryInput,
} from "./protected-feedback.js";
import { isActiveMember } from "./protected-sharing.js";

type UsageDatabase = {
  protected_usage_daily: {
    profile_id: string;
    day: string;
    messages: number;
    tokens: number;
    models_json: string;
    errors: number;
    missing_usage: number;
    missing_messages: number;
  };
  protected_usage_runs: { run_id: string; day: string };
};

export type ProtectedDailyUsage = {
  day: string;
  messages: number;
  tokens: number;
  models: string[];
  errors: number;
  missingUsage: number;
  missingMessages: number;
};

const dayAt = (time: number) => new Date(time).toISOString().slice(0, 10);
const firstRecentDay = (now: number) => dayAt(now - 89 * 24 * 60 * 60_000);

function parseModels(value: string): string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every((model) => typeof model === "string")) {
    throw new Error("Protected daily usage has invalid model data.");
  }
  return parsed;
}

export function recordProtectedUsage(
  database: OpenClawStateDatabase,
  input: {
    runId: string;
    profileId: string;
    model: string;
    messages: number | null;
    tokens: number | null;
    failed: boolean;
    now: number;
    /** The automation attempt; each resumed attempt counts once, keyed by its start. */
    attempt?: { startedAtMs: number; resumedFrom?: string };
    telemetry?: ProtectedTurnTelemetryInput;
    delegated?: readonly ProtectedDelegatedModelUsage[];
  },
): ProtectedStoredDataEntry[] {
  if (
    !input.runId ||
    !input.profileId ||
    !input.model ||
    (input.attempt !== undefined &&
      (!Number.isSafeInteger(input.attempt.startedAtMs) || input.attempt.resumedFrom === "")) ||
    (input.messages !== null && (!Number.isSafeInteger(input.messages) || input.messages < 0)) ||
    (input.tokens !== null && (!Number.isSafeInteger(input.tokens) || input.tokens < 0)) ||
    !Number.isSafeInteger(input.now)
  ) {
    throw new Error("Protected usage is invalid.");
  }
  ensureProtectedAdmissionSchema(database);
  if (input.delegated?.length) {
    ensureProtectedDelegatedModelUsageSchema(database);
  }
  if (input.telemetry) {
    if (
      input.telemetry.id !== input.runId ||
      input.telemetry.profileId !== input.profileId ||
      input.telemetry.runDetails?.attempt?.startedAtMs !== input.attempt?.startedAtMs ||
      input.telemetry.runDetails?.attempt?.resumedFrom !== input.attempt?.resumedFrom
    ) {
      throw new Error("Protected usage telemetry does not match its run.");
    }
    ensureProtectedFeedbackSchema(database);
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const queries = getNodeSqliteKysely<UsageDatabase>(db);
      const day = dayAt(input.now);
      const inserted = executeSqliteQuerySync(
        db,
        queries
          .insertInto("protected_usage_runs")
          // Each resumed attempt counts once, in addition to the attempts before it.
          .values({
            run_id: input.attempt?.resumedFrom
              ? `${input.runId}:${input.attempt.startedAtMs}`
              : input.runId,
            day,
          })
          .onConflict((conflict) => conflict.column("run_id").doNothing()),
      );
      if (Number(inserted.numAffectedRows ?? 0) === 0) {
        return [];
      }
      if (input.delegated?.length && isActiveMember(db, input.profileId)) {
        for (const usage of input.delegated) {
          addProtectedDelegatedModelUsage(db, input.profileId, usage);
        }
      }
      const prior = executeSqliteQuerySync(
        db,
        queries
          .selectFrom("protected_usage_daily")
          .selectAll()
          .where("profile_id", "=", input.profileId)
          .where("day", "=", day),
      ).rows[0];
      const models = [
        ...new Set([...(prior ? parseModels(prior.models_json) : []), input.model]),
      ].toSorted();
      const row = {
        profile_id: input.profileId,
        day,
        messages: (prior?.messages ?? 0) + (input.messages ?? 0),
        tokens: (prior?.tokens ?? 0) + (input.tokens ?? 0),
        models_json: JSON.stringify(models),
        errors: (prior?.errors ?? 0) + (input.failed ? 1 : 0),
        missing_usage: (prior?.missing_usage ?? 0) + (input.tokens === null ? 1 : 0),
        missing_messages: (prior?.missing_messages ?? 0) + (input.messages === null ? 1 : 0),
      };
      executeSqliteQuerySync(
        db,
        queries
          .insertInto("protected_usage_daily")
          .values(row)
          .onConflict((conflict) => conflict.columns(["profile_id", "day"]).doUpdateSet(row)),
      );
      return input.telemetry ? insertProtectedTurnTelemetry(db, input.telemetry) : [];
    },
    { path: database.path },
    { operationLabel: "protected.usage.record" },
  );
}

/** Counts a scheduled check skipped before any model run; no content or automation id is kept. */
export function recordProtectedAutomationPrecheckSkip(
  database: OpenClawStateDatabase,
  input: { profileId: string; now: number },
): void {
  if (!input.profileId || !Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error("Protected automation precheck skip is invalid.");
  }
  runOpenClawStateWriteTransaction(
    ({ db }) =>
      recordProtectedAutomationUsage(db, { ...input, trigger: "scheduled", status: "skipped" }),
    { path: database.path },
    { operationLabel: "protected.usage.automationPrecheckSkip" },
  );
}

export function listProtectedUsage(
  database: OpenClawStateDatabase,
  input: { profileId: string; now: number },
): ProtectedDailyUsage[] {
  ensureProtectedAdmissionSchema(database);
  const rows = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<UsageDatabase>(database.db)
      .selectFrom("protected_usage_daily")
      .selectAll()
      .where("profile_id", "=", input.profileId)
      .where("day", ">=", firstRecentDay(input.now))
      .orderBy("day", "desc"),
  ).rows;
  return rows.map((row) => ({
    day: row.day,
    messages: row.messages,
    tokens: row.tokens,
    models: parseModels(row.models_json),
    errors: row.errors,
    missingUsage: row.missing_usage,
    missingMessages: row.missing_messages,
  }));
}

export function listProtectedUsageHistory(
  database: OpenClawStateDatabase,
  input: { profileId: string; now: number },
) {
  ensureProtectedAdmissionSchema(database);
  const { db } = database;
  const base = getNodeSqliteKysely<UsageDatabase>(db)
    .selectFrom("protected_usage_daily")
    .where("profile_id", "=", input.profileId)
    .where("day", "<=", dayAt(input.now));
  const first = executeSqliteQuerySync(db, base.select("day").orderBy("day").limit(1)).rows[0]?.day;
  const bucket = first && first < dayAt(input.now - 10 * 366 * 24 * 60 * 60_000) ? "year" : "month";
  const prefixLength = bucket === "year" ? 4 : 7;
  return {
    bucket,
    series: executeSqliteQuerySync(
      db,
      base
        .select(sql<string>`substr(day, 1, ${prefixLength})`.as("period"))
        .select(({ fn }) => [
          fn.sum<number>("messages").as("messages"),
          fn.sum<number>("tokens").as("tokens"),
          fn.sum<number>("errors").as("errors"),
          fn.sum<number>("missing_usage").as("missingUsage"),
          fn.sum<number>("missing_messages").as("missingMessages"),
        ])
        .groupBy("period")
        .orderBy("period"),
    ).rows.map(({ period, ...counts }) =>
      Object.assign(counts, {
        startAt: Date.parse(`${period}${bucket === "year" ? "-01" : ""}-01T00:00:00Z`),
      }),
    ),
  };
}
