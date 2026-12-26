import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import { Value } from "typebox/value";
import {
  isValidProtectedAutomationPacing,
  ProtectedAutomationDraftSchema,
  type ProtectedAutomationDraft,
} from "../../packages/gateway-protocol/src/protected.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import {
  hasSqliteStorageValueEncryption,
  isSqliteStorageValueEncryptionStrict,
  openSqliteStorageText,
  protectedStorageValueContext,
  sealSqliteStoragePlaintext,
  sealSqliteStorageText,
} from "../storage/sqlite-encryption.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { protectedAutomationMethodCharge } from "./protected-automation-method-versions.js";
import type { ProtectedAutomationDatabase } from "./protected-automations.js";

export function protectedAutomationDefinitionContext(id: string): string {
  return protectedStorageValueContext("protected_automations", "definition_json", [id]);
}

// Reserve one full SQLite INTEGER per populated bound, independent of its on-page encoding.
const boundBytes = 8;
/* kysely-allow-raw: use the stored UTF-8 payload and the same logical INTEGER charge on all receipts. */
const storedDefinitionCharge = sql<number>`length(CAST(definition_json AS BLOB)) +
  ${boundBytes} * ((pacing_min_ms IS NOT NULL) + (pacing_max_ms IS NOT NULL))`;

export function storedAutomationCharge(db: DatabaseSync) {
  return sql<number>`${storedDefinitionCharge} + ${protectedAutomationMethodCharge(db)}`;
}

export function storedDefinition(db: DatabaseSync, id: string, draft: ProtectedAutomationDraft) {
  // The old strict reader must still see only its fixed fallback schedule, even after decryption.
  const { pacing, ...fallback } = draft;
  const json = JSON.stringify(fallback);
  const value = isSqliteStorageValueEncryptionStrict(db)
    ? JSON.stringify(sealSqliteStorageText(db, json, protectedAutomationDefinitionContext(id)))
    : json;
  return {
    columns: {
      definition_json: value,
      pacing_min_ms: pacing?.minMs ?? null,
      pacing_max_ms: pacing?.maxMs ?? null,
    },
    bytes: Buffer.byteLength(value) + (pacing ? 2 * boundBytes : 0),
  };
}

export function planProtectedAutomationDefinitionEdit(
  current: {
    definition: ProtectedAutomationDraft;
    visibility: "private" | "shared";
    enabled: boolean;
  },
  input: {
    definition: ProtectedAutomationDraft;
    enabled?: boolean;
  },
) {
  const contextAccess = input.definition.contextAccess ?? current.definition.contextAccess;
  const contextChanged =
    (contextAccess ?? "member") !== (current.definition.contextAccess ?? "member");
  if (
    contextChanged &&
    (contextAccess !== "member" ||
      current.visibility !== "private" ||
      input.definition.model.accountGrantId ||
      input.definition.fallbackModel?.accountGrantId)
  ) {
    return undefined;
  }
  return {
    definition: { ...input.definition, contextAccess },
    preserveSchedule:
      contextChanged &&
      isDeepStrictEqual(input.definition.schedule, current.definition.schedule) &&
      isDeepStrictEqual(input.definition.pacing, current.definition.pacing) &&
      (input.enabled ?? current.enabled) === current.enabled,
  };
}

export function readStoredAutomationBytes(db: DatabaseSync, id: string) {
  const row = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<ProtectedAutomationDatabase>(db)
      .selectFrom("protected_automations")
      .select([
        storedDefinitionCharge.as("definitionBytes"),
        protectedAutomationMethodCharge(db).as("methodBytes"),
      ])
      .where("id", "=", id),
  ).rows[0];
  if (!row) {
    throw new Error("Protected automation disappeared while measuring its stored size.");
  }
  return { ...row, totalBytes: row.definitionBytes + row.methodBytes };
}

export function assertStoredAutomationBytes(
  db: DatabaseSync,
  id: string,
  expected: number,
): number {
  const bytes = readStoredAutomationBytes(db, id).totalBytes;
  if (bytes !== expected) {
    throw new Error("Protected automation stored size did not match its write.");
  }
  return bytes;
}

export function readStoredDefinition(
  db: DatabaseSync,
  row: { id: string; definition_json: string },
): string {
  if (!isSqliteStorageValueEncryptionStrict(db)) {
    return row.definition_json;
  }
  return openStoredDefinition(db, row);
}

function openStoredDefinition(db: DatabaseSync, row: { id: string; definition_json: string }) {
  let envelope: unknown;
  try {
    envelope = JSON.parse(row.definition_json);
  } catch {
    throw new Error("Stored protected automation envelope is invalid JSON.");
  }
  if (typeof envelope !== "string") {
    throw new Error("Stored protected automation envelope is invalid.");
  }
  return openSqliteStorageText(db, envelope, protectedAutomationDefinitionContext(row.id));
}

export function retireProtectedAutomationResearchFollowsInTransaction(db: DatabaseSync): void {
  if (!db.isTransaction || !hasSqliteStorageValueEncryption(db)) {
    throw new Error("Retiring Research follows requires the protected schema transaction and key.");
  }
  if (!tableExists(db, "protected_automations")) {
    return;
  }
  // sqlite-allow-raw: rewrite only encrypted definition payloads during schema publication.
  const rows = db.prepare("SELECT id, definition_json FROM protected_automations ORDER BY id");
  const update = db.prepare("UPDATE protected_automations SET definition_json = ? WHERE id = ?");
  for (const { id, definition_json } of rows.iterate()) {
    if (typeof id !== "string" || typeof definition_json !== "string") {
      throw new Error("Retiring Research follows found an invalid automation row.");
    }
    const definition: unknown = JSON.parse(openStoredDefinition(db, { id, definition_json }));
    if (typeof definition !== "object" || definition === null || Array.isArray(definition)) {
      throw new Error("Retiring Research follows found an invalid automation definition.");
    }
    if ("researchTopicIds" in definition) {
      delete definition.researchTopicIds;
      const sealed = sealSqliteStoragePlaintext(
        db,
        JSON.stringify(definition),
        protectedAutomationDefinitionContext(id),
      );
      if (Number(update.run(JSON.stringify(sealed), id).changes) !== 1) {
        throw new Error("Retiring Research follows could not update the automation definition.");
      }
    }
  }
}

export function assertValidDraft(draft: ProtectedAutomationDraft): void {
  if (draft.howToCheck !== undefined) {
    throw new TypeError("How to check must use the protected automation method store.");
  }
  if (!Value.Check(ProtectedAutomationDraftSchema, draft)) {
    throw new TypeError("Protected automation definition does not match its schema.");
  }
  if (draft.pacing && !isValidProtectedAutomationPacing(draft.schedule, draft.pacing)) {
    throw new TypeError("Protected automation pacing range must contain its fallback interval.");
  }
}

export function parseProtectedAutomationDefinition(
  db: DatabaseSync,
  row: Pick<
    ProtectedAutomationDatabase["protected_automations"],
    "id" | "definition_json" | "pacing_min_ms" | "pacing_max_ms"
  >,
): ProtectedAutomationDraft {
  const definitionJson = readStoredDefinition(db, row);
  let definition: unknown;
  try {
    definition = JSON.parse(definitionJson);
  } catch {
    throw new Error("Stored protected automation definition is invalid JSON.");
  }
  if (
    !Value.Check(ProtectedAutomationDraftSchema, definition) ||
    definition.pacing !== undefined ||
    definition.howToCheck !== undefined
  ) {
    throw new Error("Stored protected automation definition does not match its schema.");
  }
  if (row.pacing_min_ms === null && row.pacing_max_ms === null) {
    return definition;
  }
  if (row.pacing_min_ms === null || row.pacing_max_ms === null) {
    throw new Error("Stored protected automation pacing bounds are incomplete.");
  }
  const paced = { ...definition, pacing: { minMs: row.pacing_min_ms, maxMs: row.pacing_max_ms } };
  assertValidDraft(paced);
  return paced;
}

/** Rewrites existing definitions within the shared-state schema transaction. */
export function migrateProtectedAutomationsToEncryptedStorageInDatabase(db: DatabaseSync): void {
  if (!db.isTransaction || isSqliteStorageValueEncryptionStrict(db)) {
    throw new Error("Protected automation migration requires an unencrypted transaction.");
  }
  if (!hasSqliteStorageValueEncryption(db)) {
    throw new Error("Protected automation migration requires the protected storage key.");
  }
  if (!tableExists(db, "protected_automations")) {
    return;
  }
  runSqliteImmediateTransactionSync(db, () => {
    // sqlite-allow-raw: migration streams definitions through the admitted schema connection.
    const rows = db.prepare("SELECT id, definition_json FROM protected_automations ORDER BY id");
    const update = db.prepare("UPDATE protected_automations SET definition_json = ? WHERE id = ?");
    const readback = db.prepare("SELECT definition_json FROM protected_automations WHERE id = ?");
    for (const row of rows.iterate()) {
      if (typeof row.id !== "string" || typeof row.definition_json !== "string") {
        throw new Error("Protected automation migration found an invalid definition.");
      }
      const owner = protectedAutomationDefinitionContext(row.id);
      const sealed = JSON.stringify(sealSqliteStoragePlaintext(db, row.definition_json, owner));
      const result = update.run(sealed, row.id);
      const stored = readback.get(row.id)?.definition_json;
      if (
        (result.changes !== 1 && result.changes !== 1n) ||
        typeof stored !== "string" ||
        stored !== sealed
      ) {
        throw new Error("Protected automation migration could not verify its stored definition.");
      }
      const envelope: unknown = JSON.parse(stored);
      if (
        typeof envelope !== "string" ||
        openSqliteStorageText(db, envelope, owner) !== row.definition_json
      ) {
        throw new Error("Protected automation migration could not open its stored definition.");
      }
    }
  });
}
