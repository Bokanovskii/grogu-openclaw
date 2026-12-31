import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createInitialSubagentSession } from "../../src/agents/subagents/spawn/subagent-spawn-session-patch.js";
import {
  createSessionEntryWithTranscript,
  deleteSessionEntryLifecycle,
} from "../../src/config/sessions/session-accessor.js";
import { appendTranscriptMessages } from "../../src/config/sessions/session-accessor.transcript-turn.js";
import { readSessionEntryReadOnlyInWorker } from "../../src/config/sessions/session-entry-read-runtime.js";
import {
  historyLane,
  projectionLane,
  targetDiscoveryLane,
} from "../../src/config/sessions/session-transcript-worker-resources.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { SqliteWorkerError } from "../../src/infra/sqlite-worker-contract.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db-cache.js";
import { isProtectedRunDetails } from "../../src/state/protected-run-details.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { selectConversationLedgerPosts } from "./automation-notification-text.js";
import { createProtectedChatDisclosures } from "./chat-disclosures.js";
import { chatWorkingFiles } from "./chat-files.js";
import {
  chatTitleFromFirstInput,
  createProtectedChats,
  hasMemberFacingMainAlert,
  mainAlertRefusal,
  memberFacingSavedAlertText,
  protectedConversationId,
  type CommittedSdkReply,
} from "./chats.js";
import { ProtectedError } from "./errors.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { holdNextNativeReply } from "./native-worker-reply.test-support.js";
import type { SdkJournalGeneration } from "./sdk-journal-snapshot.js";
import { openCommittedSdkJournal, publishSdkJournalSnapshot } from "./sdk-journal-storage.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import type { JournalPageFallbackReason, JournalSaveFacts } from "./telemetry-contract.js";
import { digestTranscriptRecords } from "./transcript-prefix.js";
import { journalPublishFailure } from "./turn-diagnostics.js";

async function createChats(
  t: TestContext,
  maxChatsPerUser = 3,
  noteJournalPageFallback?: (reason: JournalPageFallbackReason) => void,
) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "protected-chat-"));
  const usersDir = path.join(stateDir, "users");
  // Reader workers can outlive a database. Retire them before removing its files or key.
  t.after(() => closeOpenClawStateDatabaseAsync());
  await mkdir(usersDir);
  if (noteJournalPageFallback) {
    await useTestStorageKey(t, stateDir);
    await prepareProtectedSharedState(stateDir, () => {});
  } else {
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    t.after(() => {
      if (previousStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previousStateDir;
      }
    });
  }
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const options = {
    stateDir,
    maxChatsPerUser,
    agentCatalog: createProtectedAgentCatalog(),
    usersRoot: await root(usersDir),
    maxFileBytes: 64_000,
    chatDisclosures: createProtectedChatDisclosures(),
    noteJournalPageFallback,
  };
  return Object.assign(createProtectedChats(options), {
    disclosures: options.chatDisclosures,
    reopen: () => createProtectedChats(options),
    usersRoot: options.usersRoot,
  });
}

test("a first SDK message creates the recoverable chat before its reply is published", async (t) => {
  const chats = await createChats(t, 8);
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
  const sourceSha256 = createHash("sha256")
    .update("SDK input before image transformation")
    .digest("hex");
  const rendered = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=",
    "base64",
  );
  const modelImages = [{ mimeType: "image/png", sha256: sourceSha256 }];
  const reference = {
    assetId: `image-2048:sha256:${sourceSha256}`,
    mimeType: "image/png",
    byteLength: rendered.length,
  };
  const image = {
    type: "session.binary_asset",
    id: randomUUID(),
    data: { ...reference, type: "image", data: rendered.toString("base64") },
  };
  const worker = { bootGeneration: randomUUID(), workspaceId: randomUUID(), jobId: randomUUID() };
  const saves = new Map<string, JournalSaveFacts>();
  let savedReply: CommittedSdkReply | undefined;
  const prepare = async (id: string, request = requestId) =>
    chats.prepareSdkJournalTurn({
      onReplyCommitted: (reply) => {
        savedReply = reply;
      },
      authority,
      chatId: id,
      expectedGeneration: null,
      firstEntry: await chats.prepareFirstTurnEntry(
        authority,
        request,
        "New chat",
        "grogu",
        () => id,
      ),
      worker,
      readWorkerFence: () => worker,
      files,
      noteJournalSave: (stage, facts) => saves.set(stage, facts),
      retainForRecovery: () => assert.fail("The test journal must settle."),
    });
  const admitted = await prepare(chatId);
  assert.equal(admitted.opening.restore, undefined);
  const user = {
    type: "user.message",
    id: randomUUID(),
    data: {
      messageId,
      clientTurnId: requestId,
      content: userText,
      attachments: [{ ...reference, type: "blob" }],
    },
  };
  const snapshot = (leaseId: string, ...events: object[]) => {
    const sources = {
      "events.jsonl": Buffer.from(events.map((event) => `${JSON.stringify(event)}\n`).join("")),
      "workspace.yaml": Buffer.from("fixture: true\n"),
    };
    return {
      manifest: {
        leaseId,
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
  await t.test(
    "reports the rejected checkpoint shape without retaining journal contents",
    async () => {
      const refusedChat = randomUUID();
      const refused = await prepare(refusedChat);
      assert.ok(refused.publishFirstMessage);
      const bad = snapshot(refused.opening.leaseId, {
        ...user,
        data: {
          ...user.data,
          attachments: [
            { type: "file", path: "private-name.jpg" },
            {
              type: "blob",
              assetId: `sha256:${"a".repeat(64)}`,
              mimeType: "image/jpeg",
              byteLength: 100,
            },
          ],
        },
      });
      await assert.rejects(
        refused.publishFirstMessage(bad.manifest, bad.read, {
          messageId,
          requestId,
          runId: randomUUID(),
          userText,
          modelImages: Array.from({ length: 2 }, () => ({
            mimeType: "image/jpeg",
            sha256: "a".repeat(64),
          })),
        }),
        (error: unknown) => {
          const journalFailure = journalPublishFailure(error);
          assert.deepEqual(journalFailure, {
            phase: "journal_publish",
            reason: "projection_mismatch",
            mismatch: "attachments",
            checkpointAttachments: {
              expected: 2,
              entries: 2,
              references: 1,
              projected: 0,
              rejected: "entry_type",
            },
          });
          assert.ok(isProtectedRunDetails({ journalFailure }));
          return true;
        },
      );
      await assert.rejects(chats.read(authority, refusedChat), { status: 404 });
    },
  );
  for (const [reason, record, expected] of [
    ["different SDK input", image, [{ mimeType: "image/png", sha256: "f".repeat(64) }]],
    [
      "different recorded MIME type",
      { ...image, data: { ...image.data, mimeType: "image/jpeg" } },
      modelImages,
    ],
  ] as const) {
    await t.test(`refuses a derived image with a ${reason}`, async () => {
      const refusedChat = randomUUID();
      const refused = await prepare(refusedChat);
      assert.ok(refused.publishFirstMessage);
      const bad = snapshot(refused.opening.leaseId, record, user);
      await assert.rejects(
        refused.publishFirstMessage(bad.manifest, bad.read, {
          messageId,
          requestId,
          runId: randomUUID(),
          userText,
          modelImages: expected,
        }),
        { mismatch: "attachments" },
      );
      await assert.rejects(chats.read(authority, refusedChat), { status: 404 });
    });
  }
  await assert.rejects(chats.read(authority, chatId), { status: 404 });
  const first = snapshot(admitted.opening.leaseId, image, user);
  const posts = Array.from({ length: 12 }, (_, index) => ({
    sequence: index + 1,
    text: `Synthetic alert ${index + 1}`,
  }));
  const selected = selectConversationLedgerPosts(posts, 0);
  assert.deepEqual(selected.posts, posts.slice(2));
  assert.ok(admitted.publishFirstMessage);
  const read = files.read.bind(files);
  const journalReads = t.mock.method(files, "read", (...args: Parameters<typeof read>) =>
    read(...args),
  );
  await admitted.publishFirstMessage(first.manifest, first.read, {
    messageId,
    requestId,
    runId: randomUUID(),
    userText,
    modelImages,
    mainPostSequence: selected.through,
  });
  const firstBytes = first.manifest.files.reduce((bytes, file) => bytes + file.bytes, 0);
  assert.partialDeepStrictEqual(saves.get("first_message"), {
    journal_bytes: firstBytes,
    written_bytes: firstBytes,
    staging: {
      worker_bytes: firstBytes,
      prior_format: "none",
      shared_prefix: false,
    },
    verification: "whole",
    reason: "first_message",
  });
  assert.equal(
    journalReads.mock.calls.filter(({ arguments: [name] }) => name.includes("/events.jsonl/"))
      .length,
    1,
    "First-message acknowledgment must not read back the verified checkpoint.",
  );
  const savedCheckpoint = await chats.readEntry(authority, chatId);
  const legacyEntry = structuredClone(savedCheckpoint);
  assert.ok(legacyEntry.protectedSdkJournal);
  delete legacyEntry.protectedSdkJournal.visibleRequestIds;
  assert.equal(await chats.reopen().hasSavedTurnRequest(authority, legacyEntry, requestId), true);
  const checkReopenedRequest = async () => {
    const reopened = chats.reopen();
    const entry = await reopened.readEntry(authority, chatId);
    // Opening the journal's file scope is the first step of any journal read.
    const fileScope = t.mock.method(chats.usersRoot, "stat", () =>
      assert.fail("Retry lookup must not open the saved journal."),
    );
    try {
      assert.equal(await reopened.hasSavedTurnRequest(authority, entry, requestId), true);
      assert.equal(await reopened.hasSavedTurnRequest(authority, entry, randomUUID()), false);
    } finally {
      fileScope.mock.restore();
    }
  };
  await checkReopenedRequest();
  const highWaterMark = savedCheckpoint.protectedSdkJournal?.importedIdentities?.find(
    ([, item]) => item.id === messageId,
  )?.[1].mainPostSequence;
  assert.equal(highWaterMark, 12);
  const newer = { sequence: 13, text: "Newer synthetic alert" };
  assert.deepEqual(selectConversationLedgerPosts([...posts, newer], highWaterMark), {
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
  const imageFilename = `sdk-image-${user.id}-0`;
  assert.deepEqual(
    await chats.readSdkJournalImage(authority, chatId, imageFilename, files, async () => {}),
    { bytes: rendered, mimeType: "image/png" },
  );
  const changedRender = {
    ...files,
    async read(name: string) {
      const bytes = await files.read(name);
      const base64 = rendered.toString("base64");
      return Buffer.from(bytes.toString().replace(base64, `A${base64.slice(1)}`));
    },
  };
  await assert.rejects(
    chats.readSdkJournalImage(authority, chatId, imageFilename, changedRender, async () => {}),
    { code: "journal_damaged" },
  );
  await assert.rejects(
    chats.prepareFirstTurnEntry(authority, requestId, "Duplicate", "grogu", () => chatId),
    { code: "turn_already_admitted" },
  );
  const firstChunk = "Here is what I found.";
  const lastChunk = "Synthetic answer.";
  const answer = `${firstChunk}\n\n${lastChunk}`;
  const preamble = "I’ll check the source.";
  const toolTurnId = randomUUID();
  const steeringId = randomUUID();
  const steeringText = "Add a detail.";
  const forkTail: object[] = [
    { type: "session.resume", id: randomUUID(), data: { fixture: "x".repeat(12_000) } },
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
    { type: "assistant.message", id: randomUUID(), data: { turnId, content: firstChunk } },
    { type: "assistant.message", id: randomUUID(), data: { turnId, content: lastChunk } },
    { type: "assistant.turn_end", id: randomUUID(), data: { turnId } },
  ];
  const firstTail = forkTail.toSpliced(-3, 0, {
    type: "user.message",
    id: randomUUID(),
    data: {
      messageId: randomUUID(),
      clientTurnId: steeringId,
      delivery: "steering",
      turnId,
      content: steeringText,
    },
  });
  const completed = snapshot(admitted.opening.leaseId, image, user, ...firstTail);
  await admitted.publish(completed.manifest, completed.read, {
    requestId,
    userText,
    answer,
    steering: new Map([[steeringId, steeringText]]),
  });
  const completedBytes = completed.manifest.files.reduce((bytes, file) => bytes + file.bytes, 0);
  assert.partialDeepStrictEqual(saves.get("reply"), {
    journal_bytes: completedBytes,
    written_bytes: completedBytes,
    staging: {
      prior_format: "chunked",
      shared_prefix: false,
    },
    verification: "whole",
    reason: "first_message_reply",
  });
  for (const facts of [saves.get("first_message"), saves.get("reply")]) {
    assert.ok(facts);
    const staging = facts.staging;
    assert.ok(staging);
    assert.equal(facts.stored_prefix_check_ms, 0);
    for (const value of [
      facts.seal_check_ms,
      facts.record_read_ms,
      facts.projection_ms,
      facts.access_check_ms,
      staging.elapsed_ms,
      staging.worker_read_ms,
      staging.chunk_write_ms,
      staging.chunk_hash_ms,
      staging.flush_ms,
    ]) {
      assert.ok(Number.isInteger(value) && value >= 0);
    }
  }
  assert.ok(completed.manifest.files[0]!.bytes >= first.manifest.files[0]!.bytes * 10);
  const fileReadsAfterCommit = journalReads.mock.calls.length;
  const cachedAfterCommit = await chats.readSdkJournalProjection(authority, chatId, files);
  assert.equal(cachedAfterCommit?.messages.at(-1)?.text, answer);
  assert.equal(journalReads.mock.calls.length, fileReadsAfterCommit);
  await checkReopenedRequest();
  assert.deepEqual(
    (await chats.read(authority, chatId)).messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: userText },
      { role: "user", text: steeringText },
      { role: "assistant", text: answer },
    ],
  );
  const orphanGeneration = randomUUID();
  const journalRoot = `chats/${chatId}/sdk-journal`;
  await files.create(`${journalRoot}/${orphanGeneration}/events.jsonl/0`, "abandoned");
  assert.equal(await chats.recoverSdkJournals(authority.assertCurrent), 1);
  assert.ok(!(await files.list(journalRoot)).includes(orphanGeneration));
  chats.clearSdkJournalProjection({ profileId: authority.profileId, chatId });
  assert.equal((await chats.read(authority, chatId)).messages.at(-1)?.text, answer);
  const saved = (await chats.readEntry(authority, chatId)).protectedSdkJournal;
  assert.ok(saved);
  const followup = await chats.prepareSdkJournalTurn({
    authority,
    chatId,
    expectedGeneration: saved.generation,
    worker,
    readWorkerFence: () => worker,
    files,
    noteJournalSave: (_stage, facts) => saves.set("reply", facts),
    retainForRecovery: () => assert.fail("The test journal must settle."),
  });
  const followupRequest = randomUUID();
  const followupMessage = randomUUID();
  const followupTurn = randomUUID();
  const followupText = "Synthetic follow-up.";
  const followupAnswer = "Synthetic follow-up reply.";
  const followupTail = [
    {
      type: "user.message",
      id: randomUUID(),
      data: {
        messageId: followupMessage,
        clientTurnId: followupRequest,
        content: followupText,
      },
    },
    { type: "assistant.turn_start", id: randomUUID(), data: { turnId: followupTurn } },
    {
      type: "assistant.message",
      id: randomUUID(),
      data: {
        turnId: followupTurn,
        originatingMessageId: followupMessage,
        content: followupAnswer,
      },
    },
    { type: "assistant.turn_end", id: randomUUID(), data: { turnId: followupTurn } },
  ];
  const appended = snapshot(followup.opening.leaseId, image, user, ...firstTail, ...followupTail);
  await followup.publish(appended.manifest, appended.read, {
    requestId: followupRequest,
    userText: followupText,
    answer: followupAnswer,
  });
  assert.equal(saves.get("reply")?.verification, "append");
  const afterAppendReads = journalReads.mock.calls.length;
  const warmed = await chats.readSdkJournalProjection(authority, chatId, files);
  assert.equal(journalReads.mock.calls.length, afterAppendReads);
  assert.deepEqual(warmed, await chats.reopen().readSdkJournalProjection(authority, chatId, files));
  const savedFollowup = (await chats.readEntry(authority, chatId)).protectedSdkJournal;
  assert.ok(savedFollowup);
  const suffixRefusals: string[] = [];
  const rejected = await chats.prepareSdkJournalTurn({
    authority,
    chatId,
    expectedGeneration: savedFollowup.generation,
    worker,
    readWorkerFence: () => worker,
    files,
    noteJournalReplySuffixRefusal: (reason) => suffixRefusals.push(reason),
    retainForRecovery: () => assert.fail("The rejected journal must settle."),
  });
  const changedHistory = snapshot(
    rejected.opening.leaseId,
    image,
    user,
    ...firstTail,
    ...followupTail,
    {
      type: "assistant.message",
      id: randomUUID(),
      data: { originatingMessageId: followupMessage, content: "Edit an older reply." },
    },
  );
  await assert.rejects(
    rejected.publish(changedHistory.manifest, changedHistory.read, {
      requestId: randomUUID(),
      userText: "New question.",
      answer: "New answer.",
    }),
    { mismatch: "history" },
  );
  assert.deepEqual(suffixRefusals, ["suffix_prior_user_reference"]);
  assert.equal(
    (await chats.readEntry(authority, chatId)).protectedSdkJournal?.generation,
    savedFollowup.generation,
  );
  await t.test(
    "a steered first reply is saved, also when the guest reports other text",
    async () => {
      const additionId = randomUUID();
      const turn = (content: string) => [
        { type: "assistant.turn_start", id: randomUUID(), data: { turnId: "0" } },
        { type: "assistant.message", id: randomUUID(), data: { turnId: "0", content } },
        { type: "assistant.turn_end", id: randomUUID(), data: { turnId: "0" } },
      ];
      const events = [
        ...turn("First answer."),
        {
          type: "user.message",
          id: randomUUID(),
          data: { clientTurnId: additionId, content: "One more thing.", delivery: "queued" },
        },
        ...turn("Second answer."),
      ];
      for (const guestText of ["Second answer.", "First answer.\n\nSecond answer."]) {
        const steeredChat = randomUUID();
        const steeredRequest = randomUUID();
        const question = { ...user, data: { ...user.data, clientTurnId: steeredRequest } };
        const journal = await prepare(steeredChat, steeredRequest);
        assert.ok(journal.publishFirstMessage);
        const checkpoint = snapshot(journal.opening.leaseId, image, question);
        await journal.publishFirstMessage(checkpoint.manifest, checkpoint.read, {
          messageId,
          requestId: steeredRequest,
          runId: randomUUID(),
          userText,
          modelImages,
        });
        const finished = snapshot(journal.opening.leaseId, image, question, ...events);
        await journal.publish(finished.manifest, finished.read, {
          requestId: steeredRequest,
          userText,
          answer: guestText,
          steering: new Map([[additionId, "One more thing."]]),
        });
        const differs =
          guestText === "Second answer."
            ? undefined
            : { saved_chars: 14, streamed_chars: 29, first_difference: 0 };
        assert.deepEqual(savedReply?.takenSteeringIds, [additionId]);
        assert.deepEqual(savedReply?.textDiffers, differs);
        assert.deepEqual(saves.get("reply")?.text_differs, differs);
        assert.deepEqual(
          (await chats.read(authority, steeredChat)).messages.map(({ text }) => text),
          [userText, "First answer.", "One more thing.", "Second answer."],
        );
      }
    },
  );
  await t.test(
    "a recovered, preserved or automation answer must keep the guest's text",
    async () => {
      const answerId = randomUUID();
      const events = [
        image,
        user,
        { type: "assistant.turn_start", id: randomUUID(), data: { turnId: "0" } },
        { type: "assistant.message", id: answerId, data: { turnId: "0", content: "Saved text." } },
        { type: "assistant.turn_end", id: randomUUID(), data: { turnId: "0" } },
      ];
      for (const kind of ["recovered", "preserved", "automation"] as const) {
        const { id: strictChat } = await chats.create(
          authority,
          "Strict",
          "grogu",
          undefined,
          kind === "automation" ? { chatId: randomUUID(), automationId: randomUUID() } : undefined,
        );
        const journal = await chats.prepareSdkJournalTurn({
          authority,
          chatId: strictChat,
          expectedGeneration: null,
          worker,
          readWorkerFence: () => worker,
          files,
          retainForRecovery: () => assert.fail("The test journal must settle."),
        });
        const checkpoint = snapshot(journal.opening.leaseId, image, user);
        assert.ok(journal.publishFirstMessage);
        await journal.publishFirstMessage(checkpoint.manifest, checkpoint.read, {
          requestId,
          messageId,
          userText,
          modelImages,
          runId: randomUUID(),
        });
        const finished = snapshot(journal.opening.leaseId, ...events);
        await assert.rejects(
          journal.publish(finished.manifest, finished.read, {
            requestId,
            userText,
            answer: "Streamed text.",
            ...(kind === "recovered" && {
              continuation: { replyEventId: answerId, authority },
            }),
            ...(kind === "preserved" && { preservedAnswerEventId: answerId }),
          }),
          { mismatch: "terminal_text" },
          kind,
        );
      }
    },
  );
  await t.test(
    "retained automation reports omit transcripts whose digest no longer matches",
    async () => {
      const runChatId = randomUUID();
      await chats.create(authority, "Automation run", "grogu", undefined, {
        chatId: runChatId,
        automationId: randomUUID(),
      });
      const journal = await chats.prepareSdkJournalTurn({
        authority,
        chatId: runChatId,
        expectedGeneration: null,
        worker,
        readWorkerFence: () => worker,
        files,
        retainForRecovery: () => assert.fail("The test journal must settle."),
      });
      const checkpoint = snapshot(journal.opening.leaseId, image, user);
      assert.ok(journal.publishFirstMessage);
      await journal.publishFirstMessage(checkpoint.manifest, checkpoint.read, {
        requestId,
        messageId,
        userText,
        modelImages,
        runId: randomUUID(),
      });
      const finished = snapshot(journal.opening.leaseId, image, user, ...forkTail);
      await journal.publish(finished.manifest, finished.read, { requestId, userText, answer });

      const source = await chats.readReportChatSource(authority, runChatId);
      assert.equal(source.chat.messages.at(-1)?.text, answer);
      const olderEvents = structuredClone(source.events);
      olderEvents.at(-1)!.message.content = `${preamble}\n\n${answer}`;
      const reportReference = {
        title: source.chat.title,
        source: source.source,
        eventCount: source.events.length,
        digest: digestTranscriptRecords(source.events),
      };
      const retained = await chats.readRetainedReportChatSource(
        authority,
        runChatId,
        reportReference,
      );
      assert.deepEqual(retained?.events, source.events);
      assert.equal(
        await chats.readRetainedReportChatSource(authority, runChatId, {
          ...reportReference,
          digest: digestTranscriptRecords(olderEvents),
        }),
        undefined,
      );
    },
  );
  await t.test("a committed side chat does not wait for worker cleanup", async () => {
    const cleanupPending = new ProtectedError(503, "script_cleanup_pending", "Cleanup pending.");
    const warnings = t.mock.method(console, "warn", () => {});
    const scripts = {
      async openNativeCopilot(
        ...args: Parameters<Parameters<typeof chats.createSide>[3]["scripts"]["openNativeCopilot"]>
      ) {
        const prepareJournal = args[6]!;
        const opening = await prepareJournal(worker as never, () => worker as never);
        const fork = snapshot(opening.leaseId, image, user, ...firstTail, ...followupTail);
        return {
          async forkHistory() {},
          async sealJournal() {
            return { manifest: fork.manifest, source: { read: fork.read } };
          },
          async close() {
            throw cleanupPending;
          },
        } as never;
      },
    };
    const { chat, created } = await chats.createSide(
      authority,
      chatId,
      { requestId: randomUUID() },
      { authority: { ...authority, signal: new AbortController().signal }, files, scripts },
    );
    assert.equal(created, true);
    const committed = await chats.readEntry(authority, chat.id);
    assert.equal(committed.protectedSideParentId, chatId);
    assert.ok(committed.protectedSdkJournal);
    assert.deepEqual(committed.protectedSdkJournal.visibleRequestIds, []);
    assert.equal(await chats.reopen().hasSavedTurnRequest(authority, committed, requestId), false);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(
      String(warnings.mock.calls[0]?.arguments[1]),
      /"reason":"fork_worker_cleanup_failed_after_commit","code":"script_cleanup_pending"/u,
    );
    await chats.delete(authority, chat.id, chat.version, () => files.remove(`chats/${chat.id}`));
    chats.clearSdkJournalProjection({ profileId: authority.profileId, chatId });
    assert.equal((await chats.read(authority, chatId)).messages.at(-1)?.text, followupAnswer);
  });
});

test("publishes an SDK journal only under the current chat and worker lease", async (t) => {
  const fallbacks: JournalPageFallbackReason[] = [];
  const chats = await createChats(t, 3, (reason) => fallbacks.push(reason));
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
      maxFileBytes: 64_000,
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
  assert.deepEqual(
    (await chats.listCommittedSearchEntries(authority)).map((candidate) => [
      candidate.sessionId,
      candidate.protectedSdkJournal?.generation,
    ]),
    [[chat.id, journal.generation]],
  );
  assert.deepEqual(
    await chats.listCommittedSearchEntries({ ...authority, profileId: randomUUID() }),
    [],
  );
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
  const restarted = chats.reopen();
  let failIndexWrite = false;
  let writeFailed = false;
  const pageWithFullStorage = await restarted.readPageWithPosts(
    {
      ...authority,
      assertCurrent() {
        if (failIndexWrite) {
          failIndexWrite = false;
          writeFailed = true;
          throw Object.assign(new Error("Synthetic full disk"), { code: "SQLITE_FULL" });
        }
        authority.assertCurrent();
      },
      async revalidate() {
        if (!writeFailed) {
          failIndexWrite = true;
        }
      },
    },
    chat.id,
    { limit: 1 },
  );
  assert.ok(writeFailed);
  assert.deepEqual(fallbacks, ["index_rebuild"]);
  assert.deepEqual(pageWithFullStorage.chat.messages, projected?.messages);
  assert.equal(
    (await restarted.readEntry(authority, chat.id, true)).protectedSdkJournal?.pageIndex,
    undefined,
  );
  const firstPage = await restarted.readPageWithPosts({ ...authority, revalidate }, chat.id, {
    limit: 1,
  });
  assert.deepEqual(firstPage.chat.messages, projected?.messages);
  assert.deepEqual(firstPage.page, { start: 0, total: 1 });
  const indexed = (await restarted.readEntry(authority, chat.id, true)).protectedSdkJournal
    ?.pageIndex;
  assert.equal(indexed?.generation, journal.generation);
  assert.equal(indexed?.photos.length, 1);
  let reopenedReads = 0;
  const probe = {
    assertCurrent: files.assertCurrent,
    read(name: string) {
      reopenedReads++;
      return files.read(name);
    },
  };
  await restarted.warmSdkJournalProjection(authority, chat.id, journal.generation, probe);
  assert.deepEqual(await restarted.readSdkJournalProjection(authority, chat.id, probe), projected);
  assert.equal(reopenedReads, 0, "the first page already projected the full journal");
  const hotJournal = (await restarted.readEntry(authority, chat.id)).protectedSdkJournal;
  assert.equal(hotJournal?.pageIndex, undefined);
  assert.ok(hotJournal?.pageIndexBytes);
  assert.equal(
    (await restarted.capacityEntries()).find(({ id }) => id === chat.id)?.journalPageIndexBytes,
    hotJournal.pageIndexBytes,
  );
  const { storePath, sessionKey } = chats.scope(authority, chat.id);
  const storedIndexRows = () => {
    using db = new DatabaseSync(storePath, { readOnly: true });
    return db
      .prepare(
        "SELECT generation, encrypted_index_json AS sealed FROM grogu_sdk_journal_page_indexes WHERE session_key = ?",
      )
      .all(sessionKey);
  };
  const [storedIndex] = storedIndexRows();
  assert.equal(storedIndex?.generation, journal.generation);
  assert.match(String(storedIndex?.sealed), /^OCSEAL1:/u);
  assert.deepEqual(
    (
      await chats.reopen().readPageWithPosts({ ...authority, revalidate }, chat.id, {
        limit: 1,
        before: eventId,
      })
    ).chat.messages,
    [],
  );
  const imageChunks: string[] = [];
  const imageFiles = {
    ...files,
    async read(name: string) {
      imageChunks.push(name.slice(name.lastIndexOf("/") + 1));
      return await files.read(name);
    },
  };
  assert.deepEqual(
    await restarted.readSdkJournalImage(authority, chat.id, filename, imageFiles, revalidate),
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
    { code: "journal_damaged" },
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
  await assert.rejects(chats.readSdkJournalProjection(authority, chat.id, corrupted), {
    code: "journal_damaged",
  });
  let switchedGeneration = false;
  const pageDuringPublication = await restarted.readPageWithPosts(
    {
      ...authority,
      async revalidate() {
        if (!switchedGeneration) {
          switchedGeneration = true;
          await assert.rejects(publish(worker, next, true), /Lost reply after commit/u);
        }
      },
    },
    chat.id,
    { limit: 1, before: eventId },
  );
  const acknowledged = (await chats.readEntry(authority, chat.id)).protectedSdkJournal;
  assert.ok(acknowledged);
  assert.notEqual(acknowledged.generation, next.generation);
  assert.equal(
    pageDuringPublication.entry.protectedSdkJournal?.generation,
    acknowledged.generation,
  );
  assert.deepEqual(pageDuringPublication.chat.messages, []);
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
  assert.deepEqual(
    storedIndexRows().map(({ generation }) => generation),
    [replacement.generation],
  );
  assert.notEqual(replacement.generation, acknowledged.generation);
  assert.deepEqual(
    (await restarted.readPageWithPosts({ ...authority, revalidate }, chat.id, { limit: 1 })).chat
      .messages,
    [],
  );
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
  const current = await chats.read(authority, chat.id);
  await chats.delete(authority, chat.id, current.version, () => files.remove(`chats/${chat.id}`));
  assert.deepEqual(storedIndexRows(), []);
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
    await assert.rejects(chats.selectAgent(authority, chat.id, renamed.version, "grogu"), {
      status: 503,
    });
    assert.equal(
      (await chats.selectAgent(otherAuthority, other.id, other.version, "grogu")).selectedAgentId,
      "grogu",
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

void test("a refused Main post names the rule it broke", () => {
  for (const text of [
    "[[GROGU_NOTIFICATION]] 🚋 Tram 28 runs again. [[/GROGU_NOTIFICATION]]",
    "🚋 Tram 28 runs again.",
    "[[GROGU_NOTIFICATION]]\n[[/GROGU_NOTIFICATION]]\n🚋 Tram 28 runs again.",
    "[[GROGU_NOTIFICATION]]\n[[GROGU_NOTIFICATION]]\n🚋 Tram 28 runs again.\n[[/GROGU_NOTIFICATION]]",
  ]) {
    assert.equal(mainAlertRefusal(text), undefined);
  }
  assert.equal(
    mainAlertRefusal("[[GROGU_NOTIFICATION]]\nNo new updates.\n[[/GROGU_NOTIFICATION]]"),
    "notification_not_useful",
  );
  assert.equal(
    mainAlertRefusal("[[GROGU_NOTIFICATION]]\n🚋 Tram 28 runs again.\n[[/GROGU_NOTIFICATION]]"),
    undefined,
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

void test("chats saved with retired agents reopen as Grogu without losing metadata", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: "travel-owner", assertCurrent() {} };
  for (const agent of ["travel", "general", "research"]) {
    const title = `Saved ${agent} chat`;
    const chat = await chats.create(authority, title, agent);
    const reopened = await chats.reopen().read(authority, chat.id);
    assert.equal(reopened.selectedAgentId, "grogu");
    assert.equal(reopened.title, title);
  }
});

async function seedTransientChild(t: TestContext) {
  const chats = await createChats(t);
  const profileId = randomUUID();
  const parent = await chats.create({ profileId, assertCurrent() {} });
  const owner = await acquireProtectedStateOwner(chats.env.OPENCLAW_STATE_DIR);
  assert.ok(owner);
  t.after(() => owner.release());
  const authority = { profileId, assertCurrent: owner.assertCurrent };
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
