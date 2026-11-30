import {
  deferSqliteWorkerCommitReceipt,
  getSqliteWorkerStateContext,
  openNodeSqliteDatabase,
  openSqliteStorageBytes,
  requestSqliteWorkerOperationAdmission,
  runSqliteImmediateTransactionSync,
  sealSqliteStorageBytes,
  withSqlitePostCommitPublications,
  type SqliteWorkerBackend,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";

export type EncryptionFixtureOperations = {
  write: { input: { text: string; context: string; loseReply?: boolean }; output: unknown };
  read: { input: { context: string }; output: { text: string; storedBytes: number } };
};

export function createSqliteWorkerBackend(
  _input: unknown,
  context: { databasePath: string },
): SqliteWorkerBackend<EncryptionFixtureOperations> {
  const db = openNodeSqliteDatabase(context.databasePath, undefined, {
    version: 1,
    encryption: "required",
    environment: getSqliteWorkerStateContext().environment,
  });
  db.exec(
    "CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL) STRICT",
  );
  const payload = () => {
    const row = db.prepare("SELECT payload FROM fixture WHERE id=1").get();
    if (!row) {
      return undefined;
    }
    if (!(row.payload instanceof Uint8Array)) {
      throw new Error("Invalid fixture payload");
    }
    return row.payload;
  };
  return {
    execute(command) {
      if (command.type === "read") {
        const stored = payload();
        if (!stored) {
          throw new Error("Fixture is empty");
        }
        return {
          text: openSqliteStorageBytes(db, stored, command.input.context).toString("utf8"),
          storedBytes: stored.byteLength,
        };
      }
      return withSqlitePostCommitPublications(db, () =>
        runSqliteImmediateTransactionSync(
          db,
          () => {
            requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
            const beforeBytes = payload()?.byteLength ?? 0;
            const sealed = sealSqliteStorageBytes(
              db,
              Buffer.from(command.input.text),
              command.input.context,
            );
            db.prepare(
              "INSERT INTO fixture VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
            ).run(sealed);
            deferSqliteWorkerCommitReceipt(db, {
              kind: "fixture-storage",
              beforeBytes,
              afterBytes: sealed.byteLength,
            });
            return command.input.loseReply
              ? Symbol("unserializable reply after commit")
              : undefined;
          },
          {
            withCommit(commit) {
              requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
              commit();
            },
          },
        ),
      );
    },
    close() {
      db.close();
    },
  };
}
