import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  createAuthorizedUserFiles,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { SqliteWorkerError } from "../../src/infra/sqlite-worker-contract.js";
import {
  closeOpenClawAgentDatabaseByPath,
  openOpenClawAgentDatabase,
} from "../../src/state/openclaw-agent-db.js";
import { chatSdkJournalDirectory, removeChatFilesDirectory } from "./chat-files.js";
import { pageChatMessages } from "./chat-pages.js";
import { publicError } from "./errors.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { buildSdkJournalPageIndex, projectSdkJournalExchange } from "./sdk-journal-page-index.js";
import {
  extendSdkJournalProjection,
  projectSdkJournal,
  projectSdkJournalReplyAppend,
  type SdkJournalImportedMessage,
  type SdkJournalProjection,
} from "./sdk-journal-projection.js";
import { stageSdkJournalSnapshotFile, type StoredSdkJournal } from "./sdk-journal-snapshot.js";
import {
  openCommittedSdkJournal,
  openCommittedSdkJournalWindows,
  publishSdkJournalSnapshot,
  readCommittedSdkJournalRecords,
  recoverSdkJournalFiles,
  SDK_JOURNAL_STORED_CHUNK_BYTES,
  sdkJournalStoredChunkBytes,
} from "./sdk-journal-storage.js";

const assertCurrent = () => {};

test("indexed exchange pages match the full journal projection", async (t) => {
  const { files } = memoryFiles();
  const chatId = randomUUID();
  const sdkSessionId = randomUUID();
  const photo = "sha256:" + "a".repeat(64);
  const event = (type: string, data: object, id = randomUUID()) => ({ type, id, data });
  const replyIds: string[] = [];
  const records: object[] = [
    event("hook.start", { detail: "x".repeat(SDK_JOURNAL_STORED_CHUNK_BYTES) }),
  ];
  const identities: NonNullable<StoredSdkJournal["importedIdentities"]>[number][] = [];
  let lateReplyOrigin: string | undefined;
  for (let index = 0; index < 60; index++) {
    const userId = randomUUID();
    const requestId = randomUUID();
    const turnId = randomUUID();
    const id = randomUUID();
    records.push(
      event("user.message", {
        content: `Question ${index}`,
        messageId: userId,
        clientTurnId: requestId,
        ...(index % 7 === 0 && {
          attachments: [{ type: "blob", assetId: photo, mimeType: "image/png", byteLength: 1 }],
        }),
      }),
      event("assistant.turn_start", { turnId }),
    );
    if (index === 0) {
      records.push(event("session.binary_asset", { type: "image", assetId: photo, data: "Zg==" }));
    }
    if (index === 0 || index === 44) {
      records.push(
        event("assistant.message", {
          turnId,
          originatingMessageId: userId,
          content: "An earlier segment",
        }),
      );
      records.push(
        event("user.message", {
          delivery: "steering",
          content: "Add a detail",
          clientTurnId: randomUUID(),
        }),
      );
    }
    if (index === 45) {
      identities.push([
        id,
        {
          id,
          role: "assistant",
          native: true,
          continuationOfRequestId: requestId,
        },
      ]);
    }
    if (index === 46) {
      records.push(event("session.compaction_complete", { summary: "Earlier context" }));
    }
    if (index === 47) {
      lateReplyOrigin = userId;
      records.push(
        event("session.error", { originatingMessageId: userId, errorType: "transient" }),
        event("assistant.turn_start", { turnId }),
      );
    }
    if (index === 48) {
      records.push(
        event("session.error", {
          originatingMessageId: lateReplyOrigin,
          errorType: "transient",
        }),
      );
    }
    if (index === 49) {
      identities.push([
        id,
        {
          id,
          role: "assistant",
          native: true,
          automationProposals: [
            {
              id: "review-card",
              kind: "create",
              draft: {
                name: "Synthetic reminder",
                instructions: "Watch for changes.",
                whenToNotify: "Only on a change.",
                agentId: "grogu",
                model: { provider: "sparky", id: "synthetic" },
                schedule: { kind: "every", everyMs: 3600000 },
              },
            },
          ],
        },
      ]);
    }
    records.push(
      event(
        "assistant.message",
        {
          turnId,
          ...(index !== 45 && { originatingMessageId: userId }),
          content: `Answer ${index}`,
        },
        id,
      ),
      event("assistant.turn_end", { turnId }),
    );
    if (index === 50 || index === 51) {
      records.push(event("assistant.turn_start", { turnId }), event("abort", {}));
      if (index === 51) {
        identities.push([id, { id, role: "assistant", native: true, preservedAnswerEventId: id }]);
      }
    }
    replyIds.push(id);
  }
  const publish = async (
    history: object[],
    previous?: StoredSdkJournal,
    onProjection?: Parameters<typeof buildSdkJournalPageIndex>[0]["onProjection"],
  ) => {
    const leaseId = randomUUID();
    const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const data = {
      "events.jsonl": Buffer.from(history.map((item) => JSON.stringify(item)).join("\n") + "\n"),
      "workspace.yaml": Buffer.from("fixture: true\n"),
    };
    const old = previous?.files.find(({ name }) => name === "events.jsonl");
    const manifestFiles = [];
    for (const [name, content] of Object.entries(data)) {
      manifestFiles.push({
        name,
        bytes: content.length,
        sha256: digest(content),
        ...(old &&
          name === "events.jsonl" && {
            prefix: {
              bytes: old.bytes,
              sha256: old.sha256,
              tailSha256: digest(content.subarray(old.bytes)),
              recordBoundary: true,
            },
          }),
      });
    }
    return publishSdkJournalSnapshot({
      files,
      lease: {
        leaseId,
        chatId,
        profileId: "fixture",
        lifecycleRevision: randomUUID(),
        bootGeneration: randomUUID(),
        workspaceId: randomUUID(),
        jobId: randomUUID(),
        expected: previous ?? null,
      },
      manifest: {
        leaseId,
        sdkSessionId,
        files: manifestFiles,
      },
      committed: previous,
      source: {
        assertCurrent,
        async read(name, offset, limit) {
          const bytes = data[name];
          const chunk = bytes.subarray(offset, offset + limit);
          return {
            data: chunk,
            totalBytes: bytes.length,
            eof: offset + chunk.length === bytes.length,
          };
        },
      },
      importedIdentities: identities,
      verify: previous
        ? async (_records, readAppend) => {
            assert.ok(readAppend);
            for await (const record of readAppend()) {
              assert.ok(record.range);
            }
            return { append: [], indexAppend: true };
          }
        : undefined,
      maxFileBytes: null,
      indexPages: true,
      onProjection,
      async commit(_journal, ack) {
        ack();
      },
      retainForRecovery(_, error) {
        throw error;
      },
    });
  };
  for (const history of [records, records.slice(0, -3)]) {
    const journal = await publish(history);
    const source = openCommittedSdkJournalWindows({ chatId, journal, files });
    const index = journal.pageIndex;
    assert.ok(index && !index.unsupported);
    const rebuilt = await buildSdkJournalPageIndex({ chatId, journal, source });
    assert.deepEqual(rebuilt, index);
    const { messages } = await projectSdkJournal(
      chatId,
      readCommittedSdkJournalRecords({ chatId, journal, files }),
      new Map(identities),
    );
    assert.equal(messages.find(({ id }) => id === replyIds[50])?.status, "interrupted");
    assert.equal(messages.find(({ id }) => id === replyIds[51])?.status, "complete");
    const indexed = index.exchanges.flatMap(({ anchors }, exchange) =>
      anchors.map(({ id, role }, row) => ({ id, role, exchange, row })),
    );
    for (const limit of [1, 20, 100]) {
      for (const query of [{ limit }, { limit, before: replyIds[51]! }, { limit, from: "gone" }]) {
        const expected = pageChatMessages(messages, query);
        const page = pageChatMessages(indexed, query);
        const rows = new Map<number, Awaited<ReturnType<typeof projectSdkJournalExchange>>>();
        for (const exchange of new Set(page.messages.map((anchor) => anchor.exchange))) {
          rows.set(
            exchange,
            await projectSdkJournalExchange({
              chatId,
              identities: new Map(journal.importedIdentities),
              source,
              photos: index.photos,
              exchange: index.exchanges[exchange]!,
            }),
          );
        }
        assert.deepEqual(page.page, expected.page);
        assert.deepEqual(
          page.messages.map(({ exchange, row }) => rows.get(exchange)?.messages[row]),
          expected.messages,
        );
      }
    }
  }
  const original = await publish(records);
  const paths: string[] = [];
  const read = files.read;
  files.read = async (name) => {
    paths.push(name);
    return read(name);
  };
  const newPhoto = "sha256:" + "b".repeat(64);
  const appended = await publish(
    [
      ...records,
      event("session.binary_asset", { type: "image", assetId: newPhoto, data: "Zw==" }),
      event("user.message", {
        content: "Another question",
        clientTurnId: randomUUID(),
        attachments: [photo, newPhoto].map((assetId) => ({
          type: "blob",
          assetId,
          mimeType: "image/png",
          byteLength: 1,
        })),
      }),
    ],
    original,
  );
  assert.ok(!paths.some((name) => name.endsWith("/events.jsonl/0")));
  const appendedIndex = appended.pageIndex;
  assert.ok(appendedIndex && !appendedIndex.unsupported);
  assert.deepEqual(appendedIndex.exchanges.slice(0, -1), original.pageIndex?.exchanges);
  assert.deepEqual(
    appendedIndex.photos.map(({ assetId }) => assetId),
    [photo, newPhoto],
  );
  const lastExchange = appendedIndex.exchanges.at(-1);
  assert.ok(lastExchange);
  const appendedPage = await projectSdkJournalExchange({
    chatId,
    identities: new Map(appended.importedIdentities),
    source: openCommittedSdkJournalWindows({ chatId, journal: appended, files }),
    photos: appendedIndex.photos,
    exchange: lastExchange,
  });
  const fullAppended = await projectSdkJournal(
    chatId,
    readCommittedSdkJournalRecords({ chatId, journal: appended, files }),
    new Map(identities),
  );
  assert.equal(appendedPage.messages[0]?.attachments?.length, 2);
  assert.deepEqual(appendedPage.messages, fullAppended.messages.slice(-1));
  const imported = randomUUID();
  identities.push([imported, { id: imported, role: "assistant" }]);
  const journal = await publish([
    ...records,
    event("assistant.message", { content: "Imported" }, imported),
  ]);
  const importedIndex = journal.pageIndex;
  assert.ok(importedIndex && !importedIndex.unsupported);
  const { messages } = await projectSdkJournal(
    chatId,
    readCommittedSdkJournalRecords({ chatId, journal, files }),
    new Map(identities),
  );
  assert.equal(messages.at(-1)?.id, imported);
  const indexedTail = await projectSdkJournalExchange({
    chatId,
    identities: new Map(identities),
    source: openCommittedSdkJournalWindows({ chatId, journal, files }),
    photos: importedIndex.photos,
    exchange: importedIndex.exchanges.at(-1)!,
  });
  assert.equal(indexedTail.messages.at(-1)?.id, imported);

  const turns = (requestId: string, contents: string[], stopped = false) => {
    const userId = randomUUID();
    return [
      event("user.message", { clientTurnId: requestId, content: "Check the service" }, userId),
      ...contents.flatMap((content, index) => {
        const turnId = randomUUID();
        return [
          event("assistant.turn_start", { turnId }),
          event("assistant.message", { turnId, originatingMessageId: userId, content }),
          ...(stopped && index === contents.length - 1 ? [event("abort", {})] : []),
          event("assistant.turn_end", { turnId }),
        ];
      }),
    ];
  };
  const readFull = (snapshot: StoredSdkJournal) =>
    projectSdkJournal(
      chatId,
      readCommittedSdkJournalRecords({ chatId, journal: snapshot, files }),
      new Map(snapshot.importedIdentities),
    );
  const checkAppend = async (
    prefix: StoredSdkJournal,
    history: object[],
    verify: (projection: SdkJournalProjection) => void,
  ) => {
    const previous = await readFull(prefix);
    let extended: SdkJournalProjection | undefined;
    const snapshot = await publish(history, prefix, (delta, append) => {
      assert.equal(append, true);
      extended = extendSdkJournalProjection(previous, delta);
    });
    const full = await readFull(snapshot);
    verify(full);
    assert.deepEqual(extended, full);
    const { pageIndex } = snapshot;
    assert.ok(pageIndex && !pageIndex.unsupported);
    const newest = pageIndex.exchanges.at(-1)!;
    const previousPage = pageIndex.exchanges.at(-2)!;
    const source = openCommittedSdkJournalWindows({ chatId, journal: snapshot, files });
    const indexed = [];
    for (const exchange of [previousPage, newest]) {
      const projected = await projectSdkJournalExchange({
        chatId,
        identities: new Map(snapshot.importedIdentities),
        source,
        photos: pageIndex.photos,
        exchange,
      });
      indexed.push(...projected.messages);
    }
    for (const query of [{ limit: 1 }, { limit: 1, before: newest.anchors[0]!.id }]) {
      assert.deepEqual(
        pageChatMessages(indexed, query).messages,
        pageChatMessages(full.messages, query).messages,
      );
    }
  };
  await t.test("a partial stopped answer survives indexing and the next Send", async () => {
    const stopped = turns("stopped", ["Partial answer before Stop"], true);
    stopped.push(
      event("assistant.message", {
        messageId: randomUUID(),
        content: "Last words saved after Stop",
      }),
    );
    const prefix = await publish(stopped);
    await checkAppend(prefix, [...stopped, ...turns("next", ["New answer"])], (full) => {
      assert.equal(
        full.messages[1]?.text,
        "Partial answer before Stop\n\nLast words saved after Stop",
      );
      assert.equal(full.messages[1]?.status, "interrupted");
      assert.equal(full.messages.at(-1)?.text, "New answer");
    });
  });
  await t.test("an automation page and append keep only the final model iteration", async () => {
    const before = turns("regular", ["Previous answer"]);
    const prefix = await publish(before);
    const automation = turns("automation", ["Still checking.", "The service is ready."]);
    const reply = automation.find(({ type }) => type === "assistant.message")!;
    identities.push([
      reply.id,
      {
        id: reply.id,
        role: "assistant",
        native: true,
        finalAnswerOnlyRequestId: "automation",
      },
    ]);
    await checkAppend(prefix, [...before, ...automation], (full) => {
      assert.equal(full.messages.at(-1)?.text, "The service is ready.");
      assert.equal(full.messages.at(-1)?.status, "complete");
    });
  });
});

test("the protected agent writer syncs a pointer commit before reporting success", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "alcove-journal-writer-"));
  const env = { OPENCLAW_STATE_DIR: stateDir };
  const opened = openOpenClawAgentDatabase({ agentId: "protected", env });
  try {
    assert.equal(opened.db.prepare("PRAGMA synchronous").get()?.synchronous, 2);
    if (process.platform === "darwin") {
      assert.equal(opened.db.prepare("PRAGMA fullfsync").get()?.fullfsync, 1);
    }
  } finally {
    closeOpenClawAgentDatabaseByPath(opened.path, "protected");
    await rm(stateDir, { recursive: true, force: true });
  }
});

function memoryFiles() {
  const stored = new Map<string, Buffer>();
  return {
    stored,
    files: {
      assertCurrent,
      async create(
        name: string,
        data: string | Buffer,
        options?: Parameters<AuthorizedUserFiles["create"]>[2],
      ) {
        assert.equal(stored.has(name), false);
        const written = Buffer.from(data);
        stored.set(name, Buffer.from(written));
        options?.onStored?.(async () => {
          assert.ok(
            stored.get(name)?.equals(written),
            "Stored file bytes did not match the write.",
          );
        });
      },
      async sync(names: string[]) {
        for (const name of names) {
          assert.ok(stored.has(name), `missing ${name}`);
        }
      },
      async read(name: string) {
        const data = stored.get(name);
        assert.ok(data, `missing ${name}`);
        return data;
      },
      async list(directory: string) {
        const prefix = `${directory}/`;
        return [
          ...new Set(
            [...stored.keys()]
              .filter((key) => key.startsWith(prefix))
              .map((key) => key.slice(prefix.length).split("/")[0]!),
          ),
        ];
      },
      async removeFile(name: string) {
        assert.ok(stored.delete(name), `missing ${name}`);
      },
      async remove(name: string) {
        for (const key of stored.keys()) {
          if (key.startsWith(`${name}/`)) {
            stored.delete(key);
          }
        }
      },
    },
  };
}

async function readAll(read: ReturnType<typeof openCommittedSdkJournal>, bytes: number) {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < bytes; offset += MEMBER_WORKER_CHUNK_BYTES) {
    const limit = Math.min(MEMBER_WORKER_CHUNK_BYTES, bytes - offset);
    const chunk = await read("events.jsonl", offset, limit);
    assert.equal(chunk.eof, offset + limit === bytes);
    parts.push(chunk.data);
  }
  return Buffer.concat(parts);
}

const events = Buffer.from(
  Array.from({ length: 2 * SDK_JOURNAL_STORED_CHUNK_BYTES + 12_345 }, (_, i) => 97 + (i % 26)),
);
const workspace = Buffer.from("fixture: true\n");
const manifestFiles = (["events.jsonl", "workspace.yaml"] as const).map((name) => {
  const data = name === "events.jsonl" ? events : workspace;
  return { name, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
});

test("sealed append shares chunks, preserves an active reader, and detects a swapped chunk", async () => {
  const { files, stored } = memoryFiles();
  const chatId = randomUUID();
  const sdkSessionId = randomUUID();
  const size = MEMBER_WORKER_CHUNK_BYTES;
  const before = Buffer.concat([
    Buffer.alloc(size, 97),
    Buffer.alloc(size, 98),
    Buffer.from("old\n"),
  ]);
  const appended = Buffer.concat([before, Buffer.from("new\n")]);
  const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  let current: StoredSdkJournal | null = null;
  let writes = 0;
  const create = files.create;
  files.create = async (name, data, opts) => {
    writes += Buffer.byteLength(data);
    await create(name, data, opts);
  };
  const publish = async (
    content: Buffer,
    cut?: number,
    afterCommit?: () => void,
    rejectCommit?: Error,
    wholeDigest?: string,
  ) => {
    const leaseId = randomUUID();
    const sources = { "events.jsonl": content, "workspace.yaml": workspace };
    const prefix =
      cut === undefined
        ? undefined
        : {
            bytes: cut,
            sha256: digest(content.subarray(0, cut)),
            tailSha256: digest(content.subarray(cut)),
            recordBoundary: content[cut - 1] === 10,
          };
    return publishSdkJournalSnapshot({
      files,
      lease: {
        leaseId,
        profileId: "fixture",
        chatId,
        lifecycleRevision: randomUUID(),
        bootGeneration: randomUUID(),
        workspaceId: randomUUID(),
        jobId: randomUUID(),
        expected: current,
      },
      manifest: {
        leaseId,
        sdkSessionId,
        files: Object.entries(sources).map(([name, data]) => {
          const file = {
            name,
            bytes: data.length,
            sha256: name === "events.jsonl" && wholeDigest ? wholeDigest : digest(data),
          };
          return name === "events.jsonl" && prefix ? Object.assign(file, { prefix }) : file;
        }),
      },
      committed: current ?? undefined,
      source: {
        assertCurrent,
        async read(name, offset, limit) {
          const all = sources[name];
          const data = all.subarray(offset, offset + limit);
          return { data, totalBytes: all.length, eof: offset + data.length === all.length };
        },
      },
      maxFileBytes: size,
      async commit(next, ack) {
        if (rejectCommit) {
          throw rejectCommit;
        }
        current = next;
        ack();
        afterCommit?.();
      },
      retainForRecovery: (_generation, error) =>
        assert.match(String(error), /lost reply|unknown commit/u),
    });
  };
  const prior = await publish(before);
  const old = openCommittedSdkJournal({ chatId, journal: prior, files });
  const readGate = Promise.withResolvers<void>();
  const published = Promise.withResolvers<void>();
  const oldRead = old.withReadScope(async () => {
    await readGate.promise;
    assert.deepEqual(await readAll(old, before.length), before);
  });
  writes = 0;
  const save = publish(appended, before.length, () => published.resolve());
  await published.promise;
  assert.equal(writes, 8);
  assert.equal(stored.size, 5);
  readGate.resolve();
  await oldRead;
  const next = await save;
  assert.equal(stored.size, 4);
  const nextRead = openCommittedSdkJournal({ chatId, journal: next, files });
  assert.deepEqual(await readAll(nextRead, appended.length), appended);

  const later = Buffer.concat([appended, Buffer.from("later\n")]);
  await assert.rejects(
    publish(later, appended.length, undefined, new Error("chat deleted before commit")),
    /chat deleted/u,
  );
  assert.equal(stored.size, 4);
  await assert.rejects(
    publish(
      later,
      appended.length,
      undefined,
      new SqliteWorkerError("unknown commit", "outcome-unknown"),
    ),
    /unknown commit/u,
  );
  assert.equal(stored.size, 5);
  // Recovery sees the old pointer when an interrupted commit did not persist.
  assert.equal(await recoverSdkJournalFiles(files, chatId, [next]), 1);
  assert.deepEqual(
    await readAll(openCommittedSdkJournal({ chatId, journal: next, files }), appended.length),
    appended,
  );

  const directory = `${chatSdkJournalDirectory(chatId)}/${prior.generation}/events.jsonl`;
  const original = stored.get(`${directory}/0`)!;
  stored.set(`${directory}/0`, stored.get(`${directory}/1`)!);
  await assert.rejects(
    openCommittedSdkJournal({ chatId, journal: next, files })("events.jsonl", 0, size),
    (error: unknown) => {
      assert.equal(publicError(error).code, "journal_damaged");
      assert.match(publicError(error).message, /It did not remove the saved files/u);
      return true;
    },
  );

  const abandoned = `${chatSdkJournalDirectory(chatId)}/${randomUUID()}/events.jsonl/0`;
  const obsolete = `${directory}/2`;
  await files.create(abandoned, "staged before commit");
  await files.create(obsolete, "crash after commit");
  const damaged: string[] = [];
  assert.equal(
    await recoverSdkJournalFiles(files, chatId, [next], async (id) => {
      damaged.push(id);
    }),
    0,
  );
  assert.deepEqual(damaged, [chatId]);
  assert.ok(stored.has(abandoned) && stored.has(obsolete));
  stored.set(`${directory}/0`, original);
  assert.equal(await recoverSdkJournalFiles(files, chatId, [next]), 2);
  assert.equal(stored.size, 4);
  const rewrite = Buffer.concat([appended, Buffer.from("compact\n")]);
  rewrite[0] = 122;
  writes = 0;
  await assert.rejects(
    publish(rewrite, appended.length, () => {
      throw new Error("lost reply");
    }),
    /lost reply/u,
  );
  assert.equal(writes, rewrite.length + workspace.length);
  assert.equal(stored.size, 4);
  assert.ok(current);
  assert.deepEqual(
    await readAll(openCommittedSdkJournal({ chatId, journal: current, files }), rewrite.length),
    rewrite,
  );
  const poisoned = Buffer.concat([rewrite, Buffer.from("another turn\n")]);
  const latest = await publish(poisoned, rewrite.length, undefined, undefined, "f".repeat(64));
  const latestReader = openCommittedSdkJournal({ chatId, journal: latest, files });
  const restored: Buffer[] = [];
  await stageSdkJournalSnapshotFile(
    latest.files[0]!,
    { assertCurrent, read: latestReader },
    async (data) => {
      restored.push(Buffer.from(data));
    },
    latestReader.authenticatedChunks ? "stored-chunks" : undefined,
  );
  assert.deepEqual(Buffer.concat(restored), poisoned);
  assert.equal(await recoverSdkJournalFiles(files, chatId, [null]), 2);
  assert.equal(stored.size, 0);
});

test("deleting a chat removes a journal larger than the protected removal entry budget", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "alcove-remove-large-journal-"));
  const profileId = "synthetic";
  try {
    const files = await createAuthorizedUserFiles({
      usersRoot: await root(directory),
      profileId,
      assertCurrent,
      maxBytes: null,
    });
    try {
      const [owner] = fs.readdirSync(directory);
      assert.ok(owner);
      const chatId = randomUUID();
      for (let generation = 0; generation < 2; generation++) {
        const relative = `${chatSdkJournalDirectory(chatId)}/${randomUUID()}/events.jsonl`;
        const full = path.join(directory, owner, relative);
        await mkdir(full, { recursive: true });
        for (let offset = 0; offset < 5_001; offset += 64) {
          await Promise.all(
            Array.from({ length: Math.min(64, 5_001 - offset) }, (_, index) =>
              writeFile(path.join(full, String(offset + index)), "fixture"),
            ),
          );
        }
      }
      await removeChatFilesDirectory(files, chatId);
      assert.deepEqual(await files.list("chats"), []);
    } finally {
      files.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a published journal stores few large files and reads back in worker chunks", async () => {
  const { stored, files } = memoryFiles();
  const chatId = randomUUID();
  const leaseId = randomUUID();
  let committed: StoredSdkJournal | undefined;
  const journal = await publishSdkJournalSnapshot({
    files,
    lease: {
      leaseId,
      profileId: "member",
      chatId,
      lifecycleRevision: randomUUID(),
      bootGeneration: randomUUID(),
      workspaceId: randomUUID(),
      jobId: randomUUID(),
      expected: null,
    },
    manifest: { leaseId, sdkSessionId: randomUUID(), files: manifestFiles },
    source: {
      assertCurrent,
      async read(name, offset, limit) {
        const raw = name === "events.jsonl" ? events : workspace;
        const data = raw.subarray(offset, offset + limit);
        return { data, totalBytes: raw.length, eof: offset + data.length === raw.length };
      },
    },
    async commit(next, acknowledge) {
      committed = next;
      acknowledge();
    },
    maxFileBytes: null,
    retainForRecovery: (_generation, error) => assert.fail(String(error)),
  });
  assert.equal(committed, journal);
  assert.equal(journal.chunkBytes, SDK_JOURNAL_STORED_CHUNK_BYTES);
  // Three event files and one workspace file, not one file per 48 KB worker chunk.
  assert.equal(stored.size, 4);
  const read = openCommittedSdkJournal({ chatId, journal, files });
  assert.deepEqual(await readAll(read, events.length), events);
});

test("a later publish copies only the appended journal tail from the worker", async () => {
  const { stored, files } = memoryFiles();
  const chatId = randomUUID();
  const sdkSessionId = randomUUID();
  const publish = async (content: Buffer, expected: StoredSdkJournal | undefined) => {
    const leaseId = randomUUID();
    const sources = { "events.jsonl": content, "workspace.yaml": workspace };
    let workerBytes = 0;
    let transfer:
      | { reusedBytes: number; workerBytes: number; prefixMismatches: number }
      | undefined;
    const journal = await publishSdkJournalSnapshot({
      files,
      lease: {
        leaseId,
        profileId: "member",
        chatId,
        lifecycleRevision: randomUUID(),
        bootGeneration: randomUUID(),
        workspaceId: randomUUID(),
        jobId: randomUUID(),
        expected: expected ?? null,
      },
      manifest: {
        leaseId,
        sdkSessionId,
        files: Object.entries(sources).map(([name, data]) => ({
          name,
          bytes: data.length,
          sha256: createHash("sha256").update(data).digest("hex"),
        })),
      },
      ...(expected && { committed: expected }),
      source: {
        assertCurrent,
        async read(name, offset, limit) {
          const raw = sources[name];
          const data = raw.subarray(offset, offset + limit);
          workerBytes += data.length;
          return { data, totalBytes: raw.length, eof: offset + data.length === raw.length };
        },
      },
      noteTransfer: (note) => {
        transfer = note;
      },
      async commit(_next, acknowledge) {
        acknowledge();
      },
      maxFileBytes: null,
      retainForRecovery: (_generation, error) => assert.fail(String(error)),
    });

    if (expected) {
      await files.remove(`${chatSdkJournalDirectory(chatId)}/${expected.generation}`);
    }
    const read = openCommittedSdkJournal({ chatId, journal, files });
    assert.deepEqual(await readAll(read, content.length), content);
    assert.equal(transfer?.workerBytes, workerBytes);
    return { journal, workerBytes, transfer };
  };
  const first = await publish(events, undefined);
  assert.equal(first.workerBytes, events.length + workspace.length);

  const appended = Buffer.concat([events, Buffer.from("appended reply\n".repeat(4_000))]);
  const second = await publish(appended, first.journal);
  const reused = Math.floor(events.length / MEMBER_WORKER_CHUNK_BYTES) * MEMBER_WORKER_CHUNK_BYTES;
  assert.equal(second.workerBytes, appended.length - reused + workspace.length);
  assert.deepEqual(second.transfer, {
    reusedBytes: reused,
    workerBytes: appended.length - reused + workspace.length,
    prefixMismatches: 0,
  });

  const rewritten = Buffer.from(appended);
  rewritten[0] = rewritten[0]! ^ 1;
  const third = await publish(rewritten, second.journal);
  assert.equal(third.transfer?.prefixMismatches, 1);
  assert.equal(third.transfer?.reusedBytes, 0);
  const files3 = [...stored.keys()].filter((key) => key.includes(third.journal.generation));
  assert.equal(files3.length, Math.ceil(rewritten.length / SDK_JOURNAL_STORED_CHUNK_BYTES) + 1);
});

test("reply verification reads only new records for both short and long journals", async () => {
  const completedTurn = () => {
    const requestId = randomUUID();
    const messageId = randomUUID();
    const turnId = randomUUID();
    const record = (type: string, data: object) => ({ id: randomUUID(), type, data });
    const records = [
      record("user.message", { clientTurnId: requestId, messageId, content: "Question" }),
      record("assistant.turn_start", { turnId }),
      record("assistant.message", { turnId, originatingMessageId: messageId, content: "Answer" }),
      record("assistant.turn_end", { turnId }),
    ];
    return { records, requestId, messageId };
  };
  const encode = (records: object[]) =>
    Buffer.from(records.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const reply = completedTurn();
  for (const turns of [2, 20]) {
    const chatId = randomUUID();
    const sdkSessionId = randomUUID();
    const { files, stored } = memoryFiles();
    const history = Array.from({ length: turns }, completedTurn);
    const priorRecords = history.flatMap((turn) => turn.records);
    // Align the fixture so stored files read for verification do not overlap the old prefix.
    const prefix = Buffer.alloc(turns * MEMBER_WORKER_CHUNK_BYTES, 10);
    encode(priorRecords).copy(prefix);
    const publish = (
      log: Buffer,
      committed?: StoredSdkJournal,
      verify?: Parameters<typeof publishSdkJournalSnapshot>[0]["verify"],
    ) => {
      const leaseId = randomUUID();
      const sources = { "events.jsonl": log, "workspace.yaml": workspace };
      return publishSdkJournalSnapshot({
        files,
        lease: {
          leaseId,
          profileId: "member",
          chatId,
          lifecycleRevision: randomUUID(),
          bootGeneration: randomUUID(),
          workspaceId: randomUUID(),
          jobId: randomUUID(),
          expected: committed ?? null,
        },
        manifest: {
          leaseId,
          sdkSessionId,
          files: Object.entries(sources).map(([name, data]) => ({
            name,
            bytes: data.length,
            sha256: createHash("sha256").update(data).digest("hex"),
          })),
        },
        committed,
        verify,
        source: {
          assertCurrent,
          async read(name, offset, limit) {
            const raw = sources[name];
            const data = raw.subarray(offset, offset + limit);
            return { data, totalBytes: raw.length, eof: offset + data.length === raw.length };
          },
        },
        maxFileBytes: MEMBER_WORKER_CHUNK_BYTES,
        async commit(_next, acknowledge) {
          acknowledge();
        },
        retainForRecovery: (_generation, error) => assert.fail(String(error)),
      });
    };
    const prior = await publish(prefix);
    const imported = new Map<string, SdkJournalImportedMessage>();
    for (const { records, messageId } of history) {
      imported.set(records[0]!.id, { role: "user", native: true, id: messageId });
      imported.set(records[2]!.id, { role: "assistant", native: true, id: records[2]!.id });
    }
    const checkpoint = await projectSdkJournal(
      chatId,
      priorRecords.map((event) => ({ event })),
      imported,
    );
    let verifying = false;
    let verifiedBytes = 0;
    const read = files.read;
    files.read = async (name) => {
      const data = await read(name);
      if (verifying) {
        verifiedBytes += data.length;
      }
      return data;
    };
    // The SDK can close or compact the session before the next saved prompt.
    const tail = encode([
      ...[
        "session.shutdown",
        "session.resume",
        "session.model_change",
        "session.compaction_start",
        "session.compaction_complete",
        "hook.start",
        "hook.end",
      ].map((type) => ({ id: randomUUID(), type, data: {} })),
      ...reply.records,
    ]);
    const next = await publish(
      Buffer.concat([prefix, tail]),
      prior,
      async (_full, readAppend, { bytes }) => {
        assert.ok(readAppend);
        assert.equal(bytes.journal_bytes, prefix.length + tail.length + workspace.length);
        assert.equal(bytes.written_bytes, bytes.journal_bytes);
        verifying = true;
        const result = await projectSdkJournalReplyAppend(
          chatId,
          readAppend(),
          checkpoint,
          reply.requestId,
        );
        verifying = false;
        assert.ok("projection" in result);
        assert.deepEqual(
          result.projection.messages.map(({ text }) => text),
          ["Question", "Answer"],
        );
        assert.equal(verifiedBytes, tail.length);
        return undefined;
      },
    );
    const rewritten = Buffer.concat([prefix, tail, tail]);
    rewritten[0] = rewritten[0]! ^ 1;
    await assert.rejects(
      publish(rewritten, next, async (_full, readAppend, { appendUnavailable, bytes }) => {
        assert.equal(readAppend, undefined);
        assert.equal(appendUnavailable, "prefix_changed");
        assert.equal(bytes.journal_bytes, rewritten.length + workspace.length);
        assert.equal(bytes.written_bytes, bytes.journal_bytes + rewritten.length);
        throw new Error("Rewritten fixture not committed.");
      }),
      /Rewritten fixture not committed/u,
    );

    const historicalReply = {
      ...reply.records[2],
      id: randomUUID(),
      data: {
        turnId: randomUUID(),
        originatingMessageId: history[0]!.messageId,
        content: "Edit an older answer",
      },
    };
    await assert.rejects(
      publish(
        Buffer.concat([prefix, tail, encode([historicalReply])]),
        next,
        async (full, readAppend) => {
          assert.ok(readAppend);
          assert.deepEqual(
            await projectSdkJournalReplyAppend(chatId, readAppend(), checkpoint, reply.requestId),
            { reason: "suffix_prior_user_reference" },
          );
          const projected = await projectSdkJournal(chatId, full);
          assert.match(projected.messages[1]!.text, /Edit an older answer/u);
          throw new Error("Historical reply changed.");
        },
      ),
      /Historical reply changed/u,
    );
    const sync = files.sync;
    files.sync = async (names) => {
      const stagedPrefix = names.find((name) => name.endsWith("/events.jsonl/0"));
      assert.ok(stagedPrefix);
      stored.get(stagedPrefix)!.fill(0);
      await sync(names);
    };
    await assert.rejects(
      publish(
        Buffer.concat([prefix, tail, encode([historicalReply])]),
        next,
        async (_full, readAppend) => {
          assert.ok(readAppend);
          for await (const _ of readAppend()) {
            // Exhaust the iterator to reach the stored-prefix check.
          }
          assert.fail("A changed staged prefix must never reach projection.");
        },
      ),
      /Stored file bytes did not match the write/u,
    );
    assert.ok([...stored.keys()].some((name) => name.includes(next.generation)));
  }
});

test("a generation stored one worker chunk per file still reads back", async () => {
  const { stored, files } = memoryFiles();
  const chatId = randomUUID();
  const journal: StoredSdkJournal = {
    generation: randomUUID(),
    sdkSessionId: randomUUID(),
    files: manifestFiles,
  };
  const directory = `${chatSdkJournalDirectory(chatId)}/${journal.generation}/events.jsonl`;
  for (let index = 0; index * MEMBER_WORKER_CHUNK_BYTES < events.length; index++) {
    const start = index * MEMBER_WORKER_CHUNK_BYTES;
    stored.set(`${directory}/${index}`, events.subarray(start, start + MEMBER_WORKER_CHUNK_BYTES));
  }
  const read = openCommittedSdkJournal({ chatId, journal, files });
  assert.deepEqual(await readAll(read, events.length), events);
});

test("stored journal chunks stay within the per-file limit in whole worker chunks", () => {
  assert.equal(sdkJournalStoredChunkBytes(null), SDK_JOURNAL_STORED_CHUNK_BYTES);
  assert.equal(sdkJournalStoredChunkBytes(64_000), MEMBER_WORKER_CHUNK_BYTES);
  assert.equal(
    sdkJournalStoredChunkBytes(3 * MEMBER_WORKER_CHUNK_BYTES + 1),
    3 * MEMBER_WORKER_CHUNK_BYTES,
  );
  assert.equal(
    sdkJournalStoredChunkBytes(10 * SDK_JOURNAL_STORED_CHUNK_BYTES),
    SDK_JOURNAL_STORED_CHUNK_BYTES,
  );
});

test("publishing a large journal to real files never fsyncs on the event loop", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "sdk-journal-fsync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = await createAuthorizedUserFiles({
    usersRoot: await root(directory),
    profileId: "member",
    assertCurrent,
    maxBytes: null,
  });
  const chatId = randomUUID();
  const leaseId = randomUUID();
  const fsyncSync = t.mock.method(fs, "fsyncSync");
  let worstLoopGapMs = 0;
  let last = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    worstLoopGapMs = Math.max(worstLoopGapMs, now - last);
    last = now;
  }, 1);
  let journal: StoredSdkJournal;
  try {
    journal = await publishSdkJournalSnapshot({
      files,
      lease: {
        leaseId,
        profileId: "member",
        chatId,
        lifecycleRevision: randomUUID(),
        bootGeneration: randomUUID(),
        workspaceId: randomUUID(),
        jobId: randomUUID(),
        expected: null,
      },
      manifest: { leaseId, sdkSessionId: randomUUID(), files: manifestFiles },
      source: {
        assertCurrent,
        async read(name, offset, limit) {
          const raw = name === "events.jsonl" ? events : workspace;
          const data = raw.subarray(offset, offset + limit);
          return { data, totalBytes: raw.length, eof: offset + data.length === raw.length };
        },
      },
      async commit(_next, acknowledge) {
        acknowledge();
      },
      maxFileBytes: null,
      retainForRecovery: (_generation, error) => assert.fail(String(error)),
    });
  } finally {
    clearInterval(ticker);
  }
  assert.equal(fsyncSync.mock.callCount(), 0);
  assert.ok(worstLoopGapMs < 250, `event loop stalled for ${worstLoopGapMs} ms`);
  const read = openCommittedSdkJournal({ chatId, journal, files });
  assert.deepEqual(await readAll(read, events.length), events);
});
