import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  openNodeSqliteDatabase,
  resolveExistingSqliteFileUri,
  requestSqliteWorkerOperationAdmission,
  runSqliteDeferredTransactionSync,
  runSqliteImmediateTransactionSync,
  getSqliteWorkerStateContext,
  sealSqliteStorageBytes,
  openSqliteStorageBytes,
  deferSqliteWorkerCommitReceipt,
  withSqlitePostCommitPublications,
  type SqliteStorageEncryptionV1,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Records } from "./records.ts";
import type { MemberCommittedBytes, MemberMutationProjection } from "./schema.ts";
import { initializeLedgerDatabase } from "./storage.ts";

const MAX_BYTES = 16 * 1024 * 1024;
const MEMBER_SCHEMA = 103;
const TABLES = [
  [
    "sources",
    "id minimumIntervalMinutes lastAttemptedAtMs lastFetchedAtMs lastStatus backoffUntilMs attemptId lastResultFingerprint revision",
  ],
  [
    "topics",
    "id title brief why notes findingsRef priority purpose workState status completionRule monitoringReason origin notifyBar revision createdAtMs updatedAtMs lastCheckedAtMs nextDueAtMs lastNotifiedAtMs serviceCount waitingSinceMs lastCheckOperationId lastCheckFingerprint completionId completionReason ownerText completedAtMs expiresAtMs observationsJson lastFindingAtMs shortTitle automationId checkerId",
  ],
  ["topic_sources", "topicId sourceId"],
  ["topic_aliases", "topicId alias"],
  ["topic_tags", "topicId tag"],
  ["topic_sessions", "topicId sessionKey sessionId messageId"],
  ["completion_destinations", "topicId destinationId kind sessionKey sessionId receiptJson"],
  ["topic_tombstones", "id revision operationId"],
  [
    "research_publications",
    "operationId automationId runId topicId topicCreatedAtMs topicRevision completionId kind sessionKey sessionId message requestFingerprint createdAtMs resultId receiptJson blockedCode destinationLifecycleRevision sourceSessionKey sourceSessionId sourceLifecycleRevision scheduledCheckOffer",
  ],
] as const;

type Cell = string | number | null;

// The single durable envelope contains every row, including identifiers, links, and tombstones.
// The relational working set is worker-local :memory:, never a second persistent brief ledger.
export class MemberStorage {
  readonly records: Records;
  private readonly database;
  private readonly aad: string;
  private restoredRead?: { payload: Buffer | undefined; upgrade: boolean };
  private pending:
    | { token: string; before: Buffer | undefined; after: Buffer | undefined; result: unknown }
    | undefined;

  constructor(
    databasePath: string,
    private readonly identity: { memberId: string; laneId: string },
    private readonly existingOnly = false,
  ) {
    this.aad = JSON.stringify(["research-member-storage-v1", identity.memberId, identity.laneId]);
    if (
      !identity.memberId.trim() ||
      !identity.laneId.trim() ||
      Buffer.byteLength(this.aad) > 1024
    ) {
      throw new Error("MEMBER ledger requires bounded host-owned member and lane identities.");
    }
    const storage: SqliteStorageEncryptionV1 = {
      version: 1,
      encryption: "required",
      environment: getSqliteWorkerStateContext().environment,
    };
    if (!existingOnly) {
      mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    }
    this.database = openNodeSqliteDatabase(
      existingOnly ? resolveExistingSqliteFileUri(databasePath) : databasePath,
      undefined,
      storage,
    );
    let working: ReturnType<typeof openNodeSqliteDatabase>;
    try {
      working = openNodeSqliteDatabase(":memory:", undefined, storage);
    } catch (error) {
      this.database.close();
      throw error;
    }
    this.records = new Records(working, true);
    try {
      // Refuse plaintext before changing its journal or schema; there is no in-place migration.
      const version = this.version();
      const admitted = version >= 100 && version <= MEMBER_SCHEMA;
      const tables = this.database
        .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .all();
      if (existingOnly && !admitted) {
        throw new Error(
          "Existing MEMBER ledger requires its admitted encrypted schema; plaintext and unsupported databases are refused.",
        );
      }
      if (!admitted && (version !== 0 || tables.length !== 0)) {
        throw new Error("MEMBER ledger refuses an existing plaintext or unsupported database.");
      }
      if (admitted && (tables.length !== 1 || tables[0]?.name !== "member_ledger")) {
        throw new Error("Unsupported MEMBER ledger schema.");
      }
      if (admitted) {
        const payload = this.payload();
        if (payload) {
          this.decrypt(payload);
        }
      }
      if (!existingOnly) {
        chmodSync(databasePath, 0o600);
        this.database.exec(
          "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
        );
      }
      if (version === 0) {
        runSqliteImmediateTransactionSync(this.database, () => {
          this.database.exec(`
            CREATE TABLE member_ledger (
              singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload BLOB NOT NULL
            ) STRICT;
            PRAGMA user_version=${MEMBER_SCHEMA};
          `);
        });
      }
      if (this.database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
        throw new Error("MEMBER ledger integrity failed.");
      }
      working.exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;");
      runSqliteImmediateTransactionSync(working, () => {
        initializeLedgerDatabase(working, Date.now(), true);
        working.exec(`
          ALTER TABLE topics ADD COLUMN checkerId TEXT;
          CREATE TABLE topic_tombstones (
            id TEXT PRIMARY KEY, revision INTEGER NOT NULL, operationId TEXT
          ) STRICT;
          CREATE TABLE research_publications (
            operationId TEXT PRIMARY KEY, automationId TEXT, runId TEXT NOT NULL,
            topicId TEXT,
            topicCreatedAtMs INTEGER, topicRevision INTEGER,
            completionId TEXT, kind TEXT NOT NULL CHECK(kind IN ('main', 'session')),
            sessionKey TEXT NOT NULL, sessionId TEXT NOT NULL, message TEXT NOT NULL,
            requestFingerprint TEXT NOT NULL, createdAtMs INTEGER NOT NULL,
            resultId TEXT, receiptJson TEXT, blockedCode TEXT, destinationLifecycleRevision TEXT,
            sourceSessionKey TEXT, sourceSessionId TEXT, sourceLifecycleRevision TEXT,
            scheduledCheckOffer INTEGER NOT NULL CHECK(scheduledCheckOffer IN (0, 1)),
            CHECK (
              (automationId IS NOT NULL AND sourceSessionKey IS NULL
                AND sourceSessionId IS NULL AND sourceLifecycleRevision IS NULL)
              OR (automationId IS NULL AND sourceSessionKey IS NOT NULL AND sourceSessionId IS NOT NULL)
            ),
            CHECK (
              (topicId IS NOT NULL AND topicCreatedAtMs IS NOT NULL AND topicRevision IS NOT NULL)
              OR (topicId IS NULL AND topicCreatedAtMs IS NULL AND topicRevision IS NULL
                AND completionId IS NULL AND kind='main')
            )
          ) STRICT;
          CREATE INDEX research_publications_pending
            ON research_publications(receiptJson, createdAtMs, operationId);
          CREATE INDEX research_publications_run
            ON research_publications(runId, createdAtMs, operationId);
        `);
      });
      this.read(() => {});
    } catch (error) {
      working.close();
      this.database.close();
      throw error;
    }
  }

  private version() {
    return Number(this.database.prepare("PRAGMA user_version").get()?.user_version);
  }

  private payload(): Buffer | undefined {
    const row = this.database.prepare("SELECT payload FROM member_ledger WHERE singleton=1").get();
    if (!row) {
      return undefined;
    }
    if (!(row.payload instanceof Uint8Array)) {
      throw new Error("Invalid MEMBER ledger envelope.");
    }
    return Buffer.from(row.payload);
  }

  storedBytes() {
    return this.payload()?.length ?? 0;
  }

  private decrypt(payload: Buffer): unknown {
    if (payload.length === 0 || payload.length > MAX_BYTES) {
      throw new Error("Invalid MEMBER ledger envelope size.");
    }
    try {
      const text = openSqliteStorageBytes(this.database, payload, this.aad);
      return JSON.parse(text.toString("utf8"));
    } catch {
      throw new Error("MEMBER ledger key or encrypted content is invalid; no fallback is allowed.");
    }
  }

  private snapshot() {
    // Explicit schema codec, not query rewriting. SQL identifiers come only from this owner.
    return JSON.stringify(
      TABLES.map(([table, fields]) => {
        const columns = fields.split(" ");
        return this.records.db
          .prepare(`SELECT ${columns.join(",")} FROM ${table} ORDER BY ${columns.join(",")}`)
          .all()
          .map((row) => columns.map((column) => row[column]));
      }),
    );
  }

  private restore(payload: Buffer | undefined, upgrade: boolean) {
    const state: unknown = payload ? this.decrypt(payload) : TABLES.map(() => []);
    if (
      !Array.isArray(state) ||
      (state.length !== TABLES.length && state.length !== TABLES.length - 1)
    ) {
      throw new Error("Invalid MEMBER ledger state.");
    }
    runSqliteImmediateTransactionSync(this.records.db, () => {
      this.clear();
      TABLES.forEach(([table, fields], index) => {
        const columns = fields.split(" ");
        const rows: unknown = index === state.length ? [] : state[index];
        if (!Array.isArray(rows)) {
          throw new Error("Invalid MEMBER ledger rows.");
        }
        const statement = this.records.db.prepare(
          `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        );
        for (const row of rows) {
          if (!Array.isArray(row)) {
            throw new Error("Invalid MEMBER ledger cells.");
          }
          // The original publication codec contained only real automation sources.
          const values =
            table === "topics" && row.length === 28
              ? [...row, null, "[]", null, null, null]
              : table === "topics" && row.length === 29
                ? [...row, "[]", null, null, null]
                : table === "topics" && row.length === 30
                  ? [...row, null, null, null]
                  : table === "topics" && row.length === 31
                    ? [...row, null, null]
                    : table === "topics" && row.length === 32
                      ? [...row, null]
                      : table === "research_publications" && row.length === 17
                        ? [...row, null, null, null, 0]
                        : table === "research_publications" && row.length === 20
                          ? [...row, 0]
                          : row;
          if (table === "topics" && values.length === columns.length - 1) {
            values.push(null);
          }
          if (values.length !== columns.length) {
            throw new Error("Invalid MEMBER ledger cells.");
          }
          const cells: Cell[] = [];
          for (const value of values) {
            const cell: unknown = value;
            if (
              cell === null ||
              typeof cell === "string" ||
              (typeof cell === "number" && Number.isFinite(cell))
            ) {
              cells.push(cell);
            } else {
              throw new Error("Invalid MEMBER ledger cells.");
            }
          }
          statement.run(...cells);
        }
      });
      if (upgrade) {
        this.records.db
          .prepare(`
          UPDATE topics SET status='active', workState='ready', nextDueAtMs=NULL,
            expiresAtMs=CASE WHEN expiresAtMs <= ? THEN NULL ELSE expiresAtMs END,
            monitoringReason='', waitingSinceMs=updatedAtMs, revision=revision+1,
            completionId=NULL, completionReason=NULL, completedAtMs=NULL, ownerText=NULL
          WHERE status='completion_pending' AND completionId IS NOT NULL
            AND id NOT IN (SELECT id FROM topic_tombstones);
        `)
          .run(Date.now());
      }
      this.records.indexMemberTopics();
    });
  }

  read<T>(operation: () => T): T {
    return runSqliteDeferredTransactionSync(this.database, () => {
      const payload = this.payload();
      const upgrade = this.version() === 100;
      const restored = this.restoredRead;
      if (
        !restored ||
        restored.upgrade !== upgrade ||
        !(payload ? restored.payload?.equals(payload) : restored.payload === undefined)
      ) {
        this.restore(payload, upgrade);
        if (this.existingOnly) {
          this.restoredRead = { payload, upgrade };
        }
      }
      return operation();
    });
  }

  clear() {
    for (const [table] of TABLES.toReversed()) {
      this.records.db.exec(`DELETE FROM ${table}`);
    }
    return { retired: true as const };
  }

  prepare(operation: () => unknown, retiringIds: readonly string[] | "all", erase = false) {
    this.pending = undefined;
    return runSqliteDeferredTransactionSync(this.database, () => {
      const before = this.payload();
      const upgrade = this.version() === 100;
      this.restore(before, upgrade);
      const previous = this.snapshot();
      const ids =
        retiringIds === "all"
          ? this.records.db
              .prepare("SELECT id FROM topics ORDER BY id")
              .all()
              .map((row) => {
                if (typeof row.id !== "string") {
                  throw new Error("Invalid MEMBER topic retirement identity.");
                }
                return row.id;
              })
          : retiringIds;
      const topics = ids
        .filter((id) => this.records.findTopic(id))
        .map((id) => this.records.get(id));
      const result = runSqliteImmediateTransactionSync(this.records.db, operation);
      if (
        typeof result === "object" &&
        result !== null &&
        "deleted" in result &&
        result.deleted === true &&
        "replayed" in result &&
        result.replayed === true
      ) {
        return { replay: result };
      }
      const retirements = topics.filter((topic) => !this.records.findTopic(topic.id));
      const next = this.snapshot();
      if (Buffer.byteLength(next, "utf8") > MAX_BYTES) {
        throw new Error("MEMBER ledger exceeds its 16 MiB envelope limit; retire stored work.");
      }
      let after: Buffer | undefined;
      if (erase) {
        after = undefined;
      } else if (before && previous === next && !upgrade) {
        after = before;
      } else {
        after = sealSqliteStorageBytes(this.database, Buffer.from(next, "utf8"), this.aad);
      }
      if (after && after.length > MAX_BYTES) {
        throw new Error("MEMBER ledger exceeds its 16 MiB envelope limit; retire stored work.");
      }
      const beforeBytes = before?.length ?? 0;
      const afterBytes = after?.length ?? 0;
      const projection: MemberMutationProjection = {
        kind: "research-member-storage-v1",
        beforeBytes,
        afterBytes,
        growthBytes: Math.max(0, afterBytes - beforeBytes),
        retirementBytes: Math.max(0, beforeBytes - afterBytes),
      };
      const token = randomUUID();
      this.pending = { token, before, after, result };
      return { token, projection, retirements };
    });
  }

  commit(token: string) {
    const pending = this.pending;
    this.pending = undefined;
    if (!pending || pending.token !== token) {
      throw new Error("MEMBER ledger preparation expired; reread before retrying.");
    }
    return withSqlitePostCommitPublications(this.database, () =>
      runSqliteImmediateTransactionSync(
        this.database,
        () => {
          requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
          const current = this.payload();
          if (
            current === undefined
              ? pending.before !== undefined
              : pending.before === undefined || !current.equals(pending.before)
          ) {
            throw new Error("MEMBER ledger changed after quota projection; reread and readmit.");
          }
          if (pending.after === undefined) {
            this.database.prepare("DELETE FROM member_ledger WHERE singleton=1").run();
          } else if (!current?.equals(pending.after)) {
            this.database
              .prepare(
                "INSERT INTO member_ledger VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET payload=excluded.payload",
              )
              .run(pending.after);
          }
          if (this.version() < MEMBER_SCHEMA) {
            this.database.exec(`PRAGMA user_version=${MEMBER_SCHEMA}`);
          }
          const facts: MemberCommittedBytes = {
            kind: "research-member-storage-v1",
            ...this.identity,
            beforeBytes: current?.length ?? 0,
            afterBytes: pending.after?.length ?? 0,
          };
          deferSqliteWorkerCommitReceipt(this.database, facts);
          return pending.result;
        },
        {
          withCommit(commit) {
            requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
            commit();
          },
        },
      ),
    );
  }

  close() {
    this.pending = undefined;
    this.records.db.close();
    this.database.close();
  }
}
