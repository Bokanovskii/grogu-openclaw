import type { DatabaseSync } from "node:sqlite";
import {
  MEMBER_FTS_TOKENIZER,
  prepareMemberFtsTerms,
} from "../../packages/memory-host-sdk/src/host/query-expansion.js";
import { requireNodeSqlite } from "../../src/infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../../src/infra/sqlite-transaction.js";
import { serveWorkerTasks, type WorkerTaskChannel } from "../../src/infra/worker-task-server.js";
import type { ChatSearchResult, ChatSearchTask } from "./chat-search.js";
import { plainReplyOptions } from "./reply-options.js";

const indexes = new Map<string, DatabaseSync>();
const dirty = new WeakSet<DatabaseSync>();
let excerpts: DatabaseSync | undefined;
const indexVersion = 1;
const openDatabase = () => new (requireNodeSqlite().DatabaseSync)(":memory:");

function openIndex() {
  const db = openDatabase();
  // The postings contain private vocabulary. Do not spill temporary ranking tables to disk.
  db.exec(`PRAGMA temp_store=MEMORY;
    CREATE TABLE chats (session TEXT PRIMARY KEY, revision TEXT NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, session TEXT NOT NULL, id TEXT NOT NULL,
      role TEXT NOT NULL, timestamp INTEGER);
    CREATE INDEX by_chat ON messages(session);
    CREATE VIRTUAL TABLE postings USING fts5(text, content='', contentless_delete=1,
      tokenize='${MEMBER_FTS_TOKENIZER}');
    INSERT INTO postings(postings, rank) VALUES('secure-delete', 1);
    PRAGMA user_version=${indexVersion};`);
  return db;
}

async function openMemberIndex(channel: WorkerTaskChannel) {
  const saved = await channel.request("load");
  saved.consumed();
  if (saved.input instanceof Uint8Array) {
    const db = openDatabase();
    try {
      db.deserialize(saved.input);
      if (db.prepare("PRAGMA user_version").get()?.user_version !== indexVersion) {
        throw new Error("Chat search snapshot version changed.");
      }
      db.exec("PRAGMA temp_store=MEMORY");
      return db;
    } catch {
      db.close();
      (await channel.request("invalid")).consumed();
    }
  }
  return openIndex();
}

async function saveMemberIndex(db: DatabaseSync, channel: WorkerTaskChannel) {
  const bytes = db.serialize();
  const saved = await channel.request(
    bytes,
    bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [],
  );
  saved.consumed();
  if (saved.input === true) {
    dirty.delete(db);
  }
}

function removeChat(db: DatabaseSync, sessionId: string) {
  runWrite(
    db,
    "DELETE FROM postings WHERE rowid IN (SELECT seq FROM messages WHERE session=?)",
    sessionId,
  );
  runWrite(db, "DELETE FROM messages WHERE session=?", sessionId);
  runWrite(db, "DELETE FROM chats WHERE session=?", sessionId);
}

function runWrite(db: DatabaseSync, sql: string, ...args: string[]) {
  const statement = db.prepare(sql);
  // FTS5 can leave a 64-bit internal rowid in the connection's write result.
  statement.setReadBigInts(true);
  statement.run(...args);
}

// A finished word still ranks first, because it matches both forms of the clause.
function searchTerms(query: string, typing = false) {
  const terms = prepareMemberFtsTerms(query);
  const last = typing ? /([\p{L}\p{N}][\p{L}\p{M}\p{N}]{2,})$/u.exec(query)?.[1] : undefined;
  const at = last ? terms.findIndex((term) => term.includes(`"${last}"`)) : -1;
  return at === -1 ? terms : terms.with(at, `(${terms[at]} OR "${last}"*)`);
}

serveWorkerTasks<ChatSearchResult>(async (input, channel) => {
  // SAFETY: Only the protected chat search host dispatches tasks to this worker, through its ChatSearchTask pool.
  const task = input as ChatSearchTask;
  if (task.kind === "excerpt") {
    const terms = searchTerms(task.query, task.typing);
    if (!terms.length) {
      return { kind: "excerpt", excerpts: [] };
    }
    if (!excerpts) {
      excerpts = openDatabase();
      excerpts.exec(`PRAGMA temp_store=MEMORY;
        CREATE VIRTUAL TABLE snippets USING fts5(id UNINDEXED, text, tokenize='${MEMBER_FTS_TOKENIZER}');`);
    }
    try {
      const insert = excerpts.prepare("INSERT INTO snippets VALUES (?, ?)");
      for (const { id, role, text } of task.messages) {
        insert.run(id, role === "assistant" ? plainReplyOptions(text) : text);
      }
      const rows = excerpts
        .prepare(
          "SELECT id, snippet(snippets, 1, '', '', '…', 20) AS excerpt FROM snippets WHERE snippets MATCH ?",
        )
        .all(terms.join(" OR "));
      return {
        kind: "excerpt",
        excerpts: rows.map(({ id, excerpt }) => {
          if (typeof id !== "string" || typeof excerpt !== "string") {
            throw new Error("Invalid chat search excerpt row.");
          }
          return [id, excerpt];
        }),
      };
    } finally {
      excerpts.exec("DELETE FROM snippets");
    }
  }
  if (!channel) {
    throw new Error("Chat search needs its snapshot owner.");
  }
  let db = indexes.get(task.profileId);
  if (task.kind === "delete" && !task.sessionIds) {
    db?.close();
    indexes.delete(task.profileId);
    (await channel.request("drop")).consumed();
    return { kind: "delete" };
  }
  if (!db) {
    db = await openMemberIndex(channel);
    indexes.set(task.profileId, db);
  }
  if (task.kind === "delete") {
    const selected = db;
    const present = selected.prepare("SELECT 1 FROM chats WHERE session=?");
    const deleted = task.sessionIds?.filter((id) => present.get(id)) ?? [];
    if (deleted.length) {
      runSqliteImmediateTransactionSync(selected, () => {
        for (const id of deleted) {
          removeChat(selected, id);
        }
      });
      await saveMemberIndex(selected, channel);
    }
    return { kind: "delete" };
  }
  if (task.kind === "replace") {
    const selected = db;
    if (
      selected.prepare("SELECT revision FROM chats WHERE session=?").get(task.chat.sessionId)
        ?.revision === task.chat.revision
    ) {
      if (task.checkpoint && dirty.has(selected)) {
        await saveMemberIndex(selected, channel);
      }
      return { kind: "replace" };
    }
    runSqliteImmediateTransactionSync(selected, () => {
      const { sessionId, revision } = task.chat;
      removeChat(selected, sessionId);
      runWrite(selected, "INSERT INTO chats VALUES (?, ?)", sessionId, revision);
      const metadata = selected.prepare(
        "INSERT INTO messages(session, id, role, timestamp) VALUES (?, ?, ?, ?) RETURNING seq",
      );
      const posting = selected.prepare("INSERT INTO postings(rowid,text) VALUES (?,?)");
      posting.setReadBigInts(true);
      for (const { id, role, timestamp, text } of task.messages) {
        const row = metadata.get(sessionId, id, role, timestamp ?? null);
        if (typeof row?.seq !== "number") {
          throw new Error("Missing chat search posting identity.");
        }
        posting.run(row.seq, text);
      }
    });
    dirty.add(db);
    if (task.checkpoint) {
      await saveMemberIndex(db, channel);
    }
    return { kind: "replace" };
  }
  const candidates = JSON.stringify(task.candidates);
  const ids = db
    .prepare(`SELECT value->>'sessionId' AS id FROM json_each(?)
    WHERE NOT EXISTS (SELECT 1 FROM chats
      WHERE session=value->>'sessionId' AND revision=value->>'revision')`)
    .all(candidates);
  if (task.kind === "stale") {
    return {
      kind: "stale",
      ids: ids.map(({ id }) => {
        if (typeof id !== "string") {
          throw new Error("Invalid chat search revision row.");
        }
        return id;
      }),
    };
  }
  if (!ids.length && dirty.has(db)) {
    await saveMemberIndex(db, channel);
  }
  const terms = searchTerms(task.query, task.typing);
  const hits = !terms.length
    ? []
    : (db
        .prepare(`WITH visible AS MATERIALIZED (
      SELECT session FROM json_each(?) JOIN chats
        ON session=value->>'sessionId' AND revision=value->>'revision'
    ), hits AS MATERIALIZED (
      SELECT postings.rowid AS seq, postings.rank AS rank
      FROM json_each(?) CROSS JOIN postings
      JOIN messages ON messages.seq=postings.rowid JOIN visible USING (session)
      WHERE postings MATCH json_each.value AND postings.rank MATCH 'bm25()'
    ), ranked AS (
      SELECT seq, session, count(*) AS terms, sum(rank) AS weight, timestamp, row_number() OVER (
        PARTITION BY session ORDER BY count(*) DESC, sum(rank), timestamp DESC, seq
      ) AS place
      FROM hits JOIN messages USING (seq) GROUP BY seq
    )
    SELECT id, role, coalesce(messages.timestamp, 0) AS timestamp, messages.session AS sessionId,
      revision, terms * 1.0 / ? AS score
    FROM ranked JOIN messages USING (seq) JOIN chats ON chats.session=messages.session
    WHERE place<=? ORDER BY terms DESC, weight, ranked.timestamp DESC, seq LIMIT ?`)
        // SAFETY: The schema and SELECT fix the field types; only typed transcript messages supply roles.
        .all(
          candidates,
          JSON.stringify(terms),
          terms.length,
          task.perChat ?? task.limit,
          task.limit,
        ) as Extract<ChatSearchResult, { kind: "find" }>["hits"]);
  return { kind: "find", hits, stale: ids.length > 0 };
});
