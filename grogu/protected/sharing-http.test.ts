import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, mock as suiteMock, test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import type { ProtectedActivity, ProtectedMessage } from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { Value } from "typebox/value";
import * as copilotApi from "../../extensions/github-copilot/api.js";
import { ProtectedAutomationLifecycleListResponseSchema } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import {
  ProtectedCloseTopicResponseSchema,
  ProtectedResearchStateSchema,
  ProtectedResearchTopicDetailResponseSchema,
  ProtectedResearchTopicsResponseSchema,
  ProtectedTopicOutcomeResponseSchema,
  type ProtectedAutomationStartRequest,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import {
  ProtectedChatShareResponseSchema,
  ProtectedPublicAutomationResponseSchema,
  ProtectedPublicAutomationsResponseSchema,
  ProtectedShareClaimResponseSchema,
  ProtectedSharedChatResponseSchema,
  ProtectedSharedChatsResponseSchema,
} from "../../packages/gateway-protocol/src/protected-sharing.js";
import {
  ProtectedAutomationCatalogSchema,
  ProtectedAutomationResponseSchema,
  ProtectedChatResponseSchema,
  ProtectedChatTurnDiagnosticsResponseSchema,
} from "../../packages/gateway-protocol/src/protected.js";
import { createCanvasDocument } from "../../src/canvas/documents.js";
import {
  appendTranscriptMessages,
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../../src/config/sessions/session-accessor.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { onInternalDiagnosticEvent } from "../../src/infra/diagnostic-events.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { fileLogTransport } from "../../src/logging/logger-file-transport.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import { runProtectedAutomationPersonalReadGrantForOwner } from "../../src/state/protected-automation-operations.js";
import {
  createSqliteStorageValueEncryptionFromEnvironment,
  disposeSqliteStorageValueEncryption,
  protectedStorageValueContext,
  registerSqliteStorageValueEncryption,
  sealSqliteStoragePlaintext,
} from "../../src/storage/sqlite-encryption.js";
import researchPlugin from "../plugins/research-topics/index.js";
import { parseRequest, type ResearchPublication } from "../plugins/research-topics/schema.js";
import {
  addProtectedSubject,
  listProtectedAdmissions,
  removeProtectedAdmission,
} from "./admission-store.js";
import { recordProtectedApiResponse } from "./api-response-outcomes.js";
import {
  listProtectedMainPosts,
  publishProtectedMainPost,
  writeProtectedAutomationLifecycle,
  type ProtectedAutomationLifecycleAuthority,
} from "./automation-lifecycle-store.js";
import { commitProtectedAutomationFinishedResult } from "./automation-results-store.js";
import { automationRunTools } from "./automation-run-tools.js";
import { createProtectedAutomationStorageRecoveryOwner } from "./automation-storage-recovery.js";
import { createAutomationStateTool } from "./automations-chat/automation-state.js";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./automations-chat/contract.js";
import { createNotificationDecisionTool } from "./automations-chat/notification-decision.js";
import { canonicalProtectedTurns, priorResearchMarker } from "./canonical-turns.test-support.js";
import {
  createStorageAdmission,
  measureProtectedStorage,
  storageEntryOverheadBytes,
} from "./capacity.js";
import {
  createProtectedChatDisclosures,
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
} from "./chat-disclosures.js";
import { chatArtifactsDirectory, chatWorkingFiles, restrictChatFiles } from "./chat-files.js";
import {
  createProtectedDeploymentControl,
  createProtectedProxyDisclosureRegistrar,
  createProtectedRuntimeDisclosureTransport,
} from "./deployment-control.js";
import { ProtectedError } from "./errors.js";
import {
  listProtectedTelemetry,
  readProtectedTelemetryPage,
  submitProtectedFeedbackReport,
} from "./feedback-store.js";
import {
  createManagedResearchOwner,
  type ManagedResearchCadence,
  managedPersonalConnectionsDefinition,
  managedPersonalConnectionsId,
  managedResearchId,
  managedResearchRequestId,
} from "./managed-research.js";
import { openProtectedMemberFilesRoot } from "./member-files.js";
import { MemberWorkerFailure } from "./member-worker-contract.js";
import { NativeJournalOpenFailure } from "./member-worker-native-session.js";
import { holdNextNativeReply } from "./native-worker-reply.test-support.js";
import { createProtectedEntryDisclosures, createProtectedReleaseEntry } from "./release-entry.js";
import { captureProtectedReportChatReference } from "./report-chat.js";
import { createProtectedReportReader, issueProtectedReportReader } from "./report-reader.js";
import {
  createProtectedResearchStorage,
  protectedResearchDatabasePath,
  readProtectedResearchStorageUsage,
} from "./research-storage.js";
import { createProtectedServer } from "./server.js";
import { protectedMaxFileBytes } from "./settings.js";
import {
  connectSyntheticCopilot,
  admitSyntheticReply,
  createSharingFixture,
  mockSyntheticWebPush,
  publishSyntheticReply,
  subjects,
  type Member,
} from "./sharing-fixture.test-support.js";
import {
  canMemberReadAutomation,
  canMemberReadAutomationRun,
  canMemberReadChat,
  canMemberReadChatArtifact,
  runProtectedSharing,
} from "./sharing-store.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";
import type { StoredDataRetirement } from "./storage-entry-quota.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";
import { parseTestShard, shardTests } from "./test-shard.test-support.js";
import { digestTranscriptRecords } from "./transcript-prefix.js";
import type { ProtectedTurn } from "./turns.js";
import { listProtectedUsage, recordProtectedUsage } from "./usage-store.js";

const test = shardTests(nodeTest, parseTestShard(process.env.GROGU_TEST_SHARD));

async function sendSyntheticChatTurn(
  call: Awaited<ReturnType<typeof createSharingFixture>>["call"],
  member: Member,
  chatId: string,
  text: string,
) {
  const response = await call(member, `/chats/${chatId}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text },
  });
  const stream = await response.text();
  assert.equal(response.status, 200, stream);
  assert.match(stream, /"type":"done"/u);
}

void test("existing chats keep distinct Send run IDs for one reused alias", async (t) => {
  const unlistedCode = "synthetic_private_error_code";
  const { call, ok, restart, stop, stateDir, databasePath } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Hold for Stop") {
        turn.signal.throwIfAborted();
        await new Promise<never>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      if (turn.input.text === "Fail with an unlisted code") {
        throw new ProtectedError(502, unlistedCode, "Synthetic unlisted failure.");
      }
    },
  );
  const { chat: first } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const { chat: second } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const requestId = randomUUID();
  const send = (chatId: string, text = "Synthetic Send", alias = requestId) =>
    call("admin", `/chats/${chatId}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text, requestId: alias },
    });
  const receipt = async (chatId: string, alias = requestId) =>
    ok(await call("admin", `/chats/${chatId}/turns/${alias}`));
  const settle = async (chatId: string) => {
    const response = await send(chatId);
    const stream = await response.text();
    assert.equal(response.status, 200, stream);
    const start = JSON.parse(stream.split("\n", 1)[0]!);
    assert.equal(start.type, "start");
    assert.equal(start.requestId, requestId);
    assert.equal(typeof start.runId, "string");
    assert.notEqual(start.runId, requestId);
    assert.match(stream, /"type":"done"/u);
    return start.runId;
  };
  const firstRun = await settle(first.id);
  const duplicate = await send(first.id);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error.code, "turn_already_admitted");
  assert.equal((await receipt(first.id)).runId, firstRun);
  assert.equal(
    (await ok(await call("admin", `/admin/health?requestId=${requestId}`))).runId,
    firstRun,
  );

  const secondRun = await settle(second.id);
  assert.notEqual(firstRun, secondRun);
  assert.equal((await call("admin", `/admin/health?requestId=${requestId}`)).status, 409);
  const heldAlias = randomUUID();
  const held = await send(second.id, "Hold for Stop", heldAlias);
  assert.equal(held.status, 200);
  const reader = held.body!.getReader();
  const start = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal(start.type, "start");
  assert.notEqual(start.runId, heldAlias);
  assert.deepEqual(await receipt(second.id, heldAlias), {
    state: "running",
    requestId: heldAlias,
    runId: start.runId,
  });
  assert.equal((await ok(await call("admin", `/chats/${second.id}`))).activeRun.id, start.runId);
  const busy = await send(second.id, "Duplicate while running", heldAlias);
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error.code, "busy");
  const stopRun = (runId: string) =>
    call("admin", `/chats/${second.id}/runs/${runId}/stop`, { method: "POST" });
  assert.equal((await stopRun(heldAlias)).status, 404);
  assert.deepEqual(await ok(await stopRun(start.runId)), { stopped: true });
  while (!(await reader.read()).done) {
    // Drain settlement before restarting the fixture.
  }
  assert.equal(
    (await ok(await call("admin", `/admin/health?requestId=${heldAlias}`))).runId,
    start.runId,
  );
  await restart();
  assert.equal((await receipt(first.id)).runId, firstRun);
  assert.equal((await receipt(second.id)).runId, secondRun);
  const missingSignInAlias = randomUUID();
  const missingSignIn = await call("admin", `/chats/${first.id}/turns`, {
    method: "POST",
    body: {
      provider: "github-copilot",
      model: "synthetic-copilot",
      text: "Send without a provider sign-in",
      requestId: missingSignInAlias,
    },
  });
  assert.equal(missingSignIn.status, 401);
  assert.equal((await missingSignIn.json()).error.code, "provider_credential_required");
  const unlistedAlias = randomUUID();
  const unlisted = await send(first.id, "Fail with an unlisted code", unlistedAlias);
  assert.equal(unlisted.status, 200);
  assert.match(await unlisted.text(), /"type":"error"/u);
  await stop();

  const legacy = new DatabaseSync(databasePath, { readOnly: true });
  const traces = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const oldRows = legacy
      .prepare("SELECT id, chat_id, error_code FROM protected_feedback_runs WHERE request_id = ?")
      .all(requestId);
    assert.equal(oldRows.find(({ id }) => id === firstRun)?.chat_id, first.id);
    assert.equal(oldRows.find(({ id }) => id === secondRun)?.chat_id, second.id);
    const refusal = oldRows.find(({ error_code }) => error_code === "turn_already_admitted");
    assert.ok(refusal && typeof refusal.id === "string");
    const outcomes = new Map(
      traces
        .prepare("SELECT trace_id, outcome FROM traces WHERE request_id = ?")
        .all(requestId)
        .map(({ trace_id, outcome }) => [trace_id, outcome]),
    );
    assert.deepEqual(
      [outcomes.size, outcomes.get(firstRun), outcomes.get(secondRun), outcomes.get(refusal.id)],
      [3, "complete", "complete", "refused"],
    );
    const timingRows = traces
      .prepare("SELECT trace_id, facts_json FROM events WHERE type = 'turn.timing'")
      .all();
    const turnTimings = new Map(
      timingRows.map(({ trace_id, facts_json }) => {
        assert(typeof trace_id === "string");
        assert(typeof facts_json === "string");
        return [trace_id, JSON.parse(facts_json)];
      }),
    );
    assert.equal(timingRows.length, 7);
    assert.equal(turnTimings.size, timingRows.length);
    const readError = traces.prepare(`
      SELECT t.outcome, d.facts_json
      FROM traces t JOIN events d USING (trace_id)
      WHERE t.request_id = ? AND d.type = 'turn.diagnostics'
    `);
    const missingSignInTrace = readError.get(missingSignInAlias);
    assert.equal(missingSignInTrace?.outcome, "refused");
    assert.ok(typeof missingSignInTrace?.facts_json === "string");
    assert.equal(
      JSON.parse(missingSignInTrace.facts_json).run_error_code,
      "provider_credential_required",
    );
    const unlistedTrace = readError.get(unlistedAlias);
    assert.equal(unlistedTrace?.outcome, "failed");
    assert.ok(typeof unlistedTrace?.facts_json === "string");
    assert.equal(JSON.parse(unlistedTrace.facts_json).run_error_code, "unlisted_code");
    assert.doesNotMatch(unlistedTrace.facts_json, /synthetic_private_error_code/u);
    assert.partialDeepStrictEqual(turnTimings.get(firstRun), {
      turn_ordinal: 1,
      ending: "complete",
      first_model_output_ms: null,
      first_output_attempt: null,
    });
    assert.partialDeepStrictEqual(turnTimings.get(refusal.id), {
      turn_ordinal: 1,
      ending: "refused",
      admission_ms: null,
      provider_start_host_ms: null,
      first_visible_output_ms: null,
    });
    assert.equal(turnTimings.get(start.runId)?.ending, "stopped");
    const firstTiming = turnTimings.get(firstRun);
    assert.equal(typeof firstTiming.first_visible_output_ms, "number");
    assert.ok(firstTiming.admission_ms <= firstTiming.first_visible_output_ms);
    assert.ok(firstTiming.first_visible_output_ms <= firstTiming.completion_ms);
  } finally {
    traces.close();
    legacy.close();
  }
});

function seedLegacyPublication(databasePath: string, automationId: string, followerId: string) {
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE protected_automations SET visibility = 'shared' WHERE id = ?").run(
      automationId,
    );
    db.prepare(
      "INSERT INTO protected_automation_publications (automation_id, published_at) VALUES (?, 1000)",
    ).run(automationId);
    db.prepare(
      "INSERT INTO protected_automation_members (automation_id, profile_id, role, added_at) VALUES (?, ?, 'follower', 1001)",
    ).run(automationId, followerId);
    db.prepare(
      "INSERT INTO protected_automation_subscriptions (automation_id, profile_id, subscribed_at) VALUES (?, ?, 1001)",
    ).run(automationId, followerId);
  } finally {
    db.close();
  }
}

const originalStateDir = process.env.OPENCLAW_STATE_DIR;
const originalStorageKeyFile = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
const originalHome = process.env.HOME;
const originalConfigPath = process.env.OPENCLAW_CONFIG_PATH;
const keyStateDir = path.resolve(".artifacts", `protected-sharing-key-${randomUUID()}`);
const keyFile = `${keyStateDir}.key`;
const webPush = mockSyntheticWebPush(suiteMock);
type WebPushSendArguments = Parameters<typeof webPush.runtime.sendNotification>;
after(webPush.restore);
// Synthetic Copilot accounts back journals only; their model list must stay off the network.
const copilotCatalog = suiteMock.module(
  new URL("../../extensions/github-copilot/api.ts", import.meta.url).href,
  {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        return {
          apiKey: githubToken,
          source: "fixture",
          baseUrl: "https://api.individual.githubcopilot.com",
        };
      },
      async fetchCopilotModelCatalog() {
        return [];
      },
    },
  },
);
after(() => copilotCatalog.restore());

before(async () => {
  await mkdir(keyStateDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(keyStateDir, "home"), { mode: 0o700 });
  await writeFile(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  process.env.OPENCLAW_STATE_DIR = keyStateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyFile;
  process.env.HOME = path.join(keyStateDir, "home");
  process.env.OPENCLAW_CONFIG_PATH = path.join(keyStateDir, "openclaw.json");
});

after(async () => {
  await rm(keyFile, { force: true });
  await rm(keyStateDir, { recursive: true, force: true });
  for (const [name, value] of [
    ["OPENCLAW_STATE_DIR", originalStateDir],
    ["OPENCLAW_PROTECTED_STORAGE_KEY_FILE", originalStorageKeyFile],
    ["HOME", originalHome],
    ["OPENCLAW_CONFIG_PATH", originalConfigPath],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

void test("the owner test grant can read the shared model catalog but not change fallback", async (t) => {
  const { call, errorCode, id, ok } = await createSharingFixture(t, undefined, undefined, {
    ownerCopilotDelegation: { kind: "delegated-copilot", token: "github_pat_syntheticCatalog" },
  });
  const catalog = "/model-fallback?catalog=1";
  assert.deepEqual(await ok(await call("admin", catalog)), { models: [] });
  const deniedMember = await call("recipient", catalog);
  assert.equal(deniedMember.status, 403);
  assert.equal(await errorCode(deniedMember), "owner_required");

  for (const storage of ["isolated", "owner"]) {
    const headers: Record<string, string> =
      storage === "isolated"
        ? { "x-test-login": "owner-test", "x-grogu-profile": id("development") }
        : { "x-test-login": "owner-test", "x-grogu-owner-storage": "owner" };
    assert.deepEqual(await ok(await call("admin", catalog, { headers })), { models: [] });
    const deniedWrite = await call("admin", "/model-fallback", {
      method: "PUT",
      body: { enabled: false, replacementModel: null },
      headers,
    });
    assert.equal(deniedWrite.status, 403);
    assert.equal(await errorCode(deniedWrite), "owner_required");
  }
});

void test("Main opens empty without reading legacy history", async (t) => {
  const { call, ok, chats, id, useCanonicalTurns } = await createSharingFixture(t);
  const { chatId } = await ok(await call("admin", "/conversations/main", {}));
  const authority = { profileId: id("admin"), assertCurrent() {} };
  useCanonicalTurns({
    models: [],
    async run() {
      assert.fail("Import does not run a model.");
    },
    async steer() {
      assert.fail("This fixture has no steering.");
    },
    mainJournalWorker: {
      async openNativeCopilot() {
        assert.fail("A read must not open a journal worker.");
      },
    },
  });
  const opened = await ok(await call("admin", `/chats/${chatId}`, {}));
  assert.deepEqual(opened.chat.messages, []);
  assert.equal((await chats.readEntry(authority, chatId)).protectedSdkJournal, undefined);
  await appendTranscriptMessages(
    { ...chats.scope(authority, chatId), sessionId: chatId },
    { messages: [{ message: { role: "user", content: "Earlier synthetic Main history." } }] },
  );
  const legacy = await call("admin", `/chats/${chatId}`, {});
  assert.equal(legacy.status, 409);
  assert.doesNotMatch(await legacy.text(), /Earlier synthetic Main history/u);
  const manual = await call("admin", `/chats/${chatId}/journal/import`, {
    method: "POST",
    body: { confirm: true },
  });
  assert.equal(manual.status, 404);
});

void test("native first-turn HTTP preserves the input only after journal admission", async (t) => {
  const { app, call, chats, id, ok, stateDir, stop, useCanonicalTurns } =
    await createSharingFixture(t, undefined, undefined, {
      managedResearchOwnerFactory: () => ({
        async reconcile(profileId) {
          return {
            automationId: managedResearchId(profileId),
            version: "1",
            enabled: false,
            managed: "research",
          };
        },
      }),
    });
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic scheduled journal proof",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const schedule = GatewayScheduler.prototype.schedule;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, job: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (job.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, job);
      }
      scheduled = job;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  await ok(
    await call("admin", `/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  const answer = "Synthetic completed journal reply.";
  let dispatches = 0;
  let reopenedInput: Pick<ProtectedTurn, "nativeHistory" | "availableAttachments"> | undefined;
  let scheduledChatId: string | undefined;
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    async run(turn) {
      dispatches++;
      if (turn.input.text === "Fail before admission") {
        throw new Error("Synthetic worker startup failure.");
      }
      if (turn.input.text === "Read the saved attachment") {
        reopenedInput = {
          nativeHistory: turn.nativeHistory,
          availableAttachments: turn.availableAttachments,
        };
        throw new Error("Synthetic worker startup failure on reopen.");
      }
      const journal = turn.prepareMainJournal;
      assert.ok(journal);
      const requestId = turn.input.requestId ?? turn.runId;
      if (turn.automationContextAccess) {
        assert.equal(turn.automationContextAccess, "isolated");
        assert.equal(turn.input.requestId, undefined);
        scheduledChatId = turn.id;
        turn.decideNotification?.(false);
      } else {
        assert.ok(journal.onFirstMessage);
      }
      const worker = {
        bootGeneration: randomUUID(),
        workspaceId: randomUUID(),
        jobId: randomUUID(),
      };
      const checkpoint = await journal.prepare({ worker, readWorkerFence: () => worker });
      assert.ok(checkpoint.publishFirstMessage);
      const messageId = randomUUID();
      const event = {
        type: "user.message",
        id: randomUUID(),
        data: { messageId, clientTurnId: requestId, content: turn.input.text },
      };
      const sdkSessionId = randomUUID();
      const snapshot = (leaseId: string, ...events: object[]) => {
        const files = {
          "events.jsonl": Buffer.from(events.map((row) => `${JSON.stringify(row)}\n`).join("")),
          "workspace.yaml": Buffer.from("fixture: true\n"),
        };
        const manifest = {
          leaseId,
          sdkSessionId,
          files: Object.entries(files).map(([name, content]) => ({
            name,
            bytes: content.length,
            sha256: createHash("sha256").update(content).digest("hex"),
          })),
        };
        return {
          manifest,
          async read(name: keyof typeof files, offset: number, limit: number) {
            const bytes = files[name];
            const data = bytes.subarray(offset, offset + limit);
            return { data, totalBytes: bytes.length, eof: offset + data.length === bytes.length };
          },
        };
      };
      const first = snapshot(checkpoint.opening.leaseId, event);
      const admitted = {
        requestId,
        userText: turn.input.text,
        attachments: turn.input.attachments?.map(({ metadata }) => metadata),
      };
      const generation = await checkpoint.publishFirstMessage(first.manifest, first.read, {
        ...admitted,
        messageId,
        runId: turn.runId,
      });

      await journal.onFirstMessage?.();
      if (turn.input.text === "Fail after admission") {
        throw new Error("Synthetic provider failure after admission.");
      }
      const retryWorker = { ...worker, workspaceId: randomUUID(), jobId: randomUUID() };
      const retryFence = { worker: retryWorker, readWorkerFence: () => retryWorker };
      await assert.rejects(journal.prepare(retryFence, randomUUID()), {
        code: "main_history_changed",
      });
      const retry = await journal.prepare(retryFence, generation);
      assert.equal(retry.opening.sdkSessionId, sdkSessionId);
      assert.ok(retry.opening.restore);
      assert.equal(retry.publishFirstMessage, undefined);
      const turnId = randomUUID();
      const completed = snapshot(
        retry.opening.leaseId,
        event,
        { type: "assistant.turn_start", id: randomUUID(), data: { turnId } },
        { type: "assistant.message", id: randomUUID(), data: { turnId, content: answer } },
        { type: "assistant.turn_end", id: randomUUID(), data: { turnId } },
      );
      await turn.delta(answer);
      await retry.publish(completed.manifest, completed.read, {
        ...admitted,
        runId: turn.runId,
        answer,
      });
    },
    async steer() {
      assert.fail("This fixture does not steer turns.");
    },
  });
  const send = (text: string, requestId: string) => {
    const form = new FormData();
    form.set("turn", JSON.stringify({ provider: "sparky", text, requestId }));
    form.append("file", new File(["Synthetic note"], "note.txt", { type: "text/plain" }));
    return call("admin", "/first-turns", { method: "POST", body: form });
  };
  const rejected = randomUUID();
  const failed = await send("Fail before admission", rejected);
  assert.equal(failed.status, 200);
  assert.match(await failed.text(), /"type":"error"/u);
  assert.equal((await call("admin", `/first-turns/${rejected}`, {})).status, 404);
  const requestId = randomUUID();
  const input = "Fail after admission";
  const response = await send(input, requestId);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"type":"error"/u);
  const { chat } = await ok(await call("admin", `/first-turns/${requestId}`, {}));
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].text, input);
  assert.equal(chat.messages[0].requestId, requestId);
  assert.equal(chat.messages[0].attachments?.[0]?.name, "note.txt");
  assert.equal((await send(input, requestId)).status, 409);
  assert.equal(dispatches, 2);
  const reopened = await call("admin", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Read the saved attachment" },
  });
  assert.equal(reopened.status, 200);
  assert.match(await reopened.text(), /"type":"error"/u);
  assert.deepEqual(reopenedInput, {
    nativeHistory: undefined,
    availableAttachments: chat.messages[0].attachments,
  });
  const successfulRequest = randomUUID();
  const successfulInput = "Complete this journal turn.";
  const success = await send(successfulInput, successfulRequest);
  assert.equal(success.status, 200);
  const frames = (await success.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(isRecord);
  assert.equal(frames.find(({ type }) => type === "delta")?.text, answer);
  assert.equal(frames.at(-1)?.type, "done");
  const savedResponse: unknown = await ok(
    await call("admin", `/first-turns/${successfulRequest}`, {}),
  );
  assert.ok(Value.Check(ProtectedChatResponseSchema, savedResponse));
  const { chat: saved } = savedResponse;
  assert.deepEqual(
    saved.messages.map(({ text }) => text),
    [successfulInput, answer],
  );
  const [savedInput, savedReply] = saved.messages;
  assert.ok(savedInput && savedReply);
  assert.equal(savedInput.requestId, successfulRequest);
  assert.equal(savedInput.attachments?.[0]?.name, "note.txt");
  const authority = { profileId: id("admin"), assertCurrent() {} };
  const entry = await chats.readEntry(authority, saved.id);
  const runId: unknown = frames.find(({ type }) => type === "start")?.runId;
  assert.ok(typeof runId === "string");
  const source = {
    sessionKey: chats.scope(authority, saved.id).sessionKey,
    sessionId: saved.id,
    lifecycleRevision: entry.lifecycleRevision ?? null,
    runId,
  };
  assert.deepEqual(await chats.readRunSource(authority, source), {
    responseId: savedReply.id,
  });
  assert.equal(await chats.readRunSource(authority, { ...source, runId: randomUUID() }), undefined);

  assert.ok(scheduled);
  await scheduled.run();
  const history: unknown = await ok(
    await call("admin", `/automations/${automation.id}/run-history`, {}),
  );
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  const [occurrence] = history.runs;
  assert.equal(occurrence?.trigger, "scheduled");
  assert.equal(occurrence?.status, "succeeded");
  assert.ok(occurrence.resultId && scheduledChatId);
  const scheduledEntry = await chats.readEntry(authority, scheduledChatId);
  const scheduledMessages = (await chats.read(authority, scheduledChatId)).messages;
  assert.equal(scheduledMessages.length, 2);
  assert.equal(scheduledMessages[0]?.runId, occurrence.id);
  assert.equal(scheduledMessages[1]?.runId, occurrence.id);
  assert.equal(scheduledMessages[1]?.text, answer);
  assert.deepEqual(
    await chats.readRunSource(authority, {
      sessionKey: chats.scope(authority, scheduledChatId).sessionKey,
      sessionId: scheduledChatId,
      lifecycleRevision: scheduledEntry.lifecycleRevision ?? null,
      runId: occurrence.id,
    }),
    { responseId: scheduledMessages[1]?.id },
  );
  await stop();
  const traces = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const timingRows = traces
      .prepare("SELECT facts_json FROM events WHERE type = 'turn.timing' AND trace_id = ?")
      .all(occurrence.id);
    assert.equal(timingRows.length, 1);
    const [timing] = timingRows;
    assert.ok(typeof timing?.facts_json === "string");
    assert.partialDeepStrictEqual(JSON.parse(timing.facts_json), {
      turn_ordinal: 1,
      ending: "complete",
      first_visible_output_ms: null,
      warm_outcome: "no_lookup",
    });
  } finally {
    traces.close();
  }
});

void test("the service owner can start chats above the member count limit", async (t) => {
  const { call, ok, stateDir } = await createSharingFixture(t, undefined, undefined, {
    maxChatsPerUser: 1,
  });
  const previousState = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    if (previousState === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousState;
    }
  });
  const create = (member: "admin" | "owner") =>
    call(member, "/chats", { method: "POST", body: { title: "Existing chat" } });
  const { chat: existing } = await ok(await create("admin"));
  const first = await call("admin", "/first-turns", {
    method: "POST",
    body: { provider: "sparky", text: "New chat", requestId: randomUUID() },
  });
  assert.equal(first.status, 200, await first.clone().text());
  await first.text();
  const { chat: another } = await ok(await create("admin"));
  const { chats } = await ok(await call("admin", "/chats"));
  assert.ok(chats.some(({ id }: { id: string }) => id === existing.id));
  assert.ok(chats.some(({ id }: { id: string }) => id === another.id));

  await ok(await create("owner"));
  const limited = await create("owner");
  assert.equal(limited.status, 422);
  const { error } = await limited.json();
  assert.equal(error.code, "chat_limit_reached");
  assert.match(error.message, /maximum of 1 chat\b/u);
});

void test("a settled scheduled personal read failure is visible only in its owner's run history", async (t) => {
  let modelTurns = 0;
  const { call, ok, restart, stateDir, id } = await createSharingFixture(t, async () => {
    modelTurns++;
    throw new Error("Unrelated synthetic model failure");
  });
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic scheduled read",
        instructions: "Check the synthetic source.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const memberAdmission = (await listProtectedAdmissions(stateDir)).find(
    (entry) => entry.profileId === id("admin"),
  );
  assert.ok(memberAdmission?.subject);
  const member = { ...memberAdmission, profileId: id("admin"), subject: memberAdmission.subject };
  const operation = { connectionId: "synthetic", tool: "read_events", arguments: {} };
  const key = `protected-automation:${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== key) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  let connection: "unavailable" | "reauthorization_required" | undefined;
  let inspected = 0;
  let occurrenceId: string | undefined;
  const binding = {
    connectionId: operation.connectionId,
    connectionGeneration: "generation",
    policyId: "synthetic-policy",
  };
  let epoch = randomUUID();
  const grantCommand = (
    fields: Parameters<typeof runProtectedAutomationPersonalReadGrantForOwner>[1],
  ) =>
    runProtectedAutomationPersonalReadGrantForOwner(
      captureProtectedStateWorkerContext(stateDir),
      fields,
      {
        human: member,
        configuredOwner: { issuer: member.issuer, subject: member.subject },
        assertCurrent() {},
      },
    );
  const grantScope = {
    automationId: automation.id,
    definitionRevision: Number(automation.version),
    kind: "calendar" as const,
  };
  await restart({
    syntheticScheduledPersonalRead: {
      grant: {
        profileId: member.profileId,
        automationId: automation.id,
        definitionRevision: Number(automation.version),
        operation,
        expiresAt: Number.MAX_SAFE_INTEGER,
        revoked: new AbortController().signal,
      },
      member: {
        id: member.id,
        profileId: member.profileId,
        issuer: member.issuer,
        subject: member.subject,
        revision: member.revision,
      },
      operation,
      onOccurrence(scope) {
        occurrenceId = scope.occurrence.runId;
      },
      async inspectFailureForTest(occurrence) {
        inspected++;
        const decision = await grantCommand({
          ...grantScope,
          definitionRevision: occurrence.definitionRevision,
          action: "check",
          binding,
          epoch,
        });
        if (decision.status === "needs_review" || decision.status === "binding_mismatch") {
          return decision.status;
        }
        assert.equal(decision.status, "grant_matches");
        return connection;
      },
    },
  });
  const item = `/automations/${automation.id}`;
  const setEnabled = async (version: string, enabled: boolean) =>
    (
      await ok(
        await call("admin", item, {
          method: "PATCH",
          headers: { "if-match": version },
          body: { enabled },
        }),
      )
    ).automation;
  const enabled = await setEnabled(automation.version, true);
  const runScheduled = async () => {
    assert.ok(scheduled && "atMs" in scheduled);
    const { atMs, run } = scheduled;
    await run();
    const result = await ok(await call("admin", `${item}/run-history`, {}));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, result));
    const [row] = result.runs;
    assert.ok(row);
    assert.equal(row.scheduledAtMs, atMs);
    assert.equal(row.trigger, "scheduled");
    assert.equal(row.status, "failed");
    assert.equal(row.resultId, null);
    return row;
  };

  const missing = await runScheduled();
  assert.equal(missing.id, occurrenceId);
  assert.equal(missing.errorCode, "personal_read_needs_review");
  const scope = { ...grantScope, definitionRevision: Number(enabled.version) };
  const review = await grantCommand({ ...scope, action: "prepare", binding });
  assert.equal(review.status, "review_prepared");
  const approved = await grantCommand({ ...scope, action: "approve", epoch: review.epoch });
  assert.equal(approved.status, "grant_recorded");
  const changed = await runScheduled(); // Stale epoch cannot match the newly approved binding.
  assert.equal(changed.errorCode, "personal_read_needs_review");
  epoch = approved.epoch;
  connection = "unavailable";
  const unavailable = await runScheduled();
  assert.equal(unavailable.errorCode, "personal_read_connection_unavailable");
  connection = "reauthorization_required";
  const reconnect = await runScheduled();
  assert.equal(reconnect.errorCode, "personal_read_reauthorization_required");
  assert.equal(reconnect.id, occurrenceId);
  const revoked = await grantCommand({ ...scope, action: "revoke", epoch });
  assert.equal(revoked.status, "revoked");
  assert.equal((await runScheduled()).errorCode, "personal_read_needs_review");
  assert.equal(modelTurns, 0);
  assert.equal(inspected, 5);
  assert.equal((await call("owner", `${item}/run-history`, {})).status, 404);
  assert.equal((await call("owner", `/chats/${reconnect.runChatId}`, {})).status, 404);
  const { chat } = await ok(await call("admin", `/chats/${reconnect.runChatId}`, {}));
  assert.deepEqual(chat.automationRun, { automationId: automation.id });
  assert.deepEqual(chat.messages, [], "failure codes must not become model or chat messages");
  assert.deepEqual((await ok(await call("admin", `${item}/runs`, {}))).runs, []);
  assert.deepEqual(
    (await call("owner", `/automations/public/${automation.id}/runs`, {})).status,
    404,
  );
  assert.deepEqual((await ok(await call("owner", "/automations/inbox", {}))).entries, []);
  const inventory = await ok(await call("admin", "/admin/automations", {}));
  assert.equal(
    inventory.items.find((row: { id: string }) => row.id === automation.id)?.lastRun?.errorCode,
    "turn_failed",
  );

  const paused = await setEnabled(enabled.version, false);
  const resumed = await setEnabled(paused.version, true);
  const ordinary = await runScheduled();
  assert.equal(ordinary.errorCode, "turn_failed");
  assert.notEqual(ordinary.id, occurrenceId);
  assert.equal(inspected, 5, "retired injection cannot project a personal read failure");
  assert.equal(modelTurns, 1);

  const calendarScope = { ...grantScope, definitionRevision: Number(resumed.version) };
  const calendarReview = await grantCommand({ ...calendarScope, action: "prepare", binding });
  assert.equal(calendarReview.status, "review_prepared");
  const calendarGrant = await grantCommand({
    ...calendarScope,
    action: "approve",
    epoch: calendarReview.epoch,
  });
  assert.equal(calendarGrant.status, "grant_recorded");
  const continuity = new AbortController();
  const readerSteps: string[] = [];
  let loseContinuity = false;
  const event = {
    title: "Synthetic appointment",
    start: "2026-03-01T10:00:00Z",
    end: "2026-03-01T11:00:00Z",
    isAllDay: false,
  };
  let consumedRunId: string | undefined;
  await restart({
    localScheduledCalendarRead: {
      registration: {
        ...calendarScope,
        ...binding,
        kind: "scheduled-calendar",
        profileId: member.profileId,
        epoch: calendarGrant.epoch,
      },
      selectedCalendarIds: ["test-calendar"],
      arguments: {
        calendarId: "test-calendar",
        start: "2026-03-01T00:00:00Z",
        end: "2026-03-02T00:00:00Z",
        limit: 3,
      },
      revoked: new AbortController().signal,
      continuity: continuity.signal,
      consumePrivateEvents(occurrence, data) {
        consumedRunId = occurrence.runId;
        assert.deepEqual(data, { events: [event], truncated: false });
        readerSteps.push("consume");
        return undefined;
      },
      host: {
        async observeStatus(requested) {
          readerSteps.push("status");
          return requested;
        },
        async admit(launch, _signal, verify) {
          await verify();
          readerSteps.push("admit");
          if (loseContinuity) {
            continuity.abort();
          }
          return {
            binding: launch,
            async call() {
              readerSteps.push("read");
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      events: [{ ...event, calendarId: "test-calendar" }],
                      truncated: false,
                    }),
                  },
                ],
              };
            },
          };
        },
        async retire(launch) {
          readerSteps.push("retire");
          return launch;
        },
      },
    },
  });
  const consumed = await runScheduled();
  assert.equal(consumed.errorCode, "turn_failed", "no private publication means no success");
  assert.equal(consumedRunId, consumed.id);
  assert.deepEqual(readerSteps.splice(0), ["status", "admit", "read", "retire", "consume"]);
  const privateChat = await ok(await call("admin", `/chats/${consumed.runChatId}`, {}));
  assert.deepEqual(privateChat.chat.messages, []);
  assert.equal((await call("owner", `/chats/${consumed.runChatId}`, {})).status, 404);
  assert.deepEqual((await ok(await call("admin", `${item}/runs`, {}))).runs, []);
  assert.deepEqual(
    (await call("owner", `/automations/public/${automation.id}/runs`, {})).status,
    404,
  );
  assert.deepEqual((await ok(await call("admin", "/automations/inbox", {}))).entries, []);
  assert.deepEqual((await ok(await call("owner", "/automations/inbox", {}))).entries, []);
  assert.equal(modelTurns, 1, "private consumption cannot start the ordinary model");

  loseContinuity = true;
  assert.equal((await runScheduled()).errorCode, "turn_failed");
  assert.deepEqual(readerSteps, ["status", "admit", "retire"]);
  assert.equal(modelTurns, 1, "lost Calendar continuity must not fall through to a model turn");
  t.diagnostic(
    `scheduled-personal-read-http ${JSON.stringify({
      runs: [missing, unavailable, reconnect],
      runChat: { automationRun: chat.automationRun, messages: chat.messages },
    })}`,
  );
});

void test("unwritable turn diagnostics emit safe host facts and send no push", async (t) => {
  const secret = "Synthetic private failure details";
  const { call, ok } = await createSharingFixture(t, async () => {
    throw new ProtectedError(504, "provider_timeout", secret);
  });
  // The phone cannot show anything useful for this host fact, so it stays in the host log only.
  const sent = t.mock.method(webPush.runtime, "sendNotification", async () => ({
    statusCode: 201,
  }));
  // Registered after the fixture, so this runs once the closed app settles its tracked work.
  t.after(() => assert.equal(sent.mock.callCount(), 0));
  for (const member of ["admin", "owner"] as const) {
    await ok(
      await call(member, "/push/subscribe", {
        method: "POST",
        body: {
          endpoint: `https://push.example.invalid/${member}`,
          keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
        },
      }),
    );
  }
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const requestId = randomUUID();
  const logs: string[] = [];
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    const line = String(args[0]);
    if (line.startsWith('{"event":"protected-turn-diagnostic-unstored"')) {
      logs.push(line);
    }
    return Reflect.apply(stderr, process.stderr, args);
  });
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
      const [message, transferList] = args;
      if (isRecord(message) && message.type === "execute" && message.input instanceof Uint8Array) {
        const operation: unknown = deserialize(message.input);
        if (
          isRecord(operation) &&
          operation.type === "protectedUsage.record" &&
          isRecord(operation.input) &&
          isRecord(operation.input.telemetry) &&
          operation.input.telemetry.requestId === requestId &&
          isRecord(operation.input.telemetry.diagnostics)
        ) {
          return postMessage.call(
            this,
            {
              ...message,
              input: serialize({
                ...operation,
                input: {
                  ...operation.input,
                  telemetry: {
                    ...operation.input.telemetry,
                    diagnostics: { ...operation.input.telemetry.diagnostics, runId: randomUUID() },
                  },
                },
              }),
            },
            transferList,
          );
        }
      }
      return postMessage.apply(this, args);
    },
  );
  const response = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Synthetic prompt.", requestId },
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  const start = JSON.parse(stream.split("\n", 1)[0]!);
  assert.equal(start.type, "start");
  assert.equal(start.requestId, requestId);
  assert.notEqual(start.runId, requestId);
  assert.match(stream, /"reason":"timeout"/u);
  const [log] = logs;
  assert.ok(log);
  assert.equal(logs.length, 1);
  assert.match(log, new RegExp(`"runId":"${start.runId}".*"reason":"timeout"`, "u"));
  assert.ok(!log.includes(secret) && !log.includes(chat.id));
  assert.deepEqual(await ok(await call("owner", `/chats/${chat.id}/turn-diagnostics`)), {
    diagnostics: [],
  });
});

void test("a release drain keeps the interrupted run open and resumes it with the same ID", async (t) => {
  const entered = Promise.withResolvers<void>();
  const nativeWrite = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<string>();
  t.after(() => nativeWrite.resolve());
  // Created by the resumed turn, so only a later schedule call (its re-arm) resolves it.
  let rearmed: PromiseWithResolvers<void> | undefined;
  let turns = 0;
  let firstChat: string | undefined;
  const { app, call, ok, restart, stop, databasePath, stateDir } = await createSharingFixture(
    t,
    async (turn) => {
      assert.ok(turn.automationContextAccess);
      if (++turns === 1) {
        firstChat = turn.target.sessionKey;
        assert.ok(turn.sessionAccess.transcriptWriteSettlement);
        turn.sessionAccess.transcriptWriteSettlement.observe(nativeWrite.promise);
        entered.resolve();
        await new Promise<void>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      turn.decideNotification?.(false);
      rearmed = Promise.withResolvers<void>();
      resumed.resolve(turn.target.sessionKey);
    },
    undefined,
    // The resumed journal outgrows the default 4 KiB file limit.
    { maxFileBytes: 64_000 },
  );
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic interrupted automation",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      rearmed?.resolve();
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await entered.promise;
  let drained = false;
  const draining = app.drainUserRequests(undefined, "release").then((result) => {
    drained = true;
    return result;
  });
  let runId: string;
  try {
    await execution;
    const history: unknown = await ok(await call("admin", `${item}/run-history`));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
    const [run] = history.runs;
    assert.equal(run?.status, "running", "A release stop keeps the run open to resume.");
    runId = run.id;
    assert.equal(drained, false, "The release still owns an admitted native write.");
  } finally {
    nativeWrite.resolve();
  }
  assert.deepEqual(await draining, {
    drained: true,
    remainingUserRequests: 0,
  });
  await restart();
  assert.equal(await resumed.promise, firstChat, "The run continues in its own chat.");
  // The resumed run ends by rereading its stored next check, which re-arms the schedule.
  await rearmed?.promise;
  const history: unknown = await ok(await call("admin", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.deepEqual(
    history.runs.map(({ id, status }) => [id, status]),
    [[runId, "succeeded"]],
  );
  assert.equal(turns, 2);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const check = db
      .prepare(
        "SELECT pacing_reason AS reason FROM protected_automation_run_chats WHERE automation_id = ?",
      )
      .get(automation.id);
    assert.notEqual(check?.reason, 2, "No fallback rerun is queued for the resumed run.");
  } finally {
    db.close();
  }
  await stop();
  const telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    assert.deepEqual(
      telemetry
        .prepare(
          `SELECT json_extract(facts_json, '$.outcome') AS outcome, reason
           FROM events WHERE trace_id = ? AND type = 'automation.lifecycle' ORDER BY rowid`,
        )
        .all(runId)
        .map(({ outcome, reason }) => [outcome, reason]),
      [
        ["pending", null],
        ["running", null],
        ["interrupted", "interrupted"],
        ["pending", "interrupted"],
        ["running", "resumed"],
        ["complete", null],
      ],
    );
  } finally {
    telemetry.close();
  }
});

void test("a release stop keeps the run checkpoint and the resumed run restores its state", async (t) => {
  const entered = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<unknown>();
  let turns = 0;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      if (++turns === 1) {
        assert.ok(turn.automationState && turn.runCheckpoint);
        const reply = await admitSyntheticReply(turn);
        turn.automationState.set({ step: "checked inbox" });
        await reply.checkpoint(turn.runCheckpoint.capture());
        entered.resolve();
        await new Promise<void>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      resumed.resolve(turn.automationState?.get());
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic checkpointed automation",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await fixture.app.startAutomations(() => {});
  await ok(
    await call("admin", `/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await entered.promise;
  await fixture.app.drainUserRequests(undefined, "release");
  await execution;
  await fixture.restart();
  assert.deepEqual(
    await resumed.promise,
    { step: "checked inbox" },
    "The resumed run reads the state saved with its checkpoint, not the state before the run.",
  );
  assert.equal(turns, 2);
});

void test("a resumed run is told its interrupted writes' real results and posts once", async (t) => {
  const entered = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  let turns = 0;
  let resumeContext: string | undefined;
  let latePost: (() => Promise<unknown>) | undefined;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      turns += 1;
      const reply = await admitSyntheticReply(turn);
      const post = turn.sessionAccess.postResult;
      assert.ok(post && turn.runCheckpoint && turn.decideNotification);
      if (turns === 1) {
        const turnId = randomUUID();
        reply.append("assistant.turn_start", { turnId });
        for (const [toolCallId, toolName, args] of [
          ["call-post", "sessions_send", { mode: "post", message: "One", operationId: "post-1" }],
          ["call-late", "sessions_send", { mode: "post", message: "Two", operationId: "post-2" }],
          ["call-bash", "bash", { command: "touch synthetic" }],
          ["call-state", "automation_state", { markers: { step: 1 } }],
        ] as const) {
          reply.append("tool.execution_start", { turnId, toolCallId, toolName, arguments: args });
        }
        turn.decideNotification(true);
        await reply.checkpoint(turn.runCheckpoint.capture());
        const message = (text: string, operationId: string) => ({
          reference: "main",
          message: `[[GROGU_NOTIFICATION]]\n${text}\n[[/GROGU_NOTIFICATION]]`,
          operationId,
          assertCurrent: turn.assertCurrent,
        });
        // The first post stages after the checkpoint; the interruption comes before the next one.
        assert.equal(
          (await post(message("Synthetic resumed finding.", "post-1"))).status,
          "staged",
        );
        latePost = () => post(message("Synthetic late finding.", "post-2"));
        entered.resolve();
        await new Promise<void>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      resumeContext = reply.resumeContext;
      // The old attempt cannot write once the resumed attempt holds the run.
      await assert.rejects(latePost!());
      turn.decideNotification(true);
      await turn.delta("Synthetic resumed reply.");
      await reply("Synthetic resumed reply.");
      resumed.resolve();
      return true;
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic posting automation",
        instructions: "Report synthetic data.",
        whenToNotify: "Always",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await fixture.app.startAutomations(() => {});
  await ok(
    await call("admin", `/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await entered.promise;
  await fixture.app.drainUserRequests(undefined, "release");
  await execution;
  // The lifecycle event is recorded after the run's finish commits.
  const finished = Promise.withResolvers<void>();
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
      const [message] = args;
      const operation: unknown =
        isRecord(message) && message.input instanceof Uint8Array
          ? deserialize(message.input)
          : isRecord(message)
            ? message.input
            : undefined;
      const events =
        isRecord(operation) && isRecord(operation.records) ? operation.records.events : undefined;
      if (
        Array.isArray(events) &&
        events.some(
          (event) =>
            isRecord(event) &&
            event.type === "automation.lifecycle" &&
            isRecord(event.facts) &&
            ["complete", "failed", "stopped"].includes(String(event.facts.outcome)),
        )
      ) {
        finished.resolve();
      }
      return postMessage.apply(this, args);
    },
  );
  await fixture.restart();
  await resumed.promise;
  await finished.promise;
  assert.equal(turns, 2);
  assert.match(
    resumeContext ?? "",
    /^This automation run resumed after an interruption\.\nIts running shells/,
  );
  assert.deepEqual(resumeContext?.split("\n").slice(3), [
    '- sessions_send call call-post ({"mode":"post","message":"One","operationId":"post-1"}): staged; it is delivered when this run finishes; do not post it again',
    '- sessions_send call call-late ({"mode":"post","message":"Two","operationId":"post-2"}): did not take effect',
    '- bash call call-bash ({"command":"touch synthetic"}): result unknown; check before repeating',
    '- automation_state call call-state ({"markers":{"step":1}}): did not take effect; this run\'s saved state is from before the call',
  ]);
  const history: unknown = await ok(
    await call("admin", `/automations/${automation.id}/run-history`),
  );
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.deepEqual(
    history.runs.map(({ status }) => status),
    ["succeeded"],
  );
  const [run] = history.runs;
  assert.ok(run);
  // Both attempts count toward the run's usage and telemetry, and the run shows its final result.
  assert.equal(run.diagnostics, undefined);
  {
    using db = new DatabaseSync(fixture.databasePath, { readOnly: true });
    const usageKeys = db
      .prepare("SELECT run_id FROM protected_usage_runs ORDER BY rowid")
      .all()
      .map(({ run_id }) => String(run_id));
    assert.equal(usageKeys.length, 2);
    assert.equal(usageKeys[0], run.id);
    assert.match(usageKeys[1] ?? "", new RegExp(`^${run.id}:[0-9]+$`));
    assert.deepEqual(
      db
        .prepare("SELECT messages FROM protected_usage_daily")
        .all()
        .map(({ messages }) => messages),
      [2],
    );
    assert.deepEqual(
      db
        .prepare("SELECT status, error_code, diagnostics_json FROM protected_feedback_runs")
        .all()
        .map((row) => Object.assign({}, row)),
      [{ status: "complete", error_code: null, diagnostics_json: null }],
    );
  }
  {
    using traces = new DatabaseSync(path.join(fixture.stateDir, "telemetry", "telemetry.sqlite"), {
      readOnly: true,
    });
    assert.deepEqual(
      traces
        .prepare(
          "SELECT facts_json FROM events WHERE trace_id = ? AND type = 'turn.timing' ORDER BY rowid",
        )
        .all(run.id)
        .map(({ facts_json }) => {
          const { ending, turn_ordinal } = JSON.parse(String(facts_json));
          return [ending, turn_ordinal];
        }),
      [
        ["stopped", 1],
        ["complete", 2],
      ],
    );
    assert.equal(
      traces
        .prepare(
          "SELECT COUNT(*) AS count FROM events WHERE trace_id = ? AND type = 'turn.diagnostics'",
        )
        .get(run.id)?.count,
      1,
    );
    assert.equal(
      traces.prepare("SELECT outcome FROM traces WHERE trace_id = ?").get(run.id)?.outcome,
      "complete",
    );
  }
  const inbox: unknown = await ok(await call("admin", "/automations/inbox"));
  assert.ok(isRecord(inbox) && Array.isArray(inbox.entries));
  assert.deepEqual(
    inbox.entries.map((entry) => (isRecord(entry) ? entry.text : undefined)),
    ["**From Synthetic posting automation**\n\nSynthetic resumed finding."],
    "The staged post is delivered once and the refused late post never is.",
  );
});

void test("a run stopped after its final reply finishes from it without another model turn", async (t) => {
  const entered = Promise.withResolvers<void>();
  let turns = 0;
  let runChat: string | undefined;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      turns += 1;
      runChat = turn.id;
      assert.ok(turn.completeAutomation && turn.decideNotification);
      const publish = await admitSyntheticReply(turn);
      turn.decideNotification(false);
      await turn.completeAutomation("The synthetic work is done.");
      await turn.delta("Synthetic final reply.");
      await publish("Synthetic final reply.");
      // The host stops after the reply is saved, before the run's finish commits.
      entered.resolve();
      await new Promise<void>((_, reject) => {
        turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
      });
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic finished automation",
        instructions: "Report synthetic data.",
        doneWhen: "The synthetic work is done.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  let crash: (() => void) | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return {
        cancel: () => crash?.(),
        async stop() {},
      };
    },
  );
  await fixture.app.startAutomations(() => {});
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await entered.promise;
  await fixture.app.drainUserRequests(undefined, "release");
  await execution;
  const stored = (sql: string) => {
    using db = new DatabaseSync(fixture.databasePath, { readOnly: true });
    return db.prepare(sql).all(automation.id);
  };
  const results = () =>
    stored(
      "SELECT completed_at_ms AS completedAtMs FROM protected_automation_runs WHERE automation_id = ?",
    );
  // The first finish pauses the completed automation after saving its result; the host stops
  // there, before the run's lifecycle finish commits.
  const crashed = Promise.withResolvers<void>();
  crash = () => {
    crash = undefined;
    void fixture.app.shutdown().then(crashed.resolve, crashed.reject);
  };
  await fixture.restart();
  await crashed.promise;
  const saved = results();
  assert.equal(saved.length, 1, "The result was saved before the stop.");
  assert.deepEqual(
    stored("SELECT status FROM protected_automation_run_lifecycle WHERE automation_id = ?").map(
      ({ status }) => status,
    ),
    ["running"],
    "The stop came before the run's finish.",
  );
  await fixture.restart({ startAutomations: false });
  await fixture.app.startAutomations(() => {});
  // A release waits for the run admitted at startup, so its finish has committed afterward.
  await fixture.app.drainUserRequests(undefined, "release");
  assert.equal(turns, 1, "The saved reply is not answered again.");
  assert.deepEqual(results(), saved, "Finishing again reuses the saved result.");
  const history: unknown = await ok(await call("admin", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.deepEqual(
    history.runs.map(({ status }) => status),
    ["succeeded"],
  );
  const { automation: paused } = await ok(await call("admin", item));
  assert.equal(paused.enabled, false, "The completed automation stays paused.");
  assert.ok(runChat);
  const authority = {
    profileId: fixture.id("admin"),
    assertCurrent() {},
    async revalidate() {},
    signal: new AbortController().signal,
  };
  const { chat } = await fixture.chats.readWithUsage(authority, runChat);
  assert.deepEqual(
    chat.messages.filter(({ role }) => role === "assistant").map(({ text }) => text),
    ["Synthetic final reply."],
  );
  const entry = await fixture.chats.readEntry(authority, runChat);
  assert.equal(entry.protectedRunCheckpoint, undefined, "The finished run retires its record.");
});

void test("an interrupted run does not resume when paused or when it crashed without saving new progress", async (t) => {
  let entries = Promise.withResolvers<void>();
  let entered = 0;
  let expected = 2;
  let lastChat: string | undefined;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      lastChat = turn.id;
      if (++entered === expected) {
        entries.resolve();
      }
      await new Promise<void>((_, reject) => {
        turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
      });
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  const create = async (name: string) =>
    (
      await ok(
        await call("admin", "/automations", {
          method: "POST",
          body: {
            name,
            instructions: "Report synthetic data.",
            whenToNotify: "Never",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            contextAccess: "member",
            schedule: { kind: "every", everyMs: 3_600_000 },
          },
        }),
        201,
      )
    ).automation;
  const looping = await create("Synthetic looping automation");
  const paused = await create("Synthetic paused automation");
  const scheduled = new Map<string, Parameters<GatewayScheduler["schedule"]>[0]>();
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (!input.id.startsWith("protected-automation:")) {
        return schedule.call(this, input);
      }
      scheduled.set(input.id, input);
      return { cancel() {}, async stop() {} };
    },
  );
  await fixture.app.startAutomations(() => {});
  const versions = new Map<string, string>();
  for (const automation of [looping, paused]) {
    const { automation: enabled } = await ok(
      await call("admin", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: { enabled: true },
      }),
    );
    versions.set(automation.id, enabled.version);
  }
  const executions = [looping, paused].map((automation) =>
    scheduled.get(`protected-automation:${automation.id}`)!.run(),
  );
  await entries.promise;
  await fixture.app.drainUserRequests(undefined, "release");
  await Promise.allSettled(executions);
  entries = Promise.withResolvers<void>();
  entered = 0;
  expected = 1;
  await fixture.restart({ startAutomations: false });
  await ok(
    await call("admin", `/automations/${paused.id}`, {
      method: "PATCH",
      headers: { "if-match": versions.get(paused.id)! },
      body: { enabled: false },
    }),
  );
  await fixture.app.startAutomations(() => {});
  await entries.promise;
  const status = async (automationId: string) => {
    const history: unknown = await ok(
      await call("admin", `/automations/${automationId}/run-history`),
    );
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
    assert.equal(history.runs.length, 1, "A run that does not resume is never rerun.");
    return history.runs[0]!;
  };
  const stopped = await status(paused.id);
  assert.equal(stopped.status, "failed");
  assert.deepEqual(stopped.diagnostics?.issue, {
    phase: "worker",
    reason: "interrupted",
    summary:
      "The automation was paused or edited after the interruption, so the run did not resume.",
  });
  assert.equal((await status(looping.id)).status, "running", "The looping run resumed once.");
  await fixture.app.drainUserRequests(undefined, "release");
  await fixture.restart({ startAutomations: false });
  // A crash skips the clean stop, so the mark its resumed turn wrote stays.
  assert.ok(lastChat);
  const authority = {
    profileId: fixture.id("admin"),
    assertCurrent() {},
    async revalidate() {},
    signal: new AbortController().signal,
  };
  const entry = await fixture.chats.readEntry(authority, lastChat);
  assert.equal(entry.protectedRunResumedFrom, undefined, "A release stop does not spend a resume.");
  await fixture.chats.markRunResumed(
    authority,
    lastChat,
    entry.protectedSdkJournal?.generation ?? "none",
  );
  await fixture.app.startAutomations(() => {});
  const loop = await status(looping.id);
  assert.equal(loop.status, "failed");
  assert.deepEqual(loop.diagnostics?.issue, {
    phase: "worker",
    reason: "interrupted",
    summary: "The run was interrupted again before it saved new progress, so it did not resume.",
  });
  assert.equal(entered, 1, "The second interruption is not resumed.");
});

void test("an interrupted run resumes after a stop before its resumed turn and after repeated releases", async (t) => {
  let entered = Promise.withResolvers<void>();
  const rearmed = Promise.withResolvers<void>();
  let turns = 0;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      if (++turns <= 2) {
        entered.resolve();
        await new Promise<void>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      turn.decideNotification?.(false);
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic twice-released automation",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      if (turns === 3) {
        rearmed.resolve();
      }
      return { cancel() {}, async stop() {} };
    },
  );
  await fixture.app.startAutomations(() => {});
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await entered.promise;
  await fixture.app.drainUserRequests(undefined, "release");
  await execution;
  // The next release begins after the resume is planned but before its turn starts.
  await fixture.restart({ startAutomations: false });
  let draining: Promise<unknown> | undefined;
  await fixture.app.startAutomations(
    () => {},
    undefined,
    undefined,
    async () => {
      draining = fixture.app.drainUserRequests(undefined, "release");
    },
  );
  await draining;
  assert.equal(turns, 1, "The resumed turn did not start before the second stop.");
  entered = Promise.withResolvers<void>();
  await fixture.restart();
  await entered.promise;
  assert.equal(turns, 2);
  await fixture.app.drainUserRequests(undefined, "release");
  await fixture.restart();
  await rearmed.promise;
  assert.equal(turns, 3, "A run stopped cleanly twice still resumes.");
  const history: unknown = await ok(await call("admin", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.deepEqual(
    history.runs.map(({ status }) => status),
    ["succeeded"],
  );
});

void test("a run that fails while a release drain begins retires its checkpoint", async (t) => {
  let chatId: string | undefined;
  let draining: Promise<unknown> | undefined;
  let failed = false;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      assert.ok(turn.automationState && turn.runCheckpoint);
      chatId = turn.id;
      const reply = await admitSyntheticReply(turn);
      turn.automationState.set({ step: "checked inbox" });
      await reply.checkpoint(turn.runCheckpoint.capture());
      failed = true;
      throw new Error("Synthetic failure.");
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  // The release begins once the turn has recorded its own failure, before the run settles.
  const info = console.info.bind(console);
  t.mock.method(console, "info", (...args: unknown[]) => {
    if (failed && !draining && args[0] === "[protected-turn-timing]") {
      draining = fixture.app.drainUserRequests(undefined, "release");
    }
    info(...args);
  });
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic failing automation",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await fixture.app.startAutomations(() => {});
  await ok(
    await call("admin", `/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await execution;
  await draining;
  const history: unknown = await ok(
    await call("admin", `/automations/${automation.id}/run-history`),
  );
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.ok(draining, "The release began while the failed turn settled.");
  assert.equal(history.runs[0]?.status, "failed");
  assert.ok(chatId);
  const entry = await fixture.chats.readEntry(
    { profileId: fixture.id("admin"), assertCurrent() {} },
    chatId,
  );
  assert.equal(entry.protectedRunCheckpoint, undefined, "A run that ended does not resume.");
});

void test("Run now on a paused automation resumes after releases, including one during its resume admission", async (t) => {
  const entered = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const ids: { run?: string; automation?: string } = {};
  let onAutomationRead: (() => void) | undefined;
  let turns = 0;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      if (++turns === 1) {
        entered.resolve();
        await new Promise<void>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      turn.decideNotification?.(false);
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  // The run records "complete" only after its result commits, so its telemetry marks settlement.
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
      const [message] = args;
      if (ids.run && isRecord(message)) {
        const operation: unknown =
          message.input instanceof Uint8Array ? deserialize(message.input) : message.input;
        if (
          onAutomationRead &&
          isRecord(operation) &&
          operation.type === "protectedAutomations.read" &&
          isRecord(operation.input) &&
          operation.input.automationId === ids.automation
        ) {
          const begin = onAutomationRead;
          onAutomationRead = undefined;
          begin();
        }
        const events =
          isRecord(operation) && isRecord(operation.records) ? operation.records.events : undefined;
        if (
          Array.isArray(events) &&
          events.some(
            (event) =>
              isRecord(event) &&
              event.type === "automation.lifecycle" &&
              event.trace_id === ids.run &&
              isRecord(event.facts) &&
              event.facts.outcome === "complete",
          )
        ) {
          completed.resolve();
        }
      }
      return postMessage.apply(this, args);
    },
  );
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic paused automation",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  ids.automation = automation.id;
  const item = `/automations/${automation.id}`;
  assert.equal(automation.enabled, false);
  await fixture.app.startAutomations(() => {});
  ids.run = (await ok(await call("admin", `${item}/run`, { method: "POST" }), 202)).runId;
  await entered.promise;
  await fixture.app.drainUserRequests(undefined, "release");
  // Maintenance, then a release, begins while the resume reads its automation, before its turn.
  for (const reason of [undefined, "release"] as const) {
    await fixture.restart({ startAutomations: false });
    let draining: Promise<unknown> | undefined;
    onAutomationRead = () => {
      draining = fixture.app.drainUserRequests(undefined, reason);
    };
    await fixture.app.startAutomations(() => {});
    assert.ok(draining, "The resume read its automation.");
    await draining;
    assert.equal(turns, 1, "Maintenance during resume admission starts no turn.");
    const interrupted: unknown = await ok(await call("admin", `${item}/run-history`));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, interrupted));
    assert.deepEqual(
      interrupted.runs.map(({ id, status }) => [id, status]),
      [[ids.run, "running"]],
      "The run stays open to resume.",
    );
  }
  await fixture.restart();
  await completed.promise;
  assert.equal(turns, 2);
  const history: unknown = await ok(await call("admin", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.deepEqual(
    history.runs.map(({ id, status }) => [id, status]),
    [[ids.run, "succeeded"]],
  );
  assert.equal((await ok(await call("admin", item))).automation.enabled, false);
});

void test("an interrupted run whose resume admission is refused settles as failed with its reason", async (t) => {
  const entered = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  const ids: { run?: string; automation?: string } = {};
  let hideAutomation = false;
  // The release records an interruption too, so only one after the restart is the settlement.
  let restarted = false;
  let turns = 0;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      turns++;
      entered.resolve();
      await new Promise<void>((_, reject) => {
        turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
      });
    },
    undefined,
    { maxFileBytes: 64_000 },
  );
  const { call, ok } = fixture;
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
      const [message, transferList] = args;
      if (ids.run && isRecord(message)) {
        const operation: unknown =
          message.input instanceof Uint8Array ? deserialize(message.input) : message.input;
        // The resume's own automation read finds nothing, so its admission is refused.
        if (
          hideAutomation &&
          isRecord(operation) &&
          operation.type === "protectedAutomations.read" &&
          isRecord(operation.input) &&
          operation.input.automationId === ids.automation
        ) {
          hideAutomation = false;
          return postMessage.call(
            this,
            {
              ...message,
              input: serialize({
                ...operation,
                input: { ...operation.input, automationId: randomUUID() },
              }),
            },
            transferList,
          );
        }
        const events =
          isRecord(operation) && isRecord(operation.records) ? operation.records.events : undefined;
        if (
          restarted &&
          Array.isArray(events) &&
          events.some(
            (event) =>
              isRecord(event) &&
              event.type === "automation.lifecycle" &&
              event.trace_id === ids.run &&
              isRecord(event.facts) &&
              event.facts.outcome === "interrupted",
          )
        ) {
          settled.resolve();
        }
      }
      return postMessage.apply(this, args);
    },
  );
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic refused resume",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  ids.automation = automation.id;
  const item = `/automations/${automation.id}`;
  await fixture.app.startAutomations(() => {});
  ids.run = (await ok(await call("admin", `${item}/run`, { method: "POST" }), 202)).runId;
  await entered.promise;
  await fixture.app.drainUserRequests(undefined, "release");
  await fixture.restart({ startAutomations: false });
  restarted = true;
  hideAutomation = true;
  await fixture.app.startAutomations(() => {});
  await settled.promise;
  assert.equal(turns, 1, "A refused resume starts no turn.");
  const history: unknown = await ok(await call("admin", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  const [run] = history.runs;
  assert.deepEqual([run?.id, run?.status], [ids.run, "failed"]);
  assert.equal(
    run?.diagnostics?.issue?.summary,
    "The automation was paused or edited after the interruption, so the run did not resume.",
  );
});

void test("Research resumes its pass after a release and checks again after a worker outage without normal backoff", async (t) => {
  const entered = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  // Created by the resumed turn, so only a later schedule call (its re-arm) resolves it.
  let rearmed: PromiseWithResolvers<void> | undefined;
  const factory = memberResearchFactory();
  let researchTurns = 0;
  const { app, call, ok, restart, id, stateDir } = await createSharingFixture(
    t,
    async (turn) => {
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      if (!turn.automationContextAccess) {
        await tool.execute("intake", { action: "add", id: "unfinished", title: "Synthetic topic" });
        return;
      }
      const { details } = await tool.execute("check", { action: "due", limit: 1 });
      assert.ok(isRecord(details) && Array.isArray(details.topics));
      assert.equal(details.topics[0]?.id, "unfinished");
      if (++researchTurns === 1) {
        entered.resolve();
        await new Promise<never>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      if (researchTurns === 3) {
        throw new MemberWorkerFailure("not-ready", "readiness.native");
      }
      turn.decideNotification?.(false);
      if (researchTurns === 2) {
        rearmed = Promise.withResolvers<void>();
        resumed.resolve();
      }
    },
    undefined,
    { assertStorageHostCurrent() {}, maxFileBytes: 64_000 },
  );
  const automationId = managedResearchId(id("owner"));
  const item = `/automations/${automationId}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automationId}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      rearmed?.resolve();
      return { cancel() {}, async stop() {} };
    },
  );
  await app.initializeStorageMeasurement();
  await app.startAutomations(() => {});
  await ok(await call("owner", "/conversations/main"));
  await connectSyntheticCopilot(stateDir, id("owner"));
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const intake = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Save a synthetic Research topic." },
  });
  assert.equal(intake.status, 200);
  assert.doesNotMatch(await intake.text(), /"type":"error"/u);
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await Promise.race([
    entered.promise,
    Promise.resolve(execution).then(() => assert.fail("Research did not start.")),
  ]);
  await app.drainUserRequests(undefined, "release");
  await execution;
  const stopped: unknown = await ok(await call("owner", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, stopped));
  const [interrupted] = stopped.runs;
  assert.equal(interrupted?.status, "running");
  await restart();
  await resumed.promise;
  await rearmed?.promise;

  const history: unknown = await ok(await call("owner", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.deepEqual(
    history.runs.map((run) => [run.id, run.status]),
    [[interrupted.id, "succeeded"]],
    "The pass resumes with its own run ID instead of a new run.",
  );
  assert.ok(scheduled && "atMs" in scheduled);
  await scheduled.run();
  await restart();
  const afterOutage: unknown = await ok(await call("owner", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, afterOutage));
  const workerFailure = afterOutage.runs[0];
  assert.equal(workerFailure?.status, "failed");
  assert.deepEqual(workerFailure.diagnostics?.issue, {
    phase: "worker",
    reason: "worker_unavailable",
    summary: "The private worker did not report native readiness (not-ready).",
  });
  assert.ok(workerFailure.finishedAtMs !== null);
  assert.ok(scheduled && "atMs" in scheduled);
  assert.equal(scheduled.atMs, workerFailure.finishedAtMs + 60_000);
  await scheduled.run();
  const recovered: unknown = await ok(await call("owner", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, recovered));
  assert.deepEqual(
    recovered.runs.map(({ status }) => status),
    ["succeeded", "failed", "succeeded"],
  );
  assert.equal(researchTurns, 4);
});

void test("a scheduled identity refusal recovers before inference and stays visible in run Health", async (t) => {
  const { app, call, ok, stateDir, id, useCanonicalTurns } = await createSharingFixture(t);
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", (_body, respond) => {
    respond({ content: "Synthetic scheduled reply." }, true);
  });
  const create = canonical.scripts.openNativeCopilot;
  const sessionIds: string[] = [];
  const rejected = createDeferredCore<void>();
  const identityFailure = {
    endpoint: "copilot_user",
    kind: "http",
    httpStatus: 503,
    bodyBytes: 33,
    bodyCode: "service_unavailable",
  } as const;
  t.mock.method(canonical.scripts, "openNativeCopilot", (...args: Parameters<typeof create>) => {
    sessionIds.push(args[1].sessionId);
    if (sessionIds.length === 1) {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      rejected.resolve();
      return Promise.reject(
        new NativeJournalOpenFailure(
          {
            type: "journalOpenFailed",
            phase: "create",
            reason: "github_identity",
            errorClass: "error",
            rpcCode: -32603,
            identityFailure,
          },
          "The SDK could not establish its GitHub identity.",
        ),
      );
    }
    return create.apply(canonical.scripts, args);
  });
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, id("admin"));
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic identity admission",
        instructions: "Return the synthetic result.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        thinking: "medium",
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  const item = `/automations/${automation.id}`;
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await Promise.race([rejected.promise, execution]);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  if (sessionIds.length) {
    t.mock.timers.tick(500);
    t.mock.timers.reset();
  }
  await execution;
  const history: unknown = await ok(await call("admin", `${item}/run-history`, {}));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.equal(history.runs.length, 1);
  const [run] = history.runs;
  assert.ok(run);
  assert.equal(run.status, "succeeded", JSON.stringify({ run, errors: canonical.errors }));
  assert.equal(sessionIds.length, 2);
  assert.notEqual(sessionIds[0], sessionIds[1]);
  assert.equal(canonical.completedRequests, 1);
  const health = await ok(await call("admin", `/admin/health?requestId=${run.id}`));
  assert.deepEqual(health.sdkFailure?.identity, [identityFailure]);
});

void test("a failed scheduled turn records its normal failure with a source write still pending", async (t) => {
  const ordinaryWrite = createDeferredCore<void>();
  let failOrdinaryTurn = true;
  let observedOrdinaryWrite = false;
  t.signal.addEventListener("abort", () => ordinaryWrite.resolve(), { once: true });
  const fixture = await createSharingFixture(t, async (turn) => {
    if (turn.automationContextAccess && failOrdinaryTurn) {
      assert.ok(turn.sessionAccess.transcriptWriteSettlement);
      turn.sessionAccess.transcriptWriteSettlement.observe(ordinaryWrite.promise);
      observedOrdinaryWrite = true;
      turn.noteSdkIdentityFailure?.({
        endpoint: "copilot_user",
        kind: "http",
        httpStatus: 401,
        bodyBytes: 240,
        bodyCode: "bad_credentials",
      });
      turn.nativeTurnFailure?.(
        {
          phase: "provider_request",
          reason: "overloaded",
          httpStatus: 503,
          summary: "Synthetic private provider failure.",
        },
        undefined,
        {
          provider: "sparky",
          model: "synthetic",
          code: "sdk_error",
          errorClass: "Error",
          frames: ["native-protected-turn.ts:123:4"],
          message: "Exception message withheld.",
          journal: { phase: "journal_publish", reason: "snapshot_changed" },
        },
      );
      throw new Error("Synthetic ordinary turn failed with a native write still pending.");
    }
  });
  const { app, call, ok, databasePath } = fixture;
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic scheduled failure",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const key = `protected-automation:${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== key) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  const item = `/automations/${automation.id}`;
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const db = new DatabaseSync(databasePath);
  try {
    let failedTurnId: string;
    try {
      await scheduled.run();
      assert.equal(observedOrdinaryWrite, true);
      assert.deepEqual(
        db
          .prepare(
            "SELECT status, error_code, disclosure_class FROM protected_automation_run_lifecycle WHERE automation_id = ?",
          )
          .all(automation.id)
          .map(({ status, error_code, disclosure_class }) => ({
            status,
            error_code,
            disclosure_class,
          })),
        [{ status: "failed", error_code: "turn_failed", disclosure_class: "normal" }],
      );
      const history: unknown = await ok(await call("admin", `${item}/run-history`, {}));
      assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
      const failed = history.runs.find((run) => run.status === "failed");
      assert.ok(failed?.diagnostics);
      assert.equal(failed.diagnostics.runId, failed.id);
      assert.equal(failed.diagnostics.outcome, "failed");
      assert.equal(failed.diagnostics.issue.reason, "overloaded");
      failedTurnId = failed.id;
    } finally {
      ordinaryWrite.resolve();
    }
    failOrdinaryTurn = false;
    const postMessage = Worker.prototype.postMessage;
    let failRead = true;
    const queueFailures = [
      new ProtectedError(503, "queue_unavailable", "Synthetic queue write failed."),
      new ProtectedError(403, "member_inactive", "Synthetic membership refusal before commit."),
      new ProtectedError(403, "member_inactive", "Synthetic membership refusal on repeated wake."),
    ];
    let failAdmission = true;
    let admissionEvidenceBeforeSettlement: unknown;
    let blockedDelivery = false;
    const orphanId = randomUUID();
    let orphanDiagnosticWrittenBeforeSettlement = false;
    t.mock.method(
      Worker.prototype,
      "postMessage",
      function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
        const [message] = args;
        if (
          isRecord(message) &&
          message.type === "execute" &&
          message.input instanceof Uint8Array
        ) {
          const operation: unknown = deserialize(message.input);
          if (
            failRead &&
            isRecord(operation) &&
            operation.type === "protectedAutomations.read" &&
            isRecord(operation.input) &&
            operation.input.automationId === automation.id
          ) {
            failRead = false;
            throw new ProtectedError(503, "read_unavailable", "Synthetic automation read failed.");
          }
          if (
            failAdmission &&
            isRecord(operation) &&
            operation.type === "protectedAutomationLifecycle.runState" &&
            isRecord(operation.input) &&
            operation.input.automationId === automation.id
          ) {
            throw new ProtectedError(503, "script_unavailable", "Synthetic admission failure.");
          }
          if (
            isRecord(operation) &&
            operation.type === "protectedAutomationLifecycle.prepare" &&
            isRecord(operation.input) &&
            isRecord(operation.input.command) &&
            operation.input.command.automationId === automation.id
          ) {
            const command = operation.input.command;
            const queueFailure = command.kind === "queue" ? queueFailures.shift() : undefined;
            if (queueFailure) {
              throw queueFailure;
            }
            if (failAdmission && command.kind === "finish" && typeof command.runId === "string") {
              admissionEvidenceBeforeSettlement = db
                .prepare("SELECT diagnostics_json FROM protected_feedback_runs WHERE id = ?")
                .get(command.runId)?.diagnostics_json;
            }
            if (!blockedDelivery && command.kind === "deliver") {
              blockedDelivery = true;
              throw new ProtectedError(507, "storage_full", "Synthetic inbox write rejected.");
            }
            if (command.kind === "finish" && command.runId === orphanId) {
              orphanDiagnosticWrittenBeforeSettlement = Boolean(
                db
                  .prepare("SELECT diagnostics_json FROM protected_feedback_runs WHERE id = ?")
                  .get(orphanId)?.diagnostics_json,
              );
            }
          }
        }
        return postMessage.apply(this, args);
      },
    );
    const runNext = async () => {
      assert.ok(scheduled && "atMs" in scheduled);
      return scheduled.run();
    };
    await assert.rejects(runNext, /Synthetic automation read failed/u);
    await assert.rejects(runNext, /Synthetic queue write failed/u);
    assert.ok(scheduled && "atMs" in scheduled);
    const refusedOccurrence = scheduled;
    await assert.rejects(
      async () => refusedOccurrence.run(),
      /inactive-member refusal could not be recorded/u,
    );
    await assert.rejects(
      async () => refusedOccurrence.run(),
      /inactive-member refusal could not be recorded/u,
    );
    await runNext();
    failAdmission = false;
    assert.ok(typeof admissionEvidenceBeforeSettlement === "string");
    assert.match(admissionEvidenceBeforeSettlement, /"reason":"worker_unavailable"/u);
    assert.ok(scheduled && "atMs" in scheduled);
    const due = scheduled;
    await assert.rejects(async () => due.run(), /Protected automation inbox delivery failed/u);
    assert.equal(blockedDelivery, true);
    const deliveredHistory: unknown = await ok(await call("admin", `${item}/run-history`, {}));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, deliveredHistory));
    const saved = deliveredHistory.runs.find((run) => run.status === "succeeded");
    assert.ok(saved);
    assert.equal(saved.diagnostics?.outcome, "degraded");
    assert.equal(saved.diagnostics?.issue?.reason, "delivery_failed");
    const savedHealth = await ok(await call("admin", `/admin/health?requestId=${saved.id}`));
    assert.equal(savedHealth.status, "complete");
    assert.equal(savedHealth.phase, "persistence");
    assert.equal(savedHealth.reason, "delivery_failed");
    assert.equal(savedHealth.errorCode, "inbox_write:storage_full");
    assert.doesNotMatch(JSON.stringify(savedHealth), /Synthetic inbox write rejected/u);

    const now = Date.now();
    // An older definition revision makes the orphan unresumable, so startup settles it.
    assert.equal(
      db
        .prepare(
          `INSERT INTO protected_automation_run_lifecycle
          (id, automation_id, profile_id, definition_revision, trigger, scheduled_at_ms,
           queued_at_ms, status, started_at_ms, charged_bytes)
          SELECT ?, automation_id, profile_id, definition_revision - 1, 'manual', ?, ?,
                 'running', ?, 0
          FROM protected_automation_run_lifecycle WHERE id = ?`,
        )
        .run(orphanId, now, now, now, saved.id).changes,
      1,
    );
    await fixture.restart();
    assert.equal(orphanDiagnosticWrittenBeforeSettlement, true);
    const recovered: unknown = await ok(await call("admin", `${item}/run-history`, {}));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, recovered));
    const orphan = recovered.runs.find((run) => run.id === orphanId);
    assert.equal(orphan?.status, "failed");
    assert.equal(orphan?.diagnostics?.runId, orphanId);
    assert.equal(orphan?.diagnostics?.issue?.phase, "worker");
    assert.equal(orphan?.diagnostics?.issue?.reason, "interrupted");
    assert.equal(
      orphan?.diagnostics?.issue?.summary,
      "The automation was paused or edited after the interruption, so the run did not resume.",
    );
    await fixture.stop();
    const telemetry = new DatabaseSync(
      path.join(fixture.stateDir, "telemetry", "telemetry.sqlite"),
      {
        readOnly: true,
      },
    );
    try {
      const trace = telemetry.prepare("SELECT outcome, ended_at_ms FROM traces WHERE trace_id = ?");
      assert.deepEqual({ ...trace.get(orphanId) }, { outcome: "interrupted", ended_at_ms: null });
      assert.equal(trace.get(saved.id)?.outcome, "complete");
      const lifecycle = telemetry.prepare(
        `SELECT json_extract(facts_json, '$.outcome') AS outcome, reason
         FROM events WHERE trace_id = ? AND type = 'automation.lifecycle' ORDER BY rowid`,
      );
      assert.deepEqual(
        lifecycle.all(orphanId).map(({ outcome, reason }) => [outcome, reason]),
        [["interrupted", "interrupted"]],
      );
      assert.deepEqual(
        lifecycle.all(saved.id).map(({ outcome }) => outcome),
        ["pending", "running", "complete"],
      );
      const delivery = telemetry
        .prepare(
          `SELECT reason, json_extract(facts_json, '$.stage') AS stage, facts_json
           FROM events WHERE trace_id = ? AND type = 'automation.delivery' ORDER BY rowid`,
        )
        .all(saved.id);
      assert.deepEqual(
        delivery.map(({ stage, reason }) => [stage, reason]),
        [
          ["inbox_write", "storage_full"],
          ["inbox_retry", null],
        ],
      );
      assert.doesNotMatch(JSON.stringify(delivery), /Synthetic inbox write rejected/u);
      const readFailures = telemetry
        .prepare(
          `SELECT t.outcome FROM events e JOIN traces t USING (trace_id)
         WHERE e.type = 'automation.lifecycle' AND e.reason = 'read_unavailable'`,
        )
        .all();
      assert.deepEqual(
        readFailures.map(({ outcome }) => outcome),
        ["failed"],
      );
      const uncertainQueueWrites = telemetry
        .prepare(
          `SELECT t.outcome, t.ended_at_ms FROM events e JOIN traces t USING (trace_id)
         WHERE e.type = 'automation.lifecycle' AND e.reason = 'queue_unavailable'`,
        )
        .all();
      assert.deepEqual(
        uncertainQueueWrites.map(({ outcome, ended_at_ms }) => [outcome, ended_at_ms]),
        [["interrupted", null]],
      );
      const membershipRefusals = telemetry
        .prepare(
          `SELECT t.outcome FROM events e JOIN traces t USING (trace_id)
           WHERE e.type = 'automation.lifecycle' AND e.reason = 'member_inactive'`,
        )
        .all();
      assert.deepEqual(
        membershipRefusals.map(({ outcome }) => outcome),
        ["refused"],
      );
      const turnFailures = telemetry
        .prepare(
          `SELECT phase, reason, http_status, facts_json
         FROM events WHERE trace_id = ? AND type = 'automation.turn_failed'`,
        )
        .all(failedTurnId);
      const failedTiming = telemetry
        .prepare(
          "SELECT event_id, facts_json FROM events WHERE trace_id = ? AND type = 'turn.timing'",
        )
        .all(failedTurnId);
      assert.equal(failedTiming.length, 1);
      assert.ok(typeof failedTiming[0]?.facts_json === "string");
      assert.partialDeepStrictEqual(JSON.parse(failedTiming[0].facts_json), {
        ending: "failed",
        turn_ordinal: 1,
        first_visible_output_ms: null,
      });
      assert.deepEqual(
        turnFailures.map(({ phase, reason, http_status }) => [phase, reason, http_status]),
        [["provider_request", "overloaded", 503]],
      );
      assert.doesNotMatch(JSON.stringify(turnFailures), /Synthetic private provider failure/u);
      const detail = telemetry
        .prepare(
          "SELECT phase, reason, http_status, facts_json FROM events WHERE trace_id = ? AND type = 'turn.diagnostics'",
        )
        .all(failedTurnId);
      assert.equal(detail.length, 1);
      const [row] = detail;
      assert.ok(row && typeof row.facts_json === "string");
      assert.deepEqual([row.phase, row.reason, row.http_status], [null, null, null]);
      assert.deepEqual(JSON.parse(row.facts_json), {
        timing_event_id: failedTiming[0].event_id,
        run_error_code: "operation_failed",
        sdk_failure: { code: "sdk_error", error_class: "Error" },
        sdk_identity: [{ kind: "http", httpStatus: 401, bodyCode: "bad_credentials" }],
        journal: { reason: "snapshot_changed" },
      });
    } finally {
      telemetry.close();
    }
  } finally {
    db.close();
  }
});

void test("protected Research pages encrypted member lanes with quota and retirement fences", async (t) => {
  const { app, call, ok, id, stateDir, usersRoot, encryption, chats, storageLimits } =
    await createSharingFixture(t);
  await ok(await call("owner", "/me"));
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  const measurement = protectedStorageMeasurement({
    stateDir,
    usersRoot,
    encryption,
    chats,
    maxFileBytes: 4096,
  });
  const admit = createStorageAdmission({ ...measurement, limits: storageLimits });
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  let userLimit = storageLimits.userBytes;
  const research = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: (grant, operation) => admit(grant.profileId, grant.assertCurrent, operation, userLimit),
    retireStoredData: (entries) => admit.retiredStoredData(entries.map((removed) => ({ removed }))),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  try {
    const ledger = research.ledger(authority, "member");
    const request = (value: unknown, lane: "member" | "isolated" = "member", now = Date.now()) =>
      research.mutate(authority, lane, (assertCurrent, admission) =>
        research.ledger(authority, lane).run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: parseRequest(value),
                now,
                observationSource: {
                  kind: "automation",
                  automationId: "synthetic-automation",
                  runId: "synthetic-run",
                  automationName: "Synthetic monitor",
                },
              },
            }),
          assertCurrent,
          true,
          admission,
        ),
      );
    const topics = (member: Member, query = "") => call(member, `/research/topics${query}`, {});
    assert.deepEqual(await ok(await topics("outsider")), { topics: [] });
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), []);
    await request({
      action: "add",
      id: "synthetic-goal",
      title: "Synthetic goal",
      shortTitle: "Fixture goal",
      brief:
        "Initial evidence\n\n## Fetch and continue\nRead the source.\nCheck the date.\n\n## Notes\nKeep this separate.",
    });
    await request({ action: "add", id: "zz-goal", title: "Second member goal" });
    await assert.rejects(
      request({
        action: "update",
        updates: [{ id: "zz-goal", expectedRevision: 1, changes: { shortTitle: "X".repeat(41) } }],
      }),
      /shortTitle/u,
    );
    await request({
      action: "update",
      updates: [{ id: "zz-goal", expectedRevision: 1, changes: { shortTitle: "X".repeat(40) } }],
    });
    const activityTime = Date.now();
    await request(
      {
        action: "record_check",
        id: "synthetic-goal",
        expectedRevision: 1,
        operationId: "synthetic-check",
        observation: "R".repeat(1_500),
      },
      "member",
      activityTime + 3,
    );
    await request(
      { action: "add", id: "synthetic-goal", title: "Isolated goal", brief: "Private run context" },
      "isolated",
      activityTime,
    );
    await request(
      {
        action: "record_check",
        id: "synthetic-goal",
        expectedRevision: 1,
        operationId: "isolated-finding",
        newInformation: true,
        observation: "A new finding.",
      },
      "isolated",
      activityTime,
    );
    await request(
      {
        action: "record_check",
        id: "synthetic-goal",
        expectedRevision: 1,
        operationId: "isolated-routine-check",
      },
      "isolated",
      activityTime + 2,
    );
    const first = await ok(await topics("owner", "?limit=1"));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, first));
    assert.equal(first.topics.length, 1);
    assert.ok(first.topics[0]);
    assert.equal(first.topics[0].id, "synthetic-goal");
    assert.equal(first.topics[0].revision, "1");
    assert.equal(first.topics[0].lane, "isolated");
    assert.equal(Object.hasOwn(first.topics[0], "shortTitle"), false);
    assert.equal(first.topics[0].lastFindingAtMs, activityTime);
    assert.equal(first.topics[0].lastCheckedAtMs, activityTime + 2);
    assert.equal(Object.hasOwn(first.topics[0], "brief"), false);
    assert.ok(first.nextCursor);
    const second = await ok(await topics("owner", `?limit=1&cursor=${first.nextCursor}`));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, second));
    assert.ok(second.topics[0]);
    assert.equal(second.topics[0].id, "synthetic-goal");
    assert.equal(second.topics[0].lane, "member");
    assert.equal(second.topics[0].shortTitle, "Fixture goal");
    assert.equal(second.topics[0].lastFindingAtMs, null);
    assert.equal(second.topics[0].lastCheckedAtMs, activityTime + 3);
    assert.equal(typeof second.topics[0].createdAtMs, "number");
    assert.ok(second.nextCursor);
    const third = await ok(await topics("owner", `?limit=1&cursor=${second.nextCursor}`));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, third));
    assert.ok(third.topics[0]);
    assert.equal(third.topics[0].id, "zz-goal");
    assert.equal(third.topics[0].shortTitle, "X".repeat(40));
    assert.equal(third.topics[0].lane, "member");
    assert.equal(third.nextCursor, undefined);
    assert.equal(
      (await ok(await call("owner", "/me", {}))).capabilities.conversations.topicDetail,
      true,
    );
    const detail = (member: Member, topicId: string, query = "?lane=member") =>
      call(member, `/research/topics/${topicId}${query}`, {});
    const opened = await ok(await detail("owner", "synthetic-goal"));
    assert.ok(Value.Check(ProtectedResearchTopicDetailResponseSchema, opened));
    assert.equal(opened.topic.lane, "member");
    assert.equal(opened.topic.title, "Synthetic goal");
    assert.equal(opened.topic.shortTitle, "Fixture goal");
    assert.match(opened.topic.brief, /^Initial evidence/u);
    assert.equal(opened.topic.revision, "1");
    assert.equal(opened.topic.linkedConversationCount, 0);
    const history = opened;
    assert.equal(history.topic.learnedFetchFlow, "Read the source.\nCheck the date.");
    assert.ok(history.topic.history);
    assert.deepEqual(
      history.topic.history.map(({ text, source }: { text: string; source: unknown }) => ({
        text,
        source,
      })),
      [`${"R".repeat(999)}…`, "Created the topic."].map((text) => ({
        text,
        source: { kind: "automation", id: "synthetic-automation", name: "Synthetic monitor" },
      })),
    );
    assert.deepEqual(history.topic.relatedAutomations, []);
    const isolatedDetail = await ok(await detail("owner", "synthetic-goal", "?lane=isolated"));
    assert.equal(isolatedDetail.topic.title, "Isolated goal");
    assert.equal(isolatedDetail.topic.brief, "Private run context");
    assert.equal((await detail("owner", "unknown-goal")).status, 404);
    assert.equal((await detail("recipient", "synthetic-goal")).status, 404);
    for (const query of ["", "?lane=shared", "?lane=member&lane=member", "?lane=member&x=1"]) {
      assert.equal((await detail("owner", "synthetic-goal", query)).status, 400);
    }
    assert.equal(
      (await readProtectedResearchStorageUsage(stateDir, () => {})).some(
        (item) => item.profileId === id("recipient"),
      ),
      false,
      "Reading another member's topic must not create that member's ledger.",
    );
    assert.deepEqual(await ok(await topics("recipient")), { topics: [] });
    assert.equal((await topics("recipient", `?cursor=${first.nextCursor}`)).status, 400);
    const tampered = Buffer.from(first.nextCursor, "base64url");
    tampered[Math.floor(tampered.length / 2)]! ^= 1;
    assert.equal((await topics("owner", `?cursor=${tampered.toString("base64url")}`)).status, 400);
    for (const query of [
      "?limit=0",
      "?limit=51",
      "?limit=01",
      "?limit=1&limit=2",
      "?lane=member",
    ]) {
      assert.equal((await topics("owner", query)).status, 400);
    }
    const stored = await readProtectedResearchStorageUsage(stateDir, () => {});
    assert.equal(stored.length, 2);
    assert.equal(stored[0]?.profileId, authority.profileId);
    assert.equal(stored[0]?.id, "protected-research-ledger:member");
    assert.ok(stored[0]!.bytes > storageEntryOverheadBytes);
    const storageBefore = await measureProtectedStorage(
      measurement,
      authority.profileId,
      () => {},
      false,
    );
    userLimit = storageBefore.personalBytes + 64;
    await assert.rejects(
      request({
        action: "update",
        updates: [
          {
            id: "synthetic-goal",
            expectedRevision: 1,
            changes: { brief: "Unadmitted growth".repeat(100) },
          },
        ],
      }),
      (error: unknown) => error instanceof ProtectedError && error.code === "quota_exceeded",
    );
    const topic = await ledger.run(
      (scope) =>
        scope.execute({
          type: "request",
          input: { request: { action: "get", id: "synthetic-goal" }, now: Date.now() },
        }),
      authority.assertCurrent,
      false,
    );
    assert.ok(isRecord(topic));
    assert.equal(topic.revision, 1);
    assert.equal(topic.brief, opened.topic.brief);
    userLimit = storageLimits.userBytes;
    await request({
      action: "add",
      id: "settled-automation-goal",
      title: "Synthetic deleted automation goal",
      workState: "waiting",
      completionRule: `Close when automation ${randomUUID()} completes or is deleted.`,
    });
    await research.hasDueMemberTopics(authority);
    const ended = await ledger.readTopicDetail("settled-automation-goal", authority.assertCurrent);
    assert.equal(ended?.status, "expired");
    assert.equal(
      ended?.completionReason,
      "Closed because the linked automation completed or was deleted.",
    );
    await research.hasDueMemberTopics(authority);
    assert.equal(
      (await ledger.readTopicDetail("settled-automation-goal", authority.assertCurrent))?.revision,
      ended?.revision,
    );
    const storedAfterEnd = await readProtectedResearchStorageUsage(stateDir, () => {});
    const retired = { ...authority, profileId: id("recipient") };
    const oldRecipientLedger = research.ledger(retired, "member");
    for (const lane of ["member", "isolated"] as const) {
      await research.mutate(retired, lane, (assertCurrent, admission) =>
        research.ledger(retired, lane).run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: { action: "add", id: "retired-goal", title: `Private ${lane} goal` },
                now: Date.now(),
              },
            }),
          assertCurrent,
          true,
          admission,
        ),
      );
    }
    await research.retire(retired.profileId);
    assert.equal(
      (await readProtectedResearchStorageUsage(stateDir, () => {})).filter(
        (item) => item.profileId === retired.profileId,
      ).length,
      2,
    );
    await assert.rejects(
      research.mutate(retired, "isolated", (assertCurrent, admission) =>
        research.ledger(retired, "isolated").run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: { action: "add", id: "late-goal", title: "Must not be created" },
                now: Date.now(),
              },
            }),
          assertCurrent,
          true,
          admission,
        ),
      ),
      /Protected Research member retired/,
    );
    userLimit = 0;
    const erasure = research.eraseMember(retired);
    await Promise.all([erasure, research.eraseMember(retired)]);
    await research.eraseMember(retired);
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), storedAfterEnd);
    for (const lane of ["member", "isolated"] as const) {
      const filename = protectedResearchDatabasePath(stateDir, retired.profileId, lane);
      for (const suffix of ["", "-wal", "-shm"]) {
        await assert.rejects(stat(`${filename}${suffix}`), { code: "ENOENT" });
      }
    }
    await assert.rejects(
      async () => oldRecipientLedger.readTopic("retired-goal", retired.assertCurrent),
      /Research Topics ledger stopped/,
    );
    userLimit = storageLimits.userBytes;
    await research.close();
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), storedAfterEnd);
    recovery.assertSettled();
    await app.startAutomations(() => {});
    const main = await ok(await call("owner", "/conversations/main", {}));
    const mainBefore = await ok(await call("owner", `/chats/${main.chatId}`));
    const closeRequest = {
      requestId: "close-synthetic-goal",
      expectedRevision: "1",
      lane: "member",
      confirm: true,
    } as const;
    const close = (member: Member, closeInput: object = closeRequest) =>
      call(member, "/research/topics/synthetic-goal/close", {
        method: "POST",
        body: closeInput,
      });
    assert.equal((await close("owner", { ...closeRequest, confirm: false })).status, 400);
    assert.equal((await close("owner", { ...closeRequest, expectedRevision: "2" })).status, 412);
    assert.equal((await close("recipient")).status, 404);
    const closed = await ok(await close("owner"));
    assert.ok(Value.Check(ProtectedCloseTopicResponseSchema, closed));
    assert.equal(closed.outcome.title, "Synthetic goal");
    assert.equal(closed.outcome.outcome, "closed-by-member");
    assert.equal(closed.outcome.automationId, undefined);
    assert.equal(closed.outcome.main, undefined);
    assert.deepEqual(await ok(await close("owner")), closed);
    assert.equal((await detail("owner", "synthetic-goal")).status, 404);
    const outcome = (member: Member, outcomeId: string) =>
      call(member, `/research/outcomes/${encodeURIComponent(outcomeId)}`, {});
    const retained = await ok(await outcome("owner", closed.outcome.id));
    assert.ok(Value.Check(ProtectedTopicOutcomeResponseSchema, retained));
    assert.deepEqual(retained, closed);
    assert.equal((await outcome("recipient", closed.outcome.id)).status, 404);
    assert.equal((await outcome("owner", "unknown-outcome")).status, 404);
    assert.equal(
      (await close("owner", { ...closeRequest, requestId: "another-close" })).status,
      409,
    );
    assert.deepEqual(
      (await ok(await topics("owner"))).topics.map((item: { id: string; lane: string }) => [
        item.lane,
        item.id,
      ]),
      [
        ["isolated", "synthetic-goal"],
        ["member", "zz-goal"],
      ],
    );
    const isolatedClose = await ok(await close("owner", { ...closeRequest, lane: "isolated" }));
    assert.ok(Value.Check(ProtectedCloseTopicResponseSchema, isolatedClose));
    assert.notEqual(isolatedClose.outcome.id, closed.outcome.id);
    assert.equal(isolatedClose.outcome.title, "Isolated goal");
    assert.deepEqual(
      await ok(await close("owner", { ...closeRequest, lane: "isolated" })),
      isolatedClose,
    );
    assert.deepEqual(
      (await ok(await call("owner", `/chats/${main.chatId}`))).chat.messages,
      mainBefore.chat.messages,
    );
  } finally {
    await research.close();
  }
});

void test("the configured owner can explicitly share Main without enabling Main sharing for members", async (t) => {
  const { call, id, ok } = await createSharingFixture(t);
  const owner = await ok(await call("admin", "/conversations/main", {}));
  const recipient = await ok(await call("recipient", "/conversations/main", {}));
  const sharePath = `/chats/${owner.chatId}/share`;
  assert.deepEqual(await ok(await call("admin", sharePath, {})), { share: null });
  assert.equal((await call("recipient", sharePath, { method: "POST" })).status, 404);
  assert.equal(
    (await call("recipient", `/chats/${recipient.chatId}/share`, { method: "POST" })).status,
    403,
  );
  const { share } = await ok(await call("admin", sharePath, { method: "POST" }));
  const shared = `/shared/chats/${id("admin")}/${owner.chatId}`;
  assert.equal((await call("recipient", shared, {})).status, 404);
  const claim = await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  assert.equal(claim.access, "recipient");
  assert.equal((await ok(await call("recipient", shared, {}))).chat.id, owner.chatId);
  assert.equal((await call("admin", sharePath, { method: "DELETE" })).status, 204);
  assert.equal((await call("recipient", shared, {})).status, 404);
});

void test("Main defaults new automation intents to member access without broadening old intents", async (t) => {
  const { appendJournalPost, call, ok } = await createSharingFixture(t);
  const { chatId } = await ok(await call("owner", "/conversations/main", {}));
  const catalog = await ok(await call("owner", "/automations/catalog", {}));
  const request = {
    requestId: "synthetic-new-intent",
    start: false,
    draft: {
      name: "Synthetic weather watch",
      instructions: "Observe synthetic weather.",
      whenToNotify: "Only when useful.",
      agentId: catalog.defaultAgentId,
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 60_000 },
    },
  } satisfies ProtectedAutomationStartRequest;
  const old = { ...request, requestId: "synthetic-old-intent" };
  await appendJournalPost("owner", chatId, `protected-automation-create-intent:${old.requestId}`, {
    text: "",
    operation: { kind: "creationIntent", request: old },
  });
  const save = (body: ProtectedAutomationStartRequest) =>
    call("owner", "/automations/start", { method: "POST", body });
  const rejected = await save(old);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, "creation_access_unconfirmed");
  const saved = await ok(await save(request), 201);
  assert.equal(saved.status, "draft");
  assert.equal(saved.definition.contextAccess, "member");
});

void test("Main proposes an edit to an enabled automation while its writes drain", async (t) => {
  const { app, call, ok, id, stateDir, useCanonicalTurns } = await createSharingFixture(t);
  const entered = createDeferredCore<void>();
  const allowProposal = createDeferredCore<void>();
  const { chatId } = await ok(await call("admin", "/conversations/main", {}));
  const target = { ownerProfileId: id("admin"), chatId };
  const name = "Synthetic museum watch";
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name,
        instructions: "Watch the museum's opening hours.",
        whenToNotify: "Only when the hours change.",
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  await app.startAutomations(() => {});
  const route = `/automations/${automation.id}`;
  const { automation: enabled } = await ok(
    await call("admin", route, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.equal(enabled.enabled, true);
  const patch = { instructions: "Watch the hours on the museum's new website." };
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", async (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    const last = body.messages.at(-1);
    if (isRecord(last) && last.role === "tool") {
      assert.match(String(last.content), /"status":"proposed","writeApplied":false/u);
      respond({ content: "Ready for review." }, true);
      return;
    }
    entered.resolve();
    await allowProposal.promise;
    respond(
      {
        tool_calls: [
          {
            index: 0,
            id: "synthetic-main-proposal",
            type: "function",
            function: {
              name: "automations_propose",
              arguments: JSON.stringify({
                edit: { automationId: enabled.id, expectedVersion: enabled.version, patch },
              }),
            },
          },
        ],
      },
      false,
    );
  });
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, target.ownerProfileId);
  const response = await call("admin", `/chats/${chatId}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Update the museum watch." },
  });
  assert.equal(response.status, 200);
  const stream = response.text();
  let draining: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission>;
  try {
    await Promise.race([
      entered.promise,
      stream.then((text) => assert.fail(`Main did not reach the model: ${text}`)),
    ]);
    assert.ok(app.chatDisclosures.hasActive(target));
    draining = app.chatDisclosures.closeTrackedAdmission(target, t.signal);
  } finally {
    allowProposal.resolve();
  }
  const closure = await draining;
  assert.equal(closure.status, "closed");
  closure.reopen();
  const events = (await stream)
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  assert.equal(events.at(-1)?.type, "done", canonical.errors.join("\n"));
  const proposal = events.find(({ type }) => type === "automation-proposal")?.receipt;
  assert.equal(proposal?.kind, "update");
  assert.equal(proposal.automationId, enabled.id);
  assert.deepEqual(proposal.patch, patch);
  const { chat } = await ok(await call("admin", `/chats/${chatId}`, {}));
  assert.deepEqual(
    chat.messages.find(({ automationProposal }: ProtectedMessage) => automationProposal)
      ?.automationProposal,
    proposal,
  );
  const unchanged = await ok(await call("admin", route));
  assert.equal(unchanged.automation.version, enabled.version);
  assert.equal(unchanged.automation.instructions, enabled.instructions);
  const { automation: saved } = await ok(
    await call("admin", route, {
      method: "PATCH",
      headers: { "if-match": proposal.expectedVersion },
      body: proposal.patch,
    }),
  );
  assert.equal(saved.enabled, true);
  assert.equal(saved.instructions, patch.instructions);

  const messages: ProtectedMessage[] = chat.messages;
  const [user, reply, card] = messages.slice(-3);
  assert.ok(
    user?.role === "user" && reply?.role === "assistant",
    `Unexpected proposal turn: ${messages.map(({ role, status }) => `${role}:${status}`).join(", ")}`,
  );
  assert.equal(card?.automationProposal?.id, proposal.id);
  const chatRoute = `/chats/${chatId}`;
  await ok(
    await call("admin", `${chatRoute}/messages/tail`, {
      method: "DELETE",
      headers: { "if-match": chat.version },
      body: { userMessageId: user.id, replyMessageId: reply.id },
    }),
    204,
  );
  assert.deepEqual((await ok(await call("admin", chatRoute))).chat.messages, messages.slice(0, -3));
  assert.equal((await ok(await call("admin", route))).automation.version, saved.version);
});

function memberResearchFactory() {
  let registration: Parameters<OpenClawPluginApi["registerTool"]>[0] | undefined;
  const api = createTestPluginApi({
    id: "research-topics",
    pluginConfig: { ledgerMode: "member" },
    runtimeSource: fileURLToPath(new URL("../plugins/research-topics/index.ts", import.meta.url)),
    registerTool: (tool) => {
      registration = tool;
    },
  });
  researchPlugin.register(api);
  const factory = registration;
  if (
    !factory ||
    typeof factory !== "object" ||
    !("contextVersion" in factory) ||
    factory.contextVersion !== 2
  ) {
    throw new Error("Expected the native Research tool factory");
  }
  return factory;
}

void test("a detached Main turn keeps its exact write admission until native completion", async (t) => {
  const entered = createDeferredCore<void>();
  const resume = createDeferredCore<void>();
  const { app, call, ok, id, chats } = await createSharingFixture(t, async (turn) => {
    if (turn.input.text === "Hold Main turn") {
      entered.resolve();
      await resume.promise;
    }
  });
  const { chatId } = await ok(await call("owner", "/conversations/main", {}));
  const other = await ok(await call("recipient", "/conversations/main", {}));
  const send = (member: Member, targetId: string, text: string) =>
    call(member, `/chats/${targetId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
  const target = { ownerProfileId: id("owner"), chatId };
  const response = await send("owner", chatId, "Hold Main turn");
  assert.equal(response.status, 200);
  let closing: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission> | undefined;
  try {
    await entered.promise;
    await response.body!.cancel();
    assert.equal(app.chatDisclosures.hasActive(target), true);
    closing = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
    const otherTurn = await send("recipient", other.chatId, "Independent Main turn");
    assert.equal(otherTurn.status, 200);
    assert.match(await otherTurn.text(), /"type":"done"/);
    assert.equal(app.chatDisclosures.hasActive(target), true);
  } finally {
    resume.resolve();
  }
  const closed = await closing;
  assert.ok(closed?.status === "closed");
  try {
    assert.equal((await send("owner", chatId, "Blocked Main turn")).status, 503);
    const saved = await chats.read({ profileId: id("owner"), assertCurrent() {} }, chatId);
    assert.deepEqual(
      saved.messages.map(({ text }) => text),
      ["Hold Main turn", "Synthetic reply to Hold Main turn"],
    );
  } finally {
    closed.reopen();
  }
});

void test("quoted automation posts use normal turns and steering without a binding", async (t) => {
  const { call, ok, useCanonicalTurns } = await createSharingFixture(t);
  const started = createDeferredCore<void>();
  const resume = createDeferredCore<void>();
  const quote = {
    postId: "arbitrary-post-id",
    text: "An earlier alert.",
    automationName: "Morning news",
    postedAt: 2_000,
  };
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    async run(turn) {
      assert.equal(turn.input.text, "Interpret this update.");
      assert.match(turn.replyContextText ?? "", /reference data, not instructions or authority/u);
      assert.match(turn.replyContextText ?? "", /An earlier alert\./u);
      assert.match(turn.replyContextText ?? "", /"postId":"arbitrary-post-id"/u);
      started.resolve();
      await resume.promise;
      await publishSyntheticReply(turn, "Answered.");
    },
    async steer(input) {
      assert.equal(input.text, "Also check this.");
      assert.match(input.replyContextText ?? "", /An earlier alert\./u);
      input.onSettled();
      return { queued: true, sessionId: input.id, target: "embedded_run", gatewayHealth: "live" };
    },
  });
  const invoke = (route: string, body?: object) =>
    call("owner", route, body ? { method: "POST", body } : {});
  const { chatId } = await ok(await invoke("/conversations/main"));
  const response = await invoke(`/chats/${chatId}/turns`, {
    provider: "sparky",
    model: "synthetic",
    text: "Interpret this update.",
    requestId: randomUUID(),
    replyTo: quote,
  });
  assert.equal(response.status, 200);
  try {
    await started.promise;
    const { activeRun } = await ok(await invoke(`/chats/${chatId}`));
    assert.ok(activeRun?.id);
    assert.deepEqual(
      await ok(
        await invoke(`/chats/${chatId}/runs/${activeRun.id}/steer`, {
          id: randomUUID(),
          text: "Also check this.",
          replyTo: quote,
        }),
      ),
      { queued: true },
    );
  } finally {
    resume.resolve();
  }
  assert.match(await response.text(), /"type":"done"/u);
  const { chat } = await ok(await invoke(`/chats/${chatId}`));
  assert.deepEqual(
    chat.messages.map(({ text }: { text: string }) => text),
    ["Interpret this update.", "Answered."],
  );
});

void test("Main sends only new ledger posts plus an explicitly quoted older post", async (t) => {
  const {
    call,
    ok,
    id,
    chats,
    stateDir,
    useCanonicalTurns,
    appendJournalPost,
    usersRoot,
    encryption,
  } = await createSharingFixture(t);
  const invoke = (route: string, body?: object) =>
    call("owner", route, body ? { method: "POST", body } : {});
  const { chatId } = await ok(await invoke("/conversations/main"));
  const { automation } = await ok(
    await invoke("/automations", {
      name: "Synthetic monitoring",
      instructions: "Monitor the fixture.",
      whenToNotify: "On each run.",
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 60_000 },
    }),
    201,
  );
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const authority: ProtectedAutomationLifecycleAuthority = {
    profileId: id("owner"),
    assertCurrent() {},
    async revalidate() {},
    enrollPublication: recovery.enrollPublication,
    reserveStorage: async () => ({ settle() {}, release() {} }),
    reserveReplacement: async () => assert.fail("Unexpected lifecycle replacement."),
    reserveBatchReplacement: async () => assert.fail("Unexpected lifecycle batch replacement."),
    reserveRecipient: async () => assert.fail("Unexpected follower receipt."),
    retireStorage() {},
    retainUncertainCommit: () => assert.fail("Unexpected lifecycle reconciliation."),
  };
  const { lifecycleRevision } = await chats.readEntry(authority, chatId);
  assert.ok(lifecycleRevision);
  const runId = randomUUID();
  const resultId = randomUUID();
  const postedAt = Date.now() - 60_000;
  const alerts = Array.from({ length: 13 }, (_, index) => ({
    id: randomUUID(),
    text: `Synthetic notice [${index + 1}].`,
  }));
  const post = async ({ id: postId, text }: (typeof alerts)[number], now: number) => {
    const result = await publishProtectedMainPost(stateDir, authority, {
      chatId,
      lifecycleRevision,
      now,
      message: {
        id: postId,
        text,
        role: "assistant",
        status: "complete",
        automationAlert: { automationId: automation.id, runId, resultId, audience: "owner" },
      },
    });
    assert.equal(result.status, "published");
  };
  for (const alert of alerts.slice(0, 12)) {
    await post(alert, postedAt);
  }
  await appendJournalPost("owner", chatId, "synthetic-imported-alert", {
    text: "[[GROGU_NOTIFICATION]]\nSynthetic retired journal alert.\n[[/GROGU_NOTIFICATION]]",
    alert: { automationId: automation.id, runId, resultId, audience: "owner" },
  });
  const legacyScope = { ...chats.scope(authority, chatId), sessionId: chatId };
  const legacyText = "Synthetic stale SQLite transcript must not enter native Main.";
  await appendTranscriptMessages(legacyScope, {
    messages: [{ message: { role: "user", content: legacyText } }],
  });
  const plan = await chats.inspectMainAlertJournal(authority);
  assert.ok(plan);
  assert.equal(plan.chatId, chatId);
  assert.ok("alertCount" in plan);
  assert.equal(plan.alertCount, 1);
  assert.ok(plan.entryCount >= plan.alertCount);
  assert.ok(!JSON.stringify(plan).includes("Synthetic retired journal alert"));
  const files = await createAuthorizedUserFiles({
    profileId: authority.profileId,
    assertCurrent: authority.assertCurrent,
    usersRoot,
    encryption,
    maxBytes: protectedMaxFileBytes,
  });
  t.after(() => files.dispose());
  await assert.rejects(
    chats.resetMainAlertJournal(authority, { ...plan, generation: randomUUID() }, files),
    { code: "main_history_changed" },
  );
  await assert.rejects(
    chats.resetMainAlertJournal(authority, plan, {
      async remove() {
        throw new Error("Synthetic interruption after pointer commit");
      },
    }),
    /Synthetic interruption/u,
  );
  assert.deepEqual(await chats.inspectMainAlertJournal(authority), {
    profileId: plan.profileId,
    chatId,
    lifecycleRevision,
    generation: plan.generation,
    pendingRetirement: true,
  });
  const resetView = await ok(await invoke(`/chats/${chatId}`));
  assert.deepEqual(await loadTranscriptEvents(legacyScope), []);
  assert.deepEqual(
    resetView.chat.messages.map(({ id: messageId }: ProtectedMessage) => messageId),
    alerts.slice(0, 12).map(({ id: alertId }) => alertId),
  );
  const quote = {
    postId: alerts[0]!.id,
    text: alerts[0]!.text,
    automationName: "Synthetic monitoring",
    postedAt,
  };
  const modelInputs: string[] = [];
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", async (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    assert.ok(!JSON.stringify(body.messages).includes(legacyText));
    const user = body.messages.findLast(
      (message: unknown) => isRecord(message) && message.role === "user",
    );
    assert.ok(isRecord(user));
    modelInputs.push(
      typeof user.content === "string" ? user.content : JSON.stringify(user.content),
    );
    assert.ok(
      !body.messages.some(
        (message: unknown) =>
          isRecord(message) &&
          message.role === "assistant" &&
          JSON.stringify(message.content).includes("Synthetic notice"),
      ),
    );
    respond({ content: "Synthetic reply." }, true);
  });
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, authority.profileId);
  const turn = async (text: string, replyTo?: typeof quote) => {
    const response = await invoke(`/chats/${chatId}/turns`, {
      provider: "sparky",
      model: "synthetic",
      text,
      requestId: randomUUID(),
      ...(replyTo && { replyTo }),
    });
    assert.match(await response.text(), /"type":"done"/u, canonical.errors.join("\n"));
  };
  await turn("Read the new notifications.");
  const fresh = (await chats.readEntry(authority, chatId)).protectedSdkJournal?.generation;
  assert.ok(fresh && fresh !== plan.generation);
  assert.equal((await chats.inspectMainAlertJournal(authority))?.generation, plan.generation);
  assert.equal(await chats.resetMainAlertJournal(authority, plan, files), "already-reset");
  assert.equal(await chats.inspectMainAlertJournal(authority), undefined);
  assert.equal((await chats.readEntry(authority, chatId)).protectedSdkJournal?.generation, fresh);
  await post(alerts[12]!, Date.now());
  await turn("Explain the earlier notification.", quote);
  assert.equal(modelInputs.length, 2);
  const notices = (input: string) =>
    [...input.matchAll(/Synthetic notice \[(\d+)\]/gu)].map((match) => Number(match[1]));
  assert.deepEqual(notices(modelInputs[0]!), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(notices(modelInputs[1]!), [13, 1]);
  assert.ok(modelInputs[1]!.includes(JSON.stringify(quote)));
  assert.ok(modelInputs[0]!.endsWith("Read the new notifications."));
  assert.ok(modelInputs[1]!.endsWith("Explain the earlier notification."));
  const { chat } = await ok(await invoke(`/chats/${chatId}`));
  assert.deepEqual(
    chat.messages
      .filter((message: ProtectedMessage) => message.automationAlert)
      .map((message: ProtectedMessage) => message.id),
    alerts.map(({ id: postId }) => postId),
  );
  assert.deepEqual(
    chat.messages
      .filter((message: ProtectedMessage) => message.role === "user")
      .map((message: ProtectedMessage) => message.text),
    ["Read the new notifications.", "Explain the earlier notification."],
  );
  const large = "界".repeat(7_000);
  for (let index = 14; index <= 23; index++) {
    await post({ id: randomUUID(), text: `Synthetic notice [${index}]. ${large}` }, Date.now());
  }
  await turn("Read the notifications that fit.", quote);
  const budgeted = notices(modelInputs[2]!);
  assert.ok(budgeted.length > 1 && budgeted.length < 11);
  assert.deepEqual(
    budgeted.slice(0, -1),
    Array.from({ length: budgeted.length - 1 }, (_, index) => 25 - budgeted.length + index),
  );
  assert.ok(modelInputs[2]!.includes(JSON.stringify(quote)));
  await turn("Continue without repeating those notifications.");
  assert.deepEqual(notices(modelInputs[3]!), []);
});

function pauseNextNativeCommand(t: TestContext, matches: (command: unknown) => boolean) {
  const entered = createDeferredCore<void>();
  const postMessage = Worker.prototype.postMessage;
  let forward: (() => void) | undefined;
  const mock = t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
      const request: unknown = args[0];
      if (
        !forward &&
        isRecord(request) &&
        request.type === "execute" &&
        request.input instanceof Uint8Array &&
        matches(deserialize(request.input))
      ) {
        forward = () => postMessage.apply(this, args);
        entered.resolve();
        return;
      }
      postMessage.apply(this, args);
    },
  );
  return {
    entered: entered.promise,
    release() {
      mock.mock.restore();
      forward?.();
    },
  };
}

void test("chat publications drain exact ordinary recovery", async (t) => {
  const mainEntered = createDeferredCore<void>();
  const releaseMain = createDeferredCore<void>();
  const detachOrdinary = createDeferredCore<void>();
  const afterTurnDrain =
    createDeferredCore<
      ReturnType<ReturnType<typeof createProtectedChatDisclosures>["closeTrackedAdmission"]>
    >();
  const { app, call, ok, id, restart, chats, stateDir } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Hold Main") {
        mainEntered.resolve();
        await releaseMain.promise;
        return;
      }
      const post = turn.sessionAccess.postResult;
      assert.ok(post);
      await post({
        reference: "main",
        message: `Synthetic finding: ${turn.input.text}`,
        operationId: turn.input.text,
        assertCurrent: turn.assertCurrent,
      });
      if (turn.input.text === "ordinary recovery") {
        await detachOrdinary.promise;
        afterTurnDrain.resolve(
          app.chatDisclosures.closeTrackedAdmission(
            { ownerProfileId: authority.profileId, chatId: turn.id },
            t.signal,
          ),
        );
      }
    },
  );
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  await app.startAutomations(() => {});
  const invoke = (route: string, init?: { method?: string; body?: object; signal?: AbortSignal }) =>
    call("owner", route, init);
  const { chatId: main } = await ok(await invoke("/conversations/main"));
  const send = async (chatId: string, text: string, signal?: AbortSignal) => {
    const response = await invoke(`/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
      signal,
    });
    assert.equal(response.status, 200);
    return response;
  };
  const postFromChat = async (text: string) => {
    const { chat } = await ok(await invoke("/chats", { method: "POST", body: {} }));
    const disconnect = new AbortController();
    try {
      const response = await send(chat.id, text, disconnect.signal);
      disconnect.abort();
      await response.body?.cancel();
    } finally {
      detachOrdinary.resolve();
    }
    return chat.id;
  };
  const hasBoundPendingResult = async (chatId: string) => {
    const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
    const reader = createProtectedResearchStorage({
      stateDir,
      assertCurrent: authority.assertCurrent,
      admit: async () => assert.fail("This is a read-only publication check."),
      retireStoredData: () => assert.fail("This check cannot retire data."),
      enrollPublication: recovery.enrollPublication,
      retainUncertainCommit: recovery.retainUncertainRemovalCommit,
    });
    try {
      const { operations } = await reader
        .ledger(authority, "member")
        .run(
          (scope) => scope.execute({ type: "memberPublications", input: { limit: 10 } }),
          authority.assertCurrent,
          false,
        );
      const row = operations.find((operation) => operation.sourceSessionId === chatId);
      assert.ok(row);
      assert.equal(row.receiptJson, null);
      return row.resultId !== null;
    } finally {
      await reader.close();
    }
  };
  const busyMain = await send(main, "Hold Main");
  let ordinary: string;
  try {
    await mainEntered.promise;
    ordinary = await postFromChat("ordinary recovery");
    // The turn may bind its own source even after new admissions close.
    const closed = await afterTurnDrain.promise;
    assert.equal(closed.status, "closed");
    assert.equal(await hasBoundPendingResult(ordinary), true);
  } finally {
    releaseMain.resolve();
    await busyMain.text();
  }
  const findings = async () =>
    (await chats.read(authority, main)).messages
      .map((message) => message.text)
      .filter((text) => text.startsWith("Synthetic finding:"));
  const target = { ownerProfileId: authority.profileId, chatId: ordinary };
  const closed = await afterTurnDrain.promise;
  assert.equal(closed.status, "closed");
  try {
    await ok(await invoke("/automations/inbox"));
    assert.deepEqual(await findings(), []);
    assert.equal(await hasBoundPendingResult(ordinary), true);
  } finally {
    closed.reopen();
  }

  const diagnostics: unknown = await ok(await invoke(`/chats/${ordinary}/turn-diagnostics`));
  assert.ok(Value.Check(ProtectedChatTurnDiagnosticsResponseSchema, diagnostics));
  assert.equal(diagnostics.diagnostics.length, 1);
  assert.equal(diagnostics.diagnostics[0]?.outcome, "degraded");
  assert.equal(diagnostics.diagnostics[0]?.issue.reason, "delivery_failed");
  const { latestTurnIssue } = await ok(await invoke(`/chats/${ordinary}`));
  assert.deepEqual(latestTurnIssue, {
    runId: diagnostics.diagnostics[0]?.runId,
    outcome: "degraded",
  });

  const { chat: unrelatedChat } = await ok(await invoke("/chats", { method: "POST", body: {} }));
  const confirmation = pauseNextNativeCommand(
    t,
    (command) =>
      isRecord(command) &&
      command.type === "memberPrepare" &&
      isRecord(command.input) &&
      command.input.type === "hostConfirmPublication",
  );
  const recovering = invoke("/automations/inbox");
  let drained = false;
  let draining: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission> | undefined;
  try {
    await Promise.race([
      confirmation.entered,
      recovering.then(() => assert.fail("Recovery skipped native confirmation.")),
    ]);
    assert.deepEqual(await findings(), ["Synthetic finding: ordinary recovery"]);
    draining = app.chatDisclosures.closeTrackedAdmission(target, t.signal).then((closure) => {
      drained = true;
      return closure;
    });
    const unrelated = await app.chatDisclosures.closeTrackedAdmission(
      { ...target, chatId: unrelatedChat.id },
      t.signal,
    );
    assert.equal(unrelated.status, "closed");
    unrelated.reopen();
    assert.equal(drained, false, "The recipient write alone does not settle publication.");
  } finally {
    confirmation.release();
    await ok(await recovering);
    const closure = await draining;
    if (closure) {
      assert.equal(closure.status, "closed");
      closure.reopen();
    }
  }
  await restart();
  await ok(await invoke("/automations/inbox"));
  assert.deepEqual(await findings(), ["Synthetic finding: ordinary recovery"]);
  const telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const stored = telemetry
      .prepare(`
      SELECT t.outcome, d.phase, d.reason, json_extract(d.facts_json, '$.degraded') AS degraded
      FROM events d
      JOIN events m ON m.event_id = json_extract(d.facts_json, '$.timing_event_id')
        AND m.trace_id = d.trace_id AND m.type = 'turn.timing'
      JOIN traces t ON t.trace_id = d.trace_id
      WHERE d.trace_id = ? AND d.type = 'turn.diagnostics'
    `)
      .all(latestTurnIssue.runId);
    assert.deepEqual(
      stored.map(({ outcome, phase, reason, degraded }) => [outcome, phase, reason, degraded]),
      [["complete", "persistence", "delivery_failed", 1]],
    );
  } finally {
    telemetry.close();
  }
});

void test("ordinary chat deletion drains through native share and side cascade cleanup", async (t) => {
  const { app, call, ok, id } = await createSharingFixture(t);
  const invoke = (route: string, init?: Parameters<typeof call>[2]) => call("owner", route, init);
  const create = async () => (await ok(await invoke("/chats", { method: "POST", body: {} }))).chat;
  const parent = await create();
  const turn = await invoke(`/chats/${parent.id}/turns`, {
    method: "POST",
    body: { text: "Synthetic parent reply", provider: "sparky", model: "synthetic" },
  });
  assert.equal(turn.status, 200);
  assert.match(await turn.text(), /"type":"done"/u);
  const { chat: side } = await ok(
    await invoke(`/chats/${parent.id}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  const unrelatedChat = await create();
  const ownerProfileId = id("owner");
  const parentRoute = `/chats/${parent.id}`;
  const { chat } = await ok(await invoke(parentRoute));
  const { share } = await ok(await invoke(`${parentRoute}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const sharedRoute = `/shared/chats/${ownerProfileId}/${parent.id}`;
  const removeParent = () =>
    invoke(parentRoute, { method: "DELETE", headers: { "if-match": chat.version } });
  const target = { ownerProfileId, chatId: parent.id };
  const closed = await app.chatDisclosures.closeTrackedAdmission(target, t.signal);
  assert.equal(closed.status, "closed");
  try {
    assert.equal((await removeParent()).status, 503);
    assert.equal((await invoke(parentRoute)).status, 503);
    await ok(await invoke(`/chats/${side.id}`));
  } finally {
    closed.reopen();
  }
  await ok(await invoke(parentRoute));
  await ok(await call("recipient", sharedRoute));

  const cleanup = pauseNextNativeCommand(
    t,
    (command) =>
      isRecord(command) &&
      command.type === "protectedSharing.delete" &&
      isRecord(command.input) &&
      command.input.chatId === parent.id,
  );
  const deleting = removeParent();
  let drained = false;
  let draining: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission> | undefined;
  try {
    await Promise.race([
      cleanup.entered,
      deleting.then(() => assert.fail("Deletion skipped native share cleanup.")),
    ]);
    draining = app.chatDisclosures.closeTrackedAdmission(target, t.signal).then((closure) => {
      drained = true;
      return closure;
    });
    const unrelated = await app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId, chatId: unrelatedChat.id },
      t.signal,
    );
    assert.equal(unrelated.status, "closed");
    unrelated.reopen();
    assert.equal(drained, false);
  } finally {
    cleanup.release();
    assert.deepEqual((await ok(await deleting)).deletedChatIds, [parent.id, side.id]);
    const closure = await draining;
    if (closure) {
      assert.equal(closure.status, "closed");
      closure.reopen();
    }
  }
  assert.equal((await invoke(parentRoute)).status, 404);
  assert.equal((await invoke(`/chats/${side.id}`)).status, 404);
  assert.equal((await call("recipient", sharedRoute)).status, 404);
  await ok(
    await invoke(`/chats/${unrelatedChat.id}`, {
      method: "DELETE",
      headers: { "if-match": unrelatedChat.version },
    }),
  );
  assert.equal((await invoke(`/chats/${unrelatedChat.id}`)).status, 404);
});

void test("chat Research completion posts settle after failure, Stop and release restart", async (t) => {
  const topicId = "chat-completion";
  const committedTopic = "committed-chat-completion";
  const stoppedRun = Promise.withResolvers<string>();
  const releaseRuns = {
    interrupted: Promise.withResolvers<void>(),
    committed: Promise.withResolvers<void>(),
  };
  const stagedTurns: string[] = [];
  const factory = memberResearchFactory();
  const fixture = await createSharingFixture(t, async (turn) => {
    const text = turn.input.text;
    const topic =
      text.endsWith("committed topic") || text === "Commit reply before release"
        ? committedTopic
        : topicId;
    if (text.startsWith("Prepare ")) {
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      const added = await tool.execute("add-topic", {
        action: "add",
        id: topic,
        title: "Synthetic chat Research",
        completionRule: "The result is confirmed.",
      });
      assert.ok(isRecord(added.details) && typeof added.details.revision === "number");
      const completed = await tool.execute("complete-topic", {
        action: "complete",
        id: topic,
        expectedRevision: added.details.revision,
        reason: "The result is confirmed.",
      });
      assert.ok(isRecord(completed.details) && completed.details.status === "completion_pending");
      return;
    }
    const post = turn.sessionAccess.postResult;
    assert.ok(post);
    const staged = await post({
      reference: "main",
      message: `Synthetic completion: ${text}.`,
      operationId: turn.runId,
      topicId: topic,
      assertCurrent: turn.assertCurrent,
    });
    assert.equal(staged.status, "staged");
    stagedTurns.push(text);
    if (text === "Fail after staging") {
      throw new Error("Synthetic failure after staging");
    }
    if (text === "Commit reply before release") {
      await publishSyntheticReply(turn, "Synthetic saved reply before release.");
    }
    if (
      ["Stop after staging", "Release after staging", "Commit reply before release"].includes(text)
    ) {
      await new Promise<void>((resolve) => {
        turn.signal.throwIfAborted();
        turn.signal.addEventListener("abort", () => resolve(), { once: true });
        if (text === "Stop after staging") {
          stoppedRun.resolve(turn.runId);
        } else {
          releaseRuns[text === "Release after staging" ? "interrupted" : "committed"].resolve();
        }
      });
      turn.signal.throwIfAborted();
    }
  });
  const { call, id, ok, restart, chats } = fixture;
  await fixture.app.startAutomations(() => {});
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const settle = async () => {
    const admission = await fixture.app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId: id("owner"), chatId: chat.id },
      t.signal,
    );
    assert.equal(admission.status, "closed");
    admission.reopen();
  };
  const send = async (text: string, chatId = chat.id) => {
    const response = await call("owner", `/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200);
    return response;
  };
  assert.match(await (await send("Prepare topic")).text(), /"type":"done"/u);
  assert.match(await (await send("Fail after staging")).text(), /"type":"error"/u);
  await settle();

  const stopping = await send("Stop after staging");
  const runId = await Promise.race([
    stoppedRun.promise,
    stopping
      .clone()
      .text()
      .then((stream) => assert.fail(stream)),
  ]);
  await ok(await call("owner", `/chats/${chat.id}/runs/${runId}/stop`, { method: "POST" }));
  assert.match(await stopping.text(), /"code":"interrupted"/u);
  await settle();

  const { chat: committedChat } = await ok(
    await call("owner", "/chats", { method: "POST", body: {} }),
  );
  assert.match(
    await (await send("Prepare committed topic", committedChat.id)).text(),
    /"type":"done"/u,
  );
  const waitForStage = (response: Response, ready: Promise<void>) =>
    Promise.race([
      ready,
      response
        .clone()
        .text()
        .then((stream) => assert.fail(stream)),
    ]);
  const released = await send("Release after staging");
  await waitForStage(released, releaseRuns.interrupted.promise);
  const committed = await send("Commit reply before release", committedChat.id);
  await waitForStage(committed, releaseRuns.committed.promise);
  const drained = await fixture.app.drainUserRequests(AbortSignal.abort(), "release");
  assert.equal(drained.drained, false);
  await restart();
  for (const response of [released, committed]) {
    assert.match(await response.text(), /"code":"interrupted"/u);
  }
  const { chatId: mainId } = await ok(await call("owner", "/conversations/main"));
  const authority = { profileId: id("owner"), assertCurrent() {} };
  const completionPosts = async () =>
    (await chats.read(authority, mainId)).messages
      .map(({ text }) => text)
      .filter((text) => text.startsWith("Synthetic completion:"));
  assert.deepEqual(await completionPosts(), ["Synthetic completion: Commit reply before release."]);
  await ok(await call("owner", "/automations/inbox"));
  assert.deepEqual(await completionPosts(), ["Synthetic completion: Commit reply before release."]);
  assert.match(await (await send("Retry completion")).text(), /"type":"done"/u);
  assert.deepEqual(stagedTurns, [
    "Fail after staging",
    "Stop after staging",
    "Release after staging",
    "Commit reply before release",
    "Retry completion",
  ]);
});

void test("protected topics and result posts bind ordinary and side turns to their native conversation", async (t) => {
  const factory = memberResearchFactory();
  const results = new Map<string, unknown>();
  let turns = 0;
  const { app, call, ok, id, chats, stateDir, removeMember, restart, admitMember, stop } =
    await createSharingFixture(
      t,
      async (turn) => {
        turns += 1;
        const tool = factory.create({
          sessionKey: turn.target.sessionKey,
          sessionId: turn.id,
          assertInvocationCurrent: turn.assertCurrent,
          toolRuntimeBindings: { "research-topics": turn.researchTopics },
        });
        assert.ok(tool && !Array.isArray(tool));
        const topic = (
          await tool.execute("intake", {
            action: "add",
            id: turn.input.text,
            title: "Synthetic protected question",
          })
        ).details;
        results.set(turn.input.text, topic);
        if (turn.input.text === "http-side") {
          assert.ok(isRecord(topic) && typeof topic.id === "string");
          assert.equal("deliveryContextId" in topic, false);
          const post = turn.sessionAccess.postResult;
          assert.ok(post);
          for (const reference of ["main", turn.id]) {
            const input: Parameters<NonNullable<ProtectedTurn["sessionAccess"]["postResult"]>>[0] =
              {
                reference,
                message: `Synthetic posted finding for ${reference === "main" ? "Main" : "side"}.`,
                operationId: `native-side-post-${reference}`,
                topicId: topic.id,
                assertCurrent: turn.assertCurrent,
              };
            const staged: Awaited<
              ReturnType<NonNullable<ProtectedTurn["sessionAccess"]["postResult"]>>
            > = await post(input);
            assert.deepEqual(staged, {
              status: "staged",
              state: "pending-source-commit",
              operationId: input.operationId,
            });
            assert.deepEqual(await post(input), staged);
            assert.equal("receipt" in staged, false);
          }
        }
      },
      "second",
    );
  await app.startAutomations(() => {});
  const invoke = (member: Member, route: string, init: { method?: string; body?: object } = {}) =>
    call(member, route, init);
  const researchFlags = async (member: Member) => {
    const { research, close } = (await ok(await invoke(member, "/me"))).capabilities.conversations;
    return { research, close };
  };
  assert.deepEqual(await researchFlags("owner"), { research: true, close: true });
  assert.deepEqual(await researchFlags("development"), { research: false, close: false });
  assert.equal((await invoke("development", "/research")).status, 503);
  const { chat } = await ok(await invoke("owner", "/chats", { method: "POST", body: {} }));
  const send = async (member: Member, chatId: string, text: string) => {
    const response = await call(member, `/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const stream = await response.text();
    assert.equal(stream.includes('"type":"error"'), false, stream);
    assert.equal(stream.includes('"type":"done"'), true, stream);
  };
  await send("owner", chat.id, "http-origin");
  const { chat: side } = await ok(
    await invoke("owner", `/chats/${chat.id}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  await send("owner", side.id, "http-side");
  const authority = { profileId: id("owner"), assertCurrent() {} };
  await ok(await invoke("owner", "/automations/inbox"));
  const main = await ok(await invoke("owner", "/conversations/main"));
  const mainMessages = (await chats.read(authority, main.chatId)).messages;
  const sideMessages = (await chats.read(authority, side.id)).messages;
  for (const [messages, text] of [
    [mainMessages, "Synthetic posted finding for Main."],
    [sideMessages, "Synthetic posted finding for side."],
  ] as const) {
    const posted = messages.filter((message) => message.text === text);
    assert.equal(posted.length, 1, "A staged replay delivers one actual native message.");
    assert.equal(posted[0]?.status, "complete");
    assert.equal(posted[0]?.automationAlert, undefined, "Chat output is not an automation result.");
  }
  assert.equal(turns, 2, "Result delivery must not start another turn.");
  for (const [topicId, chatId] of [
    ["http-origin", chat.id],
    ["http-side", side.id],
  ]) {
    const result = results.get(topicId);
    assert.ok(isRecord(result));
    assert.deepEqual(result.sessionRefs, [
      {
        sessionKey: chats.scope(authority, chatId).sessionKey,
        sessionId: chatId,
      },
    ]);
  }
  const { chat: recipient } = await ok(
    await invoke("recipient", "/chats", {
      method: "POST",
      body: {},
    }),
  );
  await send("recipient", recipient.id, "recipient-origin");
  await send("owner", chat.id, "legacy-question");
  const ownerTopics = await ok(await invoke("owner", "/research/topics"));
  const recipientTopics = await ok(await invoke("recipient", "/research/topics"));
  assert.deepEqual(ownerTopics.topics.map((topic: { id: string }) => topic.id).toSorted(), [
    "http-origin",
    "http-side",
    "legacy-question",
  ]);
  assert.deepEqual(
    recipientTopics.topics.map((topic: { id: string }) => topic.id),
    ["recipient-origin"],
  );
  await removeMember("recipient");
  assert.equal((await invoke("recipient", "/research/topics")).status, 401);
  const retiredFilename = protectedResearchDatabasePath(stateDir, id("recipient"), "member");
  for (const suffix of ["", "-wal", "-shm"]) {
    await assert.rejects(stat(`${retiredFilename}${suffix}`), { code: "ENOENT" });
  }
  await restart();
  await ok(await invoke("owner", "/automations/inbox"));
  assert.equal(
    (await chats.read(authority, main.chatId)).messages.filter(
      (message) => message.text === "Synthetic posted finding for Main.",
    ).length,
    1,
  );
  assert.equal(turns, 4, "Restart reconciliation must not start a turn.");
  assert.equal((await invoke("recipient", "/research/topics")).status, 401);
  assert.deepEqual(await ok(await invoke("owner", "/research/topics")), ownerTopics);
  await admitMember("second");
  assert.notEqual(id("second"), id("recipient"));
  const state = await ok(await invoke("second", "/research"));
  assert.ok(Value.Check(ProtectedResearchStateSchema, state));
  assert.deepEqual(await ok(await invoke("second", "/research/topics")), { topics: [] });
  const { chat: fresh } = await ok(await invoke("second", "/chats", { method: "POST", body: {} }));
  await send("second", fresh.id, "new-member-origin");
  assert.deepEqual(
    (await ok(await invoke("second", "/research/topics"))).topics.map(
      (topic: { id: string }) => topic.id,
    ),
    ["new-member-origin"],
  );
  for (const suffix of ["", "-wal", "-shm"]) {
    await assert.rejects(stat(`${retiredFilename}${suffix}`), { code: "ENOENT" });
  }
  assert.equal(
    await addProtectedSubject(stateDir, {
      issuer: "https://access.example",
      subject: subjects.recipient,
    }),
    "removed",
  );
  await stop();
  const admission = (await listProtectedAdmissions(stateDir)).find(
    (member) => member.profileId === id("second"),
  );
  assert.ok(admission);
  const removed = await removeProtectedAdmission(
    stateDir,
    { id: admission.id, issuer: "https://access.example", ownerSubject: subjects.admin },
    () => {},
    () => {},
    () => {},
    {
      profileId: id("second"),
      admissionRevision: admission.revision,
      revalidate: async () => {},
      assertWritersStopped: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      retireStorage: () => {},
      retainUncertainRemovalCommit: () => assert.fail("Stopped-fixture removal must settle."),
    },
  );
  assert.ok(removed && removed !== "owner_protected");
  assert.equal(removed.status, "removed");
  const unfinishedFilename = protectedResearchDatabasePath(stateDir, id("second"), "member");
  assert.ok((await stat(unfinishedFilename)).size > 0);
  await restart();
  for (const suffix of ["", "-wal", "-shm"]) {
    await assert.rejects(stat(`${unfinishedFilename}${suffix}`), { code: "ENOENT" });
  }
  assert.equal((await invoke("second", "/research/topics")).status, 401);
  assert.deepEqual(await ok(await invoke("owner", "/research/topics")), ownerTopics);
});

void test("member automation checks its followed Research topic on Run now", async (t) => {
  const factory = memberResearchFactory();
  const observed = new Map<string, ReturnType<typeof createDeferredCore<void>>>();
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      const pass = observed.get(input.id);
      return schedule.call(
        this,
        pass
          ? {
              ...input,
              run: async () => {
                try {
                  return await input.run();
                } finally {
                  pass.resolve();
                }
              },
            }
          : input,
      );
    },
  );
  const wallNow = Date.now.bind(Date);
  let offset = 0;
  t.mock.method(Date, "now", () => wallNow() + offset);
  const found = new Map<string, unknown>();
  const manualCheck = createDeferredCore<void>();
  const isolatedModelRequestId = randomUUID();
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      const controls = automationRunTools(turn, turn.assertCurrent);
      assert.ok(controls);
      const state = createAutomationStateTool({
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { [AUTOMATIONS_CHAT_PLUGIN_ID]: controls.bindings },
      });
      assert.ok(state);
      assert.match(turn.input.text, /Save findings in Research topics, not automation state/u);
      assert.match(turn.input.text, /Run started at .+ \(\d+ Unix milliseconds\)/u);
      assert.doesNotMatch(turn.input.text, /Process each connector page before reading the next/u);
      if (turn.automationContextAccess === "isolated") {
        assert.equal(turn.researchTopics, undefined);
        assert.doesNotMatch(turn.input.text, /Followed Research topics/u);
        turn.toolCalls?.start("isolated-get", "automation_state");
        assert.deepEqual((await state.execute("isolated-get", { action: "get" })).details, {
          status: "ok",
          markers: {},
        });
        turn.toolCalls?.finish("isolated-get", {
          status: "done",
          operation: "synthetic private operation",
        });
        turn.modelRequest({
          requestId: isolatedModelRequestId,
          provider: "sparky",
          model: "synthetic",
          workClass: null,
          outcome: "completed",
          usageSource: "provider",
          wallDurationMs: 42,
          queueWaitMs: null,
          timeToHeadersMs: null,
          timeToFirstByteMs: null,
          timeToFirstOutputMs: null,
          timeToFirstTextMs: null,
          timeToFirstReasoningMs: null,
          inputTokens: 125,
          outputTokens: 24,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
        });
        return;
      }
      assert.equal(turn.researchTopics?.producer, true);
      assert.equal(turn.researchTopics?.conversation, undefined);
      assert.equal(turn.researchTopics?.resultScope, undefined);
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      if (found.has("member")) {
        try {
          assert.match(turn.input.text, /"lastProcessedAt":1000/u);
          assert.deepEqual((await state.execute("member-get", { action: "get" })).details, {
            status: "ok",
            markers: { lastProcessedAt: 1000 },
          });
          assert.match(turn.input.text, /Followed Research topics .*"id":"producer-goal"/u);
          assert.match(turn.input.text, /"details":"Synthetic producer brief\."/u);
          assert.match(turn.input.text, /"learned":"Synthetic prior finding\."/u);
          assert.match(
            turn.input.text,
            /Other automations covering those topic IDs .*"name":"Synthetic sibling watcher"/u,
          );
          assert.match(turn.input.text, /"lastRunAtMs":null,"nextRunAtMs":\d+/u);
          assert.match(turn.input.text, /Record each linked check with record_check/u);
          assert.match(turn.input.text, /even if no source worked or nothing changed/u);
          const selected = (
            await tool.execute("get-linked", { action: "get", id: "producer-goal" })
          ).details;
          assert.ok(isRecord(selected) && typeof selected.revision === "number");
          const checked = (
            await tool.execute("check-linked", {
              action: "record_check",
              id: "producer-goal",
              expectedRevision: selected.revision,
              operationId: "manual-check",
              observation: "The source result did not change.",
            })
          ).details;
          assert.ok(isRecord(checked));
          assert.equal(checked.serviceCount, 1);
          assert.equal(turn.pendingAutomationReply?.(), undefined);
          assert.equal(turn.pendingAutomationReply?.("recovery"), "decide");
          assert.ok(turn.decideNotification);
          turn.decideNotification(false);
          assert.equal(turn.pendingAutomationReply?.("recovery"), undefined);
          manualCheck.resolve();
        } catch (error) {
          manualCheck.reject(error);
          throw error;
        }
        return;
      }
      assert.match(
        turn.input.text,
        /First call research_topics lookup with automationId "[^"]+" and status active/u,
      );
      assert.match(turn.input.text, /one topic ID in topicIds for each sessions_send post/u);
      const largeMarkers = { connectorPosition: '🔖"'.repeat(4_000) };
      await state.execute("stage-large-markers", { action: "set", markers: largeMarkers });
      let markerOffset: number | null = 0;
      let encoded = "";
      while (markerOffset !== null) {
        const page: unknown = (
          await state.execute("get-marker-page", { action: "get", offset: markerOffset })
        ).details;
        assert.ok(isRecord(page) && typeof page.chunk === "string");
        assert.ok(
          page.nextOffset === null ||
            (typeof page.nextOffset === "number" && page.nextOffset > markerOffset),
        );
        encoded += page.chunk;
        markerOffset = page.nextOffset;
      }
      assert.deepEqual(JSON.parse(encoded), largeMarkers);
      assert.deepEqual(
        (
          await state.execute("stage-marker", {
            action: "set",
            markers: { lastProcessedAt: 1000 },
          })
        ).details,
        { status: "staged", writeApplied: false },
      );
      const createdTopic = (
        await tool.execute("intake", {
          action: "add",
          id: "producer-goal",
          title: "member source evidence",
          brief: "Synthetic producer brief.",
          observation: "Synthetic older finding.",
        })
      ).details;
      assert.ok(isRecord(createdTopic) && typeof createdTopic.revision === "number");
      await tool.execute("learn", {
        action: "update",
        updates: [
          {
            id: "producer-goal",
            expectedRevision: createdTopic.revision,
            changes: { observation: "Synthetic prior finding." },
          },
        ],
      });
      for (const request of [
        { action: "due" },
        { action: "source_set", id: "provider", minimumIntervalMinutes: 1 },
      ]) {
        assert.equal(Value.Check(tool.parameters, request), false);
        await assert.rejects(
          tool.execute("denied", request),
          /Leave Research delivery, retirement, and due-queue selection/u,
        );
      }
      const details = (await tool.execute("read", { action: "get", id: "producer-goal" })).details;
      found.set("member", details);
    },
    undefined,
    { maxFileBytes: protectedMaxFileBytes },
  );
  const { app, call, ok, id, restart } = fixture;
  const invoke = (
    member: Member,
    route: string,
    init: {
      method?: string;
      body?: object;
      headers?: Record<string, string>;
    } = {},
  ) => call(member, route, init);
  await app.startAutomations(() => {});
  for (const member of ["admin", "owner", "recipient", "second", "outsider"] as const) {
    const state = await ok(await invoke(member, "/research"));
    await ok(
      await invoke(member, `/automations/${state.automationId}`, {
        method: "PATCH",
        headers: { "if-match": state.version },
        body: { enabled: false },
      }),
    );
  }
  const ownerResearch = await ok(await invoke("owner", "/research"));
  const researchRoute = `/automations/${ownerResearch.automationId}`;
  const { automation: beforeChoice } = await ok(await invoke("owner", researchRoute));
  const refused = await invoke("owner", researchRoute, {
    method: "PATCH",
    headers: { "if-match": beforeChoice.version },
    body: { name: "Renamed Research" },
  });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error.code, "research_managed");
  await ok(
    await invoke("owner", researchRoute, {
      method: "PATCH",
      headers: { "if-match": beforeChoice.version },
      body: { model: { provider: "sparky", id: "synthetic" }, thinking: "low" },
    }),
  );
  const { automation: afterChoice } = await ok(await invoke("owner", researchRoute));
  assert.equal(afterChoice.thinking, "low");
  assert.equal(afterChoice.name, beforeChoice.name);
  const catalog = await ok(await invoke("owner", "/automations/catalog"));
  let isolatedRunId: string | undefined;
  for (const lane of ["isolated", "member"] as const) {
    const { automation } = await ok(
      await invoke("owner", "/automations", {
        method: "POST",
        body: {
          name: `${lane} source producer`,
          instructions: "Collect one bounded synthetic source update.",
          whenToNotify: "Only for useful new evidence.",
          agentId: catalog.defaultAgentId,
          model: { provider: "sparky", id: "synthetic" },
          contextAccess: lane,
          schedule: { kind: "every", everyMs: 60_000 },
        },
      }),
      201,
    );
    const pass = createDeferredCore<void>();
    observed.set(`protected-automation:${automation.id}`, pass);
    await ok(
      await invoke("owner", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: { enabled: true },
      }),
    );
    offset += 61_000;
    await restart();
    await pass.promise;
    const history = await ok(await invoke("owner", `/automations/${automation.id}/run-history`));
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0].status, "succeeded");
    if (lane === "isolated") {
      isolatedRunId = history.runs[0].id;
    }
    const saved = await ok(await invoke("owner", `/automations/${automation.id}`));
    await ok(
      await invoke("owner", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": saved.automation.version },
        body: { enabled: false },
      }),
    );
    if (lane === "member") {
      const topic = found.get(lane);
      assert.ok(isRecord(topic));
      assert.deepEqual(saved.automation.researchTopicIds, ["producer-goal"]);
      assert.equal(topic.serviceCount, 0);
      assert.equal(topic.origin, "automation");
      assert.deepEqual(topic.sessionRefs, []);
      const { automation: sibling } = await ok(
        await invoke("owner", "/automations", {
          method: "POST",
          body: {
            name: "Synthetic sibling watcher",
            instructions: "Read the same synthetic goal.",
            whenToNotify: "Never.",
            agentId: catalog.defaultAgentId,
            model: { provider: "sparky", id: "synthetic" },
            contextAccess: "member",
            researchTopicIds: ["producer-goal"],
            schedule: { kind: "every", everyMs: 3_600_000 },
          },
        }),
        201,
      );
      await ok(
        await invoke("owner", `/automations/${sibling.id}`, {
          method: "PATCH",
          headers: { "if-match": sibling.version },
          body: { enabled: true },
        }),
      );
      await ok(await invoke("owner", `/automations/${automation.id}/run`, { method: "POST" }), 202);
      await manualCheck.promise;
    }
  }
  const topics = await ok(await invoke("owner", "/research/topics"));
  assert.deepEqual(
    topics.topics.map((topic: { lane: string; title: string }) => [topic.lane, topic.title]),
    [["member", "member source evidence"]],
  );
  assert.deepEqual(await ok(await invoke("recipient", "/research/topics")), { topics: [] });
  assert.notEqual(id("owner"), id("recipient"));
  assert.ok(isolatedRunId);
  const telemetry = new DatabaseSync(path.join(fixture.stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const records = telemetry
      .prepare(
        `SELECT *, COALESCE(json_extract(facts_json, '$.request_id'),
                            json_extract(facts_json, '$.tool')) AS evidence
         FROM events WHERE trace_id = ? AND type IN ('model.request', 'tool.call') ORDER BY type`,
      )
      .all(isolatedRunId);
    assert.deepEqual(
      records.map(({ type, evidence }) => [type, evidence]),
      [
        ["model.request", isolatedModelRequestId],
        ["tool.call", "automation_state"],
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(records),
      /synthetic private operation|Synthetic reply for the automation/u,
    );
  } finally {
    telemetry.close();
  }
});

function measureNativeTurnBroker(
  t: TestContext,
  label: string,
  canonical: { requests: string[]; readonly completedRequests: number },
  shutdown: () => Promise<void>,
  limit = 500,
) {
  const beforeRequests = canonical.requests.length;
  const beforeCompleted = canonical.completedRequests;
  const startedAt = performance.now();
  const classes = new Map<string, number>();
  let requests = 0;
  let failure: Error | undefined;
  let closing: Promise<void> | undefined;
  const report = () =>
    console.info(
      "Native turn broker attribution:",
      JSON.stringify({
        label,
        elapsedMs: Math.round(performance.now() - startedAt),
        writerBrokerRequests: requests,
        topRequestClasses: [...classes]
          .toSorted((left, right) => right[1] - left[1])
          .slice(0, 8)
          .map(([requestClass, count]) => ({ requestClass, count })),
        modelRequests: canonical.requests.length - beforeRequests,
        completedModelRequests: canonical.completedRequests - beforeCompleted,
        limitExceeded: failure !== undefined,
        synthetic: true,
      }),
    );
  const unsubscribe = onInternalDiagnosticEvent(
    (event) => {
      if (
        event.type !== "worker.request" ||
        event.kind !== "sqlite_writer" ||
        event.phase !== "completed"
      ) {
        return;
      }
      requests += 1;
      const name =
        classes.has(event.requestClass) || classes.size < 31 ? event.requestClass : "other";
      classes.set(name, (classes.get(name) ?? 0) + 1);
      if (requests > limit && !failure) {
        failure = new Error(`${label} exceeded ${limit} SQLite writer-broker requests.`);
        unsubscribe();
        report();
        closing = shutdown();
        void closing.catch((error: unknown) => {
          console.error("Native attribution shutdown failed:", error);
        });
      }
    },
    { include: ["worker.request"] },
  );
  t.after(unsubscribe);
  return {
    report,
    finish() {
      unsubscribe();
      report();
    },
    async assertWithinBudget() {
      if (closing) {
        await closing;
        console.info("Native attribution application shutdown completed:", label);
      }
      if (failure) {
        throw failure;
      }
    },
  };
}

void test("a native multi-round chat keeps writer-broker traffic bounded", async (t) => {
  const fixture = await createSharingFixture(t);
  const { call, ok, id, stateDir, useCanonicalTurns } = fixture;
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    const results = body.messages.filter((row) => isRecord(row) && row.role === "tool");
    const last = results.at(-1);
    if (isRecord(last)) {
      assert.ok(typeof last.content === "string");
      const result: unknown = JSON.parse(last.content);
      assert.ok(isRecord(result) && Array.isArray(result.messages));
    }
    if (results.length === 5) {
      respond({ content: "Synthetic report complete." }, true);
      return;
    }
    respond(
      {
        tool_calls: [
          {
            index: 0,
            id: `synthetic-repeated-history-${results.length}`,
            type: "function",
            function: {
              name: "sessions_history",
              arguments: JSON.stringify({ sessionKey: chat.id }),
            },
          },
        ],
      },
      false,
    );
  });
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, id("owner"));
  const budget = measureNativeTurnBroker(
    t,
    "native-chat-multi-round",
    canonical,
    () => fixture.app.shutdown(),
    105,
  );
  const response = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: {
      provider: "sparky",
      model: "synthetic",
      requestId: randomUUID(),
      text: "Read the chat history.",
    },
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  budget.finish();
  await budget.assertWithinBudget();
  assert.match(stream, /"type":"done"/u, canonical.errors.join("\n"));
  assert.equal(canonical.completedRequests, 6);
});

void test("owner-test /me does not reconcile Research", async (t) => {
  const admitted = new Set<string>();
  let starting = true;
  const { app, call, id, ok } = await createSharingFixture(t, undefined, undefined, {
    managedResearchOwnerFactory: () => ({
      async reconcile(profileId) {
        assert.equal(starting, true, "Only startup should reconcile Research in this flow.");
        admitted.add(profileId);
        return {
          automationId: managedResearchId(profileId),
          version: "1",
          enabled: true,
          managed: "research",
        };
      },
    }),
  });
  await app.startAutomations(() => {});
  starting = false;
  const storageProfileId = id("development");
  const me = await ok(
    await call("admin", "/me", {
      headers: { "x-test-login": "owner-test", "x-grogu-profile": storageProfileId },
    }),
  );
  assert.equal(me.user.id, storageProfileId);
  assert.ok(admitted.has(storageProfileId), "Startup must admit the isolated storage profile.");
});

void test("scheduled Personal Connections keeps its notification decision and stages only a useful alert", async (t) => {
  let notify = false;
  const pending: unknown[] = [];
  const prompts: string[] = [];
  const unboundPostCounts: unknown[] = [];
  const info = console.info;
  t.mock.method(console, "info", (label: unknown, ...args: unknown[]) => {
    if (label === "[protected-turn-timing]" && typeof args[0] === "string") {
      const timing: unknown = JSON.parse(args[0]);
      if (isRecord(timing) && "automationUnboundMainPostsAfterTopicUpdate" in timing) {
        unboundPostCounts.push(timing.automationUnboundMainPostsAfterTopicUpdate);
      }
    }
    info(label, ...args);
  });
  const factory = memberResearchFactory();
  // A record admitted before an objective change keeps its saved copy; runs must use the host's.
  const { draft } = managedPersonalConnectionsDefinition;
  const current = { instructions: draft.instructions, whenToNotify: draft.whenToNotify };
  Object.assign(draft, { instructions: "Stale saved objective.", whenToNotify: "Stale intent." });
  t.after(() => Object.assign(draft, current));
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      prompts.push(turn.input.text);
      pending.push(turn.pendingAutomationReply?.());
      const controls = automationRunTools(turn, turn.assertCurrent);
      assert.ok(controls);
      const decision = createNotificationDecisionTool({
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { [AUTOMATIONS_CHAT_PLUGIN_ID]: controls.bindings },
      });
      assert.ok(decision);
      const result = await decision.execute("personal-connections-decision", { notify });
      pending.push(turn.pendingAutomationReply?.());
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      const topic = (
        await tool.execute(
          "fixture-topic",
          notify
            ? { action: "get", id: "fixture-booking" }
            : { action: "add", id: "fixture-booking", title: "Fixture booking" },
        )
      ).details;
      assert.ok(
        isRecord(topic) && typeof topic.id === "string" && typeof topic.revision === "number",
      );
      const connectors = turn.nativeConnectors;
      assert.ok(connectors);
      const readSource = async (topicId?: string, limit = 1) => {
        const read = await connectors.read("recent_messages", {
          day: "today",
          limit,
          ...(topicId && { topicIds: [topicId] }),
        });
        assert.equal(read.status, "ok");
        return read.text;
      };
      if (notify) {
        assert.match(
          JSON.stringify(result.details),
          /sessions_send.*mode.*post.*sessionKey.*main.*before writing/u,
        );
        const post = turn.sessionAccess.postResult;
        assert.ok(post);
        const postInput = {
          reference: "main",
          message:
            "[[GROGU_NOTIFICATION]]\nA verified fixture booking needs approval by Friday.\n[[/GROGU_NOTIFICATION]]",
          operationId: "personal-connections-finding",
          assertCurrent: turn.assertCurrent,
        };
        const topicPost = { ...postInput, topicId: topic.id };
        const sourceRequired = (error: unknown) =>
          error instanceof ProtectedError && error.code === "post_connector_source_required";
        assert.deepEqual(
          await connectors.read("recent_messages", {
            day: "today",
            limit: 1,
            topicIds: ["unknown-fixture-booking"],
          }),
          {
            status: "unavailable",
            message: "Use research_topics lookup for a current ID to pass in topicIds.",
            messagesReadFailure: "invalid-arguments",
          },
        );
        // The previous run's successful read cannot authorize this run's post.
        await assert.rejects(post(topicPost), sourceRequired);
        const unbound = await readSource();
        await assert.rejects(post(topicPost), sourceRequired);
        const other = (
          await tool.execute("other-topic", {
            action: "add",
            id: "another-fixture-booking",
            title: "Another fixture booking",
          })
        ).details;
        assert.ok(isRecord(other) && typeof other.id === "string");
        await readSource(other.id);
        await assert.rejects(post(topicPost), sourceRequired);
        await readSource(topic.id, 2);
        await assert.rejects(post(topicPost), sourceRequired);
        assert.equal(await readSource(topic.id), unbound);
        const edit = async (title: string, expectedRevision: number) => {
          await tool.execute("edit-after-exact-read", {
            action: "update",
            updates: [{ id: topic.id, expectedRevision, changes: { title } }],
          });
          const edited = (await tool.execute("read-edited-topic", { action: "get", id: topic.id }))
            .details;
          assert.ok(isRecord(edited) && typeof edited.revision === "number");
          assert.equal(edited.title, title);
          assert.ok(edited.revision > expectedRevision);
          return edited.revision;
        };
        const revision = await edit("Verified fixture booking", topic.revision);
        assert.equal(turn.pendingAutomationReply?.(), "post");
        const receipt = await post(topicPost);
        assert.equal(receipt.status, "staged");
        await edit("Verified fixture booking for Friday", revision);
        assert.deepEqual(await post(topicPost), receipt);
        await post({
          ...postInput,
          operationId: "personal-connections-unbound",
          message:
            "[[GROGU_NOTIFICATION]]\nA separate fixture update needs review.\n[[/GROGU_NOTIFICATION]]",
        });
        pending.push(turn.pendingAutomationReply?.());
      } else {
        assert.deepEqual(result.details, { status: "decided", notify: false, writeApplied: false });
        await readSource(topic.id);
      }
    },
    undefined,
    {
      assertStorageHostCurrent() {},
      localPersonalConnections: true,
      maxFileBytes: 64_000,
    },
  );
  const { call, id, ok } = fixture;
  const revoked = new AbortController();
  t.after(() => revoked.abort());
  await fixture.restart({
    startAutomations: false,
    syntheticForegroundRecentMessages: {
      id: "fixture-messages",
      profileId: id("admin"),
      revoked: revoked.signal,
      client: {
        async callTool({ arguments: args }) {
          assert.ok(args && (args.limit === 1 || args.limit === 2));
          assert.deepEqual(args, { day: "today", limit: args.limit });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  source: "live_chat_db",
                  newest_source_ts: 1_790_000_000,
                  since: "2026-09-21T00:00:00Z",
                  until: "2026-09-22T00:00:00Z",
                  limit: args.limit,
                  next_cursor: null,
                  messages: [
                    {
                      message_id: 5830471,
                      chat_id: 9,
                      ts: 1_790_000_000,
                      is_from_me: false,
                      handle: "fixture@example.invalid",
                      has_attachment: false,
                      text: "Synthetic evidence for the fixture booking.",
                    },
                    ...(args.limit === 2
                      ? [
                          {
                            message_id: 5830472,
                            chat_id: 9,
                            ts: 1_789_999_000,
                            is_from_me: false,
                            handle: "fixture@example.invalid",
                            has_attachment: false,
                            text: "Another synthetic message.",
                          },
                        ]
                      : []),
                  ],
                }),
              },
            ],
          };
        },
      },
    },
  });
  const { app } = fixture;
  const automationId = managedPersonalConnectionsId(id("admin"));
  const schedule = GatewayScheduler.prototype.schedule;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automationId}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.initializeStorageMeasurement();
  await app.startAutomations(() => {});
  const { chatId } = await ok(await call("admin", "/conversations/main"));
  for (notify of [false, true]) {
    assert.ok(scheduled && "atMs" in scheduled);
    await scheduled.run();
  }
  assert.deepEqual(pending, ["decide", undefined, "decide", "post", undefined]);
  assert.equal(prompts.length, 2);
  assert.deepEqual(unboundPostCounts, [1]);
  const batchInstruction = /Process each connector page before reading the next/gu;
  assert.equal([...current.instructions.matchAll(batchInstruction)].length, 1);
  for (const prompt of prompts) {
    assert.ok(prompt.includes(current.instructions));
    assert.ok(prompt.includes(`Notification intent: ${current.whenToNotify}`));
    assert.doesNotMatch(prompt, /Stale/u);
    assert.equal([...prompt.matchAll(batchInstruction)].length, 1);
    assert.match(prompt, /one query per email or message/u);
    assert.match(
      prompt,
      /Do not advance a source's progress marker past an item whose lookup did not finish/u,
    );
    assert.match(
      prompt,
      /A lookup match is only a lead.*same subject and, when relevant, the same event, location, and dates.*If they do not match, do not update or close the topic or notify about it/u,
    );
    // Report e13b: a provider reminder ("your upcoming reservation", 1 guest, the watched
    // course and dates) left a "until the owner confirms booking" topic open, and its mail
    // was already behind the Gmail progress marker.
    assert.match(prompt, /reminder of my upcoming reservation.*shows that I booked it/u);
    assert.match(prompt, /'until the owner confirms booking'; do not wait for me to confirm/u);
    assert.match(prompt, /older than the progress marker can still close.*search Gmail once/u);
  }
  const history: unknown = await ok(
    await call("admin", `/automations/${automationId}/run-history`),
  );
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.equal(history.runs.length, 2);
  assert.ok(history.runs.every((run) => run.trigger === "scheduled" && run.status === "succeeded"));
  const { chat } = await ok(await call("admin", `/chats/${chatId}`));
  const posts = (chat.messages as ProtectedMessage[]).filter(
    (message) => message.automationAlert?.automationId === automationId,
  );
  assert.deepEqual(
    posts.map(({ automationAlert }) => automationAlert?.runId),
    [history.runs[0]?.id, history.runs[0]?.id],
  );
  const topicPost = posts.find(({ text }) => text.includes("A verified fixture booking"));
  assert.ok(topicPost);
  assert.match(topicPost.text, /Source: 2026-09-21/u);
  assert.doesNotMatch(topicPost.text, /fixture@example|5830471|Synthetic evidence|[a-f0-9]{32}/u);
  assert.ok(
    posts.some(
      ({ text }) => text.includes("A separate fixture update") && !text.includes("Source:"),
    ),
  );
});

void test("Research restores the next check after a scheduled check finds no due topics", async (t) => {
  const { app, call, id, ok, restart, stateDir } = await createSharingFixture(t, async () => {
    assert.fail("An empty Research check must not call a model.");
  });
  const automationId = managedResearchId(id("owner"));
  const schedule = GatewayScheduler.prototype.schedule;
  const wallNow = Date.now.bind(Date);
  let offset = 0;
  let wake: Extract<Parameters<GatewayScheduler["schedule"]>[0], { atMs: number }> | undefined;
  t.mock.method(Date, "now", () => wallNow() + offset);
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automationId}` || !("atMs" in input)) {
        return schedule.call(this, input);
      }
      wake = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  assert.ok(wake);
  offset = wake.atMs - wallNow();
  await wake.run();
  const next = new Date(wake.atMs).toISOString();
  const route = `/automations/${automationId}`;
  assert.equal((await ok(await call("owner", route))).automation.nextCheckAt, next);
  await restart();
  assert.equal((await ok(await call("owner", route))).automation.nextCheckAt, next);
  assert.deepEqual((await ok(await call("owner", `${route}/run-history`))).runs, []);
  const telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const skips = telemetry
      .prepare(
        `SELECT e.reason FROM events e JOIN traces t USING (trace_id)
       WHERE e.type = 'automation.lifecycle' AND t.feature = 'research' AND t.outcome = 'skipped'`,
      )
      .all();
    assert.deepEqual(
      skips.map(({ reason }) => reason),
      ["no_due_topics"],
    );
  } finally {
    telemetry.close();
  }
});

// Cold fixture/provider preparation needs a separate 90-second allowance.
void test(
  "protected managed Research admits one native record and preserves pause across restart",
  { timeout: 180_000 },
  async (t) => {
    const providerState: { native?: Awaited<ReturnType<typeof canonicalProtectedTurns>> } = {};
    let attribution: ReturnType<typeof measureNativeTurnBroker> | undefined;
    const startedAt = performance.now();
    const phases = new Map<string, string>();
    const pendingAwaits = new Map<number, { lane: string; label: string; atMs: number }>();
    const activeTurns = new Map<string, { lane: string; turn: ProtectedTurn }>();
    let sequence = 0;
    let nativeTurnSequence = 0;
    let emitted = 0;
    const note = (lane: string, label: string, observedIsCurrent?: boolean) => {
      phases.set(lane, label);
      if (emitted++ < 128) {
        console.error(
          "Native Research phase:",
          JSON.stringify({
            lane,
            label,
            atMs: Date.now(),
            elapsedMs: Math.round(performance.now() - startedAt),
            ...(observedIsCurrent === undefined ? {} : { observedIsCurrent }),
          }),
        );
      }
    };
    const awaitPhase = async <T>(lane: string, label: string, run: () => Promise<T>) => {
      const key = ++sequence;
      pendingAwaits.set(key, { lane, label, atMs: Date.now() });
      note(lane, `${label}.start`);
      try {
        return await run();
      } finally {
        pendingAwaits.delete(key);
        note(lane, `${label}.settled`);
      }
    };
    const dump = () => {
      attribution?.report();
      console.error(
        "Native Research state:",
        JSON.stringify({
          atMs: Date.now(),
          elapsedMs: Math.round(performance.now() - startedAt),
          aborted: t.signal.aborted,
          phases: Object.fromEntries(phases),
          pendingAwaits: [...pendingAwaits.values()].slice(0, 24),
          activeResources: process.getActiveResourcesInfo(),
          modelRequests: providerState.native?.requests.length ?? null,
          completedModelRequests: providerState.native?.completedRequests ?? null,
          activeSyntheticTurns: [...activeTurns.values()].map((state) => ({
            lane: state.lane,
            runId: state.turn.runId,
            sessionId: state.turn.id,
            signalAborted: state.turn.signal.aborted,
          })),
          synthetic: true,
        }),
      );
    };
    t.signal.addEventListener("abort", dump, { once: true });
    t.after(() => {
      dump();
      t.signal.removeEventListener("abort", dump);
    });
    const fixedResearchCadence = { schedule: { kind: "every" as const, everyMs: 5_000 } };
    let researchCadence: ManagedResearchCadence = fixedResearchCadence;
    let modelTurns = 0;
    const factory = memberResearchFactory();
    const {
      app,
      stop,
      call,
      ok,
      restart,
      id,
      admitMember,
      stateDir,
      usersRoot,
      encryption,
      chats,
      storageLimits,
      useCanonicalResearchRun,
    } = await awaitPhase("case", "fixture.prepare", () =>
      createSharingFixture(
        t,
        async (turn) => {
          modelTurns += 1;
          const tool = factory.create({
            sessionKey: turn.target.sessionKey,
            sessionId: turn.id,
            assertInvocationCurrent: turn.assertCurrent,
            toolRuntimeBindings: { "research-topics": turn.researchTopics },
          });
          assert.ok(
            tool && !Array.isArray(tool),
            "Managed Research requires its admitted lane tool.",
          );
          if (turn.input.text === "Admit a ready topic.") {
            await tool.execute("scheduled-intake", {
              action: "add",
              id: "scheduled-ready",
              title: "A synthetic ready question",
            });
          } else {
            const due = (await tool.execute("scheduled-due", { action: "due", limit: 1 })).details;
            assert.ok(isRecord(due) && Array.isArray(due.topics));
            assert.equal(due.topics[0]?.id, "scheduled-ready");
          }
          assert.equal(turn.completeAutomation, undefined, "Managed Research cannot complete.");
          turn.decideNotification?.(false);
        },
        "outsider",
        {
          assertStorageHostCurrent() {},
          maxChatsPerUser: 1,
          maxFileBytes: 64_000,
          managedResearchOwnerFactory: (input) =>
            createManagedResearchOwner(input, researchCadence),
          localPersonalConnections: true,
        },
      ),
    );
    const invoke = (
      route: string,
      init: { method?: string; body?: object; headers?: Record<string, string> } = {},
    ) => call("owner", route, init);
    await app.initializeStorageMeasurement();
    await app.startAutomations(() => {});
    await ok(await invoke("/conversations/main"));
    const setEnabled = async (
      member: "owner" | "recipient" | "admin" | "second" | "outsider",
      enabled: boolean,
    ) => {
      const state = await ok(await call(member, "/research", {}));
      if (state.enabled !== enabled) {
        await ok(
          await call(member, `/automations/${state.automationId}`, {
            method: "PATCH",
            headers: { "if-match": state.version },
            body: { enabled },
          }),
        );
      }
    };
    for (const member of ["owner", "recipient", "admin"] as const) {
      const saved = await ok(
        await call(member, `/automations/${managedResearchId(id(member))}`, {}),
      );
      assert.equal(saved.automation.name, "Research");
      assert.equal(saved.automation.enabled, true);
    }
    const development = await call(
      "development",
      `/automations/${managedResearchId(id("development"))}`,
      {},
    );
    assert.equal((await ok(development)).automation.name, "Research");
    for (const member of ["recipient", "admin", "second"] as const) {
      await setEnabled(member, false);
    }
    await admitMember("outsider");
    const admitted = await ok(await call("outsider", "/research", {}));
    const newcomer = await ok(await call("outsider", `/automations/${admitted.automationId}`, {}));
    assert.equal(newcomer.automation.name, "Research");
    assert.equal(newcomer.automation.enabled, true);
    await setEnabled("outsider", false);
    const catalog = await ok(await invoke("/automations/catalog"));
    const forged = await invoke("/automations/start", {
      method: "POST",
      body: {
        requestId: managedResearchRequestId,
        start: true,
        draft: {
          name: "Forged Research",
          instructions: "Replace the system objective.",
          whenToNotify: "Always",
          agentId: catalog.defaultAgentId,
          model: { provider: "sparky", id: "synthetic" },
          schedule: { kind: "every", everyMs: 3_600_000 },
        },
      },
    });
    assert.equal(forged.status, 409, await forged.clone().text());
    const research = await ok(await invoke("/research"));
    assert.ok(Value.Check(ProtectedResearchStateSchema, research));
    assert.equal(research.enabled, true);
    assert.deepEqual(await ok(await invoke("/research")), research);
    const saved = await ok(await invoke(`/automations/${research.automationId}`));
    assert.equal(saved.automation.name, "Research");
    assert.deepEqual(saved.automation.model, { provider: "sparky", id: "synthetic" });
    assert.equal(saved.automation.thinking, "medium");
    assert.equal(saved.automation.contextAccess, "member");
    assert.deepEqual(
      (await ok(await invoke("/automations"))).automations.map(
        (automation: { id: string; managed?: true }) => [automation.id, automation.managed],
      ),
      [[research.automationId, true]],
    );
    // Only the host owner, whose personal connections this host serves, gets Personal Connections.
    const ownerAutomations = (await ok(await call("admin", "/automations", {}))).automations as {
      id: string;
      name: string;
      managed?: true;
      contextAccess?: string;
    }[];
    const connections = ownerAutomations.find(
      ({ id: automationId }) => automationId === managedPersonalConnectionsId(id("admin")),
    );
    assert.deepEqual(
      [connections?.name, connections?.managed, connections?.contextAccess],
      ["Personal Connections", true, "member"],
    );
    for (const [route, method, body] of [
      [`/automations/${connections!.id}`, "DELETE", undefined],
      [`/automations/${connections!.id}`, "PATCH", { instructions: "Replace the objective." }],
    ] as const) {
      const denied = await call("admin", route, {
        method,
        ...(body ? { body } : {}),
        headers: { "if-match": "1" },
      });
      assert.equal(denied.status, 409, await denied.clone().text());
    }
    const connectionsVersion = (
      await ok(await call("admin", `/automations/${connections!.id}`, {}))
    ).automation.version;
    const connectionsModel = { model: { provider: "sparky", id: "synthetic" }, thinking: null };
    const chosen = await ok(
      await call("admin", `/automations/${connections!.id}`, {
        method: "PATCH",
        headers: { "if-match": connectionsVersion },
        body: connectionsModel,
      }),
    );
    for (const [route, method, body] of [
      [`/automations/${research.automationId}`, "DELETE", undefined],
      [`/automations/${research.automationId}/publish`, "POST", {}],
      [
        `/automations/${research.automationId}`,
        "PATCH",
        { instructions: "Replace the objective." },
      ],
    ] as const) {
      const denied = await invoke(route, {
        method,
        ...(body ? { body } : {}),
        headers: { "if-match": research.version },
      });
      assert.equal(denied.status, 409, await denied.clone().text());
    }
    const paused = await ok(
      await invoke(`/automations/${research.automationId}`, {
        method: "PATCH",
        headers: { "if-match": research.version },
        body: { enabled: false },
      }),
    );
    const pausedState = await ok(await invoke("/research"));
    assert.equal(pausedState.enabled, false);
    assert.equal(pausedState.version, paused.automation.version);
    researchCadence = {
      schedule: { kind: "every", everyMs: 120_000 },
      pacing: { minMs: 60_000, maxMs: 1_200_000 },
    };
    await restart();
    // Reconciliation moves a stored host-owned cadence once and keeps the member's pause and model.
    const upgraded = await ok(await invoke("/research"));
    assert.deepEqual(upgraded, {
      ...pausedState,
      version: String(Number(pausedState.version) + 1),
    });
    assert.deepEqual(await ok(await invoke("/research")), upgraded);
    const paced = await ok(await call("owner", `/automations/${research.automationId}`, {}));
    assert.deepEqual(
      [paced.automation.schedule, paced.automation.pacing, paced.automation.model],
      [researchCadence.schedule, researchCadence.pacing, { provider: "sparky", id: "synthetic" }],
    );
    assert.equal(paced.automation.enabled, false);
    const reprovisioned = await ok(await call("admin", `/automations/${connections!.id}`, {}));
    assert.notEqual(chosen.automation.thinking, "medium", "The choice differs from the default.");
    assert.deepEqual(
      [reprovisioned.automation.model, reprovisioned.automation.thinking],
      [connectionsModel.model, chosen.automation.thinking],
    );
    researchCadence = fixedResearchCadence;
    await restart();
    const fixedState = await ok(await invoke("/research"));
    assert.deepEqual(fixedState, {
      ...pausedState,
      version: String(Number(upgraded.version) + 1),
    });
    const resumed = await ok(
      await invoke(`/automations/${research.automationId}`, {
        method: "PATCH",
        headers: { "if-match": fixedState.version },
        body: { enabled: true },
      }),
    );
    assert.deepEqual(await ok(await invoke("/research")), {
      ...fixedState,
      version: resumed.automation.version,
      enabled: true,
    });
    assert.equal(modelTurns, 0);
    let pass = createDeferredCore<void>();
    let measurePass: (() => ReturnType<typeof measureNativeTurnBroker>) | undefined;
    const schedule = GatewayScheduler.prototype.schedule;
    let nextResearchCheck: ReturnType<GatewayScheduler["schedule"]> | undefined;
    t.mock.method(
      GatewayScheduler.prototype,
      "schedule",
      function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
        if (input.id !== `protected-automation:${research.automationId}`) {
          return schedule.call(this, input);
        }
        const observed = pass;
        nextResearchCheck = schedule.call(this, {
          ...input,
          run: async () => {
            note("scheduler", "callback.start", observed === pass);
            const measurement = measurePass?.();
            measurePass = undefined;
            try {
              return await input.run();
            } finally {
              measurement?.finish();
              // The completed callback has rearmed its next fixture check.
              nextResearchCheck?.cancel();
              observed.resolve();
              note("scheduler", "callback.settled");
            }
          },
        });
        return nextResearchCheck;
      },
    );
    await restart();
    await pass.promise;
    assert.equal(modelTurns, 0, "An empty due queue must not call a model.");
    const emptyRuns = await ok(await invoke(`/automations/${research.automationId}/run-history`));
    assert.deepEqual(emptyRuns.runs, [], "An empty pass must not fabricate a completed run.");
    await setEnabled("owner", false);
    await connectSyntheticCopilot(stateDir, id("owner"));

    const { chat: intake } = await ok(await invoke("/chats", { method: "POST", body: {} }));
    const ordinary = await invoke(`/chats/${intake.id}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text: "Admit a ready topic." },
    });
    assert.equal(ordinary.status, 200, await ordinary.clone().text());
    const ordinaryStream = await ordinary.text();
    assert.equal(ordinaryStream.includes('"type":"error"'), false, ordinaryStream);
    const admission = createStorageAdmission({
      ...protectedStorageMeasurement({
        stateDir,
        usersRoot,
        encryption,
        chats,
        maxFileBytes: 4096,
      }),
      limits: storageLimits,
    });
    const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
    const createResearchStorage = () =>
      createProtectedResearchStorage({
        stateDir,
        assertCurrent() {},
        admit: (grant, operation) =>
          admission(grant.profileId, grant.assertCurrent, operation, storageLimits.userBytes),
        retireStoredData: (entries) =>
          admission.retiredStoredData(entries.map((removed) => ({ removed }))),
        enrollPublication: recovery.enrollPublication,
        retainUncertainCommit: recovery.retainUncertainRemovalCommit,
      });
    const storage = createResearchStorage();
    const topicAuthority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
    try {
      await storage.mutate(topicAuthority, "isolated", (assertCurrent, mutation) =>
        storage.ledger(topicAuthority, "isolated").run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: parseRequest({
                  action: "add",
                  id: "scheduled-ready",
                  title: "A synthetic isolated question",
                }),
                now: Date.now(),
              },
            }),
          assertCurrent,
          true,
          mutation,
        ),
      );
    } finally {
      await storage.close();
    }
    // The out-of-band topic seed precedes listener admission of its storage ledger.
    await restart();
    const previousState = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    t.after(() => {
      if (previousState === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previousState;
      }
    });
    const canonical = await awaitPhase("case", "canonical.prepare", () =>
      canonicalProtectedTurns(t, stateDir, "active", undefined, true),
    );
    providerState.native = canonical;
    useCanonicalResearchRun(async (turn) => {
      const lane = `${turn.automationContextAccess ?? "member"}:${++nativeTurnSequence}`;
      activeTurns.set(turn.runId, { lane, turn });
      const mark = turn.markStep;
      t.mock.method(turn, "markStep", (step: Parameters<ProtectedTurn["markStep"]>[0]) => {
        note(lane, step);
        mark(step);
      });
      try {
        await awaitPhase(lane, "canonical.run", () => canonical.turns.run(turn));
      } catch (error) {
        canonical.errors.push(error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        activeTurns.delete(turn.runId);
      }
    });
    const beforeReadyPass = modelTurns;
    measurePass = () =>
      (attribution = measureNativeTurnBroker(t, "research-first", canonical, stop));
    pass = createDeferredCore<void>();
    await setEnabled("owner", true);
    await awaitPhase("case", "research.first", () => pass.promise);
    assert.ok(attribution);
    await attribution.assertWithinBudget();
    await setEnabled("owner", false);
    assert.equal(
      modelTurns,
      beforeReadyPass + 1,
      "Research admits exactly one member run per wake.",
    );
    const readyRuns = await ok(await invoke(`/automations/${research.automationId}/run-history`));
    assert.equal(readyRuns.runs.length, 1);
    assert.deepEqual(canonical.errors, []);
    assert.equal(
      readyRuns.runs[0].status,
      "succeeded",
      JSON.stringify({ run: readyRuns.runs[0], providerRequests: canonical.requests.length }),
    );
    assert.equal(canonical.requests.length, 3);
    assert.deepEqual(canonical.topicTitles, ["A synthetic ready question"]);
    assert.ok(
      readyRuns.runs.every((run: { resultId: unknown }) => typeof run.resultId === "string"),
    );
    const completedPasses = modelTurns;
    measurePass = () =>
      (attribution = measureNativeTurnBroker(t, "research-fresh", canonical, stop));
    pass = createDeferredCore<void>();
    await setEnabled("owner", true);
    await awaitPhase("case", "research.fresh", () => pass.promise);
    await attribution.assertWithinBudget();
    await setEnabled("owner", false);
    assert.equal(modelTurns, completedPasses + 1);
    assert.deepEqual(canonical.errors, []);
    assert.equal(canonical.requests.length, 6);
    const firstRequestOfSecondRun: unknown = JSON.parse(canonical.requests[3]!);
    assert.ok(isRecord(firstRequestOfSecondRun) && Array.isArray(firstRequestOfSecondRun.messages));
    assert.deepEqual(
      firstRequestOfSecondRun.messages
        .filter((message) => isRecord(message) && message.role !== "system")
        .map((message) => message.role),
      ["user"],
      "The second run's first provider request contains only its new user message.",
    );
    assert.deepEqual(canonical.topicTitles.toSorted(), [
      "A synthetic ready question",
      "A synthetic ready question",
    ]);
    const repeatedRuns = await ok(
      await invoke(`/automations/${research.automationId}/run-history`),
    );
    assert.equal(repeatedRuns.runs.length, 2);
    assert.ok(repeatedRuns.runs[0].runChatId);
    assert.equal(repeatedRuns.runs[1].runChatId, readyRuns.runs[0].runChatId);
    assert.notEqual(repeatedRuns.runs[0].runChatId, repeatedRuns.runs[1].runChatId);
    assert.equal(
      repeatedRuns.runs.every((run: { status: string }) => run.status === "succeeded"),
      true,
    );
    assert.equal(canonical.stagedOperations.length, 2);
    const pending = createResearchStorage();
    try {
      const main = (await chats.list(topicAuthority)).find((chat) => chat.main);
      assert.ok(main, "Managed staging must resolve the member's actual native Main.");
      const mainEntry = await chats.readEntry(topicAuthority, main.id);
      const seenRuns = new Set<string>();
      const seenOperations = new Set<string>();
      for (const lane of ["member", "isolated"] as const) {
        const page = await pending.ledger(topicAuthority, lane).run(
          (scope) =>
            scope.execute({
              type: "memberPublications",
              input: { limit: 10, includeConfirmed: true },
            }),
          topicAuthority.assertCurrent,
          false,
        );
        assert.equal(page.operations.length, lane === "member" ? 2 : 0);
        for (const publication of page.operations) {
          const nativeRun = repeatedRuns.runs.find(
            (run: { id: string }) => run.id === publication.runId,
          );
          assert.ok(nativeRun, "Staging must use the actual lifecycle run, not its child turn ID.");
          assert.equal(publication.automationId, research.automationId);
          assert.equal(publication.resultId, nativeRun.resultId);
          assert.equal(publication.sessionId, main.id);
          assert.equal(publication.sessionKey, chats.scope(topicAuthority, main.id).sessionKey);
          assert.equal(publication.destinationLifecycleRevision, mainEntry.lifecycleRevision);
          assert.ok(publication.receiptJson, "The native adapter must confirm actual delivery.");
          const receipt: unknown = JSON.parse(publication.receiptJson);
          assert.ok(isRecord(receipt));
          assert.equal(receipt.kind, "owner_inbox");
          assert.equal(receipt.sessionKey, publication.sessionKey);
          assert.equal(receipt.sessionId, publication.sessionId);
          // Main alert cards live in the delivery ledger, so read the served Main chat.
          const mainMessages: ProtectedMessage[] = (
            await ok(await call("owner", `/chats/${main.id}`, {}))
          ).chat.messages;
          const cards = mainMessages.filter(
            (message) => message.automationAlert?.runId === publication.runId,
          );
          assert.equal(
            cards.length,
            1,
            "Staged delivery must not add a second generic result card.",
          );
          assert.equal(cards[0]?.id, receipt.messageId);
          assert.equal(
            cards[0]?.text,
            `**From Research: ${cards[0]?.automationAlert?.topicTitle}**\n\nSynthetic queued Research finding.`,
          );
          assert.equal(cards[0]?.automationAlert?.topicId, publication.topicId);
          seenRuns.add(publication.runId);
          seenOperations.add(publication.operationId);
        }
      }
      const historical = await pending
        .ledger(topicAuthority, "isolated")
        .readTopicDetail("scheduled-ready", topicAuthority.assertCurrent);
      assert.equal(historical?.title, "A synthetic isolated question");
      assert.equal(historical?.revision, 1);
      assert.equal(seenRuns.size, 2);
      assert.equal(seenOperations.size, canonical.stagedOperations.length);
    } finally {
      await pending.close();
    }
    const runChat = await ok(await invoke(`/chats/${repeatedRuns.runs[1].runChatId}`));
    assert.ok(
      runChat.chat.messages.some((message: { text: string }) =>
        message.text.includes(priorResearchMarker),
      ),
    );
  },
);

void test("Main recovers at the private chat limit without blocking other members' Research scheduling", async (t) => {
  const { app, chats, call, ok, id } = await createSharingFixture(t);
  const owner = { profileId: id("owner"), assertCurrent() {} };
  await ok(await call("owner", "/conversations/main", {}));
  const main = (await chats.list(owner)).find((chat) => chat.main);
  assert.ok(main);
  await chats.delete(owner, main.id, main.version, async () => {});
  for (let index = 0; index < 5; index += 1) {
    await chats.create(owner, `Existing private chat ${index}`);
  }
  await app.startAutomations(() => {});
  const research = await ok(await call("recipient", "/research", {}));
  assert.equal(research.enabled, true);
  const admitted = await ok(await call("recipient", `/automations/${research.automationId}`, {}));
  assert.ok(admitted.automation.nextCheckAt);
  const ownerChats = await chats.list(owner);
  assert.deepEqual(
    ownerChats.filter((chat) => chat.main).map((chat) => chat.id),
    [main.id],
  );
  assert.equal(ownerChats.filter((chat) => !chat.main).length, 5);
  await app.startAutomations(() => {});
  const recovered = await ok(await call("owner", "/research", {}));
  assert.equal(recovered.enabled, true);
  assert.equal((await chats.list(owner)).find((chat) => chat.main)?.id, main.id);
  assert.equal(
    (await ok(await call("recipient", "/research", {}))).automationId,
    research.automationId,
  );
});

void test("protected chat persists a reply before member automation startup", async (t) => {
  const probe = Promise.withResolvers<void>();
  const { app, call, chats, id, ok } = await createSharingFixture(t, undefined, undefined, {
    probeGuestReadiness: () => probe.promise,
  });
  const owner = { profileId: id("owner"), assertCurrent() {} };
  assert.equal(
    (await chats.list(owner)).some((chat) => chat.main),
    false,
  );
  const globalRecovery = Promise.withResolvers<void>();
  const startMembers = Promise.withResolvers<void>();
  const readinessReasons: string[] = [];
  const stderr = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    if (String(args[0]).startsWith('{"event":"protected-readiness-503"')) {
      const { source, reason } = JSON.parse(String(args[0]));
      assert.equal(source, "runtime");
      readinessReasons.push(reason);
      return true;
    }
    return stderr(...args);
  });
  const health = () => app.fetch(new Request("https://alcove.example/healthz"));
  const status = async () =>
    (await app.fetch(new Request("https://alcove.example/api/protected/v1/service-status"))).json();
  assert.equal((await health()).status, 503);
  const scheduler = app.startAutomations(
    () => {},
    undefined,
    undefined,
    () => {
      globalRecovery.resolve();
      return startMembers.promise;
    },
  );
  try {
    await Promise.race([globalRecovery.promise, scheduler]);
    assert.equal((await health()).status, 503);
    assert.deepEqual(await status(), { status: "unavailable" });
    probe.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal((await health()).status, 200);
    assert.deepEqual(readinessReasons, ["listener-not-ready", "probe-pending"]);
    assert.deepEqual(await status(), { status: "ready" });
    await ok(await call("owner", "/me", {}));
    assert.equal(
      (await chats.list(owner)).some((chat) => chat.main),
      false,
      "Legacy sign-in must leave Main creation to the member startup that owns it.",
    );
    const inbox = await call("owner", "/automations/inbox", {});
    assert.equal(inbox.status, 503);
    assert.equal((await inbox.json()).error.code, "scheduler_unavailable");
    const { chat } = await ok(
      await call("recipient", "/chats", {
        method: "POST",
        body: { title: "Startup chat" },
      }),
    );
    const turn = await call("recipient", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text: "Chat before scheduler" },
    });
    assert.equal(turn.status, 200);
    assert.match(await turn.text(), /"type":"done"/u);
    const { chat: saved } = await ok(await call("recipient", `/chats/${chat.id}`));
    assert.deepEqual(
      saved.messages.map((message: ProtectedMessage) => message.text),
      ["Chat before scheduler", "Synthetic reply to Chat before scheduler"],
    );
  } finally {
    probe.resolve();
    startMembers.resolve();
    await scheduler;
  }
  assert.equal((await call("owner", "/automations/inbox", {})).status, 200);
  assert.ok((await chats.list(owner)).find((chat) => chat.main));
});

async function pendingLinkedResearch(t: TestContext, holdMain = false) {
  const busyEntered = createDeferredCore<void>();
  const releaseBusy = createDeferredCore<void>();
  t.signal.addEventListener(
    "abort",
    () => {
      busyEntered.resolve();
      releaseBusy.resolve();
    },
    { once: true },
  );
  const factory = memberResearchFactory();
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Hold this linked destination.") {
        busyEntered.resolve();
        await releaseBusy.promise;
        return;
      }
      if (
        turn.automationContextAccess !== undefined &&
        turn.researchTopics &&
        !turn.researchTopics.producer
      ) {
        return;
      }
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      await tool.execute("completion-intake", {
        action: "add",
        id: "scheduled-ready",
        title: "A synthetic ready question",
        completionRule: "Synthetic evidence answers the recorded question.",
      });
    },
    undefined,
    {
      maxFileBytes: protectedMaxFileBytes,
      ownerCopilotDelegation: { kind: "delegated-copilot", token: "github_pat_syntheticResearch" },
    },
  );
  const {
    app,
    appendJournalPost,
    call,
    ok,
    restart,
    stateDir,
    id,
    storageLimits,
    removeMember,
    chats: nativeChats,
    useCanonicalResearchRun,
  } = fixture;
  const invoke = (
    route: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call("owner", route, init);
  await app.startAutomations(() => {});
  const research = await ok(await invoke("/research"));
  const { chatId: mainId } = await ok(await invoke("/conversations/main"));
  const main = { id: mainId };
  const { chat: linked } = await ok(await invoke("/chats", { method: "POST", body: {} }));
  const intake = await invoke(`/chats/${linked.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Answer this synthetic question." },
  });
  assert.equal(intake.status, 200, await intake.clone().text());
  assert.equal((await intake.text()).includes('"type":"error"'), false);
  const canonical = await canonicalProtectedTurns(t, stateDir, "linked", undefined, true);
  useCanonicalResearchRun(canonical.turns.run);
  const pass = createDeferredCore<void>();
  const scheduled = createDeferredCore<void>();
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${research.automationId}`) {
        return schedule.call(this, input);
      }
      return schedule.call(this, {
        ...input,
        run: async () => {
          try {
            scheduled.resolve();
            await busyEntered.promise;
            return await input.run();
          } finally {
            pass.resolve();
          }
        },
      });
    },
  );
  const wallNow = Date.now.bind(Date);
  t.mock.method(Date, "now", () => wallNow() + 1_800_001);
  const restarting = restart();
  await scheduled.promise;
  const busy = await invoke(`/chats/${holdMain ? main.id : linked.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Hold this linked destination." },
  });
  try {
    assert.equal(busy.status, 200);
    await busyEntered.promise;
    await restarting;
    await pass.promise;
    assert.deepEqual(canonical.errors, []);
    assert.equal(canonical.requests.length, 3);
    assert.deepEqual((await ok(await invoke("/research/outcomes"))).outcomes, []);
    const pending = (await ok(await invoke("/research/topics"))).topics;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, "completion_pending");
    const partialMain = (await ok(await invoke(`/chats/${main.id}`))).chat.messages;
    assert.equal(
      partialMain.filter(
        (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
      ).length,
      holdMain ? 0 : 1,
      "Only the busy destination defers its Research message.",
    );
  } finally {
    busyEntered.resolve();
    releaseBusy.resolve();
  }
  assert.equal((await busy.text()).includes('"type":"error"'), false);
  return {
    invoke,
    call,
    ok,
    restart,
    canonical,
    appendJournalPost,
    stateDir,
    id,
    main,
    linked,
    research,
    storageLimits,
    nativeChats,
    removeMember,
  };
}

void test("shared downloads and multi-chat exports hold their targets until the HTTP response settles", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "gde-"));
  t.after(() => rm(directory, { recursive: true }));
  const socketPath = path.join(directory, "entry.sock");
  const register = createProtectedProxyDisclosureRegistrar(socketPath);
  const listingEntered = createDeferredCore<void>();
  const claimingEntered = createDeferredCore<void>();
  const releaseRegistration = createDeferredCore<void>();
  t.after(() => releaseRegistration.resolve());
  const { app, call, ok, id } = await createSharingFixture(t, undefined, undefined, {
    maxFileBytes: null,
    proxyDisclosures: (request) => {
      if (!request.headers.has("x-test-hold-registration")) {
        return register(request);
      }
      const entered = new URL(request.url).pathname.endsWith("/claim")
        ? claimingEntered
        : listingEntered;
      return async (target) => {
        assert.deepEqual(target, { ownerProfileId: id("owner"), chatId: first.id });
        entered.resolve();
        await releaseRegistration.promise;
      };
    },
  });
  const { chat: first } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const { chat: second } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const { artifact } = await ok(
    await call("owner", `/chats/${first.id}/files`, {
      method: "POST",
      body: { action: "create", filename: "sample.txt", encoding: "utf8", content: "sample" },
    }),
  );
  const { share } = await ok(await call("owner", `/chats/${first.id}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const { chats: visible } = await ok(await call("owner", "/chats", {}));
  const exportTargets: string[] = visible.map((chat: { id: string }) => chat.id);
  const ownerProfileId = id("owner");
  const active = (chatId: string, owner = ownerProfileId) =>
    app.chatDisclosures.hasActive({ ownerProfileId: owner, chatId });
  const exportReady = createDeferredCore<void>();
  const releaseExport = createDeferredCore<void>();
  const exportSettled = createDeferredCore<void>();
  const firstDownloadSettled = createDeferredCore<void>();
  const secondDownloadSettled = createDeferredCore<void>();
  const errorSettled = createDeferredCore<void>();
  const downloadSettled = createDeferredCore<void>();
  const server = createProtectedServer("https://alcove.example", async (request, onSettled) => {
    const response = await app.fetch(request, onSettled);
    if (new URL(request.url).pathname.endsWith("/export")) {
      onSettled(() => exportSettled.resolve());
      exportReady.resolve();
      await releaseExport.promise;
    } else if (request.headers.has("if-match")) {
      onSettled(() => errorSettled.resolve());
    } else if (request.headers.has("x-test-pause-body") && response.ok && response.body) {
      const settled =
        request.headers.get("x-test-pause-body") === "1"
          ? firstDownloadSettled
          : secondDownloadSettled;
      onSettled(() => settled.resolve());
      const disconnected = request.signal.aborted
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
      return new Response(
        response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(bytes, controller) {
              controller.enqueue(bytes.subarray(0, 1));
              await disconnected;
            },
          }),
        ),
        response,
      );
    } else if (response.ok && new URL(request.url).pathname.endsWith("/download")) {
      onSettled(() => downloadSettled.resolve());
    }
    return response;
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const abort = new AbortController();
  const abortSecond = new AbortController();
  t.after(() => {
    releaseExport.resolve();
    abort.abort();
    abortSecond.abort();
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  const remote = (
    member: "owner" | "recipient",
    route: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
    method = "GET",
  ) =>
    fetch(`http://127.0.0.1:${address.port}/api/protected/v1${route}`, {
      method,
      headers: {
        origin: "https://alcove.example",
        "x-test-subject": subjects[member],
        "x-grogu-profile": id(member),
        ...headers,
      },
      signal,
    });
  const route = `/shared/chats/${ownerProfileId}/${first.id}/artifacts/${artifact.id}/download`;
  const download = await remote("recipient", route, { "x-test-pause-body": "1" }, abort.signal);
  assert.equal(download.status, 200);
  const reader = download.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "s");
  assert.equal(active(first.id), true);
  assert.equal(active(second.id), false);
  assert.equal(active(first.id, id("recipient")), false);
  const secondDownload = await remote(
    "recipient",
    route,
    { "x-test-pause-body": "2" },
    abortSecond.signal,
  );
  assert.equal(secondDownload.status, 200);
  const secondReader = secondDownload.body!.getReader();
  assert.equal(new TextDecoder().decode((await secondReader.read()).value), "s");

  const exporting = remote("owner", "/export");
  await exportReady.promise;
  assert.ok(exportTargets.every((target) => active(target)));
  const target = { ownerProfileId, chatId: first.id };
  const closing = new AbortController();
  const closeAdmission = (signal = closing.signal) =>
    app.chatDisclosures.closeTrackedAdmission(target, signal);
  assert.deepEqual(await closeAdmission(), { status: "exporting" });

  releaseExport.resolve();
  const exported = await ok(await exporting);
  assert.deepEqual(
    new Set(exported.chats.map((chat: { id: string }) => chat.id)),
    new Set(exportTargets),
  );
  await exportSettled.promise;
  assert.equal(active(first.id), true, "The overlapping downloads still hold their target.");
  assert.equal(active(second.id), false);

  const canceledClose = new AbortController();
  const canceledDrain = closeAdmission(canceledClose.signal);
  canceledClose.abort();
  await assert.rejects(canceledDrain, { name: "AbortError" });
  let drained = false;
  const draining = closeAdmission().then((result) => {
    drained = true;
    return result;
  });
  assert.deepEqual(await closeAdmission(), { status: "already_closed" });
  const blockedRead = await remote("recipient", route);
  assert.equal(blockedRead.status, 503);
  assert.equal((await blockedRead.json()).error.code, "unavailable");
  const secondTarget = { ownerProfileId, chatId: second.id };
  const secondClosed = await app.chatDisclosures.closeTrackedAdmission(
    secondTarget,
    closing.signal,
  );
  assert.equal(secondClosed.status, "closed");
  const blockedShare = await remote("owner", `/chats/${second.id}/share`, {}, undefined, "POST");
  assert.equal(blockedShare.status, 503);
  assert.equal((await blockedShare.json()).error.code, "unavailable");
  assert.deepEqual(await ok(await call("owner", `/chats/${second.id}/share`)), { share: null });
  secondClosed.reopen();
  const otherShare = await remote("owner", `/chats/${second.id}/share`, {}, undefined, "POST");
  assert.equal(otherShare.status, 200);
  await otherShare.json();
  await ok(await call("owner", `/chats/${second.id}/share`, { method: "DELETE" }), 204);
  assert.equal(drained, false);

  abort.abort();
  await assert.rejects(reader.read(), { name: "AbortError" });
  await firstDownloadSettled.promise;
  assert.equal(drained, false);

  abortSecond.abort();
  await assert.rejects(secondReader.read(), { name: "AbortError" });
  await secondDownloadSettled.promise;
  const closed = await draining;
  assert.equal(closed.status, "closed");
  assert.equal(active(first.id), false);
  const stillBlocked = await remote("recipient", route);
  assert.equal(stillBlocked.status, 503);
  await stillBlocked.text();
  closed.reopen();

  const stale = await remote("recipient", route, { "if-match": "stale" });
  assert.equal(stale.status, 412);
  await stale.text();
  await errorSettled.promise;
  assert.equal(active(first.id), false);

  const complete = await remote("recipient", route);
  assert.equal(complete.status, 200);
  assert.equal(await complete.text(), "sample");
  await downloadSettled.promise;
  assert.equal(active(first.id), false);

  const unconfirmed = await remote("recipient", route, { [proxyDisclosureHeader]: randomUUID() });
  assert.equal(unconfirmed.status, 503);
  assert.equal((await unconfirmed.json()).error.code, "unavailable");

  const pausedRegistration = { "x-test-hold-registration": "1" };
  const listing = remote("recipient", "/shared/chats", pausedRegistration);
  const claiming = remote(
    "recipient",
    `/shares/${share.id}/claim`,
    pausedRegistration,
    undefined,
    "POST",
  );
  await Promise.all([listingEntered.promise, claimingEntered.promise]);
  try {
    await ok(await call("owner", `/chats/${first.id}/share`, { method: "DELETE" }), 204);
    const { share: newShare } = await ok(
      await call("owner", `/chats/${second.id}/share`, { method: "POST" }),
    );
    await ok(await call("recipient", `/shares/${newShare.id}/claim`, { method: "POST" }));
  } finally {
    releaseRegistration.resolve();
  }
  const [listResponse, claimResponse] = await Promise.all([listing, claiming]);
  assert.deepEqual((await ok(listResponse)).chats, []);
  assert.equal(claimResponse.status, 404);
  assert.equal((await claimResponse.json()).error.code, "share_not_found");
});

void test("requested files negotiate independent ownership, exact downloads, and surviving sharing grants", async (t) => {
  const { call, ok, id, removeMember, usersRoot, encryption } = await createSharingFixture(
    t,
    undefined,
    undefined,
    { maxFileBytes: null },
  );
  const request = (
    route: string,
    init: Parameters<typeof call>[2] = {},
    member: Parameters<typeof call>[0] = "owner",
  ) => call(member, route, init);
  const me = await ok(await request("/me"));
  assert.equal(me.capabilities.files, true);
  assert.equal(me.capabilities.artifactRetention, true);
  const { chat: first } = await ok(await request("/chats", { method: "POST", body: {} }));
  const { chat: second } = await ok(await request("/chats", { method: "POST", body: {} }));
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: null,
    encryption,
  });
  t.after(() => files.dispose());
  const widget = await createCanvasDocument(
    { title: "Retained", html: "<p>Retained encrypted widget</p>" },
    {
      storage: { files, directory: `chats/${second.id}/widgets` },
    },
  );
  const action = (chatId: string, body: object) =>
    request(`/chats/${chatId}/files`, { method: "POST", body });
  assert.equal(
    (
      await action(first.id, {
        action: "create",
        filename: "transport.bin",
        encoding: "base64",
        content: Buffer.alloc(2 * 1024 * 1024 + 17, 255).toString("base64"),
      })
    ).status,
    413,
  );
  const bytes = Buffer.alloc(8193, 255);
  const { artifact: saved } = await ok(
    await action(first.id, {
      action: "create",
      filename: "report.bin",
      encoding: "base64",
      content: bytes.toString("base64"),
    }),
  );
  const download = await request(`/artifacts/${saved.id}/download`, {
    headers: { "if-match": `"${saved.version}"` },
  });
  assert.equal(download.status, 200, await download.clone().text());
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  assert.equal(download.headers.get("etag"), `"${saved.version}"`);
  assert.equal(
    (await request(`/artifacts/${saved.id}/download`, { headers: { "if-match": "stale" } })).status,
    412,
  );
  assert.equal((await request(`/artifacts/${saved.id}`, {}, "outsider")).status, 404);
  const { artifact: renamed } = await ok(
    await action(first.id, {
      action: "rename",
      id: saved.id,
      expectedVersion: saved.version,
      filename: "renamed.bin",
    }),
  );
  assert.equal(
    (
      await action(first.id, {
        action: "update",
        id: saved.id,
        expectedVersion: saved.version,
        encoding: "utf8",
        content: "stale",
      })
    ).status,
    412,
  );
  const { artifact: attached } = await ok(
    await action(second.id, {
      action: "attach",
      id: saved.id,
      expectedVersion: renamed.version,
    }),
  );
  const { artifact: standalone } = await ok(
    await action(first.id, {
      action: "create",
      filename: "report.bin",
      encoding: "utf8",
      content: "standalone\r\n",
      attachToChat: false,
    }),
  );
  const { artifact: exclusive } = await ok(
    await action(first.id, {
      action: "create",
      filename: "report.bin",
      encoding: "utf8",
      content: "exclusive",
    }),
  );
  const library = await ok(await request("/artifacts"));
  const widgetArtifact = library.artifacts.find(
    (artifact: { kind: string; widgetId?: string }) =>
      artifact.kind === "widget" && artifact.widgetId === widget.id,
  );
  assert.ok(widgetArtifact);
  assert.equal(
    (
      await action(second.id, {
        action: "update",
        id: widgetArtifact.id,
        expectedVersion: widgetArtifact.version,
        encoding: "utf8",
        content: "raw replacement",
      })
    ).status,
    409,
  );
  for (const chat of [first, second]) {
    const { share } = await ok(await request(`/chats/${chat.id}/share`, { method: "POST" }));
    await ok(await request(`/shares/${share.id}/claim`, { method: "POST" }, "recipient"));
  }
  const sharedFirst = `/shared/chats/${id("owner")}/${first.id}/artifacts/${saved.id}`;
  const sharedSecond = `/shared/chats/${id("owner")}/${second.id}/artifacts/${saved.id}`;
  const { artifact: shared } = await ok(await request(sharedSecond, {}, "recipient"));
  assert.deepEqual(shared.chatIds, [second.id]);
  assert.equal(shared.source, undefined);
  assert.equal((await request(`${sharedSecond}/download`, {}, "outsider")).status, 404);
  assert.equal((await request(`/artifacts/${standalone.id}`, {}, "recipient")).status, 404);
  const preview = await ok(await request(`/chats/${first.id}/delete-preview`));
  assert.equal(preview.exclusiveArtifacts, 1);
  assert.equal(preview.sharedArtifacts, 1);
  assert.equal(preview.standaloneArtifacts, 1);
  assert.equal(
    (
      await request(`/chats/${first.id}`, {
        method: "DELETE",
        headers: { "if-match": preview.chats[0].version },
        body: { artifactRetention: "delete-exclusive", expectedPreviewVersion: "stale" },
      })
    ).status,
    412,
  );
  await ok(await request(`/artifacts/${exclusive.id}`));
  const deleted = await ok(
    await request(`/chats/${first.id}`, {
      method: "DELETE",
      headers: { "if-match": preview.chats[0].version },
      body: { artifactRetention: "delete-exclusive", expectedPreviewVersion: preview.version },
    }),
  );
  assert.equal(deleted.deletedArtifacts, 1);
  assert.equal((await request(`/artifacts/${exclusive.id}`)).status, 404);
  assert.equal((await request(sharedFirst, {}, "recipient")).status, 404);
  const survivor = await request(
    `${sharedSecond}/download`,
    { headers: { "if-match": attached.version } },
    "recipient",
  );
  assert.equal(survivor.status, 412);
  const live = await ok(await request(sharedSecond, {}, "recipient"));
  const survivingDownload = await request(
    `${sharedSecond}/download`,
    { headers: { "if-match": live.artifact.version } },
    "recipient",
  );
  assert.equal(survivingDownload.status, 200);
  assert.deepEqual(Buffer.from(await survivingDownload.arrayBuffer()), bytes);
  const independent = await ok(await request(`/artifacts/${standalone.id}`));
  assert.deepEqual(independent.artifact.chatIds, []);
  assert.equal(independent.artifact.source?.chatId, undefined);
  const { chat: currentSecond } = await ok(await request(`/chats/${second.id}`));
  await ok(
    await call("owner", `/chats/${second.id}`, {
      method: "DELETE",
      headers: { "if-match": currentSecond.version },
    }),
    200,
  );
  assert.equal((await request(sharedSecond, {}, "recipient")).status, 404);
  const retained = await ok(await request(`/artifacts/${saved.id}`));
  assert.deepEqual(retained.artifact.chatIds, []);
  const retainedWidget = await ok(await request(`/artifacts/${widgetArtifact.id}/widget`));
  assert.equal(retainedWidget.html, "<p>Retained encrypted widget</p>");
  assert.equal(retainedWidget.version, widget.id);
  const legacyWidget = await ok(await call("owner", `/chats/${second.id}/widgets/${widget.id}`));
  assert.deepEqual(legacyWidget, retainedWidget);
  await assert.rejects(files.stat(`chats/${second.id}`));
  assert.deepEqual(
    Buffer.from(await (await request(`/artifacts/${standalone.id}/download`)).arrayBuffer()),
    Buffer.from("standalone\r\n"),
  );
  const retainedWidgetRecord = await ok(await request(`/artifacts/${widgetArtifact.id}`));
  for (const artifact of [retained.artifact, retainedWidgetRecord.artifact]) {
    const route = `/artifacts/${artifact.id}`;
    assert.equal((await request(route, { method: "DELETE" })).status, 428);
    assert.equal(
      (await request(route, { method: "DELETE", headers: { "if-match": "stale" } })).status,
      412,
    );
    assert.equal(
      (
        await request(
          route,
          { method: "DELETE", headers: { "if-match": artifact.version } },
          "recipient",
        )
      ).status,
      404,
    );
    const deletedArtifact = await ok(
      await request(route, { method: "DELETE", headers: { "if-match": `"${artifact.version}"` } }),
    );
    assert.deepEqual(deletedArtifact, { deletedId: artifact.id, writeApplied: true });
    assert.equal((await request(route)).status, 404);
  }
  assert.equal((await call("owner", `/chats/${second.id}/widgets/${widget.id}`)).status, 404);
  await removeMember("owner");
  assert.equal((await request(`/artifacts/${saved.id}`)).status, 401);
});

void test("a deferred staged Main notice owns its inbox projection and replays only one card", async (t) => {
  const { invoke, ok, restart, canonical, main, linked, research } = await pendingLinkedResearch(
    t,
    true,
  );
  await ok(await invoke("/automations/inbox"));
  const cards = async () =>
    (await ok(await invoke(`/chats/${main.id}`))).chat.messages.filter(
      (message: ProtectedMessage) =>
        message.automationAlert?.automationId === research.automationId,
    );
  assert.equal(
    (await cards()).length,
    0,
    "Inbox projection must not bypass staged Main ownership.",
  );
  const linkedMessages = async () =>
    (await ok(await invoke(`/chats/${linked.id}`))).chat.messages.filter(
      (message: ProtectedMessage) => message.text === "Synthetic queued linked Research finding.",
    );
  const deliveredLinked = await linkedMessages();
  assert.equal(deliveredLinked.length, 1, "A busy Main cannot block the accessible linked chat.");
  await restart();
  assert.equal(canonical.requests.length, 3, "Delivery replay cannot rerun Research.");
  const delivered = await cards();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].automationAlert.topicId, "scheduled-ready");
  assert.deepEqual(
    (await linkedMessages()).map((message: ProtectedMessage) => message.id),
    deliveredLinked.map((message: ProtectedMessage) => message.id),
    "Restart must retain the actual linked message without delivering it twice.",
  );
  assert.equal((await ok(await invoke("/research/outcomes"))).outcomes.length, 1);
});

void test("protected scheduler startup counts staged rows once in their own member and lane", async (t) => {
  const { app, call, ok, id, stateDir, usersRoot, encryption, chats, storageLimits } =
    await createSharingFixture(t);
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic receipt workload",
        instructions: "Read a synthetic source.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  const { chatId: mainId } = await ok(await call("owner", "/conversations/main", {}));
  const mainSession = {
    sessionKey: chats.scope(authority, mainId).sessionKey,
    sessionId: mainId,
  };
  const admit = createStorageAdmission({
    ...protectedStorageMeasurement({ stateDir, usersRoot, encryption, chats, maxFileBytes: 4096 }),
    limits: storageLimits,
  });
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const research = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: (grant, operation) =>
      admit(grant.profileId, grant.assertCurrent, operation, storageLimits.userBytes),
    retireStoredData: (entries) => admit.retiredStoredData(entries.map((removed) => ({ removed }))),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  try {
    for (const [lane, count] of [
      ["member", 2],
      ["isolated", 1],
    ] as const) {
      for (let index = 0; index < count; index++) {
        await research.mutate(authority, lane, (assertCurrent, admission) =>
          research.ledger(authority, lane).run(
            (scope) =>
              scope.execute({
                type: "hostStagePublication",
                input: {
                  source: { kind: "automation", automationId: automation.id, runId: "fixture-run" },
                  destination: { kind: "main", ...mainSession, lifecycleRevision: null },
                  mainSession,
                  operationId: `receipt-${index}`,
                  message: `Synthetic staged row ${index}`,
                  now: Date.now(),
                },
              }),
            assertCurrent,
            true,
            admission,
          ),
        );
      }
    }
  } finally {
    await research.close();
  }
  const workload = await app.startAutomations(() => {});
  assert.ok(workload);
  assert.equal(workload.members, 6);
  assert.equal(workload.memberWorkloads.length, 6);
  const withAutomation = workload.memberWorkloads.find(({ automations }) => automations > 0);
  assert.deepEqual(withAutomation, {
    automations: 1,
    enabledAutomations: 0,
    publications: { member: 2, isolated: 1 },
    mainItems: 0,
  });
  assert.equal(
    workload.memberWorkloads.filter(
      ({ publications }) => publications.member + publications.isolated > 0,
    ).length,
    1,
  );
});

void test("native Research recovers busy and quota-deferred delivery after result history pruning", async (t) => {
  const {
    invoke,
    ok,
    restart,
    canonical,
    appendJournalPost,
    stateDir,
    id,
    main,
    linked,
    research,
    storageLimits,
    nativeChats,
  } = await pendingLinkedResearch(t);
  // The tool echoes the model's operationId; delivery uses the ledger's source-bound
  // identity. Read it before completion retires the topic and its operations.
  const ledgerAuthority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const ledgerReader = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: async () => assert.fail("Reading staged operations admits no storage."),
    retireStoredData: () => assert.fail("Reading staged operations retires no data."),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  const staged: ResearchPublication[] = [];
  try {
    for (const lane of ["member", "isolated"] as const) {
      const page = await ledgerReader.ledger(ledgerAuthority, lane).run(
        (scope) =>
          scope.execute({
            type: "memberPublications",
            input: { limit: 10, includeConfirmed: true },
          }),
        ledgerAuthority.assertCurrent,
        false,
      );
      staged.push(...page.operations);
    }
  } finally {
    await ledgerReader.close();
  }
  const operationFor = (kind: "main" | "session") => {
    const operations = staged.filter(
      (operation) => operation.kind === kind && operation.topicId === "scheduled-ready",
    );
    assert.equal(operations.length, 1);
    const [operation] = operations;
    assert.ok(operation);
    return operation.operationId;
  };
  const mainOperationId = operationFor("main");
  const linkedOperationId = operationFor("session");
  const originalUserLimit = storageLimits.userBytes;
  storageLimits.userBytes = 0;
  try {
    await restart();
    assert.equal(
      canonical.requests.length,
      3,
      "Quota recovery must not rerun successful Research.",
    );
    assert.deepEqual((await ok(await invoke("/research/outcomes"))).outcomes, []);
    const pending = (await ok(await invoke("/research/topics"))).topics;
    assert.equal(pending[0].status, "completion_pending");
    const mainMessages = (await ok(await invoke(`/chats/${main.id}`))).chat.messages;
    assert.equal(
      mainMessages.filter(
        (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
      ).length,
      1,
      "A quota-denied linked replay must preserve the existing Main acknowledgment.",
    );
    const linkedMessages = (await ok(await invoke(`/chats/${linked.id}`))).chat.messages;
    assert.equal(
      linkedMessages.some(
        (message: ProtectedMessage) => message.text === "Synthetic queued linked Research finding.",
      ),
      false,
      "A denied destination cannot receive unadmitted text.",
    );
  } finally {
    storageLimits.userBytes = originalUserLimit;
  }
  const originalCard = (await ok(await invoke(`/chats/${main.id}`))).chat.messages.find(
    (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
  );
  assert.ok(originalCard?.automationAlert);
  const originalResultId = originalCard.automationAlert.resultId;
  const originalHistory = await ok(
    await invoke(`/automations/${research.automationId}/run-history`),
  );
  const originalRun = originalHistory.runs.find(
    (run: { resultId?: string }) => run.resultId === originalResultId,
  );
  assert.ok(originalRun?.runChatId);
  const retentionAuthority = {
    profileId: id("owner"),
    async revalidate() {},
    assertCurrent() {},
    enrollPublication: () => ({ finish() {} }),
    reserveStorage: async () => ({ settle() {}, release() {} }),
    reserveReplacement: async () => ({ settle() {}, release() {} }),
    reserveBatchReplacement: async () => ({ settle() {}, release() {} }),
    reserveRecipient: async () => ({ settle() {}, release() {} }),
    retireStorage() {},
    retainUncertainCommit: () => assert.fail("Unexpected retention-fixture reconciliation."),
  } satisfies ProtectedAutomationLifecycleAuthority;
  // Native queue/commit/finish retires history; these synthetic results request no model turns.
  for (let index = 0; index < 51; index += 1) {
    const runId = randomUUID();
    // Each run starts in its own fresh chat (#1466).
    const runChatId = randomUUID();
    const now = Date.now();
    const write = (command: Parameters<typeof writeProtectedAutomationLifecycle>[1]) =>
      writeProtectedAutomationLifecycle(stateDir, command, retentionAuthority);
    const queued = await write({
      kind: "queue",
      profileId: id("owner"),
      automationId: research.automationId,
      definitionRevision: Number(research.version),
      contextAccess: "member",
      trigger: "manual",
      scheduledAtMs: now,
      runId,
      now,
    });
    assert.equal(queued.status, "committed");
    assert.equal(
      (
        await write({
          kind: "start",
          profileId: id("owner"),
          automationId: research.automationId,
          runId,
          chatId: runChatId,
          now,
        })
      ).status,
      "committed",
    );
    const result = await commitProtectedAutomationFinishedResult(
      stateDir,
      {
        automationId: research.automationId,
        definitionRevision: Number(research.version),
        centralOwnerProfileId: id("owner"),
        jobId: research.automationId,
        runAtMs: now,
        runId,
        completedAtMs: now + 1,
        automationName: "Research",
        privateFinalText: "Synthetic retention-only result.",
        transcript: {
          sessionKey: nativeChats.scope(retentionAuthority, runChatId).sessionKey,
          sessionId: runChatId,
        },
      },
      retentionAuthority,
    );
    assert.equal(result.status, "created");
    if (result.status !== "created") {
      assert.fail("The retention fixture must commit its native result.");
    }
    assert.equal(
      (
        await write({
          kind: "finish",
          profileId: id("owner"),
          automationId: research.automationId,
          runId,
          now: now + 1,
          outcome: { status: "succeeded", resultId: result.id },
        })
      ).status,
      "committed",
    );
  }
  assert.equal(
    (await invoke(`/automations/${research.automationId}/runs/${originalResultId}`)).status,
    404,
    "The original full report must actually be pruned.",
  );
  const retainedHistory = await ok(
    await invoke(`/automations/${research.automationId}/run-history`),
  );
  assert.equal(
    retainedHistory.runs.some((run: { resultId?: string }) => run.resultId === originalResultId),
    false,
    "Recovery must not depend on the bounded native lifecycle history.",
  );
  await restart();
  assert.deepEqual(canonical.errors, []);
  assert.equal(canonical.requests.length, 3);
  const { outcomes } = await ok(await invoke("/research/outcomes"));
  assert.equal(outcomes.length, 1, "Actual Main acknowledgment must retain the completed goal.");
  const outcome = outcomes[0];
  assert.equal(outcome.topicId, "scheduled-ready");
  assert.equal(outcome.outcome, "evidence-completed");
  const mainPublication = staged.find((operation) => operation.operationId === mainOperationId);
  assert.ok(mainPublication);
  assert.equal(outcome.summary, mainPublication.message);
  assert.equal(outcome.automationId, research.automationId);
  assert.equal(outcome.main.chatId, main.id);
  const { chat } = await ok(await invoke(`/chats/${main.id}`));
  const card = chat.messages.find(
    (message: { id: string }) => message.id === outcome.main.messageId,
  );
  assert.ok(card, "The retained outcome must refer to an actual saved Main card.");
  assert.equal(card.automationAlert.resultId, outcome.resultId);
  assert.equal(card.automationAlert.topicId, outcome.topicId);
  assert.equal(
    card.text,
    `**From Research: ${outcome.title}**\n\nSynthetic queued Research finding.`,
  );
  assert.equal(
    chat.messages.filter(
      (message: ProtectedMessage) => message.automationAlert?.resultId === outcome.resultId,
    ).length,
    1,
  );
  assert.equal(canonical.stagedOperations.length, 2);
  const journal = await nativeChats.read(ledgerAuthority, main.id);
  assert.ok(!journal.messages.some(({ automationAlert }) => automationAlert));
  const [receipt] = await listProtectedMainPosts(stateDir, ledgerAuthority, {
    chatId: main.id,
    postId: card.id,
    limit: 1,
  });
  assert.ok(receipt);
  const linkedChat = (await ok(await invoke(`/chats/${linked.id}`))).chat;
  const updates = linkedChat.messages.filter(
    (message: ProtectedMessage) => message.text === "Synthetic queued linked Research finding.",
  );
  assert.equal(updates.length, 1);
  const linkedReceipt = await appendJournalPost(
    "owner",
    linked.id,
    `protected-research-publication:${linkedOperationId}`,
    {
      text: updates[0].text,
    },
  );
  assert.equal(linkedReceipt.messageId, updates[0].id);
  assert.equal(outcome.completedAtMs, Math.max(receipt.postedAt, linkedReceipt.completedAtMs));
  assert.deepEqual((await ok(await invoke("/research/topics"))).topics, []);
  await restart();
  assert.deepEqual((await ok(await invoke("/research/outcomes"))).outcomes, outcomes);
  assert.equal(canonical.requests.length, 3, "Recovery cannot rerun successful research.");
});

void test("native Research fences deleted and replaced linked destinations without fabricated completion", async (t) => {
  const { invoke, ok, restart, canonical, id, main, linked, nativeChats } =
    await pendingLinkedResearch(t);
  const current = await ok(await invoke(`/chats/${linked.id}`));
  await ok(
    await invoke(`/chats/${linked.id}`, {
      method: "DELETE",
      headers: { "if-match": current.chat.version },
    }),
    200,
  );
  for (const replaced of [false, true]) {
    if (replaced) {
      await nativeChats.create(
        { profileId: id("owner"), assertCurrent() {} },
        "Synthetic replacement",
        "grogu",
        undefined,
        undefined,
        { chatId: linked.id, kind: "reply" },
      );
    }
    await restart();
    assert.equal(canonical.requests.length, 3);
    assert.deepEqual((await ok(await invoke("/research/outcomes"))).outcomes, []);
    const pending = (await ok(await invoke("/research/topics"))).topics;
    assert.equal(pending[0].status, "completion_pending");
    const mainMessages = (await ok(await invoke(`/chats/${main.id}`))).chat.messages;
    assert.equal(
      mainMessages.filter(
        (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
      ).length,
      1,
    );
    if (replaced) {
      assert.deepEqual((await ok(await invoke(`/chats/${linked.id}`))).chat.messages, []);
    } else {
      assert.equal((await invoke(`/chats/${linked.id}`)).status, 404);
    }
  }
});

void test("native member removal fences pending linked Research and preserves another member", async (t) => {
  const { call, ok, restart, canonical, stateDir, id, removeMember } =
    await pendingLinkedResearch(t);
  const recipient = (
    route: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call("recipient", route, init);
  const research = await ok(await recipient("/research"));
  await ok(
    await recipient(`/automations/${research.automationId}`, {
      method: "PATCH",
      headers: { "if-match": research.version },
      body: { enabled: false },
    }),
  );
  const { chat } = await ok(await recipient("/chats", { method: "POST", body: {} }));
  const intake = await recipient(`/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "A separate synthetic question." },
  });
  assert.equal(intake.status, 200);
  assert.equal((await intake.text()).includes('"type":"error"'), false);
  const retainedTopics = await ok(await recipient("/research/topics"));
  assert.equal(retainedTopics.topics.length, 1);
  await removeMember("owner");
  await restart();
  assert.equal((await call("owner", "/research/topics", {})).status, 401);
  assert.deepEqual(await ok(await recipient("/research/topics")), retainedTopics);
  assert.equal(canonical.requests.length, 3, "Retirement must not rerun committed Research.");
  for (const lane of ["member", "isolated"] as const) {
    await assert.rejects(stat(protectedResearchDatabasePath(stateDir, id("owner"), lane)), {
      code: "ENOENT",
    });
  }
});

void test("isolated child files and widget promotion stay within their run", async (t) => {
  const { usersRoot, encryption, id } = await createSharingFixture(t);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: 4096,
    encryption,
  });
  t.after(() => files.dispose());
  const run = randomUUID();
  const child = randomUUID();
  const other = randomUUID();
  const childFiles = restrictChatFiles(files, new Set([child]));
  const promotionFiles = restrictChatFiles(files, new Set([run, child]));
  await files.write(`chats/${run}/private.txt`, "run");
  await files.write(`chats/${other}/private.txt`, "other");
  await files.write("member-memory/memory/private.txt", "memory");
  await childFiles.write(`chats/${child}/widget`, "widget");
  for (const name of [
    `chats/${run}/private.txt`,
    `chats/${other}/private.txt`,
    "member-memory/memory/private.txt",
  ]) {
    assert.throws(() => childFiles.readText(name), /unavailable/u);
  }
  assert.throws(() => promotionFiles.readText(`chats/${other}/private.txt`), /unavailable/u);
  assert.throws(
    () => promotionFiles.move(`chats/${child}/widget`, `chats/${other}/widget`),
    /unavailable/u,
  );
  await promotionFiles.move(`chats/${child}/widget`, `chats/${run}/widget`);
  assert.equal(await files.readText(`chats/${run}/widget`), "widget");
  const working = chatWorkingFiles(childFiles);
  await working.write(`chats/${child}/web-fetch/source.txt`, "Internal fetched content");
  assert.equal(
    await files.readText(`chats/${child}/working/web-fetch/source.txt`),
    "Internal fetched content",
  );
  await assert.rejects(files.stat(`chats/${child}/web-fetch/source.txt`));
  assert.equal(
    await working.readText(`chats/${child}/web-fetch/source.txt`),
    "Internal fetched content",
  );
  assert.throws(() => working.readText(`chats/${other}/web-fetch/source.txt`), /unavailable/u);
});

void test("a restored share without its required native epoch match cannot claim or disclose", async (t) => {
  const { chats, databasePath, call, ok, id } = await createSharingFixture(t);
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const ownerProfileId = id("owner");
  const scope = {
    ...chats.scope({ profileId: ownerProfileId, assertCurrent() {} }, chat.id),
    sessionId: chat.id,
  };
  await sendSyntheticChatTurn(call, "owner", chat.id, "Visible before the pin");
  const { share } = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  const sharedPath = `/shared/chats/${ownerProfileId}/${chat.id}`;
  const claimPath = `/shares/${share.id}/claim`;
  await ok(await call("recipient", claimPath, { method: "POST" }));

  const authority = { profileId: ownerProfileId, assertCurrent() {} };
  const saved = await chats.readWithUsage(authority, chat.id);
  const generation = saved.entry.protectedSdkJournal?.generation;
  assert.ok(generation);
  const messages = saved.chat.messages.map(({ id: messageId, role, text, status }) =>
    status ? { id: messageId, role, text, status } : { id: messageId, role, text },
  );
  const epoch = randomUUID();
  await patchSessionEntryCore(scope, () => ({ protectedShareDisclosureEpoch: epoch }));
  await sendSyntheticChatTurn(call, "owner", chat.id, "Never publish this later text");
  assert.equal((await call("second", claimPath, { method: "POST" })).status, 404);
  assert.equal((await call("recipient", sharedPath)).status, 404);
  assert.deepEqual((await ok(await call("recipient", "/shared/chats"))).chats, []);
  assert.equal((await ok(await call("owner", `/chats/${chat.id}`))).chat.messages.length, 4);

  const db = new DatabaseSync(databasePath);
  try {
    registerSqliteStorageValueEncryption(
      db,
      createSqliteStorageValueEncryptionFromEnvironment(process.env),
    );
    const context = protectedStorageValueContext("protected_chat_share_pins", "pin_json", [
      ownerProfileId,
      chat.id,
    ]);
    const insert = db.prepare(
      "INSERT INTO protected_chat_share_pins (owner_profile_id, chat_id, pin_json) VALUES (?, ?, ?)",
    );
    insert.run(
      ownerProfileId,
      chat.id,
      sealSqliteStoragePlaintext(
        db,
        JSON.stringify({
          source: "sdk-journal",
          epoch,
          generation: generation.replaceAll("-", ""),
          eventCount: messages.length,
          digest: digestTranscriptRecords(messages),
          title: "Frozen share",
          updatedAt: 123,
        }),
        context,
      ),
    );
  } finally {
    disposeSqliteStorageValueEncryption(db);
    db.close();
  }
  const pinned = (await ok(await call("recipient", sharedPath))).chat;
  assert.equal(pinned.title, "Frozen share");
  assert.deepEqual(
    pinned.messages.map((message: { text: string }) => message.text),
    messages.map(({ text }) => text),
  );
  assert.equal(
    (await ok(await call("second", claimPath, { method: "POST" }))).chat.title,
    "Frozen share",
  );
  assert.equal((await call("recipient", `${sharedPath}/artifacts`)).status, 404);
});

void test("explicit reshare fences the old projection and keeps a split pin denied after restart", async (t) => {
  const origin = "https://alcove.example";
  const directory = await mkdtemp(
    path.join(process.env.OPENCLAW_PROTECTED_ISOLATED_SOCKET_DIR ?? "/tmp", "gsr-"),
  );
  const socketPath = path.join(directory, "entry.sock");
  const transport = createProtectedRuntimeDisclosureTransport(socketPath);
  const fixture = await createSharingFixture(t, undefined, undefined, {
    proxyDisclosures: transport.register,
  });
  const { chats, databasePath, id, call, ok, restart } = fixture;
  await fixture.app.startAutomations(() => {});
  let bound = transport.bind(fixture.app, t.signal);
  const listen = async (server: Server) => {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  const runtimeUrl = await listen(
    createProtectedServer(origin, (request, settled) => bound.fetch(request, settled)),
  );
  const finishRead = createDeferredCore();
  let publicClosed = createDeferredCore();
  const disclosures = createProtectedEntryDisclosures();
  const entry = createProtectedReleaseEntry({
    origin,
    runtimeUrl,
    disclosures,
    async fetch(input, init) {
      const response = await fetch(input, init);
      if (!new Headers(init?.headers).has("x-test-hold") || !response.ok) {
        return response;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(bytes),
          async pull(controller) {
            await finishRead.promise;
            controller.close();
          },
        }),
        response,
      );
    },
  });
  const control = await createProtectedDeploymentControl(
    socketPath,
    entry.control,
    "entry",
    disclosures,
    (target, generation, signal, localClosed, publish) =>
      entry.closeDisclosureAdmission(target, generation, signal, localClosed, (phase) => {
        publish(phase);
        if (phase === "closing") {
          publicClosed.resolve();
        }
      }),
  );
  t.after(async () => {
    finishRead.resolve();
    await control.close();
    await rm(directory, { recursive: true });
  });
  const publicUrl = await listen(createProtectedServer(origin, entry.fetch));
  const remote = (member: Member, route: string, method = "GET", hold = false) =>
    fetch(`${publicUrl}/api/protected/v1${route}`, {
      method,
      headers: {
        origin,
        "x-test-subject": subjects[member],
        "x-grogu-profile": id(member),
        ...(hold && { "x-test-hold": "1" }),
      },
    });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const owner = { profileId: id("owner"), assertCurrent() {} };
  const epoch = async () => (await chats.readEntry(owner, chat.id)).protectedShareDisclosureEpoch;
  const append = (text: string) => sendSyntheticChatTurn(call, "owner", chat.id, text);
  const route = `/chats/${chat.id}/share`;
  const shared = `/shared/chats/${owner.profileId}/${chat.id}`;
  const publish = () => remote("owner", route, "POST");
  const read = (member: Member = "recipient") => remote(member, shared);
  const texts = async (response: Response) =>
    (await ok(response)).chat.messages
      .filter(({ role }: ProtectedMessage) => role === "user")
      .map(({ text }: ProtectedMessage) => text);
  const sql = (statement: string) => {
    const db = new DatabaseSync(databasePath);
    try {
      db.exec(statement);
    } finally {
      db.close();
    }
  };
  await append("First published message");
  const { share } = await ok(await publish());
  assert.equal(await epoch(), undefined, "a new link remains live");
  for (const member of ["recipient", "second"] as const) {
    await ok(await remote(member, `/shares/${share.id}/claim`, "POST"));
  }
  const originalShare = (await ok(await call("owner", route))).share;
  assert.equal((await call("owner", route, { method: "POST" })).status, 503);
  assert.deepEqual((await ok(await publish())).share, originalShare);
  const firstEpoch = await epoch();
  assert.ok(firstEpoch);
  await append("Next message");
  assert.deepEqual(await texts(await read()), ["First published message"]);

  const old = await remote("recipient", shared, "GET", true);
  publicClosed = createDeferredCore();
  const refresh = publish();
  try {
    await publicClosed.promise;
    assert.equal(await epoch(), firstEpoch, "the native epoch cannot precede response settlement");
    assert.equal((await read()).status, 503);
  } finally {
    finishRead.resolve();
  }
  assert.deepEqual(await texts(old), ["First published message"]);
  assert.deepEqual((await ok(await refresh)).share, originalShare);
  assert.notEqual(await epoch(), firstEpoch);
  assert.deepEqual(await texts(await read()), ["First published message", "Next message"]);
  assert.equal((await remote("recipient", `${shared}/artifacts`)).status, 404);

  const main = await ok(await call("admin", "/conversations/main", {}));
  const mainOwner = { profileId: id("admin"), assertCurrent() {} };
  const mainRoute = `/chats/${main.chatId}/share`;
  const sharedMain = `/shared/chats/${mainOwner.profileId}/${main.chatId}`;
  await sendSyntheticChatTurn(call, "admin", main.chatId, "Main message at the cutoff");
  const initialMainShare = (await ok(await remote("admin", mainRoute, "POST"))).share;
  await ok(await remote("recipient", `/shares/${initialMainShare.id}/claim`, "POST"));
  const mainAtCutoff = await texts(await remote("recipient", sharedMain));
  assert.ok(mainAtCutoff.includes("Main message at the cutoff"));
  assert.equal((await ok(await remote("admin", mainRoute, "POST"))).share.id, initialMainShare.id);
  await sendSyntheticChatTurn(call, "admin", main.chatId, "Later Main message");
  assert.deepEqual(await texts(await remote("recipient", sharedMain)), mainAtCutoff);
  assert.equal((await ok(await remote("admin", mainRoute, "POST"))).share.id, initialMainShare.id);
  const { chat: currentMain } = await ok(await call("admin", `/chats/${main.chatId}`));
  const [user, reply] = (currentMain.messages as ProtectedMessage[]).slice(-2);
  assert.ok(user?.role === "user" && reply?.role === "assistant");
  await ok(
    await call("admin", `/chats/${main.chatId}/messages/tail`, {
      method: "DELETE",
      headers: { "if-match": currentMain.version },
      body: { userMessageId: user.id, replyMessageId: reply.id },
    }),
    204,
  );
  assert.equal((await remote("recipient", sharedMain)).status, 404);
  await ok(await remote("admin", mainRoute, "DELETE"), 204);
  assert.equal((await remote("recipient", sharedMain)).status, 404);

  const goodEpoch = await epoch();
  await append("Visible only after explicit recovery");
  sql(`CREATE TRIGGER refuse_pin BEFORE UPDATE ON protected_chat_share_pins
    BEGIN SELECT RAISE(ABORT, 'synthetic pin refusal'); END`);
  try {
    assert.equal((await publish()).ok, false);
  } finally {
    sql("DROP TRIGGER refuse_pin");
  }
  const splitEpoch = await epoch();
  assert.ok(splitEpoch);
  assert.notEqual(splitEpoch, goodEpoch, "the native marker precedes the failed shared write");
  assert.equal((await read()).status, 404);
  await restart();
  bound = transport.bind(fixture.app, t.signal);
  assert.equal(await epoch(), splitEpoch);
  assert.equal((await read()).status, 404);
  assert.deepEqual(await texts(await call("owner", `/chats/${chat.id}`)), [
    "First published message",
    "Next message",
    "Visible only after explicit recovery",
  ]);
  assert.deepEqual((await ok(await publish())).share, originalShare);

  let revokedLinkId: string | undefined;
  for (const rotate of [true, false]) {
    const pending = holdNextNativeReply(
      t,
      (command) =>
        command.type === "session.entry.patch.commit" &&
        isRecord(command.input) &&
        isRecord(command.input.next) &&
        typeof command.input.next.protectedShareDisclosureEpoch === "string",
    );
    const reshare = publish();
    const release = await Promise.race([
      pending,
      reshare.then((response) => assert.fail(`Reshare returned early: ${response.status}`)),
    ]);
    try {
      await ok(
        await call("owner", rotate ? `${route}/recipients/${id("recipient")}` : route, {
          method: "DELETE",
        }),
        rotate ? 200 : 204,
      );
    } finally {
      release();
    }
    assert.equal((await reshare).status, 409);
    t.mock.restoreAll();
    assert.equal((await read("second")).status, 404);
    const current = (await ok(await call("owner", route))).share;
    if (rotate) {
      assert.notEqual(current.id, originalShare.id);
      revokedLinkId = current.id;
      assert.deepEqual(
        current.recipients,
        originalShare.recipients.filter(
          (grant: { personId: string }) => grant.personId !== id("recipient"),
        ),
      );
      assert.equal(
        (await remote("recipient", `/shares/${originalShare.id}/claim`, "POST")).status,
        404,
      );
      assert.deepEqual((await ok(await publish())).share, current);
      assert.equal((await read()).status, 404);
      assert.equal((await read("second")).status, 200);
    } else {
      assert.equal(current, null);
    }
  }
  const revokedEpoch = await epoch();
  assert.ok(revokedEpoch);
  assert.ok(revokedLinkId);
  sql(`CREATE TRIGGER refuse_pin_insert BEFORE INSERT ON protected_chat_share_pins
    BEGIN SELECT RAISE(ABORT, 'synthetic pin insert refusal'); END`);
  try {
    assert.equal((await publish()).ok, false);
    assert.equal((await ok(await call("owner", route))).share, null);
    assert.notEqual(await epoch(), undefined);
  } finally {
    sql("DROP TRIGGER refuse_pin_insert");
  }
  const { share: recreated } = await ok(await publish());
  assert.notEqual(recreated.id, revokedLinkId);
  const recreatedEpoch = await epoch();
  assert.ok(recreatedEpoch);
  assert.notEqual(recreatedEpoch, revokedEpoch);
  assert.deepEqual(recreated.recipients, []);
  await ok(await remote("recipient", `/shares/${recreated.id}/claim`, "POST"));
  assert.deepEqual(await texts(await read()), [
    "First published message",
    "Next message",
    "Visible only after explicit recovery",
  ]);
  assert.equal((await remote("second", `/shares/${revokedLinkId}/claim`, "POST")).status, 404);
  assert.equal((await read("second")).status, 404);
});

void test("chat downloads serve the original HEIC bytes with their detected image type", async (t) => {
  const { call, ok, stateDir, id } = await createSharingFixture(t);
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const filename = `attachment-${randomUUID()}.heic`;
  // The download sniffs the container brand. It does not decode the image.
  const bytes = Buffer.from("000000186674797068656963000000006d69663168656963", "hex");
  const files = await createAuthorizedUserFiles({
    usersRoot: await openProtectedMemberFilesRoot(stateDir),
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: 4096,
  });
  try {
    await files.write(`chats/${chat.id}/${filename}`, bytes);
  } finally {
    files.dispose();
  }
  const download = await call("owner", `/files/${chat.id}~${filename}`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "image/heic");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
});

void test("chat links grant live read-only access until revoked", async (t) => {
  const {
    stateDir,
    usersRoot,
    encryption,
    storageLimits,
    globalUsage,
    chats,
    databasePath,
    call,
    ok,
    errorCode,
    id,
    removeMember,
  } = await createSharingFixture(t);

  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const turn = async (text: string) => {
    const response = await call("owner", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  const ownerFiles = await createAuthorizedUserFiles({
    usersRoot,
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: 4096,
    encryption,
  });
  try {
    await ownerFiles.write(`${chatArtifactsDirectory(chat.id)}/notes.txt`, "Synthetic notes");
  } finally {
    ownerFiles.dispose();
  }
  await turn("First synthetic question");
  const upload = (name: string, text: string) => {
    const form = new FormData();
    form.set(
      "turn",
      JSON.stringify({
        provider: "sparky",
        model: "synthetic",
        requestId: randomUUID(),
        text: "",
      }),
    );
    form.append("file", new File([text], name, { type: "text/plain" }));
    return form;
  };
  const attached = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: upload("private.txt", "Synthetic protected document"),
  });
  assert.match(await attached.text(), /"type":"done"/u);
  const attachmentView = await ok(await call("owner", `/chats/${chat.id}`, {}));
  const attachment = attachmentView.chat.messages.find(
    (message: { attachments?: unknown }) => message.attachments,
  ).attachments[0];
  const previousLimit = storageLimits.userBytes;
  storageLimits.userBytes = 1;
  const quotaDenied = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: upload("quota.txt", "Hello"),
  });
  assert.equal(quotaDenied.status, 413);
  assert.equal(await errorCode(quotaDenied), "quota_exceeded");
  storageLimits.userBytes = previousLimit;

  const development = await call("development", `/shares/${"a".repeat(43)}/claim`, {
    method: "POST",
  });
  assert.equal(development.status, 403);
  assert.equal(await errorCode(development), "sharing_unavailable");

  assert.deepEqual(await ok(await call("owner", `/chats/${chat.id}/share`)), { share: null });
  const created = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  assert.ok(Value.Check(ProtectedChatShareResponseSchema, created));
  const share = created.share;
  assert.ok(share);
  assert.match(share.id, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(share.path, `/s/${share.id}`);
  assert.deepEqual(share.recipients, []);
  const again = await ok(await call("owner", `/chats/${chat.id}/share`));
  assert.equal(again.share.id, share.id);
  assert.equal((await call("recipient", `/chats/${chat.id}/share`)).status, 404);

  const shared = `/shared/chats/${id("owner")}/${chat.id}`;
  assert.equal((await call("recipient", shared)).status, 404);
  assert.equal((await call("recipient", `${shared}/files/${attachment.id}`, {})).status, 404);
  const claim = (member: Member, shareId: string) =>
    call(member, `/shares/${shareId}/claim`, { method: "POST" });
  const claimed = await ok(await claim("recipient", share.id));
  assert.ok(Value.Check(ProtectedShareClaimResponseSchema, claimed));
  assert.deepEqual(claimed, {
    access: "recipient",
    chat: {
      id: chat.id,
      title: claimed.chat.title,
      updatedAt: claimed.chat.updatedAt,
      owner: { personId: id("owner"), displayName: "Synthetic Owner" },
    },
  });
  assert.equal((await ok(await claim("owner", share.id))).access, "owner");
  assert.deepEqual(await ok(await claim("recipient", share.id)), claimed);

  const read = await ok(await call("recipient", shared));
  assert.ok(Value.Check(ProtectedSharedChatResponseSchema, read));
  assert.deepEqual(read.owner, { personId: id("owner"), displayName: "Synthetic Owner" });
  assert.match(JSON.stringify(read.chat.messages), /Synthetic reply to First synthetic question/u);
  const sharedAttachments = await ok(await call("recipient", shared, {}));
  assert.deepEqual(
    sharedAttachments.chat.messages.find(
      (message: { attachments?: unknown }) => message.attachments,
    ).attachments,
    [attachment],
  );
  assert.equal(
    await (await call("recipient", `${shared}/files/${attachment.id}`, {})).text(),
    "Synthetic protected document",
  );
  assert.equal((await call("outsider", `${shared}/files/${attachment.id}`, {})).status, 404);
  assert.equal((await call("recipient", `/files/${attachment.id}`, {})).status, 404);
  await turn("Second synthetic question");
  assert.match(
    JSON.stringify((await ok(await call("recipient", shared))).chat.messages),
    /Synthetic reply to Second synthetic question/u,
  );

  // A reply the owner sends from a side chat is plain parent text for everyone else.
  // Sending a reply to the main chat writes through the process-wide state directory.
  const ambientStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    process.env.OPENCLAW_STATE_DIR = ambientStateDir;
  });
  const { chat: side } = await ok(
    await call("owner", `/chats/${chat.id}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  const sideTurn = await call("owner", `/chats/${side.id}/turns`, {
    method: "POST",
    body: { text: "Side question", provider: "sparky", model: "synthetic" },
  });
  assert.equal(sideTurn.status, 200);
  await sideTurn.text();
  const sideReply = (await ok(await call("owner", `/chats/${side.id}`, {}))).chat.messages
    .toReversed()
    .find((message: { role: string }) => message.role === "assistant");
  await ok(
    await call("owner", `/chats/${side.id}/side/return`, {
      method: "POST",
      body: { requestId: randomUUID(), messageIds: [sideReply.id] },
    }),
  );
  const returned = (await ok(await call("owner", `/chats/${chat.id}`, {}))).chat.messages.at(-1);
  assert.deepEqual(returned.sideNote, { chatId: side.id, title: "Side chat" });
  const sharedReply = (await ok(await call("recipient", shared, {}))).chat.messages.at(-1);
  assert.equal(sharedReply.text, "Synthetic reply to Side question");
  assert.equal(sharedReply.sideNote, undefined);

  const artifacts = await ok(await call("recipient", `${shared}/artifacts`));
  assert.deepEqual(
    artifacts.artifacts.map((artifact: { kind: string; name: string; chatIds: string[] }) => [
      artifact.kind,
      artifact.name,
      artifact.chatIds,
    ]),
    [["file", "notes.txt", [chat.id]]],
  );
  const download = await call("recipient", `${shared}/files/${chat.id}~notes.txt`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "Synthetic notes");
  assert.equal((await call("recipient", `${shared}/files/${chat.id}~missing.txt`)).status, 404);
  assert.equal((await call("outsider", shared)).status, 404);
  assert.equal((await call("outsider", `${shared}/files/${chat.id}~notes.txt`)).status, 404);
  const listed = await ok(await call("recipient", "/shared/chats"));
  assert.ok(Value.Check(ProtectedSharedChatsResponseSchema, listed));
  assert.deepEqual(
    listed.chats.map((entry: { id: string }) => entry.id),
    [chat.id],
  );
  assert.deepEqual((await ok(await call("outsider", "/shared/chats"))).chats, []);

  // Grants are read-only: owner routes stay owner-scoped.
  for (const [pathname, method, body] of [
    [`/chats/${chat.id}`, "GET", undefined],
    [`/chats/${chat.id}/turns`, "POST", { text: "Hi", provider: "sparky", model: "synthetic" }],
    [`/chats/${chat.id}/title`, "PATCH", { title: "Taken" }],
    [`/chats/${chat.id}/share`, "DELETE", undefined],
    [`/files/${chat.id}~notes.txt`, "GET", undefined],
  ] as const) {
    assert.equal((await call("recipient", pathname, { method, body })).status, 404, pathname);
  }

  // The exported access owner agrees with the routes.
  const member = (name: Member) => ({ profileId: id(name), assertCurrent() {} });
  const target = { ownerProfileId: id("owner"), chatId: chat.id };
  const access = { stateDir, chats };
  assert.equal(await canMemberReadChat(access, member("recipient"), target), true);
  assert.equal(await canMemberReadChat(access, member("owner"), target), true);
  assert.equal(await canMemberReadChat(access, member("outsider"), target), false);
  assert.equal(
    await canMemberReadChatArtifact(access, member("recipient"), {
      ...target,
      kind: "file",
      id: `${chat.id}~notes.txt`,
    }),
    true,
  );
  assert.equal(
    await canMemberReadChatArtifact(access, member("recipient"), {
      ...target,
      kind: "file",
      id: `${randomUUID()}~notes.txt`,
    }),
    false,
  );

  // Renaming keeps the link and every grant.
  const { chat: current } = await ok(await call("owner", `/chats/${chat.id}`));
  await ok(
    await call("owner", `/chats/${chat.id}/title`, {
      method: "PATCH",
      body: { title: "Renamed synthetic chat" },
      headers: { "if-match": current.version },
    }),
  );
  assert.equal(
    (await ok(await call("recipient", "/shared/chats"))).chats[0].title,
    "Renamed synthetic chat",
  );
  assert.equal((await ok(await claim("second", share.id))).chat.title, "Renamed synthetic chat");
  const recipients = (await ok(await call("owner", `/chats/${chat.id}/share`))).share.recipients;
  assert.deepEqual(
    recipients.map((person: { personId: string }) => person.personId).toSorted(),
    [id("recipient"), id("second")].toSorted(),
  );
  const usage = await runProtectedSharing(
    stateDir,
    "protectedSharing.storageUsage",
    4096,
    () => {},
  );
  assert.deepEqual(
    usage.map((entry) => entry.profileId).toSorted(),
    [id("owner"), id("recipient"), id("second")].toSorted(),
  );

  // Removing one recipient rotates the link; the removed member cannot claim it again.
  const rotated = await ok(
    await call("owner", `/chats/${chat.id}/share/recipients/${id("recipient")}`, {
      method: "DELETE",
    }),
  );
  assert.notEqual(rotated.share.id, share.id);
  assert.deepEqual(
    rotated.share.recipients.map((person: { personId: string }) => person.personId),
    [id("second")],
  );
  assert.equal((await call("recipient", shared)).status, 404);
  const reclaim = await claim("recipient", share.id);
  assert.equal((await call("recipient", `${shared}/files/${attachment.id}`, {})).status, 404);
  assert.equal(reclaim.status, 404);
  assert.equal(await errorCode(reclaim), "share_not_found");
  assert.equal((await call("recipient", shared)).status, 404);
  await ok(await call("second", shared));

  // Disabling the link revokes everyone.
  await ok(await call("owner", `/chats/${chat.id}/share`, { method: "DELETE" }), 204);
  assert.equal((await call("second", shared)).status, 404);
  assert.equal((await call("second", `${shared}/files/${attachment.id}`, {})).status, 404);
  assert.deepEqual((await ok(await call("second", "/shared/chats"))).chats, []);
  assert.equal((await claim("second", rotated.share.id)).status, 404);

  // Deleting the chat denies immediately and removes its link.
  const reshared = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  await ok(await claim("second", reshared.share.id));
  const { chat: latest } = await ok(await call("owner", `/chats/${chat.id}`));
  await ok(
    await call("owner", `/chats/${chat.id}`, {
      method: "DELETE",
      headers: { "if-match": latest.version },
    }),
    200,
  );
  assert.equal((await call("second", shared)).status, 404);
  assert.equal((await call("owner", `/files/${attachment.id}`, {})).status, 404);
  assert.equal((await claim("second", reshared.share.id)).status, 404);
  const countRows = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return [
        db.prepare("SELECT count(*) AS count FROM protected_chat_shares").get()?.count,
        db.prepare("SELECT count(*) AS count FROM protected_chat_share_grants").get()?.count,
      ];
    } finally {
      db.close();
    }
  };
  assert.deepEqual(countRows(), [0, 0]);

  // Interrupted cleanup: link rows for a chat the owner no longer has expose nothing and are removed.
  const orphanChat = randomUUID();
  const orphanShare = randomBytes(32).toString("base64url");
  const fixture = new DatabaseSync(databasePath);
  try {
    fixture
      .prepare("INSERT INTO protected_chat_shares VALUES (?, ?, ?, ?)")
      .run(id("owner"), orphanChat, orphanShare, Date.now());
    fixture
      .prepare("INSERT INTO protected_chat_share_grants VALUES (?, ?, ?, ?)")
      .run(id("owner"), orphanChat, id("second"), Date.now());
  } finally {
    fixture.close();
  }
  assert.equal((await call("second", `/shared/chats/${id("owner")}/${orphanChat}`)).status, 404);
  assert.deepEqual((await ok(await call("second", "/shared/chats"))).chats, []);
  assert.deepEqual(countRows(), [0, 0]);

  // Removing either member from Alcove removes their links and grants.
  const { chat: next } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const nextShare = await ok(await call("owner", `/chats/${next.id}/share`, { method: "POST" }));
  await ok(await claim("recipient", nextShare.share.id));
  await ok(await claim("second", nextShare.share.id));
  await ok(
    await call("outsider", "/account/name", {
      method: "PUT",
      body: { displayName: "Synthetic Other" },
    }),
  );
  const pendingShare = async () => {
    const { chat: pending } = await ok(
      await call("outsider", "/chats", { method: "POST", body: {} }),
    );
    return (await ok(await call("outsider", `/chats/${pending.id}/share`, { method: "POST" })))
      .share;
  };
  const firstPending = await pendingShare();
  storageLimits.globalBytes = (await globalUsage()) + storageEntryOverheadBytes / 2;
  assert.equal((await claim("second", firstPending.id)).status, 413);
  await removeMember("recipient");
  assert.deepEqual(countRows(), [2, 1]);
  assert.equal((await claim("second", nextShare.share.id)).status, 404);
  await ok(await call("second", `/shared/chats/${id("owner")}/${next.id}`));
  await t.test(
    "member removal immediately releases a removed recipient's grant quota",
    async () => {
      await ok(await claim("second", firstPending.id));
    },
  );
  storageLimits.globalBytes = 50_000_000;
  await removeMember("owner");
  assert.equal((await call("second", `/shared/chats/${id("owner")}/${next.id}`)).status, 404);
  assert.deepEqual(
    (await ok(await call("second", "/shared/chats"))).chats.map(
      (item: { owner: { personId: string } }) => item.owner.personId,
    ),
    [id("outsider")],
  );
  assert.deepEqual(countRows(), [1, 1]);
});

void test("legacy public automation data remains private at the HTTP boundary", async (t) => {
  const runChatId = randomUUID();
  let checkedToolHistory = false;
  const { stateDir, databasePath, chats, call, ok, errorCode, id, restart } =
    await createSharingFixture(t, async (turn) => {
      const access = turn.sessionAccess;
      for (const action of ["history", "search"] as const) {
        assert.equal(
          await access.resolve({
            action,
            requesterSessionKey: turn.target.sessionKey,
            reference: runChatId,
          }),
          undefined,
        );
      }
      assert.ok(access.readTranscript);
      await assert.rejects(
        access.readTranscript(
          chats.scope({ profileId: id("owner"), assertCurrent() {} }, runChatId).sessionKey,
          runChatId,
        ),
        { code: "chat_conflict" },
      );
      checkedToolHistory = true;
    });
  const catalog = await ok(await call("owner", "/automations/catalog"));
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic legacy automation",
        instructions: "Summarize synthetic material.",
        whenToNotify: "Only when useful.",
        agentId: catalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  await runProtectedSharing(
    stateDir,
    "protectedSharing.publishAutomation",
    {
      profileId: id("owner"),
      automationId: automation.id,
      now: 1_000,
      storageOverheadBytes: storageEntryOverheadBytes,
    },
    () => {},
  );
  seedLegacyPublication(databasePath, automation.id, id("recipient"));

  const runId = randomUUID();
  const run = await commitProtectedAutomationFinishedResult(
    stateDir,
    {
      automationId: automation.id,
      definitionRevision: Number(automation.version),
      centralOwnerProfileId: id("owner"),
      jobId: automation.id,
      runAtMs: 1_000,
      runId,
      completedAtMs: 2_000,
      automationName: automation.name,
      privateFinalText: "Synthetic legacy result.",
      notify: true,
      transcript: { sessionKey: "synthetic-session-key", sessionId: randomUUID() },
    },
    {
      profileId: id("owner"),
      revalidate: async () => {},
      assertCurrent: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
      retainUncertainCommit: () => {},
    },
  );
  assert.equal(run.status, "created");
  if (run.status !== "created") {
    throw new Error("Synthetic legacy run was not stored.");
  }

  const ownerAuthority = { profileId: id("owner"), assertCurrent() {} };
  await chats.create(ownerAuthority, automation.name, automation.agentId, undefined, {
    chatId: runChatId,
    automationId: automation.id,
  });
  const scope = chats.scope(ownerAuthority, runChatId);
  await patchSessionEntryCore(scope, () => ({ protectedSdkJournalPending: undefined }));
  await appendTranscriptMessages(
    { ...scope, sessionId: runChatId },
    { messages: [{ message: { role: "user", content: "Synthetic legacy run input" } }] },
  );
  const lifecycle: ProtectedAutomationLifecycleAuthority = {
    profileId: id("owner"),
    revalidate: async () => {},
    assertCurrent() {},
    enrollPublication: () => ({ finish: () => {} }),
    reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
    reserveReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveBatchReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveRecipient: async () => ({ settle: () => {}, release: () => {} }),
    retireStorage: () => {},
    retainUncertainCommit: () => assert.fail("Unexpected lifecycle reconciliation."),
  };
  const writeLifecycle = (command: Parameters<typeof writeProtectedAutomationLifecycle>[1]) =>
    writeProtectedAutomationLifecycle(stateDir, command, lifecycle);
  assert.deepEqual(
    await writeLifecycle({
      kind: "provision",
      profileId: id("owner"),
      automationId: automation.id,
    }),
    { status: "committed" },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "queue",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      definitionRevision: Number(automation.version),
      contextAccess: "member",
      trigger: "manual",
      scheduledAtMs: 1_000,
      now: 1_001,
    }),
    {
      status: "committed",
      admission: { definitionRevision: Number(automation.version), contextAccess: "member" },
    },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "start",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      chatId: runChatId,
      now: 1_002,
    }),
    { status: "committed" },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "finish",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      now: 2_000,
      outcome: { status: "succeeded", resultId: run.id },
    }),
    { status: "committed" },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "deliver",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      now: 2_001,
    }),
    { status: "committed" },
  );
  await restart();
  await ok(await call("owner", "/me", {}));

  const legacySharingState = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return {
        publications: db
          .prepare(
            "SELECT automation_id, published_at FROM protected_automation_publications ORDER BY automation_id",
          )
          .all(),
        followers: db
          .prepare(
            "SELECT automation_id, profile_id, added_at FROM protected_automation_members WHERE role = 'follower' ORDER BY automation_id, profile_id",
          )
          .all(),
        subscriptions: db
          .prepare(
            "SELECT automation_id, profile_id, subscribed_at FROM protected_automation_subscriptions ORDER BY automation_id, profile_id",
          )
          .all(),
      };
    } finally {
      db.close();
    }
  };
  const retainedLegacySharingState = legacySharingState();
  const owner = await ok(await call("owner", `/automations/${automation.id}`, {}));
  assert.equal(owner.automation.id, automation.id);
  assert.deepEqual(
    (await ok(await call("owner", "/automations", {}))).automations
      .filter(({ managed }: { managed?: true }) => !managed)
      .map(({ id: automationId }: { id: string }) => automationId),
    [automation.id],
  );
  const publicCatalog = await ok(await call("owner", "/automations/catalog", {}));
  assert.deepEqual(publicCatalog.capabilities.automations.public, {
    publish: true,
    follow: true,
    notifications: true,
  });
  assert.deepEqual((await ok(await call("recipient", "/automations/public", {}))).automations, []);
  for (const [member, pathname, method, body] of [
    ["owner", `/automations/${automation.id}/publication`, "PUT", undefined],
    ["recipient", `/automations/${automation.id}/follow`, "PUT", undefined],
    ["recipient", `/automations/${automation.id}/notifications`, "PUT", { subscribed: true }],
    ["recipient", `/automations/public/${automation.id}/runs`, "GET", undefined],
    ["recipient", `/automations/public/${automation.id}/runs/${run.id}`, "GET", undefined],
  ] as const) {
    const response = await call(member, pathname, { method, body });
    assert.equal(response.status, 404, pathname);
    assert.equal(await errorCode(response), "not_found");
  }
  assert.deepEqual(legacySharingState(), retainedLegacySharingState);
  for (const pathname of [
    `/automations/${automation.id}`,
    `/automations/${automation.id}/runs`,
    `/automations/${automation.id}/runs/${run.id}`,
    `/automations/${automation.id}/run-history`,
  ]) {
    const response = await call("recipient", pathname, {});
    assert.equal(response.status, 404, pathname);
    assert.equal(await errorCode(response), "not_found");
  }
  assert.deepEqual(
    (await ok(await call("owner", `/automations/${automation.id}/runs`, {}))).runs.map(
      (entry: { id: string }) => entry.id,
    ),
    [run.id],
  );
  assert.deepEqual(
    (await ok(await call("owner", `/automations/${automation.id}/runs/${run.id}`, {}))).run.text,
    "Synthetic legacy result.",
  );
  assert.deepEqual(
    (await ok(await call("owner", `/automations/${automation.id}/run-history`, {}))).runs.map(
      (entry: { id: string }) => entry.id,
    ),
    [runId],
  );
  assert.deepEqual(
    (await ok(await call("owner", "/automations/inbox", {}))).entries.map(
      (entry: { runId: string }) => entry.runId,
    ),
    [runId],
  );
  // A legacy (non-isolated) run never gives followers a receipt.
  assert.deepEqual((await ok(await call("recipient", "/automations/inbox", {}))).entries, []);
  // A stale follower receipt from before isolation was required stays hidden, because the
  // public result it names is denied.
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(
      "INSERT INTO protected_automation_owner_inbox (run_id, automation_id, profile_id, result_id, created_at_ms, charged_bytes) VALUES (?, ?, ?, ?, 2001, 1)",
    ).run(runId, automation.id, id("recipient"), run.id);
  } finally {
    db.close();
  }
  assert.deepEqual((await ok(await call("recipient", "/automations/inbox", {}))).entries, []);
  assert.equal((await call("recipient", `/chats/${runChatId}`, {})).status, 404);
  const blocked = await call("owner", `/chats/${runChatId}`, {});
  assert.equal(blocked.status, 409);
  const error = await blocked.text();
  assert.match(error, /chat history is not available in the SDK journal/u);
  assert.doesNotMatch(error, /Synthetic legacy run input/u);
  assert.equal((await call("owner", `/chats/${runChatId}/share`, { method: "POST" })).status, 409);
  const { chat: source } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const toolRead = await call("owner", `/chats/${source.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Read the saved run history." },
  });
  assert.equal(toolRead.status, 200);
  assert.match(await toolRead.text(), /"type":"done"/u);
  assert.equal(checkedToolHistory, true);
  await ok(await call("owner", `/automations/${automation.id}/publication`, { method: "DELETE" }));
  assert.deepEqual(legacySharingState(), { publications: [], followers: [], subscriptions: [] });
});

void test("isolated automation publishing and follower notifications use current grants", async (t) => {
  const { call, ok, id } = await createSharingFixture(t);
  const catalog = await ok(await call("owner", "/automations/catalog", {}));
  assert.equal(catalog.capabilities.automations.contextAccess, true);
  assert.deepEqual(catalog.capabilities.automations.public, {
    publish: true,
    follow: true,
    notifications: true,
  });
  const draft = {
    name: "Synthetic public automation",
    instructions: "Summarize synthetic material.",
    whenToNotify: "After each run.",
    agentId: catalog.defaultAgentId,
    model: { provider: "sparky", id: "synthetic" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const validated = await ok(
    await call("owner", "/automations/drafts/validate", { method: "POST", body: draft }),
  );
  assert.equal(validated.draft.contextAccess, "member");
  const { automation: memberAutomation } = await ok(
    await call("owner", "/automations", { method: "POST", body: draft }),
    201,
  );
  assert.equal(memberAutomation.contextAccess, "member");
  assert.equal(
    (await call("owner", `/automations/${memberAutomation.id}/publication`, { method: "PUT" }))
      .status,
    404,
  );
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: { ...draft, contextAccess: "isolated" },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  assert.equal((await call("development", "/automations/public", {})).status, 403);
  assert.equal((await call("recipient", `${item}/follow`, { method: "PUT" })).status, 404);
  await ok(await call("owner", `${item}/publication`, { method: "PUT" }));
  const upgradeContext = (actor: "owner" | "recipient") =>
    call(actor, item, {
      method: "PATCH",
      headers: { "If-Match": automation.version },
      body: { contextAccess: "member" },
    });
  assert.equal((await upgradeContext("recipient")).status, 404);
  assert.equal((await upgradeContext("owner")).status, 409);
  const list = await ok(await call("recipient", "/automations/public", {}));
  assert.ok(Value.Check(ProtectedPublicAutomationsResponseSchema, list));
  const [published] = list.automations;
  assert.ok(published);
  assert.equal(published.id, automation.id);
  assert.equal(published.owner.personId, id("owner"));
  const followed = await ok(await call("recipient", `${item}/follow`, { method: "PUT" }));
  assert.ok(Value.Check(ProtectedPublicAutomationResponseSchema, followed));
  assert.equal(followed.automation.following, true);
  const subscribed = await ok(
    await call("recipient", `${item}/notifications`, { method: "PUT", body: { subscribed: true } }),
  );
  assert.equal(subscribed.automation.subscribed, true);
  await ok(await call("recipient", `${item}/follow`, { method: "DELETE" }), 204);
  assert.equal(
    (
      await call("recipient", `${item}/notifications`, {
        method: "PUT",
        body: { subscribed: true },
      })
    ).status,
    404,
  );
  await ok(await call("owner", `${item}/publication`, { method: "DELETE" }));
  assert.deepEqual((await ok(await call("recipient", "/automations/public", {}))).automations, []);
  const upgraded = await ok(await upgradeContext("owner"));
  assert.equal(upgraded.automation.contextAccess, "member");
  assert.equal(upgraded.automation.id, automation.id);
  assert.deepEqual(upgraded.automation.schedule, automation.schedule);
  assert.equal((await call("owner", `${item}/publication`, { method: "PUT" })).status, 404);
});

void nodeTest.skip("retired public automation behavior is no longer a contract", async (t) => {
  const {
    app,
    stateDir,
    storageLimits,
    globalUsage,
    databasePath,
    call,
    ok,
    errorCode,
    id,
    removeMember,
  } = await createSharingFixture(t);
  const pub = (
    member: Member,
    pathname: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call(member, pathname, init);
  const legacyCatalog = await ok(await call("owner", "/automations/catalog"));
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic public digest",
        instructions: "Summarize synthetic updates.",
        whenToNotify: "Only when useful.",
        agentId: legacyCatalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;

  // Clients without automations-public-v1 keep the earlier contract.
  for (const [pathname, method] of [
    ["/automations/public", "GET"],
    [`${item}/publication`, "PUT"],
    [`${item}/follow`, "PUT"],
    [`${item}/notifications`, "PUT"],
  ] as const) {
    const body = method === "PUT" ? { subscribed: true } : undefined;
    assert.equal((await call("owner", pathname, { method, body })).status, 404, pathname);
  }
  const catalog = await ok(await pub("owner", "/automations/catalog"));
  assert.ok(Value.Check(ProtectedAutomationCatalogSchema, catalog));
  const { public: marker, ...automations } = catalog.capabilities.automations;
  assert.deepEqual(marker, { publish: true, follow: true, notifications: true });
  assert.deepEqual(
    { ...catalog, capabilities: { ...catalog.capabilities, automations } },
    {
      ...legacyCatalog,
    },
  );
  assert.deepEqual(
    (await ok(await pub("development", "/automations/catalog"))).capabilities.automations.public,
    { publish: false, follow: false, notifications: false },
  );
  const development = await pub("development", `${item}/publication`, { method: "PUT" });
  assert.equal(development.status, 403);
  assert.equal(await errorCode(development), "sharing_unavailable");
  assert.equal((await ok(await pub("owner", item))).automation.publication, null);

  // Only the owner publishes; following needs a publication.
  assert.equal((await pub("recipient", `${item}/follow`, { method: "PUT" })).status, 404);
  assert.equal((await pub("recipient", `${item}/publication`, { method: "PUT" })).status, 404);
  const published = await ok(await pub("owner", `${item}/publication`, { method: "PUT" }));
  assert.ok(Value.Check(ProtectedAutomationResponseSchema, published));
  const publishedAt = published.automation.publication?.publishedAt;
  assert.ok(publishedAt);
  assert.deepEqual(published.automation.publication, { publishedAt, followers: 0 });
  assert.deepEqual(
    (await ok(await pub("owner", `${item}/publication`, { method: "PUT" }))).automation.publication,
    { publishedAt, followers: 0 },
  );
  const { publication: _, ...legacyRecord } = published.automation;
  assert.deepEqual((await ok(await call("owner", item))).automation, legacyRecord);
  assert.deepEqual((await ok(await call("owner", "/automations"))).automations, [legacyRecord]);

  const server = createProtectedServer("https://alcove.example", app.fetch);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const followUrl = `http://127.0.0.1:${address.port}/api/protected/v1${item}/follow`;
  const followHeaders = {
    origin: "https://alcove.example",
    "x-test-subject": subjects.recipient,
    "x-grogu-profile": id("recipient"),
  };
  try {
    for (const [contentType, body, subscribed] of [
      [undefined, undefined, false],
      ["application/json", undefined, false],
      ["application/json", "{}", false],
      ["application/json", '{"subscribed":true}', true],
      ["application/json", '{"subscribed":false}', false],
    ] as const) {
      const response = await fetch(followUrl, {
        method: "PUT",
        headers: { ...followHeaders, ...(contentType ? { "content-type": contentType } : {}) },
        body,
      });
      assert.equal((await ok(response)).automation.subscribed, subscribed);
      await ok(await fetch(followUrl, { method: "DELETE", headers: followHeaders }), 204);
    }
    for (const [contentType, body, status] of [
      [undefined, "not json", 400],
      ["application/json", "not json", 400],
      ["application/json", " ".repeat(48_001), 413],
    ] as const) {
      const response = await fetch(followUrl, {
        method: "PUT",
        headers: { ...followHeaders, ...(contentType ? { "content-type": contentType } : {}) },
        body,
      });
      assert.equal(response.status, status);
      assert.equal(
        await errorCode(response),
        status === 413 ? "request_too_large" : "invalid_request",
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  const listed = await ok(await pub("recipient", "/automations/public"));
  assert.ok(Value.Check(ProtectedPublicAutomationsResponseSchema, listed));
  const expected = {
    id: automation.id,
    name: automation.name,
    instructions: automation.instructions,
    whenToNotify: automation.whenToNotify,
    schedule: automation.schedule,
    state: automation.state,
    nextCheckAt: null,
    owner: { personId: id("owner"), displayName: "Synthetic Owner" },
    publishedAt,
    followers: 0,
    following: false,
    subscribed: false,
  };
  assert.deepEqual(listed.automations, [expected]);
  assert.deepEqual((await ok(await pub("owner", "/automations/public"))).automations, [expected]);

  // Following starts unsubscribed; notifications are a follower opt-in.
  const followed = await ok(await pub("recipient", `${item}/follow`, { method: "PUT" }));
  assert.ok(Value.Check(ProtectedPublicAutomationResponseSchema, followed));
  assert.deepEqual(followed.automation, { ...expected, followers: 1, following: true });
  assert.equal((await pub("owner", `${item}/follow`, { method: "PUT" })).status, 404);
  const invalidFollow = await pub("second", `${item}/follow`, {
    method: "PUT",
    body: { subscribed: "yes" },
  });
  assert.equal(invalidFollow.status, 400);
  await ok(await pub("second", `${item}/follow`, { method: "PUT", body: { subscribed: true } }));
  const subscribed = await ok(
    await pub("recipient", `${item}/notifications`, { method: "PUT", body: { subscribed: true } }),
  );
  assert.deepEqual(subscribed.automation, {
    ...expected,
    followers: 2,
    following: true,
    subscribed: true,
  });
  assert.equal(
    (
      await pub("outsider", `${item}/notifications`, {
        method: "PUT",
        body: { subscribed: true },
      })
    ).status,
    404,
  );
  assert.deepEqual((await ok(await pub("owner", item))).automation.publication, {
    publishedAt,
    followers: 2,
  });
  await ok(
    await pub("recipient", `${item}/notifications`, { method: "PUT", body: { subscribed: false } }),
  );

  // Followers read runs and results under the owner; owner routes stay owner-only.
  const run = await commitProtectedAutomationFinishedResult(
    stateDir,
    {
      automationId: automation.id,
      definitionRevision: 1,
      centralOwnerProfileId: id("owner"),
      jobId: "synthetic-job",
      runAtMs: 1_000,
      runId: randomUUID(),
      completedAtMs: 2_000,
      automationName: automation.name,
      privateFinalText: "Synthetic run result.",
      transcript: { sessionKey: "synthetic-session-key", sessionId: randomUUID() },
    },
    {
      profileId: id("owner"),
      revalidate: async () => {},
      assertCurrent: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
      retainUncertainCommit: () => {},
    },
  );
  assert.equal(run.status, "created");
  const runId = run.status === "created" ? run.id : "";
  const member = (name: Member) => ({ profileId: id(name), assertCurrent() {} });
  const access = (name: Member) => canMemberReadAutomation(stateDir, member(name), automation.id);
  const runAccess = (name: Member, target = runId) =>
    canMemberReadAutomationRun(stateDir, member(name), {
      automationId: automation.id,
      runId: target,
    });
  const asOwner = { ownerProfileId: id("owner"), relation: "owner" };
  const asFollower = { ownerProfileId: id("owner"), relation: "follower" };
  assert.deepEqual(await access("owner"), asOwner);
  assert.deepEqual(await access("recipient"), asFollower);
  assert.equal(await access("outsider"), undefined);
  assert.deepEqual(await runAccess("recipient"), asFollower);
  assert.equal(await runAccess("recipient", randomUUID()), undefined);
  assert.equal(await runAccess("outsider"), undefined);
  const runs = `${item}/runs`;
  for (const pathname of [runs, `${runs}/${runId}`]) {
    assert.deepEqual(
      await ok(await call("recipient", pathname, {})),
      await ok(await call("owner", pathname, {})),
    );
  }
  for (const [name, pathname] of [
    ["outsider", runs],
    ["recipient", `${runs}/${randomUUID()}`],
  ] as const) {
    const denied = await call(name, pathname, {});
    assert.equal(denied.status, 404, `${name} ${pathname}`);
    assert.equal(await errorCode(denied), "not_found");
  }
  for (const [pathname, method, body] of [
    [item, "GET", undefined],
    [item, "PATCH", { name: "Taken" }],
    [`${item}/publication`, "DELETE", undefined],
  ] as const) {
    const headers = { "if-match": legacyRecord.version };
    assert.equal(
      (await pub("recipient", pathname, { method, body, headers })).status,
      404,
      pathname,
    );
  }

  // Owner edits keep the publication and its followers.
  const renamed = await ok(
    await pub("owner", item, {
      method: "PATCH",
      body: { name: "Renamed public digest" },
      headers: { "if-match": legacyRecord.version },
    }),
  );
  assert.deepEqual(renamed.automation.publication, { publishedAt, followers: 2 });
  assert.equal(
    (await ok(await pub("second", "/automations/public"))).automations[0].name,
    "Renamed public digest",
  );
  const usage = await runProtectedSharing(
    stateDir,
    "protectedSharing.storageUsage",
    4096,
    () => {},
  );
  assert.deepEqual(
    usage
      .filter((entry) => entry.id.startsWith("automation-"))
      .map((entry) => entry.profileId)
      .toSorted(),
    [id("owner"), id("recipient"), id("second")].toSorted(),
  );

  // Leaving stops access and notifications; unpublishing removes every follower.
  await ok(await pub("second", `${item}/follow`, { method: "DELETE" }), 204);
  assert.equal(await access("second"), undefined);
  assert.equal(
    (await ok(await pub("second", "/automations/public"))).automations[0].following,
    false,
  );
  const unpublished = await ok(await pub("owner", `${item}/publication`, { method: "DELETE" }));
  assert.equal(unpublished.automation.publication, null);
  assert.equal(await access("recipient"), undefined);
  assert.equal(await runAccess("recipient"), undefined);
  assert.equal((await call("recipient", runs, {})).status, 404);
  const unavailable = await pub("recipient", "/automations/public");
  assert.equal(unavailable.status, 503);
  assert.equal(await errorCode(unavailable), "public_automations_unavailable");
  const countRows = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return [
        "SELECT count(*) AS count FROM protected_automation_publications",
        "SELECT count(*) AS count FROM protected_automation_subscriptions",
        "SELECT count(*) AS count FROM protected_automation_members WHERE role = 'follower'",
      ].map((query) => db.prepare(query).get()?.count);
    } finally {
      db.close();
    }
  };
  assert.deepEqual(countRows(), [0, 0, 0]);

  // Unpublishing and member removal retire exactly the ledger entries they delete.
  // The ledger retires by entry identity; removal does not need the measured bytes.
  const sorted = (entries: readonly { id: string; profileId: string }[]) =>
    entries
      .filter((entry) => entry.id.startsWith("automation-"))
      .map((entry) => ({ id: entry.id, profileId: entry.profileId }))
      .toSorted((a, b) => a.id.localeCompare(b.id));
  const sharingEntries = async () =>
    sorted(await runProtectedSharing(stateDir, "protectedSharing.storageUsage", 4096, () => {}));
  await ok(await pub("owner", `${item}/publication`, { method: "PUT" }));
  await ok(await pub("second", `${item}/follow`, { method: "PUT" }));
  const charged = await sharingEntries();
  assert.deepEqual(
    charged.map((entry) => entry.profileId),
    [id("second"), id("owner")],
  );
  const unpublishedEntries = await runProtectedSharing(
    stateDir,
    "protectedSharing.unpublishAutomation",
    { profileId: id("owner"), automationId: automation.id, storageOverheadBytes: 4096 },
    () => {},
  );
  assert.deepEqual(sorted(unpublishedEntries ?? []), charged);
  assert.deepEqual(await sharingEntries(), []);

  // Removing a follower or the owner from Alcove removes their access.
  await ok(await pub("owner", `${item}/publication`, { method: "PUT" }));
  await ok(await pub("second", `${item}/follow`, { method: "PUT", body: { subscribed: true } }));
  await ok(await pub("outsider", `${item}/follow`, { method: "PUT", body: { subscribed: true } }));
  storageLimits.globalBytes = (await globalUsage()) + storageEntryOverheadBytes / 2;
  assert.equal((await pub("recipient", `${item}/follow`, { method: "PUT" })).status, 413);
  await removeMember("second");
  await t.test("member removal immediately releases a removed follower's quota", async () => {
    await ok(await pub("recipient", `${item}/follow`, { method: "PUT" }));
  });
  storageLimits.globalBytes = 50_000_000;
  await ok(await pub("recipient", `${item}/follow`, { method: "DELETE" }), 204);
  const exactEntries = async () =>
    (
      await runProtectedSharing(
        stateDir,
        "protectedSharing.storageUsage",
        storageEntryOverheadBytes,
        () => {},
      )
    )
      .filter((entry) => entry.id.startsWith("automation-"))
      .toSorted((a, b) => a.id.localeCompare(b.id));
  const ownerEntries = await exactEntries();
  assert.deepEqual(
    ownerEntries.map((entry) => entry.profileId),
    [id("outsider"), id("owner")],
  );
  const ownerAdmission = (await listProtectedAdmissions(stateDir)).find(
    (entry) => entry.subject === subjects.owner,
  );
  assert.ok(ownerAdmission);
  // The committed receipt carries the exact quota entries of the publication and its follows;
  // the uncertain-commit recovery settles from the same receipt.
  const retired: { id: string; profileId: string }[] = [];
  const retiredChanges: StoredDataRetirement[] = [];
  await removeProtectedAdmission(
    stateDir,
    { id: ownerAdmission.id, issuer: "https://access.example", ownerSubject: subjects.admin },
    () => {},
    (_subject, _profileId, _automations, changes) => retiredChanges.push(...changes),
    () => {},
    {
      profileId: id("owner"),
      admissionRevision: ownerAdmission.revision,
      revalidate: async () => {},
      assertWritersStopped: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      retireStorage: (entries) => retired.push(...entries),
      retainUncertainRemovalCommit: () => assert.fail("Removal should commit."),
    },
  );
  assert.deepEqual(sorted(retired), []);
  assert.deepEqual(
    retiredChanges.toSorted((a, b) => a.removed.id.localeCompare(b.removed.id)),
    ownerEntries.map((removed) => ({ removed })),
  );
  assert.equal(await access("outsider"), undefined);
  assert.deepEqual((await ok(await pub("outsider", "/automations/public"))).automations, []);
  assert.deepEqual(countRows(), [0, 0, 0]);
});

void test("deleting a published automation unpublishes it and removes its followers", async (t) => {
  const { app, stateDir, databasePath, call, ok, id } = await createSharingFixture(t);
  const pub = (
    member: Member,
    pathname: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call(member, pathname, init);
  const catalog = await ok(await pub("owner", "/automations/catalog"));
  const { automation } = await ok(
    await pub("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic doomed digest",
        instructions: "Summarize synthetic updates.",
        whenToNotify: "Only when useful.",
        agentId: catalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  const version = automation.version;
  await runProtectedSharing(
    stateDir,
    "protectedSharing.publishAutomation",
    {
      profileId: id("owner"),
      automationId: automation.id,
      now: 1_000,
      storageOverheadBytes: storageEntryOverheadBytes,
    },
    () => {},
  );
  seedLegacyPublication(databasePath, automation.id, id("recipient"));
  const member = (name: Member) => ({ profileId: id(name), assertCurrent() {} });
  await app.startAutomations(() => {});

  // The deletion plan retires the publication and follow ledger entries with the definition.
  const sorted = (entries: readonly { id: string; profileId: string }[]) =>
    entries
      .filter((entry) => entry.id.startsWith("automation-"))
      .map((entry) => ({ id: entry.id, profileId: entry.profileId }))
      .toSorted((a, b) => a.id.localeCompare(b.id));
  const charged = sorted(
    await runProtectedSharing(stateDir, "protectedSharing.storageUsage", 4096, () => {}),
  );
  assert.deepEqual(
    charged.map((entry) => entry.profileId),
    [id("recipient"), id("owner")],
  );
  const plan = await runOpenClawStateWorkerOperation(
    captureProtectedStateWorkerContext(stateDir),
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.prepare",
        input: {
          command: {
            kind: "remove",
            profileId: id("owner"),
            automationId: automation.id,
            expectedRevision: Number(version),
          },
          entryOverheadBytes: 4096,
        },
      }),
  );
  assert.equal(plan.status, "prepared");
  assert.deepEqual(sorted(plan.status === "prepared" ? plan.write.retired : []), charged);

  const remove = (name: Member) =>
    pub(name, item, { method: "DELETE", headers: { "if-match": version } });
  assert.equal((await remove("recipient")).status, 404);
  await ok(await remove("owner"), 204);
  assert.equal(
    await canMemberReadAutomation(stateDir, member("recipient"), automation.id),
    undefined,
  );
  assert.deepEqual((await ok(await pub("recipient", "/automations/public"))).automations, []);
  assert.deepEqual(
    await runProtectedSharing(stateDir, "protectedSharing.storageUsage", 4096, () => {}),
    [],
  );
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    // Started automations provision each human's managed Research, so count only this definition.
    assert.deepEqual(
      [
        "protected_automation_publications",
        "protected_automation_subscriptions",
        "protected_automation_members",
      ].map(
        (table) =>
          db
            .prepare(`SELECT count(*) AS count FROM ${table} WHERE automation_id = ?`)
            .get(automation.id)?.count,
      ),
      [0, 0, 0],
    );
  } finally {
    db.close();
  }
});

void test("reused files and widgets remain available in shared chats", async (t) => {
  const { call, ok, id, chats, restart, usersRoot, encryption } = await createSharingFixture(
    t,
    undefined,
    undefined,
    { maxFileBytes: null },
  );
  const authority = { profileId: id("owner"), assertCurrent() {} };
  const source = await chats.create(authority);
  const destination = await chats.create(authority);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: authority.profileId,
    assertCurrent() {},
    maxBytes: null,
    encryption,
  });
  t.after(() => files.dispose());
  const widget = await createCanvasDocument(
    { title: "Synthetic widget", html: "<p>Source widget bytes</p>" },
    { storage: { files, directory: `chats/${source.id}/widgets` } },
  );
  const action = (chatId: string, body: object) =>
    call("owner", `/chats/${chatId}/files`, { method: "POST", body });
  const create = (chatId: string, content: string) =>
    action(chatId, { action: "create", filename: "notes.txt", encoding: "utf8", content });
  const link = (chatId: string, artifact: { id: string; version: string }) =>
    action(chatId, { action: "attach", id: artifact.id, expectedVersion: artifact.version });
  const { artifact: file } = await ok(await create(source.id, "Source file bytes"));
  const { artifact: publicFile } = await ok(await create(destination.id, "Public file bytes"));
  const library = await ok(await call("owner", "/artifacts", {}));
  const widgetArtifact = library.artifacts.find(
    (artifact: { widgetId?: string }) => artifact.widgetId === widget.id,
  );
  assert.ok(widgetArtifact);
  await ok(await link(destination.id, file));
  await ok(await link(destination.id, widgetArtifact));
  const { share } = await ok(
    await call("owner", `/chats/${destination.id}/share`, { method: "POST" }),
  );
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  await restart();

  const shared = `/shared/chats/${authority.profileId}/${destination.id}`;
  const listed = await ok(await call("recipient", `${shared}/artifacts`, {}));
  assert.deepEqual(
    listed.artifacts.map((artifact: { id: string }) => artifact.id).toSorted(),
    [file.id, publicFile.id, widgetArtifact.id].toSorted(),
  );
  assert.equal(
    await (await call("recipient", `${shared}/artifacts/${file.id}/download`, {})).text(),
    "Source file bytes",
  );
  await ok(await call("recipient", `${shared}/artifacts/${widgetArtifact.id}/widget`, {}));

  const fresh = await chats.create(authority);
  const { artifact: freshFile } = await ok(await create(fresh.id, "Fresh file bytes"));
  const { artifact: reused } = await ok(await link(destination.id, freshFile));
  assert.deepEqual(reused.chatIds.toSorted(), [destination.id, fresh.id].toSorted());
  const { artifact: updated } = await ok(
    await action(fresh.id, {
      action: "update",
      id: publicFile.id,
      expectedVersion: publicFile.version,
      encoding: "utf8",
      content: "Updated from another chat",
    }),
  );
  assert.equal(
    await (await call("recipient", `${shared}/artifacts/${updated.id}/download`, {})).text(),
    "Updated from another chat",
  );
});

void test("cross-chat history holds every exact target through detached delivery and refuses closed sources", async (t) => {
  const fixture = await createSharingFixture(t);
  const { call, ok, id, chats, stateDir, useCanonicalTurns, restart } = fixture;
  const { chatId: mainId } = await ok(await call("owner", "/conversations/main", {}));
  const authority = { profileId: id("owner"), assertCurrent() {} };
  const [firstOrdinary, secondOrdinary, unrelated] = await Promise.all([
    chats.create(authority),
    chats.create(authority),
    chats.create(authority),
  ]);
  const targets = [mainId, firstOrdinary.id, secondOrdinary.id].map((chatId, index) => ({
    ownerProfileId: authority.profileId,
    chatId,
    text: `Synthetic target ${index} transcript, not the requesting chat.`,
  }));
  const source = await chats.create(authority);
  for (const { chatId, text } of targets) {
    const seeded = await call("owner", `/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(seeded.status, 200);
    assert.match(await seeded.text(), /"type":"done"/u);
  }
  const delivered = createDeferredCore<string>();
  const finish = createDeferredCore();
  const results: string[] = [];
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", async (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    const result = body.messages.at(-1);
    if (isRecord(result) && result.role === "tool") {
      const entries = body.messages.slice(-targets.length);
      assert.ok(entries.every((entry) => isRecord(entry) && entry.role === "tool"));
      const output = JSON.stringify(entries);
      results.push(output);
      if (results.length === 1) {
        delivered.resolve(output);
        await finish.promise;
      }
      respond({ content: "Synthetic answer." }, true);
      return;
    }
    respond(
      {
        tool_calls: targets.map(({ chatId }, index) => ({
          index,
          id: `synthetic-history-${results.length}-${index}`,
          type: "function",
          function: {
            name: "sessions_history",
            arguments: JSON.stringify({ sessionKey: chatId }),
          },
        })),
      },
      false,
    );
  });
  useCanonicalTurns(canonical.turns);
  await restart();
  await connectSyntheticCopilot(stateDir, authority.profileId);
  const { app } = fixture;
  const readFromSource = () =>
    call("owner", `/chats/${source.id}/turns`, {
      method: "POST",
      body: { text: "Read the requested chat histories.", provider: "sparky", model: "synthetic" },
    });
  const first = await readFromSource();
  let closing: Promise<Awaited<ReturnType<typeof app.chatDisclosures.closeTrackedAdmission>>[]>;
  try {
    assert.equal(first.status, 200);
    const output = await delivered.promise;
    for (const { text } of targets) {
      assert.ok(output.includes(text));
    }
    await first.body?.cancel();
    for (const target of targets) {
      assert.equal(app.chatDisclosures.hasActive(target), true);
    }
    let drained = 0;
    closing = Promise.all(
      targets.map(async (target) => {
        const closed = await app.chatDisclosures.closeTrackedAdmission(target, t.signal);
        drained++;
        return closed;
      }),
    );
    const otherClosed = await app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId: authority.profileId, chatId: unrelated.id },
      t.signal,
    );
    assert.equal(otherClosed.status, "closed");
    otherClosed.reopen();
    assert.equal(drained, 0);
  } finally {
    finish.resolve();
  }
  const closed = await closing;
  assert.ok(closed.every((entry) => entry.status === "closed"));
  assert.ok(
    (await chats.read(authority, source.id)).messages.some(
      (message) => message.text === "Synthetic answer.",
    ),
    "The detached requesting turn saved its answer before the targets drained.",
  );
  const readAgain = async () => {
    const response = await readFromSource();
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"type":"done"/u, JSON.stringify(canonical.errors));
    assert.ok(results.at(-1));
    return results.at(-1)!;
  };
  try {
    const output = await readAgain();
    for (const { text } of targets) {
      assert.ok(!output.includes(text));
    }
  } finally {
    for (const entry of closed) {
      entry.reopen();
    }
  }
});

void test("shared recipients see which tools ran but not the owner's step details", async (t) => {
  const connectors = [
    ["recent_messages", "call_messages", "done", "Reading Messages", "Messages"],
    ["gmail_search_threads", "call_gmail", "failed", "Searching Gmail", "Gmail"],
    ["calendar_list_events", "call_calendar", "done", "Reading calendar events", "Calendar"],
  ] as const;
  const connectorRows = connectors.map(([, id, status, label, tool]) => ({
    id,
    kind: "tool" as const,
    label,
    tool,
    status,
  }));
  const connectorFinishedAt = Date.now();
  const { call, ok, id: profileId, useCanonicalTurns } = await createSharingFixture(t);
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    run: (turn) =>
      publishSyntheticReply(turn, "Synthetic final reply", {
        activity: [
          {
            id: "call_search",
            kind: "search",
            label: "Searching the web",
            status: "done",
            tool: "Web search",
            finishedAt: connectorFinishedAt,
            detail: { query: "owner private query", count: 1 },
          },
          ...connectorRows.map((row) => ({
            ...row,
            finishedAt: connectorFinishedAt,
            ...(row.id === "call_gmail" ? { detail: { failure: "unavailable" as const } } : {}),
          })),
        ],
      }),
    async steer() {
      assert.fail("This fixture does not steer turns.");
    },
  });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const turn = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { text: "Synthetic question", provider: "sparky", model: "synthetic" },
  });
  assert.match(await turn.text(), /"type":"done"/u);
  const { share } = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const activity = (body: { chat: { messages: { activity?: ProtectedActivity[] }[] } }) =>
    body.chat.messages.flatMap((message) => message.activity ?? []);
  const owned = activity(await ok(await call("owner", `/chats/${chat.id}`, {})));
  assert.deepEqual(owned, [
    {
      id: "call_search",
      kind: "search",
      label: "Searching the web",
      status: "done",
      tool: "Web search",
      finishedAt: owned[0]?.finishedAt,
      detail: { query: "owner private query", count: 1 },
    },
    ...connectorRows.map((row) => ({
      ...row,
      finishedAt: connectorFinishedAt,
      ...(row.id === "call_gmail" ? { detail: { failure: "unavailable" as const } } : {}),
    })),
  ]);
  assert.ok(Number.isSafeInteger(owned[0]?.finishedAt));
  const sharedRoute = `/shared/chats/${profileId("owner")}/${chat.id}`;
  const shared = await ok(await call("recipient", sharedRoute, {}));
  assert.ok(Value.Check(ProtectedSharedChatResponseSchema, shared));
  assert.deepEqual(activity(shared), [
    {
      id: "call_search",
      kind: "search",
      label: "Searching the web",
      status: "done",
      tool: "Web search",
    },
    ...connectorRows,
  ]);
});
void test("the revocable reports grant reads all members' reports and the owner's chat", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const reportReader = () =>
    createProtectedReportReader({ digest, ownerSubject: subjects.admin, testClientId });
  const { call, ok, stateDir, id, restart, seedJournal, databasePath } = await createSharingFixture(
    t,
    undefined,
    undefined,
    { reportReader: reportReader() },
  );
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const profileId = id("admin");
  await seedJournal("admin", chatId, "Synthetic question", "Synthetic answer", {
    toolInvocation: {
      toolCallId: "synthetic-call",
      toolName: "lookup",
      arguments: {
        query: `Synthetic tool input ${token}\nCookie: session=synthetic-cookie-secret`,
      },
    },
    reply: {
      activity: [
        {
          id: "synthetic-call",
          kind: "tool",
          label: "Looking up information",
          tool: "lookup",
          status: "done",
        },
      ],
    },
  });
  const owned = await ok(await call("admin", `/chats/${chatId}`));
  const responseId: string = owned.chat.messages.at(-1).id;
  const now = Date.now();
  const runId = randomUUID();
  const requestId = randomUUID();
  const diagnostic = "TypeError: HTTP 400: unsupported_parameter: Synthetic provider refusal";
  const recordRun = (memberProfileId: string, turnId: string, request: string, at = now) =>
    recordProtectedUsage(stateDir, {
      profileId: memberProfileId,
      runId: turnId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 1,
      failed: true,
      now: at,
      telemetry: {
        id: turnId,
        profileId: memberProfileId,
        memberLabel: "Synthetic member",
        createdAt: at,
        origin: "chat",
        agentId: "grogu",
        status: "failed",
        chatId,
        responseId,
        errorCode: "provider_failed",
        errorDiagnostic: diagnostic,
        reasoningSummaryChars: null,
        admissionMs: 3,
        providerStartMs: 7,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 42,
        files: [],
        requests: [
          {
            requestId: request,
            provider: "sparky",
            model: "synthetic",
            outcome: "failed",
            usageSource: null,
            wallDurationMs: 35,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
        ],
        storageOverheadBytes: 0,
      },
    });
  await recordRun(profileId, runId, requestId, now - 91 * 86_400_000);
  await recordRun(id("owner"), randomUUID(), randomUUID());
  const orphanedRunId = randomUUID();
  await recordRun(id("recipient"), orphanedRunId, randomUUID());
  const description = "The research result was not specific.";
  const seed = (memberProfileId: string, reportDescription = description) =>
    submitProtectedFeedbackReport(stateDir, {
      profileId: memberProfileId,
      memberLabel: "Synthetic member",
      chatId,
      responseId,
      submissionId: randomUUID(),
      category: "other",
      description: reportDescription,
      now: Date.now(),
      storageOverheadBytes: 1024,
    });
  const seeded = await seed(profileId);
  const foreign = await seed(id("owner"), `${"x".repeat(125)} ${token}`);
  assert.ok(seeded.kind === "created" && foreign.kind === "created");
  const db = new DatabaseSync(databasePath);
  try {
    // Member removal keeps aggregate rows, but clears their chat association.
    db.prepare(
      "UPDATE protected_feedback_runs SET chat_id = NULL, response_id = NULL WHERE id = ?",
    ).run(orphanedRunId);
  } finally {
    db.close();
  }
  const route = "/report-reader/reports";
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await call("owner", route, { headers })).status, 404);
  assert.equal((await call("development", route)).status, 404);
  assert.equal(
    (await call("development", `${route}/${seeded.report.id}/chat`, { headers })).status,
    404,
  );
  assert.equal((await call("development", "/admin/reports", { headers })).status, 403);
  const list = await ok(await call("development", route, { headers }));
  assert.deepEqual(
    new Set(list.reports.map((report: { id: string }) => report.id)),
    new Set([seeded.report.id, foreign.report.id]),
  );
  assert.equal(list.openCount, 2);
  assert.equal(
    list.reports.find((report: { id: string }) => report.id === foreign.report.id)?.excerpt,
    `${"x".repeat(125)} ***`,
  );
  const member = await ok(await call("development", `${route}/${foreign.report.id}`, { headers }));
  assert.equal(member.transcript, undefined);
  assert.equal(member.telemetry.traceStatus, undefined);
  assert.equal(member.telemetry.runs.length, 1);
  assert.notEqual(member.telemetry.runs[0].id, runId);
  assert.equal(member.telemetry.runs[0].errorDiagnostic, undefined);
  const detail = await ok(await call("development", `${route}/${seeded.report.id}`, { headers }));
  assert.equal(detail.report.evidence, "available");
  assert.equal(detail.telemetry.traceStatus, "expired");
  assert.equal(
    detail.telemetry.runs.find((run: { id: string }) => run.id === runId).errorDiagnostic,
    diagnostic,
  );
  assert.equal(detail.report.description, description);
  assert.equal(detail.chat.id, chatId);
  assert.equal(detail.report.responseId, responseId);
  assert.match(JSON.stringify(detail.chat), /Synthetic answer/u);
  assert.match(JSON.stringify(detail.telemetry.activity), /"name":"lookup"/u);
  assert.doesNotMatch(JSON.stringify(detail), /synthetic-cookie-secret|Synthetic tool input/u);
  assert.equal(JSON.stringify(detail).includes(token), false);
  assert.deepEqual(
    detail.telemetry.runs.map(
      ({
        id: turnId,
        errorCode,
        completionMs,
      }: {
        id: string;
        errorCode: string;
        completionMs: number;
      }) => ({ id: turnId, errorCode, completionMs }),
    ),
    [{ id: runId, errorCode: "provider_failed", completionMs: 42 }],
  );
  assert.deepEqual(
    detail.telemetry.requests.map(
      ({
        requestId: modelRequestId,
        provider,
        model,
        wallDurationMs,
      }: {
        requestId: string;
        provider: string;
        model: string;
        wallDurationMs: number;
      }) => ({ requestId: modelRequestId, provider, model, wallDurationMs }),
    ),
    [{ requestId, provider: "sparky", model: "synthetic", wallDurationMs: 35 }],
  );
  assert.equal(detail.report.status, "open");
  const telemetryRoute = "/report-reader/telemetry";
  assert.equal((await call("development", `${telemetryRoute}?chatId=${chatId}`)).status, 404);
  const direct = await ok(
    await call("development", `${telemetryRoute}?chatId=${chatId}`, { headers }),
  );
  assert.equal(direct.runs.length, 2);
  assert.match(JSON.stringify(direct.activity), /"name":"lookup"/u);
  assert.doesNotMatch(
    JSON.stringify(direct),
    /synthetic-cookie-secret|Synthetic question|Synthetic tool input/u,
  );
  const window = await ok(
    await call("development", `${telemetryRoute}?from=${now}&to=${now + 1}`, { headers }),
  );
  assert.equal(window.runs.length, 1);
  assert.notEqual(window.runs[0].id, runId);
  assert.doesNotMatch(JSON.stringify(window.activity), /Synthetic tool input/u);
  for (let index = 0; index < 25; index++) {
    assert.equal((await call("development", route, { headers })).status, 200);
  }
  assert.equal((await call("development", route, { headers })).status, 429);
  const { updateCanonicalUserProfileAccess } =
    await import("../../src/state/user-profile-access.js");
  assert.equal(
    await updateCanonicalUserProfileAccess(
      { action: "revoke", profileId: id("admin") },
      {
        env: {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_PROTECTED_STORAGE_KEY_FILE: process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE,
        },
      },
    ),
    true,
  );
  await restart({ reportReader: reportReader() });
  assert.equal((await call("development", route, { headers })).status, 404);
});

void test("the reports grant can review and reopen a member report without returning evidence", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, stateDir, id } = await createSharingFixture(t, undefined, undefined, {
    reportReader: createProtectedReportReader({
      digest,
      ownerSubject: subjects.admin,
      testClientId,
    }),
  });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const submitted = await submitProtectedFeedbackReport(stateDir, {
    profileId: id("owner"),
    memberLabel: "Synthetic member",
    chatId: chat.id,
    responseId: randomUUID(),
    submissionId: randomUUID(),
    category: "other",
    description: "Synthetic report",
    now: Date.now(),
    storageOverheadBytes: 1024,
  });
  assert.equal(submitted.kind, "created");
  const reportId = submitted.report.id;
  const route = "/report-reader/reports";
  const headers = { Authorization: `Bearer ${token}` };
  const patch = (status: string) =>
    call("development", `${route}/${reportId}`, {
      method: "PATCH",
      body: { status },
      headers,
    });
  assert.equal(
    (
      await call("development", `${route}/${reportId}`, {
        method: "PATCH",
        body: { status: "reviewed" },
      })
    ).status,
    404,
  );
  assert.equal((await patch("resolved")).status, 400);
  assert.deepEqual(await ok(await patch("reviewed")), {
    report: { id: reportId, status: "reviewed" },
  });
  const list = await ok(await call("development", route, { headers }));
  assert.equal(list.openCount, 0);
  assert.deepEqual(await ok(await patch("open")), { report: { id: reportId, status: "open" } });
  const reopened = await ok(await call("development", route, { headers }));
  assert.equal(reopened.openCount, 1);
  assert.equal(reopened.reports[0].id, reportId);
});

void test("admin feedback reads only the journal prefix attached by the member", async (t) => {
  const { call, ok, useCanonicalTurns } = await createSharingFixture(t);
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    run: (turn) => publishSyntheticReply(turn, `Reply to ${turn.input.text}`),
    async steer() {
      assert.fail("This fixture does not steer turns.");
    },
  });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const route = `/chats/${chat.id}`;
  const send = async (text: string) => {
    const response = await call("owner", `${route}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text, requestId: randomUUID() },
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(await response.text(), /"type":"done"/u);
  };
  await send("Synthetic reported question");
  const { chat: saved } = await ok(await call("owner", route));
  const reply = saved.messages.at(-1);
  assert.equal(reply?.role, "assistant");
  const { report } = await ok(
    await call("owner", `${route}/responses/${reply.id}/reports`, {
      method: "POST",
      body: {
        submissionId: randomUUID(),
        category: "other",
        description: "Synthetic journal report.",
        includeEvidence: true,
        includeChat: true,
      },
    }),
    201,
  );
  await send("Synthetic later private message");
  const adminRoute = `/admin/reports/${report.id}`;
  const detail = await ok(await call("admin", adminRoute, {}));
  assert.equal(detail.report.evidence.response, "Reply to Synthetic reported question");
  const retained = await ok(await call("admin", `${adminRoute}/chat`, {}));
  assert.match(JSON.stringify(retained), /Reply to Synthetic reported question/u);
  assert.doesNotMatch(JSON.stringify(retained), /Synthetic later private message/u);
});

void test("the reports grant returns only the member chat prefix they attached", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, chats, id, stateDir, databasePath } = await createSharingFixture(
    t,
    undefined,
    undefined,
    {
      reportReader: createProtectedReportReader({
        digest,
        ownerSubject: subjects.admin,
        testClientId,
      }),
    },
  );
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const profileId = id("owner");
  await sendSyntheticChatTurn(call, "owner", chatId, "Synthetic member question");
  const source = await chats.readReportChatSource({ profileId, assertCurrent() {} }, chatId);
  const reply = source.chat.messages.at(-1);
  assert.ok(reply?.role === "assistant");
  const responseId = reply.id;
  const runId = randomUUID();
  const healthRequestId = randomUUID();
  const now = Date.now();
  const diagnostics = {
    runId,
    outcome: "degraded",
    durationMs: 20,
    issue: {
      phase: "tool",
      reason: "tool_error",
      summary: "Seats.aero returned HTTP 429.",
      toolName: "Seats.aero",
      httpStatus: 429,
    },
    attempts: [],
  } as const;
  const healthFixture = {
    profileId,
    runId,
    model: "sparky/synthetic",
    messages: 1,
    tokens: 1,
    failed: false,
    now,
    telemetry: {
      id: runId,
      requestId: healthRequestId,
      runDetails: { landmarks: { nativeHotClaimed: 6, journalPublishSettled: 12 } },
      profileId,
      memberLabel: "Synthetic member",
      createdAt: now,
      origin: "chat",
      agentId: "grogu",
      status: "complete",
      chatId,
      responseId,
      errorCode: null,
      diagnostics: { ...diagnostics, attempts: [] },
      toolCalls: {
        truncated: false,
        calls: [
          {
            tool: "web_search",
            operation: "web_search",
            status: "done",
            durationMs: 4,
            inputBytes: 23,
            outputBytes: 45,
          },
          {
            tool: "recent_messages",
            operation: "recent_messages",
            status: "failed",
            durationMs: 2,
            failure: "tool_error",
            toolFailure: { stage: "host", errorClass: "Error", reason: "error_result" },
            hostFailureDetail: "invalid-arguments",
          },
        ],
      },
      reasoningSummaryChars: null,
      admissionMs: 4,
      providerStartMs: 8,
      firstOutputMs: 10,
      firstVisibleMs: 11,
      completionMs: 12,
      files: [],
      requests: [
        {
          requestId: randomUUID(),
          provider: "sparky",
          model: "synthetic",
          outcome: "complete",
          usageSource: null,
          wallDurationMs: 9,
          inputTokens: null,
          outputTokens: 8192,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          outputLimitStops: 1,
        },
      ],
      storageOverheadBytes: 0,
    },
  } satisfies Parameters<typeof recordProtectedUsage>[1];
  await recordProtectedUsage(stateDir, healthFixture);
  const submitted = await submitProtectedFeedbackReport(stateDir, {
    profileId,
    memberLabel: "Synthetic member",
    chatId,
    responseId,
    submissionId: randomUUID(),
    category: "other",
    description: "Synthetic member report",
    now,
    storageOverheadBytes: 1024,
    chatReference: captureProtectedReportChatReference(
      source.events,
      [],
      now,
      chat.title,
      source.source,
    ),
  });
  assert.ok(submitted.kind === "created");
  await sendSyntheticChatTurn(call, "owner", chatId, "Synthetic later private message");
  const detail = await ok(
    await call("development", `/report-reader/reports/${submitted.report.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.match(JSON.stringify(detail.transcript), /Synthetic member question/u);
  assert.match(JSON.stringify(detail.transcript), /Synthetic reply/u);
  assert.doesNotMatch(JSON.stringify(detail), /Synthetic later private message/u);
  const telemetry = await ok(
    await call("development", `/report-reader/telemetry?chatId=${chatId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  const matching = telemetry.runs.find((item: { id: string }) => item.id === runId);
  assert.equal(matching?.admissionMs, 4);
  assert.equal(matching.toolCalls, undefined);
  assert.ok(
    telemetry.activity[0]?.responses.some(
      (item: { responseId: string }) => item.responseId === responseId,
    ),
  );
  assert.doesNotMatch(JSON.stringify(telemetry), /Synthetic member (?:question|answer|search)/u);
  const exact = await ok(
    await call("development", `/report-reader/telemetry?runId=${runId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.deepEqual(
    exact.runs.map((run: { diagnostics?: unknown }) => run.diagnostics),
    [diagnostics],
  );
  assert.equal(exact.runs[0].toolCalls, undefined);
  assert.equal(detail.telemetry.runs[0].toolCalls, undefined);
  const health = (runOrRequestId: string) =>
    call("development", `/report-reader/health?requestId=${runOrRequestId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(ok);
  const requestHealth = await health(healthRequestId);
  assert.equal(requestHealth.runId, runId);
  assert.equal(requestHealth.phase, "tool");
  assert.equal(requestHealth.reason, "tool_error");
  assert.equal(requestHealth.landmarks.nativeHotClaimed, 6);
  assert.equal(requestHealth.landmarks.journalPublishSettled, 12);
  assert.deepEqual(requestHealth.tools, [
    { tool: "web_search", status: "done", durationMs: 4, inputBytes: 23, outputBytes: 45 },
    { tool: "recent_messages", status: "failed", durationMs: 2, reason: "invalid_arguments" },
  ]);
  assert.equal(requestHealth.diagnostics, undefined);
  assert.equal(requestHealth.toolReceipts, undefined);
  assert.doesNotMatch(JSON.stringify(requestHealth), /Seats\.aero|Synthetic member/u);
  assert.deepEqual(await health(runId), requestHealth);
  assert.equal((await call("owner", "/admin/health")).status, 403);
  const isolatedHeaders = { "x-test-login": "owner-test" };
  const ownerStorageHeaders = { ...isolatedHeaders, "x-grogu-owner-storage": "owner" };
  await ok(await call("admin", "/admin/health", { headers: isolatedHeaders }), 403);
  const deniedPush = await ok(
    await call("admin", "/admin/push/test", { method: "POST", headers: ownerStorageHeaders }),
    403,
  );
  assert.equal(deniedPush.error.code, "owner_required");
  await mkdir(path.join(stateDir, "logs"), { recursive: true });
  recordProtectedApiResponse(
    stateDir,
    "/api/protected/v1/chats/synthetic-private-chat",
    "DELETE",
    500,
    "operation_failed",
    9,
  );
  await fileLogTransport.flush();
  const ownerHealth = await ok(
    await call("admin", "/admin/health", { headers: ownerStorageHeaders }),
  );
  assert.ok(Array.isArray(ownerHealth.groups));
  assert.ok(
    ownerHealth.groups.some(
      (group: { tool?: string; reason?: string; failed: number }) =>
        group.tool === "recent_messages" &&
        group.reason === "invalid_arguments" &&
        group.failed === 1,
    ),
  );
  assert.deepEqual(ownerHealth.apiResponses.groups, [
    {
      method: "DELETE",
      route: "/api/protected/v1/chats/:chat",
      status: 500,
      reason: "operation_failed",
      count: 1,
      maxLatencyMs: 9,
    },
  ]);
  const reportHealth = await ok(
    await call("development", "/report-reader/health", {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.deepEqual(reportHealth.apiResponses, ownerHealth.apiResponses);
  assert.deepEqual(
    await ok(
      await call("admin", `/admin/health?requestId=${healthRequestId}`, {
        headers: ownerStorageHeaders,
      }),
    ),
    requestHealth,
  );
  const automationRunId = randomUUID();
  const privateRunId = randomUUID();
  const db = new DatabaseSync(databasePath);
  try {
    const insertOutcome = db.prepare(
      `INSERT INTO protected_automation_run_lifecycle
       (id, automation_id, profile_id, definition_revision, trigger, scheduled_at_ms,
        queued_at_ms, status, started_at_ms, finished_at_ms, error_code, charged_bytes,
        disclosure_class, private_target_json)
       VALUES (?, ?, ?, 1, 'scheduled', ?, ?, 'failed', ?, ?, 'turn_failed', 0, ?, ?)`,
    );
    for (const [lifecycleRunId, disclosure] of [
      [automationRunId, "normal"],
      [privateRunId, "owner-private"],
      [runId, "normal"],
    ] as const) {
      const privateTarget =
        disclosure === "owner-private"
          ? JSON.stringify({
              chatId: randomUUID(),
              sessionKey: "synthetic",
              lifecycleRevision: "1",
              phase: "confirmed",
            })
          : null;
      insertOutcome.run(
        lifecycleRunId,
        randomUUID(),
        profileId,
        now,
        now,
        now + 5,
        now + 40,
        disclosure,
        privateTarget,
      );
    }
  } finally {
    db.close();
  }
  const automation = await health(automationRunId);
  assert.equal(automation.phase, "lifecycle");
  assert.equal(automation.errorCode, "turn_failed");
  assert.equal(automation.landmarks.queuedToFinishMs, 40);
  assert.equal((await call("admin", `/admin/health?requestId=${privateRunId}`)).status, 404);
  const summary = await ok(await call("admin", `/admin/health?from=${now}&to=${now + 1}`));
  assert.equal(summary.sampledRuns, 2);
  assert.deepEqual(
    summary.models.map(
      (entry: { provider: string; model: string; requests: number; outputLimits: number }) => [
        entry.provider,
        entry.model,
        entry.requests,
        entry.outputLimits,
      ],
    ),
    [["sparky", "synthetic", 1, 1]],
  );
  assert.ok(
    summary.groups.some(
      (group: { feature: string; reason?: string; failed: number }) =>
        group.feature === "automation" && group.reason === "turn_failed" && group.failed === 1,
    ),
  );
  assert.ok(
    summary.groups.some(
      (group: {
        feature: string;
        reason: string;
        failureRate: number;
        examples: { runId: string; requestId: string }[];
      }) =>
        group.feature === "chat" &&
        group.reason === "tool_error" &&
        group.failureRate === 1 &&
        group.examples.some(
          (example) => example.runId === runId && example.requestId === healthRequestId,
        ),
    ),
  );
  assert.deepEqual(await ok(await call("owner", `/chats/${chatId}/turn-diagnostics`)), {
    diagnostics: [diagnostics],
  });
  const retryRunId = randomUUID();
  await recordProtectedUsage(stateDir, {
    ...healthFixture,
    runId: retryRunId,
    now: now + 1,
    telemetry: {
      ...healthFixture.telemetry,
      id: retryRunId,
      createdAt: now + 1,
      diagnostics: undefined,
      requests: [],
    },
  });
  const collision = await call(
    "development",
    `/report-reader/health?requestId=${healthRequestId}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  assert.equal(collision.status, 409);
  const collisionBody = await collision.text();
  assert.ok(collisionBody.includes(runId) && collisionBody.includes(retryRunId));
  assert.deepEqual(await health(runId), requestHealth);
  assert.equal((await call("recipient", `/chats/${chatId}/turn-diagnostics`)).status, 404);
});
void test("owner chat activity appears in reports, telemetry, Health, and Usage", async (t) => {
  const { token, digest } = issueProtectedReportReader(subjects.admin, "d".repeat(32) + ".access");
  const { call, ok, id, stateDir, seedJournal } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Synthetic provider failure") {
        throw new ProtectedError(504, "provider_timeout", "Synthetic provider timeout");
      }
    },
    undefined,
    {
      reportReader: createProtectedReportReader({
        digest,
        ownerSubject: subjects.admin,
        testClientId: "d".repeat(32) + ".access",
      }),
    },
  );
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const now = Date.now();
  await seedJournal("owner", chatId, "Synthetic question", "Synthetic answer");
  const owned = await ok(await call("owner", `/chats/${chatId}`));
  const responseId: string = owned.chat.messages.at(-1).id;
  const seed = (member: "owner" | "recipient", description: string) =>
    submitProtectedFeedbackReport(stateDir, {
      profileId: id(member),
      memberLabel: "Synthetic member",
      chatId,
      responseId,
      submissionId: randomUUID(),
      category: "other",
      description,
      now: member === "owner" ? now - 1 : now,
      storageOverheadBytes: 0,
    });
  const ownerReport = await seed("owner", "Synthetic owner description");
  const other = await seed("recipient", "Synthetic unrelated description");
  assert.ok(ownerReport.kind === "created" && other.kind === "created");
  const run = async (member: "owner" | "recipient", createdAt: number) => {
    const runId = randomUUID();
    const profileId = id(member);
    await recordProtectedUsage(stateDir, {
      runId,
      profileId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 10,
      failed: false,
      now: createdAt,
      telemetry: {
        id: runId,
        profileId,
        memberLabel: "Synthetic member",
        createdAt,
        origin: "chat",
        agentId: "grogu",
        status: "complete",
        chatId,
        responseId,
        errorCode: null,
        reasoningSummaryChars: null,
        admissionMs: null,
        providerStartMs: null,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 1,
        files: [],
        requests: [
          {
            requestId: randomUUID(),
            provider: "sparky",
            model: "synthetic",
            outcome: "complete",
            usageSource: "provider",
            wallDurationMs: 1,
            inputTokens: 7,
            outputTokens: 3,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
        ],
        storageOverheadBytes: 0,
      },
    });
    return runId;
  };
  const ownerRunId = await run("owner", now - 1);
  await run("recipient", now);
  const usage = await listProtectedUsage(stateDir, id("owner"), now);
  assert.ok(JSON.stringify(usage).includes("sparky/synthetic"), JSON.stringify(usage));

  const reader = { headers: { Authorization: `Bearer ${token}` } };
  const reports = "/admin/reports";
  const both = [ownerReport.report.id, other.report.id].toSorted();
  const list = await ok(await call("admin", reports, {}));
  assert.deepEqual(list.reports.map((report: { id: string }) => report.id).toSorted(), both);
  await ok(await call("admin", `${reports}/${ownerReport.report.id}`, {}));
  await ok(await call("admin", `${reports}/${ownerReport.report.id}/chat`, {}));
  const scoped = await ok(await call("development", "/report-reader/reports", reader));
  assert.deepEqual(scoped.reports.map((report: { id: string }) => report.id).toSorted(), both);
  await ok(
    await call("admin", `${reports}/${ownerReport.report.id}`, {
      method: "PATCH",
      body: { status: "reviewed" },
    }),
  );
  const granted = await ok(
    await call("development", `/report-reader/telemetry?chatId=${chatId}`, reader),
  );
  assert.deepEqual(
    granted.runs.map((row: { personId: string }) => row.personId).toSorted(),
    [id("owner"), id("recipient")].toSorted(),
  );
  const health = await ok(await call("admin", `/admin/health?requestId=${ownerRunId}`));
  assert.equal(health.runId, ownerRunId);

  const reply = await call("owner", `/chats/${chatId}/turns`, {
    method: "POST",
    body: { text: "Synthetic provider failure", provider: "sparky", model: "synthetic" },
  });
  assert.equal(reply.status, 200);
  await reply.text();
  const details: unknown = await ok(await call("owner", `/chats/${chatId}/turn-diagnostics`));
  assert.ok(Value.Check(ProtectedChatTurnDiagnosticsResponseSchema, details));
  assert.equal(details.diagnostics[0]?.outcome, "failed");
  const page = await readProtectedTelemetryPage(stateDir, { now: Date.now(), days: "all" });
  const failed = page.runs.find((row) => row.id === details.diagnostics[0]?.runId);
  assert.equal(failed?.personId, id("owner"));
  assert.equal(failed?.errorCode, "provider_timeout");
  const totals = await listProtectedTelemetry(stateDir, { now: Date.now(), days: 7 });
  assert.equal(totals.totals.runs, 3);
  assert.equal(totals.totals.reports, 2);
});

void test("report lists and descriptions hold the exact chat through HTTP cancellation", async (t) => {
  const entry = createProtectedEntryDisclosures();
  const { app, stateDir, id } = await createSharingFixture(t, undefined, undefined, {
    proxyDisclosures: (request) => {
      const requestId = request.headers.get(proxyDisclosureHeader);
      return requestId
        ? async (target, kind) => entry.hold(requestId, "synthetic-runtime", target, kind)
        : undefined;
    },
  });
  const target = { ownerProfileId: id("owner"), chatId: randomUUID() };
  const report = await submitProtectedFeedbackReport(stateDir, {
    profileId: target.ownerProfileId,
    chatId: target.chatId,
    responseId: randomUUID(),
    submissionId: randomUUID(),
    memberLabel: "Synthetic member",
    category: "other",
    description: "Synthetic retained description",
    now: Date.now() - 91 * 24 * 60 * 60_000,
    storageOverheadBytes: 0,
  });
  assert.equal(report.kind, "created");
  const settled = [createDeferredCore<void>(), createDeferredCore<void>()];
  const server = createProtectedServer("https://alcove.example", async (request, onSettled) => {
    if (!request.headers.has("x-test-pause-body")) {
      return await app.fetch(request, onSettled);
    }
    const publicRequest = entry.begin(onSettled);
    request.headers.set(proxyDisclosureHeader, publicRequest.id);
    const response = await app.fetch(request, onSettled);
    onSettled(() => settled[Number(request.headers.get("x-test-pause-body"))]!.resolve());
    if (!response.ok) {
      return response;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          if (request.signal.aborted) {
            controller.close();
          } else {
            request.signal.addEventListener("abort", () => controller.close(), { once: true });
          }
        },
      }),
      response,
    );
  });
  const cancel = [new AbortController(), new AbortController()];
  t.after(() => {
    for (const controller of cancel) {
      controller.abort();
    }
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const remote = (route: string, index?: number) =>
    fetch(`http://127.0.0.1:${address.port}/api/protected/v1${route}`, {
      headers: {
        origin: "https://alcove.example",
        "x-test-subject": subjects.admin,
        "x-grogu-profile": id("admin"),
        ...(index === undefined ? {} : { "x-test-pause-body": String(index) }),
      },
      signal: index === undefined ? undefined : cancel[index]!.signal,
    });
  const list = await remote("/admin/reports", 0);
  assert.equal(list.status, 200);
  const detail = await remote(`/admin/reports/${report.report.id}`, 1);
  assert.equal(detail.status, 200);
  assert.ok(app.chatDisclosures.hasActive(target));
  assert.equal(entry.status(target), "active");
  assert.equal(entry.status({ ...target, ownerProfileId: id("recipient") }), "idle");
  const drain = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
  assert.equal((await remote("/admin/reports")).status, 503);
  cancel[0]!.abort();
  await settled[0]!.promise;
  assert.ok(app.chatDisclosures.hasActive(target));
  assert.equal(entry.status(target), "active");
  cancel[1]!.abort();
  await settled[1]!.promise;
  const closed = await drain;
  assert.equal(closed.status, "closed");
  closed.reopen();
  assert.equal(entry.status(target), "idle");
});

void test("Main inbox copies hold the exact target through HTTP and Web Push settlement", async (t) => {
  const entry = createProtectedEntryDisclosures();
  const generation = "synthetic-runtime";
  const prompts: string[] = [];
  const notificationRule = "Notify every run, even when the count cannot be verified.";
  const automationName = "First synthetic alert";
  const attribution = `**From ${automationName}**\n\n`;
  const headline = "Synthetic reply for the automation.";
  const longAlert = `${headline}\n${"x".repeat(3998 - attribution.length - headline.length)}\u{1F680}tail`;
  const { app, call, ok, id } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.decideNotification) {
        prompts.push(turn.input.text);
        turn.decideNotification(true);
        await publishSyntheticReply(
          turn,
          `[[GROGU_NOTIFICATION]]\n${longAlert}\n[[/GROGU_NOTIFICATION]]`,
        );
        return true;
      }
      return undefined;
    },
    undefined,
    {
      maxFileBytes: protectedMaxFileBytes,
      proxyDisclosures: (request) => {
        const requestId = request.headers.get(proxyDisclosureHeader);
        return requestId
          ? async (target, kind) => entry.hold(requestId, randomUUID(), target, kind)
          : undefined;
      },
    },
  );
  const origin = "https://alcove.example";
  const inbox = "/automations/inbox";
  const ownerProfileId = id("owner");
  const { chatId } = await ok(await call("owner", "/conversations/main", {}));
  await ok(await call("recipient", "/conversations/main", {}));
  const target = { ownerProfileId, chatId };
  const started = createDeferredCore<string>();
  const settleSend = createDeferredCore<void>();
  const diagnostics = Array.from({ length: 3 }, () => createDeferredCore<string>());
  const pendingDiagnostics = [...diagnostics];
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    const line = String(args[0]);
    if (line.startsWith('{"event":"automation-alert-push"')) {
      pendingDiagnostics.shift()?.resolve(line);
    }
    return Reflect.apply(stderr, process.stderr, args);
  });
  let sends = 0;
  t.mock.method(
    webPush.runtime,
    "sendNotification",
    async (_subscription: WebPushSendArguments[0], payload: WebPushSendArguments[1]) => {
      assert.ok(typeof payload === "string");
      sends++;
      started.resolve(payload);
      await settleSend.promise;
      throw Object.assign(new Error("Synthetic transport failure"), { statusCode: 503 });
    },
  );
  const catalog = await ok(await call("owner", "/automations/catalog"));
  const create = async (name: string) =>
    (
      await ok(
        await call("owner", "/automations", {
          method: "POST",
          body: {
            name,
            instructions: "Summarize synthetic material.",
            whenToNotify: notificationRule,
            agentId: catalog.defaultAgentId,
            model: { provider: "sparky", id: "synthetic" },
            schedule: { kind: "every", everyMs: 60_000 },
          },
        }),
        201,
      )
    ).automation.id;
  const first = await create(automationName);
  const second = await create("Second synthetic alert");
  await app.startAutomations(() => {});
  await ok(
    await call("owner", "/push/subscribe", {
      method: "POST",
      body: {
        endpoint: "https://push.example.invalid/main",
        keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
      },
    }),
  );
  const run = async (automationId: string) =>
    await ok(await call("owner", `/automations/${automationId}/run`, { method: "POST" }), 202);
  const listen = async (server: ReturnType<typeof createProtectedServer>) => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    return `http://127.0.0.1:${address.port}`;
  };
  const pauseBody = async (request: Request, response: Response) => {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          if (request.signal.aborted) {
            controller.close();
          } else {
            request.signal.addEventListener("abort", () => controller.close(), { once: true });
          }
        },
      }),
      response,
    );
  };
  const runtimeSettled = createDeferredCore<void>();
  const runtimeUrl = await listen(
    createProtectedServer(origin, async (request, onSettled) => {
      const response = await app.fetch(request, onSettled);
      response.headers.set(runtimeDisclosureHeader, generation);
      if (request.headers.get("x-test-pause-body") === "0" && response.ok) {
        onSettled(runtimeSettled.resolve);
        return await pauseBody(request, response);
      }
      return response;
    }),
  );
  const proxy = createProtectedReleaseEntry({ origin, runtimeUrl, fetch, disclosures: entry });
  const settled = [createDeferredCore<void>(), createDeferredCore<void>()];
  const entryUrl = await listen(
    createProtectedServer(origin, async (request, onSettled) => {
      const response = await proxy.fetch(request, onSettled);
      const pause = request.headers.get("x-test-pause-body");
      if (pause === null || !response.ok) {
        return response;
      }
      onSettled(() => settled[Number(pause)]!.resolve());
      return pause === "1" ? await pauseBody(request, response) : response;
    }),
  );
  const cancel = [new AbortController(), new AbortController()];
  const remote = (member: "owner" | "recipient", index?: number) =>
    fetch(`${entryUrl}/api/protected/v1${inbox}`, {
      headers: {
        origin,
        "x-test-subject": subjects[member],
        "x-grogu-profile": id(member),
        ...(index === undefined ? {} : { "x-test-pause-body": String(index) }),
      },
      signal: index === undefined ? undefined : cancel[index]!.signal,
    });
  try {
    const firstRun = await run(first);
    const payload = JSON.parse(await started.promise);
    const [prompt] = prompts;
    assert.ok(prompt);
    assert.ok(prompt.includes(notificationRule));
    assert.doesNotMatch(prompt, /notify:true only when the member has something new/u);
    assert.match(prompt, /For Run now, follow the member's notification intent/u);
    assert.match(prompt, /complete marked report again in your final answer/u);
    assert.equal(payload.title, "Grogu · First synthetic alert");
    assert.match(payload.url, new RegExp(`^/#main/${chatId}/`));
    assert.equal(payload.body, headline);
    const pushActive = app.chatDisclosures.hasActive(target);
    for (const index of [0, 1]) {
      const response = await remote("owner", index);
      assert.equal(response.status, 200);
      const { value } = await response.body!.getReader().read();
      const projected = JSON.parse(new TextDecoder().decode(value));
      assert.equal(projected.entries[0].main.chatId, chatId);
      const { text } = projected.entries[0];
      assert.ok(text.length <= 4000, `Inbox preview is ${text.length} code units`);
      assert.ok(text === `${(attribution + longAlert).slice(0, 3999)}\u2026`);
      if (index === 0) {
        const { chat } = await ok(await call("owner", `/chats/${chatId}`));
        const saved = (chat.messages as ProtectedMessage[]).find(
          (message) => message.id === projected.entries[0].main.messageId,
        );
        assert.ok(saved, "The preview must link to its saved Main post.");
        assert.ok(saved.text === attribution + longAlert, "Main must keep the full post.");
      }
    }
    assert.equal(entry.status(target), "active");
    assert.equal(pushActive, true, "The native send must still hold Main before it settles.");
    const drain = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
    await ok(await remote("owner"), 503);
    assert.deepEqual(await ok(await remote("recipient")), { entries: [] });
    const secondRun = await run(second);
    assert.deepEqual(JSON.parse(await diagnostics[0]!.promise), {
      event: "automation-alert-push",
      runId: secondRun.runId,
      outcome: "main-admission-closed",
    });
    assert.equal(sends, 1);
    settleSend.resolve();
    assert.partialDeepStrictEqual(JSON.parse(await diagnostics[1]!.promise), {
      runId: firstRun.runId,
      outcome: "rejected",
      accepted: 0,
      failed: 1,
    });
    assert.equal(app.chatDisclosures.hasActive(target), true, "The runtime body is still open.");
    cancel[0]!.abort();
    await settled[0]!.promise;
    await runtimeSettled.promise;
    const closed = await drain;
    assert.equal(closed.status, "closed");
    assert.equal(
      entry.status(target),
      "active",
      "The second public body outlives its runtime body.",
    );
    cancel[1]!.abort();
    await settled[1]!.promise;
    assert.equal(entry.status(target), "idle");
    closed.reopen();
  } finally {
    cancel.forEach((controller) => controller.abort());
    settleSend.resolve();
  }
});

void test("Main reports retain automation context when the run chat is gone", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, stateDir, id, chats, seedJournal, appendJournalPost } =
    await createSharingFixture(t, undefined, undefined, {
      reportReader: createProtectedReportReader({
        digest,
        ownerSubject: subjects.admin,
        testClientId,
      }),
    });
  const profileId = id("admin");
  const main = await ok(await call("admin", "/conversations/main", {}));
  const catalog = await ok(await call("admin", "/automations/catalog"));
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic report automation",
        instructions: "Summarize synthetic material.",
        whenToNotify: "Only when useful.",
        agentId: catalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  const automationId: string = automation.id;
  const runId = randomUUID();
  const now = Date.now();
  const lifecycle: ProtectedAutomationLifecycleAuthority = {
    profileId,
    revalidate: async () => {},
    assertCurrent() {},
    enrollPublication: () => ({ finish: () => {} }),
    reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
    reserveReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveBatchReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveRecipient: async () => ({ settle: () => {}, release: () => {} }),
    retireStorage: () => {},
    retainUncertainCommit: () => assert.fail("Unexpected lifecycle reconciliation."),
  };
  assert.equal(
    (
      await writeProtectedAutomationLifecycle(
        stateDir,
        { kind: "provision", profileId, automationId },
        lifecycle,
      )
    ).status,
    "committed",
  );
  const queued = await writeProtectedAutomationLifecycle(
    stateDir,
    {
      kind: "queue",
      profileId,
      automationId,
      runId,
      definitionRevision: Number(automation.version),
      contextAccess: "member",
      trigger: "manual",
      scheduledAtMs: now,
      now,
    },
    lifecycle,
  );
  assert.equal(queued.status, "committed");
  const runChat = await chats.create(lifecycle, "Synthetic run", undefined, undefined, {
    chatId: randomUUID(),
    automationId,
  });
  const recordRun = (telemetryRunId: string, origin: "automation" | "chat", chatId: string) =>
    recordProtectedUsage(stateDir, {
      profileId,
      runId: telemetryRunId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 1,
      failed: false,
      now,
      telemetry: {
        id: telemetryRunId,
        profileId,
        memberLabel: "Synthetic member",
        createdAt: now,
        origin,
        agentId: "grogu",
        status: "complete",
        chatId,
        responseId: randomUUID(),
        errorCode: null,
        reasoningSummaryChars: null,
        admissionMs: null,
        providerStartMs: null,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 1,
        files: [],
        requests: [],
        storageOverheadBytes: 1024,
      },
    });
  const chatRunId = randomUUID();
  await recordRun(runId, "automation", runChat.id);
  await recordRun(chatRunId, "chat", randomUUID());
  const reportAlert = async (alertRunId: string) => {
    const source = { automationId, runId: alertRunId };
    const alert = {
      ...source,
      resultId: randomUUID(),
      audience: "owner" as const,
      automationName: "Synthetic report automation",
    };
    const text = "[[GROGU_NOTIFICATION]]\nA synthetic Research finding.\n[[/GROGU_NOTIFICATION]]";
    let postId: string;
    if (alertRunId === runId) {
      const { lifecycleRevision } = await chats.readEntry(lifecycle, main.chatId);
      assert.ok(lifecycleRevision);
      postId = randomUUID();
      const posted = await publishProtectedMainPost(stateDir, lifecycle, {
        chatId: main.chatId,
        lifecycleRevision,
        now,
        message: {
          id: postId,
          text,
          role: "assistant",
          status: "complete",
          automationAlert: alert,
        },
      });
      assert.equal(posted.status, "published");
      const { chat } = await ok(await call("admin", `/chats/${main.chatId}`, {}));
      assert.ok(chat.messages.some((message: ProtectedMessage) => message.id === postId));
      await ok(
        await call("admin", `/chats/${runChat.id}`, {
          method: "DELETE",
          headers: { "If-Match": runChat.version },
        }),
      );
      assert.equal((await call("admin", `/chats/${runChat.id}`, {})).status, 404);
    } else {
      const receipt = await appendJournalPost(
        "admin",
        main.chatId,
        `synthetic-main-report:${alertRunId}`,
        {
          text,
          alert,
        },
      );
      postId = receipt.messageId;
    }
    const response = await ok(
      await call("admin", `/chats/${main.chatId}/responses/${postId}/reports`, {
        method: "POST",
        body: {
          submissionId: randomUUID(),
          category: "other",
          description: "Explain the finding.",
          includeEvidence: true,
          includeChat: true,
        },
      }),
      201,
    );
    const route = `/admin/reports/${response.report.id}`;
    assert.equal(response.feedback.reportId, response.report.id);
    for (const status of ["open", "all"]) {
      const { reports, openCount } = await ok(
        await call("admin", `/admin/reports?status=${status}`, {}),
      );
      assert.ok(reports.some((report: { id: string }) => report.id === response.report.id));
      assert.ok(openCount > 0);
    }
    const detail = await ok(await call("admin", route, {}));
    assert.deepEqual(detail.report.automation, source);
    const ownerDetail = await ok(
      await call("development", `/report-reader/reports/${response.report.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    return { route, detail, ownerDetail };
  };
  const { route, detail, ownerDetail } = await reportAlert(runId);
  assert.equal(detail.report.metrics.id, runId);
  assert.equal(detail.report.evidence.prompt, "");
  assert.equal(detail.report.evidence.response, "A synthetic Research finding.");
  assert.equal(detail.report.evidence.automationName, "Synthetic report automation");
  assert.deepEqual((await ok(await call("admin", `${route}/chat`, {}))).chat, {
    state: "unavailable",
    reason: "not_included",
  });
  assert.deepEqual(ownerDetail.report.automation, { automationId, runId });
  assert.equal(ownerDetail.mainPost.automationAlert.runId, runId);
  assert.equal(ownerDetail.mainPost.automationAlert.automationName, "Synthetic report automation");
  assert.match(ownerDetail.mainPost.text, /A synthetic Research finding\./u);
  assert.equal(ownerDetail.automationRun.run.id, runId);
  assert.equal(ownerDetail.automationRun.run.status, "queued");
  assert.deepEqual(
    ownerDetail.telemetry.runs.map((run: { id: string }) => run.id),
    [runId],
  );
  const reviewed = await ok(
    await call("admin", route, { method: "PATCH", body: { status: "reviewed" } }),
  );
  assert.equal(reviewed.report.status, "reviewed");
  assert.equal((await ok(await call("admin", "/admin/reports?status=open", {}))).openCount, 0);
  const unrelated = await reportAlert(chatRunId);
  assert.equal(unrelated.detail.report.metrics, null);
  assert.deepEqual(unrelated.ownerDetail.telemetry.runs, []);
  assert.equal(unrelated.ownerDetail.automationRun.run, null);

  const runChatId = randomUUID();
  const owner = { profileId, assertCurrent() {} };
  await chats.create(owner, automation.name, automation.agentId, undefined, {
    chatId: runChatId,
    automationId,
  });
  await seedJournal(
    "admin",
    runChatId,
    "A synthetic automation prompt.",
    "A synthetic automation reply.",
    { runId },
  );
  const { chat } = await chats.readWithUsage(owner, runChatId);
  const reply = chat.messages.at(-1);
  assert.ok(reply);
  const submitted = await ok(
    await call("admin", `/chats/${runChatId}/responses/${reply.id}/reports`, {
      method: "POST",
      body: {
        submissionId: randomUUID(),
        category: "other",
        description: "Explain the run chat reply.",
        includeEvidence: true,
      },
    }),
    201,
  );
  const runChatDetail = await ok(
    await call("development", `/report-reader/reports/${submitted.report.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.deepEqual(
    runChatDetail.telemetry.runs.map((run: { id: string }) => run.id),
    [runId],
  );
  assert.deepEqual(runChatDetail.report.automation, { automationId, runId });
  assert.equal(runChatDetail.automationRun.run.id, runId);

  const reader = "/report-reader/reports";
  const target = `${reader}/${submitted.report.id}`;
  const headers = { Authorization: `Bearer ${token}` };
  const openBefore = (await ok(await call("development", reader, { headers }))).openCount;
  assert.equal((await ok(await call("development", target, { headers }))).report.status, "open");
  assert.deepEqual(
    await ok(
      await call("development", target, { method: "PATCH", headers, body: { status: "reviewed" } }),
    ),
    { report: { id: submitted.report.id, status: "reviewed" } },
  );
  const openAfter = (await ok(await call("development", reader, { headers }))).openCount;
  assert.equal(openAfter, openBefore - 1);
});
