import type { DatabaseSync } from "node:sqlite";
import { sql, type SelectQueryBuilder } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { sqliteErrorCode } from "../infra/sqlite-error-diagnostics.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { parseProtectedAutomationDefinition } from "./protected-automation-storage-codec.js";
import type { ProtectedAutomationDatabase } from "./protected-automations.js";
import type { FeedbackDatabase } from "./protected-feedback.js";

export function readAutomationTurnUsage(
  db: DatabaseSync,
  filtered: SelectQueryBuilder<FeedbackDatabase, "protected_feedback_runs", Record<never, never>>,
  telemetryUri: string | null | undefined,
) {
  if (!telemetryUri) {
    return { byAutomation: telemetryUri === null ? null : [], byAutomationTruncated: false };
  }
  // Read only the trace attribution here. The Usage store still owns the token totals.
  let attached = false;
  const rows = (() => {
    try {
      db.prepare("ATTACH DATABASE ? AS usage_traces").run(telemetryUri);
      attached = true;
      const attributed = filtered
        .where("origin", "in", ["automation", "research"])
        .where(sql<boolean>`exists (
          select 1 from protected_admissions as admission
          where admission.profile_id = protected_feedback_runs.profile_id
            and admission.status = 'approved'
        )`)
        .select(["profile_id", "status", "input_tokens", "output_tokens"])
        .select(
          sql<string>`(
            select json_extract(event.facts_json, '$.automation_id')
            from usage_traces.events as event
            where event.trace_id = protected_feedback_runs.id and event.type = 'automation.lifecycle'
              and json_type(event.facts_json, '$.automation_id') = 'text'
            order by event.at_ms desc, event.event_id desc
            limit 1
          )`.as("id"),
        );
      return executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<FeedbackDatabase>(db)
          .with("attributed", () => attributed)
          .selectFrom("attributed")
          .where("id", "is not", null)
          .select(["id", "profile_id as personId"])
          .select(({ fn }) => [
            fn.countAll<number>().as("turns"),
            fn.countAll<number>().filterWhere("status", "=", "failed").as("failed"),
            fn.sum<number | null>("input_tokens").as("inputTotal"),
            fn.count<number>("input_tokens").as("inputMeasured"),
            fn.sum<number | null>("output_tokens").as("outputTotal"),
            fn.count<number>("output_tokens").as("outputMeasured"),
          ])
          .groupBy(["id", "profile_id"])
          .orderBy("turns", "desc")
          .orderBy("id")
          .orderBy("profile_id")
          .limit(51),
      ).rows;
    } catch (error) {
      const code = sqliteErrorCode(error);
      if (code !== "ERR_SQLITE_ERROR" && !code?.startsWith("SQLITE_")) {
        throw error;
      }
      console.warn("[protected-telemetry] automation attribution query unavailable", code);
      return null;
    } finally {
      if (attached) {
        db.exec("DETACH DATABASE usage_traces");
      }
    }
  })();
  if (!rows) {
    return { byAutomation: null, byAutomationTruncated: false };
  }
  const page = rows.slice(0, 50);
  const names =
    page.length && getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_automations")
      ? executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<ProtectedAutomationDatabase>(db)
            .selectFrom("protected_automations")
            .select(["id", "definition_json", "pacing_min_ms", "pacing_max_ms"])
            .where(
              "id",
              "in",
              page.map(({ id }) => id),
            ),
        ).rows
      : [];
  const nameById = new Map(
    names.map((row) => [row.id, parseProtectedAutomationDefinition(db, row).name]),
  );
  return {
    byAutomation: page.map(
      ({
        id,
        personId,
        turns,
        failed,
        inputTotal,
        inputMeasured,
        outputTotal,
        outputMeasured,
      }) => ({
        id,
        name: nameById.get(id) ?? null,
        personId,
        turns,
        failed,
        inputTokens: { total: inputTotal, measured: inputMeasured },
        outputTokens: { total: outputTotal, measured: outputMeasured },
      }),
    ),
    byAutomationTruncated: rows.length > page.length,
  };
}
