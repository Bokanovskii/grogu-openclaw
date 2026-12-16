import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { chatSdkJournalDirectory } from "./chat-files.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import type { StoredSdkJournal } from "./sdk-journal-snapshot.js";
import {
  openCommittedSdkJournal,
  publishSdkJournalSnapshot,
  SDK_JOURNAL_STORED_CHUNK_BYTES,
  sdkJournalStoredChunkBytes,
} from "./sdk-journal-storage.js";

const assertCurrent = () => {};

function memoryFiles() {
  const stored = new Map<string, Buffer>();
  return {
    stored,
    files: {
      assertCurrent,
      async create(name: string, data: string | Buffer) {
        assert.equal(stored.has(name), false);
        stored.set(name, Buffer.from(data));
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
