import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  collectSqliteSchemaIssues,
  type SqliteSchemaCompatibility,
} from "../infra/sqlite-schema-contract.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { createStorageValueEncryption } from "../storage/encryption.js";
import {
  disposeSqliteStorageValueEncryption,
  registerSqliteStorageValueEncryption,
  sealSqliteStoragePlaintext,
} from "../storage/sqlite-encryption.js";
import { ensureFirstUseStateColumns } from "./openclaw-state-db-schema-helpers.js";
import { assertSupportedStateSchemaVersion } from "./openclaw-state-db-schema-version.js";
import {
  createProtectedSharedStateKeyCheck,
  PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION,
  PROTECTED_SHARED_STATE_SCHEMA_VERSION,
} from "./openclaw-state-protected-marker.js";
import { migrateExistingProtectedSharedStateInTransaction } from "./openclaw-state-protected-migration.js";
import {
  detachProtectedModelGrantCredentialsInTransaction,
  PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA,
  PROTECTED_SHARED_STATE_SCHEMA_SQL,
  PROTECTED_V38_SHARED_STATE_SCHEMA_SQL,
  widenProtectedCronScratchInDatabase,
} from "./openclaw-state-protected-schema.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import {
  parseProtectedAutomationDefinition,
  protectedAutomationDefinitionContext,
} from "./protected-automation-storage-codec.js";

it("upgrades encrypted v38 automations without rewriting their definition or revision", () => {
  using db = new DatabaseSync(":memory:");
  const v38 = PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION;
  registerSqliteStorageValueEncryption(db, createStorageValueEncryption(Buffer.alloc(32, 7)));
  try {
    db.exec(`
      PRAGMA user_version = ${v38};
      ${PROTECTED_V38_SHARED_STATE_SCHEMA_SQL}
      CREATE TABLE user_profiles (id TEXT PRIMARY KEY) STRICT;
      INSERT INTO user_profiles VALUES ('member');
      INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', ${v38}, 1, 1);
      INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
        VALUES ('state.schema.contentVersion', '${v38}', 1);
    `);
    db.prepare("INSERT INTO grogu_protected_shared_state VALUES (1, ?, 0)").run(
      createProtectedSharedStateKeyCheck(db),
    );
    const id = "00000000-0000-4000-8000-000000000001";
    const ciphertext = JSON.stringify(
      sealSqliteStoragePlaintext(
        db,
        "synthetic definition",
        protectedAutomationDefinitionContext(id),
      ),
    );
    db.prepare(`
      INSERT INTO protected_automations
        (id, creator_profile_id, central_owner_profile_id, provider, definition_json,
         definition_revision, visibility, created_at, updated_at)
      VALUES (?, 'member', 'member', 'sparky', ?, 7, 'private', 11, 13)
    `).run(id, ciphertext);
    expect(assertSupportedStateSchemaVersion(db, ":memory:")).toBe(v38);
    db.exec("BEGIN IMMEDIATE");
    migrateExistingProtectedSharedStateInTransaction(db, v38);
    db.exec("COMMIT");
    expect(assertSupportedStateSchemaVersion(db, ":memory:")).toBe(
      PROTECTED_SHARED_STATE_SCHEMA_VERSION,
    );
    expect(collectSqliteSchemaIssues(db, PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA)).toEqual([]);
    expect(
      db.prepare("SELECT definition_json, definition_revision FROM protected_automations").get(),
    ).toEqual({ definition_json: ciphertext, definition_revision: 7 });
    expect(db.prepare("SELECT revision FROM protected_automation_method_versions").all()).toEqual(
      [],
    );
  } finally {
    disposeSqliteStorageValueEncryption(db);
  }
});

it("removes Research follows from a v37 encrypted definition without resetting the run cursor", () => {
  using db = new DatabaseSync(":memory:");
  registerSqliteStorageValueEncryption(db, createStorageValueEncryption(Buffer.alloc(32, 7)));
  try {
    db.exec(`
      PRAGMA user_version = 37;
      CREATE TABLE user_profiles (id TEXT PRIMARY KEY, merged_into TEXT) STRICT;
      INSERT INTO user_profiles (id) VALUES ('member');
      ${PROTECTED_V38_SHARED_STATE_SCHEMA_SQL}
      INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 37, 1, 1);
      INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
        VALUES ('state.schema.contentVersion', '37', 1);
    `);
    db.prepare("INSERT INTO grogu_protected_shared_state VALUES (1, ?, 0)").run(
      createProtectedSharedStateKeyCheck(db),
    );
    const id = "00000000-0000-4000-8000-000000000001";
    const definition = {
      name: "Fixture",
      instructions: "Read the fare report.",
      whenToNotify: "Only on change.",
      agentId: "grogu",
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 60_000 },
    };
    const old = { ...definition, researchTopicIds: ["fare-watch"] };
    const ciphertext = JSON.stringify(
      sealSqliteStoragePlaintext(db, JSON.stringify(old), protectedAutomationDefinitionContext(id)),
    );
    db.prepare(`
      INSERT INTO protected_automations
        (id, creator_profile_id, central_owner_profile_id, provider, definition_json,
         definition_revision, visibility, created_at, updated_at)
        VALUES (?, 'member', 'member', 'sparky', ?, 7, 'private', 11, 13)
    `).run(id, ciphertext);
    db.prepare(`
      INSERT INTO protected_automation_run_chats
        (automation_id, profile_id, chat_id, last_scheduled_at_ms, charged_bytes)
        VALUES (?, 'member', 'chat', 42, 512)
    `).run(id);
    const readCursor = () => db.prepare("SELECT * FROM protected_automation_run_chats").get();
    const cursor = readCursor();
    const readRow = db.prepare("SELECT * FROM protected_automations WHERE id = ?");
    const before = readRow.get(id);
    db.exec("BEGIN IMMEDIATE");
    migrateExistingProtectedSharedStateInTransaction(db, 37);
    db.exec("COMMIT");
    expect(assertSupportedStateSchemaVersion(db, ":memory:")).toBe(
      PROTECTED_SHARED_STATE_SCHEMA_VERSION,
    );
    const row = readRow.get(id);
    if (typeof row?.definition_json !== "string" || typeof row.id !== "string") {
      throw new Error("Migrated automation definition is missing.");
    }
    expect(row).toEqual({ ...before, definition_json: expect.stringMatching(/^"OCSEAL1:/u) });
    expect(
      parseProtectedAutomationDefinition(db, {
        id: row.id,
        definition_json: row.definition_json,
        pacing_min_ms: null,
        pacing_max_ms: null,
      }),
    ).toEqual(definition);
    expect(readCursor()).toEqual(cursor);
  } finally {
    disposeSqliteStorageValueEncryption(db);
  }
});

it("detaches credentials without changing model grant IDs and limits", () => {
  using db = new DatabaseSync(":memory:");
  const table = "user_model_account_grants";
  const predecessor = extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, table, {
    endMarker: "ON user_model_account_grants(recipient_profile_id, id);\n",
  });
  db.exec(`
    CREATE TABLE user_profiles (id TEXT PRIMARY KEY) STRICT;
    INSERT INTO user_profiles VALUES ('owner'), ('member');
    ${predecessor}
    INSERT INTO user_model_account_grants VALUES
      ('first', 'owner', 'member', 'github-copilot', 'luna', 'older-account', 1, 100, 200, 300),
      ('second', 'owner', 'member', 'github-copilot', 'luna', 'newer-account', 2, 110, NULL, 400);
    BEGIN IMMEDIATE;
  `);
  detachProtectedModelGrantCredentialsInTransaction(
    db,
    42,
    (_grantor, _recipient, account) => account === "newer-account",
  );
  db.exec("COMMIT");
  expect(db.prepare("SELECT * FROM user_model_account_grants ORDER BY id").all()).toEqual([
    {
      id: "first",
      grantor_profile_id: "owner",
      recipient_profile_id: "member",
      provider: "github-copilot",
      model_id: "luna",
      revoked_at: 42,
      created_at: 1,
      storage_bytes: 100,
      uncached_input_limit: 200,
      output_limit: 300,
    },
    {
      id: "second",
      grantor_profile_id: "owner",
      recipient_profile_id: "member",
      provider: "github-copilot",
      model_id: "luna",
      revoked_at: null,
      created_at: 2,
      storage_bytes: 110,
      uncached_input_limit: null,
      output_limit: 400,
    },
  ]);
});

it("upgrades populated automation tables without rewriting rows or resetting a cursor on replay", () => {
  const db = new DatabaseSync(":memory:");
  const tables = ["protected_automations", "protected_automation_run_chats"];
  const schema = tables
    .map((table) => extractSqliteTableSchema(PROTECTED_SHARED_STATE_SCHEMA_SQL, table))
    .join("\n");
  const priorSchema = schema.replace(/,\n {2}(?:pacing_\w+ INTEGER|state_ciphertext TEXT)/gu, "");
  const id = "00000000-0000-4000-8000-000000000001";
  try {
    db.exec(`
      PRAGMA user_version = 21;
      CREATE TABLE user_profiles (id TEXT PRIMARY KEY) STRICT;
      INSERT INTO user_profiles VALUES ('owner');
      ${priorSchema}
    `);
    db.prepare(`INSERT INTO protected_automations
      (id, creator_profile_id, central_owner_profile_id, provider, definition_json,
       definition_revision, visibility, created_at, updated_at)
      VALUES (?, 'owner', 'owner', 'sparky', ?, 1, 'private', 1, 1)`).run(
      id,
      '"opaque legacy envelope"',
    );
    db.prepare(`INSERT INTO protected_automation_run_chats
      (automation_id, profile_id, chat_id, last_scheduled_at_ms, charged_bytes)
      VALUES (?, 'owner', 'chat', 42, 512)`).run(id);
    const definition = () => db.prepare("SELECT * FROM protected_automations").get();
    const chat = () => db.prepare("SELECT * FROM protected_automation_run_chats").get();
    const oldDefinition = definition();
    const oldChat = chat();
    db.exec("BEGIN IMMEDIATE");
    ensureFirstUseStateColumns(db, tables);
    db.exec("ROLLBACK");
    expect(definition()).toEqual(oldDefinition);
    expect(chat()).toEqual(oldChat);

    ensureFirstUseStateColumns(db, tables);
    expect(collectSqliteSchemaIssues(db, schema)).toEqual([]);
    expect(definition()).toEqual({ ...oldDefinition, pacing_min_ms: null, pacing_max_ms: null });
    expect(chat()).toEqual({
      ...oldChat,
      pacing_revision: null,
      pacing_next_at_ms: null,
      pacing_reason: null,
      pacing_failures: null,
      state_ciphertext: null,
    });
    db.exec(`UPDATE protected_automations SET pacing_min_ms = 60000, pacing_max_ms = 90000;
      UPDATE protected_automation_run_chats SET
        pacing_revision = 1, pacing_next_at_ms = 80000, pacing_reason = 1, pacing_failures = 0,
        state_ciphertext = 'synthetic encrypted markers'`);
    const paced = [definition(), chat()];
    ensureFirstUseStateColumns(db, tables);
    expect([definition(), chat()]).toEqual(paced);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 21 });
  } finally {
    db.close();
  }
});

it("keeps the personal scratch limit and verifies the protected v21 constraint", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const scratch = (schema: string) =>
      extractSqliteTableSchema(schema, "cron_job_scratch", { errorMessage: "missing scratch" });
    const personal = scratch(OPENCLAW_STATE_SCHEMA_SQL);
    const protectedSchema = scratch(PROTECTED_SHARED_STATE_SCHEMA_SQL);
    db.exec(personal);
    db.exec(
      "CREATE INDEX idx_cron_job_scratch_store_updated ON cron_job_scratch(store_key, updated_at_ms DESC, job_id)",
    );
    const insert = db.prepare("INSERT INTO cron_job_scratch VALUES ('store', ?, ?, 1, NULL, 1)");
    insert.run("job", "x".repeat(262_144));
    expect(() => insert.run("too-large", "x".repeat(262_145))).toThrow();
    const policy: SqliteSchemaCompatibility = {};
    expect(collectSqliteSchemaIssues(db, protectedSchema, policy)).not.toEqual([]);
    db.exec("BEGIN IMMEDIATE");
    widenProtectedCronScratchInDatabase(db);
    db.exec("COMMIT");
    expect(collectSqliteSchemaIssues(db, protectedSchema, policy)).toEqual([]);
    expect(collectSqliteSchemaIssues(db, personal, policy)).not.toEqual([]);
    expect(db.prepare("SELECT length(content) AS length FROM cron_job_scratch").get()?.length).toBe(
      262_144,
    );
    insert.run("protected-limit", "x".repeat(699_188));
    expect(() => insert.run("too-large", "x".repeat(699_189))).toThrow();
  } finally {
    db.close();
  }
});
