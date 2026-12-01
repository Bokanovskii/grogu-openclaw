import { runSqliteDeferredTransactionSync } from "../infra/sqlite-transaction.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";
import {
  inspectProtectedGmailRecovery,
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
  "protectedGmailCredentials.inspectRecovery": (generation: string, { open, stateOptions }) =>
    inspectProtectedGmailRecovery(open(), stateOptions().env, generation),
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
