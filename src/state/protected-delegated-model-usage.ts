import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema.js";

const table = "protected_delegated_model_usage";
type UsageRow = {
  profile_id: string;
  provider: "github-copilot";
  model_id: string;
  resets_at: number;
  uncached_input: number;
  output: number;
};
const queries = (db: DatabaseSync) =>
  getNodeSqliteKysely<{ protected_delegated_model_usage: UsageRow }>(db);
const ensureSchema = createOpenClawStateSchemaEnsurer({
  table,
  operationLabel: "protected.usage.delegated.schema",
});
const hasUsage = (db: DatabaseSync) => getAdmittedSqliteSchemaFacts(db)?.tables.has(table);

export type ProtectedDelegatedModelUsage = {
  provider: "github-copilot";
  modelId: string;
  resetsAt: number;
  uncachedInput: number;
  output: number;
};

export function ensureProtectedDelegatedModelUsageSchema(database: OpenClawStateDatabase) {
  ensureSchema({ path: database.path });
}

export function addProtectedDelegatedModelUsage(
  db: DatabaseSync,
  profileId: string,
  usage: ProtectedDelegatedModelUsage,
) {
  const row: UsageRow = {
    profile_id: profileId,
    provider: usage.provider,
    model_id: usage.modelId,
    resets_at: usage.resetsAt,
    uncached_input: usage.uncachedInput,
    output: usage.output,
  };
  executeSqliteQuerySync(
    db,
    queries(db)
      .insertInto(table)
      .values(row)
      .onConflict((conflict) =>
        conflict
          .columns(["profile_id", "provider", "model_id"])
          .doUpdateSet((eb) => ({
            resets_at: row.resets_at,
            uncached_input: eb
              .case()
              .when("resets_at", "=", row.resets_at)
              .then(eb("uncached_input", "+", row.uncached_input))
              .else(row.uncached_input)
              .end(),
            output: eb
              .case()
              .when("resets_at", "=", row.resets_at)
              .then(eb("output", "+", row.output))
              .else(row.output)
              .end(),
          }))
          .where("resets_at", "<=", row.resets_at),
      ),
  );
}

export function readProtectedDelegatedModelUsage(
  database: OpenClawStateDatabase,
  resetsAt: number,
) {
  if (!hasUsage(database.db)) {
    return [];
  }
  return executeSqliteQuerySync(
    database.db,
    queries(database.db).selectFrom(table).selectAll().where("resets_at", "=", resetsAt),
  ).rows.map((row) => ({
    profileId: row.profile_id,
    provider: row.provider,
    modelId: row.model_id,
    resetsAt: row.resets_at,
    uncachedInput: row.uncached_input,
    output: row.output,
  }));
}

export function removeProtectedDelegatedModelUsage(db: DatabaseSync, profileId: string) {
  if (hasUsage(db)) {
    executeSqliteQuerySync(db, queries(db).deleteFrom(table).where("profile_id", "=", profileId));
  }
}
