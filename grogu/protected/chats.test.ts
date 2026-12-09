import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { withTranscriptWriteBudget } from "../../src/agents/sessions/transcript-write-budget.js";
import { createInitialSubagentSession } from "../../src/agents/subagents/spawn/subagent-spawn-session-patch.js";
import { makeZeroUsageSnapshot } from "../../src/agents/usage.js";
import {
  createSessionEntryWithTranscript,
  deleteSessionEntryLifecycle,
  loadTranscriptEvents,
  patchSessionEntryCore,
  replaceTranscriptEvents,
} from "../../src/config/sessions/session-accessor.js";
import { appendTranscriptMessages } from "../../src/config/sessions/session-accessor.transcript-turn.js";
import { readSessionEntryReadOnlyInWorker } from "../../src/config/sessions/session-entry-read-runtime.js";
import { readSessionTranscriptWatermarkAsync } from "../../src/config/sessions/session-transcript-watermark.js";
import {
  historyLane,
  projectionLane,
  targetDiscoveryLane,
} from "../../src/config/sessions/session-transcript-worker-resources.js";
import type { SessionTranscriptAssistantMessage } from "../../src/config/sessions/transcript.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { SqliteWorkerError } from "../../src/infra/sqlite-worker-contract.js";
import {
  OPENCLAW_DELIVERY_MIRROR_MODEL,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../../src/shared/transcript-only-openclaw-assistant.js";
import { createProtectedAgentCatalog, protectedResearchAgent } from "./agents.js";
import { protectedUserMessage } from "./attachments.js";
import { selectMainAutomationLedgerPosts } from "./automation-notification-text.js";
import { createProtectedChatDisclosures } from "./chat-disclosures.js";
import { chatWorkingFiles } from "./chat-files.js";
import {
  chatTitleFromFirstInput,
  createProtectedChats,
  hasMemberFacingMainAlert,
  memberFacingSavedAlertText,
  protectedConversationId,
} from "./chats.js";
import { ProtectedError } from "./errors.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { holdNextNativeReply } from "./native-worker-reply.test-support.js";
import { captureProtectedReportChatReference } from "./report-chat.js";
import type { SdkJournalGeneration } from "./sdk-journal-snapshot.js";
import { openCommittedSdkJournal, publishSdkJournalSnapshot } from "./sdk-journal-storage.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { projectActivity } from "./tool-events.js";
import { digestTranscriptRecords } from "./transcript-prefix.js";

async function createChats(t: TestContext) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-chat-"));
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir);
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
  });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const options = {
    stateDir,
    maxChatsPerUser: 3,
    agentCatalog: createProtectedAgentCatalog([protectedResearchAgent]),
    usersRoot: await root(usersDir),
    maxFileBytes: 64_000,
    chatDisclosures: createProtectedChatDisclosures(),
  };
  return Object.assign(createProtectedChats(options), {
    disclosures: options.chatDisclosures,
    reopen: () => createProtectedChats(options),
    usersRoot: options.usersRoot,
  });
}

function holdNextNativeAppendReply(t: TestContext, chatId: string) {
  return holdNextNativeReply(
    t,
    (command) =>
      command.type === "session.turn.commit" &&
      isRecord(command.input) &&
      isRecord(command.input.options) &&
      command.input.options.expectedSessionId === chatId,
  );
}

test("a first SDK message creates the recoverable chat before its reply is published", async (t) => {
  const chats = await createChats(t);
  const authority = {
    profileId: "first-journal-owner",
    assertCurrent() {},
    async revalidate() {},
  };
  const files = await createAuthorizedUserFiles({
    usersRoot: chats.usersRoot,
    ...authority,
    maxBytes: 64_000,
  });
  t.after(() => files.dispose());
  const chatId = randomUUID();
  const sdkSessionId = randomUUID();
  const requestId = randomUUID();
  const messageId = randomUUID();
  const turnId = randomUUID();
  const userText = "Synthetic durable first question.";
  const firstEntry = await chats.prepareNewEntry(authority, chatId, "New chat", "grogu", {
    firstTurn: true,
  });
  const worker = { bootGeneration: randomUUID(), workspaceId: randomUUID(), jobId: randomUUID() };
  const admitted = await chats.prepareSdkJournalTurn({
    authority,
    chatId,
    expectedGeneration: null,
    firstEntry,
    worker,
    readWorkerFence: () => worker,
    files,
    retainForRecovery: () => assert.fail("The test journal must settle."),
  });
  assert.equal(admitted.opening.restore, undefined);
  const user = {
    type: "user.message",
    id: randomUUID(),
    data: { messageId, clientTurnId: requestId, content: userText },
  };
  const snapshot = (...events: object[]) => {
    const sources = {
      "events.jsonl": Buffer.from(events.map((event) => `${JSON.stringify(event)}\n`).join("")),
      "workspace.yaml": Buffer.from("fixture: true\n"),
    };
    return {
      manifest: {
        leaseId: admitted.opening.leaseId,
        sdkSessionId,
        files: Object.entries(sources).map(([name, content]) => ({
          name,
          bytes: content.length,
          sha256: createHash("sha256").update(content).digest("hex"),
        })),
      },
      async read(name: keyof typeof sources, offset: number, limit: number) {
        const bytes = sources[name];
        const data = bytes.subarray(offset, offset + limit);
        return { data, totalBytes: bytes.length, eof: offset + data.length === bytes.length };
      },
    };
  };
  await assert.rejects(chats.read(authority, chatId), { status: 404 });
  const first = snapshot(user);
  const posts = Array.from({ length: 12 }, (_, index) => ({
    sequence: index + 1,
    text: `Synthetic alert ${index + 1}`,
  }));
  const selected = selectMainAutomationLedgerPosts(posts, 0);
  assert.deepEqual(selected.posts, posts.slice(2));
  assert.ok(admitted.publishFirstMessage);
  await admitted.publishFirstMessage(first.manifest, first.read, {
    messageId,
    requestId,
    userText,
    mainPostSequence: selected.through,
  });
  const savedCheckpoint = await chats.readEntry(authority, chatId);
  const highWaterMark = savedCheckpoint.protectedSdkJournal?.importedIdentities?.find(
    ([, item]) => item.id === messageId,
  )?.[1].mainPostSequence;
  assert.equal(highWaterMark, 12);
  const newer = { sequence: 13, text: "Newer synthetic alert" };
  assert.deepEqual(selectMainAutomationLedgerPosts([...posts, newer], highWaterMark), {
    posts: [newer],
    through: 13,
  });
  const savedMessages = (await chats.read(authority, chatId)).messages;
  assert.deepEqual(
    savedMessages.map(({ id, text, requestId: savedRequestId }) => ({
      id,
      text,
      requestId: savedRequestId,
    })),
    [{ id: messageId, text: userText, requestId }],
  );
  assert.ok(!Object.hasOwn(savedMessages[0]!, "mainPostSequence"));
  await assert.rejects(
    chats.prepareNewEntry(authority, chatId, "Duplicate", "grogu", { firstTurn: true }),
    { code: "turn_already_admitted" },
  );
  const answer = "Synthetic answer.";
  const preamble = "I’ll check the source.";
  const toolTurnId = randomUUID();
  const completed = snapshot(
    user,
    { type: "session.resume", id: randomUUID(), data: {} },
    { type: "assistant.turn_start", id: randomUUID(), data: { turnId: toolTurnId } },
    {
      type: "assistant.message",
      id: randomUUID(),
      data: {
        turnId: toolTurnId,
        content: preamble,
        toolRequests: [{ name: "get_flights" }],
      },
    },
    { type: "assistant.turn_end", id: randomUUID(), data: { turnId: toolTurnId } },
    { type: "assistant.turn_start", id: randomUUID(), data: { turnId } },
    { type: "assistant.message", id: randomUUID(), data: { turnId, content: answer } },
    { type: "assistant.turn_end", id: randomUUID(), data: { turnId } },
  );
  await admitted.publish(completed.manifest, completed.read, { requestId, userText, answer });
  assert.deepEqual(
    (await chats.read(authority, chatId)).messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: userText },
      { role: "assistant", text: `${preamble}\n\n${answer}` },
    ],
  );
});

test("publishes an SDK journal only under the current chat and worker lease", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: randomUUID(), assertCurrent() {} };
  const chat = await chats.create(authority);
  const entry = await chats.readEntry(authority, chat.id);
  assert.ok(entry.lifecycleRevision);
  const worker = {
    leaseId: randomUUID(),
    bootGeneration: randomUUID(),
    workspaceId: randomUUID(),
    jobId: randomUUID(),
  };
  const lease = {
    ...worker,
    profileId: authority.profileId,
    chatId: chat.id,
    lifecycleRevision: entry.lifecycleRevision,
    expected: null,
  };
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=",
    "base64",
  );
  const assetId = `sha256:${createHash("sha256").update(png).digest("hex")}`;
  const eventId = randomUUID();
  const hiddenEventId = randomUUID();
  const systemEventId = randomUUID();
  const filename = `sdk-image-${eventId}-0`;
  const userData = {
    content: "Synthetic member question",
    clientTurnId: "request-1",
    attachments: [{ type: "blob", assetId, mimeType: "image/png", byteLength: png.length }],
  };
  const binaryEvent = {
    type: "session.binary_asset",
    id: randomUUID(),
    data: {
      type: "image",
      assetId,
      mimeType: "image/png",
      byteLength: png.length,
      data: png.toString("base64"),
    },
  };
  const prelude = {
    type: "system.message",
    id: randomUUID(),
    data: { content: "Synthetic \u00e9" },
  };
  prelude.data.content += "x".repeat(
    MEMBER_WORKER_CHUNK_BYTES - 33 - Buffer.byteLength(JSON.stringify(prelude)),
  );
  const events = [
    prelude,
    binaryEvent,
    { type: "user.message", agentId: "hidden", id: hiddenEventId, data: userData },
    { type: "user.message", id: systemEventId, data: { ...userData, source: "system" } },
    { type: "user.message", id: eventId, data: userData },
    {
      type: "system.message",
      id: randomUUID(),
      data: { content: "x".repeat(2 * MEMBER_WORKER_CHUNK_BYTES) },
    },
  ];
  const snapshots = {
    "events.jsonl": Buffer.from(events.map((event) => JSON.stringify(event)).join("\n") + "\n"),
    "workspace.yaml": Buffer.from("fixture: true\n"),
  };
  const manifest = {
    leaseId: lease.leaseId,
    sdkSessionId: randomUUID(),
    files: (["events.jsonl", "workspace.yaml"] as const).map((name) => ({
      name,
      bytes: snapshots[name].byteLength,
      sha256: createHash("sha256").update(snapshots[name]).digest("hex"),
    })),
  };
  const files = await createAuthorizedUserFiles({
    usersRoot: chats.usersRoot,
    ...authority,
    maxBytes: 64_000,
  });
  t.after(() => files.dispose());
  const publish = (
    fence: typeof worker,
    expected: SdkJournalGeneration | null = null,
    loseAcknowledgedReply = false,
    verify?: Parameters<typeof publishSdkJournalSnapshot>[0]["verify"],
  ) =>
    publishSdkJournalSnapshot({
      lease: { ...lease, expected },
      manifest,
      files,
      verify,
      source: {
        assertCurrent: authority.assertCurrent,
        async read(name, offset, limit) {
          const bytes = snapshots[name];
          const data = bytes.subarray(offset, offset + limit);
          return { data, totalBytes: bytes.length, eof: offset + data.length === bytes.length };
        },
      },
      async commit(journal, acknowledge) {
        await chats.commitSdkJournal(
          authority,
          { ...lease, expected },
          journal,
          () => fence,
          acknowledge,
        );
        if (loseAcknowledgedReply) {
          throw new Error("Lost reply after commit.");
        }
      },
      retainForRecovery: (generation) => {
        assert.ok(loseAcknowledgedReply);
        assert.notEqual(generation.generation, expected?.generation);
      },
    });
  await assert.rejects(
    publish({
      ...worker,
      bootGeneration: randomUUID(),
    }),
    /no longer current/u,
  );
  assert.equal((await chats.readEntry(authority, chat.id)).protectedSdkJournal, undefined);
  const next = await publish(worker);
  const journal = (await chats.reopen().readEntry(authority, chat.id)).protectedSdkJournal;
  assert.deepEqual(journal, {
    ...next,
    lifecycleRevision: entry.lifecycleRevision,
  });
  assert.ok(journal);
  await assert.rejects(
    publish(worker, next, false, async (records) => {
      const staged: unknown[] = [];
      for await (const { event } of records) {
        staged.push(event);
      }
      assert.deepEqual(staged, events);
      throw new Error("A saved Main notification target did not resolve.");
    }),
    /notification target did not resolve/u,
  );
  assert.equal(
    (await chats.readEntry(authority, chat.id)).protectedSdkJournal?.generation,
    next.generation,
  );
  await assert.rejects(publish(worker), /no longer current/u);
  assert.deepEqual(await files.list(`chats/${chat.id}/sdk-journal`), [next.generation]);
  const working = chatWorkingFiles(files);
  assert.ok(!(await working.list(`chats/${chat.id}`)).includes("sdk-journal"));
  assert.throws(
    () => working.read(`chats/${chat.id}/SDK-JOURNAL/${next.generation}/events.jsonl/0`),
    /not working files/u,
  );
  const read = openCommittedSdkJournal({ chatId: chat.id, journal, files });
  assert.deepEqual(await read("events.jsonl", 0, MEMBER_WORKER_CHUNK_BYTES), {
    data: snapshots["events.jsonl"].subarray(0, MEMBER_WORKER_CHUNK_BYTES),
    totalBytes: snapshots["events.jsonl"].byteLength,
    eof: false,
  });
  const projected = await chats.readSdkJournalProjection(authority, chat.id, files);
  assert.deepEqual(projected?.messages, [
    {
      id: eventId,
      requestId: "request-1",
      role: "user",
      text: "Synthetic member question",
      attachments: [
        {
          id: `sdk-image~${chat.id}~${filename}`,
          kind: "image",
          name: "Image",
          mimeType: "image/png",
          size: png.length,
        },
      ],
    },
  ]);
  const revalidate = async () => {};
  const imageChunks: string[] = [];
  const imageFiles = {
    ...files,
    async read(name: string) {
      imageChunks.push(name.slice(name.lastIndexOf("/") + 1));
      return await files.read(name);
    },
  };
  assert.deepEqual(
    await chats.readSdkJournalImage(authority, chat.id, filename, imageFiles, revalidate),
    { bytes: png, mimeType: "image/png" },
  );
  assert.deepEqual(imageChunks, ["0", "1"]);
  const encodedPng = png.toString("base64");
  const damagedImageFiles = {
    ...files,
    async read(name: string) {
      const bytes = await files.read(name);
      return Buffer.from(bytes.toString().replace(encodedPng, `A${encodedPng.slice(1)}`));
    },
  };
  await assert.rejects(
    chats.readSdkJournalImage(authority, chat.id, filename, damagedImageFiles, revalidate),
    /image failed integrity/u,
  );
  for (const internal of [hiddenEventId, systemEventId]) {
    await assert.rejects(
      chats.readSdkJournalImage(authority, chat.id, `sdk-image-${internal}-0`, files, revalidate),
      { code: "not_found" },
    );
  }
  await assert.rejects(
    chats.readSdkJournalImage(
      { ...authority, profileId: randomUUID() },
      chat.id,
      filename,
      files,
      revalidate,
    ),
    { code: "not_found" },
  );
  await assert.rejects(
    chats.readSdkJournalProjection({ ...authority, profileId: randomUUID() }, chat.id, files),
    { code: "not_found" },
  );
  const corrupted = {
    ...files,
    async read(name: string) {
      const bytes = await files.read(name);
      return name.endsWith("/events.jsonl/0")
        ? Buffer.from(bytes.toString().replace("Synthetic", "Different"))
        : bytes;
    },
  };
  chats.clearSdkJournalProjection({ profileId: authority.profileId, chatId: chat.id });
  await assert.rejects(
    chats.readSdkJournalProjection(authority, chat.id, corrupted),
    /failed checksum/u,
  );
  await assert.rejects(publish(worker, next, true), /Lost reply after commit/u);
  const acknowledged = (await chats.readEntry(authority, chat.id)).protectedSdkJournal;
  assert.ok(acknowledged);
  assert.notEqual(acknowledged.generation, next.generation);
  assert.deepEqual(await files.list(`chats/${chat.id}/sdk-journal`), [acknowledged.generation]);
  const staged = { generation: randomUUID(), sdkSessionId: acknowledged.sdkSessionId };
  const generationDirectory = `chats/${chat.id}/sdk-journal`;
  await files.create(
    `${generationDirectory}/${staged.generation}/workspace.yaml/0`,
    Buffer.from("staged"),
  );
  const recovery = {
    authority,
    chatId: chat.id,
    lifecycleRevision: entry.lifecycleRevision,
    previous: acknowledged,
    staged,
    files,
    assertWriterSettled() {},
  };
  await assert.rejects(
    chats.reconcileSdkJournal({
      ...recovery,
      assertWriterSettled: () => assert.fail("Writer is still settling."),
    }),
    /still settling/u,
  );
  await assert.rejects(
    chats.reconcileSdkJournal({ ...recovery, lifecycleRevision: randomUUID() }),
    /different chat lifecycle/u,
  );
  assert.ok((await files.list(generationDirectory)).includes(staged.generation));
  assert.equal((await chats.reconcileSdkJournal(recovery))?.generation, acknowledged.generation);
  assert.deepEqual(await files.list(generationDirectory), [acknowledged.generation]);
  assert.deepEqual(
    await openCommittedSdkJournal({ chatId: chat.id, journal: acknowledged, files })(
      "workspace.yaml",
      0,
      64,
    ),
    {
      data: snapshots["workspace.yaml"],
      totalBytes: snapshots["workspace.yaml"].byteLength,
      eof: true,
    },
  );
  const restartedWorker = { ...worker, bootGeneration: randomUUID(), jobId: randomUUID() };
  let currentWorker = restartedWorker;
  const acquisition = {
    authority,
    chatId: chat.id,
    worker: restartedWorker,
    readWorkerFence: () => currentWorker,
    files,
    retainForRecovery: () => assert.fail("The fixture write should settle."),
  };
  const target = { userMessageId: "missing-user", replyMessageId: "missing-reply" };
  await assert.rejects(
    chats.prepareSdkJournal({
      ...acquisition,
      truncateTail: { ...target, generation: randomUUID() },
    }),
    { code: "version_mismatch" },
  );
  await assert.rejects(
    chats.prepareSdkJournal({
      ...acquisition,
      truncateTail: { ...target, generation: acknowledged.generation },
    }),
    { code: "main_tail_changed" },
  );
  const custody = await chats.prepareSdkJournal(acquisition);
  assert.equal(custody.admission.expectedGeneration, acknowledged.generation);
  assert.equal(custody.admission.sdkSessionId, manifest.sdkSessionId);
  assert.deepEqual(custody.snapshot, manifest.files);
  assert.ok(custody.read);
  currentWorker = worker;
  await assert.rejects(custody.read("workspace.yaml", 0, 64), /no longer current/u);
  currentWorker = restartedWorker;
  assert.deepEqual((await custody.read("workspace.yaml", 0, 64)).data, snapshots["workspace.yaml"]);
  const newEvents = Buffer.from(`${JSON.stringify(binaryEvent)}\n`);
  const replace = () =>
    custody.publish(
      {
        ...manifest,
        leaseId: custody.admission.leaseId,
        files: manifest.files.map((file) =>
          file.name === "events.jsonl"
            ? {
                ...file,
                bytes: newEvents.length,
                sha256: createHash("sha256").update(newEvents).digest("hex"),
              }
            : file,
        ),
      },
      async (name, offset, limit) => {
        const bytes = name === "events.jsonl" ? newEvents : snapshots[name];
        const data = bytes.subarray(offset, offset + limit);
        return { data, totalBytes: bytes.length, eof: offset + data.length === bytes.length };
      },
    );
  await assert.rejects(
    chats.readSdkJournalImage(authority, chat.id, filename, files, async () => {
      await replace();
    }),
    { code: "not_found" },
  );
  const replacement = (await chats.readEntry(authority, chat.id)).protectedSdkJournal;
  assert.ok(replacement);
  assert.notEqual(replacement.generation, acknowledged.generation);
  assert.deepEqual(await files.list(`chats/${chat.id}/sdk-journal`), [replacement.generation]);
  await files.create(
    `${generationDirectory}/${acknowledged.generation}/workspace.yaml/0`,
    snapshots["workspace.yaml"],
  );
  assert.equal(
    (await chats.reconcileSdkJournal({ ...recovery, staged: replacement }))?.generation,
    replacement.generation,
  );
  assert.deepEqual(await files.list(generationDirectory), [replacement.generation]);
  await assert.rejects(chats.readSdkJournalImage(authority, chat.id, filename, files, revalidate), {
    code: "not_found",
  });
  custody.settle();
  await assert.rejects(
    custody.publish(manifest, async () => assert.fail("Settled custody must not read.")),
    /custody has settled/u,
  );
});

for (const kind of ["Main", "ordinary"] as const) {
  void test(`${kind} metadata PATCH holds the native write through settlement`, (t) =>
    proveMetadataCustody(t, kind));
  void test(`${kind} file actions drain under the lifecycle lock and reuse the admitted turn`, (t) =>
    proveFileCustody(t, kind));
}

async function proveMetadataCustody(t: TestContext, kind: "Main" | "ordinary") {
  const chats = await createChats(t);
  const authority = { profileId: "metadata-owner", assertCurrent() {} };
  const otherAuthority = { ...authority, profileId: "other-metadata-owner" };
  const main = (owner: typeof authority) =>
    chats.create(owner, "Main", "grogu", undefined, undefined, {
      chatId: protectedConversationId(owner.profileId, "main"),
      kind: "main",
    });
  const chat = kind === "Main" ? await main(authority) : await chats.create(authority);
  const other = await main(otherAuthority);
  const ordinary = await chats.create(authority, "Ordinary");
  const heldReply = holdNextNativeReply(
    t,
    (command) =>
      command.type === "session.entry.patch.commit" &&
      isRecord(command.input) &&
      command.input.sessionKey === chats.scope(authority, chat.id).sessionKey,
  );
  const rename = chats.rename(authority, chat.id, chat.version, "Renamed chat");
  const releaseReply = await Promise.race([
    heldReply,
    rename.then(() => assert.fail("Expected the real native metadata write")),
  ]);
  const target = { ownerProfileId: authority.profileId, chatId: chat.id };
  let drained = false;
  const closing = chats.disclosures
    .closeTrackedAdmission(target, AbortSignal.timeout(10_000))
    .then((closure) => {
      drained = true;
      return closure;
    });
  const [renamed, closed] = await Promise.all([
    (async () => {
      try {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        assert.equal(drained, false);
      } finally {
        releaseReply();
      }
      return rename;
    })(),
    closing,
  ]);
  assert.equal(closed.status, "closed");
  try {
    assert.equal((await chats.read(authority, chat.id)).title, "Renamed chat");
    await assert.rejects(chats.rename(authority, chat.id, renamed.version, "Refused"), {
      status: 503,
    });
    await assert.rejects(chats.selectAgent(authority, chat.id, renamed.version, "research"), {
      status: 503,
    });
    assert.equal(
      (await chats.selectAgent(otherAuthority, other.id, other.version, "research"))
        .selectedAgentId,
      "research",
    );
    assert.equal(
      (await chats.rename(authority, ordinary.id, ordinary.version, "Still open")).title,
      "Still open",
    );
  } finally {
    closed.reopen();
  }
}

async function proveFileCustody(t: TestContext, kind: "Main" | "ordinary") {
  const chats = await createChats(t);
  const authority = { profileId: "file-owner", assertCurrent() {} };
  const chat =
    kind === "Main"
      ? await chats.create(authority, "Main", "grogu", undefined, undefined, {
          chatId: protectedConversationId(authority.profileId, "main"),
          kind: "main",
        })
      : await chats.create(authority);
  const other = await chats.create(authority);
  const files = await createAuthorizedUserFiles({
    usersRoot: chats.usersRoot,
    profileId: authority.profileId,
    assertCurrent: authority.assertCurrent,
    maxBytes: 64_000,
  });
  t.after(() => files.dispose());
  const target = { ownerProfileId: authority.profileId, chatId: chat.id };
  const location = `chats/${chat.id}/report.txt`;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const running = chats.withFileAction(authority, chat.id, async () => {
    entered.resolve();
    await release.promise;
    await files.create(location, "Synthetic report");
  });
  await Promise.race([
    entered.promise,
    running.then(() => assert.fail("Expected held file action")),
  ]);
  let drained = false;
  const closing = chats.disclosures
    .closeTrackedAdmission(target, AbortSignal.timeout(10_000))
    .then((closure) => {
      drained = true;
      return closure;
    });
  try {
    assert.equal(await chats.withFileAction(authority, other.id, async () => "open"), "open");
    assert.equal(drained, false);
  } finally {
    release.resolve();
  }
  await running;
  const closed = await closing;
  assert.equal(closed.status, "closed");
  try {
    assert.equal((await files.read(location)).toString(), "Synthetic report");
    await assert.rejects(
      chats.withFileAction(authority, chat.id, async () => assert.fail("No new file action")),
      { status: 503 },
    );
  } finally {
    closed.reopen();
  }

  const turn = chats.disclosures.admitTranscriptWrite(target);
  const closeDuringTurn = chats.disclosures.closeTrackedAdmission(
    target,
    AbortSignal.timeout(10_000),
  );
  const refused = assert.rejects(closeDuringTurn, { status: 503 });
  const unknown = new SqliteWorkerError("Synthetic lost file write outcome", "outcome-unknown");
  const nested = chats.withFileAction(
    authority,
    chat.id,
    async () => {
      turn.release();
      throw unknown;
    },
    turn,
  );
  try {
    await assert.rejects(nested, (error) => error === unknown);
  } finally {
    turn.release();
  }
  await refused;
  await assert.rejects(
    chats.disclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000)),
    {
      status: 503,
    },
  );
}

void test("a Main alert that only reports run plumbing is not posted", () => {
  const notice = (...lines: string[]) =>
    ["[[GROGU_NOTIFICATION]]", ...lines, "[[/GROGU_NOTIFICATION]]"].join("\n");
  assert.equal(
    hasMemberFacingMainAlert(
      notice(
        "Posting to Main was blocked; no fetch was possible with an empty source list. Next check proposed in 30m.",
      ),
    ),
    false,
  );
  assert.equal(
    hasMemberFacingMainAlert(
      notice("It's unclear what changed, since no source or provider was budgeted."),
    ),
    false,
  );
  assert.equal(hasMemberFacingMainAlert(notice("🚋 Tram 28 is running again from 7 AM.")), true);
  // Ordinary words like a trip budget stay member-facing.
  assert.equal(
    hasMemberFacingMainAlert(notice("💶 Your Lisbon budget still fits two museum days.")),
    true,
  );
});

void test("a Main alert saved before filtering reads without run plumbing", () => {
  const saved = (...lines: string[]) => ["**From Course watch**", "", ...lines].join("\n");
  // One reworded line per kind of plumbing seen in saved Main alerts.
  const plumbing = [
    "- No host-authorized session reference existed for the post.",
    "- The source for this run was never budgeted.",
    "- Main posts were staged but held back.",
    "- I logged the uncertainty for later.",
    "- Next check proposed for 25m from now.",
    "- No new fetch was possible this time.",
  ];
  for (const line of plumbing) {
    assert.equal(
      memberFacingSavedAlertText(saved("🚋 Tram 28 runs again from 7 AM.", line)),
      "**From Course watch**\n\n🚋 Tram 28 runs again from 7 AM.",
      line,
    );
  }
  assert.equal(
    memberFacingSavedAlertText(saved(...plumbing)),
    "**From Course watch**\n\n✅ Nothing new to report.",
  );
  const clean = saved("🚋 Tram 28 runs again from 7 AM.", "", "- The Belém line is still closed.");
  assert.equal(memberFacingSavedAlertText(clean), clean);
});

void test("an unconfirmed transcript write refuses an already waiting exact chat fence", async () => {
  const disclosures = createProtectedChatDisclosures();
  const target = { ownerProfileId: "reply-owner", chatId: "reply-chat" };
  const otherTarget = { ...target, chatId: "other-chat" };
  const signal = new AbortController().signal;
  const native = Promise.withResolvers<void>();
  const write = disclosures.withTranscriptWrite(target, () => native.promise);
  const closing = disclosures.closeTrackedAdmission(target, signal);
  const failure = new SqliteWorkerError("Synthetic lost native outcome", "outcome-unknown");
  native.reject(failure);
  await assert.rejects(write, (error) => error === failure);
  await assert.rejects(closing, { status: 503, code: "unavailable" });
  await assert.rejects(disclosures.closeTrackedAdmission(target, signal), { status: 503 });
  const otherClosed = await disclosures.closeTrackedAdmission(otherTarget, signal);
  assert.equal(otherClosed.status, "closed");
  otherClosed.reopen();
});

void test("a retained callback can refuse close after its turn has finished", async () => {
  const disclosures = createProtectedChatDisclosures();
  const target = { ownerProfileId: "reply-owner", chatId: "reply-chat" };
  const admission = disclosures.admitTranscriptWrite(target);
  const native = Promise.withResolvers<void>();
  admission.observe(native.promise);
  admission.release();
  const signal = new AbortController().signal;
  const closing = disclosures.closeTrackedAdmission(target, signal);
  const otherClosed = await disclosures.closeTrackedAdmission(
    { ...target, chatId: "other-chat" },
    signal,
  );
  assert.equal(otherClosed.status, "closed");
  otherClosed.reopen();
  native.reject(new SqliteWorkerError("Synthetic lost native outcome", "outcome-unknown"));
  await assert.rejects(closing, { status: 503, code: "unavailable" });
  await assert.rejects(disclosures.closeTrackedAdmission(target, signal), { status: 503 });
});

void test("the first input names an unnamed chat without disturbing a manual name", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: "title-owner", assertCurrent() {} };
  const pending = await chats.create(authority);
  const original = await chats.readEntry(authority, pending.id);
  await chats.nameFromFirstInput(authority, original, "### Alpine\n\n**train** trip");
  await chats.nameFromFirstInput(authority, original, "Do not replace the first title");
  const named = await chats.read(authority, pending.id);
  assert.equal(named.title, "Alpine train trip");
  assert.equal(named.version, pending.version);

  const manual = await chats.create(authority);
  const before = await chats.readEntry(authority, manual.id);
  await chats.rename(authority, manual.id, manual.version, "New chat");
  await chats.nameFromFirstInput(authority, before, "Do not replace the manual title");
  assert.equal((await chats.read(authority, manual.id)).title, "New chat");
});

void test("default chat titles fit the first 48 characters without splitting words when possible", () => {
  assert.equal(chatTitleFromFirstInput("  \r\n\t "), "New chat");
  assert.equal(
    chatTitleFromFirstInput("## Plan\n\n**a trip** to [Oslo](https://example.test)"),
    "Plan a trip to Oslo",
  );
  assert.equal(
    chatTitleFromFirstInput("Plan a train trip from London to Edinburgh tomorrow"),
    "Plan a train trip from London to Edinburgh",
  );
  assert.equal(chatTitleFromFirstInput("a".repeat(60)), "a".repeat(48));
  assert.equal(chatTitleFromFirstInput(`${"a".repeat(47)}🙂`), "a".repeat(47));
});

void test("a chat saved with the removed Travel agent opens as Grogu", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: "travel-owner", assertCurrent() {} };
  const chat = await chats.create(authority, "My travel plan", "travel");
  assert.equal((await chats.read(authority, chat.id)).selectedAgentId, "grogu");
  assert.equal((await chats.reopen().read(authority, chat.id)).title, "My travel plan");
});

async function seedTransientChild(t: TestContext) {
  const { chats, authority: member, parent: main } = await seedSideParent(t);
  const owner = await acquireProtectedStateOwner(chats.env.OPENCLAW_STATE_DIR);
  assert.ok(owner);
  t.after(() => owner.release());
  const { profileId } = member;
  const authority = { profileId, assertCurrent: owner.assertCurrent };
  const parent = main;
  const scope = chats.scope(authority, parent.id);
  const childScope = { ...scope, sessionKey: `agent:protected:subagent:${randomUUID()}` };
  const result = await createInitialSubagentSession({
    cfg: {},
    requesterAgentId: scope.agentId,
    targetAgentId: scope.agentId,
    requesterInternalKey: scope.sessionKey,
    childSessionKey: childScope.sessionKey,
    expectedParentSessionId: parent.id,
    completionOwnerSessionKey: scope.sessionKey,
    transientLifetime: {
      parentSessionId: parent.id,
      parentSessionKey: scope.sessionKey,
      profileId,
    },
    creationPolicy: { actor: { type: "agent", id: scope.agentId } },
    incognito: false,
    collect: false,
    modelPatch: {},
  });
  if (result.status === "error") {
    assert.fail(result.error);
  }
  assert.ok(result.entry);
  const readChild = () => readSessionEntryReadOnlyInWorker({ ...childScope, projection: "full" });
  return {
    chats,
    authority,
    main,
    parent,
    scope,
    childScope,
    childId: result.entry.sessionId,
    readChild,
  };
}

void test("startup retires an orphaned transient child only with unambiguous ownership", async (t) => {
  const { chats, authority, parent, scope, childScope, childId, readChild } =
    await seedTransientChild(t);
  const files = await createAuthorizedUserFiles({
    ...authority,
    usersRoot: await root(path.join(chats.env.OPENCLAW_STATE_DIR, "users")),
    maxBytes: 64_000,
  });
  t.after(() => files.dispose());
  const filename = `chats/${childId}/work.txt`;
  await files.write(filename, "unfinished");
  const target = { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] };
  const removeGeneration = async (
    expectedSessionId: string,
    deleteTranscriptWithoutArchive = true,
  ) => {
    const result = await deleteSessionEntryLifecycle({
      ...scope,
      target,
      expectedSessionId,
      archiveTranscript: false,
      deleteTranscriptWithoutArchive,
    });
    assert.ok(result.deletedEntry);
  };
  const original = await chats.readEntry(authority, parent.id);
  const child = await readChild();
  assert.ok(child);
  const retained = async () => {
    assert.deepEqual(await chats.recoverTransient(authority.assertCurrent), {
      deleted: 0,
      skipped: 1,
    });
    assert.equal((await readChild())?.sessionId, childId);
    assert.equal(await files.readText(filename), "unfinished");
  };
  await removeGeneration(parent.id);
  for (const changed of [
    { sessionId: randomUUID() },
    { lifecycleRevision: randomUUID() },
    { createdActor: { type: "human", source: "profile", id: randomUUID() } as const },
  ]) {
    const entry = { ...original, ...changed };
    const replacement = await createSessionEntryWithTranscript(scope, () => ({ ok: true, entry }));
    assert.ok(replacement.ok);
    await retained();
    await removeGeneration(entry.sessionId);
  }
  const successor = { ...original, sessionId: randomUUID() };
  assert.ok(
    (await createSessionEntryWithTranscript(scope, () => ({ ok: true, entry: successor }))).ok,
  );
  await appendTranscriptMessages(
    { ...scope, sessionId: successor.sessionId },
    {
      messages: [{ message: { role: "user", content: "retained history", timestamp: Date.now() } }],
    },
  );
  await removeGeneration(successor.sessionId, false);
  await retained();
  assert.ok(
    (await createSessionEntryWithTranscript(scope, () => ({ ok: true, entry: successor }))).ok,
  );
  await removeGeneration(successor.sessionId);
  assert.deepEqual(await chats.recoverTransient(authority.assertCurrent), {
    deleted: 1,
    skipped: 0,
  });
  assert.equal(await readChild(), undefined);
  await assert.rejects(files.stat(filename), { code: "not-found" });

  assert.ok(
    (await createSessionEntryWithTranscript(scope, () => ({ ok: true, entry: original }))).ok,
  );
  for (const conflict of [
    { createdActor: { type: "human", source: "profile", id: randomUUID() } as const },
    { spawnedBySessionId: undefined, parentSessionLifecycleRevision: randomUUID() },
  ]) {
    const entry: typeof child = { ...child, sessionId: randomUUID(), ...conflict };
    const candidate = { ...childScope, sessionKey: `agent:protected:subagent:${randomUUID()}` };
    assert.ok((await createSessionEntryWithTranscript(candidate, () => ({ ok: true, entry }))).ok);
  }
  assert.deepEqual(await chats.recoverTransient(authority.assertCurrent), {
    deleted: 0,
    skipped: 2,
  });
  await removeGeneration(original.sessionId);
  assert.deepEqual(await chats.recoverTransient(authority.assertCurrent), {
    deleted: 0,
    skipped: 2,
  });
});

void test("a native turn saves the member message once before model dispatch", async (t) => {
  const chats = await createChats(t);
  let current = true;
  const authority = {
    profileId: randomUUID(),
    assertCurrent() {
      if (!current) {
        throw new Error("Request authority ended");
      }
    },
  };
  const chat = await chats.create(authority);
  const entry = await chats.readEntry(authority, chat.id);
  const request = {
    runId: randomUUID(),
    text: "A synthetic request.",
    timestamp: Date.now(),
    parentLifecycleRevision: entry.lifecycleRevision ?? null,
  };
  let charged = 0;
  await withTranscriptWriteBudget(
    (bytes) => (charged += bytes),
    async () => {
      await chats.saveUserMessage(authority, chat.id, request);
      const firstCharge = charged;
      await chats.saveUserMessage(authority, chat.id, request);
      assert.equal(charged, firstCharge);
    },
  );
  assert.ok(charged > 0, "The saved message was not charged to the request.");
  assert.deepEqual(
    (await chats.read(authority, chat.id)).messages.map(({ role, text }) => ({ role, text })),
    [{ role: "user", text: request.text }],
  );
  await assert.rejects(
    chats.saveUserMessage({ ...authority, profileId: randomUUID() }, chat.id, {
      ...request,
      runId: randomUUID(),
    }),
    { status: 404 },
  );
  await assert.rejects(
    withTranscriptWriteBudget(
      () => {
        throw new Error("Budget exhausted");
      },
      () => chats.saveUserMessage(authority, chat.id, { ...request, runId: randomUUID() }),
    ),
    /Budget exhausted/,
  );
  await assert.rejects(
    chats.saveUserMessage(authority, chat.id, {
      ...request,
      runId: randomUUID(),
      parentLifecycleRevision: randomUUID(),
    }),
    { code: "save_failed" },
  );
  assert.equal((await chats.read(authority, chat.id)).messages.length, 1);
  current = false;
  await assert.rejects(
    chats.saveUserMessage(authority, chat.id, { ...request, runId: randomUUID() }),
    /authority ended/,
  );
});

void test("saved tool fragments need completion in their own turn, not a child result", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: randomUUID(), assertCurrent() {} };
  const chat = await chats.create(authority);
  const scope = { ...chats.scope(authority, chat.id), sessionId: chat.id };
  const user = (text: string) => ({ role: "user", content: text, timestamp: Date.now() });
  const assistant = (
    text: string,
    stopReason: SessionTranscriptAssistantMessage["stopReason"] = "stop",
  ) =>
    ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-completions",
      provider: "sparky",
      model: "synthetic",
      usage: makeZeroUsageSnapshot(),
      stopReason,
      timestamp: Date.now(),
    }) satisfies SessionTranscriptAssistantMessage;
  const widget = {
    kind: "canvas",
    view: { id: `cv_${"a".repeat(32)}` },
    presentation: { title: "Synthetic route" },
  };
  const tool = (text: string, id: string, isWidget = false) => ({
    ...assistant(text, "toolUse"),
    content: [
      { type: "text", text },
      {
        type: "toolCall",
        id,
        name: isWidget ? "show_widget" : "web_search",
        arguments: isWidget
          ? { title: "Synthetic route", html: "<p>A route</p>" }
          : { query: "synthetic route" },
      },
    ],
  });
  const result = (id: string, isWidget = false) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: isWidget ? "show_widget" : "web_search",
    content: [{ type: "text", text: "Saved" }],
    details: isWidget ? widget : { results: [] },
    isError: false,
    timestamp: Date.now(),
  });
  const append = (messages: unknown[]) =>
    appendTranscriptMessages(scope, { messages: messages.map((message) => ({ message })) });

  await append([
    user("A normal completed turn"),
    tool("Looking for a route.", "search"),
    result("search"),
    tool("", "widget", true),
    result("widget", true),
    assistant("The route is ready."),
    user("An unfinished parent turn"),
    tool("Still working.", "unfinished"),
    result("unfinished"),
  ]);
  const historicalRunId = randomUUID();
  await append([
    {
      ...assistant(""),
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
      model: OPENCLAW_DELIVERY_MIRROR_MODEL,
      protectedSpecialistTask: {
        taskId: randomUUID(),
        attemptId: randomUUID(),
        parentRunId: randomUUID(),
        runId: historicalRunId,
        agentId: "research",
        selectedAgentId: "research",
        provider: "sparky",
        model: "synthetic",
        state: "complete",
        text: "Synthetic archived task",
        attachments: [],
        images: [],
      },
    },
    {
      ...assistant("A separate child result."),
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
      model: "protected-child",
      protectedAgentId: "research",
      protectedChildRunId: historicalRunId,
    },
  ]);
  await append([
    user("A tool-only completed turn"),
    tool("Preparing a widget.", "prepare"),
    result("prepare"),
    tool("", "terminal-widget", true),
    result("terminal-widget", true),
    {
      ...assistant(""),
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
      model: OPENCLAW_DELIVERY_MIRROR_MODEL,
      protectedTerminalCompletion: "tool-batch",
    },
    user("A turn with a real failure before recovery"),
    { ...assistant("", "error"), errorMessage: "Synthetic provider failure" },
    tool("Trying the next step.", "retry"),
    result("retry"),
    assistant("Recovered."),
    user("An interrupted turn"),
    tool("This step did not finish.", "interrupted"),
    assistant("Cancelled.", "aborted"),
    user("A later successful turn"),
    assistant("Done."),
  ]);

  const projected = await chats.read(authority, chat.id);
  const replies = projected.messages.filter((message) => message.role === "assistant");
  const historicalReply = replies.find((message) => message.text === "A separate child result.");
  assert.ok(historicalReply);
  assert.equal(historicalReply.agentId, "research");
  assert.equal(historicalReply.runId, historicalRunId);
  assert.equal("specialistTasks" in projected || "specialistTask" in historicalReply, false);
  assert.deepEqual(
    replies.map(({ status }) => status),
    [
      "complete",
      "complete",
      "failed",
      "complete",
      "complete",
      "complete",
      "failed",
      "complete",
      "complete",
      "failed",
      "interrupted",
      "complete",
    ],
  );
  assert.deepEqual(
    replies
      .filter(({ widgets }) => widgets?.length)
      .map(({ text, status, widgets }) => ({
        text,
        status,
        widgets,
      })),
    [
      {
        text: "The route is ready.",
        status: "complete",
        widgets: [{ id: widget.view.id, title: widget.presentation.title }],
      },
      {
        text: "",
        status: "complete",
        widgets: [{ id: widget.view.id, title: widget.presentation.title }],
      },
    ],
  );
});

async function seedSideParent(t: TestContext) {
  const chats = await createChats(t);
  const authority = { profileId: randomUUID(), assertCurrent() {} };
  const parent = await chats.create(authority);
  const assistant = (text: string) =>
    ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-completions",
      provider: "sparky",
      model: "synthetic",
      usage: makeZeroUsageSnapshot(),
      stopReason: "stop",
      timestamp: Date.now(),
    }) satisfies SessionTranscriptAssistantMessage;
  const append = (chatId: string, messages: unknown[]) =>
    appendTranscriptMessages(
      { ...chats.scope(authority, chatId), sessionId: chatId },
      { messages: messages.map((message) => ({ message })) },
    );
  const user = (text: string) => ({ role: "user", content: text, timestamp: Date.now() });
  const rawEvents = (chatId: string) =>
    loadTranscriptEvents({ ...chats.scope(authority, chatId), sessionId: chatId });
  return { chats, authority, parent, append, user, assistant, rawEvents };
}

void test("saved native fallback metadata works without an artifact and yields to a selection artifact", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  const nativeAnswer = (text: string) => ({
    ...assistant(text),
    idempotencyKey: `protected-native:${randomUUID()}`,
    answeringModel: { provider: "github-copilot", id: "native-fallback" },
    fallbackReason: "rate_limit",
  });
  const artifactModel = { provider: "sparky", id: "artifact-fallback" };
  const requestedModel = { provider: "github-copilot", id: "artifact-primary" };
  await append(parent.id, [
    user("Native reply?"),
    nativeAnswer("Earlier native reply."),
    user("Artifact reply?"),
    nativeAnswer("Reply with an artifact."),
    {
      ...assistant(""),
      content: [],
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
      model: "protected-model-selection",
      protectedAnsweringModel: artifactModel,
      protectedFallbackReason: "overloaded",
      protectedRequestedModel: requestedModel,
    },
  ]);
  const { messages } = await chats.reopen().read(authority, parent.id);
  const [native, artifact] = messages.filter(({ role }) => role === "assistant");
  assert.deepEqual(native?.answeringModel, { provider: "github-copilot", id: "native-fallback" });
  assert.equal(native?.fallbackReason, "rate_limit");
  assert.equal(native?.requestedModel, undefined);
  assert.deepEqual(artifact?.answeringModel, artifactModel);
  assert.equal(artifact?.fallbackReason, "overloaded");
  assert.deepEqual(artifact?.requestedModel, requestedModel);
});

void test("saved native tools retain their names and script refusal messages after reload", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  const call = (name: string, id: string) => ({
    ...assistant(""),
    content: [{ type: "toolCall", id, name, arguments: {} }],
    stopReason: "toolUse",
    excludeFromContext: true,
    idempotencyKey: `protected-native:${id}:call`,
  });
  await append(parent.id, [
    user("Run a synthetic check"),
    call("bash", "call-bash"),
    { role: "toolResult", toolName: "bash", toolCallId: "call-bash", content: [] },
    call("script_execute", "call-script"),
    {
      role: "toolResult",
      toolName: "script_execute",
      toolCallId: "call-script",
      content: [],
      details: { error: "script_workspace_busy" },
    },
    assistant("The synthetic check finished."),
  ]);
  const { messages } = await chats.reopen().read(authority, parent.id);
  const [bash, script] = messages.find(({ role }) => role === "assistant")?.activity ?? [];
  assert.equal(bash?.tool, "bash");
  assert.equal(bash?.label, "Using a tool");
  assert.equal(script?.tool, "Script");
  assert.equal(script?.status, "failed");
  assert.equal(script?.script?.kind, "error");
  assert.match(script?.script?.text ?? "", /script workspace is busy/u);
});

void test("Research cards preserve native receipt time on replay without replacing model usage", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  await append(parent.id, [
    user("A synthetic question"),
    { ...assistant("A model reply"), usage: { input: 8, output: 3 } },
  ]);
  const beforeCard = Date.now();
  const input = {
    operationId: "synthetic-research-card",
    text: "A committed Research finding.",
    expectedLifecycleRevision:
      (await chats.readEntry(authority, parent.id)).lifecycleRevision ?? null,
  };
  const first = await chats.appendConversationMessage(authority, parent.id, input);
  assert.ok(first.completedAtMs >= beforeCard);
  t.mock.method(Date, "now", () => first.completedAtMs + 60_000);
  const replay = await chats.appendConversationMessage(authority, parent.id, input);
  assert.equal(replay.messageId, first.messageId);
  assert.equal(replay.completedAtMs, first.completedAtMs);
  const saved = await chats.readWithUsage(authority, parent.id);
  assert.deepEqual(
    saved.chat.messages.map((message) => ({ id: message.id, text: message.text })).slice(-1),
    [{ id: first.messageId, text: input.text }],
  );
  assert.equal(saved.chat.messages.length, 3);
  assert.deepEqual(saved.usage, {
    contextTokens: 8,
    inputTokens: 8,
    outputTokens: 3,
    provider: "sparky",
    model: "synthetic",
  });
  const scope = chats.scope(authority, parent.id);
  await deleteSessionEntryLifecycle({
    ...scope,
    target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
    expectedSessionId: parent.id,
    archiveTranscript: false,
    deleteTranscriptWithoutArchive: true,
  });
  await chats.create(authority, "Replacement", "grogu", undefined, undefined, {
    chatId: parent.id,
    kind: "reply",
  });
  await assert.rejects(
    chats.appendConversationMessage(authority, parent.id, input),
    (error) => error instanceof ProtectedError && error.code === "delivery_pending",
  );
  assert.equal((await chats.readWithUsage(authority, parent.id)).chat.messages.length, 0);
});

void test("latest run input includes cached prompt reads and writes", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  for (const usage of [
    { input: 3, output: 234, cacheRead: 81_897, cacheWrite: 0 },
    { input: 0, output: 234, cacheRead: 80_000, cacheWrite: 1_900 },
    {
      input_tokens: 81_900,
      output_tokens: 234,
      input_tokens_details: { cached_tokens: 80_000, cache_write_tokens: 1_897 },
    },
  ]) {
    await append(parent.id, [user("A cached question"), { ...assistant("A reply"), usage }]);
    assert.deepEqual((await chats.readWithUsage(authority, parent.id)).usage, {
      contextTokens: 81_900,
      inputTokens: 81_900,
      outputTokens: 234,
      provider: "sparky",
      model: "synthetic",
    });
  }
});

void test("latest run tokens sum model requests without counting tools, receipts or earlier turns", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  await append(parent.id, [
    user("An earlier run"),
    { ...assistant("Earlier reply"), usage: { input: 50_000, output: 5_000 } },
    user("A run with a tool"),
    {
      ...assistant("Checking."),
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "Check the synthetic source." },
        { type: "toolCall", id: "lookup", name: "web_search", arguments: { query: "synthetic" } },
      ],
      usage: { input: 3, cacheRead: 80_000, cacheWrite: 2_000, output: 100, reasoningTokens: 60 },
    },
    {
      role: "toolResult",
      toolCallId: "lookup",
      toolName: "web_search",
      content: [{ type: "text", text: "Synthetic result" }],
      usage: { input: 90_000, output: 9_000 },
      isError: false,
      timestamp: Date.now(),
    },
    {
      ...assistant("The final visible answer."),
      usage: { input: 10, cacheRead: 82_000, output: 234, reasoningTokens: 34 },
    },
  ]);
  assert.deepEqual((await chats.readWithUsage(authority, parent.id)).usage, {
    contextTokens: 82_010,
    inputTokens: 164_013,
    outputTokens: 334,
    provider: "sparky",
    model: "synthetic",
  });

  await append(parent.id, [
    user("A later tool-only run"),
    {
      ...assistant("Preparing."),
      stopReason: "toolUse",
      usage: { input: 0, cacheRead: 500, cacheWrite: 50, output: 40 },
    },
    {
      ...assistant(""),
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
      model: OPENCLAW_DELIVERY_MIRROR_MODEL,
      protectedTerminalCompletion: "tool-batch",
    },
  ]);
  assert.deepEqual((await chats.readWithUsage(authority, parent.id)).usage, {
    contextTokens: 550,
    inputTokens: 550,
    outputTokens: 40,
    provider: "sparky",
    model: "synthetic",
  });
});

void test("hidden retry prompts stay out of the member's turn and its reply", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  const hidden = (text: string) => ({
    ...user(text),
    provenance: { kind: "internal_system" },
    display: false,
  });
  const continuation = "Continue the current task from the existing transcript.";
  const firstRetry = `[Earlier unanswered user message.]\nNot just overnight\n\n${continuation}`;
  await append(parent.id, [
    user("Not just overnight"),
    hidden(firstRetry),
    hidden(`[Queued user message from a previous active turn.]\n${firstRetry}\n\n${continuation}`),
    { ...assistant("Updated the draft."), usage: { input: 40, output: 7 } },
  ]);
  const { chat } = await chats.readWithUsage(authority, parent.id);
  assert.deepEqual(
    chat.messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: "Not just overnight" },
      { role: "assistant", text: "Updated the draft." },
    ],
  );
});

void test("Copilot tool calls without reasoning keep distinct live and saved activities", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  // Responses pairs the call ID with an opaque item ID, including on the tool result.
  const prefix = `call_lookup|${"A".repeat(256)}`;
  const ids = [`${prefix}1`, `${prefix}2`];
  const live = ids.map((id) => {
    const item = projectActivity("web_fetch", id, "running");
    assert.ok(item, "the client receives a start even without a reasoning event");
    assert.ok(item.id.length <= 256);
    return item;
  });
  assert.notEqual(live[0]?.id, live[1]?.id);

  const reply = { ...assistant("Finished."), provider: "github-copilot", api: "openai-responses" };
  await append(parent.id, [
    user("Fetch both sources."),
    {
      ...reply,
      stopReason: "toolUse",
      content: ids.map((id) => ({ type: "toolCall", id, name: "web_fetch", arguments: {} })),
    },
    ...ids.map((toolCallId, i) => ({
      role: "toolResult",
      toolCallId,
      toolName: "web_fetch",
      content: [{ type: "text", text: "Result" }],
      isError: i === 1,
      timestamp: Date.now(),
    })),
    reply,
  ]);
  const saved = (await chats.read(authority, parent.id)).messages.at(-1);
  assert.deepEqual(
    saved?.activity?.map(({ id, status }) => [id, status]),
    [
      [live[0]?.id, "done"],
      [live[1]?.id, "failed"],
    ],
  );
  assert.equal(saved?.reasoning, undefined);
});

void test("a retained chat projection excludes an overlapping append and refuses a rewritten prefix", async (t) => {
  const { chats, authority, parent, append, user, assistant, rawEvents } = await seedSideParent(t);
  await append(parent.id, [user("Original question"), assistant("Original answer")]);
  const source = (await chats.list(authority)).find(({ id }) => id === parent.id);
  assert.ok(source);
  const reference = captureProtectedReportChatReference(
    await rawEvents(parent.id),
    [],
    0,
    source.title,
  );
  await chats.rename(authority, parent.id, source.version, "Later title");
  const heldReply = holdNextNativeAppendReply(t, parent.id);
  const writing = append(parent.id, [user("Later question"), assistant("Later derived answer")]);
  const releaseReply = await Promise.race([
    heldReply,
    writing.then(() => assert.fail("Expected the native append receipt")),
  ]);
  try {
    const retained = await chats
      .reopen()
      .readRetainedReportChatSource(authority, parent.id, reference);
    assert.deepEqual(
      retained?.chat.messages.map(({ text }) => text),
      ["Original question", "Original answer"],
    );
    assert.equal(retained?.chat.title, source.title);
  } finally {
    releaseReply();
    await writing;
  }

  const events = await rawEvents(parent.id);
  const replacedIndex = events.findIndex(
    (event) =>
      isRecord(event) &&
      event.type === "message" &&
      isRecord(event.message) &&
      event.message.role === "user",
  );
  const original = events[replacedIndex];
  assert.ok(isRecord(original) && original.type === "message" && isRecord(original.message));
  events[replacedIndex] = {
    ...original,
    message: { ...original.message, content: "Rewritten question" },
  };
  await replaceTranscriptEvents(
    { ...chats.scope(authority, parent.id), sessionId: parent.id },
    events,
  );
  assert.equal(
    await chats.reopen().readRetainedReportChatSource(authority, parent.id, reference),
    undefined,
  );
});

void test("a pinned shared chat reads only the verified native history, without live metadata or assets", async (t) => {
  const { chats, authority, parent, append, user, assistant, rawEvents } = await seedSideParent(t);
  const scope = { ...chats.scope(authority, parent.id), sessionId: parent.id };
  const attachment = {
    id: `${parent.id}~attachment-1.txt`,
    name: "note.txt",
    mimeType: "text/plain",
    size: 4,
    kind: "document" as const,
  };
  await append(parent.id, [
    protectedUserMessage({
      text: "A shared question",
      runId: randomUUID(),
      attachments: [{ metadata: attachment, bytes: Buffer.from("note") }],
    }),
    assistant("A shared answer"),
  ]);
  const original = (await chats.list(authority)).find(({ id }) => id === parent.id);
  assert.ok(original);
  const events = await rawEvents(parent.id);
  const [questionId, answerId] = events.flatMap((event) =>
    isRecord(event) && event.type === "message" && typeof event.id === "string" ? [event.id] : [],
  );
  assert.ok(questionId && answerId);
  const { generation } = await readSessionTranscriptWatermarkAsync(scope);
  assert.ok(generation);
  const epoch = randomUUID();
  await patchSessionEntryCore(scope, () => ({ protectedShareDisclosureEpoch: epoch }), {
    preserveActivity: true,
  });
  const reference = {
    epoch,
    eventCount: events.length,
    digest: digestTranscriptRecords(events),
    generation,
    title: original.title,
    updatedAt: original.updatedAt,
  };
  await assert.rejects(chats.read(authority, parent.id), { code: "chat_conflict" });
  await chats.rename(authority, parent.id, original.version, "Later title");
  await append(parent.id, [user("Later question"), assistant("Later private answer")]);

  const read = (ref = reference) => chats.reopen().readPinnedSharedChat(authority, parent.id, ref);
  assert.deepEqual(await read(), {
    id: original.id,
    title: original.title,
    updatedAt: original.updatedAt,
    version: original.version,
    messages: [
      { id: questionId, role: "user", text: "A shared question" },
      {
        id: answerId,
        role: "assistant",
        text: "A shared answer",
        status: "complete",
      },
    ],
  });
  assert.equal(
    (await chats.list(authority)).find(({ id }) => id === parent.id)?.title,
    "Later title",
  );
  assert.equal(await read({ ...reference, digest: "0".repeat(64) }), undefined);
  assert.equal(await read({ ...reference, eventCount: 0 }), undefined);

  await replaceTranscriptEvents(scope, events);
  assert.equal(await read(), undefined, "the same digest does not authorize a replaced history");
});

void test("refusing a missing or foreign chat keeps the session read workers running", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: randomUUID(), assertCurrent() {} };
  const chat = await chats.create(authority);
  const lanes = [historyLane, projectionLane, targetDiscoveryLane];
  const workersStarted = () => lanes.map(({ pool }) => pool.getSnapshot().workersCreated);
  // The first read starts the workers; a retired worker would start again on the next read.
  await chats.readEntry(authority, chat.id);
  const before = workersStarted();
  await assert.rejects(chats.readEntry(authority, randomUUID()), { status: 404 });
  await assert.rejects(chats.readEntry({ profileId: randomUUID(), assertCurrent() {} }, chat.id), {
    status: 404,
  });
  assert.equal((await chats.readEntry(authority, chat.id)).sessionId, chat.id);
  assert.deepEqual(workersStarted(), before);
});
