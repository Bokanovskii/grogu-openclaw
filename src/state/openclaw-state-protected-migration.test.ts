import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { sealSecretStoreValue } from "../secrets/store/secret-store-encryption.js";
import { createStorageValueEncryption } from "../storage/encryption.js";
import {
  disposeSqliteStorageValueEncryption,
  isSqliteStorageValueEncryptionStrict,
  registerSqliteStorageValueEncryption,
  setSqliteStorageValueEncryptionStrict,
} from "../storage/sqlite-encryption.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import { assertCurrentStateRuntimeSchema } from "./openclaw-state-db-fast-path.js";
import { repairStateSchema } from "./openclaw-state-db-repair.js";
import { assertSupportedStateSchemaVersion } from "./openclaw-state-db-schema-version.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { cleanupProtectedSharedStateAfterMigration } from "./openclaw-state-protected-cleanup.js";
import {
  PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  PROTECTED_RUN_FAILURE_SCHEMA_VERSION,
  PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION,
  LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION,
  PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION,
  PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION,
  PROTECTED_INBOX_READ_SCHEMA_VERSION,
  PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION,
  PROTECTED_MODEL_GRANTS_SCHEMA_VERSION,
  PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION,
  PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION,
  LEGACY_PROTECTED_STATE_V24,
  PROTECTED_RUN_CHAT_SCHEMA_VERSION,
  PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION,
  PROTECTED_USAGE_RETENTION_SCHEMA_VERSION,
  readProtectedSharedStateMarker,
} from "./openclaw-state-protected-marker.js";
import {
  migrateExistingProtectedSharedStateInTransaction,
  migrateProtectedSharedStateInTransaction,
} from "./openclaw-state-protected-migration.js";
import { inspectStateDatabaseSchema } from "./openclaw-state-schema-preflight.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import { prepareProtectedAutomationResultText } from "./protected-automation-results-encryption.js";
import { openProtectedConversationPost } from "./protected-conversation-posts.js";
import { ensureProtectedFeedbackSchema } from "./protected-feedback.js";

it.each([
  undefined,
  "idx_protected_feedback_reports_created",
  "idx_protected_feedback_reports_run",
  "idx_protected_feedback_runs_evidence",
])("admits prior encrypted feedback storage without accepting drift (%s)", async (driftedIndex) => {
  await withTempDir("protected-feedback-upgrade-", async (directory) => {
    const stateDir = path.join(directory, "state");
    const pathname = path.join(stateDir, "state", "openclaw.sqlite");
    const keyPath = path.join(directory, "key");
    mkdirSync(path.dirname(pathname), { recursive: true });
    writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
    const previous = new DatabaseSync(pathname);
    registerSqliteStorageValueEncryption(
      previous,
      createStorageValueEncryption(Buffer.alloc(32, 7)),
    );
    let feedbackRows: unknown;
    const readFeedback = (db: DatabaseSync) =>
      ["protected_feedback_runs", "protected_feedback_reports", "protected_feedback_requests"].map(
        (table) =>
          db
            .prepare(`SELECT * FROM ${table} ORDER BY id`)
            .all()
            .map((row) => {
              const {
                origin: _origin,
                error_diagnostic: _diagnostic,
                diagnostics_json: _diagnostics,
                tool_calls_json: _toolCalls,
                request_id: _requestId,
                run_details_json: _runDetails,
                output_limit_stops: _outputLimitStops,
                failure_json: _failure,
                ...existing
              } = row;
              return existing;
            }),
      );
    try {
      previous.exec(OPENCLAW_STATE_SCHEMA_SQL);
      previous.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA secure_delete = ON;
        PRAGMA user_version = 20;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 20, 1, 1);
        CREATE TABLE user_profiles (id TEXT PRIMARY KEY) STRICT;
        INSERT INTO user_profiles VALUES ('member');
        INSERT INTO protected_feedback_runs
          (id, profile_id, member_label, created_at, feature, status, chat_id,
           response_id, completion_ms, files_json)
          VALUES ('run', 'member', 'Synthetic member', 10, 'chat', 'complete',
                  'chat', 'response', 20, '[]');
        INSERT INTO protected_feedback_requests (id, run_id, input_tokens)
          VALUES ('request', 'run', 5);
        INSERT INTO protected_feedback_reports
          (id, submission_id, profile_id, chat_id, response_id, run_id, category,
           description, status, evidence_state, created_at)
          VALUES ('report', 'submission', 'member', 'chat', 'response', 'run', 'wrong',
                  'Synthetic feedback', 'open', 'available', 30);
        BEGIN IMMEDIATE;
      `);
      migrateProtectedSharedStateInTransaction(previous);
      previous.exec("COMMIT");
      cleanupProtectedSharedStateAfterMigration(previous, () => {});
      previous.exec(`
        ALTER TABLE protected_admissions DROP COLUMN telemetry_access;
        ALTER TABLE protected_feedback_runs DROP COLUMN tool_calls_json;
        ALTER TABLE protected_feedback_runs DROP COLUMN request_id;
        ALTER TABLE protected_feedback_runs DROP COLUMN run_details_json;
        ALTER TABLE protected_feedback_reports DROP COLUMN failure_json;
        ALTER TABLE protected_feedback_requests DROP COLUMN output_limit_stops;
        ALTER TABLE protected_automation_run_lifecycle DROP COLUMN run_chat_id;
      `);
      if (!driftedIndex) {
        previous.exec(`
          PRAGMA user_version = ${PROTECTED_MODEL_GRANTS_SCHEMA_VERSION};
          UPDATE schema_meta SET schema_version = ${PROTECTED_MODEL_GRANTS_SCHEMA_VERSION};
          UPDATE config_machine_state SET value_json = '${PROTECTED_MODEL_GRANTS_SCHEMA_VERSION}'
           WHERE state_key = 'state.schema.contentVersion';
        `);
        using reader = new DatabaseSync(pathname, { readOnly: true });
        registerSqliteStorageValueEncryption(
          reader,
          createStorageValueEncryption(Buffer.alloc(32, 7)),
        );
        try {
          setSqliteStorageValueEncryptionStrict(reader, true);
          const inspection = inspectStateDatabaseSchema(reader, {
            pathname,
            supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
            inspectOwnProtectedFormats: true,
            scope: "state",
            purpose: "runtime",
          });
          expect(inspection.inspectionErrors).toEqual([]);
          expect(inspection.schemas.incompatible).toEqual([]);
          expect(inspection.schemas.pendingMigrations).toEqual([
            expect.objectContaining({
              foundVersion: PROTECTED_MODEL_GRANTS_SCHEMA_VERSION,
              supportedVersion: PROTECTED_SHARED_STATE_SCHEMA_VERSION,
            }),
          ]);
        } finally {
          disposeSqliteStorageValueEncryption(reader);
        }
      }
      previous.exec("DROP TABLE protected_report_chat_evidence");
      previous.exec(`
        DROP INDEX idx_protected_feedback_reports_created;
        DROP INDEX idx_protected_feedback_reports_run;
        DROP INDEX idx_protected_feedback_runs_evidence;
        ALTER TABLE protected_feedback_runs DROP COLUMN origin;
        ALTER TABLE protected_feedback_runs DROP COLUMN error_diagnostic;
        ALTER TABLE protected_feedback_runs DROP COLUMN diagnostics_json;
      `);
      if (driftedIndex) {
        const table = driftedIndex.endsWith("evidence")
          ? "protected_feedback_runs"
          : "protected_feedback_reports";
        previous.exec(`CREATE INDEX ${driftedIndex} ON ${table}(id)`);
      }
      feedbackRows = readFeedback(previous);
    } finally {
      disposeSqliteStorageValueEncryption(previous);
      previous.close();
    }

    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_PROTECTED_STORAGE_KEY_FILE", keyPath);
    const runStartup = () =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "./scripts/tsx.mjs",
          "--input-type=module",
          "--eval",
          `import { prepareProtectedSharedState } from "./grogu/protected/state-worker-context.ts";
           await prepareProtectedSharedState(process.env.OPENCLAW_STATE_DIR, () => {});`,
        ],
        { cwd: process.cwd(), env: process.env, encoding: "utf8" },
      );
    try {
      if (driftedIndex) {
        const before = new DatabaseSync(pathname, { readOnly: true });
        const schema = before.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all();
        before.close();
        const refused = runStartup();
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain(driftedIndex);
        const after = new DatabaseSync(pathname, { readOnly: true });
        try {
          expect(after.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all()).toEqual(
            schema,
          );
        } finally {
          after.close();
        }
        return;
      }
      const first = runStartup();
      expect(first.status, first.stderr).toBe(0);
      const opened = openOpenClawStateDatabase({ env: process.env, path: pathname });
      expect(isSqliteStorageValueEncryptionStrict(opened.db)).toBe(true);
      expect(opened.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        PROTECTED_SHARED_STATE_SCHEMA_VERSION,
      );
      expect(readFeedback(opened.db)).toEqual(feedbackRows);
      expect(
        opened.db
          .prepare(
            `SELECT origin, error_diagnostic, diagnostics_json, tool_calls_json,
                    request_id, run_details_json FROM protected_feedback_runs`,
          )
          .get(),
      ).toEqual({
        origin: null,
        error_diagnostic: null,
        diagnostics_json: null,
        tool_calls_json: null,
        request_id: null,
        run_details_json: null,
      });
      expect(
        opened.db.prepare("SELECT output_limit_stops FROM protected_feedback_requests").get(),
      ).toEqual({ output_limit_stops: null });
      expect(
        opened.db
          .prepare("PRAGMA index_info(idx_protected_feedback_reports_created)")
          .all()
          .map((row) => row.name),
      ).toEqual(["created_at", "id"]);
      expect(
        opened.db
          .prepare("PRAGMA index_info(idx_protected_feedback_reports_run)")
          .all()
          .map((row) => row.name),
      ).toEqual(["run_id"]);
      expect(
        opened.db
          .prepare("PRAGMA index_info(idx_protected_feedback_runs_evidence)")
          .all()
          .map((row) => row.name),
      ).toEqual(["created_at", "id"]);
      const schemaCookie = opened.db.prepare("PRAGMA schema_version").get();
      await closeOpenClawStateDatabaseByPathAsync(pathname);
      const second = runStartup();
      expect(second.status, second.stderr).toBe(0);
      const reopened = openOpenClawStateDatabase({ env: process.env, path: pathname });
      expect(reopened.db.prepare("PRAGMA schema_version").get()).toEqual(schemaCookie);
      expect(readFeedback(reopened.db)).toEqual(feedbackRows);
      const evidenceTable = () =>
        reopened.db
          .prepare("SELECT name FROM sqlite_schema WHERE name = 'protected_report_chat_evidence'")
          .get();
      expect(evidenceTable()).toBeUndefined();
      ensureProtectedFeedbackSchema(reopened);
      expect(evidenceTable()).toEqual({ name: "protected_report_chat_evidence" });
      expect(reopened.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        PROTECTED_SHARED_STATE_SCHEMA_VERSION,
      );
    } finally {
      await closeOpenClawStateDatabaseByPathAsync(pathname);
      vi.unstubAllEnvs();
    }
  });
});

it("keeps committed plaintext until readback succeeds and publishes the protected version atomically", async () => {
  await withTempDir("protected-shared-migration-", async (directory) => {
    const stateDir = path.join(directory, "state");
    const databaseDir = path.join(stateDir, "state");
    mkdirSync(databaseDir, { recursive: true });
    const pathname = path.join(databaseDir, "openclaw.sqlite");
    const db = new DatabaseSync(pathname);
    const encryption = createStorageValueEncryption(Buffer.alloc(32, 7));
    let failReadback = true;
    registerSqliteStorageValueEncryption(db, {
      ...encryption,
      decryptText(value, context) {
        if (failReadback) {
          throw new Error("injected readback failure");
        }
        return encryption.decryptText(value, context);
      },
    });

    try {
      db.exec(OPENCLAW_STATE_SCHEMA_SQL);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA secure_delete = ON;
        PRAGMA user_version = 20;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 20, 1, 1);
        CREATE TABLE user_profiles (id TEXT PRIMARY KEY) STRICT;
        INSERT INTO secret_store_entries
          (scope_kind, scope_id, name, value, kind, created_at_ms, updated_at_ms)
          VALUES ('identity', 'member', 'model-account:example', 'private credential', 'secret', 1, 1);
      `);
      const readCommitted = () => {
        const reader = new DatabaseSync(pathname, { readOnly: true });
        try {
          return {
            version: reader.prepare("PRAGMA user_version").get()?.user_version,
            value: reader.prepare("SELECT value FROM secret_store_entries").get()?.value,
          };
        } finally {
          reader.close();
        }
      };
      db.prepare(`
        INSERT INTO update_runs (
          run_id, created_at_ms, updated_at_ms, trigger, phase, status,
          origin_json, target_json, before_json, after_json, steps_json, verification_json, repair_json
        ) VALUES ('older', ?, ?, 'cli', 'staging', 'running',
          '{}', '{}', '{"version":"2026.9.2"}', '{}', '[]', '{}', '{}')
      `).run(Date.now(), Date.now());
      db.exec("BEGIN IMMEDIATE");
      expect(() => migrateProtectedSharedStateInTransaction(db)).toThrow(/older updater/);
      db.exec("COMMIT");
      expect(readCommitted()).toEqual({ version: 20, value: "private credential" });
      db.prepare("DELETE FROM update_runs WHERE run_id = 'older'").run();

      db.exec(`
        CREATE TABLE cron_run_logs (
          store_key TEXT NOT NULL, job_id TEXT NOT NULL, seq INTEGER NOT NULL,
          ts INTEGER NOT NULL, entry_json TEXT NOT NULL
        );
        INSERT INTO cron_run_logs VALUES ('store', 'job', 1, 100, '{');
        BEGIN IMMEDIATE;
      `);
      expect(() => migrateProtectedSharedStateInTransaction(db)).toThrow(/malformed legacy Cron/);
      db.exec("COMMIT");
      expect(db.prepare("SELECT entry_json FROM cron_run_logs").get()).toEqual({ entry_json: "{" });
      expect(readCommitted()).toEqual({ version: 20, value: "private credential" });
      db.exec("DROP TABLE cron_run_logs");

      db.exec("BEGIN IMMEDIATE");
      expect(() => migrateProtectedSharedStateInTransaction(db)).toThrow(
        "injected readback failure",
      );
      db.exec("COMMIT");
      expect(readCommitted()).toEqual({ version: 20, value: "private credential" });

      failReadback = false;
      db.exec("BEGIN IMMEDIATE");
      migrateProtectedSharedStateInTransaction(db);
      expect(readCommitted()).toEqual({ version: 20, value: "private credential" });
      db.exec("ROLLBACK");
      expect(readCommitted()).toEqual({ version: 20, value: "private credential" });

      const blockingReader = new DatabaseSync(pathname, { readOnly: true });
      try {
        blockingReader.exec("BEGIN");
        blockingReader.prepare("SELECT value FROM secret_store_entries").get();
        db.exec("BEGIN IMMEDIATE");
        migrateProtectedSharedStateInTransaction(db);
        db.exec("COMMIT");
        expect(readCommitted()).toEqual({
          version: PROTECTED_SHARED_STATE_SCHEMA_VERSION,
          value: expect.stringMatching(/^OCSEAL1:/),
        });
        expect(readProtectedSharedStateMarker(db)).toEqual({ cleanupPending: true });
        expect(() => assertSupportedStateSchemaVersion(db, pathname)).toThrow(/cleanup is pending/);
        expect(() => cleanupProtectedSharedStateAfterMigration(db, () => {})).toThrow(/checkpoint/);
        expect(readProtectedSharedStateMarker(db)).toEqual({ cleanupPending: true });
      } finally {
        blockingReader.exec("ROLLBACK");
        blockingReader.close();
      }
      cleanupProtectedSharedStateAfterMigration(db, () => {});
      expect(readProtectedSharedStateMarker(db)).toEqual({ cleanupPending: false });
      expect(assertSupportedStateSchemaVersion(db, pathname)).toBe(
        PROTECTED_SHARED_STATE_SCHEMA_VERSION,
      );
      expect(isSqliteStorageValueEncryptionStrict(db)).toBe(true);
      assertCurrentStateRuntimeSchema(db, pathname);
      expect(readFileSync(pathname).includes(Buffer.from("private credential"))).toBe(false);
    } finally {
      disposeSqliteStorageValueEncryption(db);
      db.close();
    }

    for (const key of [undefined, Buffer.alloc(32, 9)]) {
      const reader = new DatabaseSync(pathname, { readOnly: true });
      registerSqliteStorageValueEncryption(reader, key && createStorageValueEncryption(key));
      try {
        expect(() => assertSupportedStateSchemaVersion(reader, pathname)).toThrow();
        expect(isSqliteStorageValueEncryptionStrict(reader)).toBe(false);
      } finally {
        disposeSqliteStorageValueEncryption(reader);
        reader.close();
      }
    }
    const keyPath = path.join(directory, "storage-key");
    writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
    const originalStateDir = process.env.OPENCLAW_STATE_DIR;
    const originalKeyPath = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyPath;
    try {
      expect(repairStateSchema(pathname, process.env, "doctor").warnings).toEqual([]);
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "./scripts/tsx.mjs",
          "--input-type=module",
          "--eval",
          [
            'import { listProtectedUsage } from "./grogu/protected/usage-store.ts";',
            'console.log(JSON.stringify(await listProtectedUsage(process.env.OPENCLAW_STATE_DIR, "synthetic-member", 0)));',
          ].join("\n"),
        ],
        { cwd: process.cwd(), env: process.env, encoding: "utf8" },
      );
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual([]);
      const reader = new DatabaseSync(pathname, { readOnly: true });
      try {
        expect(reader.prepare("PRAGMA user_version").get()?.user_version).toBe(
          PROTECTED_SHARED_STATE_SCHEMA_VERSION,
        );
        expect(reader.prepare("SELECT value FROM secret_store_entries").get()?.value).toMatch(
          /^OCSEAL1:/,
        );
      } finally {
        reader.close();
      }
    } finally {
      if (originalStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = originalStateDir;
      }
      if (originalKeyPath === undefined) {
        delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
      } else {
        process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalKeyPath;
      }
    }
    const tampered = new DatabaseSync(pathname);
    registerSqliteStorageValueEncryption(
      tampered,
      createStorageValueEncryption(Buffer.alloc(32, 7)),
    );
    try {
      tampered
        .prepare("UPDATE grogu_protected_shared_state SET key_check = ? WHERE id = 1")
        .run("grogu-protected-shared-state-v21");
      expect(() => assertSupportedStateSchemaVersion(tampered, pathname)).toThrow(
        /marker is invalid/,
      );
    } finally {
      disposeSqliteStorageValueEncryption(tampered);
      tampered.close();
    }
  });
});

const legacyMainPost = {
  id: "kept-post",
  role: "assistant",
  status: "complete",
  text: "Synthetic delivered Main post.",
  automationAlert: {
    automationId: "00000000-0000-4000-8000-000000000001",
    runId: "kept-run",
    resultId: "kept-result",
    audience: "owner",
  },
} as const;

const predecessors = [
  LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  PROTECTED_USAGE_RETENTION_SCHEMA_VERSION,
  PROTECTED_RUN_FAILURE_SCHEMA_VERSION,
  LEGACY_PROTECTED_STATE_V24,
  PROTECTED_INBOX_READ_SCHEMA_VERSION,
  PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION,
  PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION,
  PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION,
  PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION,
  PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION,
  PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION,
  PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION,
  PROTECTED_RUN_CHAT_SCHEMA_VERSION,
  PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION,
] as const;
it.each(predecessors)("upgrades protected v%s history", async (previousVersion) => {
  await withTempDir("protected-shared-startup-", async (directory) => {
    const stateDir = path.join(directory, "service");
    const databaseDir = path.join(stateDir, "state");
    mkdirSync(databaseDir, { recursive: true });
    const pathname = path.join(databaseDir, "openclaw.sqlite");
    const keyPath = path.join(directory, "key");
    writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
    const database = new DatabaseSync(pathname);
    database.exec(OPENCLAW_STATE_SCHEMA_SQL);
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = 20;
      INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 20, 1, 1);
      INSERT INTO secret_store_entries
        (scope_kind, scope_id, name, value, kind, created_at_ms, updated_at_ms)
        VALUES ('identity', 'member', 'model-account:example', 'synthetic secret', 'secret', 1, 1);
      CREATE TABLE user_profiles (id TEXT PRIMARY KEY, merged_into TEXT) STRICT;
      INSERT INTO user_profiles (id) VALUES ('member');
      INSERT INTO protected_automations
        (id, creator_profile_id, central_owner_profile_id, provider, definition_json,
         definition_revision, visibility, created_at, updated_at)
        VALUES ('00000000-0000-4000-8000-000000000001', 'member', 'member', 'sparky',
          '{"name":"Fixture","instructions":"Check the fixture.","whenToNotify":"Only on change.",
            "agentId":"research","model":{"provider":"sparky","id":"00000000-0000-4000-8000-000000000002"},
            "schedule":{"kind":"every","everyMs":60000}}', 1, 'private', 123, 123);
      INSERT INTO protected_automation_run_chats
        (automation_id, profile_id, chat_id, last_scheduled_at_ms, charged_bytes)
        VALUES ('00000000-0000-4000-8000-000000000001', 'member', 'chat', 42, 512);
    `);
    database.close();
    const runStartup = (key = keyPath) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "./scripts/tsx.mjs",
          "--input-type=module",
          "--eval",
          [
            'import { prepareProtectedSharedState } from "./grogu/protected/state-worker-context.ts";',
            'import { listProtectedUsage } from "./grogu/protected/usage-store.ts";',
            "await prepareProtectedSharedState(process.env.OPENCLAW_STATE_DIR, () => {});",
            'console.log(JSON.stringify(await listProtectedUsage(process.env.OPENCLAW_STATE_DIR, "synthetic", 0)));',
          ].join("\n"),
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            OPENCLAW_STATE_DIR: stateDir,
            OPENCLAW_PROTECTED_STORAGE_KEY_FILE: key,
          },
          encoding: "utf8",
        },
      );
    const first = runStartup();
    expect(first.status, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual([]);
    const migrated = new DatabaseSync(pathname);
    let oldDefinition;
    let oldChat;
    try {
      expect(migrated.prepare("PRAGMA user_version").get()?.user_version).toBe(
        PROTECTED_SHARED_STATE_SCHEMA_VERSION,
      );
      expect(migrated.prepare("SELECT value FROM secret_store_entries").get()?.value).toMatch(
        /^OCSEAL1:/,
      );
      const lifecycleIndexes = migrated
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE tbl_name = 'protected_automation_run_lifecycle' AND type = 'index' AND sql IS NOT NULL",
        )
        .all();
      migrated.exec(`
        ALTER TABLE protected_admissions DROP COLUMN telemetry_access;
        DROP TABLE protected_conversation_posts;
        ${
          previousVersion < PROTECTED_MODEL_GRANTS_SCHEMA_VERSION
            ? `DROP TABLE IF EXISTS user_model_account_grants;
               ${extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "user_model_account_grants", {
                 endMarker: "ON user_model_account_grants(recipient_profile_id, id);\n",
               })}`
            : ""
        }
        ${previousVersion < PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION ? "DROP TABLE protected_copilot_token_alerts;" : ""}
        ${previousVersion < PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION ? "DROP TABLE protected_seats_aero_usage;" : ""}
        ${previousVersion < PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION ? "DROP TABLE protected_chat_share_pins;" : ""}
        ${
          previousVersion < PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION
            ? `ALTER TABLE protected_automation_run_lifecycle DROP COLUMN private_target_json;
               ALTER TABLE protected_automation_run_lifecycle DROP COLUMN disclosure_class;
               ALTER TABLE protected_automation_runs DROP COLUMN disclosure_class;`
            : `INSERT INTO user_profiles (id) VALUES ('recipient');
               INSERT INTO protected_chat_shares VALUES (
                 'member', '00000000-0000-4000-8000-000000000005', '${"a".repeat(43)}', 100
               );
               INSERT INTO protected_chat_share_grants VALUES (
                 'member', '00000000-0000-4000-8000-000000000005', 'recipient', 101
               );`
        }
        ${
          previousVersion < PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION
            ? "DROP TABLE protected_main_messages_consent;"
            : `INSERT INTO protected_main_messages_consent
                 VALUES ('member', 'kept-main', 'admission', 1, 'lifecycle', 1, 'generation');`
        }
        PRAGMA user_version = ${previousVersion};
        UPDATE schema_meta SET schema_version = ${previousVersion};
        UPDATE config_machine_state SET value_json = '${previousVersion}'
         WHERE state_key = 'state.schema.contentVersion';
        ${
          previousVersion >= LEGACY_PROTECTED_STATE_V24 &&
          previousVersion < PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION
            ? `CREATE TABLE protected_owner_private_chats (
                 owner_profile_id TEXT NOT NULL,
                 chat_id TEXT NOT NULL,
                 PRIMARY KEY (owner_profile_id, chat_id)
               ) STRICT;
               INSERT INTO protected_owner_private_chats VALUES ('member', 'kept-main');`
            : ""
        }
        ${
          previousVersion < PROTECTED_INBOX_READ_SCHEMA_VERSION
            ? "ALTER TABLE protected_automation_owner_inbox DROP COLUMN read_at_ms;"
            : ""
        }
        ${
          previousVersion < PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION
            ? `ALTER TABLE protected_feedback_reports DROP COLUMN automation_id;
               ALTER TABLE protected_feedback_reports DROP COLUMN automation_run_id;`
            : ""
        }
        INSERT INTO protected_automation_owner_inbox
          (run_id, automation_id, profile_id, result_id, created_at_ms, charged_bytes)
          VALUES ('kept-run', 'automation', 'member', 'kept-result', 13, 1);
        ${
          previousVersion < PROTECTED_RUN_CHAT_SCHEMA_VERSION
            ? "ALTER TABLE protected_automation_run_lifecycle DROP COLUMN run_chat_id;"
            : ""
        }
        ${
          previousVersion < PROTECTED_RUN_FAILURE_SCHEMA_VERSION
            ? `DROP TABLE protected_automation_run_lifecycle;
               ${extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "protected_automation_run_lifecycle")}
               ${lifecycleIndexes.map((row) => `${row.sql};`).join("\n")}`
            : ""
        }
        INSERT INTO protected_automation_run_lifecycle
          (sequence, id, automation_id, profile_id, definition_revision, trigger, scheduled_at_ms,
           queued_at_ms, status, started_at_ms, finished_at_ms, error_code, result_id,
           delivered_at_ms, charged_bytes)
          VALUES (2, 'old', 'automation', 'member', 1, 'scheduled', 10, 11,
                  'failed', 12, 13, 'provider_busy', NULL, NULL, 0),
          (20, 'retired', 'automation', 'member', 1, 'scheduled', 20, 21,
                  'failed', 22, 23, 'interrupted', NULL, NULL, 0);
        DELETE FROM protected_automation_run_lifecycle WHERE id = 'retired';
        INSERT INTO protected_usage_daily VALUES ('synthetic','2020-01-01',2,3,'[]',0,0,0);
      `);
      if (previousVersion < PROTECTED_RUN_FAILURE_SCHEMA_VERSION) {
        expect(() =>
          migrated.exec(
            "UPDATE protected_automation_run_lifecycle SET error_code = 'personal_read_needs_review'",
          ),
        ).toThrow(/CHECK constraint/u);
      }
      if (previousVersion === LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION) {
        migrated.exec(`
        DROP TABLE protected_usage_coverage;
        DROP TABLE protected_automation_usage_daily;
        ALTER TABLE protected_automations DROP COLUMN pacing_min_ms;
        ALTER TABLE protected_automations DROP COLUMN pacing_max_ms;
        ALTER TABLE protected_automation_run_chats DROP COLUMN pacing_revision;
        ALTER TABLE protected_automation_run_chats DROP COLUMN pacing_next_at_ms;
        ALTER TABLE protected_automation_run_chats DROP COLUMN pacing_reason;
        ALTER TABLE protected_automation_run_chats DROP COLUMN pacing_failures;
        UPDATE grogu_protected_shared_state SET cleanup_pending = 1;
        `);
      }
      oldDefinition = migrated.prepare("SELECT * FROM protected_automations").get();
      oldChat = migrated.prepare("SELECT * FROM protected_automation_run_chats").get();
      if (previousVersion === PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION) {
        registerSqliteStorageValueEncryption(
          migrated,
          createStorageValueEncryption(Buffer.alloc(32, 7)),
        );
        expect(assertSupportedStateSchemaVersion(migrated, pathname)).toBe(previousVersion);
        const { value } = prepareProtectedAutomationResultText(
          migrated,
          JSON.stringify(legacyMainPost),
          {
            table: "protected_automation_owner_inbox",
            column: "main_post_ciphertext",
            identity: ["member", "kept-main", `main-post:${legacyMainPost.id}`],
          },
        );
        migrated
          .prepare(`
          INSERT INTO protected_automation_owner_inbox
            (sequence, run_id, automation_id, profile_id, result_id, created_at_ms, charged_bytes,
             read_at_ms, main_chat_id, main_lifecycle_revision, main_post_ciphertext)
          VALUES (7, ?, ?, 'member', 'kept-result', 23, 512, 24, 'kept-main', 'life', ?)
        `)
          .run(
            `main-post:${legacyMainPost.id}`,
            legacyMainPost.automationAlert.automationId,
            value,
          );
        migrated.exec(
          "UPDATE sqlite_sequence SET seq = 11 WHERE name = 'protected_automation_owner_inbox'",
        );
        migrated.exec(`
          INSERT INTO protected_automation_owner_inbox
            (sequence, run_id, automation_id, profile_id, result_id, created_at_ms, charged_bytes)
          VALUES (8, 'main-post:damaged', 'automation', 'member', 'kept-result', 24, 512);
        `);
      }
      if (previousVersion === PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION) {
        const owner = "00000000-0000-4000-8000-000000000010";
        const account = `personal:${owner}:00000000-0000-4000-8000-000000000011`;
        migrated.prepare("INSERT INTO user_profiles (id) VALUES (?)").run(owner);
        const admit = migrated.prepare(`
          INSERT INTO protected_admissions
            (id, issuer, profile_id, status, revision, created_at, updated_at)
          VALUES (?, 'synthetic', ?, 'approved', 1, 1, 1)
        `);
        for (const profile of [owner, "recipient"]) {
          admit.run(profile, profile);
        }
        registerSqliteStorageValueEncryption(
          migrated,
          createStorageValueEncryption(Buffer.alloc(32, 7)),
        );
        expect(assertSupportedStateSchemaVersion(migrated, pathname)).toBe(previousVersion);
        const store = migrated.prepare(`
          INSERT INTO secret_store_entries
            (scope_kind, scope_id, name, value, kind, created_at_ms, updated_at_ms)
          VALUES ('identity', ?, ?, ?, 'secret', 1, 1)
        `);
        for (const [name, record] of [
          [
            "model-accounts",
            { version: 1, links: { "github-copilot": { authProfileId: account, updatedAt: 1 } } },
          ],
          [
            `model-account:${account}`,
            {
              version: 1,
              credential: { type: "token", provider: "github-copilot", token: "synthetic" },
            },
          ],
        ] as const) {
          const value = sealSecretStoreValue(
            migrated,
            { scope_kind: "identity", scope_id: owner, name },
            JSON.stringify(record),
            "secret",
          );
          expect(value).toMatch(/^OCSEAL1:/);
          store.run(owner, name, value);
        }
        migrated
          .prepare(`
          INSERT INTO user_model_account_grants
          VALUES ('retained', ?, 'recipient', 'github-copilot', 'luna', ?, 1, 10, 20, 30)
        `)
          .run(owner, account);
        disposeSqliteStorageValueEncryption(migrated);
      }
      if (previousVersion === PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION) {
        migrated.exec(`
          INSERT INTO protected_automation_runs
            (id, automation_id, central_owner_profile_id, job_id, run_at_ms, native_run_id,
             version, definition_revision, completed_at_ms, payload_json, charged_bytes)
            VALUES ('00000000-0000-4000-8000-000000000003', 'automation', 'member', 'job',
                    30, 'finished-run', 'fixture', 1, 31, '"synthetic result"', 1);
        `);
        registerSqliteStorageValueEncryption(
          migrated,
          createStorageValueEncryption(Buffer.alloc(32, 7)),
        );
        expect(assertSupportedStateSchemaVersion(migrated, pathname)).toBe(27);
        assertCurrentStateRuntimeSchema(migrated, pathname);
        migrated.exec(`
          BEGIN IMMEDIATE;
          CREATE TEMP TRIGGER reject_version_publication BEFORE UPDATE ON schema_meta
          BEGIN
            SELECT RAISE(ABORT, 'synthetic publication failure');
          END;
        `);
        expect(() =>
          migrateExistingProtectedSharedStateInTransaction(migrated, previousVersion),
        ).toThrow(/synthetic publication failure/u);
        migrated.exec("ROLLBACK");
        expect(assertSupportedStateSchemaVersion(migrated, pathname)).toBe(27);
        assertCurrentStateRuntimeSchema(migrated, pathname);
        disposeSqliteStorageValueEncryption(migrated);
      }
    } finally {
      migrated.close();
    }
    const wrongKey = path.join(directory, "wrong-key");
    writeFileSync(wrongKey, Buffer.alloc(32, 9), { mode: 0o600 });
    const refused = runStartup(wrongKey);
    expect(refused.status).not.toBe(0);
    if (previousVersion === PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION) {
      const damaged = runStartup();
      expect(damaged.status).not.toBe(0);
      expect(damaged.stderr).toContain("Conversation post migration found an incomplete Main post");
      using afterFailure = new DatabaseSync(pathname);
      expect(afterFailure.prepare("PRAGMA user_version").get()?.user_version).toBe(previousVersion);
      const posts = afterFailure
        .prepare(`
        SELECT run_id FROM protected_automation_owner_inbox WHERE sequence IN (7, 8) ORDER BY sequence
      `)
        .all();
      expect(posts).toEqual([{ run_id: "main-post:kept-post" }, { run_id: "main-post:damaged" }]);
      const ledger = afterFailure
        .prepare(`
        SELECT name FROM sqlite_schema WHERE name = 'protected_conversation_posts'
      `)
        .get();
      expect(ledger).toBeUndefined();
      afterFailure.exec("DELETE FROM protected_automation_owner_inbox WHERE sequence = 8");
    }
    const resumed = runStartup();
    expect(resumed.status, resumed.stderr).toBe(0);
    const reader = new DatabaseSync(pathname);
    try {
      expect(
        reader.prepare("SELECT cleanup_pending FROM grogu_protected_shared_state").get(),
      ).toEqual({ cleanup_pending: 0 });
      expect(reader.prepare("PRAGMA user_version").get()).toEqual({
        user_version: PROTECTED_SHARED_STATE_SCHEMA_VERSION,
      });
      if (previousVersion === PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION) {
        registerSqliteStorageValueEncryption(
          reader,
          createStorageValueEncryption(Buffer.alloc(32, 7)),
        );
        assertSupportedStateSchemaVersion(reader, pathname);
        const stored = reader.prepare("SELECT * FROM protected_conversation_posts").get();
        expect(stored).toMatchObject({
          sequence: 7,
          profile_id: "member",
          chat_id: "kept-main",
          lifecycle_revision: "life",
          post_id: "kept-post",
          result_id: "kept-result",
          posted_at_ms: 23,
          read_at_ms: 24,
          charged_bytes: 512,
        });
        const ciphertext = String(stored?.message_ciphertext);
        expect(ciphertext).not.toContain(legacyMainPost.text);
        expect(
          openProtectedConversationPost(reader, "member", "kept-main", "kept-post", ciphertext),
        ).toEqual({
          ...legacyMainPost,
          postSource: {
            kind: "automation",
            automationId: legacyMainPost.automationAlert.automationId,
            runId: "kept-run",
          },
        });
        expect(reader.prepare("SELECT run_id FROM protected_automation_owner_inbox").all()).toEqual(
          [{ run_id: "kept-run" }],
        );
        expect(
          reader
            .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'protected_conversation_posts'")
            .get(),
        ).toEqual({ seq: 11 });
        disposeSqliteStorageValueEncryption(reader);
      }
      expect(reader.prepare("SELECT * FROM protected_seats_aero_usage").all()).toEqual([]);
      expect(reader.prepare("SELECT * FROM protected_copilot_token_alerts").all()).toEqual([]);
      if (previousVersion === PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION) {
        expect(
          reader
            .prepare(`
          SELECT id, revoked_at, uncached_input_limit, output_limit
          FROM user_model_account_grants
        `)
            .all(),
        ).toEqual([
          { id: "retained", revoked_at: null, uncached_input_limit: 20, output_limit: 30 },
        ]);
      }
      const predecessor = inspectStateDatabaseSchema(reader, {
        pathname,
        supportedVersion: previousVersion,
        inspectOwnProtectedFormats: false,
        scope: "state",
        purpose: "runtime",
      });
      expect(predecessor.schemas.incompatible).toEqual([
        expect.objectContaining({ foundVersion: PROTECTED_SHARED_STATE_SCHEMA_VERSION }),
      ]);
      expect(
        reader
          .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
          .get("protected_owner_private_chats"),
      ).toBeUndefined();
      expect(reader.prepare("SELECT * FROM protected_main_messages_consent").all()).toEqual(
        previousVersion >= PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION
          ? [
              {
                owner_profile_id: "member",
                chat_id: "kept-main",
                admission_id: "admission",
                admission_revision: 1,
                lifecycle_revision: "lifecycle",
                enabled: 1,
                generation: "generation",
              },
            ]
          : [],
      );
      if (previousVersion === PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION) {
        expect(reader.prepare("SELECT share_id FROM protected_chat_shares").all()).toEqual([
          { share_id: "a".repeat(43) },
        ]);
        expect(
          reader.prepare("SELECT recipient_profile_id FROM protected_chat_share_grants").all(),
        ).toEqual([{ recipient_profile_id: "recipient" }]);
        expect(reader.prepare("SELECT pin_json FROM protected_chat_share_pins").all()).toEqual([]);
      }
      if (previousVersion === PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION) {
        expect(
          reader
            .prepare("SELECT payload_json, disclosure_class FROM protected_automation_runs")
            .all(),
        ).toEqual([{ payload_json: '"synthetic result"', disclosure_class: "normal" }]);
        for (const table of ["protected_automation_run_lifecycle", "protected_automation_runs"]) {
          expect(() => reader.exec(`UPDATE ${table} SET disclosure_class = 'owner-only'`)).toThrow(
            /CHECK constraint failed: disclosure_class/u,
          );
        }
      }
      expect(
        reader.prepare("SELECT run_id, read_at_ms FROM protected_automation_owner_inbox").all(),
      ).toEqual([{ run_id: "kept-run", read_at_ms: null }]);
      expect(
        reader
          .prepare("SELECT automation_id, automation_run_id FROM protected_feedback_reports")
          .all(),
      ).toEqual([]);
      expect(
        reader
          .prepare(
            "SELECT sequence, id, status, error_code, disclosure_class, run_chat_id FROM protected_automation_run_lifecycle",
          )
          .all(),
      ).toEqual([
        {
          sequence: 2,
          id: "old",
          status: "failed",
          error_code: "provider_busy",
          disclosure_class: "normal",
          run_chat_id: null,
        },
      ]);
      expect(
        reader
          .prepare(
            "SELECT seq FROM sqlite_sequence WHERE name = 'protected_automation_run_lifecycle'",
          )
          .get(),
      ).toEqual({ seq: 20 });
      expect(
        reader
          .prepare(
            "SELECT name FROM sqlite_schema WHERE tbl_name = 'protected_automation_run_lifecycle' AND sql IS NOT NULL AND type = 'index' ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: "idx_protected_automation_lifecycle_active" },
        { name: "idx_protected_automation_lifecycle_history" },
        { name: "idx_protected_automation_lifecycle_scheduled" },
      ]);
      expect(reader.prepare("SELECT messages, tokens FROM protected_usage_daily").get()).toEqual({
        messages: 2,
        tokens: 3,
      });
      expect(reader.prepare("SELECT * FROM protected_automations").get()).toEqual({
        ...oldDefinition,
        pacing_min_ms: null,
        pacing_max_ms: null,
      });
      expect(reader.prepare("SELECT * FROM protected_automation_run_chats").get()).toEqual({
        ...oldChat,
        pacing_revision: null,
        pacing_next_at_ms: null,
        pacing_reason: null,
        pacing_failures: null,
      });
    } finally {
      reader.close();
    }
    expect(readFileSync(pathname).includes(Buffer.from("synthetic secret"))).toBe(false);
  });
});
