import type { DatabaseSync } from "node:sqlite";
import { Value } from "typebox/value";
import {
  ProtectedMessageSchema,
  type ProtectedMessage,
} from "../../packages/gateway-protocol/src/protected.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import {
  isSqliteStorageValueEncryptionStrict,
  setSqliteStorageValueEncryptionStrict,
} from "../storage/sqlite-encryption.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { OpenClawStateDatabase } from "./openclaw-state-db.js";
import type { ProtectedAutomationLifecycleDatabase } from "./protected-automation-lifecycle.types.js";
import {
  openProtectedAutomationResultText,
  prepareProtectedAutomationResultText,
} from "./protected-automation-results-encryption.js";

export const PROTECTED_CONVERSATION_POSTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS protected_conversation_posts (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL,
  post_id TEXT NOT NULL,
  result_id TEXT,
  posted_at_ms INTEGER NOT NULL CHECK (posted_at_ms >= 0),
  read_at_ms INTEGER,
  charged_bytes INTEGER NOT NULL CHECK (charged_bytes > 0),
  message_ciphertext TEXT NOT NULL,
  UNIQUE (profile_id, post_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_protected_conversation_posts_recipient
  ON protected_conversation_posts(profile_id, chat_id, sequence DESC);
`;

export const conversationPostStorageId = (postId: string) =>
  `protected-conversation-post:${postId}`;

type ConversationPostAddress = { profileId: string; chatId: string; lifecycleRevision: string };

function postStorageContext(profileId: string, chatId: string, postId: string) {
  return {
    table: "protected_conversation_posts",
    column: "message_ciphertext",
    identity: [profileId, chatId, postId],
  };
}

export function automationConversationPost(message: ProtectedMessage): ProtectedMessage {
  const alert = message.automationAlert;
  if (!alert) {
    throw new Error("An automation conversation post requires its alert identity.");
  }
  return {
    ...message,
    postSource: {
      kind: "automation",
      automationId: alert.automationId,
      runId: alert.runId,
      ...(alert.automationName !== undefined && { name: alert.automationName }),
    },
  };
}

export function sealProtectedConversationPost(
  db: DatabaseSync,
  profileId: string,
  chatId: string,
  message: ProtectedMessage,
) {
  if (
    !Value.Check(ProtectedMessageSchema, message) ||
    message.role !== "assistant" ||
    !message.postSource
  ) {
    throw new Error("Conversation post does not match its delivered message contract.");
  }
  return prepareProtectedAutomationResultText(
    db,
    JSON.stringify(message),
    postStorageContext(profileId, chatId, message.id),
  );
}

export function openProtectedConversationPost(
  db: DatabaseSync,
  profileId: string,
  chatId: string,
  postId: string,
  ciphertext: string,
): ProtectedMessage {
  const message: unknown = JSON.parse(
    openProtectedAutomationResultText(
      db,
      ciphertext,
      postStorageContext(profileId, chatId, postId),
    ),
  );
  if (
    !Value.Check(ProtectedMessageSchema, message) ||
    message.id !== postId ||
    message.role !== "assistant" ||
    !message.postSource
  ) {
    throw new Error("Conversation post does not match its ledger identity.");
  }
  return message;
}

export function readProtectedConversationPosts(
  { db }: OpenClawStateDatabase,
  input: {
    profileId: string;
    chatId: string;
    postId?: string;
    sequences?: readonly number[];
    resultId?: string;
    resultIds?: readonly string[];
    automationId?: string;
    after?: number;
    before?: number;
    limit: number;
  },
) {
  const {
    profileId,
    chatId,
    postId,
    sequences,
    resultId,
    resultIds,
    automationId,
    after,
    before,
    limit,
  } = input;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new Error("Conversation post page limit is outside its admitted range.");
  }
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(db);
  const posts = k
    .selectFrom("protected_conversation_posts")
    .where("profile_id", "=", profileId)
    .where("chat_id", "=", chatId);
  let query = posts.select([
    "sequence",
    "post_id",
    "result_id",
    "posted_at_ms",
    "message_ciphertext",
  ]);
  if (postId !== undefined) {
    query = query.where("post_id", "=", postId);
  }
  if (sequences !== undefined) {
    query = query.where("sequence", "in", sequences);
  }
  if (resultId !== undefined) {
    query = query.where("result_id", "=", resultId);
  }
  if (automationId !== undefined) {
    query = query.where(
      "result_id",
      "in",
      k
        .selectFrom("protected_automation_runs")
        .select("id")
        .where("central_owner_profile_id", "=", profileId)
        .where("automation_id", "=", automationId),
    );
  }
  if (resultIds !== undefined) {
    query = query.where(
      "sequence",
      "in",
      posts
        .select(({ fn }) => fn.max<number>("sequence").as("sequence"))
        .where("result_id", "in", resultIds)
        .groupBy("result_id"),
    );
  }
  if (after !== undefined) {
    query = query.where("sequence", ">", after);
  }
  if (before !== undefined) {
    query = query.where("sequence", "<", before);
  }
  return executeSqliteQuerySync(db, query.orderBy("sequence", "desc").limit(limit)).rows.map(
    ({ sequence, post_id, result_id, posted_at_ms, message_ciphertext }) => {
      const message = openProtectedConversationPost(
        db,
        profileId,
        chatId,
        post_id,
        message_ciphertext,
      );
      if (
        (message.automationAlert?.resultId ?? null) !== result_id ||
        (automationId !== undefined && message.automationAlert?.automationId !== automationId)
      ) {
        throw new Error("Conversation post result does not match its ledger identity.");
      }
      return { sequence, postedAt: posted_at_ms, message };
    },
  );
}

export function readProtectedConversationPostSequences(
  { db }: OpenClawStateDatabase,
  input: { profileId: string; chatIds: readonly string[] },
) {
  if (
    !input.chatIds.length ||
    !getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_conversation_posts")
  ) {
    return [];
  }
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(db);
  return executeSqliteQuerySync(
    db,
    k
      .selectFrom("protected_conversation_posts")
      .select(["chat_id as chatId", "sequence"])
      .where("profile_id", "=", input.profileId)
      .where("chat_id", "in", input.chatIds)
      .orderBy("chat_id")
      .orderBy("sequence"),
  ).rows;
}

export function writeProtectedChatPost(
  { db }: OpenClawStateDatabase,
  input: {
    source: ConversationPostAddress;
    target: ConversationPostAddress;
    postId: string;
    ciphertext: string;
    postedAt: number;
    overheadBytes: number;
  },
) {
  const { source, target, postId, ciphertext, postedAt, overheadBytes } = input;
  if (
    !db.isTransaction ||
    source.profileId !== target.profileId ||
    source.chatId === target.chatId ||
    !source.lifecycleRevision ||
    !target.lifecycleRevision
  ) {
    throw new Error("Conversation post requires different chats under the same member.");
  }
  const { profileId, chatId } = target;
  const message = openProtectedConversationPost(db, profileId, chatId, postId, ciphertext);
  if (
    message.postSource?.kind !== "chat" ||
    message.postSource.chatId !== source.chatId ||
    message.automationAlert
  ) {
    throw new Error("Conversation post does not match the admitted source chat.");
  }
  const bytes = overheadBytes + Buffer.byteLength(ciphertext);
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(db);
  const created = executeSqliteQuerySync(
    db,
    k
      .insertInto("protected_conversation_posts")
      .values({
        profile_id: profileId,
        chat_id: chatId,
        lifecycle_revision: target.lifecycleRevision,
        post_id: postId,
        result_id: null,
        posted_at_ms: postedAt,
        charged_bytes: bytes,
        message_ciphertext: ciphertext,
      })
      .onConflict((conflict) => conflict.columns(["profile_id", "post_id"]).doNothing())
      .returning("post_id"),
  ).rows[0];
  if (!created) {
    const stored = executeSqliteQuerySync(
      db,
      k
        .selectFrom("protected_conversation_posts")
        .select(["chat_id", "lifecycle_revision", "message_ciphertext", "posted_at_ms"])
        .where("profile_id", "=", profileId)
        .where("post_id", "=", postId),
    ).rows[0];
    if (stored?.chat_id !== chatId || stored.lifecycle_revision !== target.lifecycleRevision) {
      return { status: "conflict" as const };
    }
    const original = openProtectedConversationPost(
      db,
      profileId,
      chatId,
      postId,
      stored.message_ciphertext,
    );
    if (
      original.postSource?.kind !== "chat" ||
      original.postSource.chatId !== source.chatId ||
      original.text !== message.text
    ) {
      return { status: "conflict" as const };
    }
    return { status: "unchanged" as const, postedAt: stored.posted_at_ms };
  }
  return {
    status: "posted" as const,
    postedAt,
    entry: { id: conversationPostStorageId(postId), profileId, bytes },
  };
}

export function retireProtectedConversationPosts(
  db: DatabaseSync,
  profileId: string,
  chatId?: string,
) {
  if (!db.isTransaction) {
    throw new Error("Conversation post retirement requires its owner transaction.");
  }
  if (!getAdmittedSqliteSchemaFacts(db)?.tables.has("protected_conversation_posts")) {
    return [];
  }
  const k = getNodeSqliteKysely<ProtectedAutomationLifecycleDatabase>(db);
  let query = k.deleteFrom("protected_conversation_posts").where("profile_id", "=", profileId);
  if (chatId !== undefined) {
    query = query.where("chat_id", "=", chatId);
  }
  return executeSqliteQuerySync(
    db,
    query.returning(["post_id as id", "charged_bytes as bytes"]),
  ).rows.map(({ id, bytes }) => ({ id: conversationPostStorageId(id), profileId, bytes }));
}

export function migrateProtectedConversationPostsInTransaction(db: DatabaseSync): void {
  if (!db.isTransaction) {
    throw new Error("Conversation post migration requires a write transaction.");
  }
  const wasStrict = isSqliteStorageValueEncryptionStrict(db);
  setSqliteStorageValueEncryptionStrict(db, true);
  try {
    db.exec(PROTECTED_CONVERSATION_POSTS_SCHEMA);
    if (!tableExists(db, "protected_automation_owner_inbox")) {
      return;
    }
    const legacyPost = `run_id GLOB 'main-post:*' OR main_chat_id IS NOT NULL
      OR main_lifecycle_revision IS NOT NULL OR main_post_ciphertext IS NOT NULL`;
    const predecessor = db.prepare(`
      SELECT sequence, profile_id, main_chat_id, main_lifecycle_revision, run_id, automation_id,
             result_id, created_at_ms, read_at_ms, charged_bytes, main_post_ciphertext
      FROM protected_automation_owner_inbox
      WHERE ${legacyPost}
      ORDER BY sequence
    `);
    const insert = db.prepare(`
      INSERT INTO protected_conversation_posts
        (sequence, profile_id, chat_id, lifecycle_revision, post_id, result_id, posted_at_ms,
         read_at_ms, charged_bytes, message_ciphertext)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let moved = 0;
    for (const row of predecessor.iterate()) {
      if (
        typeof row.profile_id !== "string" ||
        typeof row.main_chat_id !== "string" ||
        typeof row.main_lifecycle_revision !== "string" ||
        typeof row.run_id !== "string" ||
        typeof row.main_post_ciphertext !== "string" ||
        typeof row.charged_bytes !== "number" ||
        typeof row.sequence !== "number" ||
        typeof row.result_id !== "string" ||
        typeof row.created_at_ms !== "number"
      ) {
        throw new Error("Conversation post migration found an incomplete Main post.");
      }
      const message: unknown = JSON.parse(
        openProtectedAutomationResultText(db, row.main_post_ciphertext, {
          table: "protected_automation_owner_inbox",
          column: "main_post_ciphertext",
          identity: [row.profile_id, row.main_chat_id, row.run_id],
        }),
      );
      if (
        !Value.Check(ProtectedMessageSchema, message) ||
        row.run_id !== `main-post:${message.id}` ||
        message.automationAlert?.automationId !== row.automation_id ||
        message.automationAlert?.resultId !== row.result_id
      ) {
        throw new Error("Conversation post migration found a Main post identity mismatch.");
      }
      const post = sealProtectedConversationPost(
        db,
        row.profile_id,
        row.main_chat_id,
        automationConversationPost(message),
      );
      insert.run(
        row.sequence,
        row.profile_id,
        row.main_chat_id,
        row.main_lifecycle_revision,
        message.id,
        row.result_id,
        row.created_at_ms,
        row.read_at_ms ?? null,
        row.charged_bytes,
        post.value,
      );
      moved++;
    }
    const deleted = db
      .prepare(`DELETE FROM protected_automation_owner_inbox WHERE ${legacyPost}`)
      .run();
    if (Number(deleted.changes) !== moved) {
      throw new Error("Conversation post migration did not move every Main post.");
    }
    // Keep committed cursors valid even when predecessor rows were already pruned.
    db.exec(`
      INSERT INTO sqlite_sequence (name, seq)
      SELECT 'protected_conversation_posts', seq
      FROM sqlite_sequence
      WHERE name = 'protected_automation_owner_inbox'
        AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'protected_conversation_posts');
      UPDATE sqlite_sequence
      SET seq = max(seq, coalesce(
        (SELECT seq FROM sqlite_sequence WHERE name = 'protected_automation_owner_inbox'), seq
      ))
      WHERE name = 'protected_conversation_posts';
    `);
  } catch (cause) {
    throw new Error(
      "Protected conversation post migration refused; predecessor rows were not moved.",
      {
        cause,
      },
    );
  } finally {
    setSqliteStorageValueEncryptionStrict(db, wasStrict);
  }
}
