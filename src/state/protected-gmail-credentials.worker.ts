import { runSqliteDeferredTransactionSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import {
  assertExistingDatabaseIdentity,
  type DatabaseFileIdentity,
} from "../infra/sqlite-worker-identity.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import { setSqliteStorageValueEncryptionStrict } from "../storage/sqlite-encryption.js";
import { assertExistingOpenClawStateRuntimeSchema } from "./openclaw-state-db-existing-schema.js";
import {
  openTrackedStateDatabase,
  readTrackedStateDatabaseIdentity,
} from "./openclaw-state-db-handle.js";
import { admitStateReadSchemaFacts } from "./openclaw-state-db-read-schema.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";
import {
  PROTECTED_SHARED_STATE_SCHEMA_VERSION,
  readProtectedSharedStateMarker,
} from "./openclaw-state-protected-marker.js";
import {
  inspectInitialProtectedGmailState,
  inspectProtectedGmailRecovery,
  readProtectedGmailOwnerSnapshot,
  readProtectedGmailSnapshot,
  replaceProtectedGmailSnapshot,
  type ProtectedGmailSlot,
  type ProtectedGmailWrite,
} from "./protected-gmail-credentials.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

export const protectedGmailCredentialOperations = {
  "protectedGmailCredentials.read": (slot: ProtectedGmailSlot, { open, stateOptions }) => {
    const database = open();
    return runSqliteDeferredTransactionSync(database.db, () =>
      readProtectedGmailSnapshot(database, stateOptions().env, slot),
    );
  },
  "protectedGmailCredentials.readOwner": (
    input: Parameters<typeof readProtectedGmailOwnerSnapshot>[2],
    { open, stateOptions },
  ) => {
    const database = open();
    return runSqliteDeferredTransactionSync(database.db, () =>
      readProtectedGmailOwnerSnapshot(database, stateOptions().env, input),
    );
  },
  "protectedGmailCredentials.inspectRecovery": (generation: string, { open, stateOptions }) =>
    inspectProtectedGmailRecovery(open(), stateOptions().env, generation),
  "protectedGmailCredentials.inspectInitial": (
    {
      identity,
      owner,
    }: { identity: DatabaseFileIdentity; owner: { issuer: string; subject: string } },
    { stateOptions },
  ) => {
    const { path } = stateOptions();
    assertExistingDatabaseIdentity(path, identity.key, identity.birthtime);
    // Read the committed WAL through SQLite, without opening a migratable writer.
    const db = openTrackedStateDatabase(path, { readOnly: true });
    try {
      const opened = readTrackedStateDatabaseIdentity(db);
      if (opened?.key !== identity.key || opened.birthtime !== identity.birthtime) {
        throw new Error("Protected Gmail shared-state file changed during worker open.");
      }
      return runSqliteDeferredTransactionSync(db, () => {
        assertExistingOpenClawStateRuntimeSchema(db, path);
        if (
          readSqliteUserVersion(db) !== PROTECTED_SHARED_STATE_SCHEMA_VERSION ||
          readProtectedSharedStateMarker(db).cleanupPending
        ) {
          return {
            ok: false as const,
            reason: "Protected Gmail provisioning requires settled encrypted shared state.",
          };
        }
        admitStateReadSchemaFacts(db, path);
        setSqliteStorageValueEncryptionStrict(db, true);
        const result = inspectInitialProtectedGmailState(db, owner);
        assertExistingDatabaseIdentity(path, identity.key, identity.birthtime);
        return result;
      });
    } finally {
      db.close();
    }
  },
  "protectedGmailCredentials.compareAndSet": (
    write: ProtectedGmailWrite,
    { open, stateOptions },
  ) => {
    const database = open();
    return runOpenClawStateWriteTransaction(
      ({ db, path }) => {
        const head = replaceProtectedGmailSnapshot(
          { db, path },
          stateOptions().env,
          write,
          () =>
            requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: write.version }),
          () => requestSqliteWorkerOperationAdmission({ stage: "commit", facts: write.version }),
        );
        if (head === null) {
          return null;
        }
        deferSqliteWorkerCommitReceipt(db, { version: write.version, head });
        return write.version;
      },
      { database },
      { operationLabel: "protected.gmailCredentials.compareAndSet" },
    );
  },
} satisfies WorkerOperationHandlers;

export type ProtectedGmailCredentialWorkerOperations = WorkerOperations<
  typeof protectedGmailCredentialOperations
>;
