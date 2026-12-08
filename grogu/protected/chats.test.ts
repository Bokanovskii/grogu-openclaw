import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { withTranscriptWriteBudget } from "../../src/agents/sessions/transcript-write-budget.js";
import { createInitialSubagentSession } from "../../src/agents/subagents/spawn/subagent-spawn-session-patch.js";
import { withHostSessionAccess } from "../../src/agents/tools/scoped-session-access.js";
import { createSessionsHistoryTool } from "../../src/agents/tools/sessions-history-tool.js";
import { createSessionsSearchTool } from "../../src/agents/tools/sessions-search-tool.js";
import { makeZeroUsageSnapshot } from "../../src/agents/usage.js";
import {
  createSessionEntryWithTranscript,
  deleteSessionEntryLifecycle,
  loadTranscriptEvents,
  patchSessionEntryCore,
  replaceTranscriptEvents,
} from "../../src/config/sessions/session-accessor.js";
import { applySessionEntryOperation } from "../../src/config/sessions/session-accessor.sqlite-entry.js";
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
  isTranscriptOnlyOpenClawAssistantMessage,
  OPENCLAW_DELIVERY_MIRROR_MODEL,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../../src/shared/transcript-only-openclaw-assistant.js";
import { createProtectedAgentCatalog, protectedResearchAgent } from "./agents.js";
import { protectedUserMessage, storeTurnAttachments } from "./attachments.js";
import { createProtectedAutomationConversations } from "./automation-conversations.js";
import { createProtectedChatDisclosures } from "./chat-disclosures.js";
import { chatWorkingFiles } from "./chat-files.js";
import {
  chatTitleFromFirstInput,
  createProtectedChats,
  hasMemberFacingMainAlert,
  mainJournalPost,
  memberFacingSavedAlertText,
  protectedConversationId,
} from "./chats.js";
import { ProtectedError } from "./errors.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { holdNextNativeReply } from "./native-worker-reply.test-support.js";
import { captureProtectedReportChatReference } from "./report-chat.js";
import type { SdkJournalGeneration } from "./sdk-journal-snapshot.js";
import { openCommittedSdkJournal, publishSdkJournalSnapshot } from "./sdk-journal-storage.js";
import { sideReturnTextLimit, sideReturnTruncationMarker } from "./side-return.js";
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
  assert.ok(admitted.publishFirstMessage);
  await admitted.publishFirstMessage(first.manifest, first.read, {
    messageId,
    requestId,
    userText,
  });
  assert.deepEqual(
    (await chats.read(authority, chatId)).messages.map(
      ({ id, text, requestId: savedRequestId }) => ({
        id,
        text,
        requestId: savedRequestId,
      }),
    ),
    [{ id: messageId, text: userText, requestId }],
  );
  await assert.rejects(
    chats.prepareNewEntry(authority, chatId, "Duplicate", "grogu", { firstTurn: true }),
    { code: "turn_already_admitted" },
  );
  const answer = "Synthetic answer.";
  const completed = snapshot(
    user,
    { type: "assistant.turn_start", id: randomUUID(), data: { turnId } },
    { type: "assistant.message", id: randomUUID(), data: { turnId, content: answer } },
    { type: "assistant.turn_end", id: randomUUID(), data: { turnId } },
  );
  await admitted.publish(completed.manifest, completed.read, { requestId, userText, answer });
  assert.deepEqual(
    (await chats.read(authority, chatId)).messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: userText },
      { role: "assistant", text: answer },
    ],
  );
});

test("Main journal import must resolve stored notification targets before publishing", async (t) => {
  const chats = await createChats(t);
  const authority = {
    profileId: "migration-owner",
    assertCurrent() {},
    async revalidate() {},
    signal: new AbortController().signal,
  };
  const chatId = protectedConversationId(authority.profileId, "main");
  await chats.create(authority, "Main", "grogu", undefined, undefined, { chatId, kind: "main" });
  const alert = await chats.appendConversationMessage(authority, chatId, {
    operationId: "test:main-alert",
    text: "[[GROGU_NOTIFICATION]]\nThe synthetic trail forecast changed.\n[[/GROGU_NOTIFICATION]]",
    allowRoutineAlert: true,
    alert: {
      automationId: randomUUID(),
      resultId: randomUUID(),
      runId: randomUUID(),
      audience: "owner",
    },
  });
  const replyRequestId = randomUUID();
  const resultId = randomUUID();
  const binding = {
    requestId: replyRequestId,
    request: {
      requestId: replyRequestId,
      resultId,
      destination: "main" as const,
      mainMessageId: alert.messageId,
    },
    context: { bindingId: randomUUID(), automationId: randomUUID(), resultId },
  };
  await chats.appendConversationMessage(authority, chatId, {
    operationId: `protected-reply-binding:${replyRequestId}`,
    text: "",
    binding,
  });
  const files = await createAuthorizedUserFiles({
    usersRoot: chats.usersRoot,
    ...authority,
    maxBytes: 64_000,
  });
  t.after(() => files.dispose());
  const image = {
    metadata: {
      id: `${chatId}~attachment-${randomUUID()}.png`,
      name: "Fixture.png",
      kind: "image" as const,
      mimeType: "image/png",
      size: 68,
    },
    bytes: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=",
      "base64",
    ),
  };
  assert.equal(image.bytes.length, image.metadata.size);
  await storeTurnAttachments(files, [image], authority.revalidate);
  const beforeImport = await chats.readEntry(authority, chatId);
  const userText = "Synthetic Main question with an image.";
  await chats.saveUserMessage(authority, chatId, {
    runId: randomUUID(),
    text: userText,
    requestId: randomUUID(),
    timestamp: Date.now(),
    parentLifecycleRevision: beforeImport.lifecycleRevision ?? null,
    attachments: [image],
  });
  const legacyUser = (await chats.read(authority, chatId)).messages.at(-1);
  assert.equal(legacyUser?.text, userText);
  let workerOpens = 0;
  const scripts: Parameters<typeof chats.editSdkJournal>[0]["scripts"] = {
    async openNativeCopilot(_invocation, opening, _sparky, _mark, _warm, _note, prepare) {
      workerOpens++;
      const worker = {
        bootGeneration: randomUUID(),
        workspaceId: randomUUID(),
        jobId: randomUUID(),
      };
      const admission = await prepare!(worker, () => worker);
      const sessionId = admission.sdkSessionId ?? opening.sessionId;
      let sealedSessionId = sessionId;
      const restored =
        admission.restore &&
        (await admission.restore.read("events.jsonl", 0, MEMBER_WORKER_CHUNK_BYTES));
      const contents = {
        "events.jsonl": restored ? Buffer.from(restored.data) : Buffer.alloc(0),
        "workspace.yaml": Buffer.from("fixture: true\n"),
      };
      const source = {
        assertCurrent: authority.assertCurrent,
        async read(name: keyof typeof contents, offset: number, limit: number) {
          const file = contents[name];
          const data = file.subarray(offset, offset + limit);
          return { data, totalBytes: file.length, eof: offset + data.length === file.length };
        },
        async manifest() {
          return {
            leaseId: admission.leaseId,
            sdkSessionId: sealedSessionId,
            files: (["events.jsonl", "workspace.yaml"] as const).map((name) => ({
              name,
              bytes: contents[name].length,
              sha256: createHash("sha256").update(contents[name]).digest("hex"),
            })),
          };
        },
        async restore() {
          assert.fail("An initial import cannot restore a previous journal.");
        },
      };
      const appendSealedEvent = (type: string, data: object) => {
        contents["events.jsonl"] = Buffer.concat([
          contents["events.jsonl"],
          Buffer.from(
            `${JSON.stringify({ id: randomUUID(), type, data, timestamp: new Date().toISOString() })}\n`,
          ),
        ]);
      };
      return {
        sessionId,
        async forkHistory(eventId) {
          assert.ok(restored);
          assert.equal(eventId, undefined);
          sealedSessionId = randomUUID();
        },
        async truncateHistory(eventId) {
          const lines = contents["events.jsonl"].toString("utf8").trimEnd().split("\n");
          const boundary = lines.findIndex((line) => JSON.parse(line).id === eventId);
          assert.ok(boundary >= 0);
          contents["events.jsonl"] = Buffer.from(`${lines.slice(0, boundary).join("\n")}\n`);
        },
        async importHistoryMessage(message) {
          if (message.role === "user") {
            appendSealedEvent("user.message", {
              content: message.text,
              attachments: message.images?.map(({ bytes, mimeType }) => ({
                type: "blob",
                mimeType,
                data: Buffer.from(bytes).toString("base64"),
              })),
            });
          } else if (message.role === "assistant") {
            appendSealedEvent("assistant.message", {
              messageId: message.messageId,
              content: message.text,
              turnId: message.sourceTurnId,
              toolRequests: message.toolRequests,
            });
          } else if (message.phase === "start") {
            const { name, toolCallId, arguments: args } = message.request;
            appendSealedEvent("tool.execution_start", {
              toolName: name,
              toolCallId,
              arguments: args,
              turnId: message.sourceTurnId,
            });
          } else {
            appendSealedEvent("tool.execution_complete", {
              toolCallId: message.toolCallId,
              turnId: message.sourceTurnId,
              success: message.success,
              ...(message.success
                ? { result: { content: message.text } }
                : { error: { message: message.text } }),
            });
          }
        },
        async compactHistory() {
          assert.equal(opening.historyCompaction, true);
          appendSealedEvent("session.compaction_complete", {
            success: true,
            trigger: "manual",
          });
        },
        async sealJournal() {
          return { manifest: await source.manifest(), source };
        },
        async claim() {
          assert.fail("A history editor cannot claim a parked chat.");
        },
        async send() {
          assert.fail("Main history import cannot run a model.");
        },
        async close() {},
      };
    },
  };
  const runEdit = (
    edit: Parameters<typeof chats.editSdkJournal>[0]["edit"],
    targetChatId = chatId,
  ) =>
    chats.editSdkJournal({
      authority,
      chatId: targetChatId,
      files,
      edit,
      retainForRecovery: () =>
        assert.fail("Unambiguous fixture must not retain an extra generation."),
      scripts,
    });
  const runImport = (notificationTargets: string[]) =>
    runEdit({ type: "import", notificationTargets });
  const competing = chats.disclosures.admitTranscriptWrite({
    ownerProfileId: authority.profileId,
    chatId,
  });
  try {
    await assert.rejects(runImport([alert.messageId]), { code: "chat_busy" });
  } finally {
    competing.release();
  }
  await assert.rejects(runImport(["missing-target"]), /notification target/u);
  assert.equal((await chats.readEntry(authority, chatId)).protectedSdkJournal, undefined);
  const compacted = await chats.create(authority, "Compacted ordinary", "grogu");
  const compactedScope = { ...chats.scope(authority, compacted.id), sessionId: compacted.id };
  const compactedLifecycle =
    (await chats.readEntry(authority, compacted.id)).lifecycleRevision ?? null;
  await chats.saveUserMessage(authority, compacted.id, {
    runId: randomUUID(),
    requestId: randomUUID(),
    text: "Synthetic retired question.",
    timestamp: Date.now(),
    parentLifecycleRevision: compactedLifecycle,
  });
  const call = {
    type: "toolCall" as const,
    id: "legacy-call",
    name: "lookup_fixture",
    arguments: { query: "fixture" },
  };
  const assistantFields = {
    role: "assistant" as const,
    api: "openai-completions" as const,
    provider: "sparky",
    model: "synthetic",
    usage: makeZeroUsageSnapshot(),
    timestamp: Date.now(),
  };
  await appendTranscriptMessages(compactedScope, {
    messages: [
      { message: { ...assistantFields, content: [call], stopReason: "toolUse" } },
      {
        message: {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: "Synthetic retired tool result." }],
          isError: false,
          timestamp: Date.now(),
        },
      },
      {
        message: {
          ...assistantFields,
          content: [{ type: "text", text: "Synthetic retired answer." }],
          stopReason: "stop",
        },
      },
    ],
  });
  const compactedEvents = await loadTranscriptEvents(compactedScope);
  const lastCompactedEvent = compactedEvents.at(-1);
  assert.ok(isRecord(lastCompactedEvent) && typeof lastCompactedEvent.id === "string");
  await replaceTranscriptEvents(compactedScope, [
    ...compactedEvents,
    {
      type: "compaction",
      id: randomUUID(),
      parentId: lastCompactedEvent.id,
      timestamp: new Date().toISOString(),
      summary: "Synthetic legacy compaction.",
      firstKeptEntryId: lastCompactedEvent.id,
      tokensBefore: 100,
    },
  ]);
  const compactedBefore = await chats.read(authority, compacted.id);
  const compactedImport = await runEdit(
    {
      type: "import",
      notificationTargets: [],
      linkedMessageTargets: compactedBefore.messages.map(({ id }) => id),
      version: compactedBefore.version,
      async prepareCompaction() {
        return {
          provider: "sparky",
          route: {
            baseUrl: "https://compaction.invalid/v1",
            model: "synthetic",
            async resolveCredential() {
              assert.fail("The synthetic worker must not access the model route.");
            },
          },
        };
      },
    },
    compacted.id,
  );
  assert.equal(
    (await chats.readEntry(authority, compacted.id)).protectedSdkJournal?.generation,
    compactedImport.generation,
  );
  const compactedAfter = await chats.read(authority, compacted.id);
  assert.deepEqual(compactedAfter.messages, compactedBefore.messages);
  await chats.delete(authority, compacted.id, compactedAfter.version, async () => {});
  const ordinary = await chats.create(authority, "Ordinary", "grogu");
  const ordinaryLifecycle =
    (await chats.readEntry(authority, ordinary.id)).lifecycleRevision ?? null;
  const ordinaryRun = randomUUID();
  await chats.saveUserMessage(authority, ordinary.id, {
    runId: ordinaryRun,
    text: "Synthetic ordinary chat history.",
    requestId: randomUUID(),
    timestamp: Date.now(),
    parentLifecycleRevision: ordinaryLifecycle,
  });
  const ordinaryScope = chats.scope(authority, ordinary.id);
  await appendTranscriptMessages(
    { ...ordinaryScope, sessionId: ordinary.id },
    {
      messages: [
        {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Synthetic metered reply." }],
            api: "openai-completions",
            provider: "sparky",
            model: "synthetic",
            usage: { ...makeZeroUsageSnapshot(), input: 11, output: 2, totalTokens: 13 },
            stopReason: "stop",
            timestamp: Date.now(),
          },
        },
      ],
    },
  );
  const responseId = (await chats.read(authority, ordinary.id)).messages.at(-1)?.id;
  assert.ok(responseId);
  await chats.saveRunUsage(authority, ordinary.id, {
    runId: ordinaryRun,
    responseId,
    parentLifecycleRevision: ordinaryLifecycle,
    requests: [],
  });
  await chats.saveContextBudget(authority, ordinary.id, {
    runId: ordinaryRun,
    responseId,
    lifecycleRevision: ordinaryLifecycle,
    contextSize: 4096,
  });
  const beforeDryRun = await chats.readWithUsage(authority, ordinary.id);
  assert.deepEqual(beforeDryRun.usage, {
    contextTokens: 11,
    inputTokens: 11,
    outputTokens: 2,
    contextSize: 4096,
    provider: "sparky",
    model: "synthetic",
  });
  let checkedPrefix = false;
  await runEdit(
    {
      type: "import",
      notificationTargets: [],
      verifyOnly: true,
      report({ prefixCheck, journalVersionAfter }) {
        assert.equal(journalVersionAfter, undefined);
        checkedPrefix ||= prefixCheck === "passed";
      },
    },
    ordinary.id,
  );
  assert.equal(checkedPrefix, true);
  assert.deepEqual(await chats.readWithUsage(authority, ordinary.id), beforeDryRun);
  await assert.rejects(files.list(`chats/${ordinary.id}/sdk-journal`), { code: "not-found" });
  const imported = await runEdit(
    { type: "import", notificationTargets: [], version: beforeDryRun.chat.version },
    ordinary.id,
  );
  const ordinaryEntry = await chats.readEntry(authority, ordinary.id);
  assert.equal(ordinaryEntry.protectedSdkJournal?.generation, imported.generation);
  const afterImport = await chats.readWithUsage(authority, ordinary.id);
  assert.deepEqual(afterImport.chat.messages, beforeDryRun.chat.messages);
  assert.deepEqual(afterImport.usage, beforeDryRun.usage);
  const ordinaryReport = await chats.readReportChatSource(authority, ordinary.id);
  assert.equal(ordinaryReport.source, "sdk-journal");
  const beforeReplyPin = captureProtectedReportChatReference(
    ordinaryReport.events.slice(0, 1),
    [],
    Date.now(),
    ordinaryReport.chat.title,
    ordinaryReport.source,
  );
  const beforeReplyReport = await chats.readRetainedReportChatSource(
    authority,
    ordinary.id,
    beforeReplyPin,
  );
  assert.deepEqual(beforeReplyReport?.chat.messages, afterImport.chat.messages.slice(0, 1));
  assert.equal(beforeReplyReport?.usage, undefined);
  assert.deepEqual(
    await chats.readRunSource(authority, {
      sessionKey: ordinaryScope.sessionKey,
      sessionId: ordinary.id,
      lifecycleRevision: ordinaryLifecycle,
      runId: ordinaryRun,
    }),
    { responseId },
  );
  assert.deepEqual(
    (await chats.readWithUsage(authority, ordinary.id)).journalMessages,
    beforeDryRun.chat.messages,
  );
  const ordinaryWorker = {
    bootGeneration: randomUUID(),
    workspaceId: randomUUID(),
    jobId: randomUUID(),
  };
  const ordinaryRestore = await chats.prepareSdkJournalWarm({
    authority,
    chatId: ordinary.id,
    files,
    worker: ordinaryWorker,
    expectedGeneration: imported.generation,
  });
  assert.equal(ordinaryRestore.sdkSessionId, imported.sdkSessionId);
  assert.ok(
    (await ordinaryRestore.restore.read("events.jsonl", 0, MEMBER_WORKER_CHUNK_BYTES)).data.length,
  );
  const next = await runImport([alert.messageId]);
  const reopened = chats.reopen();
  assert.equal(
    (await reopened.readEntry(authority, chatId)).protectedSdkJournal?.generation,
    next.generation,
  );
  assert.equal(
    (await reopened.readSdkJournalProjection(authority, chatId, files))?.messages[0]?.id,
    alert.messageId,
  );
  assert.equal((await reopened.read(authority, chatId)).messages[0]?.id, alert.messageId);
  assert.equal((await reopened.read(authority, chatId)).messages.length, 2);
  assert.deepEqual(await files.list(`chats/${chatId}/sdk-journal`), [next.generation]);
  const previousWorkerOpens = workerOpens;
  await assert.rejects(runImport([alert.messageId]), { code: "chat_conflict" });
  await assert.rejects(
    runEdit({
      type: "truncate",
      generation: randomUUID(),
      userMessageId: randomUUID(),
      replyMessageId: randomUUID(),
    }),
    { code: "version_mismatch" },
  );
  assert.equal(workerOpens, previousWorkerOpens);
  assert.equal((await reopened.read(authority, chatId)).messages[0]?.id, alert.messageId);
  const legacyOperation = await chats.readSdkJournalReceipt(authority, chatId, "test:main-alert");
  assert.equal(legacyOperation?.messageId, alert.messageId);
  const proposal = {
    id: randomUUID(),
    kind: "create",
    draft: {
      name: "Trail closure watch",
      instructions: "Read the public trail closure notices.",
      whenToNotify: "Notify when the trail opens.",
      agentId: "grogu",
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 3_600_000 },
    },
  } as const;
  const append = {
    type: "append",
    operationId: "test:main-append",
    message: mainJournalPost({
      text: "A second synthetic result.\nAuthorization: Bearer syntheticopaquecredential0123456789",
      automationProposal: proposal,
    }),
  } as const;
  const posted = await runEdit(append);
  assert.equal((await runEdit(append)).generation, posted.generation);
  assert.equal(workerOpens, previousWorkerOpens + 1);
  const receipt = await reopened.readSdkJournalReceipt(authority, chatId, append.operationId);
  const postedMessages = (await reopened.read(authority, chatId)).messages;
  assert.deepEqual(
    postedMessages.map(({ id }) => id),
    [alert.messageId, legacyUser?.id, receipt?.messageId],
  );
  assert.deepEqual(postedMessages.at(-1)?.automationProposal, proposal);
  const report = await reopened.readOwnerReportChat(authority, chatId);
  assert.equal(report.chat.messages.at(-1)?.id, receipt?.messageId);
  assert.equal(report.transcript, undefined);
  const legacy = await loadTranscriptEvents({
    ...chats.scope(authority, chatId),
    sessionId: chatId,
  });
  assert.ok(!JSON.stringify(legacy).includes(append.message.text));
  const mainScope = chats.scope(authority, chatId);
  const reader = await chats.create(authority, "Reader", "grogu");
  const readerScope = chats.scope(authority, reader.id);
  assert.ok(receipt?.messageId);
  const postedMessageId = receipt.messageId;
  for (const { requester, reference, targetScope, targetId, messageId, expected, query } of [
    {
      requester: mainScope,
      reference: "current",
      targetScope: mainScope,
      targetId: chatId,
      messageId: postedMessageId,
      expected: /A second synthetic result/,
      query: "second synthet",
    },
    {
      requester: readerScope,
      reference: "main",
      targetScope: mainScope,
      targetId: chatId,
      messageId: postedMessageId,
      expected: /A second synthetic result/,
      query: "second synthet",
    },
    {
      requester: readerScope,
      reference: ordinaryScope.sessionKey,
      targetScope: ordinaryScope,
      targetId: ordinary.id,
      messageId: responseId,
      expected: /Synthetic metered reply/,
      query: "metered reply",
    },
  ]) {
    const toolOptions = {
      agentSessionKey: requester.sessionKey,
      config: { session: { store: mainScope.storePath } },
      async callGateway() {
        assert.fail("Journal-only tool reads must not use the legacy transcript.");
      },
    };
    const results = await withHostSessionAccess(
      {
        ...authority,
        creatorProfileId: authority.profileId,
        transcriptSearchMatch: "prefix",
        readTranscript: (sessionKey, expectedSessionId) =>
          chats.readCommittedToolTranscript(authority, sessionKey, expectedSessionId),
        async resolve({ requesterSessionKey, reference: target }) {
          if (
            requesterSessionKey === requester.sessionKey &&
            (target === reference || target === targetScope.sessionKey)
          ) {
            return { ...targetScope, sessionId: targetId };
          }
          return undefined;
        },
      },
      async (): Promise<{
        history: unknown;
        text: unknown;
        search: unknown;
        credentialSearch: unknown;
      }> => {
        const history = createSessionsHistoryTool(toolOptions);
        const search = createSessionsSearchTool(toolOptions);
        const anchor = { sessionKey: reference, messageId };
        return {
          history: (await history.execute("history", { ...anchor, limit: 1 })).details,
          text: (await history.execute("text", { ...anchor, textCursor: "start" })).details,
          search: (
            await search.execute("search", {
              sessionKey: reference,
              query,
            })
          ).details,
          credentialSearch: (
            await search.execute("credential-search", {
              sessionKey: reference,
              query: "syntheticopaquecredential",
            })
          ).details,
        };
      },
    );
    assert.match(JSON.stringify(results.history), expected);
    assert.match(JSON.stringify(results.text), expected);
    const search = results.search;
    assert.ok(isRecord(search) && Array.isArray(search.results));
    assert.equal(search.results[0]?.messageId, messageId);
    assert.ok(search.results[0]?.timestamp > 0);
    assert.ok(isRecord(results.credentialSearch));
    assert.deepEqual(results.credentialSearch.results, []);
  }
  const nextBindingId = randomUUID();
  const nextBinding = {
    ...binding,
    requestId: nextBindingId,
    request: { ...binding.request, requestId: nextBindingId },
  };
  await runEdit({
    type: "append",
    operationId: `protected-reply-binding:${nextBindingId}`,
    message: { text: "", operation: { kind: "binding", ...nextBinding } },
  });
  assert.equal((await reopened.read(authority, chatId)).messages.length, 3);
  const side = await reopened.createSide(
    authority,
    chatId,
    { requestId: randomUUID() },
    undefined,
    { authority, files, scripts },
  );
  const sideHistory = await reopened.readWithUsage(authority, side.chat.id);
  assert.deepEqual(sideHistory.chat.messages, []);
  assert.deepEqual(sideHistory.journalMessages, postedMessages);
  assert.deepEqual(sideHistory.journalMessages?.[1]?.attachments, [image.metadata]);
  const current = (await reopened.readEntry(authority, chatId)).protectedSdkJournal;
  assert.ok(current);
  const child = (await reopened.readEntry(authority, side.chat.id)).protectedSdkJournal;
  assert.ok(child);
  assert.notEqual(child.sdkSessionId, current.sdkSessionId);
  const requestId = randomUUID();
  const nativeRunId = randomUUID();
  const ownerTestSessionHash = createHash("sha256").update("fixture-owner-test").digest("hex");
  const newUser = randomUUID();
  const newReply = randomUUID();
  const turnId = "fixture-turn";
  const worker = { bootGeneration: randomUUID(), workspaceId: randomUUID(), jobId: randomUUID() };
  const warmed = await reopened.prepareSdkJournalWarm({
    authority,
    chatId,
    files,
    worker,
    expectedGeneration: current.generation,
  });
  assert.equal(warmed.sdkSessionId, current.sdkSessionId);
  assert.equal(
    (await reopened.readEntry(authority, chatId)).protectedSdkJournal?.generation,
    current.generation,
  );
  const send = {
    authority,
    chatId,
    files,
    worker,
    readWorkerFence: () => worker,
    restoredLease: warmed.lease,
    expectedGeneration: current.generation,
    retainForRecovery: () => assert.fail("The test turn must settle."),
  };
  await assert.rejects(
    reopened.prepareSdkJournalTurn({ ...send, worker: { ...worker, jobId: randomUUID() } }),
    /publication lease is no longer current/u,
  );
  const custody = await reopened.prepareSdkJournalTurn(send);
  assert.equal(custody.opening.leaseId, warmed.leaseId);
  const log = await warmed.restore.read("events.jsonl", 0, MEMBER_WORKER_CHUNK_BYTES);
  const workspace = await warmed.restore.read("workspace.yaml", 0, MEMBER_WORKER_CHUNK_BYTES);
  const events = Buffer.concat([
    log.data,
    Buffer.from(
      [
        {
          type: "user.message",
          id: newUser,
          data: { messageId: newUser, clientTurnId: requestId, content: "Disposable." },
        },
        { type: "assistant.turn_start", id: randomUUID(), data: { turnId } },
        {
          type: "assistant.message",
          id: newReply,
          data: { turnId, originatingMessageId: newUser, content: "Synthetic reply." },
        },
        { type: "assistant.turn_end", id: randomUUID(), data: { turnId } },
      ]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join(""),
    ),
  ]);
  const modelFallback = {
    reason: "sparky_unavailable",
    requestedModel: { provider: "sparky", id: "primary-fixture" },
    effectiveModel: { provider: "github-copilot", id: "fixture" },
  } as const;
  const savedFile = {
    id: `artifact-${randomUUID()}`,
    version: randomUUID(),
    name: "studio.html",
    size: 42,
  };
  const nativeReplyUsage = {
    contextTokens: 100,
    outputTokens: 3,
    provider: "github-copilot",
    model: "fixture",
  } as const;
  const saved = await custody.publish(
    {
      leaseId: custody.opening.leaseId,
      sdkSessionId: custody.opening.sdkSessionId,
      files: current.files.map((file) =>
        file.name === "events.jsonl"
          ? {
              name: file.name,
              bytes: events.length,
              sha256: createHash("sha256").update(events).digest("hex"),
            }
          : file,
      ),
    },
    async (name, offset, limit) => {
      if (name !== "events.jsonl") {
        return workspace;
      }
      const data = events.subarray(offset, offset + limit);
      return { data, totalBytes: events.length, eof: offset + data.length === events.length };
    },
    {
      requestId,
      runId: nativeRunId,
      replyUsage: nativeReplyUsage,
      ownerTestSessionHash,
      userText: "Disposable.",
      answer: "Synthetic reply.",
      reply: { answeringModel: modelFallback.effectiveModel, modelFallback, files: [savedFile] },
    },
  );
  const currentRead = await chats.reopen().readWithUsage(authority, chatId);
  assert.deepEqual(currentRead.usage, nativeReplyUsage);
  const currentReply = currentRead.chat.messages.at(-1);
  assert.deepEqual(currentReply?.answeringModel, modelFallback.effectiveModel);
  assert.deepEqual(currentReply?.modelFallback, modelFallback);
  assert.deepEqual(currentReply?.files, [savedFile]);
  const afterSend = await reopened.readEntry(authority, chatId);
  assert.ok(afterSend.lifecycleRevision);
  const sharePin = await reopened.withRefreshedSharePin(
    authority,
    chatId,
    afterSend.lifecycleRevision,
    authority.signal,
    async (pin) => pin,
  );
  assert.equal(sharePin.source, "sdk-journal");
  assert.equal(
    (await reopened.readPinnedSharedChat(authority, chatId, sharePin))?.messages.at(-1)?.id,
    newReply,
  );
  const journalReport = await reopened.readReportChatSource(authority, chatId);
  const reportPin = captureProtectedReportChatReference(
    journalReport.events,
    [],
    Date.now(),
    journalReport.chat.title,
    journalReport.source,
  );
  assert.equal(
    (await reopened.readRetainedReportChatSource(authority, chatId, reportPin))?.chat.messages.at(
      -1,
    )?.id,
    newReply,
  );
  const researchSource = {
    sessionKey: reopened.scope(authority, chatId).sessionKey,
    sessionId: chatId,
    lifecycleRevision: afterSend.lifecycleRevision ?? null,
    runId: nativeRunId,
  };
  assert.deepEqual(await reopened.readRunSource(authority, researchSource), {
    responseId: newReply,
  });
  await assert.rejects(
    reopened.readRunSource(authority, { ...researchSource, boundResponseId: randomUUID() }),
    { code: "delivery_pending" },
  );
  const oldVersion = String(afterSend.updatedAt);
  await reopened.rename(authority, chatId, oldVersion, "Updated Main");
  await assert.rejects(
    runEdit({
      type: "truncate",
      version: oldVersion,
      generation: saved.generation,
      userMessageId: newUser,
      replyMessageId: newReply,
    }),
    { code: "version_mismatch" },
  );
  const exactTail = {
    type: "truncate",
    generation: saved.generation,
    userMessageId: newUser,
    replyMessageId: newReply,
  } as const;
  await assert.rejects(runEdit({ ...exactTail, ownerTestSessionHash: "different-test-session" }), {
    code: "forbidden",
  });
  assert.equal(
    (await reopened.readEntry(authority, chatId)).protectedSdkJournal?.generation,
    saved.generation,
  );
  assert.ok(
    !(await reopened.read(authority, chatId)).messages.some(
      (message) => "ownerTestSessionHash" in message,
    ),
  );
  const truncated = await runEdit({ ...exactTail, ownerTestSessionHash });
  assert.equal(
    truncated.importedIdentities?.some(
      ([, entry]) => entry.id === newUser || entry.id === newReply,
    ),
    false,
  );
  assert.deepEqual(
    (await reopened.read(authority, chatId)).messages.map(({ id }) => id),
    [alert.messageId, legacyUser?.id, receipt?.messageId],
  );
  assert.equal(await reopened.readPinnedSharedChat(authority, chatId, sharePin), undefined);
  assert.equal(
    await reopened.readRetainedReportChatSource(authority, chatId, reportPin),
    undefined,
  );
  const queued = {
    requestId: randomUUID(),
    start: false,
    draft: {
      name: "Synthetic trail watch",
      instructions: "Check the synthetic trail conditions.",
      whenToNotify: "Only on a change.",
      agentId: "grogu",
      model: { provider: "github-copilot", id: "fixture" },
      schedule: { kind: "every", everyMs: 3_600_000 },
    },
  } as const;
  const queuedRun = randomUUID();
  const staged = await reopened.prepareSdkJournalTurn({
    authority,
    chatId,
    files,
    worker,
    readWorkerFence: () => worker,
    expectedGeneration: truncated.generation,
    retainForRecovery: () => assert.fail("The test turn must settle."),
  });
  assert.deepEqual(await reopened.readMainCreationIntents(authority, chatId, queuedRun), []);
  await staged.publish(
    {
      leaseId: staged.opening.leaseId,
      sdkSessionId: staged.opening.sdkSessionId,
      files: truncated.files.map((file) =>
        file.name === "events.jsonl"
          ? {
              name: file.name,
              bytes: events.length,
              sha256: createHash("sha256").update(events).digest("hex"),
            }
          : file,
      ),
    },
    async (name, offset, limit) => {
      if (name !== "events.jsonl") {
        return workspace;
      }
      const data = events.subarray(offset, offset + limit);
      return { data, totalBytes: events.length, eof: offset + data.length === events.length };
    },
    {
      requestId,
      runId: queuedRun,
      userText: "Disposable.",
      answer: "Synthetic reply.",
      creationIntents: [queued],
    },
  );
  const reopenedAfterQueue = chats.reopen();
  assert.deepEqual(await reopenedAfterQueue.readMainCreationIntents(authority, chatId, queuedRun), [
    queued,
  ]);
  assert.deepEqual(await reopenedAfterQueue.creationOperations(authority, chatId), [
    { request: queued },
  ]);
  const queuedGeneration = (await reopenedAfterQueue.readEntry(authority, chatId))
    .protectedSdkJournal?.generation;
  assert.ok(queuedGeneration);
  await assert.rejects(
    runEdit({
      type: "truncate",
      generation: queuedGeneration,
      userMessageId: newUser,
      replyMessageId: newReply,
    }),
    { code: "main_tail_changed" },
  );
  await runEdit(
    {
      type: "append",
      operationId: "test:side-result",
      message: mainJournalPost({ text: "Synthetic side result." }),
    },
    side.chat.id,
  );
  const sideReply = (await reopened.read(authority, side.chat.id)).messages.at(-1);
  assert.ok(sideReply);
  const returnInput = { requestId: randomUUID(), messageIds: [sideReply.id] };
  const appendReturn: NonNullable<Parameters<typeof reopened.returnSide>[4]> = async (
    parentId,
    edit,
    admittedTurn,
  ) => {
    await reopened.editSdkJournal({
      authority,
      chatId: parentId,
      files,
      scripts,
      edit: { type: "append", ...edit },
      admittedTurn,
      retainForRecovery: () => assert.fail("The returned side reply must settle."),
    });
    const returnedReceipt = await reopened.readSdkJournalReceipt(
      authority,
      parentId,
      edit.operationId,
    );
    assert.ok(returnedReceipt);
    return returnedReceipt;
  };
  const returned = await reopened.returnSide(
    authority,
    side.chat.id,
    returnInput,
    undefined,
    appendReturn,
  );
  assert.match(returned.message.text, /Synthetic side result\./u);
  assert.equal(returned.message.sideNote?.chatId, side.chat.id);
  assert.deepEqual(
    await reopened.returnSide(authority, side.chat.id, returnInput, undefined, () =>
      assert.fail("A returned reply must not be written twice."),
    ),
    returned,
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

void test("canonical Main alert and Research appends share the exact native writer fence", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: "notice-owner", assertCurrent() {}, async revalidate() {} };
  const otherAuthority = { ...authority, profileId: "other-notice-owner" };
  const automationId = randomUUID();
  const resultId = randomUUID();
  const alert = { automationId, resultId, audience: "owner" as const, runId: randomUUID() };
  const alertText = "The synthetic trail forecast changed.";
  const conversations = createProtectedAutomationConversations({
    chats,
    chatDisclosures: chats.disclosures,
    async readResult() {
      return { alert, text: `[[GROGU_NOTIFICATION]]\n${alertText}\n[[/GROGU_NOTIFICATION]]` };
    },
    async assertPublicationSource() {
      return undefined;
    },
    withStorage: (_authority, _kind, operation) => operation(),
    assertIdle() {},
  });
  const { chatId } = await conversations.main(authority);
  const otherMain = await conversations.main(otherAuthority);
  const target = { ownerProfileId: authority.profileId, chatId };
  const publication = {
    operationId: randomUUID(),
    automationId: null,
    runId: randomUUID(),
    sourceSessionKey: null,
    sourceSessionId: null,
    sourceLifecycleRevision: null,
    topicId: null,
    topicCreatedAtMs: null,
    topicRevision: null,
    completionId: null,
    kind: "main" as const,
    sessionKey: chats.scope(authority, chatId).sessionKey,
    sessionId: chatId,
    message: "Synthetic Research found a new trail closure.",
    requestFingerprint: "synthetic",
    createdAtMs: Date.now(),
    resultId,
    receiptJson: null,
    blockedCode: null,
    destinationLifecycleRevision:
      (await chats.readEntry(authority, chatId)).lifecycleRevision ?? null,
  };
  const heldReply = holdNextNativeAppendReply(t, chatId);
  const delivering = conversations.deliver(authority, { alert, text: alertText });
  const releaseReply = await Promise.race([
    heldReply,
    delivering.then(() => assert.fail("Expected the real native commit reply")),
  ]);
  const signal = new AbortController().signal;
  let drained = false;
  const closing = chats.disclosures.closeTrackedAdmission(target, signal).then((closure) => {
    drained = true;
    return closure;
  });
  try {
    const otherClosed = await chats.disclosures.closeTrackedAdmission(
      { ownerProfileId: otherAuthority.profileId, chatId: otherMain.chatId },
      signal,
    );
    assert.equal(otherClosed.status, "closed");
    otherClosed.reopen();
    assert.equal(drained, false);
  } finally {
    releaseReply();
  }
  const closed = await closing;
  assert.equal(closed.status, "closed");
  try {
    await delivering;
    const other = await conversations.deliver(otherAuthority, { alert, text: alertText });
    assert.equal(other.chatId, otherMain.chatId);
    await assert.rejects(conversations.deliverResearch(authority, publication), {
      status: 503,
      code: "unavailable",
    });
  } finally {
    closed.reopen();
  }
  const receipt = await conversations.deliverResearch(authority, publication);
  assert.equal(receipt.kind, "owner_inbox");
  assert.deepEqual(
    (await chats.read(authority, chatId)).messages.map(({ text }) => text),
    [alertText, publication.message],
  );
  const linked = await conversations.deliverResearch(
    authority,
    {
      ...publication,
      operationId: randomUUID(),
      automationId,
      topicId: "trail-forecast",
      message: `[[GROGU_NOTIFICATION]]\n${publication.message}\n[[/GROGU_NOTIFICATION]]`,
    },
    { title: "Synthetic trail closure", shortTitle: "Trail closure" },
  );
  const linkedMessage = (await chats.read(authority, chatId)).messages.find(
    ({ id }) => id === linked.messageId,
  );
  assert.equal(linkedMessage?.automationAlert?.topicTitle, "Synthetic trail closure");
  assert.equal(linkedMessage?.automationAlert?.topicShortTitle, "Trail closure");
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

void test("an unknown automation save refuses to close its source Main", async (t) => {
  const chats = await createChats(t);
  const authority = { profileId: "creation-owner", assertCurrent() {}, async revalidate() {} };
  const entered = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  const conversations = createProtectedAutomationConversations({
    chats,
    chatDisclosures: chats.disclosures,
    readResult: async () => assert.fail("This is an automation creation."),
    assertPublicationSource: async () => assert.fail("This is an automation creation."),
    withStorage: (_authority, _kind, operation) => operation(),
    assertIdle() {},
    creation: {
      async save() {
        entered.resolve();
        await save.promise;
      },
      activate: async () => assert.fail("An unknown save cannot activate."),
      read: async () => assert.fail("An unknown save cannot emit a receipt."),
    },
  });
  const { chatId } = await conversations.main(authority);
  const target = { ownerProfileId: authority.profileId, chatId };
  const starting = conversations.start(authority, {
    requestId: "uncertain-save",
    start: true,
    draft: {
      name: "Synthetic draft",
      instructions: "Review synthetic material.",
      whenToNotify: "Never",
      agentId: "grogu",
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 60_000 },
    },
  });
  await Promise.race([entered.promise, starting.then(() => assert.fail("Expected save."))]);
  const signal = AbortSignal.timeout(10_000);
  const closing = chats.disclosures.closeTrackedAdmission(target, signal);
  const error = new SqliteWorkerError("Synthetic lost automation save outcome", "outcome-unknown");
  const result = assert.rejects(starting, (cause) => cause === error);
  const refused = assert.rejects(closing, { status: 503, code: "unavailable" });
  save.reject(error);
  await Promise.all([result, refused]);
  await assert.rejects(chats.disclosures.closeTrackedAdmission(target, signal), { status: 503 });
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

test("automation conversations use private native Main anchors", async (t) => {
  const chats = await createChats(t);
  const member = { profileId: randomUUID(), assertCurrent() {}, async revalidate() {} };
  const follower = { ...member, profileId: randomUUID() };
  const automationId = randomUUID();
  const resultId = randomUUID();
  const runId = randomUUID();
  const invalidNotices = new Map<string, string>([
    [
      randomUUID(),
      "✅ Done: The member has received the morning Seattle weather briefing. — paused. Current NWS Seattle forecast and KBFI observation checked; briefing includes a source link and notify:true decision.\n\nRain is likely in Seattle this morning.",
    ],
    [randomUUID(), "A report with no notification markers."],
    [randomUUID(), "[[GROGU_NOTIFICATION]]\n \n[[/GROGU_NOTIFICATION]]\nPrivate note."],
    [
      randomUUID(),
      "[[GROGU_NOTIFICATION]]\nFirst report.\n[[/GROGU_NOTIFICATION]]\n[[GROGU_NOTIFICATION]]\nSecond report.\n[[/GROGU_NOTIFICATION]]",
    ],
  ]);
  const conversations = createProtectedAutomationConversations({
    chats,
    chatDisclosures: chats.disclosures,
    async readResult(authority, _automationId, selectedResultId) {
      if (authority.profileId !== member.profileId && authority.profileId !== follower.profileId) {
        throw new ProtectedError(404, "not_found", "Result not found.");
      }
      return {
        text:
          invalidNotices.get(selectedResultId) ??
          [
            "Private run note not for Main.",
            "[[GROGU_NOTIFICATION]]",
            "✅ Done: The class spot is booked.",
            "",
            "- The event moved to Tuesday, but no post was delivered.",
            "- Main delivery was blocked because no authorized destination was available; a **20-minute** recheck was proposed.",
            "- I logged the uncertainty; no source provider was budgeted, and the Main post couldn’t be staged without a host-authorized session reference.",
            "- No research providers were available in `source_list`, so I made no fresh web checks.",
            "- Consolidation was blocked by missing retirement authorization.",
            "- Couldn't post to Main: the authorized reference was missing.",
            "- No fresh fetch was possible, as the source list had no entries.",
            "- Next check proposed in 15m.",
            "- Neither source nor provider budget was available this run.",
            "- No post was delivered.",
            "- Proposed the next check in 20 minutes.",
            "- Recorded the notify:true decision.",
            "**Run summary:** the internal source check finished.",
            "Paused: completion condition met.",
            "[[/GROGU_NOTIFICATION]]",
            "Private tail not for Main.",
          ].join("\n"),
        alert: {
          automationId,
          resultId,
          runId,
          audience: authority.profileId === member.profileId ? "owner" : "follower",
        },
      };
    },
    async assertPublicationSource(authority, publication) {
      const selectedAutomationId = publication.automationId;
      if (authority.profileId !== member.profileId || selectedAutomationId !== automationId) {
        throw new ProtectedError(403, "forbidden", "Research delivery requires member ownership.");
      }
      return { automationName: "Synthetic watch" };
    },
    withStorage: (_authority, _kind, operation) => operation(),
    assertIdle() {},
  });
  const main = await conversations.main(member);
  assert.deepEqual(await conversations.main(member), main);
  const followerMain = await conversations.main(follower);
  assert.notEqual(followerMain.chatId, main.chatId);
  const delivered = await conversations.deliver(member, {
    text: "Never trust supplied delivery text",
    alert: {
      automationId,
      resultId,
      runId,
      audience: "owner",
      automationName: "Course watch [winter]",
    },
  });
  assert.deepEqual(
    await conversations.deliver(member, {
      text: "Retry",
      alert: { automationId, resultId, runId, audience: "owner" },
    }),
    delivered,
  );
  const messages = (await chats.read(member, main.chatId)).messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.id, delivered.messageId);
  assert.equal(delivered.text, messages[0]?.text);
  assert.equal(
    messages[0]?.text,
    "**From Course watch \\[winter\\]**\n\n✅ Done: The class spot is booked.\n\n- The event moved to Tuesday.",
  );
  assert.equal(messages[0]?.automationAlert?.runId, runId);
  const initial = await chats.readForTurn(member, main.chatId);
  assert.deepEqual(initial.messages, messages);
  assert.deepEqual(initial.modelHistory, []);
  for (const invalidResult of invalidNotices.keys()) {
    await assert.rejects(
      conversations.deliver(member, {
        text: "",
        alert: { automationId, resultId: invalidResult, runId: randomUUID(), audience: "owner" },
      }),
      /There is no member-facing Main update/u,
    );
  }
  assert.equal((await chats.read(member, main.chatId)).messages.length, 1);
  assert.equal((await chats.read(follower, followerMain.chatId)).messages.length, 0);
  await assert.rejects(chats.read(follower, main.chatId), /Chat not found/);
  const post = (n: number) =>
    chats.appendConversationMessage(member, main.chatId, {
      operationId: randomUUID(),
      text: `[[GROGU_NOTIFICATION]]\nFixture notification [${n}] reports a material event.\n[[/GROGU_NOTIFICATION]]`,
      alert: {
        automationId,
        resultId: randomUUID(),
        runId: randomUUID(),
        audience: "owner",
      },
    });
  for (let n = 1; n <= 12; n++) {
    await post(n);
  }
  const selectedPosts = (await chats.readForTurn(member, main.chatId, "send")).automationPosts;
  assert.ok(selectedPosts);
  const noticeNumbers = (posts: readonly { text: string }[]) =>
    posts.map(({ text }) => Number(/notification \[(\d+)\]/u.exec(text)?.[1]));
  assert.deepEqual(noticeNumbers(selectedPosts.posts), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

  // A post after the snapshot stays new even when it precedes the saved user row.
  await post(13);
  const entry = await chats.readEntry(member, main.chatId);
  const save = (text: string, through: string | null, context: string) =>
    chats.saveUserMessage(member, main.chatId, {
      text,
      mainAutomationPosts: { through, context },
      runId: randomUUID(),
      timestamp: Date.now(),
      parentLifecycleRevision: entry.lifecycleRevision ?? null,
    });
  const firstContext = selectedPosts.posts.map(({ text }) => text).join("\n\n");
  await save("First user turn", selectedPosts.through, firstContext);

  const reopened = chats.reopen();
  const reply = (await reopened.readForTurn(member, main.chatId, "reply")).automationPosts;
  assert.deepEqual(reply, { through: selectedPosts.through, posts: [] });
  await save("Reply to an earlier post", selectedPosts.through, "");
  const second = await reopened.readForTurn(member, main.chatId, "send");
  assert.ok(second.automationPosts);
  assert.deepEqual(noticeNumbers(second.automationPosts.posts), [13]);
  assert.equal(second.modelHistory.at(-2)?.text, `First user turn\n\n${firstContext}`);
  assert.equal(second.messages.at(-2)?.text, "First user turn");

  const secondContext = second.automationPosts.posts[0]!.text;
  await save("Second user turn", second.automationPosts.through, secondContext);
  const third = await reopened.readForTurn(member, main.chatId, "send");
  assert.deepEqual(third.automationPosts?.posts, []);
  assert.equal(third.messages.filter((message) => message.automationAlert).length, 14);
  assert.equal(third.modelHistory.at(-1)?.text, `Second user turn\n\n${secondContext}`);
});

async function seedTransientChild(t: TestContext, inSideChat = false) {
  const {
    chats,
    authority: member,
    parent: main,
    append,
    user,
    assistant,
  } = await seedSideParent(t);
  const owner = await acquireProtectedStateOwner(chats.env.OPENCLAW_STATE_DIR);
  assert.ok(owner);
  t.after(() => owner.release());
  const { profileId } = member;
  const authority = { profileId, assertCurrent: owner.assertCurrent };
  if (inSideChat) {
    await append(main.id, [user("Question"), assistant("Answer")]);
  }
  const parent = inSideChat
    ? (await chats.createSide(authority, main.id, { requestId: randomUUID() })).chat
    : main;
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

void test("chat deletion keeps the parent and its files until its transient child settles", async (t) => {
  const { chats, authority, main, parent, childId, readChild } = await seedTransientChild(t, true);
  let filesRemoved = false;
  const remove = () =>
    chats.delete(authority, parent.id, parent.version, async () => {
      filesRemoved = true;
    });
  await assert.rejects(remove(), { code: "busy" });
  const mainVersion = String((await chats.readEntry(authority, main.id)).updatedAt);
  await assert.rejects(
    chats.delete(authority, main.id, mainVersion, async () => assert.fail("Removed parent files"), [
      parent.id,
    ]),
    { code: "busy" },
  );
  assert.equal(filesRemoved, false);
  assert.equal((await chats.readEntry(authority, parent.id)).sessionId, parent.id);
  assert.equal((await readChild())?.sessionId, childId);
  assert.deepEqual(await chats.recoverTransient(authority.assertCurrent), {
    deleted: 1,
    skipped: 0,
  });
  await remove();
  assert.equal(filesRemoved, true);
  assert.deepEqual(
    (await chats.list(authority)).map(({ id }) => id),
    [main.id],
  );
  assert.equal(await readChild(), undefined);
});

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

void test("chat publication recovers only its committed native run, excluding inherited side replies", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  await append(parent.id, [user("Parent question"), assistant("Parent answer")]);
  const parentResponse = (await chats.read(authority, parent.id)).messages.at(-1);
  assert.ok(parentResponse);
  await chats.saveRunUsage(authority, parent.id, {
    runId: "parent-run",
    responseId: parentResponse.id,
    parentLifecycleRevision:
      (await chats.readEntry(authority, parent.id)).lifecycleRevision ?? null,
    requests: [],
  });
  const { chat: side } = await chats.createSide(authority, parent.id, { requestId: randomUUID() });
  const source = {
    ...chats.scope(authority, side.id),
    sessionId: side.id,
    lifecycleRevision: (await chats.readEntry(authority, side.id)).lifecycleRevision ?? null,
    runId: "parent-run",
  };
  assert.equal(await chats.readRunSource(authority, source), undefined);
  await append(side.id, [
    user("Side question"),
    { ...assistant("Side answer"), usage: { input: 8, output: 3 } },
  ]);
  const response = (await chats.read(authority, side.id)).messages.at(-1);
  assert.ok(response);
  const sideSource = { ...source, runId: "side-run" };
  assert.equal(await chats.readRunSource(authority, sideSource), undefined);
  assert.deepEqual(
    await chats.readRunSource(authority, { ...sideSource, boundResponseId: response.id }),
    { responseId: response.id },
  );
  await assert.rejects(
    chats.readRunSource(authority, { ...sideSource, boundResponseId: parentResponse.id }),
    /reply is unavailable/,
  );
  await chats.saveRunUsage(authority, side.id, {
    runId: sideSource.runId,
    responseId: response.id,
    parentLifecycleRevision: source.lifecycleRevision,
    requests: [],
  });
  assert.deepEqual((await chats.readWithUsage(authority, side.id)).usage, {
    contextTokens: 8,
    inputTokens: 8,
    outputTokens: 3,
    provider: "sparky",
    model: "synthetic",
  });
  assert.deepEqual(await chats.readRunSource(authority, sideSource), { responseId: response.id });
  await assert.rejects(
    chats.readRunSource(authority, { ...sideSource, boundResponseId: parentResponse.id }),
    /association changed/,
  );
  await assert.rejects(
    chats.readRunSource(authority, { ...sideSource, lifecycleRevision: "replacement" }),
    /replaced/,
  );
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

void test("a side chat forks the parent's completed prefix and projects only its own messages", async (t) => {
  const { chats, authority, parent, append, user, assistant, rawEvents } = await seedSideParent(t);
  await append(parent.id, [
    user("First question"),
    assistant("First answer"),
    user("Second question"),
    assistant("Second answer"),
    user("An unfinished question"),
  ]);
  const requestId = randomUUID();
  const { chat: side, created } = await chats.createSide(authority, parent.id, {
    requestId,
    title: "Detour",
  });
  assert.equal(created, true);
  const parentMessages = (await chats.read(authority, parent.id)).messages;
  assert.equal(side.title, "Detour");
  assert.equal(side.side?.parentId, parent.id);
  assert.deepEqual(side.side?.forkedAt, { messageId: parentMessages[3]?.id, messageCount: 4 });
  assert.equal((await chats.read(authority, side.id)).messages.length, 0);

  const parentEvents = await rawEvents(parent.id);
  const sideEvents = await rawEvents(side.id);
  const messageEvents = (events: unknown[]) =>
    events.filter((event) => (event as { type?: string }).type === "message");
  // The inherited prefix is copied unchanged, including its entry ids, and stops before the open turn.
  assert.deepEqual(messageEvents(sideEvents), messageEvents(parentEvents).slice(0, 4));
  assert.deepEqual(
    (await chats.readReportChatSource(authority, side.id)).events,
    [],
    "report evidence for a side chat excludes the inherited parent prefix",
  );

  await append(side.id, [user("A side question"), assistant("A side answer")]);
  assert.deepEqual(
    (await chats.read(authority, side.id)).messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: "A side question" },
      { role: "assistant", text: "A side answer" },
    ],
  );
  const report = await chats.readReportChatSource(authority, side.id);
  assert.deepEqual(
    messageEvents(report.events).map(
      (event) => (event as { message: { role: string } }).message.role,
    ),
    ["user", "assistant"],
  );
  assert.deepEqual(
    (
      await chats.readRetainedReportChatSource(
        authority,
        side.id,
        captureProtectedReportChatReference(report.events.slice(0, 1), [], 0, "Detour"),
      )
    )?.chat.messages.map(({ text }) => text),
    ["A side question"],
    "a retained report bound counts only the side chat's own events",
  );
  assert.equal((await chats.read(authority, parent.id)).messages.length, 5);
  assert.equal(
    messageEvents(await rawEvents(parent.id)).length,
    5,
    "the parent transcript does not receive side chat messages",
  );
  assert.deepEqual(
    (await chats.list(authority))
      .map(({ id, side: link }) => ({ id, parentId: link?.parentId }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
    [
      { id: parent.id, parentId: undefined },
      { id: side.id, parentId: parent.id },
    ].toSorted((a, b) => a.id.localeCompare(b.id)),
  );
});

void test("a retained chat projection excludes an overlapping append and refuses a rewritten prefix", async (t) => {
  const { chats, authority, parent, append, user, assistant, rawEvents } = await seedSideParent(t);
  await append(parent.id, [user("Original question"), assistant("Original answer")]);
  const source = await chats.readReportChatSource(authority, parent.id);
  const reference = captureProtectedReportChatReference(source.events, [], 0, source.chat.title);
  await chats.rename(authority, parent.id, source.chat.version, "Later title");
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
    assert.equal(retained?.chat.title, source.chat.title);
    assert.equal(
      (await chats.read(authority, parent.id)).messages.at(-1)?.text,
      "Later derived answer",
    );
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
  const original = await chats.read(authority, parent.id);
  const events = await rawEvents(parent.id);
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
  assert.deepEqual(original.messages[0]?.attachments, [attachment]);
  await chats.rename(authority, parent.id, original.version, "Later title");
  await append(parent.id, [user("Later question"), assistant("Later private answer")]);

  const read = (ref = reference) => chats.reopen().readPinnedSharedChat(authority, parent.id, ref);
  assert.deepEqual(await read(), {
    id: original.id,
    title: original.title,
    updatedAt: original.updatedAt,
    version: original.version,
    messages: [
      { id: original.messages[0]?.id, role: "user", text: "A shared question" },
      {
        id: original.messages[1]?.id,
        role: "assistant",
        text: "A shared answer",
        status: "complete",
      },
    ],
  });
  const live = await chats.read(authority, parent.id);
  assert.equal(live.title, "Later title");
  assert.equal(live.messages.at(-1)?.text, "Later private answer");
  assert.equal(await read({ ...reference, digest: "0".repeat(64) }), undefined);
  assert.equal(await read({ ...reference, eventCount: 0 }), undefined);

  await replaceTranscriptEvents(scope, events);
  assert.equal(await read(), undefined, "the same digest does not authorize a replaced history");
});

void test("a side chat forked over hidden retry prompts keeps its own messages", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  await append(parent.id, [
    user("Not just overnight"),
    {
      ...user("Continue the current task."),
      provenance: { kind: "internal_system" },
      display: false,
    },
    assistant("Updated the draft."),
  ]);
  const { chat: side } = await chats.createSide(authority, parent.id, { requestId: randomUUID() });
  assert.equal(side.side?.forkedAt.messageCount, 2);
  // Forks saved before hidden prompts were filtered counted the hidden row as a message.
  const scope = { ...chats.scope(authority, side.id), sessionId: side.id };
  const current = await readSessionEntryReadOnlyInWorker({ ...scope, projection: "full" });
  assert.ok(current?.protectedSideForkedAt);
  await applySessionEntryOperation(
    scope,
    {
      kind: "fields",
      expected: { sessionId: side.id, updatedAt: current.updatedAt },
      patch: { protectedSideForkedAt: { ...current.protectedSideForkedAt, messageCount: 3 } },
    },
    { requireWriteSuccess: true },
  );
  await append(side.id, [user("A side question"), assistant("A side answer")]);
  assert.deepEqual(
    (await chats.read(authority, side.id)).messages.map(({ text }) => text),
    ["A side question", "A side answer"],
  );
  await append(parent.id, [user("A later parent question"), assistant("A later parent answer")]);
  const { messages, modelHistory } = await chats.readForTurn(authority, side.id);
  assert.deepEqual(
    messages.map(({ text }) => text),
    ["A side question", "A side answer"],
  );
  assert.deepEqual(
    modelHistory.map(({ text }) => text),
    ["Not just overnight", "Updated the draft.", "A side question", "A side answer"],
  );
});

void test("a fork replays the frozen parent compaction without exposing retired text", async (t) => {
  const { chats, authority, parent, append, user, assistant, rawEvents } = await seedSideParent(t);
  await append(parent.id, [
    user("Retired raw question"),
    assistant("Retired raw answer"),
    user("Retained question"),
    assistant("Retained answer"),
  ]);
  const events = await rawEvents(parent.id);
  const kept = events.find(
    (entry) =>
      isRecord(entry) && isRecord(entry.message) && entry.message.content === "Retained question",
  );
  const last = events.at(-1);
  assert.ok(isRecord(kept) && typeof kept.id === "string");
  assert.ok(isRecord(last) && typeof last.id === "string");
  await replaceTranscriptEvents({ ...chats.scope(authority, parent.id), sessionId: parent.id }, [
    ...events,
    {
      type: "compaction",
      id: randomUUID(),
      parentId: last.id,
      timestamp: new Date().toISOString(),
      summary: "Frozen summary of earlier turns.",
      firstKeptEntryId: kept.id,
      tokensBefore: 100,
    },
  ]);
  await append(parent.id, [user("After summary"), assistant("Parent reply before fork")]);
  const { chat: side } = await chats.createSide(authority, parent.id, { requestId: randomUUID() });
  await append(parent.id, [user("Later parent turn"), assistant("Later private reply")]);
  const { messages, modelHistory } = await chats.readForTurn(authority, side.id);
  assert.deepEqual(messages, []);
  assert.deepEqual(
    modelHistory.map(({ text }) => text),
    [
      "Summary of earlier conversation:\nFrozen summary of earlier turns.",
      "Retained question",
      "Retained answer",
      "After summary",
      "Parent reply before fork",
    ],
  );
  const files = await createAuthorizedUserFiles({
    usersRoot: chats.usersRoot,
    ...authority,
    maxBytes: 64_000,
  });
  t.after(() => files.dispose());
  await assert.rejects(
    chats.editSdkJournal({
      authority: { ...authority, async revalidate() {}, signal: new AbortController().signal },
      chatId: side.id,
      files,
      scripts: {
        async openNativeCopilot() {
          assert.fail("Import must refuse before opening a worker.");
        },
      },
      retainForRecovery: () => assert.fail("A refused import must not retain a candidate."),
      edit: { type: "import", notificationTargets: [], verifyOnly: true },
    }),
    { code: "unavailable", message: /A member model route is required/u },
  );
  assert.equal((await chats.readEntry(authority, side.id)).protectedSdkJournal, undefined);
});

void test("a chat with more than 2 MiB of transcript opens and starts a side chat", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  // Tool results fill real transcripts, but the chat shows only the questions and replies.
  const fetched = "x".repeat(800 * 1024);
  for (const turn of [1, 2, 3]) {
    const id = `call_${turn}`;
    await append(parent.id, [
      user(`Question ${turn}`),
      {
        ...assistant(""),
        stopReason: "toolUse",
        content: [{ type: "toolCall", id, name: "web_fetch", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: id,
        toolName: "web_fetch",
        content: [{ type: "text", text: fetched }],
        isError: false,
        timestamp: Date.now(),
      },
      assistant(`Answer ${turn}`),
    ]);
  }
  const { sessionKey } = chats.scope(authority, parent.id);
  assert.ok((await chats.transcriptBytes(parent.id, sessionKey)) > 2 * 1024 * 1024);
  assert.deepEqual(
    (await chats.read(authority, parent.id)).messages.map(({ text }) => text),
    ["Question 1", "Answer 1", "Question 2", "Answer 2", "Question 3", "Answer 3"],
  );
  const { chat: side } = await chats.createSide(authority, parent.id, { requestId: randomUUID() });
  assert.equal(side.side?.forkedAt?.messageCount, 6);
});

void test("a widget replaces the newest earlier widget of the same title in its own chat", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  const widgetId = (letter: string) => `cv_${letter.repeat(32)}`;
  const widgetTurn = (question: string, id: string, title: string) => [
    user(question),
    {
      ...assistant(""),
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id, name: "show_widget", arguments: { title, html: "<p>x</p>" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: id,
      toolName: "show_widget",
      content: [{ type: "text", text: "Saved" }],
      details: { kind: "canvas", view: { id: widgetId(id) }, presentation: { title } },
      isError: false,
      timestamp: Date.now(),
    },
    assistant(`Shown ${title}`),
  ];
  const widgetsOf = async (chatId: string) =>
    (await chats.read(authority, chatId)).messages.flatMap(({ widgets }) => widgets ?? []);
  await append(parent.id, [
    ...widgetTurn("One", "a", "Plan"),
    ...widgetTurn("Two", "b", "Other"),
    ...widgetTurn("Three", "c", "Plan"),
  ]);
  assert.deepEqual(await widgetsOf(parent.id), [
    { id: widgetId("a"), title: "Plan" },
    { id: widgetId("b"), title: "Other" },
    { id: widgetId("c"), title: "Plan", replaces: widgetId("a") },
  ]);

  const { chat: side } = await chats.createSide(authority, parent.id, { requestId: randomUUID() });
  await append(side.id, [
    ...widgetTurn("Side one", "d", "Plan"),
    ...widgetTurn("Side two", "e", "Plan"),
  ]);
  assert.deepEqual(
    await widgetsOf(side.id),
    [
      { id: widgetId("d"), title: "Plan" },
      { id: widgetId("e"), title: "Plan", replaces: widgetId("d") },
    ],
    "a side chat never replaces the parent's widget",
  );
  assert.equal((await widgetsOf(parent.id)).length, 3);
});

void test("side chat creation is idempotent, one level deep and limited to eligible chats", async (t) => {
  const { chats, authority, parent, append, user, assistant } = await seedSideParent(t);
  await append(parent.id, [user("Question"), assistant("Answer")]);
  const requestId = randomUUID();
  const { chat: side } = await chats.createSide(authority, parent.id, { requestId });
  assert.equal(side.title, "Side chat");
  assert.deepEqual(await chats.createSide(authority, parent.id, { requestId }), {
    chat: side,
    created: false,
  });
  assert.equal((await chats.list(authority)).length, 2);

  // A side chat's own side chat branches from the same parent, at the parent's current state.
  const { chat: sibling } = await chats.createSide(authority, side.id, {
    requestId: randomUUID(),
  });
  assert.equal(sibling.side?.parentId, parent.id);
  await assert.rejects(chats.createSide(authority, parent.id, { requestId: randomUUID() }), {
    status: 422,
    code: "chat_limit_reached",
  });
  assert.equal((await chats.createSide(authority, parent.id, { requestId })).created, false);

  // A retry key never links to a different chat.
  await chats.delete(authority, sibling.id, sibling.version, async () => {});
  const other = await chats.create(authority);
  await append(other.id, [user("Another question"), assistant("Another answer")]);
  await assert.rejects(chats.createSide(authority, other.id, { requestId }), {
    status: 409,
    code: "request_conflict",
  });
  await chats.delete(authority, side.id, side.version, async () => {});
  await assert.rejects(
    chats.createSide(authority, other.id, {
      requestId: randomUUID(),
      selectedAgentId: "missing-agent",
    }),
    { status: 422, code: "agent_unavailable" },
  );
});

void test("side chats are refused without history, for run and authoring chats, and across profiles", async (t) => {
  const { chats, authority, parent } = await seedSideParent(t);
  await assert.rejects(chats.createSide(authority, parent.id, { requestId: randomUUID() }), {
    status: 422,
    code: "side_unavailable",
  });
  const authoring = await chats.create(authority, "Authoring", undefined, { kind: "automation" });
  await assert.rejects(chats.createSide(authority, authoring.id, { requestId: randomUUID() }), {
    status: 422,
    code: "side_unavailable",
  });
  const run = await chats.create(authority, "Run", undefined, undefined, {
    chatId: randomUUID(),
    automationId: randomUUID(),
  });
  await assert.rejects(chats.createSide(authority, run.id, { requestId: randomUUID() }), {
    status: 422,
    code: "side_unavailable",
  });
  const stranger = { profileId: randomUUID(), assertCurrent() {} };
  await assert.rejects(chats.createSide(stranger, parent.id, { requestId: randomUUID() }), {
    status: 404,
  });
  await assert.rejects(chats.createSide(authority, randomUUID(), { requestId: randomUUID() }), {
    status: 404,
  });
});

async function seedSideReturn(t: TestContext) {
  const seeded = await seedSideParent(t);
  const { chats, authority, parent, append, user, assistant } = seeded;
  const widgetId = (letter: string) => `cv_${letter.repeat(32)}`;
  const widgetTurn = (id: string, title: string, answer: string) => [
    user(`Show ${title}`),
    {
      ...assistant(""),
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id, name: "show_widget", arguments: { title, html: "<p>x</p>" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: id,
      toolName: "show_widget",
      content: [{ type: "text", text: "Saved" }],
      details: { kind: "canvas", view: { id: widgetId(id) }, presentation: { title } },
      isError: false,
      timestamp: Date.now(),
    },
    assistant(answer),
  ];
  await append(parent.id, [...widgetTurn("a", "Plan", "Parent plan"), user("Q"), assistant("A")]);
  const { chat: side } = await chats.createSide(authority, parent.id, { requestId: randomUUID() });
  await append(side.id, [
    user("Side one"),
    assistant("First side reply"),
    ...widgetTurn("b", "Plan", "Second side reply"),
    user("Side three"),
    assistant("Third side reply"),
  ]);
  const replies = (await chats.read(authority, side.id)).messages.filter(
    (message) => message.role === "assistant",
  );
  return { ...seeded, side, replies, widgetId };
}

void test("ordinary parent close drains a native side return and refuses new side transfers", async (t) => {
  const { chats, authority, parent, side, replies } = await seedSideReturn(t);
  const heldReply = holdNextNativeAppendReply(t, parent.id);
  const input = { requestId: randomUUID(), messageIds: [replies[0]!.id] };
  const returning = chats.returnSide(authority, side.id, input);
  const releaseReply = await Promise.race([
    heldReply,
    returning.then(() => assert.fail("Expected the real native side return")),
  ]);
  const target = { ownerProfileId: authority.profileId, chatId: parent.id };
  let drained = false;
  const closing = chats.disclosures.closeTrackedAdmission(target, t.signal).then((closure) => {
    drained = true;
    return closure;
  });
  try {
    const unrelated = await chats.disclosures.closeTrackedAdmission(
      { ...target, chatId: side.id },
      t.signal,
    );
    assert.equal(unrelated.status, "closed");
    unrelated.reopen();
    assert.equal(drained, false);
  } finally {
    releaseReply();
  }
  const closed = await closing;
  assert.equal(closed.status, "closed");
  try {
    assert.equal((await returning).message.text, "First side reply");
    await assert.rejects(chats.createSide(authority, parent.id, { requestId: randomUUID() }), {
      status: 503,
    });
    await assert.rejects(chats.returnSide(authority, side.id, input), { status: 503 });
    assert.equal(
      (await chats.read(authority, parent.id)).messages.at(-1)?.text,
      "First side reply",
    );
  } finally {
    closed.reopen();
  }
});

void test("sending side replies adds one cited message to the parent without a model call", async (t) => {
  const { chats, authority, parent, side, replies, rawEvents, widgetId } = await seedSideReturn(t);
  const before = await chats.read(authority, parent.id);
  const sideBefore = await chats.read(authority, side.id);
  const requestId = randomUUID();
  const sent = await chats.returnSide(authority, side.id, {
    requestId,
    messageIds: [replies[0]!.id, replies[1]!.id],
    note: "  Use these.  ",
  });

  const after = await chats.read(authority, parent.id);
  assert.equal(after.messages.length, before.messages.length + 1);
  assert.deepEqual(after.messages.at(-1), sent.message);
  assert.equal(sent.message.role, "assistant");
  assert.equal(sent.message.status, "complete");
  assert.equal(sent.message.text, "Use these.\n\nFirst side reply\n\nSecond side reply");
  assert.deepEqual(sent.message.sideNote, { chatId: side.id, title: "Side chat" });
  assert.deepEqual(sent.message.widgets, [{ id: widgetId("b"), title: "Plan" }]);
  assert.deepEqual(sent.parent, { id: parent.id, version: after.version });
  assert.notEqual(after.version, before.version);

  // The parent's own history keeps its widgets: a returned widget is a reference, never a replacement.
  assert.deepEqual(
    after.messages.slice(0, -1).flatMap(({ widgets }) => widgets ?? []),
    before.messages.flatMap(({ widgets }) => widgets ?? []),
  );
  assert.deepEqual(await chats.read(authority, side.id), sideBefore, "the side chat is unchanged");

  // The next parent turn replays the copied text as an assistant message.
  const stored = (await rawEvents(parent.id)).filter(
    (event) => (event as { message?: { idempotencyKey?: string } }).message?.idempotencyKey,
  ) as { message: Record<string, unknown> }[];
  assert.equal(stored.length, 1);
  assert.equal(isTranscriptOnlyOpenClawAssistantMessage(stored[0]!.message), false);
});

void test("sending side replies again with the same request returns the same message", async (t) => {
  const { chats, authority, parent, side, replies } = await seedSideReturn(t);
  const requestId = randomUUID();
  const admitted: string[] = [];
  const withStorage = async <T>(append: () => Promise<T>) => {
    admitted.push("admit");
    return await append();
  };
  const first = await chats.returnSide(
    authority,
    side.id,
    { requestId, messageIds: [replies[0]!.id] },
    withStorage,
  );
  assert.deepEqual(admitted, ["admit"]);
  const count = (await chats.read(authority, parent.id)).messages.length;
  assert.deepEqual(
    await chats.returnSide(
      authority,
      side.id,
      { requestId, messageIds: [replies[2]!.id] },
      withStorage,
    ),
    first,
  );
  assert.deepEqual(admitted, ["admit"]);
  assert.equal((await chats.read(authority, parent.id)).messages.length, count);

  // A refused admission leaves the parent unchanged.
  await assert.rejects(
    chats.returnSide(
      authority,
      side.id,
      { requestId: randomUUID(), messageIds: [replies[1]!.id] },
      async () => {
        throw new ProtectedError(413, "quota_exceeded", "Full.");
      },
    ),
    { status: 413, code: "quota_exceeded" },
  );
  assert.equal((await chats.read(authority, parent.id)).messages.length, count);

  // A retry key never sends from a different side chat.
  const { chat: sibling } = await chats.createSide(authority, parent.id, {
    requestId: randomUUID(),
  });
  await assert.rejects(
    chats.returnSide(authority, sibling.id, { requestId, messageIds: [replies[0]!.id] }),
    { status: 409, code: "request_conflict" },
  );
});

void test("only finished replies of this side chat can be sent, and only from side chats", async (t) => {
  const { chats, authority, parent, side, replies } = await seedSideReturn(t);
  const own = (await chats.read(authority, side.id)).messages;
  const question = own.find((message) => message.role === "user")!;
  const parentReply = (await chats.read(authority, parent.id)).messages.find(
    (message) => message.role === "assistant",
  )!;
  for (const messageIds of [
    [question.id],
    [randomUUID()],
    [parentReply.id],
    [replies[0]!.id, randomUUID()],
  ]) {
    await assert.rejects(
      chats.returnSide(authority, side.id, { requestId: randomUUID(), messageIds }),
      { status: 422, code: "invalid_message" },
    );
  }
  // A main chat has no side chat to send from.
  await assert.rejects(
    chats.returnSide(authority, parent.id, {
      requestId: randomUUID(),
      messageIds: [replies[0]!.id],
    }),
    { status: 422, code: "side_unavailable" },
  );
  const stranger = { profileId: randomUUID(), assertCurrent() {} };
  await assert.rejects(
    chats.returnSide(stranger, side.id, { requestId: randomUUID(), messageIds: [replies[0]!.id] }),
    { status: 404 },
  );
  await assert.rejects(
    chats.returnSide(authority, randomUUID(), {
      requestId: randomUUID(),
      messageIds: [replies[0]!.id],
    }),
    { status: 404 },
  );
  assert.equal(
    (await chats.read(authority, parent.id)).messages.some((message) => message.sideNote),
    false,
    "a refused request adds nothing to the parent",
  );
});

void test("a sent reply is capped, keeps the note first and never splits a character", async (t) => {
  const { chats, authority, side, append, assistant } = await seedSideReturn(t);
  await append(side.id, [
    assistant(`${"a".repeat(sideReturnTextLimit - 1)}😀${"b".repeat(50)}`),
    assistant("x".repeat(sideReturnTextLimit + 500)),
  ]);
  const [long, longer] = (await chats.read(authority, side.id)).messages.slice(-2);
  const surrogate = await chats.returnSide(authority, side.id, {
    requestId: randomUUID(),
    messageIds: [long!.id],
    note: "Note",
  });
  assert.equal(
    surrogate.message.text,
    `Note\n\n${"a".repeat(sideReturnTextLimit - 1)}${sideReturnTruncationMarker}`,
  );
  const capped = await chats.returnSide(authority, side.id, {
    requestId: randomUUID(),
    messageIds: [longer!.id],
  });
  assert.equal(
    capped.message.text,
    `${"x".repeat(sideReturnTextLimit)}${sideReturnTruncationMarker}`,
  );
});

void test("a widget-only side reply is sent with a line naming its widget", async (t) => {
  const { chats, authority, side, append, user, assistant, widgetId } = await seedSideReturn(t);
  await append(side.id, [
    user("Chart it"),
    {
      ...assistant(""),
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: "c",
          name: "show_widget",
          arguments: { title: "Chart", html: "<p>x</p>" },
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "c",
      toolName: "show_widget",
      content: [{ type: "text", text: "Saved" }],
      details: { kind: "canvas", view: { id: widgetId("c") }, presentation: { title: "Chart" } },
      isError: false,
      timestamp: Date.now(),
    },
    assistant(""),
  ]);
  const widgetReply = (await chats.read(authority, side.id)).messages.at(-1)!;
  const sent = await chats.returnSide(authority, side.id, {
    requestId: randomUUID(),
    messageIds: [widgetReply.id],
  });
  assert.equal(sent.message.text, "Shared from a side chat: Chart");
  assert.deepEqual(sent.message.widgets, [{ id: widgetId("c"), title: "Chart" }]);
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
