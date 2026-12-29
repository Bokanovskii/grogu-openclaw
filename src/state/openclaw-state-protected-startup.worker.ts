import { existsSync } from "node:fs";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import {
  createSqliteTableContractReader,
  getCanonicalSqliteNamedIndexContracts,
} from "../infra/sqlite-schema-contract.js";
import { invalidateSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { withStateDatabaseSchemaMaintenance } from "../infra/state-database-maintenance.js";
import { hasSqliteStorageValueEncryption } from "../storage/sqlite-encryption.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db-contract.js";
import {
  assertExistingOpenClawStateRuntimeMetadata,
  assertExistingOpenClawStateRuntimeSchema,
} from "./openclaw-state-db-existing-schema.js";
import { openTrackedStateDatabase } from "./openclaw-state-db-handle.js";
import {
  ensureFirstUseStateColumns,
  missingFirstUseStateColumns,
} from "./openclaw-state-db-schema-helpers.js";
import { assertSupportedStateSchemaVersion } from "./openclaw-state-db-schema-version.js";
import { assertOpenClawStateWriteAllowed } from "./openclaw-state-ownership.js";
import { cleanupProtectedSharedStateAfterMigration } from "./openclaw-state-protected-cleanup.js";
import {
  PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  isProtectedSharedStateSchemaVersion,
  readProtectedSharedStateMarker,
} from "./openclaw-state-protected-marker.js";
import {
  migrateProtectedSharedStateInTransaction,
  migrateExistingProtectedSharedStateInTransaction,
} from "./openclaw-state-protected-migration.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import type { WorkerWriteOperationContext } from "./worker-operation-registry.js";

export function prepareProtectedSharedStateInWorker(params: {
  pathname: string;
  env: NodeJS.ProcessEnv;
  open: () => OpenClawStateDatabase;
  write: WorkerWriteOperationContext["write"];
}): void {
  const { pathname, env, open, write } = params;
  const admit = (stage: "transaction" | "commit") =>
    requestSqliteWorkerOperationAdmission({
      stage,
      facts: { kind: "protected-shared-state-startup" },
    });
  withStateDatabaseSchemaMaintenance({ databasePath: pathname }, () => {
    admit("transaction");
    if (existsSync(pathname)) {
      const db = openTrackedStateDatabase(pathname, { existingOnly: true });
      try {
        const version = readSqliteUserVersion(db);
        if (isProtectedSharedStateSchemaVersion(version)) {
          const assertCurrent = () => {
            admit("transaction");
            assertOpenClawStateWriteAllowed({ database: db, databasePath: pathname, env });
          };
          if (readProtectedSharedStateMarker(db).cleanupPending) {
            cleanupProtectedSharedStateAfterMigration(db, assertCurrent);
          }
          if (version !== PROTECTED_SHARED_STATE_SCHEMA_VERSION) {
            assertSqliteIntegrity(db, pathname);
            runSqliteImmediateTransactionSync(
              db,
              () => {
                assertCurrent();
                migrateExistingProtectedSharedStateInTransaction(db, version);
                admit("commit");
                assertOpenClawStateWriteAllowed({ database: db, databasePath: pathname, env });
              },
              { databaseLabel: pathname, operationLabel: "state.protected.migrateExisting" },
            );
            invalidateSqliteSchemaFacts(db);
          }
          const feedbackIndexNames = new Set([
            "idx_protected_feedback_reports_created",
            "idx_protected_feedback_reports_run",
            "idx_protected_feedback_runs_evidence",
          ]);
          const readTable = createSqliteTableContractReader(db);
          const missingIndexes = getCanonicalSqliteNamedIndexContracts(
            OPENCLAW_STATE_SCHEMA_SQL,
          ).filter((index) => {
            if (!feedbackIndexNames.has(index.name)) {
              return false;
            }
            const table = readTable(index.tableName);
            return table && !table.indexes.some((actual) => actual.name === index.name);
          });
          if (missingIndexes.length > 0) {
            runSqliteImmediateTransactionSync(
              db,
              () => {
                assertCurrent();
                assertExistingOpenClawStateRuntimeMetadata(db, pathname);
                assertSqliteIntegrity(db, pathname);
                // Add only absent release indexes; strict admission below still rejects drift.
                for (const index of missingIndexes) {
                  db.exec(`CREATE INDEX IF NOT EXISTS main.${index.name} ${index.definition};`);
                }
                assertExistingOpenClawStateRuntimeSchema(db, pathname);
                admit("commit");
                assertOpenClawStateWriteAllowed({ database: db, databasePath: pathname, env });
              },
              { databaseLabel: pathname, operationLabel: "state.protected.feedbackIndexes" },
            );
            invalidateSqliteSchemaFacts(db);
          }
        }
      } finally {
        db.close();
      }
    }
    const database = open();
    const db = database.db;
    if (!hasSqliteStorageValueEncryption(db)) {
      throw new Error("Protected shared-state startup requires the protected storage key.");
    }
    if (readSqliteUserVersion(db) !== PROTECTED_SHARED_STATE_SCHEMA_VERSION) {
      admit("transaction");
      db.exec("PRAGMA secure_delete = ON");
      write(
        () => {
          admit("transaction");
          migrateProtectedSharedStateInTransaction(db);
          admit("commit");
        },
        { operationLabel: "state.protected.migrate" },
      );
      invalidateSqliteSchemaFacts(db);
      cleanupProtectedSharedStateAfterMigration(db, () => {
        admit("transaction");
        assertOpenClawStateWriteAllowed({ database: db, databasePath: pathname, env });
      });
    }
    assertSupportedStateSchemaVersion(db, pathname);
    const automationTables = [
      "protected_automations",
      "protected_automation_run_chats",
      "protected_automation_run_lifecycle",
    ];
    const needsAutomationColumns = missingFirstUseStateColumns(db, automationTables).length > 0;
    const feedbackTables = [
      "protected_feedback_runs",
      "protected_feedback_requests",
      "protected_feedback_reports",
    ];
    const needsFeedbackColumns = missingFirstUseStateColumns(db, feedbackTables).length > 0;
    if (!needsAutomationColumns && !needsFeedbackColumns) {
      return;
    }
    write(
      () => {
        admit("transaction");
        if (needsAutomationColumns) {
          ensureFirstUseStateColumns(db, automationTables);
        }
        if (needsFeedbackColumns) {
          ensureFirstUseStateColumns(db, feedbackTables);
        }
        admit("commit");
      },
      { operationLabel: "state.protected.startupColumns" },
    );
  });
}
