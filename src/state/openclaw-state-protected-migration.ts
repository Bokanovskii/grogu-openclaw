import type { DatabaseSync } from "node:sqlite";
import { migrateCronScratchToProtectedStorageInDatabase } from "../cron/scratch-encryption.js";
import { migrateCronJobsToProtectedStorageInDatabase } from "../cron/store/job-encryption.js";
import { migrateCronQuarantineToProtectedStorageInDatabase } from "../cron/store/quarantine.kernel.js";
import { migrateCronHistoryToProtectedStorageInDatabase } from "../cron/store/run-history-encryption.js";
import { migrateCronReceiptsToProtectedStorageInDatabase } from "../cron/store/run-receipt-encryption.js";
import { assertSqliteSchemaContains } from "../infra/sqlite-schema-contract.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { migrateLegacyCronRunLogsToTaskRuns } from "../infra/state-migrations.cron-run-logs.js";
import { migrateSecretStoreToProtectedStorageInDatabase } from "../secrets/store/secret-store-encryption.js";
import {
  hasSqliteStorageValueEncryption,
  isSqliteStorageValueEncryptionStrict,
  setSqliteStorageValueEncryptionStrict,
} from "../storage/sqlite-encryption.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import { ensureFirstUseStateColumns, tableExists } from "./openclaw-state-db-schema-helpers.js";
import {
  CONTENT_VERSION_KEY,
  readStateSchemaContentVersion,
} from "./openclaw-state-db-schema-version.js";
import {
  createProtectedSharedStateKeyCheck,
  LEGACY_PROTECTED_STATE_V24,
  LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION,
  PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION,
  PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION,
  PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION,
  PROTECTED_INBOX_READ_SCHEMA_VERSION,
  PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION,
  PROTECTED_MODEL_GRANTS_SCHEMA_VERSION,
  PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION,
  PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION,
  PROTECTED_RUN_CHAT_SCHEMA_VERSION,
  PROTECTED_RUN_FAILURE_SCHEMA_VERSION,
  PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION,
  PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION,
  PROTECTED_SHARED_STATE_ENCRYPTION_TABLE,
  PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION,
  PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION,
  PROTECTED_USAGE_RETENTION_SCHEMA_VERSION,
  readProtectedSharedStateMarker,
} from "./openclaw-state-protected-marker.js";
import {
  detachProtectedModelGrantCredentialsInTransaction,
  installProtectedScheduledDisclosureInTransaction,
  installProtectedTelemetryAccessInTransaction,
  PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA,
  PROTECTED_CHAT_SHARE_PINS_TABLE_SCHEMA,
  PROTECTED_COPILOT_TOKEN_ALERTS_TABLE_SCHEMA,
  PROTECTED_MAIN_MESSAGES_CONSENT_TABLE_SCHEMA,
  PROTECTED_SEATS_AERO_USAGE_TABLE_SCHEMA,
  PROTECTED_SHARED_STATE_SCHEMA_SQL,
  widenProtectedAutomationRunFailuresInDatabase,
  widenProtectedCronScratchInDatabase,
} from "./openclaw-state-protected-schema.js";
import { readStateSchemaPublicationBlocker } from "./openclaw-state-schema-publication.js";
import {
  migrateProtectedAutomationsToEncryptedStorageInDatabase,
  retireProtectedAutomationResearchFollowsInTransaction,
} from "./protected-automation-storage-codec.js";
import { initializeProtectedAutomationUsage } from "./protected-automation-usage.js";
import {
  migrateProtectedConversationPostsInTransaction,
  PROTECTED_CONVERSATION_POSTS_SCHEMA,
} from "./protected-conversation-posts.js";
import { isActiveMember } from "./protected-sharing.js";
import { readSelectedUserModelAccountInDatabase } from "./user-model-accounts.js";

/**
 * Migrate admitted plaintext v20 inside the schema owner's write transaction.
 * The owner must reclaim SQLite remnants after commit before admitting readers.
 */
export function migrateProtectedSharedStateInTransaction(db: DatabaseSync): void {
  if (!db.isTransaction || isSqliteStorageValueEncryptionStrict(db)) {
    throw new Error("Protected shared-state migration requires an unencrypted write transaction.");
  }
  if (!hasSqliteStorageValueEncryption(db)) {
    throw new Error("Protected shared-state migration requires the protected storage key.");
  }
  if (Number(db.prepare("PRAGMA secure_delete").get()?.secure_delete) !== 1) {
    throw new Error("Protected shared-state migration requires SQLite secure_delete.");
  }
  if (
    readSqliteUserVersion(db) !== OPENCLAW_STATE_SCHEMA_VERSION ||
    readStateSchemaContentVersion(db) !== OPENCLAW_STATE_SCHEMA_VERSION ||
    tableExists(db, PROTECTED_SHARED_STATE_ENCRYPTION_TABLE)
  ) {
    throw new Error("Protected shared-state migration requires an unencrypted v20 database.");
  }
  if (readStateSchemaPublicationBlocker(db)) {
    throw new Error("Protected shared-state migration must wait for the older updater to finish.");
  }

  runSqliteImmediateTransactionSync(db, () => {
    const legacy = migrateLegacyCronRunLogsToTaskRuns(db);
    if (legacy.malformed > 0) {
      throw new Error(
        "Protected shared-state migration found malformed legacy Cron history; inspect it with Doctor before retrying.",
      );
    }
    widenProtectedCronScratchInDatabase(db);
    migrateSecretStoreToProtectedStorageInDatabase(db);
    migrateProtectedAutomationsToEncryptedStorageInDatabase(db);
    migrateCronJobsToProtectedStorageInDatabase(db);
    migrateCronScratchToProtectedStorageInDatabase(db);
    migrateCronHistoryToProtectedStorageInDatabase(db);
    migrateCronReceiptsToProtectedStorageInDatabase(db);
    migrateCronQuarantineToProtectedStorageInDatabase(db);

    db.exec(
      extractSqliteTableSchema(
        PROTECTED_SHARED_STATE_SCHEMA_SQL,
        PROTECTED_SHARED_STATE_ENCRYPTION_TABLE,
      ),
    );
    const keyCheck = createProtectedSharedStateKeyCheck(db);
    db.prepare(
      `INSERT INTO ${PROTECTED_SHARED_STATE_ENCRYPTION_TABLE} (id, key_check, cleanup_pending) VALUES (1, ?, 1)`,
    ).run(keyCheck);
    const marker = readProtectedSharedStateMarker(db);
    if (!marker.cleanupPending) {
      throw new Error("Protected shared-state migration could not verify its cleanup marker.");
    }
    publishProtectedSharedStateSchema(db, OPENCLAW_STATE_SCHEMA_VERSION);
  });
}

export function migrateExistingProtectedSharedStateInTransaction(
  db: DatabaseSync,
  previous:
    | typeof LEGACY_PROTECTED_SHARED_STATE_SCHEMA_VERSION
    | typeof PROTECTED_USAGE_RETENTION_SCHEMA_VERSION
    | typeof PROTECTED_RUN_FAILURE_SCHEMA_VERSION
    | typeof LEGACY_PROTECTED_STATE_V24
    | typeof PROTECTED_INBOX_READ_SCHEMA_VERSION
    | typeof PROTECTED_FEEDBACK_AUTOMATION_SCHEMA_VERSION
    | typeof PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION
    | typeof PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION
    | typeof PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION
    | typeof PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION
    | typeof PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION
    | typeof PROTECTED_MODEL_GRANTS_SCHEMA_VERSION
    | typeof PROTECTED_TOOL_RECEIPTS_SCHEMA_VERSION
    | typeof PROTECTED_RUN_CHAT_SCHEMA_VERSION
    | typeof PROTECTED_OWNER_PRIVATE_CHAT_RETIREMENT_SCHEMA_VERSION
    | typeof PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION
    | typeof PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION
    | typeof PROTECTED_RESEARCH_FOLLOWS_RETIREMENT_SCHEMA_VERSION,
): void {
  if (
    !db.isTransaction ||
    readSqliteUserVersion(db) !== previous ||
    readStateSchemaContentVersion(db) !== previous ||
    readProtectedSharedStateMarker(db).cleanupPending ||
    readStateSchemaPublicationBlocker(db)
  ) {
    throw new Error("Protected shared-state migration requires settled predecessor state.");
  }
  publishProtectedSharedStateSchema(db, previous);
}

function publishProtectedSharedStateSchema(db: DatabaseSync, previousVersion: number): void {
  const now = Date.now();
  if (previousVersion < PROTECTED_USAGE_RETENTION_SCHEMA_VERSION) {
    initializeProtectedAutomationUsage(db, now);
  }
  if (previousVersion < PROTECTED_RUN_FAILURE_SCHEMA_VERSION) {
    widenProtectedAutomationRunFailuresInDatabase(
      db,
      tableExists(db, "protected_automation_run_lifecycle"),
    );
  }
  if (previousVersion < PROTECTED_MAIN_MESSAGES_CONSENT_SCHEMA_VERSION) {
    if (tableExists(db, "protected_main_messages_consent")) {
      throw new Error("Protected Main Messages consent already exists before schema publication.");
    }
    db.exec(PROTECTED_MAIN_MESSAGES_CONSENT_TABLE_SCHEMA);
  }
  assertSqliteSchemaContains(
    db,
    "Protected Main Messages consent",
    PROTECTED_MAIN_MESSAGES_CONSENT_TABLE_SCHEMA,
  );
  if (previousVersion < PROTECTED_SCHEDULED_DISCLOSURE_SCHEMA_VERSION) {
    installProtectedScheduledDisclosureInTransaction(db);
  }
  if (previousVersion < PROTECTED_CHAT_SHARE_PINS_SCHEMA_VERSION) {
    if (tableExists(db, "protected_chat_share_pins")) {
      throw new Error("Protected chat share pins already exist before schema publication.");
    }
    db.exec(PROTECTED_CHAT_SHARE_PINS_TABLE_SCHEMA);
  }
  assertSqliteSchemaContains(
    db,
    "Protected chat share pins",
    PROTECTED_CHAT_SHARE_PINS_TABLE_SCHEMA,
  );
  if (previousVersion < PROTECTED_SEATS_AERO_USAGE_SCHEMA_VERSION) {
    if (tableExists(db, "protected_seats_aero_usage")) {
      throw new Error("Protected Seats.aero usage already exists before schema publication.");
    }
    db.exec(PROTECTED_SEATS_AERO_USAGE_TABLE_SCHEMA);
  }
  assertSqliteSchemaContains(
    db,
    "Protected Seats.aero usage",
    PROTECTED_SEATS_AERO_USAGE_TABLE_SCHEMA,
  );
  if (previousVersion < PROTECTED_COPILOT_TOKEN_ALERTS_SCHEMA_VERSION) {
    if (tableExists(db, "protected_copilot_token_alerts")) {
      throw new Error("Protected Copilot token alerts already exist before schema publication.");
    }
    db.exec(PROTECTED_COPILOT_TOKEN_ALERTS_TABLE_SCHEMA);
  }
  assertSqliteSchemaContains(
    db,
    "Protected Copilot token alerts",
    PROTECTED_COPILOT_TOKEN_ALERTS_TABLE_SCHEMA,
  );
  if (previousVersion < PROTECTED_MODEL_GRANTS_SCHEMA_VERSION) {
    // The schema owner authenticates the key marker before ordinary reads enable strict mode.
    const wasStrict = isSqliteStorageValueEncryptionStrict(db);
    setSqliteStorageValueEncryptionStrict(db, true);
    try {
      detachProtectedModelGrantCredentialsInTransaction(
        db,
        now,
        (grantorId, recipientId, accountId) => {
          if (!isActiveMember(db, grantorId) || !isActiveMember(db, recipientId)) {
            return false;
          }
          const selected = readSelectedUserModelAccountInDatabase(db, grantorId, "github-copilot");
          return (
            selected?.id === accountId &&
            selected.credential.type === "token" &&
            Boolean(selected.credential.token) &&
            (selected.credential.expires === undefined || selected.credential.expires > now)
          );
        },
      );
    } finally {
      setSqliteStorageValueEncryptionStrict(db, wasStrict);
    }
  }
  ensureFirstUseStateColumns(db, [
    "protected_automation_owner_inbox",
    "protected_automation_run_lifecycle",
    "protected_feedback_reports",
    "protected_feedback_requests",
    "protected_feedback_runs",
  ]);
  db.exec("DROP TABLE IF EXISTS protected_owner_private_chats");
  if (previousVersion < PROTECTED_CONVERSATION_POSTS_SCHEMA_VERSION) {
    migrateProtectedConversationPostsInTransaction(db);
  }
  assertSqliteSchemaContains(
    db,
    "Protected conversation posts",
    PROTECTED_CONVERSATION_POSTS_SCHEMA,
  );
  if (previousVersion < PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION) {
    installProtectedTelemetryAccessInTransaction(db);
  }
  if (previousVersion <= PROTECTED_TELEMETRY_ACCESS_SCHEMA_VERSION) {
    retireProtectedAutomationResearchFollowsInTransaction(db);
  }
  if (tableExists(db, "protected_automations")) {
    db.exec(PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA);
    assertSqliteSchemaContains(
      db,
      "Protected automation method versions",
      PROTECTED_AUTOMATION_METHOD_VERSIONS_SCHEMA,
    );
  }
  const updated = db
    .prepare(
      `UPDATE schema_meta SET schema_version = ?, updated_at = ?
       WHERE meta_key = 'primary' AND role = 'global' AND schema_version = ?`,
    )
    .run(PROTECTED_SHARED_STATE_SCHEMA_VERSION, now, previousVersion);
  if (updated.changes !== 1 && updated.changes !== 1n) {
    throw new Error("Protected shared-state migration requires canonical ownership metadata.");
  }
  db.prepare(
    `INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)
     ON CONFLICT(state_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
  ).run(CONTENT_VERSION_KEY, String(PROTECTED_SHARED_STATE_SCHEMA_VERSION), now);
  db.exec(`PRAGMA user_version = ${PROTECTED_SHARED_STATE_SCHEMA_VERSION}`);
}
