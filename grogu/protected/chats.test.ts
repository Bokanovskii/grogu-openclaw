import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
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
import { isProtectedRunDetails } from "../../src/state/protected-run-details.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { selectMainAutomationLedgerPosts } from "./automation-notification-text.js";
import { createProtectedChatDisclosures } from "./chat-disclosures.js";
import { chatWorkingFiles } from "./chat-files.js";
import {
  chatTitleFromFirstInput,
  createProtectedChats,
  hasMemberFacingMainAlert,
  mainAlertRefusal,
  memberFacingSavedAlertText,
  protectedConversationId,
} from "./chats.js";
import { ProtectedError } from "./errors.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { holdNextNativeReply } from "./native-worker-reply.test-support.js";
import type { SdkJournalGeneration } from "./sdk-journal-snapshot.js";
import { openCommittedSdkJournal, publishSdkJournalSnapshot } from "./sdk-journal-storage.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { journalPublishFailure } from "./turn-diagnostics.js";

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
    agentCatalog: createProtectedAgentCatalog(),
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
  const prepare = async (id: string) =>
    chats.prepareSdkJournalTurn({
      authority,
      chatId: id,
      expectedGeneration: null,
      firstEntry: await chats.prepareFirstTurnEntry(
        authority,
        requestId,
        "New chat",
        "grogu",
        () => id,
      ),
      worker,
      readWorkerFence: () => worker,
      files,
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
  const selected = selectMainAutomationLedgerPosts(posts, 0);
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
  assert.equal(
    journalReads.mock.calls.filter(({ arguments: [name] }) => name.includes("/events.jsonl/"))
      .length,
    1,
    "First-message acknowledgment must not read back the verified checkpoint.",
  );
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
    /image failed integrity/u,
  );
  await assert.rejects(
    chats.prepareFirstTurnEntry(authority, requestId, "Duplicate", "grogu", () => chatId),
    { code: "turn_already_admitted" },
  );
  const answer = "Synthetic answer.";
  const preamble = "I’ll check the source.";
  const toolTurnId = randomUUID();
  const forkTail = [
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
  ];
  const completed = snapshot(admitted.opening.leaseId, image, user, ...forkTail);
  await admitted.publish(completed.manifest, completed.read, { requestId, userText, answer });
  assert.deepEqual(
    (await chats.read(authority, chatId)).messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: userText },
      { role: "assistant", text: `${preamble}\n\n${answer}` },
    ],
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
        const fork = snapshot(opening.leaseId, image, user, ...forkTail);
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
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(
      String(warnings.mock.calls[0]?.arguments[1]),
      /"reason":"fork_worker_cleanup_failed_after_commit","code":"script_cleanup_pending"/u,
    );
  });
});

test("run checkpoints commit run state with each mid-turn generation", async (t) => {
  const chats = await createChats(t);
  // One-shot faults for the unconfirmed checkpoint case below.
  const faults = { read: false, retire: false, retain: false };
  const authority = {
    profileId: "run-checkpoint-owner",
    assertCurrent() {
      if (faults.read) {
        faults.read = false;
        throw new Error("Synthetic authority loss during reread");
      }
    },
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
  const userText = "Synthetic automation instructions.";
  const worker = { bootGeneration: randomUUID(), workspaceId: randomUUID(), jobId: randomUUID() };
  const admitted = await chats.prepareSdkJournalTurn({
    authority,
    chatId,
    expectedGeneration: null,
    firstEntry: await chats.prepareFirstTurnEntry(
      authority,
      requestId,
      "Run",
      "grogu",
      () => chatId,
    ),
    worker,
    readWorkerFence: () => worker,
    files: {
      ...files,
      async remove(name: string) {
        if (faults.retire) {
          faults.retire = false;
          throw new Error("Synthetic retire failure");
        }
        await files.remove(name);
      },
    },
    retainForRecovery: () => {
      if (faults.retain) {
        faults.retain = false;
        faults.read = true;
        throw new Error("Synthetic recovery failure");
      }
    },
  });
  const { publishFirstMessage, publishCheckpoint } = admitted;
  assert.ok(publishFirstMessage && publishCheckpoint);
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
  const user = {
    type: "user.message",
    id: randomUUID(),
    data: { messageId, clientTurnId: requestId, content: userText },
  };
  const first = snapshot(user);
  await publishFirstMessage(first.manifest, first.read, {
    messageId,
    requestId,
    runId: randomUUID(),
    userText,
  });
  assert.equal((await chats.readEntry(authority, chatId)).protectedRunCheckpoint, undefined);
  const toolStep = (name: string) => {
    const stepId = randomUUID();
    return [
      { type: "assistant.turn_start", id: randomUUID(), data: { turnId: stepId } },
      {
        type: "assistant.message",
        id: randomUUID(),
        data: { turnId: stepId, content: "", toolRequests: [{ name }] },
      },
    ];
  };
  const tail: object[] = [];
  const records: string[] = [];
  for (const name of ["research_topics", "sessions_send"]) {
    tail.push(...toolStep(name));
    const checkpoint = snapshot(user, ...tail);
    const generation = await publishCheckpoint(checkpoint.manifest, checkpoint.read, (next) => {
      records.push(next);
      return `record:${name}:${next}`;
    });
    const entry = await chats.readEntry(authority, chatId);
    assert.equal(entry.protectedSdkJournal?.generation, generation);
    assert.deepEqual(entry.protectedRunCheckpoint, {
      generation,
      ciphertext: `record:${name}:${generation}`,
    });
  }
  assert.equal(new Set(records).size, 2);

  await t.test("a lost checkpoint commit reply still settles as committed", async () => {
    tail.push(...toolStep("bash"));
    const checkpoint = snapshot(user, ...tail);
    let dropCommit = false;
    let replaced = 0;
    const sessionKey = chats.scope(authority, chatId).sessionKey;
    const postMessage = Worker.prototype.postMessage;
    const posted = t.mock.method(
      Worker.prototype,
      "postMessage",
      function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
        postMessage.apply(this, args);
      },
    );
    const emit = Worker.prototype.emit;
    const emitted = t.mock.method(
      Worker.prototype,
      "emit",
      function (this: Worker, event: string | symbol, ...args: unknown[]) {
        const reply = args[0];
        if (dropCommit && event === "message" && isRecord(reply) && reply.ok === true) {
          const request: unknown = posted.mock.calls.findLast(
            ({ this: target, arguments: [candidate] }) =>
              target === this && isRecord(candidate) && candidate.id === reply.id,
          )?.arguments[0];
          const command: unknown =
            isRecord(request) && request.input instanceof Uint8Array
              ? deserialize(request.input)
              : undefined;
          if (
            isRecord(command) &&
            command.type === "session.entry.patch.commit" &&
            isRecord(command.input) &&
            command.input.sessionKey === sessionKey
          ) {
            dropCommit = false;
            replaced += 1;
            // The write is real; only its reply becomes an unknown outcome.
            return emit.call(this, event, {
              id: reply.id,
              ok: false,
              error: {
                name: "SqliteWorkerError",
                message: "Synthetic lost checkpoint reply",
                code: "outcome-unknown",
              },
            });
          }
        }
        return emit.call(this, event, ...args);
      },
    );
    const generation = await publishCheckpoint(checkpoint.manifest, checkpoint.read, (next) => {
      dropCommit = true;
      return `record:lost:${next}`;
    });
    emitted.mock.restore();
    posted.mock.restore();
    assert.equal(replaced, 1, "The commit reply must have been replaced.");
    const entry = await chats.readEntry(authority, chatId);
    assert.equal(entry.protectedSdkJournal?.generation, generation);
    assert.equal(entry.protectedRunCheckpoint?.ciphertext, `record:lost:${generation}`);
  });

  await t.test("a checkpoint whose record cannot be written is not committed", async () => {
    const before = await chats.readEntry(authority, chatId);
    const checkpoint = snapshot(user, ...tail, ...toolStep("browser_click"));
    await assert.rejects(
      publishCheckpoint(checkpoint.manifest, checkpoint.read, () => {
        throw new Error("Synthetic record failure");
      }),
    );
    const after = await chats.readEntry(authority, chatId);
    assert.deepEqual(after.protectedSdkJournal, before.protectedSdkJournal);
    assert.deepEqual(after.protectedRunCheckpoint, before.protectedRunCheckpoint);
  });

  const beforeClear = await chats.readEntry(authority, chatId);
  await chats.clearRunCheckpoint(authority, chatId);
  const cleared = await chats.readEntry(authority, chatId);
  assert.equal(cleared.protectedRunCheckpoint, undefined);
  assert.deepEqual(cleared.protectedSdkJournal, beforeClear.protectedSdkJournal);
  const last = snapshot(user, ...tail);
  await publishCheckpoint(last.manifest, last.read, (next) => `record:last:${next}`);
  assert.ok((await chats.readEntry(authority, chatId)).protectedRunCheckpoint);

  // The patch commits, then retiring the prior generation and reading the entry back both
  // fail: the save cannot confirm itself, and the next publication must accept it.
  const prior = (await chats.readEntry(authority, chatId)).protectedSdkJournal?.generation;
  assert.ok(prior);
  tail.push(...toolStep("bash"));
  const unconfirmed = snapshot(user, ...tail);
  let attempted = "";
  await assert.rejects(
    publishCheckpoint(unconfirmed.manifest, unconfirmed.read, (next) => {
      attempted = next;
      faults.retire = true;
      faults.retain = true;
      return `record:unconfirmed:${next}`;
    }),
  );
  assert.deepEqual(faults, { read: false, retire: false, retain: false });
  assert.equal(
    (await chats.readEntry(authority, chatId)).protectedSdkJournal?.generation,
    attempted,
  );
  const journalPaths = async () =>
    (await readdir(path.join(chats.env.OPENCLAW_STATE_DIR, "users"), { recursive: true }))
      .map(String)
      .join("\n");
  assert.match(await journalPaths(), new RegExp(prior));

  const answer = "Synthetic run summary.";
  const finalTurn = randomUUID();
  const completed = snapshot(
    user,
    ...tail,
    { type: "assistant.turn_start", id: randomUUID(), data: { turnId: finalTurn } },
    { type: "assistant.message", id: randomUUID(), data: { turnId: finalTurn, content: answer } },
    { type: "assistant.turn_end", id: randomUUID(), data: { turnId: finalTurn } },
  );
  await admitted.publish(completed.manifest, completed.read, { requestId, userText, answer });
  const published = await chats.readEntry(authority, chatId);
  assert.equal(published.protectedRunCheckpoint, undefined);
  assert.doesNotMatch(await journalPaths(), new RegExp(`${prior}|${attempted}`));
  assert.deepEqual(
    (await chats.read(authority, chatId)).messages.map(({ role }) => role),
    ["user", "assistant"],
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
  // Inline markers do not parse, so they are refused as unmarked rather than as not useful.
  assert.equal(
    mainAlertRefusal("[[GROGU_NOTIFICATION]] 🚋 Tram 28 runs again. [[/GROGU_NOTIFICATION]]"),
    "notification_unmarked",
  );
  assert.equal(mainAlertRefusal("🚋 Tram 28 runs again."), "notification_unmarked");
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
