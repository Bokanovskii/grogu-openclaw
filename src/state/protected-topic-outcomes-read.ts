import type { DatabaseSync } from "node:sqlite";
import { sql } from "kysely";
import type { ProtectedTopicOutcome } from "../../packages/gateway-protocol/src/protected-conversations.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import { runSqlitePinnedReadSnapshotSync } from "../infra/sqlite-pinned-read-snapshot.js";
import { runSqliteReadOperationSync } from "../infra/sqlite-schema-facts.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import {
  openProtectedAutomationResultText,
  prepareProtectedAutomationResultText,
} from "./protected-automation-results-encryption.js";
import {
  admitTopicOutcomes,
  assertTopicOutcomeMember,
  openTopicOutcome,
  topicOutcomeDatabase,
} from "./protected-topic-outcomes.js";
import type {
  ProtectedTopicOutcomeListInput,
  ProtectedTopicOutcomePage,
} from "./protected-topic-outcomes.types.js";

const searchConnections = new WeakSet<DatabaseSync>();
const order = "completedAtMs-desc,id-desc";
const normalizeText = (text: string) =>
  text.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");

function captureList(original: ProtectedTopicOutcomeListInput) {
  const input = structuredClone(original);
  if (input.query !== undefined && (typeof input.query !== "string" || input.query.length > 200)) {
    throw new TypeError("Protected topic outcome query must be at most 200 characters.");
  }
  const query = normalizeText(input.query ?? "");
  const filter = input.filter ?? "all";
  const limit = input.limit ?? 50;
  if (
    query.length > 200 ||
    !["all", "evidence-completed", "closed-by-member"].includes(filter) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 50
  ) {
    throw new TypeError("Protected topic outcome list input is invalid.");
  }
  return { ...input, query, filter, limit };
}

type Cursor = { version: 1; completedAtMs: number; id: string };
const cursorContext = (input: ReturnType<typeof captureList>) => ({
  table: "protected_topic_outcomes",
  column: "cursor",
  identity: [input.profileId, input.query, input.filter, order],
});

function readCursor(db: DatabaseSync, input: ReturnType<typeof captureList>): Cursor | undefined {
  if (input.cursor === undefined) {
    return undefined;
  }
  try {
    if (
      typeof input.cursor !== "string" ||
      input.cursor.length < 1 ||
      input.cursor.length > 2048 ||
      !/^[a-zA-Z0-9_-]+$/.test(input.cursor)
    ) {
      throw new Error("Invalid encoding");
    }
    const encoded = Buffer.from(input.cursor, "base64url");
    if (encoded.toString("base64url") !== input.cursor) {
      throw new Error("Invalid encoding");
    }
    const value: unknown = JSON.parse(
      openProtectedAutomationResultText(db, encoded.toString("utf8"), cursorContext(input)),
    );
    if (
      typeof value !== "object" ||
      value === null ||
      !("version" in value) ||
      value.version !== 1 ||
      !("completedAtMs" in value) ||
      typeof value.completedAtMs !== "number" ||
      !Number.isSafeInteger(value.completedAtMs) ||
      value.completedAtMs < 0 ||
      !("id" in value) ||
      typeof value.id !== "string" ||
      value.id.length < 1 ||
      value.id.length > 256
    ) {
      throw new Error("Invalid position");
    }
    return { version: 1, completedAtMs: value.completedAtMs, id: value.id };
  } catch {
    throw new Error("Protected topic outcome cursor is invalid for this member, query, or filter.");
  }
}

function installSearch(db: DatabaseSync) {
  if (searchConnections.has(db)) {
    return;
  }
  // Decrypt candidate rows in the worker; never persist plaintext search text or scan on the host.
  db.function("protected_topic_outcome_matches", (profileId, id, payload, query) => {
    if (
      typeof profileId !== "string" ||
      typeof id !== "string" ||
      typeof payload !== "string" ||
      typeof query !== "string"
    ) {
      throw new Error("Protected topic outcome search input is invalid.");
    }
    const outcome = openTopicOutcome(db, { id, profile_id: profileId, payload_json: payload });
    return Number(normalizeText(`${outcome.title}\n${outcome.summary}`).includes(query));
  });
  searchConnections.add(db);
}

export function listProtectedTopicOutcomes(
  database: OpenClawStateDatabase,
  original: ProtectedTopicOutcomeListInput,
): ProtectedTopicOutcomePage {
  const input = captureList(original);
  admitTopicOutcomes(database);
  installSearch(database.db);
  return runSqliteReadOperationSync(database.db, () =>
    runSqlitePinnedReadSnapshotSync(database.db, () => {
      assertTopicOutcomeMember(database, input.profileId);
      const cursor = readCursor(database.db, input);
      let query = topicOutcomeDatabase(database.db)
        .selectFrom("protected_topic_outcomes")
        .selectAll()
        .where("profile_id", "=", input.profileId)
        .orderBy("completed_at_ms", "desc")
        .orderBy("id", "desc")
        .limit(input.limit + 1);
      if (input.filter !== "all") {
        query = query.where("outcome", "=", input.filter);
      }
      if (cursor) {
        query = query.where((eb) =>
          eb.or([
            eb("completed_at_ms", "<", cursor.completedAtMs),
            eb.and([eb("completed_at_ms", "=", cursor.completedAtMs), eb("id", "<", cursor.id)]),
          ]),
        );
      }
      if (input.query) {
        // kysely-allow-raw: Encryption-aware SQLite search has no Kysely expression equivalent.
        query = query.where(
          sql<boolean>`protected_topic_outcome_matches(profile_id, id, payload_json, ${input.query}) = 1`,
        );
      }
      const rows = executeSqliteQuerySync(database.db, query).rows;
      const outcomes = rows.slice(0, input.limit).map((row) => openTopicOutcome(database.db, row));
      const last = outcomes.at(-1);
      const nextCursor =
        rows.length > input.limit && last
          ? Buffer.from(
              prepareProtectedAutomationResultText(
                database.db,
                JSON.stringify({ version: 1, completedAtMs: last.completedAtMs, id: last.id }),
                cursorContext(input),
              ).value,
              "utf8",
            ).toString("base64url")
          : undefined;
      return { outcomes, ...(nextCursor ? { nextCursor } : {}) };
    }),
  );
}

export function getProtectedTopicOutcome(
  database: OpenClawStateDatabase,
  input: { profileId: string; id: string },
): ProtectedTopicOutcome | undefined {
  admitTopicOutcomes(database);
  return runSqliteReadOperationSync(database.db, () =>
    runSqlitePinnedReadSnapshotSync(database.db, () => {
      assertTopicOutcomeMember(database, input.profileId);
      const row = executeSqliteQuerySync(
        database.db,
        topicOutcomeDatabase(database.db)
          .selectFrom("protected_topic_outcomes")
          .selectAll()
          .where("profile_id", "=", input.profileId)
          .where("id", "=", input.id),
      ).rows[0];
      return row && openTopicOutcome(database.db, row);
    }),
  );
}
