import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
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
      async read(name: string) {
        const data = stored.get(name);
        assert.ok(data, `missing ${name}`);
        return data;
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
