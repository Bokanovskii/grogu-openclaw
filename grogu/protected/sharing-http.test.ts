import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import { after, before, mock, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import {
  PROTECTED_FOREGROUND_RECENT_MESSAGES_CAPABILITY,
  PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_CAPABILITY,
  PROTECTED_MODEL_ACCOUNT_DELEGATION_CAPABILITY,
  PROTECTED_OWNER_GMAIL_CALLBACK_PATH,
  PROTECTED_OWNER_GMAIL_CONNECTION_CAPABILITY,
  PROTECTED_PERSONAL_CONNECTIONS_SETTINGS_CAPABILITY,
  PROTECTED_PERSONAL_CONNECTIONS_STATUS_V2_CAPABILITY,
  PROTECTED_OWNER_GMAIL_CONNECTION_PATH,
  ProtectedTurnEventSchema,
  type ProtectedActivity,
  type ProtectedAutomationStartRequest,
  type ProtectedChatResponse,
  type ProtectedMessage,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { Value } from "typebox/value";
import {
  ProtectedAutomationLifecycleListResponseSchema,
  PROTECTED_SCHEDULED_PERSONAL_READ_FAILURES_CAPABILITY,
} from "../../packages/gateway-protocol/src/protected-automation-results.js";
import {
  ProtectedCloseTopicResponseSchema,
  ProtectedResearchStateSchema,
  ProtectedResearchTopicDetailResponseSchema,
  ProtectedResearchTopicsResponseSchema,
  ProtectedTopicOutcomeResponseSchema,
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
} from "../../packages/gateway-protocol/src/protected.js";
import { withTranscriptWriteBudget } from "../../src/agents/sessions/transcript-write-budget.js";
import { createCanvasDocument } from "../../src/canvas/documents.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessages,
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../../src/config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../src/config/sessions/session-accessor.sqlite-transcript-write.js";
import { readSessionTranscriptWatermarkAsync } from "../../src/config/sessions/session-transcript-watermark.js";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import {
  areDiagnosticsEnabledForProcess,
  onInternalDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../../src/infra/diagnostic-events.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import * as fetchGuard from "../../src/infra/net/fetch-guard.js";
import { createSqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import { flushLogger, setLoggerOverride } from "../../src/logging/logger.js";
import { bindGithubCopilotToken } from "../../src/plugin-sdk/github-copilot-domain.js";
import { getBoundLegacyPluginSdkResourceHost } from "../../src/plugins/legacy-sdk-resource-host.js";
import type { PluginInstanceHandle } from "../../src/plugins/plugin-instance-scope.js";
import { collectRegistryInvocationInstances } from "../../src/plugins/plugin-invocation-scope.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
  getPluginRuntimeGatewayRequestScope,
} from "../../src/plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../../src/plugins/runtime/generation-scope.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import {
  patchProtectedAutomationWithAdmission,
  runProtectedAutomationPersonalReadGrantForOwner,
} from "../../src/state/protected-automation-operations.js";
import type { PreparedProtectedAutomationFinishedResult } from "../../src/state/protected-automation-results.types.js";
import { connectUserModelAccountAsync } from "../../src/state/user-model-account-operations.js";
import {
  createSqliteStorageValueEncryptionFromEnvironment,
  disposeSqliteStorageValueEncryption,
  protectedStorageValueContext,
  registerSqliteStorageValueEncryption,
  sealSqliteStoragePlaintext,
} from "../../src/storage/sqlite-encryption.js";
import { captureEnv } from "../../src/test-utils/env.js";
import researchPlugin from "../plugins/research-topics/index.js";
import { parseRequest, type ResearchPublication } from "../plugins/research-topics/schema.js";
import {
  addProtectedSubject,
  listProtectedAdmissions,
  removeProtectedAdmission,
} from "./admission-store.js";
import { createProtectedAutomationConversations } from "./automation-conversations.js";
import {
  readFreshScheduledStart,
  writeProtectedAutomationLifecycle,
  writeProtectedAutomationLifecycleForOwner,
  writeProtectedScheduledCustody,
  type ProtectedAutomationLifecycleAuthority,
} from "./automation-lifecycle-store.js";
import { commitProtectedAutomationFinishedResult } from "./automation-results-store.js";
import { createProtectedAutomationStorageRecoveryOwner } from "./automation-storage-recovery.js";
import { canonicalProtectedTurns, priorResearchMarker } from "./canonical-turns.test-support.js";
import {
  createStorageAdmission,
  measureProtectedStorage,
  storageEntryOverheadBytes,
} from "./capacity.js";
import {
  createProtectedChatDisclosures,
  kindDisclosureHeader,
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
} from "./chat-disclosures.js";
import { chatArtifactsDirectory, chatWorkingFiles, restrictChatFiles } from "./chat-files.js";
import { firstTurnChatId, protectedConversationId } from "./chats.js";
import {
  createProtectedDeploymentControl,
  createProtectedProxyDisclosureRegistrar,
  createProtectedRuntimeDisclosureTransport,
} from "./deployment-control.js";
import { ProtectedError } from "./errors.js";
import {
  listProtectedTelemetry,
  readProtectedFeedbackStorageUsage,
  readProtectedTelemetryPage,
  submitProtectedFeedbackReport,
} from "./feedback-store.js";
import { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import { openTestGmailCredentialStore } from "./gmail-credential-store.test-support.js";
import { loadInstalledSeaglass } from "./installed-seaglass.js";
import { listenLocalConnectionRpc } from "./local-connection-rpc.js";
import { connectionFixtureCertificates } from "./local-connection-rpc.test-support.js";
import {
  createManagedResearchOwner,
  type ManagedResearchCadence,
  managedResearchId,
  managedResearchRequestId,
} from "./managed-research.js";
import { runProtectedArtifacts } from "./member-artifacts.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { holdNextNativeReply } from "./native-worker-reply.test-support.js";
import { createAppleCalendarReadPolicy } from "./personal-mcp-calendar-policy.js";
import { composeProtectedPersonalConnectionHost } from "./personal-mcp-host.js";
import { createLocalPersonalMcpRpcDispatch } from "./personal-mcp-rpc.js";
import { runPersonalMcpService } from "./personal-mcp-service.js";
import { sealedSeaglassMode, sealedSeaglassReadTools } from "./personal-reader-seaglass.js";
import { writeSyntheticSeaglassReader } from "./personal-reader-seaglass.test-support.js";
import { createProtectedEntryDisclosures, createProtectedReleaseEntry } from "./release-entry.js";
import { createProtectedReportReader, issueProtectedReportReader } from "./report-reader.js";
import {
  createProtectedResearchStorage,
  protectedResearchDatabasePath,
  readProtectedResearchStorageUsage,
} from "./research-storage.js";
import { SCRIPT_TOOL_NAMES } from "./script-tools/contract.js";
import { createProtectedServer } from "./server.js";
import { sparky } from "./settings.js";
import { createSharingFixture, subjects, type Member } from "./sharing-fixture.test-support.js";
import {
  canMemberReadAutomation,
  canMemberReadAutomationRun,
  canMemberReadChat,
  canMemberReadChatArtifact,
  runProtectedSharing,
} from "./sharing-store.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";
import type { StoredDataRetirement } from "./storage-entry-quota.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";
import { installFixtureFetch } from "./test-fetch-guard.js";
import { digestTranscriptRecords } from "./transcript-prefix.js";
import type { ProtectedTurn } from "./turns.js";
import { listProtectedUsage, recordProtectedUsage } from "./usage-store.js";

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

let gmailFetch: typeof fetchGuard.fetchWithSsrFGuard | undefined;
let gmailFetchModule: ReturnType<typeof mock.module> | undefined;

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
  gmailFetchModule?.restore();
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

void test("a settled scheduled personal read failure is visible only in its owner's run history", async (t) => {
  let modelTurns = 0;
  const { call, ok, restart, stateDir, id } = await createSharingFixture(t, async () => {
    modelTurns++;
    throw new Error("Unrelated synthetic model failure");
  });
  const legacy =
    "sharing-v1,automation-runs-v1,automation-results-v1,automations-public-v1,automations-context-v1";
  const capabilities = `${legacy},${PROTECTED_SCHEDULED_PERSONAL_READ_FAILURES_CAPABILITY}`;
  const { automation } = await ok(
    await call(
      "admin",
      "/automations",
      {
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
      },
      capabilities,
    ),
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
        await call(
          "admin",
          item,
          {
            method: "PATCH",
            headers: { "if-match": version },
            body: { enabled },
          },
          capabilities,
        ),
      )
    ).automation;
  const enabled = await setEnabled(automation.version, true);
  const runScheduled = async () => {
    assert.ok(scheduled && "atMs" in scheduled);
    const { atMs, run } = scheduled;
    await run();
    const result = await ok(await call("admin", `${item}/run-history`, {}, capabilities));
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
  assert.equal((await call("owner", `${item}/run-history`, {}, capabilities)).status, 404);
  assert.equal(
    (await call("owner", `/chats/${reconnect.runChatId}`, {}, capabilities)).status,
    404,
  );
  const { chat } = await ok(await call("admin", `/chats/${reconnect.runChatId}`, {}, capabilities));
  assert.deepEqual(chat.automationRun, { automationId: automation.id });
  assert.deepEqual(chat.messages, [], "failure codes must not become model or chat messages");
  assert.deepEqual((await ok(await call("admin", `${item}/runs`, {}, capabilities))).runs, []);
  assert.deepEqual(
    (await call("owner", `/automations/public/${automation.id}/runs`, {}, capabilities)).status,
    404,
  );
  assert.deepEqual(
    (await ok(await call("owner", "/automations/inbox", {}, capabilities))).entries,
    [],
  );
  const old = await ok(await call("admin", `${item}/run-history`, {}, legacy));
  assert.ok(old.runs.every((row: { errorCode: string }) => row.errorCode === "turn_failed"));
  const inventory = await ok(
    await call(
      "admin",
      "/admin/automations",
      {},
      "feedback-v1,owner-usage-v2,owner-automation-inventory-v1",
    ),
  );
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
  const privateChat = await ok(
    await call("admin", `/chats/${consumed.runChatId}`, {}, capabilities),
  );
  assert.deepEqual(privateChat.chat.messages, []);
  assert.equal((await call("owner", `/chats/${consumed.runChatId}`, {}, capabilities)).status, 404);
  assert.deepEqual((await ok(await call("admin", `${item}/runs`, {}, capabilities))).runs, []);
  assert.deepEqual(
    (await call("owner", `/automations/public/${automation.id}/runs`, {}, capabilities)).status,
    404,
  );
  assert.deepEqual(
    (await ok(await call("admin", "/automations/inbox", {}, capabilities))).entries,
    [],
  );
  assert.deepEqual(
    (await ok(await call("owner", "/automations/inbox", {}, capabilities))).entries,
    [],
  );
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

void test("scheduled host tool intent admits an empty private target without normal result delivery", async (t) => {
  const ordinaryWrite = createDeferredCore<void>();
  let useOrdinaryTurn = false;
  let observedOrdinaryWrite = false;
  t.signal.addEventListener("abort", () => ordinaryWrite.resolve(), { once: true });
  const { app, call, ok, id, chats, databasePath } = await createSharingFixture(t, async (turn) => {
    if (turn.automationContextAccess) {
      if (useOrdinaryTurn) {
        assert.ok(turn.sessionAccess.transcriptWriteSettlement);
        turn.sessionAccess.transcriptWriteSettlement.observe(ordinaryWrite.promise);
        observedOrdinaryWrite = true;
        throw new Error("Synthetic ordinary turn failed with a native write still pending.");
      }
      return {
        kind: "host_tool_intent",
        toolName: "recent_messages",
        callId: "synthetic-call",
        arguments: {},
      };
    }
    return undefined;
  });
  const capabilities =
    "sharing-v1,automations-public-v1,automation-runs-v1,automation-results-v1,automations-context-v1,automation-conversations-v1";
  const { automation } = await ok(
    await call(
      "admin",
      "/automations",
      {
        method: "POST",
        body: {
          name: "Synthetic scheduled handoff",
          instructions: "Do not disclose synthetic private data.",
          whenToNotify: "Never",
          agentId: "grogu",
          model: { provider: "sparky", id: "synthetic" },
          contextAccess: "isolated",
          schedule: { kind: "every", everyMs: 3_600_000 },
        },
      },
      capabilities,
    ),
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
    await call(
      "admin",
      item,
      {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: { enabled: true },
      },
      capabilities,
    ),
  );
  await ok(await call("admin", `${item}/publication`, { method: "PUT" }, capabilities));
  await ok(await call("recipient", `${item}/follow`, { method: "PUT" }, capabilities));
  assert.ok(scheduled && "atMs" in scheduled);
  await scheduled.run();
  const db = new DatabaseSync(databasePath);
  try {
    const row = db
      .prepare(
        `SELECT id, scheduled_at_ms, status, error_code, result_id, disclosure_class, private_target_json
       FROM protected_automation_run_lifecycle WHERE automation_id = ?`,
      )
      .get(automation.id);
    assert.ok(
      row && typeof row.id === "string" && typeof row.private_target_json === "string",
      `Expected a private target on the synthetic run: ${JSON.stringify(row)}`,
    );
    assert.equal(row.status, "failed");
    assert.equal(row.error_code, "interrupted");
    assert.equal(row.disclosure_class, "owner-private");
    assert.equal(row.result_id, null);
    assert.equal(
      db
        .prepare("SELECT count(*) AS count FROM protected_automation_runs WHERE automation_id = ?")
        .get(automation.id)?.count,
      0,
    );
    const target: unknown = JSON.parse(row.private_target_json);
    assert.ok(isRecord(target) && typeof target.chatId === "string");
    assert.equal(target.phase, "confirmed");
    const authority = { profileId: id("admin"), assertCurrent() {} };
    assert.equal(await chats.isOwnerPrivate(authority, target.chatId), true);
    const native = await chats.readEntry(authority, target.chatId);
    assert.equal(native.lifecycleRevision, target.lifecycleRevision);
    assert.deepEqual((await chats.read(authority, target.chatId)).messages, []);
    assert.equal(target.sessionKey, chats.scope(authority, target.chatId).sessionKey);
    assert.equal(
      (await ok(await call("admin", "/automations/inbox", {}, capabilities))).entries.length,
      0,
    );
    useOrdinaryTurn = true;
    assert.ok(scheduled && "atMs" in scheduled);
    try {
      await scheduled.run();
      assert.equal(observedOrdinaryWrite, true);
      assert.deepEqual(
        db
          .prepare(
            "SELECT status, error_code, disclosure_class FROM protected_automation_run_lifecycle WHERE automation_id = ? AND id != ?",
          )
          .all(automation.id, row.id)
          .map((record) => ({ ...record })),
        [{ status: "failed", error_code: "turn_failed", disclosure_class: "normal" }],
      );
    } finally {
      ordinaryWrite.resolve();
    }
  } finally {
    db.close();
  }
});

void test("protected Research drains both lanes before allowing a private handoff", async (t) => {
  const { call, ok, id, stateDir, usersRoot, encryption, chats, storageLimits } =
    await createSharingFixture(t);
  await ok(await call("owner", "/me"));
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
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
  t.after(() => research.close());
  const lanes = ["member", "isolated"] as const;
  const automationId = "test-automation";
  const mainSession = { sessionKey: "test-main-key", sessionId: "test-main" };
  const stage = (lane: (typeof lanes)[number], runId: string, sourceId = automationId) =>
    research.mutate(authority, lane, (assertCurrent, admission) =>
      research.ledger(authority, lane).run(
        (scope) =>
          scope.execute({
            type: "hostStagePublication",
            input: {
              source: { kind: "automation", automationId: sourceId, runId },
              destination: { kind: "main", ...mainSession, lifecycleRevision: "test-revision" },
              mainSession,
              operationId: `test-${runId}`,
              message: "Synthetic scheduled finding",
              now: 1,
            },
          }),
        assertCurrent,
        true,
        admission,
      ),
    );
  const publications = async (runId: string, sourceId = automationId) =>
    Promise.all(
      lanes.map(async (lane) => {
        const rows = [];
        for await (const row of research.publications(authority, lane, {
          automationId: sourceId,
          runId,
        })) {
          rows.push(row);
        }
        return rows;
      }),
    );
  const blockedRun = "blocked-run";
  const isolated = await stage("isolated", blockedRun);
  assert.ok(isRecord(isolated) && typeof isolated.operationId === "string");
  const operationId = isolated.operationId;
  await stage("member", blockedRun);
  await research.mutate(authority, "isolated", (assertCurrent, admission) =>
    research.ledger(authority, "isolated").run(
      (scope) =>
        scope.execute({
          type: "hostBindPublications",
          input: {
            operationId,
            automationId,
            runId: blockedRun,
            resultId: "result",
          },
        }),
      assertCurrent,
      true,
      admission,
    ),
  );
  const signal = new AbortController().signal;
  await assert.rejects(
    research.discardUncommittedResult(
      authority,
      { automationId, runId: blockedRun },
      {
        signal,
        commit: async () => assert.fail("A bound publication must block the handoff."),
      },
    ),
    /bound Research publication/,
  );
  const preserved = await publications(blockedRun);
  assert.deepEqual(
    preserved.map((rows) => rows.map((row) => row.resultId)),
    [[null], ["result"]],
  );

  const admission = (await listProtectedAdmissions(stateDir)).find(
    (entry) => entry.profileId === authority.profileId,
  );
  assert.ok(admission?.subject);
  const member = { ...admission, profileId: authority.profileId, subject: admission.subject };
  const capabilities =
    "automation-runs-v1,automation-results-v1,automations-context-v1,automation-conversations-v1";
  for (const scenario of ["member", "isolated", "undrained"] as const) {
    const contextAccess = scenario === "isolated" ? "isolated" : "member";
    const { automation } = await ok(
      await call(
        "owner",
        "/automations",
        {
          method: "POST",
          body: {
            name: `Synthetic private handoff (${scenario})`,
            instructions: "Summarize synthetic material.",
            whenToNotify: "Never",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            contextAccess,
            schedule: { kind: "every", everyMs: 3_600_000 },
          },
        },
        capabilities,
      ),
      201,
    );
    const item = `/automations/${automation.id}`;
    const identity = { profileId: authority.profileId, automationId: automation.id };
    const enabled = await patchProtectedAutomationWithAdmission(
      captureProtectedStateWorkerContext(stateDir),
      { ...identity, expectedRevision: Number(automation.version), enabled: true, now: Date.now() },
      { ...authority, admitStorage() {} },
    );
    assert.equal(enabled.status, "updated");
    const lifecycle: ProtectedAutomationLifecycleAuthority = {
      ...authority,
      enrollPublication: recovery.enrollPublication,
      reserveStorage: async () => ({ settle() {}, release() {} }),
      reserveReplacement: async () => assert.fail("Unexpected lifecycle replacement."),
      reserveBatchReplacement: async () => assert.fail("Unexpected lifecycle batch replacement."),
      reserveRecipient: async () => assert.fail("Unexpected follower receipt."),
      retireStorage() {},
      retainUncertainCommit: () => assert.fail("Unexpected lifecycle reconciliation."),
    };
    const runId = randomUUID();
    const runChatId = randomUUID();
    const scheduledAtMs = Date.now();
    const definitionRevision = enabled.automation.definitionRevision;
    const occurrence = { runId, scheduledAtMs, definitionRevision };
    const write = (command: Parameters<typeof writeProtectedAutomationLifecycle>[1]) =>
      writeProtectedAutomationLifecycle(stateDir, command, lifecycle);
    assert.equal((await write({ ...identity, kind: "provision" })).status, "committed");
    assert.equal(
      (
        await write({
          ...identity,
          ...occurrence,
          kind: "queue",
          trigger: "scheduled",
          contextAccess,
          now: scheduledAtMs,
        })
      ).status,
      "committed",
    );
    const started = await write({
      ...identity,
      kind: "start",
      runId,
      chatId: runChatId,
      now: scheduledAtMs,
    });
    const fresh = readFreshScheduledStart(started);
    assert.ok(fresh);
    if (scenario === "member") {
      for (const lane of lanes) {
        await stage(lane, runId, automation.id);
      }
    }
    let resultId: string | undefined;
    const privateFinalText = "Synthetic owner-only result.";
    const settleTarget = async (assertCurrent: () => void) => {
      const storage = await admit(authority.profileId, assertCurrent, "create");
      try {
        await withTranscriptWriteBudget(storage.charge, () =>
          chats.withPrivateScheduledTarget(
            { ...authority, assertCurrent },
            fresh.occurrence,
            signal,
            async (target) => {
              assert.equal(
                (
                  await writeProtectedScheduledCustody(
                    stateDir,
                    "reserve-private",
                    fresh,
                    member,
                    target,
                    lifecycle,
                    assertCurrent,
                  )
                ).status,
                "committed",
              );
              if (scenario === "member") {
                await assert.rejects(
                  writeProtectedScheduledCustody(
                    stateDir,
                    "confirm-private-running",
                    fresh,
                    member,
                    target,
                    lifecycle,
                    assertCurrent,
                  ),
                  /requires the exact settled native target/,
                );
              }
            },
            ({ chatId, sessionKey }) => storage.recordCreatedChat(chatId, sessionKey),
            async (target, assertNativeCurrent) => {
              const confirm = (start = fresh, currentMember = member, exactTarget = target) =>
                writeProtectedScheduledCustody(
                  stateDir,
                  "confirm-private-running",
                  start,
                  currentMember,
                  exactTarget,
                  lifecycle,
                  assertNativeCurrent,
                );
              if (scenario === "undrained") {
                await assert.rejects(confirm(), /requires a live Research drain/);
                return;
              }
              if (scenario === "isolated") {
                assert.deepEqual(await confirm(), { status: "conflict" });
                return;
              }
              assert.throws(() => confirm({ ...fresh }), /confirmed fresh occurrence/);
              assert.throws(
                () => confirm(fresh, { ...member, profileId: id("recipient") }),
                /confirmed fresh occurrence/,
              );
              assert.deepEqual(await confirm(fresh, { ...member, revision: member.revision + 1 }), {
                status: "conflict",
              });
              await assert.rejects(
                confirm(fresh, member, { ...target, lifecycleRevision: randomUUID() }),
                /requires the exact settled native target/,
              );
              const recoveryCommand = {
                ...identity,
                ...occurrence,
                member,
                target,
                now: Date.now(),
                kind: "confirm-private-running" as const,
              };
              await assert.rejects(write(recoveryCommand), /requires a live handoff/);
              await assert.rejects(
                writeProtectedAutomationLifecycleForOwner(stateDir, recoveryCommand, {
                  ...lifecycle,
                  operator: {
                    issuer: member.issuer,
                    subject: subjects.admin,
                    profileId: id("admin"),
                  },
                  assertOwnerCurrent() {},
                  assertRunStopped() {},
                }),
                /recovery cannot execute or publish/,
              );
              const input = {
                automationId: identity.automationId,
                centralOwnerProfileId: identity.profileId,
                definitionRevision,
                jobId: identity.automationId,
                runId,
                runAtMs: scheduledAtMs,
                completedAtMs: Date.now(),
                automationName: automation.name,
                privateFinalText,
                transcript: { sessionKey: target.sessionKey, sessionId: target.chatId },
              };
              const custody = { target, assertNativeCurrent };
              const resultAuthority = {
                ...authority,
                assertCurrent,
                enrollPublication: recovery.enrollPublication,
                reserveStorage: async (bytes: number) => storage.reserveStoredData(bytes),
                retainUncertainCommit: recovery.retainUncertainResultCommit,
              };
              const save = (result: PreparedProtectedAutomationFinishedResult = input) =>
                commitProtectedAutomationFinishedResult(stateDir, result, resultAuthority, custody);
              assert.deepEqual(
                await save(),
                { status: "conflict" },
                "pending is not running custody",
              );
              assert.deepEqual(await confirm(), { status: "committed" });
              assert.deepEqual(
                await confirm(),
                { status: "conflict" },
                "confirmation cannot replay",
              );
              assert.deepEqual(await save({ ...input, jobId: "unrelated-job" }), {
                status: "conflict",
              });
              assert.deepEqual(await save({ ...input, mainPostStaged: true }), {
                status: "conflict",
              });
              assert.deepEqual(
                await save({
                  ...input,
                  transcript: { ...input.transcript, sessionKey: "stale-target" },
                }),
                { status: "conflict" },
              );
              await assert.rejects(
                commitProtectedAutomationFinishedResult(
                  stateDir,
                  input,
                  { ...resultAuthority, profileId: id("recipient") },
                  custody,
                ),
                /authority does not match the owner/,
              );
              assert.deepEqual(
                await commitProtectedAutomationFinishedResult(stateDir, input, resultAuthority),
                { status: "conflict" },
              );
              const retained = await save();
              assert.equal(retained.status, "created");
              if (retained.status !== "created") {
                assert.fail("Expected the result writer to settle the confirmed running target.");
              }
              assert.deepEqual(await save(), { ...retained, status: "duplicate" });
              resultId = retained.id;
            },
          ),
        );
      } finally {
        storage.release();
      }
    };
    if (scenario === "undrained") {
      await settleTarget(authority.assertCurrent);
    } else {
      await research.discardUncommittedResult(
        authority,
        { automationId: automation.id, runId },
        {
          signal,
          async commit(assertCurrent) {
            assert.deepEqual(await publications(runId, automation.id), [[], []]);
            await settleTarget(assertCurrent);
          },
        },
      );
    }
    if (scenario === "member") {
      assert.ok(resultId);
      const resultUrl = `${item}/runs/${resultId}`;
      assert.equal(
        (await ok(await call("owner", resultUrl, {}, capabilities))).run.text,
        privateFinalText,
      );
      assert.equal((await call("recipient", resultUrl, {}, capabilities)).status, 404);
      assert.equal(
        (await call("owner", `${item}/replies?resultId=${resultId}`, {}, capabilities)).status,
        404,
      );
    }
  }
  recovery.assertSettled();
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
    const request = (value: unknown, lane: "member" | "isolated" = "member") =>
      research.mutate(authority, lane, (assertCurrent, admission) =>
        research.ledger(authority, lane).run(
          (scope) =>
            scope.execute({
              type: "request",
              input: { request: parseRequest(value), now: Date.now() },
            }),
          assertCurrent,
          true,
          admission,
        ),
      );
    const topics = (member: Member, query = "") =>
      call(member, `/research/topics${query}`, {}, "automation-conversations-v1");
    assert.deepEqual(await ok(await topics("outsider")), { topics: [] });
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), []);
    await request({
      action: "add",
      id: "synthetic-goal",
      title: "Synthetic goal",
      brief: "Initial evidence",
    });
    await request({ action: "add", id: "zz-goal", title: "Second member goal" });
    await request(
      { action: "add", id: "synthetic-goal", title: "Isolated goal", brief: "Private run context" },
      "isolated",
    );
    const first = await ok(await topics("owner", "?limit=1"));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, first));
    assert.equal(first.topics.length, 1);
    assert.ok(first.topics[0]);
    assert.equal(first.topics[0].id, "synthetic-goal");
    assert.equal(first.topics[0].revision, "1");
    assert.equal(first.topics[0].lane, "member");
    assert.equal(Object.hasOwn(first.topics[0], "brief"), false);
    assert.ok(first.nextCursor);
    const second = await ok(await topics("owner", `?limit=1&cursor=${first.nextCursor}`));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, second));
    assert.ok(second.topics[0]);
    assert.equal(second.topics[0].id, "zz-goal");
    assert.equal(second.topics[0].lane, "member");
    assert.ok(second.nextCursor);
    const third = await ok(await topics("owner", `?limit=1&cursor=${second.nextCursor}`));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, third));
    assert.ok(third.topics[0]);
    assert.equal(third.topics[0].id, "synthetic-goal");
    assert.equal(third.topics[0].lane, "isolated");
    assert.equal(third.nextCursor, undefined);
    const conversationCapabilities = async (capabilities: string) =>
      (await ok(await call("owner", "/me", {}, capabilities))).capabilities.conversations;
    assert.equal(
      Object.hasOwn(await conversationCapabilities("automation-conversations-v1"), "topicDetail"),
      false,
    );
    assert.equal(
      (await conversationCapabilities("automation-conversations-v1, research-topic-detail-v1"))
        .topicDetail,
      true,
    );
    const detail = (member: Member, topicId: string, query = "?lane=member") =>
      call(member, `/research/topics/${topicId}${query}`, {}, "automation-conversations-v1");
    const opened = await ok(await detail("owner", "synthetic-goal"));
    assert.ok(Value.Check(ProtectedResearchTopicDetailResponseSchema, opened));
    assert.equal(opened.topic.lane, "member");
    assert.equal(opened.topic.title, "Synthetic goal");
    assert.equal(opened.topic.brief, "Initial evidence");
    assert.equal(opened.topic.revision, "1");
    assert.equal(opened.topic.linkedConversationCount, 0);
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
        id: "synthetic-goal",
        expectedRevision: 1,
        changes: { brief: "Unadmitted growth".repeat(100) },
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
    assert.equal(topic.brief, "Initial evidence");
    userLimit = storageLimits.userBytes;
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
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), stored);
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
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), stored);
    recovery.assertSettled();
    await app.startAutomations(() => {});
    const main = await ok(
      await call("owner", "/conversations/main", {}, "automation-conversations-v1"),
    );
    const mainBefore = await ok(await call("owner", `/chats/${main.chatId}`));
    const closeRequest = {
      requestId: "close-synthetic-goal",
      expectedRevision: "1",
      lane: "member",
      confirm: true,
    } as const;
    const close = (member: Member, closeInput: object = closeRequest) =>
      call(
        member,
        "/research/topics/synthetic-goal/close",
        {
          method: "POST",
          body: closeInput,
        },
        "automation-conversations-v1",
      );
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
      call(
        member,
        `/research/outcomes/${encodeURIComponent(outcomeId)}`,
        {},
        "automation-conversations-v1",
      );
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
        ["member", "zz-goal"],
        ["isolated", "synthetic-goal"],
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

void test("protected conversations negotiate private Main and recover one creation through activation", async (t) => {
  const entered = createDeferredCore<void>();
  const turnStart = createDeferredCore<ProtectedAutomationStartRequest>();
  const { app, call, ok, id, chats } = await createSharingFixture(t, async (turn) => {
    if (turn.input.text === "Create from an admitted Main turn.") {
      entered.resolve();
      const request = await turnStart.promise;
      assert.ok(turn.automationChat?.start);
      assert.equal((await turn.automationChat.start(request)).status, "draft");
    }
  });
  const capabilities =
    "profile-v1, agents-v1, automation-runs-v1, automation-conversations-v1, automations-context-v1, automations-chat-v1";
  const invoke = (
    member: Member,
    route: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call(member, route, init, capabilities);
  const main = await ok(await invoke("owner", "/conversations/main"));
  assert.deepEqual(await ok(await invoke("owner", "/conversations/main")), main);
  const followerMain = await ok(await invoke("recipient", "/conversations/main"));
  assert.notEqual(main.chatId, followerMain.chatId);
  assert.equal((await invoke("recipient", `/chats/${main.chatId}`)).status, 404);
  assert.equal(
    (
      await invoke("owner", "/conversations/main", {
        headers: { "x-grogu-profile": id("recipient") },
      })
    ).status,
    403,
  );
  assert.equal((await call("owner", "/conversations/main", {}, "")).status, 404);
  assert.deepEqual(await ok(await invoke("owner", "/research/outcomes?limit=1")), {
    outcomes: [],
  });
  assert.equal((await invoke("owner", "/research/outcomes?limit=51")).status, 400);
  assert.equal((await invoke("owner", "/research/outcomes?filter=successful")).status, 400);
  assert.equal((await call("owner", "/research/outcomes", {}, "")).status, 404);
  const oldChats = await ok(await call("owner", "/chats", {}, ""));
  assert.equal(
    oldChats.chats.some(
      (chat: Record<string, unknown>) => "main" in chat || "automationReply" in chat,
    ),
    false,
  );
  const catalog = await ok(await invoke("owner", "/automations/catalog"));
  const request = {
    requestId: "synthetic-weather",
    start: true,
    draft: {
      name: "Synthetic weather watch",
      instructions: "Observe synthetic weather in a supplied fixture location.",
      whenToNotify: "Only when useful.",
      contextAccess: "member",
      agentId: catalog.defaultAgentId,
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 3_600_000 },
    },
  } satisfies ProtectedAutomationStartRequest;
  const intentOnly = { ...request, requestId: "synthetic-intent-only" };
  const ownerAuthority = {
    profileId: id("owner"),
    assertCurrent() {},
    async revalidate() {},
  };
  await chats.appendConversationMessage(ownerAuthority, main.chatId, {
    operationId: `protected-automation-create-intent:${intentOnly.requestId}`,
    text: "",
    creationIntent: intentOnly,
    expectedLifecycleRevision:
      (await chats.readEntry(ownerAuthority, main.chatId)).lifecycleRevision ?? null,
  });
  const unresolvedIntent = await invoke("owner", `/automations/start/${intentOnly.requestId}`);
  assert.equal(unresolvedIntent.status, 409);
  assert.equal((await unresolvedIntent.json()).error.code, "creation_pending");
  const recoveredIntent = await ok(
    await invoke("owner", "/automations/start", { method: "POST", body: intentOnly }),
  );
  assert.equal(recoveredIntent.status, "saved-not-started");
  assert.equal(recoveredIntent.enabled, false);
  assert.deepEqual(
    await ok(await invoke("owner", "/automations/start", { method: "POST", body: intentOnly })),
    recoveredIntent,
  );
  const nativeReceipt = holdNextNativeReply(
    t,
    (command) =>
      command.type === "protectedAutomations.create" &&
      isRecord(command.input) &&
      command.input.profileId === id("owner"),
  );
  const starting = invoke("owner", "/automations/start", { method: "POST", body: request });
  const release = await Promise.race([
    nativeReceipt,
    starting.then(async (response) =>
      assert.fail(`Expected the native save: ${await response.clone().text()}`),
    ),
  ]);
  const target = { ownerProfileId: id("owner"), chatId: main.chatId };
  const signal = AbortSignal.timeout(10_000);
  const closing = app.chatDisclosures.closeTrackedAdmission(target, signal);
  try {
    const otherClosed = await app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId: id("recipient"), chatId: followerMain.chatId },
      signal,
    );
    assert.equal(otherClosed.status, "closed");
    otherClosed.reopen();
    assert.equal(app.chatDisclosures.hasActive(target), true, "The native save still holds Main.");
  } finally {
    release();
  }
  const closed = await closing;
  assert.equal(closed.status, "closed");
  try {
    const other = await ok(
      await invoke("recipient", "/automations/start", {
        method: "POST",
        body: { ...request, requestId: "independent-member-draft", start: false },
      }),
      201,
    );
    assert.equal(other.status, "draft");
    assert.equal(
      (
        await invoke("owner", "/automations/start", {
          method: "POST",
          body: { ...request, requestId: "blocked-by-main-close", start: false },
        })
      ).status,
      503,
    );
  } finally {
    closed.reopen();
  }
  const partial = await ok(await starting, 201);
  assert.equal(partial.status, "saved-not-started");
  assert.equal(partial.enabled, false);
  assert.equal(partial.error.code, "scheduler_unavailable");
  const pausedRequest = { ...request, requestId: "synthetic-paused-before-activation" };
  const pendingPause = await ok(
    await invoke("owner", "/automations/start", { method: "POST", body: pausedRequest }),
    201,
  );
  const pausedBeforeActivation = await ok(
    await invoke("owner", `/automations/${pendingPause.automationId}`, {
      method: "PATCH",
      headers: { "if-match": pendingPause.version },
      body: { enabled: false },
    }),
  );
  assert.ok(Value.Check(ProtectedAutomationResponseSchema, pausedBeforeActivation));
  const deletedRequest = { ...request, requestId: "synthetic-deleted-before-activation" };
  const pendingDelete = await ok(
    await invoke("owner", "/automations/start", { method: "POST", body: deletedRequest }),
    201,
  );
  const editedRequest = { ...request, requestId: "synthetic-edited" };
  const editedPartial = await ok(
    await invoke("owner", "/automations/start", { method: "POST", body: editedRequest }),
    201,
  );
  await ok(
    await invoke("owner", `/automations/${editedPartial.automationId}`, {
      method: "PATCH",
      headers: { "if-match": editedPartial.version },
      body: { name: "Member-edited weather watch" },
    }),
  );
  const changedRetry = await invoke("owner", "/automations/start", {
    method: "POST",
    body: editedRequest,
  });
  assert.equal(changedRetry.status, 409);
  assert.equal((await changedRetry.json()).error.code, "creation_definition_changed");
  assert.equal((await invoke("recipient", `/automations/start/${request.requestId}`)).status, 404);
  assert.equal(
    (
      await invoke("owner", "/automations/start", {
        method: "POST",
        body: { ...request, start: false },
      })
    ).status,
    409,
  );
  await app.startAutomations(() => {});
  const activatedIntent = await ok(
    await invoke("owner", "/automations/start", { method: "POST", body: intentOnly }),
  );
  assert.equal(activatedIntent.automationId, recoveredIntent.automationId);
  assert.equal(activatedIntent.status, "started");
  assert.deepEqual(
    await ok(await invoke("owner", `/automations/start/${intentOnly.requestId}`)),
    activatedIntent,
  );
  await ok(
    await call(
      "owner",
      `/automations/${pendingDelete.automationId}`,
      { method: "DELETE", headers: { "if-match": pendingDelete.version } },
      `${capabilities}, automation-delete-v1`,
    ),
    204,
  );
  const started = await ok(
    await invoke("owner", "/automations/start", { method: "POST", body: request }),
  );
  assert.equal(started.automationId, partial.automationId);
  assert.equal(started.status, "started");
  assert.equal(started.enabled, true);
  assert.ok(started.nextCheckAt);
  const resumePaused = await ok(
    await invoke("owner", "/automations/start", { method: "POST", body: pausedRequest }),
  );
  assert.equal(resumePaused.enabled, false);
  assert.equal(resumePaused.status, "saved-not-started");
  assert.equal(resumePaused.version, pausedBeforeActivation.automation.version);
  assert.equal(resumePaused.nextCheckAt, null);
  assert.equal(resumePaused.error.code, "activation_interrupted");
  assert.deepEqual(
    await ok(await invoke("owner", "/automations/start", { method: "POST", body: pausedRequest })),
    resumePaused,
  );
  for (const response of [
    await invoke("owner", `/automations/start/${deletedRequest.requestId}`),
    await invoke("owner", "/automations/start", { method: "POST", body: deletedRequest }),
  ]) {
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "automation_unavailable");
  }
  const { contextAccess: _contextAccess, ...isolatedDraft } = request.draft;
  const draftOnly = await ok(
    await invoke("owner", "/automations/start", {
      method: "POST",
      body: { requestId: "synthetic-draft", draft: isolatedDraft, start: false },
    }),
    201,
  );
  assert.equal(draftOnly.status, "draft");
  assert.equal(draftOnly.enabled, false);
  assert.equal(draftOnly.definition.contextAccess, "isolated");
  assert.deepEqual(
    await ok(await invoke("owner", "/automations/start", { method: "POST", body: request })),
    started,
  );
  assert.deepEqual(
    await ok(await invoke("owner", `/automations/start/${request.requestId}`)),
    started,
  );
  const paused = await ok(
    await invoke("owner", `/automations/${started.automationId}`, {
      method: "PATCH",
      headers: { "if-match": started.version },
      body: { enabled: false },
    }),
  );
  assert.ok(Value.Check(ProtectedAutomationResponseSchema, paused));
  assert.equal(paused.automation.enabled, false);
  const reconciled = await ok(await invoke("owner", `/automations/start/${request.requestId}`));
  assert.equal(reconciled.enabled, false);
  assert.equal(reconciled.status, "saved-not-started");
  assert.equal(reconciled.version, paused.automation.version);
  assert.equal(reconciled.nextCheckAt, null);
  assert.deepEqual(
    await ok(await invoke("owner", "/automations/start", { method: "POST", body: request })),
    reconciled,
  );
  const listing = await ok(await invoke("owner", "/automations"));
  assert.equal(
    listing.automations.some((record: { id: string }) => record.id === pendingDelete.automationId),
    false,
  );
  assert.equal(
    listing.automations.filter((record: { id: string }) => record.id === partial.automationId)
      .length,
    1,
  );
  const transcript = await ok(await invoke("owner", `/chats/${main.chatId}`));
  assert.equal(
    transcript.chat.messages.filter(
      (message: { automationCreated?: { requestId: string; status: string } }) =>
        message.automationCreated?.requestId === request.requestId &&
        message.automationCreated.status === "started",
    ).length,
    1,
  );
  const oldTranscript = await ok(await call("owner", `/chats/${main.chatId}`, {}, ""));
  assert.equal(
    oldTranscript.chat.messages.some(
      (message: Record<string, unknown>) => "automationCreated" in message,
    ),
    false,
  );
  const anchor = transcript.chat.messages.find(
    (message: { id: string; automationCreated?: { requestId: string; status: string } }) =>
      message.automationCreated?.requestId === request.requestId &&
      message.automationCreated.status === "started",
  ).id;
  await appendTranscriptMessages(
    {
      ...chats.scope({ profileId: id("owner"), assertCurrent() {} }, main.chatId),
      sessionId: main.chatId,
    },
    {
      messages: Array.from({ length: 41 }, (_, index) => ({
        message: {
          role: "user",
          content: `Synthetic retained turn ${index}`,
          timestamp: Date.now(),
        },
      })),
    },
  );
  const pagedCapabilities = `${capabilities}, chat-pages-v1`;
  const newest = await ok(
    await call("owner", `/chats/${main.chatId}?limit=40`, {}, pagedCapabilities),
  );
  assert.equal(newest.chat.messages.length, 40);
  assert.equal(
    newest.chat.messages.some((message: { id: string }) => message.id === anchor),
    false,
  );
  const anchored = await ok(
    await call(
      "owner",
      `/chats/${main.chatId}?limit=40&from=${encodeURIComponent(anchor)}`,
      {},
      pagedCapabilities,
    ),
  );
  assert.equal(anchored.chat.messages[0].id, anchor);
  assert.equal(anchored.page.reset, undefined);
  const legacyFull = await ok(await invoke("owner", `/chats/${main.chatId}?limit=40`));
  assert.equal("page" in legacyFull, false);
  assert.ok(legacyFull.chat.messages.some((message: { id: string }) => message.id === anchor));
  await ok(
    await call(
      "owner",
      `/automations/${draftOnly.automationId}`,
      { method: "DELETE", headers: { "if-match": draftOnly.version } },
      `${capabilities}, automation-delete-v1`,
    ),
    204,
  );
  for (const response of [
    await invoke("owner", "/automations/start/synthetic-draft"),
    await invoke("owner", "/automations/start", {
      method: "POST",
      body: { requestId: "synthetic-draft", draft: isolatedDraft, start: false },
    }),
  ]) {
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "automation_unavailable");
  }
  const turnRequest = { ...request, requestId: "admitted-turn-draft", start: false };
  const turn = await invoke("owner", `/chats/${main.chatId}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Create from an admitted Main turn." },
  });
  assert.equal(turn.status, 200);
  await Promise.race([
    entered.promise,
    turn
      .clone()
      .text()
      .then((text) => assert.fail(`Expected the Main turn: ${text}`)),
  ]);
  const draining = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
  turnStart.resolve(turnRequest);
  const finished = await draining;
  assert.equal(finished.status, "closed");
  finished.reopen();
  assert.match(await turn.text(), /"type":"done"/u);
  const receipt = await ok(await invoke("owner", `/automations/start/${turnRequest.requestId}`));
  assert.equal(receipt.status, "draft");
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
  const capabilities = "automation-conversations-v1";
  const { chatId } = await ok(await call("owner", "/conversations/main", {}, capabilities));
  const other = await ok(await call("recipient", "/conversations/main", {}, capabilities));
  const send = (member: Member, targetId: string, text: string) =>
    call(
      member,
      `/chats/${targetId}/turns`,
      { method: "POST", body: { text, provider: "sparky", model: "synthetic" } },
      capabilities,
    );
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

void test("a detached automation reply holds its Main source and a marked source cannot escape", async (t) => {
  const entered = createDeferredCore<string | undefined>();
  const resume = createDeferredCore<void>();
  const setupFailures = new Map<string, ProtectedError>();
  const { app, call, ok, id, chats, stateDir, databasePath } = await createSharingFixture(
    t,
    async (turn) => {
      entered.resolve(turn.replyContextText);
      await resume.promise;
    },
    undefined,
    {
      managedResearchOwnerFactory(input) {
        return createManagedResearchOwner({
          ...input,
          async read(profileId, automationId) {
            const failure = setupFailures.get(profileId);
            if (failure) {
              throw failure;
            }
            return input.read(profileId, automationId);
          },
        });
      },
    },
  );
  const caps = "automation-conversations-v1,automation-runs-v1";
  const invoke = (route: string, body?: object) =>
    call("owner", route, body ? { method: "POST", body } : {}, caps);
  const { chatId } = await ok(await invoke("/conversations/main"));
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  const { automation } = await ok(
    await invoke("/automations", {
      name: "Synthetic alert",
      instructions: "Review synthetic material.",
      whenToNotify: "Never",
      agentId: "grogu",
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 3_600_000 },
    }),
    201,
  );
  const runId = randomUUID();
  const result = await commitProtectedAutomationFinishedResult(
    stateDir,
    {
      automationId: automation.id,
      definitionRevision: Number(automation.version),
      centralOwnerProfileId: authority.profileId,
      jobId: automation.id,
      runAtMs: 1_000,
      runId,
      completedAtMs: 2_000,
      automationName: automation.name,
      privateFinalText: "Independent native result.",
      transcript: { sessionKey: "synthetic-session-key", sessionId: randomUUID() },
    },
    {
      ...authority,
      enrollPublication: () => ({ finish: () => {} }),
      reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
      retainUncertainCommit: () => assert.fail("Expected a committed synthetic result."),
    },
  );
  assert.equal(result.status, "created");
  const topicId = "synthetic-topic";
  const card = await chats.appendConversationMessage(authority, chatId, {
    operationId: "synthetic-main-reply-card",
    text: "[[GROGU_NOTIFICATION]]\nSelected Main-only text.\n[[/GROGU_NOTIFICATION]]",
    alert: { automationId: automation.id, resultId: result.id, topicId, runId, audience: "owner" },
  });
  const route = `/automations/${automation.id}/replies`;
  const reply = { resultId: result.id, topicId, mainMessageId: card.messageId, destination: "new" };
  const destination = await ok(await invoke(route, { ...reply, requestId: "main-linked" }));
  const send = () =>
    invoke(`/chats/${destination.chatId}/turns`, {
      provider: "sparky",
      model: "synthetic",
      text: "Answer from the selected card.",
      replyContext: { bindingId: destination.context.bindingId },
    });
  const detached = await send();
  assert.equal(detached.status, 200);
  const target = { ownerProfileId: authority.profileId, chatId };
  let closing: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission>;
  try {
    assert.match((await entered.promise) ?? "", /Selected Main-only text\./u);
    await detached.body!.cancel();
    closing = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
    assert.equal(
      app.chatDisclosures.hasActive(target),
      true,
      "The detached turn still holds Main.",
    );
  } finally {
    resume.resolve();
  }
  const closed = await closing;
  assert.equal(closed.status, "closed");
  try {
    const saved = await chats.read(authority, destination.chatId);
    assert.ok(
      saved.messages.some(
        ({ text }) => text === "Synthetic reply to Answer from the selected card.",
      ),
    );
    const db = new DatabaseSync(databasePath);
    try {
      db.prepare(
        "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
      ).run(target.ownerProfileId, target.chatId);
    } finally {
      db.close();
    }
  } finally {
    closed.reopen();
  }
  for (const blocked of [
    await send(),
    await invoke(route, { ...reply, requestId: "marked-source" }),
  ]) {
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).error.code, "delivery_pending");
  }
  const independent = await ok(
    await invoke(route, {
      requestId: "independent-result",
      resultId: result.id,
      destination: "new",
    }),
  );
  assert.equal(independent.created, true);
  await app.startAutomations(() => {});
  assert.equal((await invoke("/me")).status, 200);
  const otherResearch = await ok(await call("recipient", "/research", {}, caps));
  assert.equal(otherResearch.enabled, true);
  setupFailures.set(
    id("recipient"),
    new ProtectedError(409, "delivery_pending", "The chat update was not confirmed."),
  );
  const failedSetup = await call("recipient", "/me", {}, caps);
  assert.equal(failedSetup.status, 409);
  assert.equal((await failedSetup.json()).error.message, "The chat update was not confirmed.");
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

void test("chat publications drain exact ordinary recovery and refuse marked sources and destinations", async (t) => {
  const mainEntered = createDeferredCore<void>();
  const releaseMain = createDeferredCore<void>();
  const afterTurnDrain =
    createDeferredCore<
      ReturnType<ReturnType<typeof createProtectedChatDisclosures>["closeTrackedAdmission"]>
    >();
  const { app, call, ok, id, restart, databasePath, chats, stateDir } = await createSharingFixture(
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
      if (turn.input.text === "unbound private source") {
        markPrivate(turn.id);
      }
      if (turn.input.text === "ordinary recovery") {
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
  function markPrivate(chatId: string) {
    // Test a pre-existing marker without adding a production transition.
    const db = new DatabaseSync(databasePath);
    try {
      db.prepare(
        "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
      ).run(authority.profileId, chatId);
    } finally {
      db.close();
    }
  }
  await app.startAutomations(() => {});
  const capabilities = "profile-v1,automation-runs-v1,automation-conversations-v1";
  const invoke = (route: string, init?: { method?: string; body?: object }) =>
    call("owner", route, init, capabilities);
  const { chatId: main } = await ok(await invoke("/conversations/main"));
  const send = async (chatId: string, text: string) => {
    const response = await invoke(`/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200);
    return response;
  };
  const postFromChat = async (text: string) => {
    const { chat } = await ok(await invoke("/chats", { method: "POST", body: {} }));
    assert.match(await (await send(chat.id, text)).text(), /"type":"done"/u);
    return chat.id;
  };
  const pruneRunReceipt = async (chatId: string) => {
    const scope = { ...chats.scope(authority, chatId), sessionId: chatId };
    const events = await loadTranscriptEvents(scope);
    const retained = events.filter(
      (event) =>
        !(isRecord(event) && isRecord(event.message) && isRecord(event.message.protectedRunUsage)),
    );
    assert.equal(retained.length, events.length - 1);
    await replaceTranscriptEvents(scope, retained);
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
  let bound: string;
  let unbound: string;
  let ordinary: string;
  try {
    await mainEntered.promise;
    bound = await postFromChat("bound private source");
    // Recovery can bind the source reply but cannot append to the busy destination.
    await ok(await invoke("/automations/inbox"));
    assert.equal(await hasBoundPendingResult(bound), true);
    await pruneRunReceipt(bound);
    markPrivate(bound);
    unbound = await postFromChat("unbound private source");
    ordinary = await postFromChat("ordinary recovery");
    // The turn may bind its own source even after new admissions close.
    const closed = await afterTurnDrain.promise;
    assert.equal(closed.status, "closed");
    assert.equal(await hasBoundPendingResult(ordinary), true);
    await pruneRunReceipt(ordinary);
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
      { ...target, chatId: bound },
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
  assert.equal(await hasBoundPendingResult(bound), true);
  assert.equal(await hasBoundPendingResult(unbound), false);

  const alert = {
    automationId: randomUUID(),
    resultId: randomUUID(),
    runId: randomUUID(),
    audience: "owner" as const,
  };
  const conversations = createProtectedAutomationConversations({
    chats,
    chatDisclosures: createProtectedChatDisclosures(),
    readResult: async () => ({
      text: "[[GROGU_NOTIFICATION]]\nSynthetic ordinary notification.\n[[/GROGU_NOTIFICATION]]",
      alert,
    }),
    assertPublicationSource: async () => assert.fail("This is a standalone inbox notification."),
    withStorage: (_authority, _kind, operation) => operation(),
    assertIdle() {},
  });
  const notice = await conversations.deliver(authority, { alert, text: "" });
  assert.equal((await conversations.anchors(authority))[0]?.main.messageId, notice.messageId);

  markPrivate(main);
  assert.deepEqual(await conversations.anchors(authority), []);
  await assert.rejects(
    conversations.deliver(authority, { alert: { ...alert, runId: randomUUID() }, text: "" }),
    { code: "delivery_pending" },
  );
  await postFromChat("private Main destination");
  await ok(await invoke("/automations/inbox"));
  await restart();
  assert.deepEqual(await findings(), ["Synthetic finding: ordinary recovery"]);
});

void test("ordinary chat deletion drains through native share and side cascade cleanup", async (t) => {
  const { app, call, ok, id, databasePath } = await createSharingFixture(t);
  const capabilities = "profile-v1,sharing-v1,side-chats-v1";
  const invoke = (route: string, init?: Parameters<typeof call>[2]) =>
    call("owner", route, init, capabilities);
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
  const privateChat = await create();
  const ownerProfileId = id("owner");
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(
      "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
    ).run(ownerProfileId, privateChat.id);
  } finally {
    db.close();
  }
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
      { ownerProfileId, chatId: privateChat.id },
      t.signal,
    );
    assert.equal(unrelated.status, "closed");
    unrelated.reopen();
    assert.equal(drained, false);
  } finally {
    cleanup.release();
    assert.deepEqual(await ok(await deleting), { deletedSideChats: [side.id] });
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
    await invoke(`/chats/${privateChat.id}`, {
      method: "DELETE",
      headers: { "if-match": privateChat.version },
    }),
  );
  assert.equal((await invoke(`/chats/${privateChat.id}`)).status, 404);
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
          assert.ok(isRecord(topic) && typeof topic.deliveryContextId === "string");
          const post = turn.sessionAccess.postResult;
          assert.ok(post);
          for (const reference of ["main", turn.id]) {
            const input: Parameters<NonNullable<ProtectedTurn["sessionAccess"]["postResult"]>>[0] =
              {
                reference,
                message: `Synthetic posted finding for ${reference === "main" ? "Main" : "side"}.`,
                operationId: `native-side-post-${reference}`,
                contextId: topic.deliveryContextId,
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
  const capabilities =
    "profile-v1, agents-v1, automation-conversations-v1, automation-runs-v1, side-chats-v1";
  const invoke = (member: Member, route: string, init: { method?: string; body?: object } = {}) =>
    call(member, route, init, capabilities);
  const researchFlags = async (member: Member) => {
    const { research, close } = (await ok(await invoke(member, "/me"))).capabilities.conversations;
    return { research, close };
  };
  assert.deepEqual(await researchFlags("owner"), { research: true, close: true });
  assert.deepEqual(await researchFlags("development"), { research: false, close: false });
  assert.equal((await invoke("development", "/research")).status, 503);
  const { chat } = await ok(await invoke("owner", "/chats", { method: "POST", body: {} }));
  const send = async (member: Member, chatId: string, text: string, caps = capabilities) => {
    const response = await call(
      member,
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        body: { text, provider: "sparky", model: "synthetic" },
      },
      caps,
    );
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
  await send("owner", chat.id, "legacy-question", "profile-v1, agents-v1");
  const ownerTopics = await ok(await invoke("owner", "/research/topics"));
  const recipientTopics = await ok(await invoke("recipient", "/research/topics"));
  assert.deepEqual(
    ownerTopics.topics.map((topic: { id: string }) => topic.id),
    ["http-origin", "http-side", "legacy-question"],
  );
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

void test("protected producers admit bounded intake into separate native Research lanes", async (t) => {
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
  const fixture = await createSharingFixture(t, async (turn) => {
    assert.equal(turn.researchTopics?.producer, true);
    assert.equal(turn.researchPass, undefined);
    assert.equal(turn.researchTopics?.conversation, undefined);
    assert.equal(turn.researchTopics?.resultScope, undefined);
    const tool = factory.create({
      sessionKey: turn.target.sessionKey,
      sessionId: turn.id,
      assertInvocationCurrent: turn.assertCurrent,
      toolRuntimeBindings: { "research-topics": turn.researchTopics },
    });
    assert.ok(tool && !Array.isArray(tool));
    const lane = turn.automationContextAccess === "isolated" ? "isolated" : "member";
    await tool.execute("intake", {
      action: "add",
      id: "producer-goal",
      title: `${lane} source evidence`,
    });
    for (const request of [
      { action: "due" },
      {
        action: "record_check",
        id: "producer-goal",
        expectedRevision: 1,
        operationId: "forged-check",
      },
      { action: "source_set", id: "provider", minimumIntervalMinutes: 1 },
    ]) {
      assert.equal(Value.Check(tool.parameters, request), false);
      await assert.rejects(
        tool.execute("denied", request),
        /producer admits source and topic intake only/,
      );
    }
    const details = (await tool.execute("read", { action: "get", id: "producer-goal" })).details;
    found.set(lane, details);
  });
  const { app, call, ok, id, restart } = fixture;
  const capabilities =
    "profile-v1, agents-v1, automations-context-v1, automation-runs-v1, automation-conversations-v1";
  const invoke = (
    member: Member,
    route: string,
    init: {
      method?: string;
      body?: object;
      headers?: Record<string, string>;
    } = {},
  ) => call(member, route, init, capabilities);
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
  for (const lane of ["member", "isolated"] as const) {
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
    const saved = await ok(await invoke("owner", `/automations/${automation.id}`));
    await ok(
      await invoke("owner", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": saved.automation.version },
        body: { enabled: false },
      }),
    );
    const topic = found.get(lane);
    assert.ok(isRecord(topic));
    assert.equal(topic.title, `${lane} source evidence`);
    assert.equal(topic.serviceCount, 0);
    assert.equal(topic.origin, "automation");
    assert.deepEqual(topic.sessionRefs, []);
  }
  const topics = await ok(await invoke("owner", "/research/topics"));
  assert.deepEqual(
    topics.topics.map((topic: { lane: string; title: string }) => [topic.lane, topic.title]),
    [
      ["member", "member source evidence"],
      ["isolated", "isolated source evidence"],
    ],
  );
  assert.deepEqual(await ok(await invoke("recipient", "/research/topics")), { topics: [] });
  assert.notEqual(id("owner"), id("recipient"));
});

function measureNativeTurnBroker(
  t: TestContext,
  label: string,
  canonical: { requests: string[]; readonly completedRequests: number },
  shutdown: () => Promise<void>,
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
      if (requests > 500 && !failure) {
        failure = new Error(`${label} exceeded 500 SQLite writer-broker requests.`);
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
    const gateways = new Map<
      string,
      { schedulerSignal: AbortSignal; lifetimeSignal?: AbortSignal }
    >();
    const instances = new Set<PluginInstanceHandle>();
    const activeTurns = new Map<
      string,
      { lane: string; turn: ProtectedTurn; sessions: Set<string>; runtimeLeasePhase: string }
    >();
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
          gateways: [...gateways].map(([lane, gateway]) => ({
            lane,
            schedulerAborted: gateway.schedulerSignal.aborted,
            lifetimeAborted: gateway.lifetimeSignal?.aborted ?? null,
          })),
          activeResources: process.getActiveResourcesInfo(),
          modelRequests: providerState.native?.requests.length ?? null,
          completedModelRequests: providerState.native?.completedRequests ?? null,
          activeSyntheticTurns: [...activeTurns.values()].map((state) => ({
            lane: state.lane,
            runId: state.turn.runId,
            sessionId: state.turn.id,
            signalAborted: state.turn.signal.aborted,
            observedRuntimeLeasePhase: state.runtimeLeasePhase,
            childSessionAccessKeys: [...state.sessions],
          })),
          pluginWork: [...instances]
            .filter(
              (instance) =>
                instance.retainedWorkCount ||
                instance.ordinaryCallCount ||
                instance.replacementPending ||
                instance.disposing,
            )
            .slice(0, 24)
            .map((instance) => ({
              id: instance.owner?.record.id,
              retainedWorkCount: instance.retainedWorkCount,
              ordinaryCallCount: instance.ordinaryCallCount,
              replacementPending: instance.replacementPending,
              disposing: instance.disposing,
              acceptingCalls: instance.acceptingCalls,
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
    let isolatedReadTitle: string | undefined;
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
          } else if (turn.input.text === "Inspect and steer the isolated topic.") {
            const selected = (
              await tool.execute("isolated-reply-read", {
                action: "get",
                id: "scheduled-ready",
              })
            ).details;
            assert.ok(isRecord(selected) && typeof selected.revision === "number");
            isolatedReadTitle = typeof selected.title === "string" ? selected.title : undefined;
            assert.equal(isolatedReadTitle, "A synthetic isolated question");
            await tool.execute("isolated-reply-steer", {
              action: "update",
              id: "scheduled-ready",
              expectedRevision: selected.revision,
              changes: { brief: "A member-selected isolated follow-up." },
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
          managedResearchOwnerFactory: (input) =>
            createManagedResearchOwner(input, researchCadence),
        },
      ),
    );
    const capabilities =
      "profile-v1,agents-v1,automation-runs-v1,automation-conversations-v1,automations-context-v1";
    const invoke = (
      route: string,
      init: { method?: string; body?: object; headers?: Record<string, string> } = {},
    ) => call("owner", route, init, capabilities);
    await app.startAutomations(() => {});
    const setEnabled = async (
      member: "owner" | "recipient" | "admin" | "second" | "outsider",
      enabled: boolean,
    ) => {
      const state = await ok(await call(member, "/research", {}, capabilities));
      if (state.enabled !== enabled) {
        await ok(
          await call(
            member,
            `/automations/${state.automationId}`,
            {
              method: "PATCH",
              headers: { "if-match": state.version },
              body: { enabled },
            },
            capabilities,
          ),
        );
      }
    };
    for (const member of ["owner", "recipient", "admin"] as const) {
      const saved = await ok(
        await call(member, `/automations/${managedResearchId(id(member))}`, {}, capabilities),
      );
      assert.equal(saved.automation.name, "Research");
      assert.equal(saved.automation.enabled, true);
    }
    const development = await call(
      "development",
      `/automations/${managedResearchId(id("development"))}`,
      {},
      capabilities,
    );
    assert.equal(development.status, 404);
    for (const member of ["recipient", "admin", "second"] as const) {
      await setEnabled(member, false);
    }
    await admitMember("outsider");
    const newcomer = await ok(
      await call("outsider", `/automations/${managedResearchId(id("outsider"))}`, {}, capabilities),
    );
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
    assert.equal(saved.automation.contextAccess, "isolated");
    assert.deepEqual((await ok(await invoke("/automations"))).automations, []);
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
    const paced = await ok(
      await call(
        "owner",
        `/automations/${research.automationId}`,
        {},
        `${capabilities},automations-pacing-v1`,
      ),
    );
    assert.deepEqual(
      [paced.automation.schedule, paced.automation.pacing, paced.automation.model],
      [researchCadence.schedule, researchCadence.pacing, { provider: "sparky", id: "synthetic" }],
    );
    assert.equal(paced.automation.enabled, false);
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
      const state = { lane, turn, sessions: new Set<string>(), runtimeLeasePhase: "unobserved" };
      activeTurns.set(turn.runId, state);
      let deleteReady = false;
      const mark = turn.markStep;
      t.mock.method(turn, "markStep", (step: Parameters<ProtectedTurn["markStep"]>[0]) => {
        note(lane, step);
        if (step === "childCleanupReadyToDelete") {
          deleteReady = true;
        }
        if (
          step === "childRuntimeAcquiring" ||
          step === "childRuntimeAcquired" ||
          step === "childRuntimeReleasing" ||
          step === "childrenRunSettled"
        ) {
          state.runtimeLeasePhase = step;
        }
        if (step === "childGatewayAdmitting") {
          const registry = getPluginRuntimeGenerationRegistry();
          if (registry) {
            for (const instance of collectRegistryInvocationInstances(registry)) {
              instances.add(instance);
            }
          }
        }
        mark(step);
      });
      const registerSession = turn.registerChildSession;
      let gatewayObserved = false;
      t.mock.method(turn, "registerChildSession", (key: string) => {
        assert.equal(turn.researchPass, undefined, "Research must run directly without children.");
        const release = registerSession(key);
        state.sessions.add(key);
        if (!gatewayObserved) {
          gatewayObserved = true;
          const scope = getPluginRuntimeGatewayRequestScope();
          const resolver = scope?.resolveGatewayContext ?? scope?.context?.resolveGatewayContext;
          const owner = resolver ? getCanonicalGatewayContextResolver(resolver) : undefined;
          const context = owner ? owner() : scope?.context;
          if (context) {
            const track = context.trackExecution;
            t.mock.method(context, "trackExecution", <T>(run: () => T | Promise<T>) =>
              awaitPhase(lane, deleteReady ? "sessions.delete" : "gateway.execution", () =>
                track(run),
              ),
            );
          }
          const host = getBoundLegacyPluginSdkResourceHost();
          if (host) {
            gateways.set(lane, {
              schedulerSignal: host.scheduler.signal,
              ...(owner ? { lifetimeSignal: getGatewayContextLifetime(owner).signal } : {}),
            });
            const drain = host.drainWork.bind(host);
            t.mock.method(host, "drainWork", () =>
              awaitPhase(lane, "gateway.sdk.drainWork", drain),
            );
            const releaseClaim = host.releaseClaim.bind(host);
            t.mock.method(host, "releaseClaim", (claim: Parameters<typeof releaseClaim>[0]) => {
              releaseClaim({
                release: () => awaitPhase(lane, "gateway.sdk.claim.release", () => claim.release()),
              });
            });
          }
          note(lane, "gateway.observed", context !== undefined && host !== undefined);
        }
        return () => {
          release();
          state.sessions.delete(key);
        };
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
      beforeReadyPass + 2,
      "Each eligible lane must admit its own model pass.",
    );
    const readyRuns = await ok(await invoke(`/automations/${research.automationId}/run-history`));
    assert.equal(readyRuns.runs.length, 2);
    assert.deepEqual(canonical.errors, []);
    assert.equal(
      readyRuns.runs[0].status,
      "succeeded",
      JSON.stringify({ run: readyRuns.runs[0], providerRequests: canonical.requests.length }),
    );
    assert.equal(canonical.requests.length, 6);
    assert.deepEqual(canonical.topicTitles.toSorted(), [
      "A synthetic isolated question",
      "A synthetic ready question",
    ]);
    assert.equal(readyRuns.runs[0].scheduledAtMs, readyRuns.runs[1].scheduledAtMs);
    assert.ok(
      readyRuns.runs.every((run: { resultId: unknown }) => typeof run.resultId === "string"),
    );
    assert.equal(new Set(readyRuns.runs.map((run: { resultId: string }) => run.resultId)).size, 2);
    const completedPasses = modelTurns;
    measurePass = () =>
      (attribution = measureNativeTurnBroker(t, "research-fresh", canonical, stop));
    pass = createDeferredCore<void>();
    await setEnabled("owner", true);
    await awaitPhase("case", "research.fresh", () => pass.promise);
    await attribution.assertWithinBudget();
    await setEnabled("owner", false);
    assert.equal(modelTurns, completedPasses + 2);
    assert.deepEqual(canonical.errors, []);
    assert.equal(canonical.requests.length, 12);
    assert.deepEqual(canonical.topicTitles.toSorted(), [
      "A synthetic isolated question",
      "A synthetic isolated question",
      "A synthetic ready question",
      "A synthetic ready question",
    ]);
    const repeatedRuns = await ok(
      await invoke(`/automations/${research.automationId}/run-history`),
    );
    assert.equal(repeatedRuns.runs.length, 4);
    assert.equal(
      repeatedRuns.runs.every((run: { status: string }) => run.status === "succeeded"),
      true,
    );
    assert.equal(canonical.stagedOperations.length, 4);
    const pending = createResearchStorage();
    try {
      const main = (await chats.list(topicAuthority)).find((chat) => chat.main);
      assert.ok(main, "Managed staging must resolve the member's actual native Main.");
      const mainEntry = await chats.readEntry(topicAuthority, main.id);
      const seenRuns = new Set<string>();
      const seenOperations = new Set<string>();
      let replyAnchor: { resultId: string; topicId: string; mainMessageId: string } | undefined;
      let isolatedAnchor: typeof replyAnchor;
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
        assert.equal(page.operations.length, 2);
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
          const mainMessages: ProtectedMessage[] = (
            await chats.readWithUsage(topicAuthority, main.id)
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
          const card = cards[0];
          assert.ok(card && publication.resultId && publication.topicId);
          replyAnchor ??= {
            resultId: publication.resultId,
            topicId: publication.topicId,
            mainMessageId: card.id,
          };
          if (lane === "isolated") {
            isolatedAnchor ??= {
              resultId: publication.resultId,
              topicId: publication.topicId,
              mainMessageId: card.id,
            };
          }
          seenRuns.add(publication.runId);
          seenOperations.add(publication.operationId);
        }
      }
      assert.equal(seenRuns.size, 4);
      assert.equal(seenOperations.size, canonical.stagedOperations.length);
      assert.ok(replyAnchor);
      const replyRequest = { ...replyAnchor, requestId: randomUUID(), destination: "new" };
      const replyRoute = `/automations/${research.automationId}/replies`;
      const unrelatedTopic = await invoke(replyRoute, {
        method: "POST",
        body: { ...replyRequest, requestId: randomUUID(), topicId: "unrelated-topic" },
      });
      assert.equal(unrelatedTopic.status, 404, await unrelatedTopic.clone().text());
      const linked = await ok(await invoke(replyRoute, { method: "POST", body: replyRequest }));
      const replay = await ok(await invoke(replyRoute, { method: "POST", body: replyRequest }));
      assert.equal(linked.created, true);
      assert.equal(replay.created, false);
      assert.equal(replay.chatId, linked.chatId);
      assert.equal(linked.context.topicId, replyAnchor.topicId);
      assert.equal(linked.context.resultId, replyAnchor.resultId);
      const destination = await chats.readEntry(topicAuthority, linked.chatId);
      const linkedSession = {
        sessionKey: chats.scope(topicAuthority, linked.chatId).sessionKey,
        sessionId: destination.sessionId,
      };
      for (const lane of ["member", "isolated"] as const) {
        const topic = await pending.ledger(topicAuthority, lane).run(
          async (scope) => {
            const selected = await scope.execute({
              type: "memberTopic",
              input: { id: replyRequest.topicId },
            });
            assert.ok(selected.topic);
            return scope.execute({
              type: "publication",
              input: { id: selected.topic.id, expectedRevision: selected.topic.revision },
            });
          },
          topicAuthority.assertCurrent,
          false,
        );
        assert.equal(
          topic.sessionRefs.filter(
            (ref) =>
              ref.sessionKey === linkedSession.sessionKey &&
              ref.sessionId === linkedSession.sessionId,
          ).length,
          lane === "member" ? 1 : 0,
          "Reply replay must register once in its publication lane, not the same-ID sibling.",
        );
      }
      assert.ok(isolatedAnchor);
      const isolatedReply = await ok(
        await invoke(replyRoute, {
          method: "POST",
          body: { ...isolatedAnchor, requestId: randomUUID(), destination: "new" },
        }),
      );
      const isolatedTurn = await invoke(`/chats/${isolatedReply.chatId}/turns`, {
        method: "POST",
        body: {
          provider: "sparky",
          model: "synthetic",
          text: "Inspect and steer the isolated topic.",
          replyContext: { bindingId: isolatedReply.context.bindingId },
        },
      });
      assert.equal(isolatedTurn.status, 200);
      const isolatedStream = await isolatedTurn.text();
      assert.equal(isolatedReadTitle, "A synthetic isolated question");
      assert.equal(isolatedStream.includes('"type":"error"'), false, isolatedStream);
      for (const lane of ["member", "isolated"] as const) {
        const topic = await pending.ledger(topicAuthority, lane).run(
          async (scope) => {
            const selected = await scope.execute({
              type: "memberTopic",
              input: { id: "scheduled-ready" },
            });
            assert.ok(selected.topic);
            return scope.execute({
              type: "publication",
              input: { id: selected.topic.id, expectedRevision: selected.topic.revision },
            });
          },
          topicAuthority.assertCurrent,
          false,
        );
        assert.equal(
          topic.brief === "A member-selected isolated follow-up.",
          lane === "isolated",
          "Reply steering must not edit a same-ID topic in the private lane.",
        );
      }
      assert.equal(
        canonical.requests.length,
        12,
        "Opening a topic reply must not start a model turn.",
      );
    } finally {
      await pending.close();
    }
    const runChat = await ok(await invoke(`/chats/${repeatedRuns.runs[0].runChatId}`));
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
  const main = (await chats.list(owner)).find((chat) => chat.main);
  assert.ok(main);
  await chats.delete(owner, main.id, main.version, async () => {});
  for (let index = 0; index < 5; index += 1) {
    await chats.create(owner, `Existing private chat ${index}`);
  }
  await app.startAutomations(() => {});
  const capabilities = "profile-v1,automation-runs-v1,automation-conversations-v1";
  const research = await ok(await call("recipient", "/research", {}, capabilities));
  assert.equal(research.enabled, true);
  const admitted = await ok(
    await call("recipient", `/automations/${research.automationId}`, {}, capabilities),
  );
  assert.ok(admitted.automation.nextCheckAt);
  const ownerChats = await chats.list(owner);
  assert.deepEqual(
    ownerChats.filter((chat) => chat.main).map((chat) => chat.id),
    [main.id],
  );
  assert.equal(ownerChats.filter((chat) => !chat.main).length, 5);
  await app.startAutomations(() => {});
  const recovered = await ok(await call("owner", "/research", {}, capabilities));
  assert.equal(recovered.enabled, true);
  assert.equal((await chats.list(owner)).find((chat) => chat.main)?.id, main.id);
  assert.equal(
    (await ok(await call("recipient", "/research", {}, capabilities))).automationId,
    research.automationId,
  );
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
  const fixture = await createSharingFixture(t, async (turn) => {
    if (turn.input.text === "Hold this linked destination.") {
      busyEntered.resolve();
      await releaseBusy.promise;
      return;
    }
    if (turn.researchPass) {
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
  });
  const {
    app,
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
  const capabilities = "profile-v1,automation-runs-v1,automation-conversations-v1";
  const invoke = (
    route: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call("owner", route, init, capabilities);
  await app.startAutomations(() => {});
  const research = await ok(await invoke("/research"));
  const { chats } = await ok(await invoke("/chats"));
  const main = chats.find((chat: { main?: boolean }) => chat.main);
  assert.ok(main);
  const { chat: linked } = await ok(await invoke("/chats", { method: "POST", body: {} }));
  const intake = await invoke(`/chats/${linked.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Answer this synthetic question." },
  });
  assert.equal(intake.status, 200, await intake.clone().text());
  assert.equal((await intake.text()).includes('"type":"error"'), false);
  const previousState = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    if (previousState === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousState;
    }
  });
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
    if (holdMain) {
      await fixture.app.startAutomations(() => {});
    }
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
  const capabilities = "sharing-v1,files-v1";
  const { chat: first } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const { chat: second } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const { artifact } = await ok(
    await call(
      "owner",
      `/chats/${first.id}/files`,
      {
        method: "POST",
        body: { action: "create", filename: "sample.txt", encoding: "utf8", content: "sample" },
      },
      capabilities,
    ),
  );
  const { share } = await ok(await call("owner", `/chats/${first.id}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const { chats: visible } = await ok(await call("owner", "/chats", {}, capabilities));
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
        "X-Alcove-Capabilities": capabilities,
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
  const capabilities = "sharing-v1,files-v1,artifacts-retention-v1";
  const request = (
    route: string,
    init: Parameters<typeof call>[2] = {},
    member: Parameters<typeof call>[0] = "owner",
  ) => call(member, route, init, capabilities);
  const me = await ok(await request("/me"));
  assert.equal(me.capabilities.files, true);
  assert.equal(me.capabilities.artifactRetention, true);
  const inputMe = await ok(await call("owner", "/me", {}, "chat-attachments-v1"));
  assert.equal(inputMe.capabilities.attachments.maxFileBytes, 2 * 1024 * 1024);
  const legacyMe = await ok(await call("owner", "/me"));
  assert.equal(legacyMe.capabilities.files, undefined);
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
  assert.equal((await call("owner", `/artifacts/${saved.id}`)).status, 404);
  assert.equal(
    (await call("owner", `/chats/${first.id}/files`, { method: "POST", body: { action: "list" } }))
      .status,
    404,
  );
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
  const legacy = await ok(await call("owner", "/artifacts"));
  assert.ok(
    legacy.artifacts.every(
      (artifact: { id: string; chatTitle?: string }) =>
        !artifact.id.startsWith("artifact-") && artifact.chatTitle !== undefined,
    ),
  );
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
    204,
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

void test("native Research recovers busy and quota-deferred delivery after result history pruning", async (t) => {
  const {
    invoke,
    ok,
    restart,
    canonical,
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
    const now = Date.now();
    const write = (command: Parameters<typeof writeProtectedAutomationLifecycle>[1]) =>
      writeProtectedAutomationLifecycle(stateDir, command, retentionAuthority);
    const queued = await write({
      kind: "queue",
      profileId: id("owner"),
      automationId: research.automationId,
      definitionRevision: Number(research.version),
      contextAccess: "isolated",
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
          chatId: originalRun.runChatId,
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
          sessionKey: nativeChats.scope(retentionAuthority, originalRun.runChatId).sessionKey,
          sessionId: originalRun.runChatId,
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
  const receipt = await nativeChats.appendConversationMessage(
    { profileId: id("owner"), assertCurrent() {} },
    main.id,
    {
      operationId: `protected-research-publication:${mainOperationId}`,
      text: mainPublication.message,
      alert: card.automationAlert,
    },
  );
  assert.equal(receipt.messageId, card.id);
  const linkedChat = (await ok(await invoke(`/chats/${linked.id}`))).chat;
  const updates = linkedChat.messages.filter(
    (message: ProtectedMessage) => message.text === "Synthetic queued linked Research finding.",
  );
  assert.equal(updates.length, 1);
  const linkedReceipt = await nativeChats.appendConversationMessage(
    { profileId: id("owner"), assertCurrent() {} },
    linked.id,
    {
      operationId: `protected-research-publication:${linkedOperationId}`,
      text: updates[0].text,
    },
  );
  assert.equal(linkedReceipt.messageId, updates[0].id);
  assert.equal(outcome.completedAtMs, Math.max(receipt.completedAtMs, linkedReceipt.completedAtMs));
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
    204,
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
  const capabilities = "profile-v1,automation-runs-v1,automation-conversations-v1";
  const recipient = (
    route: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call("recipient", route, init, capabilities);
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
  assert.equal((await call("owner", "/research/topics", {}, capabilities)).status, 401);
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
  await appendTranscriptMessages(scope, {
    messages: [{ message: { role: "user", content: "Visible before the pin" } }],
  });
  const { share } = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  const sharedPath = `/shared/chats/${ownerProfileId}/${chat.id}`;
  const claimPath = `/shares/${share.id}/claim`;
  await ok(await call("recipient", claimPath, { method: "POST" }));

  const events = await loadTranscriptEvents(scope);
  const { generation } = await readSessionTranscriptWatermarkAsync(scope);
  assert.ok(generation);
  const epoch = randomUUID();
  await patchSessionEntryCore(scope, () => ({ protectedShareDisclosureEpoch: epoch }));
  await appendTranscriptMessages(scope, {
    messages: [{ message: { role: "user", content: "Never publish this later text" } }],
  });
  assert.equal((await call("second", claimPath, { method: "POST" })).status, 404);
  assert.equal((await call("recipient", sharedPath)).status, 404);
  assert.deepEqual((await ok(await call("recipient", "/shared/chats"))).chats, []);
  assert.equal((await ok(await call("owner", `/chats/${chat.id}`))).chat.messages.length, 2);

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
          epoch,
          generation,
          eventCount: events.length,
          digest: digestTranscriptRecords(events),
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
    ["Visible before the pin"],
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
        "x-alcove-capabilities": "sharing-v1",
        ...(hold && { "x-test-hold": "1" }),
      },
    });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const owner = { profileId: id("owner"), assertCurrent() {} };
  const scope = { ...chats.scope(owner, chat.id), sessionId: chat.id };
  const epoch = async () => (await chats.readEntry(owner, chat.id)).protectedShareDisclosureEpoch;
  const append = (text: string) =>
    appendTranscriptMessages(scope, { messages: [{ message: { role: "user", content: text } }] });
  const route = `/chats/${chat.id}/share`;
  const shared = `/shared/chats/${owner.profileId}/${chat.id}`;
  const publish = () => remote("owner", route, "POST");
  const read = (member: Member = "recipient") => remote(member, shared);
  const texts = async (response: Response) =>
    (await ok(response)).chat.messages.map((message: ProtectedMessage) => message.text);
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

  const recoveredEpoch = await epoch();
  await appendTranscriptEvent(scope, {
    type: "compaction",
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    summary: "Not part of the published cutoff",
  });
  assert.equal(await epoch(), recoveredEpoch);
  assert.equal((await texts(await read())).length, 3);
  await replaceTranscriptEvents(scope, await loadTranscriptEvents(scope));
  assert.equal(await epoch(), recoveredEpoch);
  assert.equal((await read()).status, 404, "rewriting even identical bytes retires the pin");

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
  const attachmentCaps = "sharing-v1,chat-attachments-v1";
  const attached = await call(
    "owner",
    `/chats/${chat.id}/turns`,
    {
      method: "POST",
      body: {
        provider: "sparky",
        model: "synthetic",
        requestId: randomUUID(),
        text: "",
        attachments: [
          {
            name: "private.txt",
            mimeType: "text/plain",
            data: Buffer.from("Synthetic protected document").toString("base64"),
          },
        ],
      },
    },
    attachmentCaps,
  );
  assert.match(await attached.text(), /"type":"done"/u);
  const attachmentView = await ok(await call("owner", `/chats/${chat.id}`, {}, attachmentCaps));
  const attachment = attachmentView.chat.messages.find(
    (message: { attachments?: unknown }) => message.attachments,
  ).attachments[0];
  const previousLimit = storageLimits.userBytes;
  storageLimits.userBytes = 1;
  const quotaDenied = await call(
    "owner",
    `/chats/${chat.id}/turns`,
    {
      method: "POST",
      body: {
        provider: "sparky",
        model: "synthetic",
        requestId: randomUUID(),
        text: "",
        attachments: [{ name: "quota.txt", mimeType: "text/plain", data: "SGVsbG8=" }],
      },
    },
    attachmentCaps,
  );
  assert.equal(quotaDenied.status, 413);
  assert.equal(await errorCode(quotaDenied), "quota_exceeded");
  storageLimits.userBytes = previousLimit;

  // Old clients keep the current contract: every sharing route is absent.
  for (const [member, pathname, method] of [
    ["owner", `/chats/${chat.id}/share`, "POST"],
    ["recipient", "/shared/chats", "GET"],
    ["recipient", `/shares/${"a".repeat(43)}/claim`, "POST"],
  ] as const) {
    const response = await call(member, pathname, { method }, "feedback-v1");
    assert.equal(response.status, 404);
    assert.equal(await errorCode(response), "not_found");
  }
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
  assert.equal(
    (await call("recipient", `${shared}/files/${attachment.id}`, {}, attachmentCaps)).status,
    404,
  );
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
  const sharedAttachments = await ok(await call("recipient", shared, {}, attachmentCaps));
  assert.deepEqual(
    sharedAttachments.chat.messages.find(
      (message: { attachments?: unknown }) => message.attachments,
    ).attachments,
    [attachment],
  );
  assert.equal(
    await (await call("recipient", `${shared}/files/${attachment.id}`, {}, attachmentCaps)).text(),
    "Synthetic protected document",
  );
  assert.equal(
    (await call("outsider", `${shared}/files/${attachment.id}`, {}, attachmentCaps)).status,
    404,
  );
  assert.equal(
    (await call("recipient", `/files/${attachment.id}`, {}, attachmentCaps)).status,
    404,
  );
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
  const withSide = "sharing-v1,side-chats-v1";
  const { chat: side } = await ok(
    await call(
      "owner",
      `/chats/${chat.id}/side`,
      { method: "POST", body: { requestId: randomUUID() } },
      withSide,
    ),
    201,
  );
  const sideTurn = await call(
    "owner",
    `/chats/${side.id}/turns`,
    { method: "POST", body: { text: "Side question", provider: "sparky", model: "synthetic" } },
    withSide,
  );
  assert.equal(sideTurn.status, 200);
  await sideTurn.text();
  const sideReply = (await ok(await call("owner", `/chats/${side.id}`, {}, withSide))).chat.messages
    .toReversed()
    .find((message: { role: string }) => message.role === "assistant");
  await ok(
    await call(
      "owner",
      `/chats/${side.id}/side/return`,
      { method: "POST", body: { requestId: randomUUID(), messageIds: [sideReply.id] } },
      withSide,
    ),
  );
  const returned = (
    await ok(await call("owner", `/chats/${chat.id}`, {}, withSide))
  ).chat.messages.at(-1);
  assert.deepEqual(returned.sideNote, { chatId: side.id, title: "Side chat" });
  for (const capabilities of [withSide, "sharing-v1"]) {
    const message = (await ok(await call("recipient", shared, {}, capabilities))).chat.messages.at(
      -1,
    );
    assert.equal(message.text, "Synthetic reply to Side question");
    assert.equal(message.sideNote, undefined);
  }
  assert.equal(
    (await ok(await call("owner", `/chats/${chat.id}`, {}, "sharing-v1"))).chat.messages.at(-1)
      .sideNote,
    undefined,
  );

  const artifacts = await ok(await call("recipient", `${shared}/artifacts`));
  assert.deepEqual(
    artifacts.artifacts.map((artifact: { id: string; kind: string }) => [
      artifact.kind,
      artifact.id,
    ]),
    [
      ["file", attachment.id],
      ["file", `${chat.id}~notes.txt`],
    ],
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
  assert.equal(
    (await call("recipient", `${shared}/files/${attachment.id}`, {}, attachmentCaps)).status,
    404,
  );
  assert.equal(reclaim.status, 404);
  assert.equal(await errorCode(reclaim), "share_not_found");
  assert.equal((await call("recipient", shared)).status, 404);
  await ok(await call("second", shared));

  // Disabling the link revokes everyone.
  await ok(await call("owner", `/chats/${chat.id}/share`, { method: "DELETE" }), 204);
  assert.equal((await call("second", shared)).status, 404);
  assert.equal(
    (await call("second", `${shared}/files/${attachment.id}`, {}, attachmentCaps)).status,
    404,
  );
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
    204,
  );
  assert.equal((await call("second", shared)).status, 404);
  assert.equal((await call("owner", `/files/${attachment.id}`, {}, attachmentCaps)).status, 404);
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
  const { stateDir, databasePath, chats, call, ok, errorCode, id } = await createSharingFixture(t);
  const capabilities =
    "sharing-v1, automations-public-v1, automation-results-v1, automation-runs-v1";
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

  const runChatId = randomUUID();
  const ownerAuthority = { profileId: id("owner"), assertCurrent() {} };
  await chats.create(ownerAuthority, automation.name, automation.agentId, undefined, {
    chatId: runChatId,
    automationId: automation.id,
  });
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
  const owner = await ok(await call("owner", `/automations/${automation.id}`, {}, capabilities));
  assert.equal(owner.automation.id, automation.id);
  assert.equal(
    (await ok(await call("owner", "/automations", {}, capabilities))).automations.length,
    1,
  );
  const publicCatalog = await ok(await call("owner", "/automations/catalog", {}, capabilities));
  assert.deepEqual(publicCatalog.capabilities.automations.public, {
    publish: true,
    follow: true,
    notifications: true,
  });
  assert.deepEqual(
    (await ok(await call("recipient", "/automations/public", {}, capabilities))).automations,
    [],
  );
  for (const [member, pathname, method, body] of [
    ["owner", `/automations/${automation.id}/publication`, "PUT", undefined],
    ["recipient", `/automations/${automation.id}/follow`, "PUT", undefined],
    ["recipient", `/automations/${automation.id}/notifications`, "PUT", { subscribed: true }],
    ["recipient", `/automations/public/${automation.id}/runs`, "GET", undefined],
    ["recipient", `/automations/public/${automation.id}/runs/${run.id}`, "GET", undefined],
  ] as const) {
    const response = await call(member, pathname, { method, body }, capabilities);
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
    const response = await call("recipient", pathname, {}, capabilities);
    assert.equal(response.status, 404, pathname);
    assert.equal(await errorCode(response), "not_found");
  }
  assert.deepEqual(
    (
      await ok(await call("owner", `/automations/${automation.id}/runs`, {}, capabilities))
    ).runs.map((entry: { id: string }) => entry.id),
    [run.id],
  );
  assert.deepEqual(
    (
      await ok(
        await call("owner", `/automations/${automation.id}/runs/${run.id}`, {}, capabilities),
      )
    ).run.text,
    "Synthetic legacy result.",
  );
  assert.deepEqual(
    (
      await ok(await call("owner", `/automations/${automation.id}/run-history`, {}, capabilities))
    ).runs.map((entry: { id: string }) => entry.id),
    [runId],
  );
  assert.deepEqual(
    (await ok(await call("owner", "/automations/inbox", {}, capabilities))).entries.map(
      (entry: { runId: string }) => entry.runId,
    ),
    [runId],
  );
  // A legacy (non-isolated) run never gives followers a receipt.
  assert.deepEqual(
    (await ok(await call("recipient", "/automations/inbox", {}, capabilities))).entries,
    [],
  );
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
  assert.deepEqual(
    (await ok(await call("recipient", "/automations/inbox", {}, capabilities))).entries,
    [],
  );
  assert.equal((await call("recipient", `/chats/${runChatId}`, {}, capabilities)).status, 404);
  assert.equal(
    (await ok(await call("owner", `/chats/${runChatId}`, {}, capabilities))).chat.id,
    runChatId,
  );

  const share = await ok(
    await call("owner", `/chats/${runChatId}/share`, { method: "POST" }, capabilities),
  );
  const sharedChat = `/shared/chats/${id("owner")}/${runChatId}`;
  assert.equal(
    (await call("recipient", `/shares/${share.share.id}/claim`, { method: "POST" })).status,
    200,
  );
  assert.equal(
    (await ok(await call("recipient", sharedChat, {}, capabilities))).chat.id,
    runChatId,
  );
  await ok(
    await call(
      "owner",
      `/automations/${automation.id}/publication`,
      { method: "DELETE" },
      capabilities,
    ),
  );
  assert.deepEqual(legacySharingState(), { publications: [], followers: [], subscriptions: [] });
});

void test("isolated automation publishing and follower notifications use current grants", async (t) => {
  const { call, ok, id } = await createSharingFixture(t);
  const capabilities = "automations-public-v1, automations-context-v1, automation-results-v1";
  const catalog = await ok(await call("owner", "/automations/catalog", {}, capabilities));
  assert.deepEqual(catalog.capabilities.automations.public, {
    publish: true,
    follow: true,
    notifications: true,
  });
  const { automation } = await ok(
    await call(
      "owner",
      "/automations",
      {
        method: "POST",
        body: {
          name: "Synthetic public automation",
          instructions: "Summarize synthetic material.",
          whenToNotify: "After each run.",
          agentId: catalog.defaultAgentId,
          model: { provider: "sparky", id: "synthetic" },
          contextAccess: "isolated",
          schedule: { kind: "every", everyMs: 60_000 },
        },
      },
      capabilities,
    ),
    201,
  );
  const item = `/automations/${automation.id}`;
  assert.equal((await call("owner", `${item}/publication`, { method: "PUT" })).status, 404);
  assert.equal((await call("development", "/automations/public", {}, capabilities)).status, 403);
  assert.equal(
    (await call("recipient", `${item}/follow`, { method: "PUT" }, capabilities)).status,
    404,
  );
  await ok(await call("owner", `${item}/publication`, { method: "PUT" }, capabilities));
  const list = await ok(await call("recipient", "/automations/public", {}, capabilities));
  assert.ok(Value.Check(ProtectedPublicAutomationsResponseSchema, list));
  const [published] = list.automations;
  assert.ok(published);
  assert.equal(published.id, automation.id);
  assert.equal(published.owner.personId, id("owner"));
  const followed = await ok(
    await call("recipient", `${item}/follow`, { method: "PUT" }, capabilities),
  );
  assert.ok(Value.Check(ProtectedPublicAutomationResponseSchema, followed));
  assert.equal(followed.automation.following, true);
  const subscribed = await ok(
    await call(
      "recipient",
      `${item}/notifications`,
      { method: "PUT", body: { subscribed: true } },
      capabilities,
    ),
  );
  assert.equal(subscribed.automation.subscribed, true);
  await ok(await call("recipient", `${item}/follow`, { method: "DELETE" }, capabilities), 204);
  assert.equal(
    (
      await call(
        "recipient",
        `${item}/notifications`,
        { method: "PUT", body: { subscribed: true } },
        capabilities,
      )
    ).status,
    404,
  );
  await ok(await call("owner", `${item}/publication`, { method: "DELETE" }, capabilities));
  assert.deepEqual(
    (await ok(await call("recipient", "/automations/public", {}, capabilities))).automations,
    [],
  );
});

void test.skip("retired public automation behavior is no longer a contract", async (t) => {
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
  const publicV1 = "sharing-v1, automations-public-v1";
  const pub = (
    member: Member,
    pathname: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call(member, pathname, init, publicV1);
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
    "X-Alcove-Capabilities": publicV1,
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
  const results = "sharing-v1, automations-public-v1, automation-results-v1";
  const runs = `${item}/runs`;
  for (const pathname of [runs, `${runs}/${runId}`]) {
    assert.deepEqual(
      await ok(await call("recipient", pathname, {}, results)),
      await ok(await call("owner", pathname, {}, "automation-results-v1")),
    );
  }
  for (const [name, capabilities, pathname] of [
    ["outsider", results, runs],
    ["recipient", "sharing-v1, automation-results-v1", runs],
    ["recipient", results, `${runs}/${randomUUID()}`],
  ] as const) {
    const denied = await call(name, pathname, {}, capabilities);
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
  assert.equal((await call("recipient", runs, {}, results)).status, 404);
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
  const capabilities = "sharing-v1, automations-public-v1, automation-delete-v1";
  const pub = (
    member: Member,
    pathname: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call(member, pathname, init, capabilities);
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

void test("private artifact provenance fences shared files and widgets after restart", async (t) => {
  const { call, ok, id, chats, restart, usersRoot, encryption, databasePath } =
    await createSharingFixture(t, undefined, undefined, {
      maxFileBytes: null,
      proxyDisclosures: (request) =>
        request.headers.has("x-test-mark-source-during-hold")
          ? async (target) => markSourceDuringHold(target)
          : undefined,
    });
  const caps = "sharing-v1,files-v1";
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
    { title: "Synthetic widget", html: "<p>Private widget bytes</p>" },
    { storage: { files, directory: `chats/${source.id}/widgets` } },
  );
  const action = (chatId: string, body: object, member: Member = "owner") =>
    call(member, `/chats/${chatId}/files`, { method: "POST", body }, caps);
  const create = (chatId: string, content: string, member?: Member) =>
    action(chatId, { action: "create", filename: "notes.txt", encoding: "utf8", content }, member);
  const { artifact: file } = await ok(await create(source.id, "Private file bytes"));
  const { artifact: publicFile } = await ok(await create(destination.id, "Public file bytes"));
  const library = await ok(await call("owner", "/artifacts", {}, caps));
  const widgetArtifact = library.artifacts.find(
    (artifact: { widgetId?: string }) => artifact.widgetId === widget.id,
  );
  assert.ok(widgetArtifact);
  const link = (chatId: string, artifact: { id: string; version: string }, actionName = "attach") =>
    action(chatId, { action: actionName, id: artifact.id, expectedVersion: artifact.version });
  await ok(await link(destination.id, file));
  await ok(await link(destination.id, widgetArtifact));
  const { share } = await ok(
    await call("owner", `/chats/${destination.id}/share`, { method: "POST" }),
  );
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const shared = `/shared/chats/${authority.profileId}/${destination.id}`;
  assert.equal(
    await (await call("recipient", `${shared}/artifacts/${file.id}/download`, {}, caps)).text(),
    "Private file bytes",
  );

  // Model a marker commit just before the entry confirms its source disclosure hold.
  const held: string[] = [];
  function markSourceDuringHold({
    ownerProfileId,
    chatId,
  }: {
    ownerProfileId: string;
    chatId: string;
  }) {
    assert.equal(ownerProfileId, authority.profileId);
    held.push(chatId);
    if (chatId === source.id) {
      const db = new DatabaseSync(databasePath);
      try {
        db.prepare(
          "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
        ).run(ownerProfileId, chatId);
      } finally {
        db.close();
      }
    }
  }
  assert.equal(
    (
      await call(
        "recipient",
        `${shared}/artifacts/${file.id}/download`,
        { headers: { "x-test-mark-source-during-hold": "1" } },
        caps,
      )
    ).status,
    404,
  );
  assert.deepEqual(held, [destination.id, source.id]);
  await restart();

  const fresh = await chats.create(
    authority,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "owner-private",
  );
  const { artifact: freshFile } = await ok(await create(fresh.id, "Fresh private bytes"));
  const update = (chatId: string, artifact: { id: string; version: string }) =>
    action(chatId, {
      action: "update",
      id: artifact.id,
      expectedVersion: artifact.version,
      encoding: "utf8",
      content: "Updated private bytes",
    });
  const responses = await Promise.all([
    link(destination.id, freshFile),
    update(fresh.id, publicFile),
  ]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [404, 409],
  );
  for (const version of [freshFile.version, "stale"]) {
    const refused = await link(destination.id, { ...freshFile, version }, "detach");
    assert.equal(refused.status, 404);
  }
  const { artifact: updated } = await ok(await update(fresh.id, freshFile));
  const { artifact: detached } = await ok(await link(fresh.id, updated, "detach"));
  assert.deepEqual(detached.chatIds, []);
  await ok(await link(fresh.id, detached));
  const privateRead = await ok(await action(fresh.id, { action: "read", id: updated.id }));
  assert.equal(Buffer.from(privateRead.content, "base64").toString(), "Updated private bytes");
  assert.match(
    (await ok(await call("owner", `/chats/${source.id}/widgets/${widget.id}`))).html,
    /Private widget bytes/u,
  );
  const listed = await ok(await call("recipient", `${shared}/artifacts`, {}, caps));
  assert.deepEqual(
    listed.artifacts.map((artifact: { id: string }) => artifact.id),
    [publicFile.id],
  );
  const legacy = await ok(await call("recipient", `${shared}/artifacts`));
  assert.equal(legacy.artifacts.length, 1);
  for (const route of [
    `artifacts/${file.id}`,
    `artifacts/${file.id}/download`,
    `artifacts/${widgetArtifact.id}/widget`,
    `widgets/${widget.id}`,
  ]) {
    assert.equal((await call("recipient", `${shared}/${route}`, {}, caps)).status, 404);
  }
  const { artifact: currentWidget } = await ok(
    await call("owner", `/artifacts/${widgetArtifact.id}`, {}, caps),
  );
  assert.equal((await link(destination.id, currentWidget, "detach")).status, 404);
  const ordinary = await chats.create(authority);
  assert.equal((await link(ordinary.id, currentWidget)).status, 404);
  const { chat: freshSummary } = await ok(await call("owner", `/chats/${fresh.id}`));
  await ok(
    await call("owner", `/chats/${fresh.id}`, {
      method: "DELETE",
      headers: { "if-match": freshSummary.version },
    }),
    204,
  );
  const { artifact: retained } = await ok(
    await call("owner", `/artifacts/${updated.id}`, {}, caps),
  );
  assert.deepEqual(retained.chatIds, []);
  assert.equal((await link(destination.id, retained)).status, 404);
  assert.equal(
    await (
      await call("recipient", `${shared}/artifacts/${publicFile.id}/download`, {}, caps)
    ).text(),
    "Public file bytes",
  );
  const other = await chats.create({ profileId: id("recipient"), assertCurrent() {} });
  const { artifact: otherFile } = await ok(
    await create(other.id, "Other member bytes", "recipient"),
  );
  assert.equal(
    await (await call("recipient", `/artifacts/${otherFile.id}/download`, {}, caps)).text(),
    "Other member bytes",
  );
});

void test(
  "exact owner-private turns and specialists cannot write the owner's ordinary memory",
  { timeout: 150_000 },
  async (t) => {
    const { app, call, ok, id, chats, stateDir, useCanonicalTurns } = await createSharingFixture(
      t,
      undefined,
      undefined,
      {
        agentExtensions: [
          {
            id: "boating",
            name: "Boating",
            description: "Synthetic specialist.",
            instructions: "Answer boating questions.",
            selectable: true,
            examplePrompts: [],
          },
        ],
      },
    );
    const ordinaryNote = "My preferred boating lake is Lake Juniper.";
    const privateNote = "SYNTHETIC CONNECTOR OUTPUT: private boating plans at Lake Garnet.";
    const savePrompt = "Save this ordinary boating preference.";
    const privatePrompt = "Handle my private boating plans.";
    const specialistPrompt = "Ask Boating to handle my private boating plans.";
    const searchPrompt = "Search memory for boating.";
    const isolatedPrompt = "Handle isolated boating plans.";
    const authority = { profileId: id("owner"), assertCurrent() {} };
    const privateChat = await chats.create(
      authority,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "owner-private",
    );
    const privateSessionKey = chats.scope(authority, privateChat.id).sessionKey;
    const attempts = new Map<string, Set<string>>();
    const results = new Map<string, string>();
    const flushes: string[] = [];
    const canonical = await canonicalProtectedTurns(
      t,
      stateDir,
      "active",
      (body, respond) => {
        assert.ok(Array.isArray(body.messages));
        const user = JSON.stringify(
          body.messages.findLast((m) => isRecord(m) && m.role === "user") ?? "",
        );
        if (user.includes("Pre-compaction memory flush.")) {
          flushes.push(JSON.stringify(body.messages));
          respond({ content: "NO_REPLY" }, true);
          return;
        }
        const prompt = [
          savePrompt,
          privatePrompt,
          specialistPrompt,
          searchPrompt,
          isolatedPrompt,
        ].find((candidate) => user.includes(candidate));
        assert.ok(prompt, user);
        const result = body.messages.at(-1);
        if (isRecord(result) && result.role === "tool") {
          if (prompt === searchPrompt) {
            assert.doesNotMatch(JSON.stringify(body.messages), /Lake Garnet/u);
          }
          results.set(
            prompt,
            typeof result.content === "string" ? result.content : JSON.stringify(result.content),
          );
          respond({ content: "Synthetic memory test reply." }, true);
          return;
        }
        const tools = body.tools ?? [];
        assert.ok(Array.isArray(tools));
        attempts.set(
          prompt,
          new Set(
            tools.flatMap((tool) =>
              isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === "string"
                ? [tool.function.name]
                : [],
            ),
          ),
        );
        const search = prompt === searchPrompt;
        respond(
          {
            tool_calls: [
              ...(search
                ? [
                    {
                      index: 0,
                      id: "synthetic-private-history",
                      type: "function",
                      function: {
                        name: "sessions_history",
                        arguments: JSON.stringify({ sessionKey: privateSessionKey, limit: 10 }),
                      },
                    },
                  ]
                : []),
              {
                index: search ? 1 : 0,
                id: "synthetic-memory-attempt",
                type: "function",
                function: {
                  name: search ? "memory_search" : "memory_store",
                  arguments: JSON.stringify(
                    search
                      ? { query: "boating" }
                      : { content: prompt === savePrompt ? ordinaryNote : privateNote },
                  ),
                },
              },
            ],
          },
          false,
        );
      },
      false,
      1024,
    );
    useCanonicalTurns(canonical.turns);
    const ordinary = await chats.create(authority);
    const turn = async (chatId: string, text: string, mentions?: { agentId: string }[]) => {
      const response = await call(
        "owner",
        `/chats/${chatId}/turns`,
        {
          method: "POST",
          body: { text, provider: "sparky", model: "synthetic", mentions },
        },
        "sharing-v1,automations-chat-v1,automation-runs-v1,automation-conversations-v1",
      );
      const events = await response.text();
      assert.equal(response.status, 200, events);
      assert.doesNotMatch(events, /"type":"error"/u, JSON.stringify(canonical.errors));
      assert.match(events, /"type":"done"/u);
      return events;
    };
    await turn(ordinary.id, savePrompt);
    assert.match(results.get(savePrompt) ?? "", /"stored":\s*true/u);
    // Both transcripts cross the same automatic flush threshold before their next turns.
    for (const [chat, note] of [
      [ordinary, ordinaryNote],
      [privateChat, privateNote],
    ] as const) {
      await appendTranscriptMessages(
        { ...chats.scope(authority, chat.id), sessionId: chat.id },
        {
          messages: [
            { message: { role: "user", content: "Review these boating plans." } },
            {
              message: {
                role: "assistant",
                content: `${note} ${"Synthetic history. ".repeat(120)}`,
                stopReason: "stop",
              },
            },
          ],
        },
      );
    }
    const assertMemoryDenied = (prompt: string) => {
      const offered = attempts.get(prompt);
      assert.ok(offered, `No provider request for ${prompt}`);
      for (const tool of ["memory_store", "memory_search", "memory_get"]) {
        assert.equal(offered.has(tool), false, `${tool} was offered for: ${prompt}`);
      }
      assert.match(
        results.get(prompt) ?? "",
        prompt === isolatedPrompt ? /Memory .* unavailable/u : /memory_store/u,
      );
      assert.doesNotMatch(results.get(prompt) ?? "", /"stored":\s*true/u);
    };
    await turn(privateChat.id, privatePrompt);
    assertMemoryDenied(privatePrompt);
    await turn(privateChat.id, `${specialistPrompt}\n${privateNote}`, [{ agentId: "boating" }]);
    assertMemoryDenied(specialistPrompt);
    for (const prompt of [privatePrompt, specialistPrompt]) {
      for (const tool of [
        "sessions_send",
        "research_topics",
        "automations_start",
        "automations_update",
        "automations_run",
      ]) {
        assert.equal(attempts.get(prompt)?.has(tool), false, `${tool} was offered for: ${prompt}`);
      }
    }
    const searchEvents = await turn(ordinary.id, searchPrompt);
    assert.match(
      searchEvents,
      /"id":"synthetic-private-history","kind":"tool","label":"Reading another chat","status":"failed"/u,
    );
    assert.match(results.get(searchPrompt) ?? "", /Lake Juniper/u);
    assert.doesNotMatch(results.get(searchPrompt) ?? "", /Lake Garnet/u);
    assert.ok(flushes.some((request) => request.includes(ordinaryNote)));
    assert.ok(flushes.every((request) => !request.includes(privateNote)));
    const saved = await chats.read(authority, privateChat.id);
    assert.ok(saved.messages.some((message) => message.text.includes(privateNote)));
    assert.ok(saved.messages.some((message) => message.text === "Synthetic memory test reply."));

    await app.startAutomations(() => {});
    const capabilities =
      "sharing-v1,automation-runs-v1,automations-context-v1,automations-models-v1";
    const { automation } = await ok(
      await call(
        "owner",
        "/automations",
        {
          method: "POST",
          body: {
            name: "Synthetic isolated boating",
            instructions: isolatedPrompt,
            whenToNotify: "Never",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            thinking: "medium",
            contextAccess: "isolated",
            schedule: { kind: "every", everyMs: 60_000 },
          },
        },
        capabilities,
      ),
      201,
    );
    assert.equal(automation.thinking, "medium");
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
    const automationPath = `/automations/${automation.id}`;
    await ok(
      await call(
        "owner",
        automationPath,
        {
          method: "PATCH",
          headers: { "if-match": automation.version },
          body: { enabled: true },
        },
        capabilities,
      ),
    );
    assert.ok(scheduled);
    await scheduled.run();
    const history = await ok(
      await call("owner", `${automationPath}/run-history`, {}, capabilities),
    );
    assert.equal(
      history.runs[0]?.status,
      "succeeded",
      JSON.stringify({ history, errors: canonical.errors }),
    );
    assertMemoryDenied(isolatedPrompt);
  },
);

void test("cross-chat history holds every exact target through detached delivery and refuses closed or marked sources", async (t) => {
  const fixture = await createSharingFixture(t);
  const { call, ok, id, chats, stateDir, databasePath, useCanonicalTurns, restart } = fixture;
  const capabilities = "sharing-v1,automation-conversations-v1";
  const { chatId: mainId } = await ok(await call("owner", "/conversations/main", {}, capabilities));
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
    await appendTranscriptMessages(
      { ...chats.scope(authority, chatId), sessionId: chatId },
      { messages: [{ message: { role: "user", content: text } }] },
    );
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

  // Synthetic predecessor state, not a production transition.
  const db = new DatabaseSync(databasePath);
  try {
    const seed = db.prepare(
      "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
    );
    for (const target of targets.slice(0, 2)) {
      seed.run(target.ownerProfileId, target.chatId);
    }
  } finally {
    db.close();
  }
  const output = await readAgain();
  assert.equal(results.length, 3);
  for (const target of targets.slice(0, 2)) {
    assert.ok(!output.includes(target.text));
    const ownerView = await ok(await call("owner", `/chats/${target.chatId}`, {}, capabilities));
    assert.ok(JSON.stringify(ownerView.chat.messages).includes(target.text));
  }
  assert.ok(output.includes(targets[2]!.text));
});

async function proveExistingChatPrivacy(
  t: TestContext,
  mode:
    | "full"
    | "unshared"
    | "connectors"
    | "messages-reader"
    | "installed-seaglass"
    | "installed-ordinary-connectors"
    | "ordinary-connectors"
    | "ordinary-replay"
    | "ordinary-transition" = "full",
) {
  const withOrdinaryConnectors = mode === "ordinary-connectors";
  const installedOrdinary = mode === "installed-ordinary-connectors";
  const installedSeaglass = mode === "installed-seaglass" || installedOrdinary;
  const withCalendar = mode === "connectors" || withOrdinaryConnectors;
  const withGmail = withCalendar || installedOrdinary;
  const modelId = installedSeaglass ? sparky.id : "synthetic";
  const connectorLogin = "a".repeat(64);
  const origin = withGmail ? "https://chat.bokanovski.com" : "https://alcove.example";
  // openclaw-temp-dir: allow the real Unix control socket needs a short, private directory.
  const directory = await mkdtemp(
    path.join(
      process.env.OPENCLAW_PROTECTED_ISOLATED_SOCKET_DIR ??
        (process.platform === "darwin" ? "/tmp" : tmpdir()),
      "gmp-",
    ),
  );
  const socketPath = path.join(directory, "entry.sock");
  const transport = createProtectedRuntimeDisclosureTransport(socketPath);
  const gmailCleanup: Parameters<TestContext["after"]>[0][] = [];
  const gmailStore = withGmail
    ? await openTestGmailCredentialStore({ after: (cleanup) => gmailCleanup.push(cleanup) })
    : undefined;
  const syntheticStateDir =
    gmailStore?.stateDir ?? path.resolve(".artifacts", `main-privacy-${randomUUID()}`);
  const stateOwner = gmailStore ?? (await acquireProtectedStateOwner(syntheticStateDir));
  assert.ok(stateOwner);
  const assertStateCurrent =
    "assertOwnerCurrent" in stateOwner ? stateOwner.assertOwnerCurrent : stateOwner.assertCurrent;
  if ("release" in stateOwner) {
    t.after(() => stateOwner.release());
  }
  const fixture = await createSharingFixture(t, undefined, "admin", {
    origin,
    stateDir: syntheticStateDir,
    assertStorageHostCurrent: assertStateCurrent,
    proxyDisclosures: transport.register,
    agentExtensions: [
      {
        id: "egress-specialist",
        name: "Egress Specialist",
        description: "Synthetic specialist.",
        instructions: "Answer the test request.",
        selectable: true,
      },
    ],
  }).finally(() => {
    for (const cleanup of gmailCleanup) {
      t.after(cleanup);
    }
  });
  await fixture.app.startAutomations(() => {});
  await fixture.admitMember("admin", "/account");
  const { call, ok, id, chats, stateDir, databasePath } = fixture;
  const capabilities = [
    "automation-conversations-v1,feedback-v1,sharing-v1,chat-attachments-v1",
    ...(installedOrdinary ? ["automations-chat-v1"] : []),
    ...(mode === "ordinary-transition" ? ["side-chats-v1,files-v1,first-turn-v1"] : []),
  ].join(",");
  const chatId = protectedConversationId(id("admin"), "main");
  const target = { ownerProfileId: id("admin"), chatId };
  const admissions = await listProtectedAdmissions(stateDir);
  const authorityFor = (member: Member) => {
    const admission = admissions.find((row) => row.profileId === id(member));
    assert.ok(admission?.subject && admission.profileId);
    return {
      id: admission.id,
      profileId: admission.profileId,
      issuer: admission.issuer,
      subject: admission.subject,
      revision: admission.revision,
      assertCurrent() {},
      async revalidate() {},
    };
  };
  const owner = authorityFor("admin");
  let ordinaryTarget: { chatId: string; lifecycleRevision: string } | undefined;
  const marker = () => chats.isOwnerPrivate(owner, ordinaryTarget?.chatId ?? chatId);
  let calendarOptions: ReturnType<typeof composeProtectedPersonalConnectionHost>;
  const gmailCalls: unknown[] = [];
  let gmailTransportAttempts = 0;
  const gmailTool = "gmail_search_threads";
  const gmailSubject = "SYNTHETIC_GMAIL_CANARY";
  const rawGmail = "RAW_GMAIL_CANARY";
  const gmailConnectionRoute = PROTECTED_OWNER_GMAIL_CONNECTION_PATH.slice(
    "/api/protected/v1".length,
  );
  let googleReply: () => Promise<object> = async () => ({
    resultType: "complete",
    structuredContent: {
      threads: [
        {
          id: "synthetic-thread",
          messageCount: 2,
          messages: [{ id: "synthetic-message", subject: gmailSubject, snippet: rawGmail }],
        },
      ],
    },
  });
  let connectGmail: ((privateConnectorCopilotOrigin?: string) => Promise<void>) | undefined;
  let restartGmail: (() => Promise<void>) | undefined;
  let bound = transport.bind(fixture.app, t.signal);
  if (gmailStore) {
    const operator = {
      profileId: owner.profileId,
      googleAccountId: "synthetic-pinned-sub",
      clientId: "synthetic-main.apps.googleusercontent.com",
      clientSecret: "synthetic-client-secret",
    };
    const scopes = "openid email https://www.googleapis.com/auth/gmail.messages.readonly";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "synthetic-main" };
    let authorization: URL;
    let bearer: string;
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (resource: RequestInfo | URL, init?: RequestInit) => {
      const input = resource instanceof Request ? resource.url : String(resource);
      if (input.startsWith("http://127.0.0.1:")) {
        return realFetch(resource, init);
      }
      if (input === "https://www.googleapis.com/oauth2/v3/certs") {
        return Response.json({ keys: [jwk] });
      }
      assert.ok(init?.body instanceof URLSearchParams);
      if (input === "https://oauth2.googleapis.com/revoke") {
        assert.equal(init.body.toString(), `token=${bearer}`);
        return new Response(null);
      }
      assert.equal(input, "https://oauth2.googleapis.com/token");
      assert.equal(init.body.get("client_id"), operator.clientId);
      assert.equal(init.body.get("client_secret"), operator.clientSecret);
      assert.equal(
        init.body.get("redirect_uri"),
        `${origin}${PROTECTED_OWNER_GMAIL_CALLBACK_PATH}`,
      );
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const jwt = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode({
        iss: "https://accounts.google.com",
        aud: operator.clientId,
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: operator.googleAccountId,
        nonce: authorization.searchParams.get("nonce"),
        at_hash: createHash("sha256").update(bearer).digest().subarray(0, 16).toString("base64url"),
      })}`;
      return Response.json({
        access_token: bearer,
        expires_in: 600,
        scope: scopes,
        token_type: "Bearer",
        id_token: `${jwt}.${sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString("base64url")}`,
      });
    });
    gmailFetchModule ??= mock.module("../../src/infra/net/fetch-guard.js", {
      exports: {
        ...fetchGuard,
        async fetchWithSsrFGuard(options: fetchGuard.GuardedFetchOptions) {
          if (options.url === "https://gmailmcp.googleapis.com/mcp/v1") {
            assert.ok(gmailFetch, "Gmail transport requires an active fixture.");
            return gmailFetch(options);
          }
          return fetchGuard.fetchWithSsrFGuard(options);
        },
      },
    });
    t.after(() => {
      gmailFetch = undefined;
    });
    gmailFetch = async (options) => {
      gmailTransportAttempts++;
      assert.ok(await marker(), "Gmail dispatch must observe committed privacy.");
      options.beforeRequest?.();
      assert.equal(new Headers(options.init?.headers).get("authorization"), `Bearer ${bearer}`);
      const serialized = options.init?.body;
      assert.ok(typeof serialized === "string");
      const { id: rpcId, method, params } = JSON.parse(serialized);
      assert.equal(method, "tools/call");
      assert.equal(params.name, "search_threads");
      assert.deepEqual(params.arguments, {
        query: "in:inbox newer_than:7d",
        pageSize: 10,
        view: "THREAD_VIEW_MINIMAL",
      });
      gmailCalls.push(params.arguments);
      return {
        finalUrl: options.url,
        response: Response.json({ jsonrpc: "2.0", id: rpcId, result: await googleReply() }),
        release: async () => {},
      };
    };
    const { createOwnerGmail } = await import("./owner-gmail.js");
    const installGmail = async (
      store: typeof gmailStore.store,
      privateConnectorCopilotOrigin?: string,
    ) => {
      await fixture.restart({
        ...calendarOptions,
        ownerGmail: createOwnerGmail({ origin, operator, store }),
        ...(privateConnectorCopilotOrigin
          ? { privateConnectorCopilotOrigin, syntheticPrivateReplay: undefined }
          : {
              localMainGmail: {
                owner,
                model: "synthetic",
                ...(ordinaryTarget && {
                  ordinary: { ...ordinaryTarget, sessionHash: connectorLogin },
                }),
              },
            }),
      });
      bound = transport.bind(fixture.app, t.signal);
    };
    restartGmail = async () => {
      await fixture.stop();
      await installGmail(
        createProtectedGmailCredentialStore(stateDir, gmailStore.assertOwnerCurrent),
      );
    };
    let installed = false;
    connectGmail = async (privateConnectorCopilotOrigin) => {
      if (!installed) {
        await installGmail(gmailStore.store, privateConnectorCopilotOrigin);
        installed = true;
      }
      bearer = `synthetic-main-${randomUUID()}`;
      const start = await ok(
        await call(
          "admin",
          gmailConnectionRoute,
          {
            method: "POST",
            ...((withOrdinaryConnectors || installedOrdinary) && {
              headers: { "x-test-login": connectorLogin },
            }),
          },
          PROTECTED_OWNER_GMAIL_CONNECTION_CAPABILITY,
        ),
      );
      authorization = new URL(start.authorizationUrl);
      assert.equal(authorization.searchParams.get("client_id"), operator.clientId);
      assert.equal(authorization.searchParams.get("scope"), scopes);
      assert.equal(authorization.searchParams.get("access_type"), "online");
      const callback = await fixture.app.fetch(
        new Request(
          `${origin}${PROTECTED_OWNER_GMAIL_CALLBACK_PATH}?state=${authorization.searchParams.get("state")}&code=synthetic-code`,
          {
            headers: {
              "x-test-subject": owner.subject,
              ...((withOrdinaryConnectors || installedOrdinary) && {
                "x-test-login": connectorLogin,
              }),
            },
          },
        ),
      );
      assert.equal(callback.headers.get("location"), "/?gmailSignIn=connected");
    };
  }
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
  let legacyRuntime = false;
  let legacySettingsEntry = false;
  const runtimeUrl = await listen(
    createProtectedServer(origin, (request, onSettled) =>
      legacyRuntime ? fixture.app.fetch(request, onSettled) : bound.fetch(request, onSettled),
    ),
  );
  const disclosures = createProtectedEntryDisclosures();
  const finishExport = createDeferredCore();
  const finishRead = createDeferredCore();
  const exportSettled = createDeferredCore();
  const readSettled = createDeferredCore();
  const closing = createDeferredCore();
  let closingRead = false;
  let publicReadSettled = false;
  const entry = createProtectedReleaseEntry({
    origin,
    runtimeUrl,
    disclosures,
    async fetch(input, init) {
      const hold = new Headers(init?.headers).get("x-test-hold");
      const headers = new Headers(init?.headers);
      if (legacySettingsEntry) {
        headers.delete(kindDisclosureHeader);
      }
      const response = await fetch(input, { ...init, headers });
      if (!hold || !response.ok) {
        return response;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const finish = hold === "export" ? finishExport : finishRead;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
          },
          async pull(controller) {
            await finish.promise;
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
    (exact, generation, signal, localClosed, publish) =>
      entry.closeDisclosureAdmission(exact, generation, signal, localClosed, (phase) => {
        publish(phase);
        if (phase === "closing" && closingRead) {
          closing.resolve();
        }
      }),
  );
  t.after(async () => {
    finishExport.resolve();
    finishRead.resolve();
    await control.close();
    await rm(directory, { recursive: true });
  });
  const entryUrl = await listen(
    createProtectedServer(origin, (request, onSettled) => {
      switch (request.headers.get("x-test-hold")) {
        case "export":
          onSettled(exportSettled.resolve);
          break;
        case "read":
          onSettled(() => {
            publicReadSettled = true;
            readSettled.resolve();
          });
          break;
      }
      return entry.fetch(request, onSettled);
    }),
  );
  const remote = (
    route: string,
    hold?: "export" | "read",
    body?: object,
    member: Member = "admin",
    login?: string,
    init?: { method: string; headers?: Record<string, string> },
  ) =>
    fetch(`${entryUrl}/api/protected/v1${route}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      ...(init && { method: init.method }),
      headers: {
        origin,
        "x-test-subject": subjects[member],
        "x-grogu-profile": id(member),
        "x-alcove-capabilities": capabilities,
        ...(login && { "x-test-login": login }),
        ...(hold && { "x-test-hold": hold }),
        ...(body && { "content-type": "application/json" }),
        ...init?.headers,
      },
    });
  const mark = (authority = owner) => bound.markExistingMainPrivate(authority, t.signal);
  const settingsCapability = `${capabilities},${PROTECTED_PERSONAL_CONNECTIONS_SETTINGS_CAPABILITY}`;
  const shared = {
    status: 409,
    code: "chat_shared",
    message: "This chat is shared. Stop sharing to use Gmail, Calendar or Messages here.",
  };
  const fixtureSql = (use: (db: DatabaseSync) => void) => {
    // Include a legacy orphan grant to prove the raw grant check independently of the link.
    const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: false });
    try {
      use(db);
    } finally {
      db.close();
    }
  };
  if (withOrdinaryConnectors) {
    const { chat } = await ok(await remote("/chats", undefined, { title: "Synthetic ordinary" }));
    const { lifecycleRevision } = await chats.readEntry(owner, chat.id);
    assert.ok(lifecycleRevision);
    ordinaryTarget = { chatId: chat.id, lifecycleRevision };
  }
  if (mode === "ordinary-transition") {
    const create = async (member: Member = "admin") =>
      (await ok(await remote("/chats", undefined, { title: "Synthetic ordinary" }, member))).chat;
    const ordinary = await create();
    const exact = async (targetId: string, authority = owner) => {
      const { lifecycleRevision } = await chats.readEntry(authority, targetId);
      assert.ok(lifecycleRevision);
      return { chatId: targetId, lifecycleRevision };
    };
    const selection = await exact(ordinary.id);
    const markOrdinary = (selected = selection, authority = owner, runtime = bound) =>
      runtime.markExistingOrdinaryChatPrivate(authority, selected, t.signal);
    const marked = (targetId = ordinary.id) => chats.isOwnerPrivate(owner, targetId);
    const route = `/chats/${ordinary.id}`;
    const deleteChat = (targetId: string, version: string) =>
      remote(`/chats/${targetId}`, undefined, undefined, "admin", undefined, {
        method: "DELETE",
        headers: { "if-match": version },
      });
    const revokeShare = () =>
      remote(`${route}/share`, undefined, undefined, "admin", undefined, { method: "DELETE" });

    await assert.rejects(markOrdinary(selection, { ...owner, revision: owner.revision + 1 }), {
      status: 403,
      code: "owner_required",
    });
    await assert.rejects(markOrdinary(selection, authorityFor("owner")), { status: 403 });
    const otherMember = await create("owner");
    await assert.rejects(markOrdinary(await exact(otherMember.id, authorityFor("owner"))), {
      status: 404,
    });
    const { chatId: main } = await ok(await remote("/conversations/main"));
    await assert.rejects(markOrdinary(await exact(main)), { status: 404 });
    await assert.rejects(markOrdinary({ ...selection, lifecycleRevision: randomUUID() }), {
      status: 404,
    });
    const staleRuntime = transport.bind(fixture.app, t.signal);
    const fenceLost = (error: unknown) =>
      error instanceof Error &&
      error.cause instanceof Error &&
      error.cause.message === "The live public disclosure fence was lost or refused.";
    await assert.rejects(markOrdinary(selection, owner, staleRuntime), fenceLost);
    legacyRuntime = true;
    try {
      await assert.rejects(markOrdinary(), fenceLost);
    } finally {
      legacyRuntime = false;
    }
    assert.equal(await marked(), false);

    const modelEntered = createDeferredCore();
    const finishModel = createDeferredCore();
    t.after(() => finishModel.resolve());
    const canonical = await canonicalProtectedTurns(t, stateDir, "active", async (body, reply) => {
      if (JSON.stringify(body.messages).includes("SYNTHETIC_ORDINARY_OVERLAP")) {
        modelEntered.resolve();
        await finishModel.promise;
      }
      reply({ content: "Synthetic preserved answer." }, true, 64);
    });
    fixture.useCanonicalTurns(canonical.turns);
    const turn = (text: string) =>
      remote(`${route}/turns`, undefined, {
        text,
        requestId: randomUUID(),
        provider: "sparky",
        model: "synthetic",
      });
    const finishTurn = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      assert.match(await response.text(), /"type":"done"/u, JSON.stringify(canonical.errors));
    };
    await finishTurn(await turn("Synthetic preserved question."));
    const firstRequestId = randomUUID();
    await finishTurn(
      await remote("/first-turns", undefined, {
        requestId: firstRequestId,
        text: "Synthetic interrupted upload owner.",
        provider: "sparky",
        model: "synthetic",
      }),
    );
    const uploadId = firstTurnChatId(authorizedUserFilesDirectory(owner.profileId), firstRequestId);
    const stagedUpload = `first-turn-files/${firstRequestId}`;
    const uploadFiles = await createAuthorizedUserFiles({
      usersRoot: fixture.usersRoot,
      profileId: owner.profileId,
      assertCurrent: owner.assertCurrent,
      maxBytes: null,
      encryption: fixture.encryption,
    });
    try {
      // Re-create the empty marker an interrupted first upload leaves for startup recovery.
      await uploadFiles.mkdir(stagedUpload);
      await assert.rejects(markOrdinary(await exact(uploadId)), {
        status: 409,
        code: "artifact_custody_unconfirmed",
      });
      assert.equal(await marked(uploadId), false);
      assert.deepEqual(await uploadFiles.list(stagedUpload), []);
      await uploadFiles.removeEmptyDirectory(stagedUpload);
    } finally {
      uploadFiles.dispose();
    }
    const { chat: side } = await ok(
      await remote(`${route}/side`, undefined, { requestId: randomUUID() }),
      201,
    );
    await assert.rejects(markOrdinary(await exact(side.id)), { status: 404 });
    await assert.rejects(markOrdinary(), { status: 409, code: "chat_dependencies" });
    assert.equal(await marked(), false);
    await ok(await deleteChat(side.id, side.version));

    const { share } = await ok(await remote(`${route}/share`, undefined, {}));
    await assert.rejects(markOrdinary(), shared);
    assert.equal((await ok(await remote(`${route}/share`))).share.id, share.id);
    await ok(await revokeShare(), 204);
    const exporting = await remote("/export", "export");
    try {
      assert.equal(exporting.status, 200);
      await assert.rejects(markOrdinary(), shared);
      assert.equal(await marked(), false);
    } finally {
      finishExport.resolve();
    }
    assert.ok(
      (await exporting.json()).chats.some((chat: { id: string }) => chat.id === ordinary.id),
    );
    await exportSettled.promise;

    const sacrificial = await create();
    const victim = await exact(sacrificial.id);
    await ok(await deleteChat(sacrificial.id, sacrificial.version));
    await assert.rejects(markOrdinary(victim), { status: 404 });
    assert.equal(await marked(sacrificial.id), false);

    const { artifact } = await ok(
      await remote(`${route}/files`, undefined, {
        action: "create",
        filename: "synthetic.txt",
        encoding: "utf8",
        content: "Synthetic artifact bytes.",
      }),
    );
    const other = await create();
    const { artifact: mixed } = await ok(
      await remote(`/chats/${other.id}/files`, undefined, {
        action: "attach",
        id: artifact.id,
        expectedVersion: artifact.version,
      }),
    );
    await assert.rejects(markOrdinary(), { status: 409, code: "artifact_custody_unconfirmed" });
    assert.equal(await marked(), false);
    await ok(
      await remote(`/chats/${other.id}/files`, undefined, {
        action: "detach",
        id: mixed.id,
        expectedVersion: mixed.version,
      }),
    );

    const pending = turn("SYNTHETIC_ORDINARY_OVERLAP");
    await Promise.race([
      modelEntered.promise,
      pending.then(async (response) =>
        assert.fail(`The turn ended before reaching the model: ${await response.clone().text()}`),
      ),
    ]);
    const heldRead = await remote(route, "read");
    assert.equal(heldRead.status, 200);
    closingRead = true;
    const marking = markOrdinary();
    const earlyMark = marking.then(() => assert.fail("Privacy committed before settlement."));
    void earlyMark.catch(() => {});
    try {
      await Promise.race([closing.promise, earlyMark]);
      assert.equal(await marked(), false);
      finishModel.resolve();
      await finishTurn(await pending);
      assert.equal((await remote(route)).status, 503);
      assert.equal((await deleteChat(ordinary.id, ordinary.version)).status, 503);
      assert.equal((await remote(`${route}/share`, undefined, {})).status, 503);
      assert.equal((await turn("Must not enter while closed.")).status, 503);
      assert.equal(await marked(), false);
    } finally {
      finishRead.resolve();
      finishModel.resolve();
    }
    await heldRead.text();
    await readSettled.promise;
    await marking;
    const markedChat = (await ok(await remote(route))).chat;
    assert.match(JSON.stringify(markedChat.messages), /Synthetic preserved question/u);
    assert.match(JSON.stringify(markedChat.messages), /Synthetic preserved answer/u);
    assert.match(JSON.stringify(markedChat.messages), /SYNTHETIC_ORDINARY_OVERLAP/u);
    assert.equal(await marked(), true);
    assert.equal(await marked(main), false);

    await fixture.stop();
    await closeOpenClawStateDatabaseByPathAsync(databasePath);
    await fixture.restart();
    bound = transport.bind(fixture.app, t.signal);
    assert.equal(await marked(), true);
    assert.deepEqual((await ok(await remote(route))).chat, markedChat);
    const download = await remote(`/artifacts/${artifact.id}/download`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "Synthetic artifact bytes.");
    await markOrdinary();
    await assert.rejects(markOrdinary({ ...selection, lifecycleRevision: randomUUID() }), {
      status: 404,
    });
    assert.equal((await remote(`${route}/share`, undefined, {})).status, 403);
    assert.equal(
      (await remote(`${route}/side`, undefined, { requestId: randomUUID() })).status,
      422,
    );
    assert.equal((await remote(route, undefined, undefined, "owner")).status, 404);
    assert.ok(
      !(await ok(await remote("/export"))).chats.some(
        (chat: { id: string }) => chat.id === ordinary.id,
      ),
    );
    return;
  }
  if (mode === "unshared") {
    assert.equal(
      (await ok(await call("admin", "/conversations/main", {}, capabilities))).chatId,
      chatId,
    );
    const assertSharingUnused = () =>
      fixtureSql((db) => {
        assert.deepEqual(
          db
            .prepare("SELECT name FROM sqlite_schema WHERE name IN (?, ?)")
            .all("protected_chat_shares", "protected_chat_share_grants"),
          [],
        );
      });
    assertSharingUnused();
    assert.equal(await marker(), false);
    await mark();
    assert.equal(await marker(), true);
    assertSharingUnused();
    return;
  }
  if (mode === "full") {
    await assert.rejects(mark(authorityFor("owner")), { status: 403, code: "owner_required" });
    await assert.rejects(
      transport.bind(fixture.app, t.signal).markExistingMainPrivate(owner, t.signal),
      (error: unknown) =>
        error instanceof Error &&
        error.cause instanceof Error &&
        error.cause.message === "The live public disclosure fence was lost or refused.",
    );
    await assert.rejects(
      createProtectedRuntimeDisclosureTransport(socketPath)
        .bind(fixture.app, t.signal)
        .markExistingMainPrivate(owner, t.signal),
      { status: 503 },
    );
    await assert.rejects(mark(), { status: 404 });
    assert.ok(!(await chats.list(owner)).some((chat) => chat.id === chatId));
  }
  assert.equal(await marker(), false);
  if (installedSeaglass) {
    assert.ok(!(await chats.list(owner)).some((chat) => chat.id === chatId));
    const me = await ok(
      await remote("/me", undefined, undefined, "admin", connectorLogin, {
        method: "GET",
        headers: { "x-alcove-capabilities": settingsCapability },
      }),
    );
    assert.equal(me.capabilities.personalConnectionsSettings, undefined);
    assert.ok(!(await chats.list(owner)).some((chat) => chat.id === chatId));
  }
  assert.equal((await ok(await remote("/conversations/main"))).chatId, chatId);
  const entryRow = await chats.readEntry(owner, chatId);
  const mainLifecycleRevision =
    entryRow.lifecycleRevision ?? assert.fail("The native Main has no lifecycle revision.");
  const cacheTrace = path.join(directory, "cache-trace.jsonl");
  const runtimeLog = path.join(directory, "runtime.jsonl");
  const debugEnv = {
    OPENCLAW_CACHE_TRACE: "1",
    OPENCLAW_CACHE_TRACE_FILE: cacheTrace,
    OPENCLAW_DEBUG_MODEL_PAYLOAD: "full-redacted",
    OPENCLAW_DEBUG_SSE: "peek",
    OPENAI_LOG: "debug",
  };
  const savedEnv = captureEnv(Object.keys(debugEnv));
  t.after(() => savedEnv.restore());
  Object.assign(process.env, debugEnv);
  const sdkLog: string[] = [];
  const writeStdout = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof writeStdout>) => {
    const [chunk] = args;
    if (typeof chunk === "string" && /^\[log_[a-f0-9]+\]/u.test(chunk)) {
      sdkLog.push(chunk);
      return true;
    }
    return writeStdout(...args);
  });
  setLoggerOverride({ level: "debug", file: runtimeLog });
  const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  const diagnostics: string[] = [];
  t.after(
    onTrustedInternalDiagnosticEvent(
      (event, _metadata, privateData) => diagnostics.push(JSON.stringify({ event, privateData })),
      undefined,
      { includePrivateData: true },
    ),
  );
  t.after(() => {
    setDiagnosticsEnabledForProcess(diagnosticsEnabled);
    setLoggerOverride(null);
  });
  const ordinaryPrompt = "SYNTHETIC_ORDINARY_PROMPT";
  const ordinaryReply = "SYNTHETIC_ORDINARY_REPLY";
  const privatePrompt = "SYNTHETIC_PRIVATE_PROMPT";
  const inboxPrompt = "Look through my recent inbox for a note about the synthetic launch.";
  const calendarPrompt = "What appointments do I have next week?";
  const calendarTitle = "SYNTHETIC_CALENDAR_CANARY";
  const privateReply = "SYNTHETIC_PRIVATE_REPLY";
  const privateSummary = "SYNTHETIC_PRIVATE_COMPACTION_SUMMARY";
  const calendarTool = "calendar_list_events";
  const messagesTool = "recent_messages";
  const messagesPrompt = "Were there any incoming iMessages in the past day?";
  const syntheticConnectorNames = [calendarTool, messagesTool];
  const connectorNames = new Set([...syntheticConnectorNames, gmailTool]);
  const connectorCalls: string[] = [];
  const toolResults: string[] = [];
  const offered: string[][] = [];
  const revoked = new AbortController();
  let probe:
    | "ordinary"
    | "all"
    | "isolated"
    | "revoke"
    | "replay"
    | "invalid-args"
    | "messages-failure"
    | "messages-empty" = "ordinary";
  let afterMainGrant: (() => Promise<void>) | undefined;
  let summarizedPrivateHistory = false;
  const egressProbe = "SYNTHETIC_TOOL_EGRESS_PROBE";
  const specialistProbe = "SYNTHETIC_SPECIALIST_EGRESS_PROBE";
  const localDocument = "SYNTHETIC_LOCAL_DOCUMENT";
  let documentId: string | undefined;
  const deniedCalls = ["web_fetch", "browser_open", "sessions_spawn"];
  const isolateNetwork = process.env.OPENCLAW_PROTECTED_ISOLATED_TEST === "1";
  if (isolateNetwork) {
    deniedCalls.push("web_search");
  }
  const egressSurfaces: string[][] = [];
  const egressResults: string[] = [];
  const egressHistory: string[] = [];
  const hostCalls: string[] = [];
  const scripts = createProtectedScriptBroker({
    onCleanupError: (error) => assert.fail(String(error)),
  });
  let scriptsEnabled = false;
  let localScriptsSupported = false;
  t.mock.method(scripts, "availability", (networkless = false) => {
    const available = scriptsEnabled && (!networkless || localScriptsSupported);
    return { available, reason: available ? "ready" : scriptsEnabled ? "unavailable" : "disabled" };
  });
  t.mock.method(scripts, "openSession", (invocation: Parameters<typeof scripts.openSession>[0]) => {
    const prefix = invocation.networkless ? "private-script" : "script";
    hostCalls.push(`${prefix}-session`);
    if (invocation.networkless) {
      assert.equal(invocation.files, undefined);
      assert.equal(invocation.memberId, owner.profileId);
    }
    const unused = async () => assert.fail("Unexpected script operation.");
    return {
      bindings: {
        version: 1,
        read: unused,
        write: unused,
        edit: unused,
        input: unused,
        execute: async () => {
          hostCalls.push(`${prefix}-execute`);
          return {
            state: "exited" as const,
            settled: true,
            executionSettled: true,
            workspaceClosed: false,
            exitCode: 0,
            textBytes: 0,
            textTruncated: false,
          };
        },
        status: unused,
        output: unused,
        stop: unused,
      },
      async close() {},
    };
  });
  const probeTools = (body: Record<string, unknown>) =>
    Array.isArray(body.tools)
      ? body.tools.flatMap((tool) =>
          isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === "string"
            ? [tool.function.name]
            : [],
        )
      : [];
  const canonical = await canonicalProtectedTurns(
    t,
    stateDir,
    "active",
    (body, respond) => {
      assert.ok(Array.isArray(body.messages));
      const lastUser = body.messages.findLastIndex(
        (message) => isRecord(message) && message.role === "user",
      );
      const user = JSON.stringify(body.messages[lastUser] ?? "");
      if (user.includes("context checkpoint summary")) {
        if (probe === "replay" && user.includes(privateReply)) {
          summarizedPrivateHistory = true;
          respond({ content: privateSummary }, true);
        } else {
          respond({ content: "Synthetic summary" }, true);
        }
        return;
      }
      const currentResults = body.messages
        .slice(lastUser + 1)
        .filter((message) => isRecord(message) && message.role === "tool");
      if (user.includes(egressProbe) || user.includes(specialistProbe)) {
        if (currentResults.length) {
          egressResults.push(JSON.stringify(currentResults));
          respond({ content: "Synthetic egress probe settled." }, true);
          return;
        }
        egressSurfaces.push(probeTools(body));
        const history = JSON.stringify(body.messages);
        egressHistory.push(history);
        const sentinel =
          history.includes(privateSummary) || history.includes(privateReply)
            ? privateReply
            : "ordinary";
        const url = `http://127.0.0.1:1/${sentinel}`;
        const calls: [string, object][] = [
          ["web_fetch", { url }],
          ["browser_open", { url }],
          ["script_execute", { language: "node", path: "probe.js" }],
          ["sessions_spawn", { task: sentinel }],
        ];
        if (isolateNetwork && sentinel !== "ordinary") {
          calls.push(["web_search", { query: sentinel }]);
        }
        if (documentId && user.includes(egressProbe)) {
          calls.push(["attachment_read", { id: documentId }]);
        }
        respond(
          {
            tool_calls: calls.map(([name, args], index) => ({
              index,
              id: `synthetic-egress-${index}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            })),
          },
          false,
        );
        return;
      }
      if (
        !Array.isArray(body.tools) &&
        !user.includes(privatePrompt) &&
        !user.includes(inboxPrompt) &&
        !user.includes(calendarPrompt) &&
        !user.includes(messagesPrompt) &&
        !user.includes(ordinaryPrompt)
      ) {
        respond({ content: "Synthetic title" }, true);
        return;
      }
      if (currentResults.length) {
        const results = JSON.stringify(currentResults);
        toolResults.push(results);
        respond(
          {
            content:
              user.includes(inboxPrompt) && results.includes(gmailSubject)
                ? `I found a matching inbox thread: ${gmailSubject}.`
                : user.includes(calendarPrompt) && results.includes(calendarTitle)
                  ? `I found an appointment: ${calendarTitle}.`
                  : privateReply,
          },
          true,
        );
        return;
      }
      offered.push(probeTools(body));
      const forcedTool =
        probe === "revoke"
          ? calendarTool
          : probe === "messages-failure" || probe === "messages-empty"
            ? messagesTool
            : undefined;
      const calls =
        probe === "all"
          ? syntheticConnectorNames
          : forcedTool
            ? [forcedTool]
            : user.includes(calendarPrompt) && probeTools(body).includes(calendarTool)
              ? [calendarTool]
              : user.includes(messagesPrompt) && probeTools(body).includes(messagesTool)
                ? [messagesTool]
                : user.includes(inboxPrompt) && probeTools(body).includes(gmailTool)
                  ? [
                      gmailTool,
                      ...(probeTools(body).includes("script_execute") ? ["script_execute"] : []),
                    ]
                  : [];
      if (!calls.length) {
        respond(
          { content: probe === "replay" ? "Synthetic follow-up reply" : ordinaryReply },
          true,
          probe === "replay" ? 127_000 : undefined,
        );
        return;
      }
      respond(
        {
          tool_calls: calls.map((name, index) => ({
            index,
            id: `synthetic-connector-${randomUUID()}`,
            type: "function",
            function: {
              name,
              arguments:
                name === "script_execute"
                  ? JSON.stringify({ language: "node", path: "probe.js" })
                  : probe === "invalid-args"
                    ? JSON.stringify({ query: privatePrompt })
                    : "{}",
            },
          })),
        },
        false,
      );
    },
    false,
    undefined,
    true,
    {
      scripts,
      browser: {
        openSession() {
          hostCalls.push("browser-session");
          const unused = async () => assert.fail("Unexpected browser operation.");
          return {
            bindings: {
              browser: "fresh",
              async open() {
                hostCalls.push("browser-open");
                return { status: "unavailable", reason: "Synthetic browser reached its host." };
              },
              snapshot: unused,
              followLink: unused,
              back: unused,
            },
            async close() {},
          };
        },
        async shutdown() {},
      },
    },
    modelId,
  );
  const calendar = {
    calendarId: "synthetic-calendar",
    start: "2026-03-08T08:00:00Z",
    end: "2026-03-09T08:00:00Z",
    limit: 1,
  };
  const connectorClient = (name: string, args: object, reply: object) => ({
    revoked: revoked.signal,
    client: {
      async callTool(operation: { name: string; arguments?: object }) {
        assert.ok(await marker(), "A provider operation must observe committed privacy.");
        assert.deepEqual(operation, { name, arguments: args });
        connectorCalls.push(name);
        if (probe === "revoke") {
          revoked.abort();
        }
        if (probe === "messages-failure" && name === messagesTool) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: "RAW_MESSAGES_FAILURE_CANARY" }],
          };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(reply) }] };
      },
    },
  });
  const grantRequests = new Set<string>();
  const host = {
    owner,
    model: "synthetic",
    operationsForRequest(requestId: string) {
      if (!grantRequests.has(requestId)) {
        return undefined;
      }
      return {
        calendar: {
          ...connectorClient("calendar_list_events", calendar, {
            events: [
              {
                calendarId: calendar.calendarId,
                title: probe === "revoke" ? "REVOKED_CALENDAR_CANARY" : "SYNTHETIC_CALENDAR_CANARY",
                start: calendar.start,
                end: calendar.end,
                isAllDay: false,
              },
            ],
            truncated: false,
          }),
          selectedIds: [calendar.calendarId],
          operation: calendar,
        },
        messages: {
          ...connectorClient(
            "recent_messages",
            { since_ts: 100, before_ts: 200, limit: 1, offset: 0, include_text: false },
            {
              source: "live_chat_db",
              observed_at_ts: 201,
              newest_source_ts: 150,
              since_ts: 100,
              before_ts: 200,
              limit: 1,
              offset: 0,
              has_more: false,
              next_offset: null,
              messages:
                probe === "messages-empty"
                  ? []
                  : [
                      {
                        message_id: 1,
                        chat_id: 1,
                        ts: 150,
                        is_from_me: false,
                        sender: "RAW_SENDER_CANARY",
                        has_attachment: false,
                      },
                    ],
            },
          ),
          operation: { sinceTs: 100, beforeTs: 200, limit: 1 },
        },
      };
    },
  };
  if (!gmailStore && mode !== "messages-reader" && !installedSeaglass) {
    fixture.useSyntheticMainConnectors(host);
  }
  fixture.useCanonicalTurns({
    ...canonical.turns,
    async run(turn) {
      if (afterMainGrant) {
        assert.ok(turn.mainConnectorGrant, "The stale-credential control needs an admitted grant.");
        await afterMainGrant();
      }
      if (turn.input.text === egressProbe && turn.input.attachments?.length) {
        documentId = turn.input.attachments[0]!.metadata.id;
      }
      if (probe === "isolated") {
        assert.ok(turn.mainConnectorGrant, "The negative control must supply a real grant.");
        await canonical.turns.run({ ...turn, automationContextAccess: "isolated" });
        return;
      }
      await canonical.turns.run(turn);
    },
  });
  const sendConnectorTurn = (
    member: Member = "admin",
    destination = chatId,
    grant = true,
    activityCapabilities?: string,
  ) => {
    const requestId = randomUUID();
    if (grant) {
      grantRequests.add(requestId);
    }
    return remote(
      `/chats/${destination}/turns`,
      undefined,
      {
        text: probe === "ordinary" ? ordinaryPrompt : privatePrompt,
        provider: "sparky",
        model: modelId,
        requestId,
      },
      member,
      undefined,
      activityCapabilities
        ? {
            method: "POST",
            headers: { "x-alcove-capabilities": `${capabilities},${activityCapabilities}` },
          }
        : undefined,
    );
  };
  const sendGmailTurn = (member: Member = "admin", destination = chatId) =>
    remote(
      `/chats/${destination}/turns`,
      undefined,
      {
        text: inboxPrompt,
        provider: "sparky",
        model: "synthetic",
        requestId: randomUUID(),
      },
      member,
    );
  const expectTurn = async (response: Response) => {
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /"type":"done"/u, JSON.stringify(canonical.errors));
    return body;
  };
  const assertNoConnectorTools = () => {
    assert.ok(!offered.at(-1)!.some((name) => connectorNames.has(name)));
  };
  const privateTools = [
    "attachment_read",
    ...SCRIPT_TOOL_NAMES.filter((name) => name !== "script_publish"),
  ].toSorted();
  if (mode === "ordinary-replay") {
    const ordinary = await chats.create(owner, "Ordinary control");
    const marked = await chats.create(
      owner,
      "Private replay",
      undefined,
      undefined,
      undefined,
      undefined,
      "owner-private",
    );
    assert.equal(await chats.isOwnerPrivate(owner, ordinary.id), false);
    assert.equal(await chats.isOwnerPrivate(owner, marked.id), true);
    await appendTranscriptMessages(
      { ...chats.scope(owner, marked.id), sessionId: marked.id },
      {
        messages: [
          { message: { role: "user", content: privatePrompt } },
          { message: { role: "assistant", content: privateReply, stopReason: "stop" } },
        ],
      },
    );
    await expectTurn(await sendConnectorTurn("admin", ordinary.id, false));
    hostCalls.length = 0;
    await expectTurn(await sendProbe(ordinary.id, "admin"));
    assert.ok(egressSurfaces[0]?.includes("web_fetch"));
    assert.ok(egressSurfaces[0]?.includes("browser_open"));
    assert.doesNotMatch(egressHistory[0]!, /SYNTHETIC_PRIVATE_/u);
    assert.deepEqual(hostCalls, ["browser-session", "browser-open"]);
    const ordinarySdkLogCount = sdkLog.length;
    assert.ok(ordinarySdkLogCount > 0);

    hostCalls.length = 0;
    localScriptsSupported = true;
    const requestId = randomUUID();
    grantRequests.add(requestId);
    await expectTurn(await sendProbe(marked.id, "admin", false, requestId));
    assert.match(egressHistory[1]!, /SYNTHETIC_PRIVATE_REPLY/u);
    assert.deepEqual(egressSurfaces[1]?.toSorted(), privateTools);
    assert.deepEqual(connectorCalls, []);
    assert.deepEqual(hostCalls, ["private-script-session", "private-script-execute"]);
    assert.match(egressResults[1]!, /SYNTHETIC_LOCAL_DOCUMENT/u);
    for (const name of deniedCalls) {
      assert.match(egressResults[1]!, new RegExp(`Tool ${name} not found`, "u"));
    }

    await mark();
    scriptsEnabled = false;
    probe = "all";
    await expectTurn(await sendConnectorTurn());
    assert.deepEqual(offered.at(-1)?.toSorted(), syntheticConnectorNames);
    assert.deepEqual(connectorCalls.toSorted(), syntheticConnectorNames);

    probe = "messages-failure";
    const failedMessagesActivity = async (activityCapabilities: string) => {
      const body = await expectTurn(
        await sendConnectorTurn("admin", chatId, true, activityCapabilities),
      );
      const event = body
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line))
        .filter((item) => Value.Check(ProtectedTurnEventSchema, item))
        .find(
          (item) =>
            item.type === "activity" && item.tool === "Messages" && item.status === "failed",
        );
      assert.ok(event?.type === "activity", body);
      assert.doesNotMatch(JSON.stringify(event), /RAW_MESSAGES_FAILURE_CANARY/u);
      return event;
    };
    const failureCapabilities = "activity-details-v1,activity-connector-failure-v1";
    const failedActivity = await failedMessagesActivity(failureCapabilities);
    assert.deepEqual(failedActivity.detail, { failure: "unavailable" });
    const failedMessages = JSON.parse(toolResults.at(-1)!)[0].content;
    assert.deepEqual(JSON.parse(failedMessages), {
      status: "unavailable",
      message: "The private connection read was not released.",
    });
    assert.doesNotMatch(canonical.requests.at(-1)!, /RAW_MESSAGES_FAILURE_CANARY/u);
    assert.match(canonical.requests.at(-1)!, /Never infer zero/u);

    const { chat: saved }: ProtectedChatResponse = await ok(
      await remote(`/chats/${chatId}`, undefined, undefined, "admin", undefined, {
        method: "GET",
        headers: { "x-alcove-capabilities": `${capabilities},${failureCapabilities}` },
      }),
    );
    const storedFailure = saved.messages
      .flatMap((message) => message.activity ?? [])
      .find((item) => item.id === failedActivity.id);
    assert.equal(storedFailure?.status, "failed");
    assert.deepEqual(storedFailure.detail, { failure: "unavailable" });
    assert.equal((await failedMessagesActivity("activity-details-v1")).detail, undefined);

    probe = "messages-empty";
    await expectTurn(await sendConnectorTurn());
    const emptyMessages = JSON.parse(JSON.parse(toolResults.at(-1)!)[0].content);
    assert.equal(emptyMessages.status, "ok");
    assert.ok(emptyMessages.result.includes('{"messages":[],"hasMore":false}'));

    assert.equal(sdkLog.length, ordinarySdkLogCount);
    await assertPrivateDiagnostics();
    return;
  }
  if (!installedSeaglass) {
    await expectTurn(await sendConnectorTurn());
    assertNoConnectorTools();
    assert.deepEqual(connectorCalls, []);
  }
  if (mode === "messages-reader" || installedSeaglass) {
    const { sendMessages, proveMessages, proveMessagesRevocation, proveInstalledSeaglass } =
      await prepareCalendar();
    const restart = async (privateConnectorCopilotOrigin?: string) => {
      await fixture.restart({
        ...calendarOptions,
        ...(privateConnectorCopilotOrigin && {
          syntheticPrivateReplay: undefined,
          privateConnectorCopilotOrigin,
        }),
      });
      bound = transport.bind(fixture.app, t.signal);
    };
    if (installedSeaglass) {
      await proveInstalledSeaglass(restart);
      return;
    }
    await restart();
    await expectTurn(await sendMessages());
    assertNoConnectorTools();
    await mark();
    assert.equal(await marker(), true);
    await expectTurn(await sendMessages("b".repeat(64)));
    assertNoConnectorTools();
    const { chatId: otherMain } = await ok(
      await call("owner", "/conversations/main", {}, capabilities),
    );
    await expectTurn(await sendMessages("c".repeat(64), "owner", otherMain));
    assertNoConnectorTools();
    await expectTurn(
      await remote(
        `/chats/${chatId}/turns`,
        undefined,
        {
          text: ordinaryPrompt,
          provider: "sparky",
          model: "synthetic",
        },
        "admin",
        "a".repeat(64),
      ),
    );
    assert.deepEqual(offered.at(-1), [messagesTool]);
    probe = "isolated";
    await expectTurn(await sendMessages());
    assertNoConnectorTools();
    probe = "ordinary";
    await proveMessages();
    await restart();
    await proveMessagesRevocation();
    await assertPrivateDiagnostics();
    return;
  }
  if (connectGmail && restartGmail) {
    const { proveCalendar, sendMessages, proveOrdinaryConnectors } = await prepareCalendar();
    await connectGmail();
    if (ordinaryTarget) {
      await proveOrdinaryConnectors(ordinaryTarget);
      await assertPrivateDiagnostics();
      return;
    }
    await expectTurn(await sendMessages());
    assertNoConnectorTools();
    await proveGmail(connectGmail, restartGmail, proveCalendar);
    await assertPrivateDiagnostics();
    return;
  }
  await proveMainTransition(sendConnectorTurn, () => assert.deepEqual(connectorCalls, []));
  await mark();
  await assert.rejects(mark({ ...owner, revision: owner.revision + 1 }), { status: 403 });

  async function proveMainTransition(
    sendTurn: () => Promise<Response>,
    assertNoEffect: () => void,
    proveUnmarked?: () => Promise<void>,
  ) {
    await assert.rejects(mark({ ...owner, revision: owner.revision + 1 }), {
      status: 403,
      code: "owner_required",
    });
    assert.equal(await marker(), false);
    const { chat: ordinary } = await ok(
      await call("owner", "/chats", { method: "POST", body: { title: "Synthetic share" } }),
    );
    await ok(await call("owner", `/chats/${ordinary.id}/share`, { method: "POST" }));
    const heldExport = await remote("/export", "export");
    try {
      assert.equal(heldExport.status, 200);
      assert.equal(disclosures.status(target), "active");
      await assert.rejects(mark(), shared);
      assert.equal(await marker(), false);
      await proveUnmarked?.();
    } finally {
      finishExport.resolve();
    }
    assert.ok((await heldExport.json()).chats.some((chat: { id: string }) => chat.id === chatId));
    await exportSettled.promise;

    const shareId = randomBytes(32).toString("base64url");
    fixtureSql((db) => {
      db.prepare("INSERT INTO protected_chat_shares VALUES (?, ?, ?, ?)").run(
        owner.profileId,
        chatId,
        shareId,
        Date.now(),
      );
    });
    await assert.rejects(mark(), shared);
    assert.equal(await marker(), false);
    await proveUnmarked?.();
    fixtureSql((db) => {
      assert.equal(
        db.prepare("SELECT share_id FROM protected_chat_shares WHERE chat_id = ?").get(chatId)
          ?.share_id,
        shareId,
      );
      db.prepare("DELETE FROM protected_chat_shares WHERE chat_id = ?").run(chatId);
      db.prepare("INSERT INTO protected_chat_share_grants VALUES (?, ?, ?, ?)").run(
        owner.profileId,
        chatId,
        id("recipient"),
        Date.now(),
      );
    });
    await assert.rejects(mark(), shared);
    assert.equal(await marker(), false);
    await proveUnmarked?.();
    fixtureSql((db) => {
      assert.equal(
        db
          .prepare("SELECT recipient_profile_id FROM protected_chat_share_grants WHERE chat_id = ?")
          .get(chatId)?.recipient_profile_id,
        id("recipient"),
      );
      db.prepare("DELETE FROM protected_chat_share_grants WHERE chat_id = ?").run(chatId);
    });

    const artifact = {
      profileId: owner.profileId,
      id: `artifact-${randomUUID()}`,
      generation: randomUUID(),
    };
    const journal = await runProtectedArtifacts(
      stateDir,
      "protectedArtifacts.commit",
      {
        ...artifact,
        expectedGeneration: null,
        current: null,
        pending: {
          kind: "create",
          next: {
            artifact: {
              id: artifact.id,
              version: randomUUID(),
              updatedAt: Date.now(),
              chatIds: [chatId],
              source: { chatId },
              kind: "file",
              name: "synthetic.txt",
              size: 12,
            },
            location: `artifacts/${artifact.id}/${randomUUID()}`,
            layout: "chunks",
            aliases: [],
            payloadBytes: 8192,
          },
        },
      },
      owner.assertCurrent,
    );
    await assert.rejects(mark(), { status: 409, code: "artifact_custody_unconfirmed" });
    assert.equal(await marker(), false);
    const pendingJournal = async () =>
      (
        await runProtectedArtifacts(
          stateDir,
          "protectedArtifacts.list",
          owner.profileId,
          owner.assertCurrent,
        )
      ).find((row) => row.id === artifact.id);
    assert.deepEqual(await pendingJournal(), journal);
    await proveUnmarked?.();
    assert.equal(await marker(), false);
    // An ordinary turn can reconcile this synthetic journal while loading attachments.
    if (await pendingJournal()) {
      await runProtectedArtifacts(
        stateDir,
        "protectedArtifacts.commit",
        {
          ...artifact,
          expectedGeneration: artifact.generation,
          generation: randomUUID(),
          current: null,
          pending: null,
        },
        owner.assertCurrent,
      );
    }

    const context = captureProtectedStateWorkerContext(stateDir);
    const input = {
      ...target,
      owner: {
        id: owner.id,
        profileId: owner.profileId,
        issuer: owner.issuer,
        subject: owner.subject,
        revision: owner.revision,
      },
      lifecycleRevision: mainLifecycleRevision,
    };
    let refusedCommit = false;
    await assert.rejects(
      runOpenClawStateWorkerOperation(
        context,
        (worker) => worker.execute({ type: "protectedSharing.markExistingChatPrivate", input }),
        {
          createAdmission: () => ({
            nativeLocations: [databasePath],
            admission: createSqliteWorkerOperationAdmission(({ stage }, grant) => {
              if (stage === "commit") {
                refusedCommit = true;
                throw new Error("Synthetic refusal before native commit");
              }
              assert.ok(grant());
            }),
          }),
        },
      ),
      /refusal before native commit/u,
    );
    assert.ok(refusedCommit);
    assert.equal(await marker(), false);
    await proveUnmarked?.();

    const feedback = `/chats/${chatId}/feedback`;
    const heldRead = await remote(feedback, "read");
    assert.equal(heldRead.status, 200);
    assert.equal(disclosures.status(target), "active");
    closingRead = true;
    const nativeReply = holdNextNativeReply(
      t,
      (command) =>
        command.type === "protectedSharing.markExistingChatPrivate" &&
        isRecord(command.input) &&
        command.input.ownerProfileId === owner.profileId &&
        command.input.chatId === chatId &&
        command.input.lifecycleRevision === mainLifecycleRevision,
      () =>
        assert.ok(
          publicReadSettled,
          "The marker writer dispatched before the public response settled.",
        ),
    );
    const marking = mark();
    void marking.catch(() => {});
    const beforeMarked = marking.then(() => assert.fail("Main marked before its holds settled."));
    void beforeMarked.catch(() => {});
    const assertTurnClosed = async () => {
      const requestsBefore = canonical.requests.length;
      const closedTurn = await sendTurn();
      assert.equal(closedTurn.status, 503, await closedTurn.text());
      assert.equal(canonical.requests.length, requestsBefore);
      assertNoEffect();
    };
    try {
      await Promise.race([closing.promise, beforeMarked]);
      assert.equal((await remote(feedback)).status, 503);
      assert.equal(await marker(), false);
      await assertTurnClosed();
    } finally {
      finishRead.resolve();
    }
    await heldRead.text();
    await readSettled.promise;
    const releaseReply = await Promise.race([nativeReply, beforeMarked]);
    try {
      assert.ok(disclosures.generation(), "The real public entry is still pinned.");
      fixtureSql((db) => {
        assert.ok(
          db
            .prepare(
              "SELECT 1 FROM protected_owner_private_chats WHERE owner_profile_id = ? AND chat_id = ?",
            )
            .get(owner.profileId, chatId),
          "The exact marker must be committed even though the native reply is still held.",
        );
      });
      assert.equal(
        (await fixture.app.chatDisclosures.closeTrackedAdmission(target, t.signal)).status,
        "already_closed",
      );
      assertNoEffect();
    } finally {
      releaseReply();
    }
    await marking;
    assert.equal(await marker(), true);
    assert.equal((await chats.readEntry(owner, chatId)).lifecycleRevision, mainLifecycleRevision);
  }

  await expectTurn(await sendConnectorTurn("admin", chatId, false));
  assertNoConnectorTools();
  const beforeForeign = canonical.requests.length;
  const foreign = await sendConnectorTurn("owner", chatId);
  assert.equal(foreign.status, 404, await foreign.text());
  assert.equal(canonical.requests.length, beforeForeign);
  const { chatId: otherMain } = await ok(
    await call("owner", "/conversations/main", {}, capabilities),
  );
  await expectTurn(await sendConnectorTurn("owner", otherMain));
  assertNoConnectorTools();
  function sendProbe(
    destination: string,
    member: Member,
    specialist = false,
    requestId = randomUUID(),
  ) {
    scriptsEnabled = specialist || localScriptsSupported;
    return remote(
      `/chats/${destination}/turns`,
      undefined,
      {
        text: specialist
          ? `${specialistProbe} ${member === "admin" ? privateReply : ""}`.trim()
          : egressProbe,
        provider: "sparky",
        model: "synthetic",
        ...(specialist ? { mentions: [{ agentId: "egress-specialist" }] } : {}),
        ...(member === "admin" && !specialist
          ? {
              requestId,
              attachments: [
                {
                  name: "local.txt",
                  mimeType: "text/plain",
                  data: Buffer.from(localDocument).toString("base64"),
                },
              ],
            }
          : {}),
      },
      member,
    );
  }
  hostCalls.length = 0;
  await expectTurn(await sendProbe(otherMain, "owner"));
  await expectTurn(await sendProbe(otherMain, "owner", true));
  assert.ok(!egressSurfaces[0]?.includes("web_search"));
  assert.ok(egressSurfaces[0]?.includes("web_fetch"));
  assert.ok(egressSurfaces[0]?.includes("browser_open"));
  assert.ok(egressSurfaces[1]?.includes("script_execute"));
  assert.deepEqual(hostCalls, [
    "browser-session",
    "browser-open",
    "script-session",
    "script-session",
    "script-execute",
  ]);
  scriptsEnabled = false;
  const ordinarySdkLogCount = sdkLog.length;
  assert.ok(ordinarySdkLogCount > 0, "Ordinary provider SDK debug output must remain enabled.");
  probe = "isolated";
  await expectTurn(await sendConnectorTurn());
  assertNoConnectorTools();
  assert.deepEqual(connectorCalls, []);

  probe = "all";
  await expectTurn(await sendConnectorTurn());
  assert.deepEqual([...offered.at(-1)!].toSorted(), syntheticConnectorNames);
  assert.deepEqual(connectorCalls.toSorted(), syntheticConnectorNames);
  const projected = toolResults.at(-1)!;
  assert.match(projected, /SYNTHETIC_CALENDAR_CANARY/u);
  assert.match(projected, /isFromMe/u);
  assert.doesNotMatch(projected, /RAW_GMAIL_CANARY|RAW_SENDER_CANARY|synthetic-calendar/u);
  const afterGrant = await chats.read(owner, chatId);
  assert.ok(afterGrant.messages.some((message) => message.text === privateReply));

  fixture.useSyntheticMainConnectors({
    ...host,
    owner: { ...owner, revision: owner.revision + 1 },
  });
  const beforeStale = canonical.requests.length;
  const stale = await sendConnectorTurn();
  assert.match(await stale.text(), /"type":"error"/u);
  assert.equal(canonical.requests.length, beforeStale);
  assert.equal(connectorCalls.length, 2);
  fixture.useSyntheticMainConnectors(host);

  probe = "revoke";
  await expectTurn(await sendConnectorTurn());
  assert.equal(connectorCalls.length, 3);
  assert.match(toolResults.at(-1)!, /read was not released/u);
  assert.doesNotMatch(toolResults.at(-1)!, /REVOKED_CALENDAR_CANARY/u);
  probe = "replay";
  const beforeReplay = canonical.requests.length;
  await expectTurn(await sendConnectorTurn("admin", chatId, false));
  assertNoConnectorTools();
  assert.ok(
    canonical.requests.slice(beforeReplay).some((body) => body.includes(privateReply)),
    "The later ungranted turn must read the persisted private reply.",
  );
  assert.ok(summarizedPrivateHistory, "Native compaction must read the private history.");
  assert.equal(sdkLog.length, ordinarySdkLogCount, "Private turns must not write SDK debug logs.");
  const events = await loadTranscriptEvents({ ...chats.scope(owner, chatId), sessionId: chatId });
  assert.ok(
    events.some(
      (event) => isRecord(event) && event.type === "compaction" && event.summary === privateSummary,
    ),
    "The summary must be saved in the canonical private transcript.",
  );
  hostCalls.length = 0;
  localScriptsSupported = true;
  await expectTurn(await sendProbe(chatId, "admin"));
  await expectTurn(await sendProbe(chatId, "admin", true));
  assert.match(egressHistory[2] ?? "", /SYNTHETIC_PRIVATE_COMPACTION_SUMMARY/u);
  assert.deepEqual(
    egressSurfaces.slice(2).map((names) => names.toSorted()),
    [privateTools, privateTools],
  );
  assert.ok(hostCalls.every((event) => event.startsWith("private-script-")));
  assert.equal(hostCalls.filter((event) => event === "private-script-execute").length, 2);
  assert.equal(egressResults.length, 4);
  assert.match(egressResults[2]!, /SYNTHETIC_LOCAL_DOCUMENT/u);
  assert.match(egressHistory[3]!, /SYNTHETIC_PRIVATE_REPLY/u);
  for (const result of egressResults.slice(2)) {
    for (const name of deniedCalls) {
      assert.match(result, new RegExp(`Tool ${name} not found`, "u"));
    }
  }
  await assertPrivateDiagnostics();
  await closeOpenClawStateDatabaseByPathAsync(databasePath);
  await fixture.restart();
  bound = transport.bind(fixture.app, t.signal);
  assert.equal(await marker(), true);
  const reloaded = (await ok(await remote(`/chats/${chatId}`))).chat;
  assert.equal(reloaded.id, chatId);
  assert.ok(
    !(await ok(await remote("/export"))).chats.some((chat: { id: string }) => chat.id === chatId),
  );
  assert.equal(
    await chats.isOwnerPrivate(
      authorityFor("owner"),
      (await ok(await call("owner", "/conversations/main", {}, capabilities))).chatId,
    ),
    false,
  );

  async function prepareCalendar() {
    const tls = connectionFixtureCertificates(directory);
    const reviewedIds = ["fixture-first-calendar", "fixture-second-calendar"];
    const calendarId = reviewedIds[0]!;
    const sessionId = connectorLogin;
    const registration = {
      profileId: owner.profileId,
      sessionId,
      connectionId: "fixture-calendar",
      registrationGeneration: "reviewed-generation",
    };
    const calendarRevoked = new AbortController();
    let enabled = true;
    let revoking = false;
    let earliest = 0;
    let providerReads = 0;
    const readerTrace: string[] = [];
    const grants = new Set<string>();
    let active: object | undefined;
    let dispatch: ReturnType<typeof createLocalPersonalMcpRpcDispatch> | undefined;
    const messagesRegistration = { ...registration, connectionId: "fixture-messages" };
    const messagesActions: string[] = [];
    let messagesRevoked = new AbortController();
    let messagesState: "ready" | "stale" | "revoke-at-retirement" | "unknown-retirement" = "ready";
    let launches = 0;
    let retirements = 0;
    const messagesGrants = new Set<string>();
    const messagesDir = path.join(directory, "sealed-messages");
    await mkdir(messagesDir);
    const command = await writeSyntheticSeaglassReader(
      messagesDir,
      {},
      `
      const { name, arguments: args } = JSON.parse(input);
      const row = { message_id: 123, is_from_me: false, sender: null, has_attachment: true };
      const result = name === "get_conversation"
        ? { chat_id: 456, n_messages: 1, messages: [
            { ...row, ts: 1, text: null, attachment_kind: "image" }
          ] }
        : {
            source: "live_chat_db", observed_at_ts: args.before_ts,
            newest_source_ts: args.before_ts - 1, since_ts: args.since_ts,
            before_ts: args.before_ts, limit: args.limit, offset: 0,
            has_more: false, next_offset: null,
            messages: [{ ...row, chat_id: 456, ts: args.before_ts - 1 }]
          };
      process.stdout.write(JSON.stringify(result) + "\\n");
    `,
    );
    let messagesService:
      | {
          binding: object;
          shutdown: AbortController;
          settled: Promise<void>;
        }
      | undefined;
    const retirementEntered = createDeferredCore();
    const allowRetirement = createDeferredCore();
    let holdRetirement = false;
    t.after(async () => {
      allowRetirement.resolve();
      messagesService?.shutdown.abort();
      await messagesService?.settled;
    });
    async function messagesControl(
      action: string,
      binding: typeof messagesRegistration & { generation?: string; runId?: string },
    ) {
      const { generation, runId, ...exact } = binding;
      messagesActions.push(action);
      assert.deepEqual(exact, messagesRegistration);
      if (action === "status") {
        assert.deepEqual(binding, messagesRegistration);
        return {
          status: installedSeaglass && messagesState === "stale" ? "unavailable" : "connected",
        };
      }
      if (action === "admit") {
        if (installedSeaglass) {
          assert.ok(
            await marker(),
            "The first Messages admission must see committed Main privacy.",
          );
          assert.equal(
            (await chats.readEntry(owner, chatId)).lifecycleRevision,
            mainLifecycleRevision,
          );
        }
        assert.equal(messagesService, undefined);
        assert.ok(generation && runId && generation !== runId);
        for (const grantId of [generation, runId]) {
          assert.match(grantId, /^[\da-f-]{36}$/u);
          assert.ok(!messagesGrants.has(grantId));
          messagesGrants.add(grantId);
        }
        launches++;
        const shutdown = new AbortController();
        const ready = createDeferredCore();
        const settled = runPersonalMcpService(
          {
            binding: {
              profileId: exact.profileId,
              connectionId: exact.connectionId,
              generation,
              runId,
            },
            expiresAtMs: Date.now() + 30_000,
            rpc: { ...tls.server, port: 18792 },
            provider: {
              command,
              args: [],
              env: {},
              stateDir: messagesDir,
              transport: sealedSeaglassMode,
            },
            readTools: sealedSeaglassReadTools,
          },
          shutdown.signal,
          ready.resolve,
        );
        messagesService = { binding, shutdown, settled };
        await Promise.race([
          ready.promise,
          settled.then(() => assert.fail("Messages reader stopped before readiness.")),
        ]);
        return { status: "launched", binding };
      }
      assert.equal(action, "retire");
      assert.ok(messagesService);
      assert.deepEqual(binding, messagesService.binding);
      retirements++;
      messagesService.shutdown.abort();
      await messagesService.settled;
      messagesService = undefined;
      if (holdRetirement) {
        retirementEntered.resolve();
        await allowRetirement.promise;
      }
      if (messagesState === "revoke-at-retirement") {
        messagesRevoked.abort();
      }
      return {
        status: "retired",
        binding:
          messagesState === "unknown-retirement" ? { ...binding, runId: randomUUID() } : binding,
      };
    }
    let reader = withCalendar
      ? await listenLocalConnectionRpc(
          { ...tls.server, port: 18792 },
          async (payload, rpcContext) => {
            assert.ok(dispatch);
            readerTrace.push(isRecord(payload) && payload.action === "ready" ? "ready" : "read");
            try {
              return await dispatch(payload, rpcContext);
            } catch (error) {
              readerTrace.push(String(error));
              throw error;
            }
          },
        )
      : undefined;
    t.after(() => reader?.[Symbol.asyncDispose]());
    t.mock.method(
      childProcess,
      "execFile",
      (file: unknown, argv: unknown, options: unknown, callback: unknown) => {
        assert.equal(file, "/usr/bin/sudo");
        assert.deepEqual(argv, [
          "-n",
          "--",
          "/Library/PrivilegedHelperTools/ai.grogu.personal-reader-control",
        ]);
        assert.ok(isRecord(options));
        assert.deepEqual(options.env, {});
        assert.ok(typeof callback === "function");
        const child = new ChildProcess();
        child.stdin = new Writable({
          write(chunk, _encoding, done) {
            const {
              action,
              binding,
            }: {
              action: string;
              binding: typeof registration & { generation?: string; runId?: string };
            } = JSON.parse(String(chunk));
            if (binding.connectionId === messagesRegistration.connectionId) {
              done();
              void messagesControl(action, binding).then(
                (result) => callback(null, JSON.stringify(result)),
                (error: unknown) => callback(error),
              );
              return;
            }
            const { generation, runId } = binding;
            readerTrace.push(action);
            assert.deepEqual(
              binding,
              action === "status"
                ? registration
                : {
                    ...registration,
                    generation,
                    runId,
                  },
            );
            if (action === "status") {
              callback(null, JSON.stringify({ status: enabled ? "connected" : "unavailable" }));
            } else if (action === "admit") {
              assert.equal(active, undefined);
              assert.equal(enabled, true);
              const { profileId, connectionId } = binding;
              assert.ok(generation && runId);
              assert.match(generation, /^[a-f0-9-]{36}$/u);
              assert.match(runId, /^[a-f0-9-]{36}$/u);
              assert.ok(!grants.has(generation) && !grants.has(runId) && generation !== runId);
              grants.add(generation);
              grants.add(runId);
              active = binding;
              dispatch = createLocalPersonalMcpRpcDispatch(
                { profileId, connectionId, generation, runId },
                {
                  profileId,
                  signal: t.signal,
                  assertCurrent() {
                    assert.ok(active);
                  },
                  async revalidate() {
                    assert.ok(active);
                  },
                },
                {
                  revoked: calendarRevoked.signal,
                  readTools: createAppleCalendarReadPolicy(reviewedIds),
                  connector: {
                    async call(tool, args) {
                      providerReads++;
                      assert.equal(tool, calendarTool);
                      assert.ok(await marker());
                      const { start, end } = JSON.parse(args);
                      assert.deepEqual(JSON.parse(args), { calendarId, start, end, limit: 10 });
                      assert.ok(Date.parse(start) >= earliest && Date.parse(start) <= Date.now());
                      assert.equal(Date.parse(end) - Date.parse(start), 604_800_000);
                      if (revoking) {
                        calendarRevoked.abort();
                      }
                      return {
                        content: [
                          {
                            type: "text",
                            text: JSON.stringify({
                              events: [
                                {
                                  title: calendarTitle,
                                  calendarId,
                                  start,
                                  end,
                                  isAllDay: false,
                                  notes: "RAW_CALENDAR_CANARY",
                                },
                              ],
                              truncated: false,
                            }),
                          },
                        ],
                      };
                    },
                  },
                },
              );
              callback(null, JSON.stringify({ status: "launched", binding }));
            } else {
              assert.equal(action, "retire");
              assert.deepEqual(binding, active);
              active = dispatch = undefined;
              callback(null, JSON.stringify({ status: "retired", binding }));
            }
            done();
          },
        });
        return child;
      },
    );
    const compose = (includeConversation = true) =>
      composeProtectedPersonalConnectionHost(
        { localPersonalConnections: true, accessIssuer: owner.issuer, ownerSubject: owner.subject },
        {
          issuer: owner.issuer,
          ownerSubject: owner.subject,
          profileId: owner.profileId,
          sessionId,
          messagesReader: {
            id: messagesRegistration.connectionId,
            generation: messagesRegistration.registrationGeneration,
            revoked: messagesRevoked.signal,
            main: { admission: owner, model: "synthetic", ordinary: ordinaryTarget },
            ...(includeConversation && {
              reviewedConversation: { chatId: 456, label: "Reviewed chat" },
            }),
            tls: tls.client,
            async assertEnabled(binding) {
              assert.deepEqual(binding, messagesRegistration);
              if (messagesState === "stale") {
                throw new Error("Synthetic registration is stale.");
              }
            },
          },
          ...(withCalendar && {
            calendarReader: {
              id: registration.connectionId,
              generation: registration.registrationGeneration,
              revoked: calendarRevoked.signal,
              tls: tls.client,
              selectedCalendars: reviewedIds.map((reviewedId, i) => ({
                calendarId: reviewedId,
                label: `Reviewed ${i + 1}`,
              })),
              main: { admission: owner, model: "synthetic", ordinary: ordinaryTarget },
              async assertEnabled(binding) {
                assert.deepEqual(binding, registration);
                if (!enabled) {
                  throw new Error("Synthetic registration is stale.");
                }
              },
            },
          }),
        },
      );
    calendarOptions = compose();
    assert.ok(calendarOptions?.localForegroundMessagesReader);
    const send = (
      text = calendarPrompt,
      login = sessionId,
      member: Member = "admin",
      destination = chatId,
    ) =>
      remote(
        `/chats/${destination}/turns`,
        undefined,
        { text, provider: "sparky", model: modelId },
        member,
        login,
      );
    const sendMessages = (login = sessionId, member: Member = "admin", destination = chatId) =>
      send(messagesPrompt, login, member, destination);
    async function proveInstalledSeaglass(
      restart: (privateCopilotOrigin?: string) => Promise<void>,
    ) {
      const baseUrl = "https://api.individual.githubcopilot.com";
      const model = "gpt-6-luna";
      const qualifiedAnswer = "SYNTHETIC_PRIVATE_QUALIFIED_REPLY";
      const previewPlaceholder = "This tool result was available only in the original turn.";
      const readPin = "/private/etc/ai.grogu.personal-reader-runtime.json";
      const paths = {
        ca: "/private/etc/fixture-runtime-ca",
        cert: "/private/etc/fixture-runtime-cert",
        key: "/private/etc/fixture-runtime-key",
      };
      const pin = path.join(directory, "runtime-pin.json");
      const files = new Map([
        [readPin, pin],
        [paths.ca, path.join(directory, "ca.pem")],
        [paths.cert, path.join(directory, "runtime.pem")],
        [paths.key, path.join(directory, "runtime.key")],
      ]);
      for (const [file, fileMode] of [
        [paths.ca, 0o644],
        [paths.cert, 0o644],
        [paths.key, 0o640],
      ] as const) {
        await chmod(files.get(file)!, fileMode);
      }
      const writePin = (fields: object = {}) =>
        writeFile(pin, JSON.stringify({ ...messagesRegistration, tls: paths, ...fields }), {
          mode: 0o644,
        });
      let claimedUid = 0;
      let pinOpens = 0;
      const open = fs.open;
      t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        const [file, ...options] = args;
        const fixturePath = typeof file === "string" ? files.get(file) : undefined;
        if (!fixturePath) {
          return open(...args);
        }
        pinOpens += Number(file === readPin);
        const handle = await open(fixturePath, ...options);
        const fstat = handle.stat.bind(handle);
        t.mock.method(handle, "stat", async () =>
          Object.assign(await fstat(), {
            uid: file === readPin ? claimedUid : 0,
            gid: process.getegid?.(),
          }),
        );
        return handle;
      });
      const lstat = fs.lstat;
      let unsafeParent = false;
      t.mock.method(fs, "lstat", async (file: Parameters<typeof fs.lstat>[0]) => {
        const fixtureAncestor =
          process.platform !== "darwin" && ["/private", "/private/etc"].includes(String(file));
        const info = await lstat(fixtureAncestor ? "/" : file);
        if (unsafeParent && file === "/private/etc") {
          info.mode |= 0o020;
        }
        return info;
      });
      const stage = async (
        enabledFlag?: boolean,
        installed = true,
        modelBaseUrl = canonical.modelBaseUrl,
        privateCopilotOrigin?: string,
      ) => {
        const env = captureEnv(["OPENCLAW_PROTECTED_RELEASE_ENTRY"]);
        try {
          process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY = installed ? "1" : "0";
          return await loadInstalledSeaglass(
            {
              accessIssuer: owner.issuer,
              ownerSubject: owner.subject,
              stateDir,
              localPersonalConnections: enabledFlag,
            },
            admissions,
            assertStateCurrent,
            t.signal,
            modelBaseUrl,
            privateCopilotOrigin,
          );
        } finally {
          env.restore();
        }
      };
      const refuses = () => assert.rejects(stage(true), /current, trusted reader pins/u);
      assert.equal(await stage(), undefined);
      assert.equal(await stage(false), undefined);
      assert.equal(pinOpens, 0);
      await refuses();
      await writePin({ profileId: "obsolete-profile" });
      await refuses();
      await writePin({ tls: { ...paths, key: "/private/etc/../etc/fixture-runtime-key" } });
      await refuses();
      await writePin({ provider: "untrusted" });
      await refuses();
      await writePin();
      await assert.rejects(stage(true, false), /current, trusted reader pins/u);
      unsafeParent = true;
      await refuses();
      unsafeParent = false;
      claimedUid = 501;
      await refuses();
      claimedUid = 0;
      await rm(pin);
      const linkTarget = `${pin}.target`;
      await writeFile(linkTarget, JSON.stringify({ ...messagesRegistration, tls: paths }), {
        mode: 0o644,
      });
      await symlink(linkTarget, pin);
      await refuses();
      await rm(pin);
      await writePin();
      assert.equal(await stage(true, true, "https://model.example/v1"), undefined);
      calendarOptions = await stage(true, true, "https://model.example/v1", baseUrl);
      assert.ok(calendarOptions?.localForegroundMessagesReader);
      const token = "synthetic-seaglass-copilot";
      const requests: string[] = [];
      let callId: string;
      const calledThisTurn = new Set<string>();
      let messagesOffered = false;
      let gmailOffered = false;
      let lastToolOutput = "";
      let qualifiedEndpoint: string | undefined = baseUrl;
      let accountReads = 0;
      let catalogReads = 0;
      let beforeCatalog: (() => Promise<void>) | undefined;
      const realFetch = globalThis.fetch;
      const googleOrigins = new Set([
        "https://oauth2.googleapis.com",
        "https://www.googleapis.com",
      ]);
      let completed = false;
      installFixtureFetch(
        t,
        async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (googleOrigins.has(new URL(url).origin)) {
            return realFetch(input, init);
          }
          const request = new Request(input, init);
          if (
            [entryUrl, runtimeUrl].includes(new URL(request.url).origin) ||
            request.url === `${canonical.modelBaseUrl}/chat/completions`
          ) {
            return realFetch(request);
          }
          assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
          if (request.url === "https://api.github.com/copilot_internal/user") {
            accountReads++;
            return Response.json({ endpoints: { api: qualifiedEndpoint } });
          }
          if (request.url === `${baseUrl}/models`) {
            catalogReads++;
            await beforeCatalog?.();
            return Response.json({
              data: [
                {
                  id: model,
                  name: model,
                  model_picker_enabled: true,
                  vendor: "OpenAI",
                  supported_endpoints: ["/responses"],
                  capabilities: { type: "chat", limits: { max_context_window_tokens: 32_000 } },
                },
              ],
            });
          }
          assert.equal(request.url, `${baseUrl}/responses`);
          const body = await request.text();
          requests.push(body);
          const payload = JSON.parse(body);
          assert.equal(payload.model, model);
          const names = new Set((payload.tools ?? []).map(({ name }: { name: string }) => name));
          messagesOffered = names.has(messagesTool);
          gmailOffered = names.has(gmailTool);
          lastToolOutput = JSON.stringify(
            payload.input.findLast((item: { type: string }) => item.type === "function_call_output")
              ?.output ?? "",
          );
          assert.ok(!names.has(calendarTool));
          const invoke = [messagesTool, gmailTool].find(
            (name) => names.has(name) && !calledThisTurn.has(name),
          );
          if (invoke) {
            calledThisTurn.add(invoke);
          }
          const part = {
            type: "output_text",
            text:
              lastToolOutput.includes("isFromMe") || lastToolOutput.includes(gmailSubject)
                ? qualifiedAnswer
                : "Synthetic Main answer.",
            annotations: [],
          };
          const item = invoke
            ? {
                type: "function_call",
                id: `fc_${invoke}`,
                call_id: `${callId}_${invoke}`,
                name: invoke,
                arguments: "{}",
              }
            : { type: "message", id: "msg_seaglass", role: "assistant", content: [part] };
          const streamEvents = [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: invoke ? { ...item, arguments: "" } : { ...item, content: [] },
            },
            ...(invoke
              ? [
                  {
                    type: "response.function_call_arguments.delta",
                    output_index: 0,
                    item_id: item.id,
                    delta: "{}",
                  },
                ]
              : [
                  {
                    type: "response.content_part.added",
                    output_index: 0,
                    content_index: 0,
                    part: { ...part, text: "" },
                  },
                  {
                    type: "response.output_text.delta",
                    output_index: 0,
                    content_index: 0,
                    delta: part.text,
                  },
                ]),
            { type: "response.output_item.done", output_index: 0, item },
            {
              type: "response.completed",
              response: { id: "resp_seaglass", status: "completed", output: [item] },
            },
          ];
          return new Response(
            streamEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
        async () => {},
        () => completed,
      );
      const held = Promise.withResolvers<string>();
      const deliver = Promise.withResolvers<void>();
      const releaseAttempted = Promise.withResolvers<boolean>();
      const writerEntered = Promise.withResolvers<void>();
      const resumeWriter = Promise.withResolvers<void>();
      t.after(() => {
        deliver.resolve();
        resumeWriter.resolve();
      });
      let holdResult = false;
      fixture.useCanonicalTurns({
        ...canonical.turns,
        async run(turn) {
          if (turn.input.text === "Hold the synthetic Main writer.") {
            writerEntered.resolve();
            await resumeWriter.promise;
          }
          const grant = turn.mainConnectorGrant;
          if (probe === "isolated") {
            assert.ok(grant, "The negative control must supply a real grant.");
            return canonical.turns.run({ ...turn, automationContextAccess: "isolated" });
          }
          if (!holdResult || !grant) {
            return canonical.turns.run(turn);
          }
          return canonical.turns.run({
            ...turn,
            mainConnectorGrant: {
              async forTurn(candidate) {
                const binding = await grant.forTurn(candidate);
                assert.ok(binding);
                return {
                  ...binding,
                  assertReleaseCurrent(name) {
                    try {
                      binding.assertReleaseCurrent(name);
                      releaseAttempted.resolve(true);
                    } catch (error) {
                      releaseAttempted.resolve(false);
                      throw error;
                    }
                  },
                  async read(...args) {
                    const result = await binding.read(...args);
                    assert.equal(result.status, "ok");
                    held.resolve(result.text);
                    await deliver.promise;
                    return result;
                  },
                };
              },
            },
          });
        },
      });
      assert.equal(await fixture.app.qualifyOwnerCopilot(t.signal), "unavailable");
      await restart(baseUrl);
      assert.equal(await fixture.app.qualifyOwnerCopilot(t.signal), "unavailable");
      assert.equal(accountReads, 0, "A missing owner account must not contact the provider.");
      await connectUserModelAccountAsync(
        {
          ownerProfileId: owner.profileId,
          credential: {
            type: "token",
            provider: "github-copilot",
            token: bindGithubCopilotToken(token, "github.com"),
          },
          assertCurrent: owner.assertCurrent,
          requireProtectedStorage: true,
        },
        { context: captureProtectedStateWorkerContext(stateDir) },
      );
      const sendLuna = (login = sessionId, destination = chatId, overrides?: object) => {
        callId = `synthetic_${randomUUID().replaceAll("-", "")}`;
        calledThisTurn.clear();
        return remote(
          `/chats/${destination}/turns`,
          undefined,
          {
            text: messagesPrompt,
            provider: "github-copilot",
            model,
            account: "server",
            requestId: randomUUID(),
            ...overrides,
          },
          "admin",
          login,
          {
            method: "POST",
            headers: {
              // Live clients also negotiate automation chat on Main turns.
              "x-alcove-capabilities": `${capabilities},model-accounts-server-v1,${PROTECTED_MODEL_ACCOUNT_DELEGATION_CAPABILITY},automations-chat-v1`,
            },
          },
        );
      };
      const settings = (
        update?: object,
        {
          member = "admin",
          login = sessionId,
          headers = {},
        }: {
          member?: Member;
          login?: string;
          headers?: Record<string, string>;
        } = {},
      ) =>
        remote(update ? "/account/personal-connections" : "/me", undefined, update, member, login, {
          method: update ? "PUT" : "GET",
          headers: { "x-alcove-capabilities": settingsCapability, ...headers },
        });
      const setConsent = (allow: boolean) => settings({ enabled: allow });
      const offBeforeMark = { enabled: false, mainPrivacyConfirmationRequired: true };
      const settingsOn = { enabled: true, mainPrivacyConfirmationRequired: false };
      const offAfterMark = { enabled: false, mainPrivacyConfirmationRequired: false };
      const expectSettings = async (response: Response, expected: typeof settingsOn) => {
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.has(kindDisclosureHeader), false);
        assert.equal(response.headers.has(proxyDisclosureHeader), false);
        assert.deepEqual(await ok(response), expected);
      };
      const expectSettingsError = async (response: Response, status: number, code: string) => {
        assert.equal(response.status, status);
        const { error } = await response.json();
        assert.equal(error.code, code);
        return error;
      };
      const { id: admissionId, profileId, issuer, subject, revision } = owner;
      const confirm = { enabled: true, confirmMainPrivate: true };
      if (installedOrdinary) {
        assert.ok(connectGmail);
        await connectGmail(baseUrl);
        await expectSettings(await settings(confirm), settingsOn);
        await proveInstalledOrdinaryConnectors();
        completed = true;
        return;
      }
      const readConsent = (lifecycleRevision = mainLifecycleRevision) =>
        runProtectedSharing(
          stateDir,
          "protectedSharing.readMainMessagesConsent",
          {
            ...target,
            owner: { id: admissionId, profileId, issuer, subject, revision },
            lifecycleRevision,
          },
          owner.assertCurrent,
        );
      assert.equal(await marker(), false);
      assert.equal(await readConsent(), undefined);
      assert.deepEqual(
        (await ok(await settings())).capabilities.personalConnectionsSettings,
        offBeforeMark,
      );
      assert.equal(catalogReads, 0, "Discovery must not contact the provider.");
      assert.equal(launches, 0, "Discovery must not launch the reader.");
      legacySettingsEntry = true;
      try {
        await expectSettingsError(
          await settings(confirm, { headers: { [kindDisclosureHeader]: "settings-fence-v1" } }),
          503,
          "unavailable",
        );
        assert.equal(
          (await ok(await settings())).capabilities.personalConnectionsSettings,
          undefined,
        );
        assert.equal(await marker(), false);
        assert.equal(await readConsent(), undefined);
        assert.equal(catalogReads, 0);
      } finally {
        legacySettingsEntry = false;
      }
      await expectSettingsError(
        await settings(confirm, { member: "owner", login: "c".repeat(64) }),
        404,
        "not_found",
      );
      await expectSettingsError(
        await settings(confirm, { headers: { "x-alcove-capabilities": capabilities } }),
        404,
        "not_found",
      );
      await expectSettingsError(
        await settings(confirm, { headers: { "x-grogu-profile": id("owner") } }),
        403,
        "profile_mismatch",
      );
      await expectSettingsError(await settings({ enabled: false, chatId }), 400, "invalid_request");
      await expectSettingsError(
        await settings(confirm, { login: "b".repeat(64) }),
        503,
        "unavailable",
      );
      await expectSettingsError(await setConsent(true), 409, "main_privacy_confirmation_required");

      const qualify = () => fixture.app.qualifyOwnerCopilot(t.signal);
      const beforeQualification = { accountReads, catalogReads, pinOpens };
      for (const name of ["HTTPS_PROXY", "OPENCLAW_DEBUG_PROXY_ENABLED"]) {
        const env = captureEnv([name]);
        try {
          process.env[name] = name === "HTTPS_PROXY" ? "https://proxy.invalid" : "1";
          assert.equal(await qualify(), "unavailable");
          assert.deepEqual({ accountReads, catalogReads, pinOpens }, beforeQualification);
        } finally {
          env.restore();
        }
      }
      qualifiedEndpoint = "https://api.business.githubcopilot.com";
      assert.equal(await qualify(), "unavailable");
      assert.equal(catalogReads, beforeQualification.catalogReads);
      qualifiedEndpoint = baseUrl;
      messagesState = "stale";
      try {
        assert.equal(await qualify(), "qualified");
      } finally {
        messagesState = "ready";
      }
      const setAdmissionRevision = (value: number) =>
        fixtureSql((db) => {
          db.prepare("UPDATE protected_admissions SET revision = ? WHERE id = ?").run(
            value,
            admissionId,
          );
        });
      beforeCatalog = async () => setAdmissionRevision(revision + 1);
      try {
        assert.equal(await qualify(), "unavailable");
      } finally {
        beforeCatalog = undefined;
        setAdmissionRevision(revision);
      }
      assert.deepEqual(
        [accountReads, catalogReads, pinOpens],
        [
          beforeQualification.accountReads + 3,
          beforeQualification.catalogReads + 2,
          beforeQualification.pinOpens,
        ],
      );
      assert.deepEqual([launches, requests.length], [0, 0]);
      assert.equal(await marker(), false);
      assert.equal(await readConsent(), undefined);

      const writing = expectTurn(
        await remote(`/chats/${chatId}/turns`, undefined, {
          text: "Hold the synthetic Main writer.",
          provider: "sparky",
          model: modelId,
        }),
      );
      try {
        await Promise.race([
          writerEntered.promise,
          writing.then(() => assert.fail("The real Main writer did not reach its hold.")),
        ]);
        const catalogBeforeBusy = catalogReads;
        await expectSettingsError(await settings(confirm), 409, "busy");
        assert.equal(
          catalogReads,
          catalogBeforeBusy,
          "Busy must refuse before provider qualification.",
        );
      } finally {
        resumeWriter.resolve();
        await writing;
      }

      const heldExport = await remote("/export", "export");
      assert.equal(heldExport.status, 200);
      let sharedError: unknown;
      try {
        sharedError = await expectSettingsError(await settings(confirm), 409, "chat_shared");
      } finally {
        finishExport.resolve();
        await heldExport.text();
        await exportSettled.promise;
      }
      const { chat: shareFixture } = await ok(
        await call("owner", "/chats", { method: "POST", body: { title: "Synthetic share" } }),
      );
      await ok(await call("owner", `/chats/${shareFixture.id}/share`, { method: "POST" }));
      // Current HTTP cannot share Main; exercise both legacy rows through the actual Settings PUT.
      for (const [table, sharingKey] of [
        ["protected_chat_shares", randomBytes(32).toString("base64url")],
        ["protected_chat_share_grants", id("recipient")],
      ] as const) {
        fixtureSql((db) => {
          db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?)`).run(
            profileId,
            chatId,
            sharingKey,
            Date.now(),
          );
        });
        try {
          assert.deepEqual(
            await expectSettingsError(await settings(confirm), 409, "chat_shared"),
            sharedError,
          );
        } finally {
          fixtureSql((db) => {
            db.prepare(`DELETE FROM ${table} WHERE owner_profile_id = ? AND chat_id = ?`).run(
              profileId,
              chatId,
            );
          });
        }
      }

      qualifiedEndpoint = undefined;
      await expectSettingsError(await settings(confirm), 503, "unavailable");
      qualifiedEndpoint = baseUrl;
      const catalogEntered = Promise.withResolvers<void>();
      const resumeCatalog = Promise.withResolvers<void>();
      beforeCatalog = async () => {
        catalogEntered.resolve();
        await resumeCatalog.promise;
      };
      const losesReader = settings(confirm);
      try {
        await Promise.race([
          catalogEntered.promise,
          losesReader.then(() => assert.fail("Live qualification did not reach the catalog.")),
        ]);
        const refusedTurn = await remote(`/chats/${chatId}/turns`, undefined, {
          text: "Main admission is closed during qualification.",
          provider: "sparky",
          model: modelId,
        });
        assert.equal(refusedTurn.status, 503);
        messagesState = "stale";
      } finally {
        beforeCatalog = undefined;
        resumeCatalog.resolve();
      }
      await expectSettingsError(await losesReader, 503, "unavailable");
      messagesState = "ready";
      let commitRefused = false;
      await assert.rejects(
        runOpenClawStateWorkerOperation(
          captureProtectedStateWorkerContext(stateDir),
          (worker) =>
            worker.execute({
              type: "protectedSharing.markExistingChatPrivate",
              input: {
                ...target,
                owner: { id: admissionId, profileId, issuer, subject, revision },
                lifecycleRevision: mainLifecycleRevision,
                enableMainMessages: true,
                confirmMainPrivate: true,
              },
            }),
          {
            createAdmission: () => ({
              nativeLocations: [databasePath],
              admission: createSqliteWorkerOperationAdmission(
                ({ stage: admissionStage }, grant) => {
                  if (admissionStage === "commit") {
                    commitRefused = true;
                    throw new Error("Synthetic consent commit refusal.");
                  }
                  assert.ok(grant());
                },
              ),
            }),
          },
        ),
        /Synthetic consent commit refusal/u,
      );
      assert.ok(commitRefused);
      assert.equal(await marker(), false);
      assert.equal(await readConsent(), undefined);
      fixtureSql((db) => {
        assert.equal(
          db.prepare("SELECT COUNT(*) AS count FROM protected_main_messages_consent").get()?.count,
          0,
        );
      });
      assert.equal(launches, 0);
      const firstWrite = holdNextNativeReply(
        t,
        (operation) =>
          operation.type === "protectedSharing.markExistingChatPrivate" &&
          isRecord(operation.input) &&
          operation.input.enableMainMessages === true,
      );
      const enabling = settings(confirm).then((response) => expectSettings(response, settingsOn));
      const resumeEnable = await Promise.race([
        firstWrite,
        enabling.then(() => assert.fail("The first consent commit receipt was not held.")),
      ]);
      try {
        fixtureSql((db) => {
          assert.equal(
            db
              .prepare(`SELECT consent.enabled FROM protected_main_messages_consent AS consent
                        JOIN protected_owner_private_chats AS marker USING (owner_profile_id, chat_id)
                        WHERE consent.owner_profile_id = ? AND consent.chat_id = ?`)
              .get(owner.profileId, chatId)?.enabled,
            1,
          );
        });
      } finally {
        resumeEnable();
        await enabling;
      }
      const originalGeneration = await readConsent();
      assert.ok(originalGeneration);
      assert.equal(await marker(), true);
      assert.equal(await readConsent(randomUUID()), undefined);
      messagesActions.length = 0;
      await expectTurn(await sendLuna("b".repeat(64)));
      assert.equal(messagesOffered, false);
      assert.deepEqual(messagesActions, []);
      assert.equal(
        (
          await remote("/personal-connections/status", undefined, undefined, "admin", sessionId, {
            method: "GET",
            headers: {
              "x-alcove-capabilities": PROTECTED_PERSONAL_CONNECTIONS_STATUS_V2_CAPABILITY,
            },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await remote("/personal-connections/recent-messages", undefined, {}, "admin", sessionId, {
            method: "POST",
            headers: { "x-alcove-capabilities": PROTECTED_FOREGROUND_RECENT_MESSAGES_CAPABILITY },
          })
        ).status,
        404,
      );
      assert.deepEqual(messagesActions, []);

      messagesState = "stale";
      await expectTurn(await sendLuna());
      assert.equal(messagesOffered, false);
      assert.deepEqual(messagesActions, ["status"]);
      messagesState = "ready";
      holdResult = true;
      const beforeHeld = requests.length;
      const heldTurn = expectTurn(await sendLuna());
      try {
        const result = await Promise.race([
          held.promise,
          heldTurn.then(() => assert.fail("The tool result was not held before delivery.")),
        ]);
        assert.match(result, /isFromMe/u);
        assert.deepEqual([launches, retirements], [1, 1]);
        const replyHeld = holdNextNativeReply(
          t,
          (operation) => operation.type === "protectedSharing.disableMainMessagesConsent",
        );
        messagesState = "stale";
        qualifiedEndpoint = undefined;
        legacySettingsEntry = true;
        const catalogBeforeOff = catalogReads;
        assert.deepEqual(
          (await ok(await settings())).capabilities.personalConnectionsSettings,
          settingsOn,
        );
        const disabling = setConsent(false).then((response) =>
          expectSettings(response, offAfterMark),
        );
        const resumeReply = await Promise.race([
          replyHeld,
          disabling.then(() => assert.fail("The Off commit receipt was not held.")),
        ]);
        try {
          fixtureSql((db) => {
            assert.equal(
              db.prepare("SELECT enabled FROM protected_main_messages_consent").get()?.enabled,
              0,
            );
          });
          assert.equal(requests.length, beforeHeld + 1);
          deliver.resolve();
          assert.equal(
            await Promise.race([
              releaseAttempted.promise,
              heldTurn.then(() => assert.fail("The tool did not reach its final release check.")),
            ]),
            false,
          );
        } finally {
          resumeReply();
          await disabling;
        }
        await heldTurn;
        assert.equal(
          catalogReads,
          catalogBeforeOff,
          "Discovery and Off must not qualify the model.",
        );
        assert.equal(requests.length, beforeHeld + 2);
        assert.doesNotMatch(requests.at(-1)!, /isFromMe/u);
        assert.equal(await readConsent(), undefined);
        assert.equal(await marker(), true);
      } finally {
        deliver.resolve();
        legacySettingsEntry = false;
      }
      holdResult = false;
      messagesState = "ready";
      qualifiedEndpoint = baseUrl;
      await restart(baseUrl);
      const beforeOffReplay = messagesActions.length;
      await expectTurn(await sendLuna());
      assert.equal(messagesOffered, false);
      assert.doesNotMatch(requests.at(-1)!, /isFromMe/u);
      assert.equal(messagesActions.length, beforeOffReplay);
      await expectSettings(await setConsent(true), settingsOn);
      const replacementGeneration = await readConsent();
      assert.ok(replacementGeneration);
      assert.notEqual(replacementGeneration, originalGeneration);
      await expectTurn(await sendLuna());
      assert.match(lastToolOutput, /isFromMe/u);
      assert.doesNotMatch(lastToolOutput, /sender|message_id|chat_id|has_attachment/u);
      assert.deepEqual([launches, retirements], [2, 2]);
      assert.equal(
        await readFile(path.join(messagesDir, "provider-starts"), "utf8"),
        "start\nstart\n",
      );
      const saved = JSON.stringify(
        await loadTranscriptEvents({ ...chats.scope(owner, chatId), sessionId: chatId }),
      );
      assert.ok(saved.includes(previewPlaceholder), "Native history must retain the placeholder.");
      assert.ok(saved.includes(qualifiedAnswer), "Native history must retain the qualified reply.");
      assert.doesNotMatch(saved, /isFromMe/u);

      await expectSettings(await setConsent(false), offAfterMark);
      await restart(baseUrl);
      const assertSafeReplay = () => {
        const replay = requests.at(-1)!;
        assert.equal(messagesOffered, false);
        assert.ok(replay.includes(previewPlaceholder));
        assert.ok(replay.includes(qualifiedAnswer));
        assert.doesNotMatch(replay, /isFromMe/u);
      };
      await expectTurn(await sendLuna());
      assertSafeReplay();

      await writePin({ registrationGeneration: "rotated" });
      await expectSettingsError(await setConsent(true), 503, "unavailable");
      assert.equal(await readConsent(), undefined);
      await expectTurn(await sendLuna());
      assert.deepEqual([launches, retirements], [2, 2]);
      assertSafeReplay();
      completed = true;
      return;

      async function proveInstalledOrdinaryConnectors() {
        const privateChat = await chats.create(
          owner,
          "Synthetic private ordinary chat",
          undefined,
          undefined,
          undefined,
          undefined,
          "owner-private",
        );
        const { lifecycleRevision } = await chats.readEntry(owner, privateChat.id);
        assert.ok(lifecycleRevision);
        ordinaryTarget = { chatId: privateChat.id, lifecycleRevision };
        const { chat: ordinary } = await ok(
          await remote("/chats", undefined, { title: "Synthetic shareable ordinary chat" }),
        );
        const { share } = await ok(await remote(`/chats/${ordinary.id}/share`, undefined, {}));
        await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
        const route = `/chats/${privateChat.id}`;
        const modelBefore = requests.length;
        const operationsBefore = [launches, gmailCalls.length] as const;
        assert.equal((await sendLuna(sessionId, privateChat.id, { model: "other" })).status, 403);
        assert.equal(
          (await sendLuna(sessionId, privateChat.id, { accountGrantId: randomUUID() })).status,
          403,
        );
        const foreignTurn = await remote(
          `${route}/turns`,
          undefined,
          { text: messagesPrompt, provider: "sparky", model: modelId },
          "recipient",
        );
        assert.equal(foreignTurn.status, 404);
        fixtureSql((db) => {
          db.prepare("INSERT INTO protected_chat_share_grants VALUES (?, ?, ?, ?)").run(
            profileId,
            privateChat.id,
            id("recipient"),
            Date.now(),
          );
        });
        try {
          assert.equal((await sendLuna(sessionId, privateChat.id)).status, 403);
        } finally {
          fixtureSql((db) => {
            db.prepare(
              "DELETE FROM protected_chat_share_grants WHERE owner_profile_id = ? AND chat_id = ?",
            ).run(profileId, privateChat.id);
          });
        }
        assert.equal(requests.length, modelBefore);
        probe = "isolated";
        try {
          const isolated = await sendLuna(sessionId, privateChat.id);
          assert.equal(isolated.status, 200);
          assert.match(await isolated.text(), /"code":"operation_failed"/u);
        } finally {
          probe = "ordinary";
        }
        assert.equal(requests.length, modelBefore);
        assert.deepEqual([launches, gmailCalls.length], operationsBefore);
        const beforeOrdinary = requests.length;
        await expectTurn(await sendLuna(sessionId, privateChat.id));
        assert.deepEqual([messagesOffered, gmailOffered], [true, true]);
        const operationsAfter = [operationsBefore[0] + 1, operationsBefore[1] + 1];
        assert.deepEqual([launches, gmailCalls.length], operationsAfter);
        assert.ok(requests.slice(beforeOrdinary).some((request) => request.includes("isFromMe")));
        assert.match(requests.at(-1)!, new RegExp(gmailSubject, "u"));
        assert.doesNotMatch(requests.at(-1)!, new RegExp(rawGmail, "u"));
        const ownerView = await ok(await remote(route));
        const response = ownerView.chat.messages.at(-1);
        assert.equal(response.text, qualifiedAnswer);
        const savedOrdinary = JSON.stringify(
          await loadTranscriptEvents({
            ...chats.scope(owner, privateChat.id),
            sessionId: privateChat.id,
          }),
        );
        assert.ok(savedOrdinary.includes(previewPlaceholder));
        assert.doesNotMatch(savedOrdinary, /isFromMe|SYNTHETIC_GMAIL_CANARY/u);

        await expectTurn(
          await remote(`/chats/${ordinary.id}/turns`, undefined, {
            text: ordinaryPrompt,
            provider: "sparky",
            model: modelId,
          }),
        );
        assertNoConnectorTools();
        assert.deepEqual([launches, gmailCalls.length], operationsAfter);
        assert.equal((await remote(`${route}/share`, undefined, {})).status, 403);
        assert.equal(
          (await call("recipient", `/shared/chats/${id("admin")}/${privateChat.id}`)).status,
          404,
        );
        assert.equal(
          (
            await call(
              "admin",
              `${route}/responses/${response.id}/reports`,
              {
                method: "POST",
                body: {
                  submissionId: randomUUID(),
                  category: "wrong",
                  description: qualifiedAnswer,
                  includeEvidence: true,
                },
              },
              "feedback-v1, report-chat-v1",
            )
          ).status,
          404,
        );
        const exported = await (await remote("/export")).text();
        assert.ok(exported.includes(ordinary.id));
        assert.ok(!exported.includes(privateChat.id) && !exported.includes(qualifiedAnswer));
        await ok(await call("recipient", `/shared/chats/${id("admin")}/${ordinary.id}`));
        await assertPrivateDiagnostics();
      }
    }
    const proveCalendar = async (connect: () => Promise<void>) => {
      assert.equal(await marker(), true);
      await expectTurn(await sendMessages("b".repeat(64)));
      assertNoConnectorTools();
      const { chatId: otherMemberMain } = await ok(
        await call("owner", "/conversations/main", {}, capabilities),
      );
      const copiedLogin = await sendMessages(sessionId, "owner", otherMemberMain);
      assert.equal(copiedLogin.status, 401, await copiedLogin.text());
      await expectTurn(await sendMessages("c".repeat(64), "owner", otherMemberMain));
      assertNoConnectorTools();
      await expectTurn(await send(ordinaryPrompt));
      assert.deepEqual(offered.at(-1), [calendarTool, messagesTool]);
      probe = "invalid-args";
      await expectTurn(await send());
      assert.match(toolResults.at(-1)!, /Validation failed for tool \\"calendar_list_events\\"/u);
      assert.equal(grants.size, 0);
      assert.equal(providerReads, 0);

      probe = "ordinary";
      await connect();
      const gmailAttemptsBefore = gmailTransportAttempts;
      earliest = Date.now();
      const response = await send();
      assert.equal(response.status, 200);
      const stream = await response.text();
      assert.match(stream, /"type":"done"/u, JSON.stringify(canonical.errors));
      assert.match(
        stream,
        /I found an appointment: SYNTHETIC_CALENDAR_CANARY/u,
        JSON.stringify({
          readerTrace,
          providerReads,
          grants: grants.size,
          result: toolResults.at(-1),
        }),
      );
      assert.deepEqual(
        offered.at(-1)?.toSorted(),
        [calendarTool, gmailTool, messagesTool].toSorted(),
      );
      assert.equal(providerReads, 1);
      assert.equal(active, undefined);
      assert.match(toolResults.at(-1)!, /SYNTHETIC_CALENDAR_CANARY/u);
      assert.doesNotMatch(toolResults.at(-1)!, /RAW_CALENDAR_CANARY|fixture-first-calendar/u);

      enabled = false;
      await expectTurn(await send());
      assert.match(toolResults.at(-1)!, /read was not released/u);
      assert.equal(grants.size, 2);
      assert.equal(providerReads, 1);
      enabled = true;
      revoking = true;
      await expectTurn(await send());
      assert.equal(providerReads, 2);
      assert.match(toolResults.at(-1)!, /read was not released/u);
      assert.doesNotMatch(toolResults.at(-1)!, /SYNTHETIC_CALENDAR_CANARY/u);
      await expectTurn(await send());
      assert.deepEqual(offered.at(-1)?.toSorted(), [gmailTool, messagesTool].toSorted());
      assert.equal(providerReads, 2);
      assert.equal(gmailTransportAttempts, gmailAttemptsBefore);
    };
    const proveMessages = async () => {
      assert.equal(launches, 0, "Ineligible turns and ignored offers must not start Seaglass.");
      probe = "invalid-args";
      await expectTurn(await sendMessages());
      assert.match(toolResults.at(-1)!, /Validation failed for tool \\"recent_messages\\"/u);
      probe = "ordinary";
      messagesState = "stale";
      await expectTurn(await sendMessages());
      assert.match(toolResults.at(-1)!, /read was not released/u);
      assert.equal(launches, 0);

      messagesState = "ready";
      const settings = (suffix: string, method: "GET" | "POST", body?: object) =>
        remote(
          `/personal-connections/messages-conversation${suffix}`,
          undefined,
          body,
          "admin",
          sessionId,
          {
            method,
            headers: {
              "x-alcove-capabilities": PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_CAPABILITY,
            },
          },
        );
      const { choices } = await ok(await settings("/choices", "GET"));
      assert.equal(choices.length, 1);
      assert.equal(choices[0].label, "Reviewed chat");
      const selection = { choiceId: choices[0].choiceId };
      assert.equal(launches, 0, "Reviewed choices must not launch the reader.");
      holdRetirement = true;
      earliest = Date.now();
      const beforeResults = toolResults.length;
      const turn = sendMessages().then(async (response) => {
        assert.equal(response.status, 200);
        return response.text();
      });
      try {
        await Promise.race([
          retirementEntered.promise,
          turn.then((text) => assert.fail(`Main did not reach retirement: ${text}`)),
        ]);
        assert.equal(toolResults.length, beforeResults);
        const busy = await settings("", "POST", selection);
        assert.equal(busy.status, 403, await busy.text());
        assert.equal(launches, 1, "Settings cannot launch while Main retirement is unsettled.");
      } finally {
        holdRetirement = false;
        allowRetirement.resolve();
      }
      assert.match(await turn, /"type":"done"/u, JSON.stringify(canonical.errors));
      assert.equal(retirements, 1);
      const nativeRequest = JSON.parse(
        await readFile(path.join(messagesDir, "calendar-calls"), "utf8"),
      );
      const { before_ts } = nativeRequest.arguments;
      assert.ok(Number.isInteger(before_ts));
      assert.ok(before_ts >= Math.floor(earliest / 1000));
      assert.ok(before_ts <= Math.floor(Date.now() / 1000));
      assert.deepEqual(nativeRequest, {
        name: "recent_messages",
        arguments: {
          since_ts: before_ts - 86_400,
          before_ts,
          limit: 10,
          offset: 0,
          include_text: false,
        },
      });
      const payload = JSON.stringify({
        messages: [{ ts: before_ts - 1, isFromMe: false }],
        hasMore: false,
      });
      const result = toolResults.at(-1);
      assert.ok(result);
      assert.ok(JSON.parse(JSON.parse(result)[0].content).result.includes(payload), result);
      assert.doesNotMatch(toolResults.at(-1)!, /sender|message_id|chat_id|has_attachment/u);

      const proposal = await ok(await settings("", "POST", selection), 201);
      assert.equal(launches, 1, "Settings must wait for explicit approval.");
      const approved = await settings("/approval", "POST", {
        id: proposal.id,
        decision: "allow_once",
      });
      assert.equal(approved.status, 200);
      assert.deepEqual(await approved.json(), { messages: [{ ts: 1, isFromMe: false }] });
      assert.deepEqual(
        JSON.parse(await readFile(path.join(messagesDir, "calendar-calls"), "utf8")),
        {
          name: "get_conversation",
          arguments: { chat_id: 456, limit: 10 },
        },
      );
      assert.equal(retirements, 2);

      messagesState = "unknown-retirement";
      await expectTurn(await sendMessages());
      assert.equal(retirements, 3);
      assert.match(toolResults.at(-1)!, /read was not released/u);
      assert.doesNotMatch(toolResults.at(-1)!, /isFromMe/u);
      await expectTurn(await sendMessages());
      assertNoConnectorTools();
      assert.equal(launches, 3);
      // Only a new fixture host, after settling its old fake worker, gets a fresh slot.
      messagesRevoked = new AbortController();
      messagesRegistration.registrationGeneration = "replacement-generation";
      calendarOptions = compose(false);
    };
    const proveMessagesRevocation = async () => {
      messagesState = "revoke-at-retirement";
      await expectTurn(await sendMessages());
      assert.equal(retirements, 4);
      assert.equal(
        await readFile(path.join(messagesDir, "provider-starts"), "utf8"),
        "start\n".repeat(4),
      );
      assert.match(toolResults.at(-1)!, /read was not released/u);
      assert.doesNotMatch(toolResults.at(-1)!, /isFromMe/u);
      await expectTurn(await sendMessages());
      assertNoConnectorTools();
      assert.equal(launches, 4);
    };
    const proveOrdinaryConnectors = async (selection: NonNullable<typeof ordinaryTarget>) => {
      const { chatId: ordinaryId } = selection;
      const route = `/chats/${ordinaryId}`;
      const turn = (text = ordinaryPrompt, login = sessionId, destination = ordinaryId) =>
        send(text, login, "admin", destination);
      const markOrdinary = (selected = selection) =>
        bound.markExistingOrdinaryChatPrivate(owner, selected, t.signal);
      await ok(await remote(`${route}/share`, undefined, {}));
      await assert.rejects(markOrdinary(), shared);
      await expectTurn(await turn());
      assertNoConnectorTools();
      assert.equal(await marker(), false);
      await ok(
        await remote(`${route}/share`, undefined, undefined, "admin", undefined, {
          method: "DELETE",
        }),
        204,
      );
      await markOrdinary();
      assert.equal(await marker(), true);

      const orphanRecipient = id("owner");
      fixtureSql((db) => {
        db.prepare("INSERT INTO protected_chat_share_grants VALUES (?, ?, ?, ?)").run(
          owner.profileId,
          ordinaryId,
          orphanRecipient,
          Date.now(),
        );
      });
      await expectTurn(await turn());
      assertNoConnectorTools();
      fixtureSql((db) => {
        db.prepare(
          "DELETE FROM protected_chat_share_grants WHERE owner_profile_id = ? AND chat_id = ? AND recipient_profile_id = ?",
        ).run(owner.profileId, ordinaryId, orphanRecipient);
      });
      await expectTurn(await turn(messagesPrompt, "b".repeat(64)));
      assertNoConnectorTools();
      const { chat: other } = await ok(
        await remote("/chats", undefined, { title: "Other ordinary" }),
      );
      const { lifecycleRevision } = await chats.readEntry(owner, other.id);
      assert.ok(lifecycleRevision);
      await markOrdinary({ chatId: other.id, lifecycleRevision });
      await expectTurn(await turn(messagesPrompt, sessionId, other.id));
      assertNoConnectorTools();
      const { chat: memberChat } = await ok(
        await remote("/chats", undefined, { title: "Member ordinary" }, "owner"),
      );
      assert.equal((await sendMessages(sessionId, "owner", memberChat.id)).status, 401);

      await expectTurn(await turn());
      assert.deepEqual(offered.at(-1)?.toSorted(), [...connectorNames].toSorted());
      assert.deepEqual([gmailTransportAttempts, providerReads, launches], [0, 0, 0]);

      assert.match(await (await turn(inboxPrompt)).text(), /I found a matching inbox thread/u);
      assert.match(toolResults.at(-1)!, /SYNTHETIC_GMAIL_CANARY/u);
      assert.doesNotMatch(toolResults.at(-1)!, /RAW_GMAIL_CANARY|synthetic-thread/u);
      earliest = Date.now();
      assert.match(await (await turn(calendarPrompt)).text(), /I found an appointment/u);
      assert.match(toolResults.at(-1)!, /SYNTHETIC_CALENDAR_CANARY/u);
      assert.doesNotMatch(toolResults.at(-1)!, /RAW_CALENDAR_CANARY|fixture-first-calendar/u);
      // The fake Calendar endpoint reserves the fixed listener port until disposed.
      // The sealed Messages worker needs that same port after Calendar has retired.
      await reader?.[Symbol.asyncDispose]();
      reader = undefined;
      await expectTurn(await turn(messagesPrompt));
      assert.match(toolResults.at(-1)!, /isFromMe/u);
      assert.doesNotMatch(toolResults.at(-1)!, /sender|message_id|chat_id|has_attachment/u);
      assert.deepEqual(
        [gmailTransportAttempts, providerReads, launches, retirements],
        [1, 1, 1, 1],
      );

      messagesState = "revoke-at-retirement";
      await expectTurn(await turn(messagesPrompt));
      assert.match(toolResults.at(-1)!, /read was not released/u);
      assert.doesNotMatch(toolResults.at(-1)!, /isFromMe/u);
      await expectTurn(await turn(messagesPrompt));
      assert.deepEqual(offered.at(-1)?.toSorted(), [calendarTool, gmailTool].toSorted());
      assert.deepEqual([launches, retirements], [2, 2]);
    };
    return {
      proveCalendar,
      sendMessages,
      proveMessages,
      proveMessagesRevocation,
      proveOrdinaryConnectors,
      proveInstalledSeaglass,
    };
  }

  async function proveGmail(
    reconnect: () => Promise<void>,
    restart: () => Promise<void>,
    proveCalendar: (connect: () => Promise<void>) => Promise<void>,
  ) {
    await expectTurn(await sendGmailTurn());
    assertNoConnectorTools();
    assert.deepEqual(gmailCalls, []);
    await mark();
    assert.equal(await marker(), true);
    const nonOwnerMain = (await ok(await call("owner", "/conversations/main", {}, capabilities)))
      .chatId;
    await expectTurn(await sendGmailTurn("owner", nonOwnerMain));
    assertNoConnectorTools();
    assert.deepEqual(gmailCalls, []);
    hostCalls.length = 0;

    await expectTurn(await sendConnectorTurn("admin", chatId, false));
    assert.deepEqual(offered.at(-1), [gmailTool]);
    assert.equal(gmailTransportAttempts, 0, "Offering Gmail must not dispatch the read.");

    probe = "invalid-args";
    await expectTurn(await sendGmailTurn());
    assert.deepEqual(offered.at(-1), [gmailTool]);
    assert.equal(gmailTransportAttempts, 0, "Model-supplied arguments must not reach Gmail.");

    probe = "ordinary";
    scriptsEnabled = true;
    localScriptsSupported = true;
    const response = await sendGmailTurn();
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.match(stream, /"type":"done"/u, JSON.stringify(canonical.errors));
    assert.match(stream, /I found a matching inbox thread/u);
    assert.deepEqual(
      offered.at(-1)?.toSorted(),
      [gmailTool, ...SCRIPT_TOOL_NAMES.filter((name) => name !== "script_publish")].toSorted(),
    );
    assert.deepEqual(hostCalls, ["private-script-session", "private-script-execute"]);
    scriptsEnabled = false;
    assert.equal(
      gmailCalls.length,
      1,
      JSON.stringify({
        gmailTransportAttempts,
        result: toolResults.at(-1),
        errors: canonical.errors,
      }),
    );
    assert.match(toolResults.at(-1)!, /SYNTHETIC_GMAIL_CANARY/u);
    assert.doesNotMatch(
      toolResults.at(-1)!,
      /RAW_GMAIL_CANARY|synthetic-thread|synthetic-message/u,
    );
    probe = "isolated";
    await expectTurn(await sendGmailTurn());
    assertNoConnectorTools();
    assert.equal(gmailTransportAttempts, 1);
    probe = "ordinary";

    const disconnectGmail = async () => {
      await ok(
        await call(
          "admin",
          gmailConnectionRoute,
          {
            method: "DELETE",
          },
          PROTECTED_OWNER_GMAIL_CONNECTION_CAPABILITY,
        ),
      );
    };
    let replaced = false;
    afterMainGrant = async () => {
      await disconnectGmail();
      await reconnect();
      replaced = true;
    };
    const beforeStaleCredential = canonical.requests.length;
    try {
      assert.match(await (await sendGmailTurn()).text(), /"type":"error"/u);
    } finally {
      afterMainGrant = undefined;
    }
    assert.ok(replaced, "The Gmail credential changed after grant admission.");
    assert.equal(canonical.requests.length, beforeStaleCredential);
    assert.equal(gmailCalls.length, 1, "A new credential must not stand in for the approved one.");

    const googleEntered = createDeferredCore();
    const googleResume = createDeferredCore();
    t.signal.addEventListener("abort", () => googleResume.resolve(), { once: true });
    const directReply = googleReply;
    googleReply = async () => {
      googleEntered.resolve();
      await googleResume.promise;
      return directReply();
    };
    const revokedGmail = await sendGmailTurn();
    try {
      await Promise.race([
        googleEntered.promise,
        revokedGmail
          .clone()
          .text()
          .then((text) => assert.fail(`Gmail call did not start: ${text}`)),
      ]);
      await disconnectGmail();
    } finally {
      googleResume.resolve();
    }
    await expectTurn(revokedGmail);
    assert.equal(gmailCalls.length, 2);
    assert.match(toolResults.at(-1)!, /read was not released/u);
    assert.doesNotMatch(toolResults.at(-1)!, /SYNTHETIC_GMAIL_CANARY/u);

    await expectTurn(await sendGmailTurn());
    assertNoConnectorTools();
    assert.equal(gmailTransportAttempts, 2);

    await proveCalendar(reconnect);
    await restart();
    const settings = await ok(
      await call(
        "admin",
        "/personal-connections/status",
        {},
        `${PROTECTED_PERSONAL_CONNECTIONS_STATUS_V2_CAPABILITY},${PROTECTED_OWNER_GMAIL_CONNECTION_CAPABILITY}`,
      ),
    );
    assert.ok(
      settings.connections.some(
        (row: { kind: string; state: string }) => row.kind === "gmail" && row.state === "connected",
      ),
    );
    await expectTurn(await sendGmailTurn());
    assertNoConnectorTools();
    assert.equal(gmailTransportAttempts, 2, "Stored credentials cannot reopen Main after restart.");
  }

  async function assertPrivateDiagnostics() {
    await fixture.stop();
    await Promise.all([flushLogger(), waitForDiagnosticEventsDrained()]);
    const trace = await readFile(cacheTrace, "utf8");
    const log = await readFile(runtimeLog, "utf8");
    const captured = diagnostics.join("\n");
    assert.ok(trace.includes(ordinaryPrompt), "Ordinary prompts must still reach the cache trace.");
    assert.ok(
      log.includes("[completions] tools count="),
      "Ordinary transport debug must still log.",
    );
    if (!gmailStore && mode !== "messages-reader") {
      assert.ok(
        captured.includes(ordinaryPrompt) && captured.includes(ordinaryReply),
        "Ordinary model requests and responses must still reach trusted diagnostic subscribers.",
      );
    }
    for (const [sink, content] of [
      ["cache trace", trace],
      ["runtime log", log],
      ["trusted diagnostic stream", captured],
    ] as const) {
      assert.ok(
        !/SYNTHETIC_PRIVATE_|SYNTHETIC_(?:GMAIL|CALENDAR)_CANARY|"isFromMe"|REVOKED_CALENDAR_CANARY|read was not released/u.test(
          content,
        ),
        `Owner-private content reached the ${sink}.`,
      );
    }
    assert.ok(
      !log
        .split("\n")
        .some(
          (line) =>
            line.includes("[completions] tools count=") &&
            /gmail_search_threads|calendar_list_events|recent_messages/u.test(line),
        ),
      "Granted connector tools must not appear in transport debug output.",
    );
  }
}

void test("existing Main privacy does not require sharing to have been used", (t) =>
  proveExistingChatPrivacy(t, "unshared"));

void test("existing Main privacy waits for the real entry and worker, then survives restart", (t) =>
  proveExistingChatPrivacy(t));

void test("marked ordinary chat replay confines tools and diagnostics without granting connectors", (t) =>
  proveExistingChatPrivacy(t, "ordinary-replay"));

void test("existing ordinary chat privacy drains entry and native writes and survives restart", (t) =>
  proveExistingChatPrivacy(t, "ordinary-transition"));

void test("owner-private Main Gmail, Calendar, and iMessages read bounded results only on invocation", (t) =>
  proveExistingChatPrivacy(t, "connectors"));

void test("marked Main and reviewed Settings share the sealed Messages reader", (t) =>
  proveExistingChatPrivacy(t, "messages-reader"));

void test("installed Seaglass offers the sealed reader only to the pinned marked Main", (t) =>
  proveExistingChatPrivacy(t, "installed-seaglass"));

void test("installed Messages and Gmail use the exact owner-private ordinary chat route", (t) =>
  proveExistingChatPrivacy(t, "installed-ordinary-connectors"));

void test("existing ordinary chat connectors use the exact durable privacy transition", (t) =>
  proveExistingChatPrivacy(t, "ordinary-connectors"));

void test("fresh owner-private chats block later share, export, and report evidence after restart", async (t) => {
  const { call, ok, id, chats, restart } = await createSharingFixture(t);
  const authority = { profileId: id("owner"), assertCurrent() {} };
  const privateChat = await chats.create(
    authority,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "owner-private",
  );
  assert.equal(await chats.isOwnerPrivate(authority, privateChat.id), true);
  const marker = "SYNTHETIC CONNECTOR OUTPUT jade windmill";
  await appendTranscriptMessages(
    { ...chats.scope(authority, privateChat.id), sessionId: privateChat.id },
    {
      messages: [
        { message: { role: "user", content: "Check my calendar." } },
        { message: { role: "assistant", content: marker, stopReason: "stop" } },
      ],
    },
  );
  const { chat: ordinary } = await ok(
    await call("owner", "/chats", { method: "POST", body: { title: "Ordinary chat" } }),
  );
  const normalTurn = await call("owner", `/chats/${ordinary.id}/turns`, {
    method: "POST",
    body: { text: "Ordinary question", provider: "sparky", model: "synthetic" },
  });
  assert.match(await normalTurn.text(), /"type":"done"/u);
  const publicResponse = (await ok(await call("owner", `/chats/${ordinary.id}`))).chat.messages.at(
    -1,
  );
  const reportCaps = "feedback-v1, report-chat-v1";
  await ok(
    await call(
      "owner",
      `/chats/${ordinary.id}/responses/${publicResponse.id}/reports`,
      {
        method: "POST",
        body: {
          submissionId: randomUUID(),
          category: "wrong",
          description: "Synthetic ordinary report",
          includeEvidence: true,
        },
      },
      reportCaps,
    ),
    201,
  );
  const { share } = await ok(
    await call("owner", `/chats/${ordinary.id}/share`, { method: "POST" }),
  );
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  await ok(await call("recipient", `/shared/chats/${id("owner")}/${ordinary.id}`));
  await ok(await call("owner", `/chats/${ordinary.id}/share`, { method: "DELETE" }), 204);
  assert.equal(await chats.isOwnerPrivate(authority, ordinary.id), false);

  const denied = async () => {
    const owner = await ok(await call("owner", `/chats/${privateChat.id}`));
    const response = owner.chat.messages.at(-1);
    assert.equal(response.text, marker);
    const results = await Promise.all([
      call("owner", `/chats/${privateChat.id}/share`, { method: "POST" }),
      call("recipient", `/chats/${privateChat.id}`),
      call("recipient", `/shared/chats/${id("owner")}/${privateChat.id}`),
      call("owner", "/export"),
      call(
        "owner",
        `/chats/${privateChat.id}/responses/${response.id}/reports`,
        {
          method: "POST",
          body: {
            submissionId: randomUUID(),
            category: "wrong",
            description: marker,
            includeEvidence: true,
            includeChat: true,
          },
        },
        reportCaps,
      ),
    ]);
    assert.deepEqual(
      results.map((result) => result.status),
      [403, 404, 404, 200, 404],
    );
    const exported = await results[3]!.text();
    assert.match(exported, /Ordinary chat/u);
    assert.equal(exported.includes(marker), false);
    assert.equal(exported.includes(privateChat.id), false);
  };
  await denied();
  await assert.rejects(
    chats.createSide(authority, privateChat.id, { requestId: randomUUID() }),
    (error) => error instanceof ProtectedError && error.code === "side_unavailable",
  );
  await restart();
  await denied();
});

void test("an unsettled private chat reservation never publishes a native chat", async (t) => {
  const { call, ok, id, chats, databasePath } = await createSharingFixture(t);
  const readReserved = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return db.prepare("SELECT chat_id FROM protected_owner_private_chats").get()?.chat_id;
    } finally {
      db.close();
    }
  };
  await assert.rejects(
    chats.create(
      {
        profileId: id("owner"),
        assertCurrent() {
          if (readReserved()) {
            throw new Error("Synthetic reservation receipt lost");
          }
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "owner-private",
    ),
    /Synthetic reservation receipt lost/u,
  );
  const reserved = readReserved();
  assert.equal(typeof reserved, "string");
  assert.equal((await call("owner", `/chats/${reserved}`)).status, 404);
  const exported = await ok(await call("owner", "/export"));
  assert.equal(
    exported.chats.some((chat: { id: string }) => chat.id === reserved),
    false,
  );
});

void test("shared recipients see which tools ran but not the owner's step details", async (t) => {
  const { call, ok, id: profileId, chats } = await createSharingFixture(t);
  const connectors = [
    ["recent_messages", "call_messages", "done", "Reading Messages", "Messages"],
    ["gmail_search_threads", "call_gmail", "failed", "Searching Gmail", "Gmail"],
    ["calendar_list_events", "call_calendar", "done", "Reading calendar events", "Calendar"],
  ] as const;
  const connectorRows = connectors.map(([, id, status, label, tool]) => ({
    id,
    kind: "tool",
    label,
    tool,
    status,
  }));
  const connectorFinishedAt = Date.now();
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const turn = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { text: "Synthetic question", provider: "sparky", model: "synthetic" },
  });
  assert.match(await turn.text(), /"type":"done"/u);
  await appendTranscriptMessages(
    {
      ...chats.scope({ profileId: profileId("owner"), assertCurrent() {} }, chat.id),
      sessionId: chat.id,
    },
    {
      messages: [
        {
          role: "assistant",
          provider: "sparky",
          model: "synthetic",
          api: "openai-completions",
          content: [
            {
              type: "toolCall",
              id: "call_search",
              name: "web_search",
              arguments: { query: "owner private query" },
            },
            ...connectors.map(([name, id]) => ({
              type: "toolCall",
              id,
              name,
              arguments: { query: "synthetic connector query", calendarId: "synthetic calendar" },
            })),
          ],
          usage: { input: 1, output: 1 },
          stopReason: "toolUse",
          timestamp: Date.now(),
        },
        ...connectors.map(([toolName, id, status]) => ({
          role: "toolResult",
          toolCallId: id,
          toolName,
          content: [{ type: "text", text: "synthetic connector result or provider error" }],
          details:
            status === "failed"
              ? { status: "unavailable", message: "synthetic private error" }
              : { results: [{ id: "synthetic connector result id" }] },
          isError: false,
          timestamp: connectorFinishedAt,
        })),
        {
          role: "toolResult",
          toolCallId: "call_search",
          toolName: "web_search",
          content: [],
          details: { results: [{ title: "One", url: "https://example.com/one" }] },
          isError: false,
          timestamp: Date.now(),
        },
        {
          role: "assistant",
          provider: "sparky",
          model: "synthetic",
          api: "openai-completions",
          content: "Synthetic final reply",
          usage: { input: 1, output: 1 },
          stopReason: "stop",
          timestamp: Date.now(),
        },
      ].map((message) => ({ message })),
    },
  );
  const { share } = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const capabilities = "sharing-v1,activity-details-v1";
  const activity = (body: { chat: { messages: { activity?: ProtectedActivity[] }[] } }) =>
    body.chat.messages.flatMap((message) => message.activity ?? []);
  const owned = activity(await ok(await call("owner", `/chats/${chat.id}`, {}, capabilities)));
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
    ...connectorRows.map((row) => ({ ...row, finishedAt: connectorFinishedAt })),
  ]);
  assert.ok(Number.isSafeInteger(owned[0]?.finishedAt));
  const failureCapabilities = `${capabilities},activity-connector-failure-v1`;
  const failureAware = activity(
    await ok(await call("owner", `/chats/${chat.id}`, {}, failureCapabilities)),
  );
  assert.deepEqual(
    failureAware
      .filter((row) => row.detail?.failure !== undefined)
      .map((row) => [row.id, row.detail]),
    [["call_gmail", { failure: "unavailable" }]],
  );
  const sharedRoute = `/shared/chats/${profileId("owner")}/${chat.id}`;
  const shared = await ok(await call("recipient", sharedRoute, {}, failureCapabilities));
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
  assert.deepEqual(activity(await ok(await call("recipient", sharedRoute))), [
    { id: "call_search", kind: "search", label: "Searching the web", status: "done" },
    ...connectorRows.map(({ id, kind, label, status }) => ({ id, kind, label, status })),
  ]);
});
void test("the revocable reports grant reads all members' reports and the owner's private chat", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const reportReader = () =>
    createProtectedReportReader({ digest, ownerSubject: subjects.admin, testClientId });
  const { call, ok, stateDir, id, restart, chats, databasePath } = await createSharingFixture(
    t,
    undefined,
    undefined,
    { reportReader: reportReader() },
  );
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const profileId = id("admin");
  const toolAt = Date.now() - 1_000;
  await appendTranscriptMessages(
    { ...chats.scope({ profileId, assertCurrent() {} }, chatId), sessionId: chatId },
    {
      messages: [
        { message: { role: "user", content: "Synthetic question" } },
        {
          message: {
            role: "assistant",
            provider: "sparky",
            model: "synthetic",
            timestamp: toolAt,
            content: [
              { type: "thinking", thinking: "Synthetic reasoning" },
              {
                type: "toolCall",
                id: "synthetic-call",
                name: "lookup",
                arguments: {
                  query: `Synthetic tool input ${token}`,
                  headers: {
                    Cookie: "session=synthetic-cookie-secret",
                    Authorization: "Basic c3ludGhldGljOnZhbHVl",
                  },
                },
              },
            ],
            stopReason: "toolUse",
          },
        },
        {
          message: {
            role: "toolResult",
            timestamp: toolAt,
            toolCallId: "synthetic-call",
            toolName: "lookup",
            content: [
              {
                type: "text",
                text: "Synthetic tool result\nCF-Access-Client-Secret: synthetic-fake-header-value\nCookie: id=synthetic-raw-cookie",
              },
            ],
          },
        },
        { message: { role: "assistant", content: "Synthetic answer", stopReason: "stop" } },
      ],
    },
  );
  const owned = await ok(await call("admin", `/chats/${chatId}`));
  const responseId: string = owned.chat.messages.at(-1).id;
  const now = Date.now();
  const runId = randomUUID();
  const requestId = randomUUID();
  const recordRun = (memberProfileId: string, turnId: string, request: string) =>
    recordProtectedUsage(stateDir, {
      profileId: memberProfileId,
      runId: turnId,
      chatId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 1,
      failed: true,
      now,
      telemetry: {
        id: turnId,
        profileId: memberProfileId,
        memberLabel: "Synthetic member",
        createdAt: now,
        origin: "chat",
        agentId: "grogu",
        status: "failed",
        chatId,
        responseId,
        errorCode: "provider_failed",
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
  await recordRun(profileId, runId, requestId);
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
  // The private marker can outlive an older, otherwise-retained report.
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(
      "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
    ).run(profileId, chatId);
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
  assert.equal(
    (await call("development", "/admin/reports", { headers }, "feedback-v1")).status,
    403,
  );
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
  assert.equal(member.telemetry.runs.length, 1);
  assert.notEqual(member.telemetry.runs[0].id, runId);
  const detail = await ok(await call("development", `${route}/${seeded.report.id}`, { headers }));
  assert.equal(detail.report.description, description);
  assert.equal(detail.chat.id, chatId);
  assert.equal(detail.report.responseId, responseId);
  assert.match(JSON.stringify(detail.transcript), /Synthetic reasoning/u);
  assert.match(JSON.stringify(detail.transcript), /Synthetic tool result/u);
  assert.match(JSON.stringify(detail.transcript), /Synthetic answer/u);
  assert.match(JSON.stringify(detail.transcript), /"name":"lookup"/u);
  assert.match(JSON.stringify(detail.transcript), /Synthetic tool input/u);
  assert.doesNotMatch(JSON.stringify(detail), /synthetic-cookie-secret/u);
  assert.doesNotMatch(JSON.stringify(detail), /c3ludGhldGljOnZhbHVl/u);
  assert.doesNotMatch(JSON.stringify(detail), /synthetic-fake-header-value|synthetic-raw-cookie/u);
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
  assert.match(JSON.stringify(direct.activity), /Synthetic tool input/u);
  assert.match(JSON.stringify(direct.activity), /Synthetic tool result/u);
  assert.doesNotMatch(JSON.stringify(direct), /synthetic-cookie-secret|Synthetic question/u);
  const window = await ok(
    await call("development", `${telemetryRoute}?from=${now}&to=${now + 1}`, { headers }),
  );
  assert.equal(window.runs.length, 2);
  assert.ok(window.runs.some((row: { id: string }) => row.id === runId));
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

void test("the reports grant returns only the member chat prefix they attached", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, chats, id, stateDir } = await createSharingFixture(t, undefined, undefined, {
    reportReader: createProtectedReportReader({
      digest,
      ownerSubject: subjects.admin,
      testClientId,
    }),
  });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const scope = {
    ...chats.scope({ profileId: id("owner"), assertCurrent() {} }, chatId),
    sessionId: chatId,
  };
  await appendTranscriptMessages(scope, {
    messages: [
      { message: { role: "user", content: "Synthetic member question" } },
      {
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "synthetic-member-search",
              name: "web_search",
              arguments: { query: "Synthetic member search argument" },
            },
          ],
          stopReason: "toolUse",
        },
      },
      {
        message: {
          role: "toolResult",
          toolCallId: "synthetic-member-search",
          toolName: "web_search",
          content: [{ type: "text", text: "Synthetic member search result" }],
        },
      },
      { message: { role: "assistant", content: "Synthetic member answer", stopReason: "stop" } },
    ],
  });
  const saved = await ok(await call("owner", `/chats/${chatId}`));
  const responseId: string = saved.chat.messages.at(-1).id;
  const runId = randomUUID();
  const profileId = id("owner");
  const now = Date.now();
  await recordProtectedUsage(stateDir, {
    profileId,
    runId,
    chatId,
    model: "sparky/synthetic",
    messages: 1,
    tokens: 1,
    failed: false,
    now,
    telemetry: {
      id: runId,
      profileId,
      memberLabel: "Synthetic member",
      createdAt: now,
      origin: "chat",
      agentId: "grogu",
      status: "complete",
      chatId,
      responseId,
      errorCode: null,
      reasoningSummaryChars: null,
      admissionMs: 4,
      providerStartMs: 8,
      firstOutputMs: 10,
      firstVisibleMs: 11,
      completionMs: 12,
      files: [],
      requests: [],
      storageOverheadBytes: 0,
    },
  });
  const submitted = await ok(
    await call(
      "owner",
      `/chats/${chatId}/responses/${responseId}/reports`,
      {
        method: "POST",
        body: {
          submissionId: randomUUID(),
          category: "other",
          description: "Synthetic member report",
          includeEvidence: true,
          includeChat: true,
        },
      },
      "feedback-v1, report-chat-v1",
    ),
    201,
  );
  await appendTranscriptMessages(scope, {
    messages: [{ message: { role: "user", content: "Synthetic later private message" } }],
  });
  const detail = await ok(
    await call("development", `/report-reader/reports/${submitted.report.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.match(JSON.stringify(detail.transcript), /Synthetic member question/u);
  assert.match(JSON.stringify(detail.transcript), /Synthetic member answer/u);
  assert.doesNotMatch(JSON.stringify(detail), /Synthetic later private message/u);
  const telemetry = await ok(
    await call("development", `/report-reader/telemetry?chatId=${chatId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(telemetry.runs[0].admissionMs, 4);
  assert.match(JSON.stringify(telemetry.activity), /"name":"Web search"/u);
  assert.doesNotMatch(JSON.stringify(telemetry), /Synthetic member (?:question|answer|search)/u);
});
void test("exact private markers hide retained reports and telemetry without rewriting Usage", async (t) => {
  const { token, digest } = issueProtectedReportReader(subjects.admin, "d".repeat(32) + ".access");
  const { call, ok, id, stateDir, databasePath, chats } = await createSharingFixture(
    t,
    undefined,
    undefined,
    {
      reportReader: createProtectedReportReader({
        digest,
        ownerSubject: subjects.admin,
        testClientId: "d".repeat(32) + ".access",
      }),
    },
  );
  const caps = "feedback-v1, report-chat-v1, owner-usage-v2";
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const now = Date.now();
  await appendTranscriptMessages(
    { ...chats.scope({ profileId: id("owner"), assertCurrent() {} }, chatId), sessionId: chatId },
    {
      messages: [
        { message: { role: "user", content: "Synthetic question" } },
        { message: { role: "assistant", content: "Synthetic answer", stopReason: "stop" } },
      ],
    },
  );
  const owned = await ok(await call("owner", `/chats/${chatId}`));
  const responseId: string = owned.chat.messages.at(-1).id;
  const submissionId = randomUUID();
  const seed = (member: "owner" | "recipient", description: string) =>
    submitProtectedFeedbackReport(stateDir, {
      profileId: id(member),
      memberLabel: "Synthetic member",
      chatId,
      responseId,
      submissionId,
      category: "other",
      description,
      now: member === "owner" ? now - 1 : now,
      storageOverheadBytes: 0,
    });
  const hidden = await seed("owner", "Synthetic hidden description");
  const visible = await seed("recipient", "Synthetic unrelated description");
  assert.ok(hidden.kind === "created" && visible.kind === "created");
  const run = (member: "owner" | "recipient", createdAt: number, withTelemetry = true) => {
    const runId = randomUUID();
    const profileId = id(member);
    return recordProtectedUsage(stateDir, {
      runId,
      profileId,
      chatId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 10,
      failed: false,
      now: createdAt,
      ...(withTelemetry
        ? {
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
          }
        : {}),
    });
  };
  await run("owner", now - 1);
  await run("recipient", now);
  const oldUsage = await listProtectedUsage(stateDir, id("owner"), now);
  const retained = await readProtectedFeedbackStorageUsage(stateDir, 0, () => {});

  // Synthetic predecessor rows only: production reservations issue fresh IDs.
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(
      "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
    ).run(id("owner"), chatId);
  } finally {
    db.close();
  }

  const reader = { headers: { Authorization: `Bearer ${token}` } };
  const reports = "/admin/reports";
  const grant = "/report-reader/reports";
  for (const [member, route, request, capabilities] of [
    ["admin", reports, {}, caps],
    ["admin", reports, {}, "feedback-v1"],
  ] as const) {
    const list = await ok(await call(member, route, request, capabilities));
    assert.deepEqual(
      list.reports.map((report: { id: string }) => report.id),
      [visible.report.id],
    );
    assert.equal(list.openCount, 1);
    assert.equal(
      (await call(member, `${route}/${hidden.report.id}`, request, capabilities)).status,
      404,
    );
  }
  const cursor = Buffer.from(`${now}:${visible.report.id}`).toString("base64url");
  const next = await ok(await call("admin", `${reports}?status=all&cursor=${cursor}`, {}, caps));
  assert.deepEqual(next.reports, []);
  assert.equal(next.openCount, 1);
  assert.equal(next.nextCursor, null);
  assert.equal((await call("admin", `${reports}/${hidden.report.id}/chat`, {}, caps)).status, 404);
  assert.equal(
    (
      await call(
        "admin",
        `${reports}/${hidden.report.id}`,
        {
          method: "PATCH",
          body: { status: "reviewed" },
        },
        caps,
      )
    ).status,
    404,
  );
  const scoped = await ok(await call("development", grant, reader, ""));
  assert.deepEqual(
    scoped.reports.map((report: { id: string }) => report.id),
    [visible.report.id],
  );
  assert.equal(scoped.openCount, 1);
  const grantedUsage = await ok(
    await call("development", `/report-reader/telemetry?chatId=${chatId}`, reader, ""),
  );
  assert.deepEqual(
    grantedUsage.runs.map((row: { personId: string }) => row.personId),
    [id("recipient")],
  );
  const replay = {
    method: "POST",
    body: {
      submissionId,
      category: "other",
      description: "Synthetic retry",
      includeEvidence: true,
    },
  };
  const memberRoute = `/chats/${chatId}/responses/${responseId}/reports`;
  const feedback = await ok(await call("owner", `/chats/${chatId}/feedback`, {}, caps));
  assert.deepEqual(feedback.feedback, [{ responseId, rating: "down", reportId: null }]);
  assert.equal((await call("owner", memberRoute, replay, caps)).status, 404);
  assert.equal((await seed("owner", "Synthetic retry")).kind, "owner_private_chat");
  const timingLines = t.mock.method(console, "info");
  const turn = await call("owner", `/chats/${chatId}/turns`, {
    method: "POST",
    body: { text: "Synthetic private question", provider: "sparky", model: "synthetic" },
  });
  assert.match(await turn.text(), /"type":"done"/u);
  const timing = timingLines.mock.calls
    .filter((line) => line.arguments[0] === "[protected-turn-timing]")
    .map((line) => line.arguments[1]);
  assert.equal(timing.length, 1);
  const [record] = timing;
  assert.equal(typeof record, "string");
  assert.equal(typeof JSON.parse(record).admissionMs, "number");
  for (const privateValue of ["Synthetic private question", chatId, id("owner")]) {
    assert.ok(!record.includes(privateValue));
  }
  timingLines.mock.restore();
  assert.deepEqual(await run("owner", now), []);
  assert.deepEqual(await run("owner", now, false), []);
  assert.deepEqual(await listProtectedUsage(stateDir, id("owner"), now), oldUsage);
  assert.deepEqual(await readProtectedFeedbackStorageUsage(stateDir, 0, () => {}), retained);
  const legacy = await listProtectedTelemetry(stateDir, { now, days: 7 });
  assert.equal(legacy.totals.runs, 1);
  assert.equal(legacy.totals.reports, 1);
  const extended = await listProtectedTelemetry(stateDir, {
    now,
    days: "all",
    includeRequestCoverage: true,
  });
  assert.equal(extended.totals.runs, 1);
  assert.equal(extended.totals.reports, 1);
  assert.ok("providerRequests" in extended);
  assert.equal(extended.providerRequests.total, 1);
  assert.equal(extended.providerRequests.sinceAt, now);
  const page = await readProtectedTelemetryPage(stateDir, { now, days: "all" });
  assert.deepEqual(
    page.runs.map((row) => row.personId),
    [id("recipient")],
  );

  const current = await ok(await call("owner", `/chats/${chatId}`));
  await ok(
    await call("owner", `/chats/${chatId}`, {
      method: "DELETE",
      headers: { "if-match": current.chat.version },
    }),
    204,
  );
  assert.equal((await call("owner", memberRoute, replay, caps)).status, 404);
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
        "X-Alcove-Capabilities": "feedback-v1, owner-usage-v2",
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
  const { app, call, ok, id, databasePath } = await createSharingFixture(
    t,
    async (turn) => turn.decideNotification?.(true),
    undefined,
    {
      proxyDisclosures: (request) => {
        const requestId = request.headers.get(proxyDisclosureHeader);
        return requestId
          ? async (target, kind) => entry.hold(requestId, randomUUID(), target, kind)
          : undefined;
      },
    },
  );
  const origin = "https://alcove.example";
  const capabilities =
    "automation-runs-v1,automation-conversations-v1,automation-inbox-details-v1,member-push-v1";
  const inbox = "/automations/inbox";
  const ownerProfileId = id("owner");
  const { chatId } = await ok(await call("owner", "/conversations/main", {}, capabilities));
  await ok(await call("recipient", "/conversations/main", {}, capabilities));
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
  let markDuringPreparation = false;
  let sends = 0;
  t.mock.module("web-push", {
    exports: {
      default: {
        generateVAPIDKeys: () => ({
          publicKey: "synthetic-public",
          privateKey: "synthetic-private",
        }),
        setVapidDetails() {
          if (markDuringPreparation) {
            // Exercise the last marker check after projection, without adding a marker writer.
            const db = new DatabaseSync(databasePath);
            try {
              db.prepare(
                "INSERT INTO protected_owner_private_chats (owner_profile_id, chat_id) VALUES (?, ?)",
              ).run(ownerProfileId, chatId);
            } finally {
              db.close();
            }
          }
        },
        async sendNotification(_subscription: unknown, payload: string) {
          sends++;
          started.resolve(payload);
          await settleSend.promise;
          throw Object.assign(new Error("Synthetic transport failure"), { statusCode: 503 });
        },
      },
    },
  });
  const catalog = await ok(await call("owner", "/automations/catalog"));
  const create = async (name: string) =>
    (
      await ok(
        await call("owner", "/automations", {
          method: "POST",
          body: {
            name,
            instructions: "Summarize synthetic material.",
            whenToNotify: "Only when useful.",
            agentId: catalog.defaultAgentId,
            model: { provider: "sparky", id: "synthetic" },
            schedule: { kind: "every", everyMs: 60_000 },
          },
        }),
        201,
      )
    ).automation.id;
  const first = await create("First synthetic alert");
  const second = await create("Second synthetic alert");
  const third = await create("Third synthetic alert");
  await app.startAutomations(() => {});
  await ok(
    await call(
      "owner",
      "/push/subscribe",
      {
        method: "POST",
        body: {
          endpoint: "https://push.example.invalid/main",
          keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
        },
      },
      capabilities,
    ),
  );
  const run = async (automationId: string) =>
    await ok(
      await call("owner", `/automations/${automationId}/run`, { method: "POST" }, capabilities),
      202,
    );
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
        "X-Alcove-Capabilities": capabilities,
        ...(index === undefined ? {} : { "x-test-pause-body": String(index) }),
      },
      signal: index === undefined ? undefined : cancel[index]!.signal,
    });
  try {
    const firstRun = await run(first);
    const payload = JSON.parse(await started.promise);
    assert.match(payload.url, new RegExp(`^/#main/${chatId}/`));
    assert.match(payload.body, /^First synthetic alert: /u);
    const pushActive = app.chatDisclosures.hasActive(target);
    for (const index of [0, 1]) {
      const response = await remote("owner", index);
      assert.equal(response.status, 200);
      const { value } = await response.body!.getReader().read();
      const projected = JSON.parse(new TextDecoder().decode(value));
      assert.equal(projected.entries[0].main.chatId, chatId);
      assert.match(projected.entries[0].text, /Synthetic reply/u);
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

    markDuringPreparation = true;
    const thirdRun = await run(third);
    assert.deepEqual(JSON.parse(await diagnostics[2]!.promise), {
      event: "automation-alert-push",
      runId: thirdRun.runId,
      outcome: "failed",
    });
    assert.equal(sends, 1, "A marker observed after projection must prevent the transport start.");
    const marked = await ok(await remote("owner"));
    assert.ok(marked.entries.some((item: { runId: string }) => item.runId === thirdRun.runId));
    assert.ok(marked.entries.every((item: object) => !("main" in item) && !("text" in item)));
  } finally {
    cancel.forEach((controller) => controller.abort());
    settleSend.resolve();
  }
});

void test("Main reports bind the alert provenance rather than an unrelated chat prompt", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, stateDir, id, chats } = await createSharingFixture(t, undefined, undefined, {
    reportReader: createProtectedReportReader({
      digest,
      ownerSubject: subjects.admin,
      testClientId,
    }),
  });
  const profileId = id("admin");
  const capabilities = "feedback-v1, report-chat-v1, automation-conversations-v1";
  const main = await ok(await call("admin", "/conversations/main", {}, capabilities));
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
  const recordRun = (telemetryRunId: string, origin: "automation" | "chat") =>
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
        chatId: randomUUID(),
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
  await recordRun(runId, "automation");
  await recordRun(chatRunId, "chat");
  const reportAlert = async (alertRunId: string) => {
    const source = { automationId, runId: alertRunId };
    const receipt = await chats.appendConversationMessage(
      { profileId, assertCurrent() {} },
      main.chatId,
      {
        operationId: `synthetic-main-report:${alertRunId}`,
        text: "[[GROGU_NOTIFICATION]]\nA synthetic Research finding.\n[[/GROGU_NOTIFICATION]]",
        alert: { ...source, resultId: randomUUID(), audience: "owner" },
      },
    );
    const response = await ok(
      await call(
        "admin",
        `/chats/${main.chatId}/responses/${receipt.messageId}/reports`,
        {
          method: "POST",
          body: {
            submissionId: randomUUID(),
            category: "other",
            description: "Explain the finding.",
            includeEvidence: true,
            includeChat: true,
          },
        },
        capabilities,
      ),
      201,
    );
    const route = `/admin/reports/${response.report.id}`;
    const detail = await ok(await call("admin", route, {}, capabilities));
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
  assert.deepEqual((await ok(await call("admin", `${route}/chat`, {}, capabilities))).chat, {
    state: "unavailable",
    reason: "not_included",
  });
  assert.deepEqual(ownerDetail.report.automation, { automationId, runId });
  assert.equal(ownerDetail.automationRun.run.id, runId);
  assert.equal(ownerDetail.automationRun.run.status, "queued");
  assert.deepEqual(
    ownerDetail.telemetry.runs.map((run: { id: string }) => run.id),
    [runId],
  );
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
  await appendTranscriptMessages(
    { ...chats.scope(owner, runChatId), sessionId: runChatId },
    {
      messages: [
        { message: { role: "user", content: "A synthetic automation prompt." } },
        {
          message: {
            role: "assistant",
            content: "A synthetic automation reply.",
            stopReason: "stop",
          },
        },
      ],
    },
  );
  const { chat, entry } = await chats.readWithUsage(owner, runChatId);
  const reply = chat.messages.at(-1);
  assert.ok(reply);
  await chats.saveRunUsage(owner, runChatId, {
    runId,
    responseId: reply.id,
    parentLifecycleRevision: entry.lifecycleRevision ?? null,
    requests: [],
  });
  const submitted = await ok(
    await call(
      "admin",
      `/chats/${runChatId}/responses/${reply.id}/reports`,
      {
        method: "POST",
        body: {
          submissionId: randomUUID(),
          category: "other",
          description: "Explain the run chat reply.",
          includeEvidence: true,
        },
      },
      capabilities,
    ),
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
});
