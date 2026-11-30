// SQLite backends use native primitives without loading host database lifecycle owners.
export type { Generated, Selectable } from "kysely";
export {
  compileSqliteQueryBindings,
  enableNodeSqliteKyselyStatementCache,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
  sqliteStringSet,
} from "../infra/kysely-sync.js";
export {
  openNodeSqliteDatabase,
  resolveExistingSqliteFileUri,
  supportsNodeSqliteExtensionLoading,
  type NodeSqliteDatabaseOptions,
  type SqliteStorageEncryptionV1,
} from "../infra/node-sqlite.js";
export {
  assertTransactionUsable,
  runSqliteDeferredTransactionSync,
  runSqliteImmediateTransactionSync,
} from "../infra/sqlite-transaction.js";
export type {
  SqliteWorkerBackend,
  SqliteWorkerCommand,
  SqliteWorkerOperations,
} from "../infra/sqlite-worker-contract.js";
export {
  requestSqliteWorkerOperationAdmission,
  deferSqliteWorkerCommitReceipt,
} from "../infra/sqlite-worker-operation-admission.js";
export { getSqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
export { sealSqliteStorageBytes, openSqliteStorageBytes } from "../storage/sqlite-encryption.js";
export { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
export { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
