import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import { runOpenClawStateWriteTransaction } from "./openclaw-state-db.js";
import {
  readProtectedGmailSnapshot,
  replaceProtectedGmailSnapshot,
  type ProtectedGmailSlot,
  type ProtectedGmailWrite,
} from "./protected-gmail-credentials.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

export const protectedGmailCredentialOperations = {
  "protectedGmailCredentials.read": (slot: ProtectedGmailSlot, { open }) =>
    readProtectedGmailSnapshot(open().db, slot),
  "protectedGmailCredentials.compareAndSet": (write: ProtectedGmailWrite, { open }) =>
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        const replaced = replaceProtectedGmailSnapshot(db, write, () =>
          requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: write.version }),
        );
        if (!replaced) {
          return null;
        }
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: write.version });
        deferSqliteWorkerCommitReceipt(db, write.version);
        return write.version;
      },
      { database: open() },
      { operationLabel: "protected.gmailCredentials.compareAndSet" },
    ),
} satisfies WorkerOperationHandlers;

export type ProtectedGmailCredentialWorkerOperations = WorkerOperations<
  typeof protectedGmailCredentialOperations
>;
