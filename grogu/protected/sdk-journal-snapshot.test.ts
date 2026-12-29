import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  MEMBER_WORKER_CHUNK_BYTES,
  NATIVE_JOURNAL_RESTORE_CHUNK_BYTES,
} from "./member-worker-contract.js";
import {
  assertSdkJournalPublication,
  bindSdkJournalWorkerTransfer,
  parseSdkJournalSnapshot,
  stageSdkJournalSnapshotFile,
} from "./sdk-journal-snapshot.js";

test("publication cannot reuse a lease after a boot, workspace, job, or generation change", () => {
  const committed = { generation: randomUUID(), sdkSessionId: randomUUID() };
  const lease = {
    leaseId: randomUUID(),
    profileId: "member",
    chatId: randomUUID(),
    lifecycleRevision: randomUUID(),
    bootGeneration: randomUUID(),
    workspaceId: randomUUID(),
    jobId: randomUUID(),
    expected: committed,
  };
  const current = { ...lease, committed };
  assert.doesNotThrow(() => assertSdkJournalPublication(lease, current));
  for (const patch of [
    { profileId: "other-member" },
    { chatId: randomUUID() },
    { lifecycleRevision: randomUUID() },
    { bootGeneration: randomUUID() },
    { workspaceId: randomUUID() },
    { jobId: randomUUID() },
    { committed: { ...committed, generation: randomUUID() } },
  ]) {
    assert.throws(
      () => assertSdkJournalPublication(lease, { ...current, ...patch }),
      /no longer current/u,
    );
  }
});

test("worker journal restore advances only after the exact chunk acknowledgement", async () => {
  const payload = Buffer.alloc(NATIVE_JOURNAL_RESTORE_CHUNK_BYTES + 1, 0x61);
  const file = {
    name: "events.jsonl" as const,
    bytes: payload.length,
    sha256: createHash("sha256").update(payload).digest("hex"),
  };
  const signal = new AbortController().signal;
  const received: number[] = [];
  const attempt = (badAck: boolean) => {
    const lease = { workspaceId: randomUUID(), jobId: randomUUID(), leaseId: randomUUID() };
    return bindSdkJournalWorkerTransfer({
      ...lease,
      signal,
      assertCurrent() {},
      async exchange(request, assertCurrent) {
        assertCurrent();
        assert.equal(request.op, "native.journal.restore");
        assert.equal(request.workspaceId, lease.workspaceId);
        assert.equal(request.jobId, lease.jobId);
        assert.equal(request.leaseId, lease.leaseId);
        const bytes = Buffer.from(request.chunk.data, "base64");
        received.push(request.offset);
        assert.deepEqual(bytes, payload.subarray(request.offset, request.offset + bytes.length));
        return {
          version: request.version,
          op: request.op,
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          jobId: request.jobId,
          nextOffset: badAck ? request.offset : request.offset + bytes.length,
          complete: request.chunk.eof,
        };
      },
    });
  };
  const read = async (_name: string, offset: number, limit: number) => {
    assert.ok(limit <= MEMBER_WORKER_CHUNK_BYTES);
    return {
      data: payload.subarray(offset, offset + limit),
      totalBytes: payload.length,
      eof: offset + limit === payload.length,
    };
  };
  await assert.rejects(attempt(true).restore([file], read), /invalid operation result/u);
  assert.deepEqual(received, [0]);
  await attempt(false).restore([file], read);
  assert.deepEqual(received, [0, 0, NATIVE_JOURNAL_RESTORE_CHUNK_BYTES]);
  await assert.rejects(
    attempt(false).restore([{ ...file, sha256: "b".repeat(64) }], read),
    /checksum/u,
  );
  assert.deepEqual(received, [0, 0, NATIVE_JOURNAL_RESTORE_CHUNK_BYTES, 0]);
});

test("admits only the settled journal files for its lease and session", () => {
  const admission = { leaseId: randomUUID(), sdkSessionId: randomUUID() };
  const events = { name: "events.jsonl", bytes: 15, sha256: "a".repeat(64) };
  const workspace = { ...events, name: "workspace.yaml" };
  const manifest = { ...admission, files: [events, workspace] };
  assert.deepEqual(parseSdkJournalSnapshot(manifest, admission), manifest);
  for (const invalid of [
    { ...manifest, files: [events, events] },
    { ...manifest, files: [events, { ...workspace, name: "../credentials.json" }] },
    { ...manifest, sdkSessionId: randomUUID() },
    { ...manifest, leaseId: randomUUID() },
  ]) {
    assert.throws(() => parseSdkJournalSnapshot(invalid, admission), /does not match/u);
  }
});

test("stages bounded bytes and refuses changed or revoked snapshot transfers", async () => {
  const payload = Buffer.alloc(MEMBER_WORKER_CHUNK_BYTES + 1, 0x61);
  const file = {
    name: "events.jsonl" as const,
    bytes: payload.byteLength,
    sha256: createHash("sha256").update(payload).digest("hex"),
  };
  const staged: Uint8Array[] = [];
  const write = async (data: Uint8Array) => {
    staged.push(data);
  };
  let revoked = false;
  let reads = 0;
  const source = {
    assertCurrent() {
      assert.equal(revoked, false, "revoked lease");
    },
    async read(name: string, offset: number, limit: number) {
      assert.equal(name, file.name);
      assert.ok(limit <= MEMBER_WORKER_CHUNK_BYTES);
      reads++;
      return {
        data: payload.subarray(offset, offset + limit),
        totalBytes: payload.byteLength,
        eof: offset + limit === payload.byteLength,
      };
    },
  };
  await stageSdkJournalSnapshotFile(file, source, write);
  assert.equal(reads, 2);
  assert.deepEqual(Buffer.concat(staged), payload);
  await assert.rejects(
    stageSdkJournalSnapshotFile({ ...file, sha256: "b".repeat(64) }, source, write),
    /checksum/u,
  );
  await assert.rejects(
    stageSdkJournalSnapshotFile(
      file,
      {
        ...source,
        async read(...args: Parameters<typeof source.read>) {
          const chunk = await source.read(...args);
          revoked = true;
          return chunk;
        },
      },
      async () => assert.fail("Revoked bytes must not reach staging."),
    ),
    /revoked lease/u,
  );
});
