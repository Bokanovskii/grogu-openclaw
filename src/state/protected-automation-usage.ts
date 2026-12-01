import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

type UsageDatabase = {
  protected_usage_coverage: { name: "automation"; since_at: number };
  protected_automation_usage_daily: {
    profile_id: string;
    day: string;
    trigger: "scheduled" | "manual";
    status: "succeeded" | "failed" | "skipped";
    runs: number;
  };
};
type TerminalRun = UsageDatabase["protected_automation_usage_daily"];

const dayAt = (at: number) => new Date(at).toISOString().slice(0, 10);
const removedMembers = "";

export function initializeProtectedAutomationUsage(db: DatabaseSync, now: number): void {
  for (const table of ["protected_usage_coverage", "protected_automation_usage_daily"]) {
    db.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, table));
  }
  const k = getNodeSqliteKysely<UsageDatabase>(db);
  executeSqliteQuerySync(
    db,
    k
      .insertInto("protected_usage_coverage")
      .values({ name: "automation", since_at: now })
      .onConflict((conflict) => conflict.column("name").doNothing()),
  );
}

export function recordProtectedAutomationUsage(
  db: DatabaseSync,
  input: {
    profileId: string;
    trigger: TerminalRun["trigger"];
    status: TerminalRun["status"];
    now: number;
  },
): void {
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_automation_usage_daily")) {
    return;
  }
  const k = getNodeSqliteKysely<UsageDatabase>(db);
  executeSqliteQuerySync(
    db,
    k
      .insertInto("protected_automation_usage_daily")
      .values({
        profile_id: input.profileId,
        day: dayAt(input.now),
        trigger: input.trigger,
        status: input.status,
        runs: 1,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["profile_id", "day", "trigger", "status"])
          .doUpdateSet((eb) => ({ runs: eb("protected_automation_usage_daily.runs", "+", 1) })),
      ),
  );
}

export function removeProtectedAutomationMemberUsage(db: DatabaseSync, profileId: string): void {
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_automation_usage_daily")) {
    return;
  }
  const k = getNodeSqliteKysely<UsageDatabase>(db);
  executeSqliteQuerySync(
    db,
    k
      .insertInto("protected_automation_usage_daily")
      .columns(["profile_id", "day", "trigger", "status", "runs"])
      .expression(
        k
          .selectFrom("protected_automation_usage_daily")
          .select((eb) => eb.val(removedMembers).as("profile_id"))
          .select(["day", "trigger", "status", "runs"])
          .where("profile_id", "=", profileId),
      )
      .onConflict((conflict) =>
        conflict.columns(["profile_id", "day", "trigger", "status"]).doUpdateSet((eb) => ({
          runs: eb("protected_automation_usage_daily.runs", "+", eb.ref("excluded.runs")),
        })),
      ),
  );
  executeSqliteQuerySync(
    db,
    k.deleteFrom("protected_automation_usage_daily").where("profile_id", "=", profileId),
  );
}

export function readProtectedAutomationUsageTotals(
  db: DatabaseSync,
  input: { startAt: number | null; endAt: number; member?: string; filteredOut: boolean },
) {
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_usage_coverage")) {
    return { coverage: "unavailable" as const, sinceAt: null, totals: null };
  }
  const k = getNodeSqliteKysely<UsageDatabase>(db);
  const coverage = executeSqliteQuerySync(
    db,
    k.selectFrom("protected_usage_coverage").select("since_at").where("name", "=", "automation"),
  ).rows[0];
  if (!coverage || input.endAt <= coverage.since_at) {
    return {
      coverage: "unavailable" as const,
      sinceAt: coverage?.since_at ?? null,
      totals: null,
    };
  }
  const metadata = { coverage: "since_cutover" as const, sinceAt: coverage.since_at };
  if (input.filteredOut) {
    return { ...metadata, totals: null };
  }
  let base = k
    .selectFrom("protected_automation_usage_daily")
    .where("day", ">=", dayAt(Math.max(input.startAt ?? 0, coverage.since_at)))
    .where("day", "<=", dayAt(input.endAt - 1));
  if (input.member !== undefined) {
    base = base.where("profile_id", "=", input.member);
  }
  const rows = executeSqliteQuerySync(
    db,
    base
      .select(["trigger", "status"])
      .select(({ fn }) => fn.sum<number>("runs").as("runs"))
      .groupBy(["trigger", "status"]),
  ).rows;
  const totals = { completed: 0, succeeded: 0, failed: 0, skipped: 0, scheduled: 0, manual: 0 };
  for (const row of rows) {
    totals.completed += row.runs;
    totals[row.status] += row.runs;
    totals[row.trigger] += row.runs;
  }
  return { ...metadata, totals };
}
