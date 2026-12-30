import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../../infra/sqlite-schema-facts.js";
import type { DB as Database } from "../../state/openclaw-agent-db.generated.js";
import {
  SDK_JOURNAL_PAGE_INDEX_TABLE,
  ensureSdkJournalPageIndexSchema,
} from "../../state/openclaw-agent-sdk-journal-page-schema.js";
import { openSqliteStorageText, sealSqliteStorageText } from "../../storage/sqlite-encryption.js";
import type { ProtectedSdkJournalPageIndex } from "./protected-sdk-journal-page-index.types.js";

const context = (sessionKey: string, generation: string) =>
  `openclaw:sdk-journal-page-index:${JSON.stringify([sessionKey, generation])}`;
const present = (db: DatabaseSync) =>
  getAdmittedSqliteSchemaFacts(db)?.tables.has(SDK_JOURNAL_PAGE_INDEX_TABLE) === true;

export function readSdkJournalPageIndexInDatabase(
  db: DatabaseSync,
  sessionKey: string,
  generation: string,
): ProtectedSdkJournalPageIndex | undefined {
  if (!present(db)) {
    return undefined;
  }
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<Database>(db)
      .selectFrom(SDK_JOURNAL_PAGE_INDEX_TABLE)
      .select("encrypted_index_json")
      .where("session_key", "=", sessionKey)
      .where("generation", "=", generation),
  );
  if (!row) {
    return undefined;
  }
  try {
    return JSON.parse(
      openSqliteStorageText(db, row.encrypted_index_json, context(sessionKey, generation)),
    ) as ProtectedSdkJournalPageIndex;
  } catch {
    console.warn("[protected-journal-index]", { code: "index_unreadable" });
    return undefined;
  }
}

export function removeSdkJournalPageIndexesInDatabase(db: DatabaseSync, sessionKey: string) {
  if (present(db)) {
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Database>(db)
        .deleteFrom(SDK_JOURNAL_PAGE_INDEX_TABLE)
        .where("session_key", "=", sessionKey),
    );
  }
}

export function writeSdkJournalPageIndexInDatabase(
  db: DatabaseSync,
  sessionKey: string,
  generation: string,
  encrypted: string,
) {
  if (!db.isTransaction) {
    throw new Error("The SDK journal page index requires the entry transaction.");
  }
  ensureSdkJournalPageIndexSchema(db);
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Database>(db)
      .insertInto(SDK_JOURNAL_PAGE_INDEX_TABLE)
      .values({ session_key: sessionKey, generation, encrypted_index_json: encrypted })
      .onConflict((conflict) =>
        conflict
          .columns(["session_key", "generation"])
          .doUpdateSet({ encrypted_index_json: encrypted }),
      ),
  );
}

export const sealSdkJournalPageIndex = (
  db: DatabaseSync,
  sessionKey: string,
  index: ProtectedSdkJournalPageIndex,
) => sealSqliteStorageText(db, JSON.stringify(index), context(sessionKey, index.generation));
