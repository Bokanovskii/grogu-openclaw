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
const indexVersion = 2;
const openDatabase = () => new (requireNodeSqlite().DatabaseSync)(":memory:");

function openIndex() {
  const db = openDatabase();
  // The postings contain private vocabulary. Do not spill temporary ranking tables to disk.
  db.exec(`PRAGMA temp_store=MEMORY;
    CREATE TABLE chats (session TEXT PRIMARY KEY, revision TEXT NOT NULL, posts TEXT NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, session TEXT NOT NULL, id TEXT NOT NULL,
      role TEXT NOT NULL, timestamp INTEGER, post_sequence INTEGER);
    CREATE INDEX by_chat ON messages(session, post_sequence);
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

function runWrite(db: DatabaseSync, sql: string, ...args: (string | number)[]) {
  const statement = db.prepare(sql);
  // FTS5 can leave a 64-bit internal rowid in the connection's write result.
  statement.setReadBigInts(true);
  return statement.run(...args);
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
    const { sessionId, revision, posts } = task.chat;
    const current = selected
      .prepare("SELECT revision, posts FROM chats WHERE session=?")
      .get(sessionId);
    const journalUpdate = current?.revision !== revision ? task.messages : undefined;
    const previousPosts = current?.posts ?? "[]";
    // Another search can update the same chat between planning and applying a delta.
    const postUpdate =
      previousPosts !== posts && task.posts?.previous === previousPosts
        ? task.posts.messages
        : undefined;
    if (journalUpdate || postUpdate) {
      const needsCheckpoint = runSqliteImmediateTransactionSync(selected, () => {
        if (!current) {
          runWrite(selected, "INSERT INTO chats VALUES (?, '', '[]')", sessionId);
        }
        const removeMessages = (condition: string, ...args: string[]) => {
          runWrite(
            selected,
            `DELETE FROM postings WHERE rowid IN
            (SELECT seq FROM messages WHERE session=? AND ${condition})`,
            sessionId,
            ...args,
          );
          return (
            runWrite(
              selected,
              `DELETE FROM messages WHERE session=? AND ${condition}`,
              sessionId,
              ...args,
            ).changes !== 0n
          );
        };
        const metadata = selected.prepare(
          "INSERT INTO messages(session, id, role, timestamp, post_sequence) VALUES (?, ?, ?, ?, ?) RETURNING seq",
        );
        const posting = selected.prepare("INSERT INTO postings(rowid,text) VALUES (?,?)");
        posting.setReadBigInts(true);
        const insert = (
          { id, role, timestamp, text }: NonNullable<typeof task.messages>[number],
          sequence: number | null,
        ) => {
          const row = metadata.get(sessionId, id, role, timestamp ?? null, sequence);
          if (typeof row?.seq !== "number") {
            throw new Error("Missing chat search posting identity.");
          }
          posting.run(row.seq, text);
        };
        if (journalUpdate) {
          removeMessages("post_sequence IS NULL");
          for (const message of journalUpdate) {
            insert(message, null);
          }
          runWrite(selected, "UPDATE chats SET revision=? WHERE session=?", revision, sessionId);
        }
        let removedPost = false;
        if (postUpdate) {
          removedPost = removeMessages(
            "post_sequence NOT IN (SELECT value FROM json_each(?)) AND post_sequence IS NOT NULL",
            posts,
          );
          for (const message of postUpdate) {
            insert(message, message.sequence);
          }
          runWrite(selected, "UPDATE chats SET posts=? WHERE session=?", posts, sessionId);
        }
        return journalUpdate !== undefined || removedPost;
      });
      // A restart can reload new posts from the ledger. Only journal changes or post
      // removals need to serialize the whole encrypted snapshot on this search.
      if (needsCheckpoint) {
        dirty.add(db);
      }
    }
    if (task.checkpoint && dirty.has(db)) {
      await saveMemberIndex(db, channel);
    }
    return { kind: "replace" };
  }
  const candidates = JSON.stringify(task.candidates);
  const stale = db
    .prepare(`SELECT value->>'sessionId' AS id, chats.revision IS NOT value->>'revision' AS journal,
      coalesce(chats.posts, '[]') AS previous, value->>'posts' AS posts
    FROM json_each(?) LEFT JOIN chats ON session=value->>'sessionId'
    WHERE chats.revision IS NOT value->>'revision'
      OR coalesce(chats.posts, '[]') <> value->>'posts'`)
    .all(candidates);
  if (task.kind === "stale") {
    const missing = db.prepare(`SELECT value AS sequence FROM json_each(?)
      WHERE value NOT IN (SELECT value FROM json_each(?))`);
    return {
      kind: "stale",
      plans: stale.map(({ id, journal, previous, posts }) => {
        if (typeof id !== "string" || typeof previous !== "string" || typeof posts !== "string") {
          throw new Error("Invalid chat search revision row.");
        }
        return {
          id,
          journal: journal === 1,
          ...(previous !== posts && {
            posts: {
              previous,
              missing: missing.all(posts, previous).map(({ sequence }) => {
                if (typeof sequence !== "number") {
                  throw new Error("Invalid chat search post sequence.");
                }
                return sequence;
              }),
            },
          }),
        };
      }),
    };
  }
  if (!stale.length && dirty.has(db)) {
    await saveMemberIndex(db, channel);
  }
  const terms = searchTerms(task.query, task.typing);
  const hits = !terms.length
    ? []
    : (db
        .prepare(`WITH visible AS MATERIALIZED (
      SELECT session FROM json_each(?) JOIN chats ON session=value->>'sessionId'
        AND revision=value->>'revision' AND posts=value->>'posts'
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
      messages.post_sequence AS postSequence, terms * 1.0 / ? AS score
    FROM ranked JOIN messages USING (seq)
    WHERE place<=? ORDER BY terms DESC, weight, ranked.timestamp DESC, seq LIMIT ?`)
        // SAFETY: The schema and SELECT fix the field types; only typed transcript messages supply roles.
        .all(
          candidates,
          JSON.stringify(terms),
          terms.length,
          task.perChat ?? task.limit,
          task.limit,
        ) as Extract<ChatSearchResult, { kind: "find" }>["hits"]);
  return { kind: "find", hits, stale: stale.length > 0 };
});
