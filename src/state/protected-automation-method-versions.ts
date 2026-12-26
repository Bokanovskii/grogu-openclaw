import type { DatabaseSync } from "node:sqlite";
import { expressionBuilder, sql } from "kysely";
import { PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT } from "../../packages/gateway-protocol/src/protected-automation.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import {
  isSqliteStorageValueEncryptionStrict,
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStoragePlaintext,
} from "../storage/sqlite-encryption.js";
import { PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA_VERSION } from "./openclaw-state-protected-marker.js";
import { PROTECTED_AUTOMATION_METHOD_VERSIONS_TABLE as table } from "./openclaw-state-protected-schema.js";
import type { ProtectedAutomationDatabase } from "./protected-automations.js";

const priorVersions = 100;
// The stored charge includes an allowance for row metadata and its primary-key index.
const versionOverheadBytes = 256;
/* kysely-allow-raw: charge ciphertext bytes using the same UTF-8 storage unit as definitions. */
const rowCharge = sql<number>`COALESCE(length(CAST(ciphertext AS BLOB)), 0) + ${versionOverheadBytes}`;

export type ProtectedAutomationHowToCheckUpdated = {
  atMs: number;
  by: "member" | "run";
  runId?: string;
};

export type ProtectedAutomationHowToCheckVersion = ProtectedAutomationHowToCheckUpdated & {
  revision: number;
  howToCheck: string | null;
};

type MethodVersionDatabase = {
  protected_automation_method_versions: {
    automation_id: string;
    revision: number;
    ciphertext: string | null;
    updated_at_ms: number;
    updated_by: "member" | "run";
    run_id: string | null;
  };
};

type VersionRow = MethodVersionDatabase[typeof table];
const typed = getNodeSqliteKysely<MethodVersionDatabase>;

function hasMethodVersions(db: DatabaseSync): boolean {
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    return false;
  }
  const facts = getAdmittedSqliteSchemaFacts(db);
  return (
    facts !== undefined &&
    facts.userVersion >= PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA_VERSION &&
    facts.tables.has(table)
  );
}

export function assertProtectedAutomationHowToCheck(text: string | null): void {
  if (
    text !== null &&
    (typeof text !== "string" ||
      text.length > PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT ||
      !/\S/u.test(text) ||
      !text.isWellFormed())
  ) {
    throw new Error("How to check must be well-formed text of at most 16,384 characters.");
  }
}

function versions(db: DatabaseSync, id: string) {
  return typed(db).selectFrom(table).where("automation_id", "=", id).orderBy("revision", "desc");
}

function context(id: string, revision: number): string {
  return protectedStorageValueContext(table, "ciphertext", [id, revision]);
}

function decode(db: DatabaseSync, row: VersionRow): ProtectedAutomationHowToCheckVersion {
  return {
    revision: row.revision,
    howToCheck:
      row.ciphertext === null
        ? null
        : openSqliteStorageText(db, row.ciphertext, context(row.automation_id, row.revision)),
    atMs: row.updated_at_ms,
    by: row.updated_by,
    ...(row.run_id !== null && { runId: row.run_id }),
  };
}

export function readProtectedAutomationMethodVersion(
  db: DatabaseSync,
  id: string,
  revision?: number,
) {
  if (!hasMethodVersions(db)) {
    return undefined;
  }
  const query = versions(db, id).selectAll().limit(1);
  const row = executeSqliteQuerySync(
    db,
    revision === undefined ? query : query.where("revision", "=", revision),
  ).rows[0];
  return row ? decode(db, row) : undefined;
}

export function readProtectedAutomationMethodVersions(db: DatabaseSync, id: string) {
  if (!hasMethodVersions(db)) {
    return [];
  }
  return executeSqliteQuerySync(db, versions(db, id).selectAll()).rows.map((row) =>
    decode(db, row),
  );
}

export function protectedAutomationMethodCharge(db: DatabaseSync) {
  if (!hasMethodVersions(db)) {
    return sql<number>`0`;
  }
  const query = expressionBuilder<
    ProtectedAutomationDatabase & MethodVersionDatabase,
    "protected_automations"
  >()
    .selectFrom(table)
    .select(({ fn }) => fn.coalesce(fn.sum<number>(rowCharge), sql<number>`0`).as("bytes"))
    .whereRef("automation_id", "=", "protected_automations.id");
  return sql<number>`(${query})`;
}

export function planProtectedAutomationMethodVersion(
  db: DatabaseSync,
  id: string,
  text: string | null,
  updated: ProtectedAutomationHowToCheckUpdated,
  expectedRevision?: number,
) {
  assertProtectedAutomationHowToCheck(text);
  const current = readProtectedAutomationMethodVersion(db, id);
  const revision = current?.revision ?? 0;
  if (
    (expectedRevision !== undefined && expectedRevision !== revision) ||
    (current?.howToCheck ?? null) === text
  ) {
    return undefined;
  }
  if (!hasMethodVersions(db)) {
    throw new Error("How to check requires the admitted protected automation method schema.");
  }
  const nextRevision = revision + 1;
  const ciphertext =
    text === null ? null : sealSqliteStoragePlaintext(db, text, context(id, nextRevision));
  const pruneThrough = nextRevision - priorVersions - 1;
  const retired =
    pruneThrough > 0
      ? executeSqliteQuerySync(
          db,
          versions(db, id).where("revision", "<=", pruneThrough).select(rowCharge.as("bytes")),
        ).rows.reduce((sum, row) => sum + row.bytes, 0)
      : 0;
  return {
    row: {
      automation_id: id,
      revision: nextRevision,
      ciphertext,
      updated_at_ms: updated.atMs,
      updated_by: updated.by,
      run_id: updated.runId ?? null,
    },
    pruneThrough,
    deltaBytes:
      versionOverheadBytes + (ciphertext === null ? 0 : Buffer.byteLength(ciphertext)) - retired,
  };
}

export function commitProtectedAutomationMethodVersion(
  db: DatabaseSync,
  plan: NonNullable<ReturnType<typeof planProtectedAutomationMethodVersion>>,
): void {
  if (!db.isTransaction) {
    throw new Error("Protected automation method update requires the owner transaction.");
  }

  executeSqliteQuerySync(db, typed(db).insertInto(table).values(plan.row));
  if (plan.pruneThrough > 0) {
    executeSqliteQuerySync(
      db,
      typed(db)
        .deleteFrom(table)
        .where("automation_id", "=", plan.row.automation_id)
        .where("revision", "<=", plan.pruneThrough),
    );
  }
}

export function planProtectedAutomationRunMethod(
  db: DatabaseSync,
  run: { automationId: string; now: number; runId: string },
  method: { text: string; expectedRevision: number },
) {
  if (
    !Number.isSafeInteger(method.expectedRevision) ||
    method.expectedRevision < 0 ||
    typeof method.text !== "string"
  ) {
    throw new Error("Invalid protected automation run method update.");
  }
  return planProtectedAutomationMethodVersion(
    db,
    run.automationId,
    method.text,
    { atMs: run.now, by: "run", runId: run.runId },
    method.expectedRevision,
  );
}
