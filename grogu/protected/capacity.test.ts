import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ProtectedAutomationDraft } from "../../packages/gateway-protocol/src/protected.js";
import { loadSubagentRunsForChildSessionFromSqlite } from "../../src/agents/subagents/registry/subagent-registry.store.sqlite.js";
import { createSessionEntryWithTranscript } from "../../src/config/sessions/session-accessor.js";
import { hasTranscriptArchiveInDatabase } from "../../src/config/sessions/session-accessor.sqlite-archive-read.js";
import { readSessionEntryReadOnlyInWorker } from "../../src/config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../../src/config/sessions/types.js";
import {
  createAuthorizedUserFiles,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../src/state/openclaw-agent-db-readonly.js";
import { withOpenClawStateDatabaseReadOnly } from "../../src/state/openclaw-state-db-readonly.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { createProtectedAgentCatalog } from "./agents.js";
import {
  createStorageAdmission,
  measureProtectedStorage,
  storageEntryOverheadBytes,
} from "./capacity.js";
import { createProtectedChats } from "./chats.js";
import { createMemberMemoryFiles } from "./memory-files.js";
import type { StoredSdkJournal } from "./sdk-journal-snapshot.js";
import { publishSdkJournalSnapshot } from "./sdk-journal-storage.js";
import { acquireProtectedStateOwner } from "./state-owner.js";

void test("retained member memory counts against global and owner storage without chats", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    assertCurrent: () => {},
    maxBytes: 16_384,
    encryption,
  });
  const ciphertextBytes = files.storedSize(1_000);
  try {
    await files.write("member-memory/memory/note.md", "x".repeat(1_000));
  } finally {
    files.dispose();
  }
  const options = {
    stateDir,
    usersRoot,
    encryption,
    maxFileBytes: 16_384,
    limits: { userBytes: 20_000, globalBytes: 100_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  };
  const firstUsage = await measureProtectedStorage(options, "first", () => {}, true);
  const secondUsage = await measureProtectedStorage(options, "second", () => {}, true);
  const secondOnly = await measureProtectedStorage(options, "second", () => {}, false);
  assert.equal(firstUsage.personalBytes, ciphertextBytes + 3 * storageEntryOverheadBytes);
  assert.equal(firstUsage.globalBytes, firstUsage.personalBytes);
  assert.equal(secondUsage.globalBytes, firstUsage.globalBytes);
  assert.equal(secondUsage.personalBytes, 0);
  assert.equal(secondOnly.globalBytes, 0);

  const admit = createStorageAdmission(options);
  const second = await admit("second", () => {}, "stored-data");
  const first = await admit("first", () => {}, "stored-data");
  const owned = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    assertCurrent: () => {},
    maxBytes: 16_384,
    encryption,
  });
  const deletion = await admit("first", () => {}, "delete");
  try {
    assert.throws(() => first.charge(8_000), { code: "quota_exceeded" });
    assert.equal(
      await deletion
        .files(owned)
        .removeFileIfBytesMatch(
          "member-memory/memory/note.md",
          Buffer.from("x".repeat(1_000)),
          async () => {},
        ),
      true,
    );
    first.charge(8_000);
    second.charge(8_000);
  } finally {
    deletion.release();
    owned.dispose();
    first.release();
    second.release();
  }
});

void test("deleting an unchanged memory note preserves the prepared quota for the next send", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    assertCurrent: () => {},
    maxBytes: 1024,
  });
  t.after(() => files.dispose());
  const name = "member-memory/memory/note.md";
  const note = Buffer.from("Memory to delete.");
  await files.write(name, note);
  let background = Promise.resolve();
  let measurements = 0;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 16 * 1024 * 1024, globalBytes: 32 * 1024 * 1024, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        measurements++;
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
    idleMeasurement: {
      assertCurrent() {},
      track(work) {
        background = work;
      },
    },
  });
  admit.prepareIdleMeasurement("first");
  await background;
  assert.equal(measurements, 1);

  const deletion = await admit("first", () => {}, "delete-memory");
  try {
    assert.equal(deletion.scanReason, undefined);
    assert.equal(
      await deletion.files(files).removeFileIfBytesMatch(name, note, async () => {}),
      true,
    );
  } finally {
    deletion.release();
  }
  try {
    const next = await admit("first", () => {}, "turn");
    try {
      assert.equal(next.scanReason, undefined);
      assert.equal(measurements, 1);
      await assert.rejects(files.read(name), { code: "not-found" });
    } finally {
      next.release();
    }
  } finally {
    await background;
  }
});

void test("concurrent encrypted memory updates preserve both writes and enforce file limits", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    assertCurrent: () => {},
    maxBytes: 1024,
    encryption,
  });
  t.after(() => files.dispose());
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    encryption,
    maxFileBytes: 1024,
    limits: { userBytes: 50_000, globalBytes: 100_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "stored-data"),
    admit("first", () => {}, "stored-data"),
  ]);
  const otherFiles = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "second",
    assertCurrent: () => {},
    maxBytes: 1024,
    encryption,
  });
  t.after(() => otherFiles.dispose());
  const other = await admit("second", () => {}, "stored-data");
  const name = "member-memory/memory/note.md";
  try {
    const firstMemory = createMemberMemoryFiles(first.files(files));
    const secondMemory = createMemberMemoryFiles(second.files(files));
    const otherMemory = createMemberMemoryFiles(other.files(otherFiles));
    await Promise.all([
      firstMemory.append("memory/note.md", "first\n"),
      secondMemory.append("memory/note.md", "second\n"),
    ]);
    assert.deepEqual(await firstMemory.list("memory"), ["note.md"]);
    assert.equal(await secondMemory.read("memory/note.md"), "first\nsecond\n");
    assert.deepEqual(await otherMemory.list("memory"), []);
    assert.equal(await otherMemory.read("memory/note.md"), undefined);
    await assert.rejects(firstMemory.read("../chats/private.md"), { code: "invalid-path" });
    await assert.rejects(firstMemory.append("../chats/private.md", "x"), {
      code: "invalid-path",
    });
    assert.equal(await files.readText(name), "first\nsecond\n");
    const stored = await readFile(
      path.join(stateDir, createHash("sha256").update("first").digest("hex"), name),
    );
    assert.equal(stored.includes(Buffer.from("first\nsecond\n")), false);
    await assert.rejects(firstMemory.append("memory/note.md", "x".repeat(1025)), {
      code: "file_too_large",
    });
    assert.equal(await files.readText(name), "first\nsecond\n");
    const removable = first.files(files);
    assert.equal(
      await removable.removeFileIfBytesMatch(name, Buffer.from("first\n"), async () => {}),
      false,
    );
    assert.equal(
      await removable.removeFileIfBytesMatch(name, Buffer.from("first\nsecond\n"), async () => {}),
      true,
    );
    assert.equal(await secondMemory.read("memory/note.md"), undefined);
    first.release();
    await assert.rejects(firstMemory.read("memory/note.md"), /Storage admission is closed/);
    await assert.rejects(firstMemory.append("memory/note.md", "x"), /Storage admission is closed/);
  } finally {
    first.release();
    second.release();
    other.release();
  }
});

void test("concurrent members share storage quota without blocking each other", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 49_152, globalBytes: 65_536, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("second", () => {}, "turn"),
  ]);
  try {
    first.charge(16_384);
    second.charge(16_384);
    await assert.rejects(
      admit("third", () => {}, "create"),
      { code: "quota_exceeded" },
    );
    assert.throws(() => first.charge(1), { code: "quota_exceeded" });
  } finally {
    first.release();
    second.release();
  }
  const next = await admit("third", () => {}, "create");
  next.release();
  const [sameFirst, sameSecond] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("first", () => {}, "turn"),
  ]);
  try {
    sameFirst.charge(16_384);
    assert.throws(() => sameSecond.charge(1), { code: "quota_exceeded" });
  } finally {
    sameFirst.release();
    sameSecond.release();
  }
});

void test("storage admission reports how long it queued and measured", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const admit = createStorageAdmission({
    stateDir,
    usersRoot: await root(stateDir),
    maxFileBytes: 1024,
    limits: { userBytes: 49_152, globalBytes: 65_536, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("second", () => {}, "turn"),
  ]);
  try {
    assert.ok(first.scanMs > 0);
    // The second admission waited for the first to finish measuring, then reused its ledger.
    assert.ok(second.queueMs >= first.scanMs);
    assert.equal(second.scanMs, 0);
  } finally {
    first.release();
    second.release();
  }
});

void test("idle measurement removes the scan from later admissions without bypassing disk or quota", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-idle-capacity-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const profiles = ["first", "second"];
  const entries = Array.from({ length: 16 }, (_, index) => ({
    profileId: profiles[index % 2]!,
    id: randomUUID(),
    sessionKey: `key-${index}`,
    updatedAt: index,
    transient: false,
  }));
  const limits = { userBytes: 16 * 1024 * 1024, globalBytes: 32 * 1024 * 1024, freeFloorBytes: 1 };
  let background = Promise.resolve();
  let reads = 0;
  const stored = { profileId: "first", id: "retired", bytes: 9 * 1024 * 1024 };
  let remainingStoredBytes = stored.bytes;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot: await root(stateDir),
    maxFileBytes: 1024,
    limits,
    chats: {
      capacityEntries: async () => entries,
      transcriptBytes: async () => {
        reads++;
        return 1024;
      },
    },
    async storedDataUsage() {
      return [{ ...stored, bytes: remainingStoredBytes }];
    },
    idleMeasurement: {
      assertCurrent: () => {},
      track: (work) => {
        background = work;
      },
    },
  });
  const turn = () => admit("first", () => {}, "turn");
  const first = await turn();
  assert.ok(first.scanMs > 0);
  assert.equal(first.scanReason, "unprepared");
  first.release();
  await background;
  assert.equal(reads, 2 * entries.length);
  const nearQuotaTurn = await turn();
  try {
    assert.equal(nearQuotaTurn.scanMs, 0);
    assert.equal(reads, 2 * entries.length);
    assert.throws(() => nearQuotaTurn.charge(7 * 1024 * 1024), { code: "quota_exceeded" });
  } finally {
    nearQuotaTurn.release();
    await background;
  }
  const readsAfterNearQuotaTurn = reads;
  remainingStoredBytes = 1024;
  const retirement = { removed: stored, retained: { ...stored, bytes: remainingStoredBytes } };
  admit.retiredStoredData([retirement, retirement]);
  const next = await turn();
  assert.equal(next.scanMs, 0);
  assert.equal(next.scanReason, undefined);
  assert.equal(reads, readsAfterNearQuotaTurn);
  t.diagnostic(
    `16-chat fixture: cold scan ${first.scanMs.toFixed(2)} ms; prepared scan ${next.scanMs.toFixed(2)} ms; prepared queue ${next.queueMs.toFixed(2)} ms`,
  );
  next.release();
  await background;
  admit.retiredStoredData([]);
  const automation = await admit("first", () => {}, "automation");
  assert.equal(automation.scanMs, 0);
  automation.chargeAutomationCreate(128);
  automation.settleAutomationCreate(128, true, "new-automation");
  const readsBeforeAutomationSettlement = reads;
  automation.release();
  const afterAutomation = await turn();
  assert.equal(afterAutomation.scanMs, 0);
  assert.equal(reads, readsBeforeAutomationSettlement);
  afterAutomation.release();
  await background;
  const nearLimit = await admit("first", () => {}, "automation", 1024);
  assert.equal(nearLimit.scanReason, undefined);
  assert.throws(() => nearLimit.chargeAutomationCreate(1), { code: "quota_exceeded" });
  nearLimit.release();
  await background;
  limits.freeFloorBytes = Number.MAX_SAFE_INTEGER;
  await assert.rejects(turn(), { code: "storage_full" });
  limits.freeFloorBytes = 1;
});

void test("a saved empty chat can send while its background storage refresh is held", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-empty-chat-capacity-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir);
  const usersRoot = await root(usersDir);
  const chats = createProtectedChats({
    stateDir,
    maxChatsPerUser: 10,
    agentCatalog: createProtectedAgentCatalog(),
    usersRoot,
    maxFileBytes: 1024,
  });
  const authority = { profileId: randomUUID(), assertCurrent() {} };
  const refresh = Promise.withResolvers<void>();
  const refreshStarted = Promise.withResolvers<void>();
  let background = Promise.resolve();
  let scans = 0;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 16 * 1024 * 1024, globalBytes: 32 * 1024 * 1024, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        if (++scans === 2) {
          refreshStarted.resolve();
          await refresh.promise;
        }
        return chats.capacityEntries();
      },
      transcriptBytes: chats.transcriptBytes,
    },
    idleMeasurement: {
      assertCurrent() {},
      track: (work) => {
        background = work;
      },
    },
  });
  const creation = await admit(authority.profileId, authority.assertCurrent, "create-empty");
  try {
    try {
      let reservedHeaderBytes = 0;
      const chat = await chats.create(authority, "Empty chat", undefined, {
        reserveTranscriptHeader(bytes) {
          creation.chargeEmptyChatTranscript(bytes);
          reservedHeaderBytes = bytes;
        },
      });
      const { sessionKey } = chats.scope(authority, chat.id);
      creation.recordCreatedChat(chat.id, sessionKey);
      assert.ok(reservedHeaderBytes > 0);
      assert.equal(await chats.transcriptBytes(chat.id, sessionKey), reservedHeaderBytes);
    } finally {
      creation.release();
    }
    await refreshStarted.promise;
    admit.prepareIdleMeasurement(authority.profileId);
    const turn = await admit(authority.profileId, authority.assertCurrent, "turn");
    try {
      assert.equal(turn.scanReason, undefined);
      assert.equal(scans, 2);
    } finally {
      turn.release();
    }
  } finally {
    refresh.resolve();
    await background;
  }
});

void test("startup and Alcove open prepare storage before the first and later resumed turns", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-idle-refresh-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let background = Promise.resolve();
  let reads = 0;
  let now = 0;
  const measurementStarted = Promise.withResolvers<void>();
  const measuredBytes = Promise.withResolvers<number>();
  const userBytes = 16 * 1024 * 1024;
  t.mock.method(performance, "now", () => now);
  const admit = createStorageAdmission({
    stateDir,
    usersRoot: await root(stateDir),
    maxFileBytes: 1024,
    limits: { userBytes, globalBytes: 32 * 1024 * 1024, freeFloorBytes: 1 },
    chats: {
      capacityEntries: async () => [
        { profileId: "member", id: "chat", sessionKey: "key", updatedAt: 0, transient: false },
      ],
      transcriptBytes: async () => {
        reads++;
        measurementStarted.resolve();
        return measuredBytes.promise;
      },
    },
    idleMeasurement: { assertCurrent: () => {}, track: (work) => (background = work) },
  });
  const startup = admit.initializeMeasurement();
  await measurementStarted.promise;
  const charge = 64 * 1024;
  let limit = userBytes;
  let checkedLimit = false;
  const send = (async () => {
    const measurement = admit.waitForStartupMeasurement();
    if (measurement) {
      await measurement;
    }
    checkedLimit = true;
    return admit("member", () => {}, "turn", limit);
  })();
  assert.equal(checkedLimit, false, "the Send has not read quota while storage is warming");
  limit -= charge;
  measuredBytes.resolve(userBytes - 2 * charge);
  const [first] = await Promise.all([send, startup]);
  try {
    assert.equal(first.scanReason, undefined);
    assert.equal(reads, 1, "the racing Send used the startup measurement");
    assert.throws(() => first.charge(charge), { code: "quota_exceeded" });
  } finally {
    first.release();
    await background;
  }
  const prepared = reads;
  admit.prepareIdleMeasurement("member");
  await background;
  assert.equal(reads, prepared, "a fresh measurement is reused");
  now += 4.5 * 60_000;
  admit.prepareIdleMeasurement("member");
  admit.prepareIdleMeasurement("member");
  await background;
  await background;
  assert.equal(reads, prepared + 1, "a burst of reads during a refresh scans once");
  now += 6 * 60_000;
  const turn = await admit("member", () => {}, "turn");
  assert.equal(reads, prepared + 1, "age alone did not trigger a Send-time scan");
  turn.release();
  await background;
});

void test("a metered storage write and follow-up can run while an idle refresh is blocked", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-idle-followup-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "member",
    assertCurrent() {},
    maxBytes: 1024,
  });
  t.after(() => files.dispose());
  const refreshStarted = Promise.withResolvers<void>();
  const refreshCanFinish = Promise.withResolvers<void>();
  let background = Promise.resolve();
  let scans = 0;
  let storedBytes = 0;
  let receiptBytes = 0;
  const MiB = 1024 * 1024;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 16 * MiB, globalBytes: 32 * MiB, freeFloorBytes: 1 },
    chats: { capacityEntries: async () => [], transcriptBytes: async () => 0 },
    async storedDataUsage() {
      const entries = [
        { profileId: "member", id: "stored", bytes: storedBytes },
        ...(receiptBytes ? [{ profileId: "member", id: "receipt", bytes: receiptBytes }] : []),
      ];
      if (++scans === 2) {
        refreshStarted.resolve();
        await refreshCanFinish.promise;
      }
      return entries;
    },
    idleMeasurement: { assertCurrent: () => {}, track: (work) => (background = work) },
  });
  const first = await admit("member", () => {}, "first-turn");
  first.charge(7 * MiB);
  storedBytes += 7 * MiB;
  first.release();
  await refreshStarted.promise;
  let next: ReturnType<typeof admit> | undefined;
  try {
    const metered = await admit("member", () => {}, "artifact");
    try {
      assert.equal(metered.scanMs, 0);
      const reservation = metered.reserveStoredData(MiB / 4);
      receiptBytes = MiB / 4;
      reservation.settle({
        created: true,
        entries: [{ profileId: "member", id: "receipt", bytes: receiptBytes }],
      });
      const journal = metered.files(files);
      await journal.create("chats/chat/journal/retired/chunk", "old journal bytes");
      await journal.remove("chats/chat/journal/retired");
    } finally {
      metered.release();
    }
    next = admit("member", () => {}, "turn");
    const result = await Promise.race([
      next,
      new Promise<"blocked">((resolve) => {
        setImmediate(resolve, "blocked");
      }),
    ]);
    assert.notEqual(result, "blocked");
    const followUp = await next;
    assert.equal(followUp.scanMs, 0);
    followUp.charge(7 * MiB);
    storedBytes += 7 * MiB;
    followUp.release();

    // The refresh read before the follow-up charged its bytes, so it cannot replace that ledger.
    refreshCanFinish.resolve();
    await background;
    const exact = await admit("member", () => {}, "turn");
    try {
      assert.throws(() => exact.charge(3 * MiB), { code: "quota_exceeded" });
    } finally {
      exact.release();
    }
  } finally {
    refreshCanFinish.resolve();
    (await next)?.release();
    await background;
  }
});

void test("Main replaces journal generations without accumulating quota while refresh is held", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-journal-quota-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const assertCurrent = () => {};
  const profileId = "member";
  const chatId = randomUUID();
  const sdkSessionId = randomUUID();
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId,
    assertCurrent,
    maxBytes: null,
  });
  t.after(() => files.dispose());
  const journal = {
    "events.jsonl": Buffer.from(`${JSON.stringify({ padding: "a".repeat(100_000) })}\n`),
    "workspace.yaml": Buffer.from("fixture: true\n"),
  };
  let current: StoredSdkJournal | null = null;
  const publish = async (target: AuthorizedUserFiles, badChecksum = false, reply?: string) => {
    const leaseId = randomUUID();
    if (reply !== undefined) {
      journal["events.jsonl"] = Buffer.concat([
        journal["events.jsonl"],
        Buffer.from(`${JSON.stringify({ reply })}\n`),
      ]);
    }
    return publishSdkJournalSnapshot({
      files: target,
      committed: current ?? undefined,
      maxFileBytes: null,
      lease: {
        leaseId,
        profileId,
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
        files: (["events.jsonl", "workspace.yaml"] as const).map((name) => ({
          name,
          bytes: journal[name].length,
          sha256:
            badChecksum && name === "events.jsonl"
              ? "0".repeat(64)
              : createHash("sha256").update(journal[name]).digest("hex"),
        })),
      },
      source: {
        assertCurrent,
        async read(name, offset, limit) {
          const raw = journal[name];
          const data = raw.subarray(offset, offset + limit);
          return { data, totalBytes: raw.length, eof: offset + data.length === raw.length };
        },
      },
      verify:
        reply === undefined
          ? undefined
          : async (_records, readAppend) => {
              assert.ok(
                readAppend,
                "metering must preserve the staged prefix verification receipt",
              );
              const events: unknown[] = [];
              for await (const { event } of readAppend()) {
                events.push(event);
              }
              assert.deepEqual(events, [{ reply }]);
              return undefined;
            },
      async commit(next, acknowledge) {
        current = next;
        acknowledge();
      },
      retainForRecovery: (_generation, error) => assert.fail(String(error)),
    });
  };
  await publish(files);
  let scans = 0;
  let background = Promise.resolve();
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: null,
    limits: { userBytes: 360_000, globalBytes: 360_000, freeFloorBytes: 1 },
    chats: {
      capacityEntries: async () => {
        scans++;
        return [{ profileId, id: chatId, sessionKey: "key", updatedAt: 0, transient: false }];
      },
      transcriptBytes: async () => 0,
    },
    idleMeasurement: { assertCurrent, track: (work) => (background = work) },
  });
  await admit.initializeMeasurement();
  const held = await admit("other", assertCurrent, "turn");
  try {
    for (const [index, badChecksum] of [false, true, false, false].entries()) {
      const turn = await admit(profileId, assertCurrent, "turn");
      try {
        if (badChecksum) {
          await assert.rejects(publish(turn.files(files), true), /checksum did not match/u);
        } else {
          await publish(turn.files(files), false, `reply ${index}`);
        }
      } finally {
        turn.release();
      }
    }
    assert.equal((await files.list(`chats/${chatId}/sdk-journal`)).length, 1);
    assert.equal(scans, 1);
  } finally {
    held.release();
    await background;
  }
});

void test("cleaned-up uploads do not carry stale shared charges into a new burst", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-quota-upload-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const refreshStarted = Promise.withResolvers<void>();
  const refreshCanFinish = Promise.withResolvers<void>();
  let background = Promise.resolve();
  let scans = 0;
  let chatExists = true;
  const MiB = 1024 * 1024;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: null,
    limits: { userBytes: 16 * MiB, globalBytes: 16 * MiB, freeFloorBytes: 1 },
    chats: {
      capacityEntries: async () =>
        chatExists
          ? [{ profileId: "owner", id: "chat", sessionKey: "key", updatedAt: 0, transient: false }]
          : [],
      transcriptBytes: async () => 9 * MiB,
    },
    async storedDataUsage() {
      if (++scans === 2) {
        refreshStarted.resolve();
        await refreshCanFinish.promise;
      }
      return [];
    },
    idleMeasurement: { assertCurrent: () => {}, track: (work) => (background = work) },
  });
  const owner = () => admit("owner", () => {}, "turn", null);
  const first = await owner();
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "owner",
    assertCurrent: () => {},
    maxBytes: null,
  });
  t.after(() => files.dispose());
  const charged = first.files(files);
  try {
    await charged.create("chats/chat/attachments/one", Buffer.alloc(7 * MiB));
    await assert.rejects(
      async () => charged.create("chats/chat/attachments/two", Buffer.alloc(2 * MiB)),
      { code: "quota_exceeded" },
    );
    await charged.removeFile("chats/chat/attachments/one");
    // The same ledger must immediately release the file charge, even if no scan has run.
    const member = await admit("member", () => {}, "turn");
    try {
      member.reserveStoredData(6 * MiB).release();
    } finally {
      member.release();
    }
  } finally {
    first.release();
  }
  await refreshStarted.promise;
  try {
    const ongoing = await owner();
    try {
      assert.equal(ongoing.scanReason, undefined);
      const other = await admit("member", () => {}, "turn");
      try {
        await files.remove("chats/chat");
        chatExists = false;
        admit.deletedChat("owner", "chat");
        const next = await admit("member", () => {}, "turn");
        try {
          const turnBytes = 16 * 1024;
          other.charge(8 * MiB - turnBytes);
          next.charge(8 * MiB - 2 * turnBytes);
          assert.throws(() => next.charge(1), { code: "quota_exceeded" });
        } finally {
          next.release();
        }
      } finally {
        other.release();
      }
    } finally {
      ongoing.release();
    }
  } finally {
    refreshCanFinish.resolve();
    await background;
  }
});

void test("a mutation during idle measurement cannot publish the old shared quota", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-idle-race-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let background = Promise.resolve();
  let reads = 0;
  let storedBytes = 0;
  let mutation: Promise<void> | undefined;
  let hostChecks = 0;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot: await root(stateDir),
    maxFileBytes: 1024,
    limits: { globalBytes: 16 * 1024 * 1024, userBytes: 16 * 1024 * 1024, freeFloorBytes: 1 },
    chats: { capacityEntries: async () => [], transcriptBytes: async () => 0 },
    async storedDataUsage() {
      if (++reads === 2) {
        setImmediate(() => {
          mutation = (async () => {
            const storage = await admit("other", () => {}, "artifact");
            try {
              const bytes = 15 * 1024 * 1024;
              const write = storage.reserveStoredData(bytes);
              storedBytes = bytes;
              write.settle({
                created: true,
                entries: [{ profileId: "other", id: "entry-0", bytes: storedBytes }],
              });
            } finally {
              storage.release();
            }
          })();
        });
      }
      const entries = Array.from({ length: 2048 }, (_, i) => ({
        profileId: "other",
        id: `entry-${i + 1}`,
        bytes: 0,
      }));
      if (storedBytes) {
        entries.push({ profileId: "other", id: "entry-0", bytes: storedBytes });
      }
      return entries;
    },
    idleMeasurement: {
      assertCurrent: () => {
        hostChecks++;
      },
      track: (work) => {
        background = work;
      },
    },
  });
  (await admit("member", () => {}, "turn")).release();
  await background;
  assert.ok(mutation, "idle receipt processing yields to waiting listener work");
  await mutation;
  await background; // Replacement scan requested during the old scan.
  assert.equal(reads, 3);
  assert.ok(hostChecks < 100, "idle measurement must not open the host lock per receipt");
  const next = await admit("member", () => {}, "turn");
  assert.equal(next.scanMs, 0);
  try {
    assert.throws(() => next.reserveStoredData(2 * 1024 * 1024), { code: "quota_exceeded" });
  } finally {
    next.release();
  }
  await background;
});

void test("per-member limits override the default and the owner is exempt", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const admit = createStorageAdmission({
    stateDir,
    usersRoot: await root(stateDir),
    maxFileBytes: 1024,
    limits: { userBytes: 32_768, globalBytes: 65_536, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const raised = await admit("member", () => {}, "turn", 49_152);
  const owner = await admit("owner", () => {}, "turn", null);
  try {
    raised.charge(32_768);
    assert.throws(() => raised.charge(1), { code: "quota_exceeded" });
    // The owner passes both the member default and the shared budget.
    owner.charge(8_192);
    owner.charge(8_192);
    await assert.rejects(
      admit("other", () => {}, "turn", 32_768),
      (error: Error) => {
        assert.equal((error as { code?: string }).code, "quota_exceeded");
        assert.match(error.message, /shared storage/u);
        return true;
      },
    );
  } finally {
    raised.release();
    owner.release();
  }
});

void test("deleted chats free quota while another member is still running", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  let present = true;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 90_000, globalBytes: 90_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return present
          ? [
              {
                profileId: "first",
                id: "one",
                sessionKey: "synthetic",
                updatedAt: 1,
                transient: false,
              },
            ]
          : [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const other = await admit("second", () => {}, "turn");
  try {
    const first = await admit("first", () => {}, "turn");
    try {
      first.chargeChatTranscript("one", 20_000);
    } finally {
      first.release();
    }
    present = false;
    admit.deletedChat("first", "one");
    other.charge(55_000);
  } finally {
    other.release();
  }
});

void test("deleting a newly created chat frees its reservation during another turn", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 70_000, globalBytes: 70_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const first = await admit("first", () => {}, "turn");
  const created = await admit("second", () => {}, "create");
  created.recordCreatedChat("new", "new-session");
  created.release();
  try {
    admit.deletedChat("second", "new");
    first.charge(25_000);
  } finally {
    first.release();
  }
});

void test("deleting a retried first chat refunds only its committed uploads", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const limit = 96 * 1024;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: limit, globalBytes: limit, freeFloorBytes: 1 },
    chats: { capacityEntries: async () => [], transcriptBytes: async () => 0 },
  });
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "member",
    maxBytes: 1024,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const held = await admit("member", () => {}, "stored-data");
  t.after(() => held.release());
  const first = await admit("member", () => {}, "first-turn");
  await first.files(files).create("chats/new/upload", "rejected");
  await files.remove("chats/new");
  first.rollbackFirstTurn();
  first.release();
  const retry = await admit("member", () => {}, "first-turn");
  await retry.files(files).create("chats/new/upload", "accepted");
  retry.recordCreatedChat("new", "new-session");
  retry.release();
  await files.remove("chats/new");
  admit.deletedChat("member", "new");
  // Both turns settled, and the chat and its upload are gone.
  held.charge(limit);
  assert.throws(() => held.charge(1), { code: "quota_exceeded" });
});

void test("deletion during the initial scan does not leave a stale charge", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 32_768, globalBytes: 32_768, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [
          { profileId: "first", id: "one", sessionKey: "one", updatedAt: 1, transient: false },
        ];
      },
      async transcriptBytes() {
        started.resolve();
        await finish.promise;
        return 0;
      },
    },
  });
  const admission = admit("second", () => {}, "create");
  await started.promise;
  admit.deletedChat("first", "one");
  finish.resolve();
  (await admission).release();
});

void test("a deletion receipt makes room for a new chat without rescanning a running turn", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  let measurements = 0;
  let transcriptBytes = 0;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 95_000, globalBytes: 95_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        measurements++;
        return [
          { profileId: "first", id: "one", sessionKey: "one", updatedAt: 1, transient: false },
          { profileId: "second", id: "two", sessionKey: "two", updatedAt: 1, transient: false },
        ];
      },
      async transcriptBytes(id) {
        return id === "one" ? transcriptBytes : 0;
      },
    },
  });
  const first = await admit("first", () => {}, "turn");
  try {
    first.charge(10_000);
    transcriptBytes = 10_000;
    admit.deletedChat("second", "two");
    const second = await admit("second", () => {}, "create");
    second.release();
    assert.equal(measurements, 1);
  } finally {
    first.release();
  }
});

void test("failed file writes do not consume another member's quota", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    maxBytes: 25_000,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 25_000,
    limits: { userBytes: 65_536, globalBytes: 65_536, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const first = await admit("first", () => {}, "turn");
  try {
    await assert.rejects(first.files(files).create("../invalid", "x".repeat(20_000)), {
      code: "invalid-path",
    });
    const second = await admit("second", () => {}, "create");
    second.release();
  } finally {
    first.release();
  }
});

void test("failed file writes do not block an already-admitted member", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    maxBytes: 25_000,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 25_000,
    limits: { userBytes: 65_536, globalBytes: 65_536, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("second", () => {}, "turn"),
  ]);
  try {
    await assert.rejects(first.files(files).create("../invalid", "x".repeat(20_000)), {
      code: "invalid-path",
    });
    second.charge(10_000);
  } finally {
    first.release();
    second.release();
  }
});

void test("file replacements charge only the retained bytes against shared quota", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    maxBytes: 25_000,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const data = "x".repeat(20_000);
  await files.create("chats/one/file.bin", data);
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 25_000,
    limits: { userBytes: 130_000, globalBytes: 130_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [
          {
            profileId: "first",
            id: "one",
            sessionKey: "synthetic",
            updatedAt: 1,
            transient: false,
          },
        ];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("second", () => {}, "turn"),
  ]);
  try {
    await first.files(files).write("chats/one/file.bin", data);
    second.charge(15_000);
    await first.files(files).write("chats/one/file.bin", "x");
    second.reserveStoredData(30_000).release();
    await files.remove("chats/one");
    admit.deletedChat("first", "one");
    second.reserveStoredData(80_000).release();
    assert.throws(() => second.reserveStoredData(90_000), { code: "quota_exceeded" });
  } finally {
    first.release();
    second.release();
  }
});

void test("nested file creation reserves the directories counted by storage scans", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    maxBytes: 1024,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 1024,
    limits: { userBytes: 80_000, globalBytes: 80_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [
          { profileId: "first", id: "one", sessionKey: "one", updatedAt: 1, transient: false },
        ];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("second", () => {}, "turn"),
  ]);
  try {
    await assert.rejects(first.files(files).create("chats/one/a/b/file", ""), {
      code: "quota_exceeded",
    });
  } finally {
    first.release();
    second.release();
  }
});

void test("a pending file replacement does not block an admitted turn", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    maxBytes: 25_000,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const data = "x".repeat(20_000);
  await files.create("chats/one/file.bin", data);
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 25_000,
    limits: { userBytes: 130_000, globalBytes: 130_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [
          {
            profileId: "first",
            id: "one",
            sessionKey: "synthetic",
            updatedAt: 1,
            transient: false,
          },
        ];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("second", () => {}, "turn"),
  ]);
  let startWrite!: () => void;
  const writing = new Promise<void>((resolve) => {
    startWrite = resolve;
  });
  let finishWrite!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  const write = first
    .files({
      ...files,
      async write(name, contents) {
        startWrite();
        await blocked;
        await files.write(name, contents);
      },
    })
    .write("chats/one/file.bin", data);
  try {
    await writing;
    await assert.rejects(
      admit("third", () => {}, "create"),
      { code: "quota_exceeded" },
    );
    finishWrite();
    await write;
    second.charge(15_000);
  } finally {
    finishWrite();
    await write;
    first.release();
    second.release();
  }
});

void test("a failed file operation still charges data committed before the error", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    maxBytes: 25_000,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 25_000,
    limits: { userBytes: 110_000, globalBytes: 110_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [
          {
            profileId: "first",
            id: "one",
            sessionKey: "synthetic",
            updatedAt: 1,
            transient: false,
          },
        ];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const [first, second] = await Promise.all([
    admit("first", () => {}, "turn"),
    admit("second", () => {}, "turn"),
  ]);
  try {
    await assert.rejects(
      first
        .files({
          ...files,
          async create(name, data) {
            await files.create(name, data);
            throw new Error("write completed before failure");
          },
        })
        .create("chats/one/file.bin", "x".repeat(20_000)),
      /write completed before failure/,
    );
    assert.throws(() => second.charge(22_000), { code: "quota_exceeded" });
  } finally {
    first.release();
    second.release();
  }
});

void test("in-flight file writes remain reserved after the turn releases", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: "first",
    maxBytes: 25_000,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    maxFileBytes: 25_000,
    limits: { userBytes: 65_536, globalBytes: 65_536, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const first = await admit("first", () => {}, "turn");
  let finishWrite!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  const write = first
    .files({
      ...files,
      async create(name, data) {
        await blocked;
        return files.create(name, data);
      },
    })
    .create("pending.bin", "x".repeat(20_000));
  try {
    first.release();
    await assert.rejects(
      admit("second", () => {}, "create"),
      { code: "quota_exceeded" },
    );
  } finally {
    finishWrite();
    await write;
    first.release();
  }
});

void test("Family capacity charges encrypted bytes for existing files and new writes", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const profileId = "synthetic-capacity-profile";
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId,
    encryption,
    maxBytes: 1024,
    assertCurrent() {},
  });
  t.after(() => files.dispose());
  const data = Buffer.alloc(256, 0x61);
  await files.create("probe.bin", data);
  const directory = path.join(stateDir, createHash("sha256").update(profileId).digest("hex"));
  const physicalBytes = (await stat(path.join(directory, "probe.bin"))).size;
  assert.ok(physicalBytes > data.length);
  let hasChat = false;
  const admission = (userBytes: number) =>
    createStorageAdmission({
      stateDir,
      usersRoot,
      encryption,
      maxFileBytes: 1024,
      limits: { userBytes, globalBytes: userBytes, freeFloorBytes: 1 },
      chats: {
        async capacityEntries() {
          return hasChat
            ? [{ profileId, id: "one", sessionKey: "synthetic", updatedAt: 1, transient: false }]
            : [];
        },
        async transcriptBytes() {
          return 0;
        },
      },
    })(profileId, () => {}, "turn");
  const chargedPathOverhead = 3 * 4096;
  const tooSmall = await admission(16_384 + chargedPathOverhead + data.length);
  try {
    await assert.rejects(async () => tooSmall.files(files).create("chats/one/file.bin", data), {
      code: "quota_exceeded",
      message:
        "Storage limit reached. Delete stored data to free space, or contact the server operator.",
    });
    await assert.rejects(files.stat("chats/one/file.bin"), { code: "not-found" });
  } finally {
    tooSmall.release();
  }
  const exactWrite = await admission(16_384 + chargedPathOverhead + physicalBytes);
  try {
    await exactWrite.files(files).create("chats/one/file.bin", data);
  } finally {
    exactWrite.release();
  }
  hasChat = true;
  const existingAndTurn = 32_768 + 4096 + 4096 + physicalBytes + 16_384;
  await assert.rejects(admission(existingAndTurn - 1), { code: "quota_exceeded" });
  const exactExisting = await admission(existingAndTurn);
  exactExisting.release();
});

void test("concurrent chat admissions share quota without returning storage_busy", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-concurrent-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const admission = createStorageAdmission({
    stateDir,
    usersRoot,
    encryption,
    maxFileBytes: 1024,
    limits: { userBytes: 70_000, globalBytes: 70_000, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
  });
  const reservations = await Promise.all([
    admission("synthetic-profile", () => {}, "create"),
    admission("synthetic-profile", () => {}, "create"),
  ]);
  try {
    assert.equal(reservations.length, 2);
  } finally {
    for (const reservation of reservations) {
      reservation.release();
    }
  }
});

void test("automation definitions remain charged in the shared reservation ledger", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-automation-capacity-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const profileId = "synthetic-automation-profile";
  const definition = {
    name: "Synthetic automation",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "travel",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  } satisfies ProtectedAutomationDraft;
  const currentDefinition = { ...definition, instructions: "x".repeat(3_000) };
  const nextDefinition = { ...currentDefinition, instructions: "short" };
  const currentDefinitionBytes = Buffer.byteLength(JSON.stringify(currentDefinition), "utf8");
  const nextDefinitionBytes = Buffer.byteLength(JSON.stringify(nextDefinition), "utf8");
  const createBytes = Buffer.byteLength(JSON.stringify(definition), "utf8") + 4096;
  const admission = createStorageAdmission({
    stateDir,
    usersRoot,
    encryption,
    maxFileBytes: 1024,
    limits: {
      userBytes: 16_384 + currentDefinitionBytes + 4096 + createBytes - 1_000,
      globalBytes: 16_384 + currentDefinitionBytes + 4096 + createBytes - 1_000,
      freeFloorBytes: 1,
    },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
    async automationUsage() {
      return {
        totalDefinitionBytes: currentDefinitionBytes,
        totalRecords: 1,
        profileDefinitionBytes: currentDefinitionBytes,
        profileRecords: 1,
        profiles: [{ profileId, definitionBytes: currentDefinitionBytes, records: 1 }],
        entries: [
          {
            id: "measured-automation",
            profileId,
            definitionBytes: currentDefinitionBytes,
          },
        ],
      };
    },
  });
  const turn = await admission(profileId, () => {}, "turn");
  const automation = await admission(profileId, () => {}, "automation");
  const blockedCreate = await admission(profileId, () => {}, "automation");
  try {
    automation.chargeAutomationPatch(currentDefinitionBytes, nextDefinitionBytes);
    assert.throws(() => blockedCreate.chargeAutomationCreate(createBytes - 4096), {
      code: "quota_exceeded",
    });
    automation.settleAutomationPatch(currentDefinitionBytes, nextDefinitionBytes, true);
    const admittedCreate = await admission(profileId, () => {}, "automation");
    try {
      assert.doesNotThrow(() => admittedCreate.chargeAutomationCreate(createBytes - 4096));
    } finally {
      admittedCreate.release();
    }
  } finally {
    blockedCreate.release();
    automation.release();
    turn.release();
  }
});

void test("retired definitions release measured and reserved bytes without double refunds", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-automation-retirement-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const retiredProfileId = "synthetic-retired-profile";
  const thirdProfileId = "synthetic-retry-profile";
  const measuredDefinition = {
    name: "Measured private draft",
    instructions: "x".repeat(3_000),
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "travel",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  } satisfies ProtectedAutomationDraft;
  const postMeasurementDefinition = {
    ...measuredDefinition,
    name: "New private draft",
    instructions: "Summarize synthetic test material.",
  };
  const measured = {
    id: "measured-automation",
    profileId: retiredProfileId,
    definitionBytes: Buffer.byteLength(JSON.stringify(measuredDefinition), "utf8"),
  };
  const created = {
    id: "created-after-measurement",
    profileId: retiredProfileId,
    definitionBytes: Buffer.byteLength(JSON.stringify(postMeasurementDefinition), "utf8"),
  };
  const measuredBytes = measured.definitionBytes + 4096;
  const createdBytes = created.definitionBytes + 4096;
  const limit = 16 * 1024 + measuredBytes + createdBytes + 32 * 1024 - 1;
  const admission = createStorageAdmission({
    stateDir,
    usersRoot,
    encryption,
    maxFileBytes: 1024,
    limits: { globalBytes: limit, userBytes: limit, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
    async automationUsage() {
      return {
        totalDefinitionBytes: measured.definitionBytes,
        totalRecords: 1,
        profileDefinitionBytes: measured.definitionBytes,
        profileRecords: 1,
        profiles: [
          {
            profileId: retiredProfileId,
            definitionBytes: measured.definitionBytes,
            records: 1,
          },
        ],
        entries: [measured],
      };
    },
  });
  const turn = await admission("synthetic-active-profile", () => {}, "turn");
  const automation = await admission(retiredProfileId, () => {}, "automation");
  try {
    automation.chargeAutomationCreate(created.definitionBytes);
    automation.settleAutomationCreate(created.definitionBytes, true, created.id);
    await assert.rejects(
      admission(thirdProfileId, () => {}, "create"),
      {
        code: "quota_exceeded",
      },
    );

    admission.deletedAutomations([measured, created]);
    admission.deletedAutomations([measured, created]);

    const retry = await admission(thirdProfileId, () => {}, "create");
    const noDuplicateCredit = await admission(thirdProfileId, () => {}, "automation");
    try {
      assert.throws(() => noDuplicateCredit.charge(measuredBytes + createdBytes), {
        code: "quota_exceeded",
      });
    } finally {
      noDuplicateCredit.release();
      retry.release();
    }
  } finally {
    automation.release();
    turn.release();
  }
});

void test("automation retirement reconciles with an in-progress storage measurement", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-automation-scan-race-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const profileId = "synthetic-retired-profile";
  const measured = {
    id: "measured-automation",
    profileId,
    definitionBytes: 4_000,
  };
  const absentFromSnapshot = {
    id: "already-retired-automation",
    profileId,
    definitionBytes: measured.definitionBytes,
  };
  const bytes = measured.definitionBytes + 4096;
  const measureStarted = Promise.withResolvers<void>();
  const finishMeasure = Promise.withResolvers<void>();
  const limit = 16 * 1024 + bytes + 32 * 1024 - 1;
  const admission = createStorageAdmission({
    stateDir,
    usersRoot,
    encryption,
    maxFileBytes: 1024,
    limits: { globalBytes: limit, userBytes: limit, freeFloorBytes: 1 },
    chats: {
      async capacityEntries() {
        return [];
      },
      async transcriptBytes() {
        return 0;
      },
    },
    async automationUsage() {
      measureStarted.resolve();
      await finishMeasure.promise;
      return {
        totalDefinitionBytes: measured.definitionBytes,
        totalRecords: 1,
        profileDefinitionBytes: measured.definitionBytes,
        profileRecords: 1,
        profiles: [{ profileId, definitionBytes: measured.definitionBytes, records: 1 }],
        entries: [measured],
      };
    },
  });
  const pendingTurn = admission("synthetic-active-profile", () => {}, "turn");
  await measureStarted.promise;
  admission.deletedAutomations([measured, absentFromSnapshot]);
  finishMeasure.resolve();
  const turn = await pendingTurn;
  try {
    const retry = await admission("synthetic-retry-profile", () => {}, "create");
    const noAbsentCredit = await admission("synthetic-retry-profile", () => {}, "automation");
    try {
      assert.throws(() => noAbsentCredit.charge(bytes), { code: "quota_exceeded" });
    } finally {
      noAbsentCredit.release();
      retry.release();
    }
  } finally {
    turn.release();
  }
});

void test("committed deletion updates the idle quota without rescanning", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-idle-retirement-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const profileId = "member";
  const definition = { id: "automation", profileId, definitionBytes: 4096 };
  const chat = {
    id: "chat",
    profileId,
    sessionKey: "chat-key",
    updatedAt: 0,
    transient: false,
  };
  let automations = [definition];
  let chats = [chat];
  let background = Promise.resolve();
  const limit = 16 * 1024 * 1024;
  const admission = createStorageAdmission({
    stateDir,
    usersRoot: await root(stateDir),
    maxFileBytes: 1024,
    limits: { globalBytes: limit, userBytes: limit, freeFloorBytes: 1 },
    chats: {
      capacityEntries: async () => chats,
      transcriptBytes: async () => 4096,
    },
    async automationUsage() {
      const definitionBytes = automations.reduce(
        (bytes, entry) => bytes + entry.definitionBytes,
        0,
      );
      const records = automations.length;
      return {
        totalDefinitionBytes: definitionBytes,
        totalRecords: records,
        profileDefinitionBytes: definitionBytes,
        profileRecords: records,
        profiles: [{ profileId, definitionBytes, records }],
        entries: automations,
      };
    },
    idleMeasurement: { assertCurrent() {}, track: (work) => (background = work) },
  });
  admission.prepareIdleMeasurement(profileId);
  await background;

  automations = [];
  admission.deletedAutomations([definition]);
  const afterAutomation = await admission(profileId, () => {}, "turn", limit / 2 + 40_000);
  assert.equal(afterAutomation.scanMs, 0);
  afterAutomation.release();
  await background;

  chats = [];
  admission.deletedChat(profileId, chat.id);
  const afterChat = await admission(profileId, () => {}, "turn", limit / 2);
  assert.equal(afterChat.scanMs, 0);
  afterChat.release();
  await background;
});

void test("transient children are charged and recovered across registration crash windows", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-capacity-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir);
  const usersRoot = await root(usersDir);
  const chats = createProtectedChats({
    stateDir,
    maxChatsPerUser: 10,
    agentCatalog: createProtectedAgentCatalog(),
    usersRoot,
    maxFileBytes: 100_000,
  });
  const profileId = randomUUID();
  const authority = { profileId, assertCurrent: () => {} };
  const parent = await chats.create(authority);
  const parentSessionKey = chats.scope(authority, parent.id).sessionKey;
  const admit = createStorageAdmission({
    stateDir,
    usersRoot,
    limits: { globalBytes: 1_000_000, userBytes: 70_000, freeFloorBytes: 1 },
    chats,
    maxFileBytes: 100_000,
  });
  (await admit(profileId, authority.assertCurrent, "turn")).release();

  const childId = randomUUID();
  const sessionKey = `agent:protected:subagent:${randomUUID()}`;
  const childScope = {
    agentId: chats.agentId,
    env: chats.env,
    storePath: chats.storePath,
    sessionKey,
  };
  const entry: InternalSessionEntry = {
    sessionId: childId,
    lifecycleRevision: randomUUID(),
    updatedAt: Date.now(),
    createdVia: "spawn",
    parentSessionKey,
    spawnedBy: parentSessionKey,
    transientLifetime: {
      kind: "request",
      profileId,
      parentSessionKey,
      parentSessionId: parent.id,
    },
  };
  const registeredScope = {
    ...childScope,
    sessionKey: `agent:protected:subagent:${randomUUID()}`,
  };
  const registeredEntry = { ...entry, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
  const changedScope = {
    ...childScope,
    sessionKey: `agent:protected:subagent:${randomUUID()}`,
  };
  const changedEntry = { ...entry, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
  const corruptScope = {
    ...childScope,
    sessionKey: `agent:protected:subagent:${randomUUID()}`,
  };
  const corruptEntry = { ...entry, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "--input-type=module",
      "--eval",
      `
        const { createSessionEntryWithTranscript, appendTranscriptEvent } =
          await import("./src/config/sessions/session-accessor.js");
        const { acquireProtectedStateOwner } = await import("./grogu/protected/state-owner.js");
        const { bindSubagentRunRecord } =
          await import("./src/agents/subagents/registry/subagent-registry.store.codec.js");
        const { writeSubagentRunValuesInDatabase } =
          await import("./src/agents/subagents/registry/subagent-registry.store.kernel.js");
        const { runOpenClawStateWriteTransaction } =
          await import("./src/state/openclaw-state-db.js");
        const scope = JSON.parse(process.env.PROOF_CHILD_SCOPE);
        const entry = JSON.parse(process.env.PROOF_CHILD_ENTRY);
        const registeredScope = JSON.parse(process.env.PROOF_REGISTERED_SCOPE);
        const registeredEntry = JSON.parse(process.env.PROOF_REGISTERED_ENTRY);
        const changedScope = JSON.parse(process.env.PROOF_CHANGED_SCOPE);
        const changedEntry = JSON.parse(process.env.PROOF_CHANGED_ENTRY);
        const corruptScope = JSON.parse(process.env.PROOF_CORRUPT_SCOPE);
        const corruptEntry = JSON.parse(process.env.PROOF_CORRUPT_ENTRY);
        const owner = await acquireProtectedStateOwner(process.env.OPENCLAW_STATE_DIR);
        if (!owner) throw new Error("Could not own child state");
        const created = await createSessionEntryWithTranscript(scope, () => ({ ok: true, entry }));
        if (!created.ok) throw new Error("Child creation failed");
        await appendTranscriptEvent({ ...scope, sessionId: entry.sessionId },
          { type: "custom", id: "child-proof", data: "x".repeat(10_000) });
        const registered = await createSessionEntryWithTranscript(registeredScope,
          () => ({ ok: true, entry: registeredEntry }));
        if (!registered.ok) throw new Error("Registered child creation failed");
        const changed = await createSessionEntryWithTranscript(changedScope,
          () => ({ ok: true, entry: changedEntry }));
        if (!changed.ok) throw new Error("Changed child creation failed");
        const corrupt = await createSessionEntryWithTranscript(corruptScope,
          () => ({ ok: true, entry: corruptEntry }));
        if (!corrupt.ok) throw new Error("Corrupt child creation failed");
        const run = {
          runId: "synthetic-owned-run",
          childSessionKey: registeredScope.sessionKey,
          childSessionIdentity: {
            sessionId: registeredEntry.sessionId,
            lifecycleRevision: registeredEntry.lifecycleRevision,
          },
          requesterSessionKey: entry.parentSessionKey,
          requesterDisplayKey: entry.parentSessionKey,
          task: "", cleanup: "delete", expectsCompletionMessage: false,
          spawnMode: "run", createdAt: Date.now(),
          execution: { status: "running", suppressSessionEffects: true },
          completion: { required: false },
          delivery: { status: "not_required" },
          cleanupHandled: true,
        };
        const stale = {
          ...run,
          runId: "synthetic-stale-run",
          childSessionKey: changedScope.sessionKey,
          childSessionIdentity: {
            sessionId: changedEntry.sessionId,
            lifecycleRevision: "different-generation",
          },
        };
        const corruptRow = bindSubagentRunRecord({
          ...run,
          runId: "synthetic-corrupt-run",
          childSessionKey: corruptScope.sessionKey,
          childSessionIdentity: {
            sessionId: corruptEntry.sessionId,
            lifecycleRevision: corruptEntry.lifecycleRevision,
          },
        });
        const corruptPayload = JSON.parse(corruptRow.payload_json);
        corruptPayload.requesterSessionKey = "another-parent";
        corruptRow.payload_json = JSON.stringify(corruptPayload);
        runOpenClawStateWriteTransaction((database) =>
          writeSubagentRunValuesInDatabase(database,
            [bindSubagentRunRecord(run), bindSubagentRunRecord(stale), corruptRow], []));
        process.exit(0);
      `,
    ],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: stateDir,
        PROOF_CHILD_SCOPE: JSON.stringify(childScope),
        PROOF_CHILD_ENTRY: JSON.stringify(entry),
        PROOF_REGISTERED_SCOPE: JSON.stringify(registeredScope),
        PROOF_REGISTERED_ENTRY: JSON.stringify(registeredEntry),
        PROOF_CHANGED_SCOPE: JSON.stringify(changedScope),
        PROOF_CHANGED_ENTRY: JSON.stringify(changedEntry),
        PROOF_CORRUPT_SCOPE: JSON.stringify(corruptScope),
        PROOF_CORRUPT_ENTRY: JSON.stringify(corruptEntry),
      },
      encoding: "utf8",
    },
  );
  assert.equal(child.status, 0, child.stderr);
  const childFiles = await createAuthorizedUserFiles({
    usersRoot,
    profileId,
    assertCurrent: authority.assertCurrent,
    maxBytes: 100_000,
  });
  try {
    await childFiles.write(`chats/${childId}/child.txt`, "x".repeat(80_000));
  } finally {
    childFiles.dispose();
  }
  const measurement = await measureProtectedStorage(
    { usersRoot, chats, maxFileBytes: 100_000 },
    profileId,
    authority.assertCurrent,
    false,
  );
  assert.equal(measurement.chatCount, 1);
  assert.equal(measurement.lastChatActivityAt, parent.updatedAt);
  await assert.rejects(admit(profileId, authority.assertCurrent, "turn"), {
    code: "quota_exceeded",
  });
  (await admit(randomUUID(), authority.assertCurrent, "turn")).release();

  await assert.rejects(
    chats.recoverTransient(() => {}),
    /Exclusive service state ownership/u,
  );
  const stateOwner = await acquireProtectedStateOwner(stateDir);
  assert.ok(stateOwner);
  try {
    assert.deepEqual(await chats.recoverTransient(stateOwner.assertCurrent), {
      deleted: 2,
      skipped: 2,
    });
    const remainingFiles = await createAuthorizedUserFiles({
      usersRoot,
      profileId,
      assertCurrent: stateOwner.assertCurrent,
      maxBytes: 100_000,
    });
    try {
      await assert.rejects(remainingFiles.stat(`chats/${childId}/child.txt`), {
        code: "not-found",
      });
    } finally {
      remainingFiles.dispose();
    }
    const remaining = withOpenClawStateDatabaseReadOnly(
      (database) => loadSubagentRunsForChildSessionFromSqlite(registeredScope.sessionKey, database),
      { env: chats.env },
    );
    assert.equal(remaining.length, 0);
    const changedRuns = withOpenClawStateDatabaseReadOnly(
      (database) => loadSubagentRunsForChildSessionFromSqlite(changedScope.sessionKey, database),
      { env: chats.env },
    );
    assert.equal(changedRuns.length, 1);
    assert.equal(
      (await readSessionEntryReadOnlyInWorker({ ...changedScope, projection: "full" }))?.sessionId,
      changedEntry.sessionId,
    );
    assert.equal(
      (await readSessionEntryReadOnlyInWorker({ ...corruptScope, projection: "full" }))?.sessionId,
      corruptEntry.sessionId,
    );
    assert.equal((await chats.read(authority, parent.id)).id, parent.id);
    const archive = withOpenClawAgentDatabaseReadOnly(
      (database) =>
        hasTranscriptArchiveInDatabase(database, {
          logicalAgentId: chats.agentId,
          sessionId: childId,
          sessionKey,
        }),
      { agentId: chats.agentId, env: chats.env, path: chats.storePath },
    );
    assert.ok(archive.found);
    assert.equal(archive.value, false);
    await assert.rejects(admit(profileId, authority.assertCurrent, "turn"), {
      code: "quota_exceeded",
    });
    const ambiguousKey = `agent:protected:subagent:${randomUUID()}`;
    const ambiguousId = randomUUID();
    const ambiguousEntry: InternalSessionEntry = {
      ...entry,
      sessionId: ambiguousId,
      lifecycleRevision: randomUUID(),
      transientLifetime: {
        kind: "request",
        profileId: randomUUID(),
        parentSessionKey,
        parentSessionId: parent.id,
      },
    };
    const ambiguousScope = { ...childScope, sessionKey: ambiguousKey };
    const ambiguous = await createSessionEntryWithTranscript(ambiguousScope, () => ({
      ok: true,
      entry: ambiguousEntry,
    }));
    assert.ok(ambiguous.ok);
    assert.deepEqual(await chats.recoverTransient(stateOwner.assertCurrent), {
      deleted: 0,
      skipped: 3,
    });
    const retained = await readSessionEntryReadOnlyInWorker({
      ...ambiguousScope,
      projection: "full",
    });
    assert.equal(retained?.sessionId, ambiguousId);

    const invalidKey = `agent:protected:subagent:${randomUUID()}`;
    const invalidId = randomUUID();
    const invalidScope = { ...childScope, sessionKey: invalidKey };
    const invalid = await createSessionEntryWithTranscript(invalidScope, () => ({
      ok: true,
      entry: {
        ...entry,
        sessionId: invalidId,
        lifecycleRevision: randomUUID(),
        transientLifetime: { ...entry.transientLifetime!, parentSessionId: "" },
      },
    }));
    assert.ok(invalid.ok);
    assert.deepEqual(await chats.recoverTransient(stateOwner.assertCurrent), {
      deleted: 0,
      skipped: 4,
    });
    const invalidRetained = await readSessionEntryReadOnlyInWorker({
      ...invalidScope,
      projection: "full",
    });
    assert.equal(invalidRetained?.sessionId, invalidId);
  } finally {
    stateOwner.release();
  }
});
