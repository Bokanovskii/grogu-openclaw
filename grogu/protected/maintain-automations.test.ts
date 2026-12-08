import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  loadTranscriptEvents,
  replaceTranscriptEvents,
} from "../../src/config/sessions/session-accessor.js";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { setCanonicalUserPreferences } from "../../src/state/user-preferences.js";
import { updateCanonicalUserProfileAccess } from "../../src/state/user-profile-access.js";
import { readUserProfileSnapshot } from "../../src/state/user-profile-reads.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import {
  addProtectedSubject,
  bindProtectedAdmission,
  bindProtectedProfile,
  listProtectedAdmissions,
  removeProtectedAdmission,
} from "./admission-store.js";
import { createProtectedAgentCatalog } from "./agents.js";
import {
  writeProtectedAutomationLifecycle,
  type ProtectedAutomationLifecycleAuthority,
} from "./automation-lifecycle-store.js";
import { commitProtectedAutomationFinishedResult } from "./automation-results-store.js";
import { createProtectedAutomationStorageRecoveryOwner } from "./automation-storage-recovery.js";
import { readProtectedAutomationStorageUsage } from "./automations-store.js";
import { createStorageAdmission } from "./capacity.js";
import { createProtectedChats } from "./chats.js";
import { protectedTestClientSubject } from "./identity.js";
import { maintainProtectedAutomations } from "./maintain-automations.js";
import { withOfflineProtectedMember } from "./maintain-member.js";
import type { ProtectedScriptBroker } from "./member-scripts.js";
import { NativeSparkyCompactionFailure } from "./member-worker-native-sparky.js";
import { chatModelDefaultPreference } from "./model-default-preferences.js";
import * as models from "./models.js";
import { withThinking } from "./models.js";
import { parseRuntimeSettings, protectedMaxFileBytes, sparky, sparkyRef } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import {
  provisionProtectedStorageKeyAndMigrate,
  requireProtectedStorageEncryption,
} from "./storage-key.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";

async function createOfflineMaintenanceFixture(t: TestContext, testClientId?: string) {
  const home = path.resolve(".artifacts", `automation-maintenance-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  for (const directory of [home, stateDir, path.join(home, "config"), path.join(home, "secrets")]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  const environment = {
    HOME: home,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets", "storage-key"),
  };
  const previous = Object.fromEntries(
    Object.keys(environment).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, environment);
  t.after(async () => {
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
    await closeOpenClawAgentDatabasesAsync(stateDir);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(home, { recursive: true, force: true });
  });
  const delegationFile = path.join(home, "secrets", "copilot-requests-pat");
  await writeFile(delegationFile, "github_pat_syntheticDelegation", { mode: 0o600 });
  const settings = parseRuntimeSettings({
    origin: "https://chat.bokanovski.com",
    accessIssuer: "https://synthetic.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    port: 19789,
    stateDir,
    allowedSubjects: [],
    ...(testClientId && { testClientId }),
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile: delegationFile,
    storageLimits: {
      globalBytes: 32 * 1024 * 1024,
      userBytes: 16 * 1024 * 1024,
      freeFloorBytes: 1,
    },
  });
  await writeFile(path.join(home, "config", "protected.json"), JSON.stringify(settings), {
    mode: 0o600,
  });
  const setupOwner = await acquireProtectedStateOwner(stateDir);
  assert.ok(setupOwner);
  const addMember = async (email: string | null, bound = true, subject: string = randomUUID()) => {
    const identity = { issuer: settings.accessIssuer, subject };
    assert.equal(await addProtectedSubject(stateDir, identity), "added");
    if (email !== null) {
      assert.ok(
        await bindProtectedAdmission(
          stateDir,
          { ...identity, email },
          setupOwner.assertCurrent,
          () => {},
        ),
      );
    }
    const profile = await ensureCanonicalUserProfileForVerifiedIdentity(identity, {
      env: environment,
    });
    if (bound) {
      assert.ok(await bindProtectedProfile(stateDir, { ...identity, profileId: profile.id }));
    }
    return { profileId: profile.id, subject };
  };
  let member;
  let other;
  let testMember;
  try {
    await provisionProtectedStorageKeyAndMigrate(setupOwner.assertCurrent);
    member = await addMember("member@example.test");
    other = await addMember("other@example.test");
    if (testClientId) {
      testMember = await addMember(null, true, protectedTestClientSubject(testClientId));
    }
    await addMember("unbound@example.test", false);
    const removed = await addMember("removed@example.test");
    const admission = (await listProtectedAdmissions(stateDir)).find(
      (entry) => entry.profileId === removed.profileId,
    );
    assert.ok(admission);
    await removeProtectedAdmission(
      stateDir,
      {
        id: admission.id,
        issuer: settings.accessIssuer,
        ownerSubject: randomUUID(),
      },
      setupOwner.assertCurrent,
      () => {},
      () => {},
    );
    const revoked = await addMember("revoked@example.test");
    await updateCanonicalUserProfileAccess(
      { action: "revoke", profileId: revoked.profileId },
      { env: environment },
    );
  } finally {
    setupOwner.release();
  }
  const resetWorkers = async () => {
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
    await closeOpenClawAgentDatabasesAsync(stateDir);
  };
  return { environment, stateDir, settings, member, other, testMember, resetWorkers };
}

test("offline chat journal import fences the profile, version and compaction fallback", async (t) => {
  const { environment, stateDir, settings, member, testMember, resetWorkers } =
    await createOfflineMaintenanceFixture(t, `${"a".repeat(32)}.access`);
  assert.ok(testMember);
  const { profileId } = testMember;
  const admission = (await listProtectedAdmissions(stateDir)).find(
    (entry) => entry.profileId === profileId,
  );
  assert.equal(admission?.email, null);
  await rm(settings.ownerCopilotDelegationCredentialFile);
  const owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  const { chatId, version } = await (async () => {
    try {
      const chats = createProtectedChats({
        stateDir,
        usersRoot: await root(path.join(stateDir, "users")),
        maxChatsPerUser: 100,
        maxFileBytes: protectedMaxFileBytes,
        agentCatalog: createProtectedAgentCatalog(),
      });
      const authority = { profileId, assertCurrent: owner.assertCurrent };
      const chat = await chats.create(authority, "Journal import fixture");
      const entry = await chats.readEntry(authority, chat.id);
      return { chatId: chat.id, version: String(entry.updatedAt) };
    } finally {
      owner.release();
    }
  })();
  const workerReached = new Error("Fixture worker refused admission");
  const openNativeCopilot = t.mock.fn<ProtectedScriptBroker["openNativeCopilot"]>(async () => {
    throw workerReached;
  });
  const checkDelegation: typeof fetch = async (url, options) => {
    assert.equal(
      url,
      `https://api.github.com/repos/${settings.ownerCopilotDelegationPrivateRepository}`,
    );
    assert.equal(
      new Headers(options?.headers).get("Authorization"),
      "Bearer github_pat_syntheticDelegation",
    );
    return new Response(null, { status: 404 });
  };
  const delegationCheck = t.mock.method(globalThis, "fetch", checkDelegation);
  t.mock.module(new URL("./models.ts", import.meta.url).href, {
    exports: {
      ...models,
      createProtectedCopilotModelLookup: () => async () => {
        assert.equal(delegationCheck.mock.callCount(), 1);
        return [{ model: { id: "gpt-6-luna" } }];
      },
    },
  });
  t.mock.module(new URL("./member-scripts.ts", import.meta.url).href, {
    exports: {
      createProtectedScriptBroker: () => ({
        start: async () => ({ available: true }),
        shutdown: async () => {},
        openNativeCopilot,
      }),
    },
  });
  const { maintainProtectedChatJournal } = await import("./maintain-chat-journal.js");
  const runImport = async (expectedVersion: string, configuration = settings) => {
    await resetWorkers();
    return maintainProtectedChatJournal(configuration, {
      profileId,
      chatId,
      version: expectedVersion,
    });
  };
  await assert.rejects(
    runImport(version, { ...settings, testClientId: `${"b".repeat(32)}.access` }),
    { code: "member_unavailable" },
  );
  await assert.rejects(runImport("0"), { code: "version_mismatch" });
  assert.equal(openNativeCopilot.mock.callCount(), 0);
  await assert.rejects(runImport(version), (error) => error === workerReached);
  assert.equal(openNativeCopilot.mock.callCount(), 1);
  assert.equal(delegationCheck.mock.callCount(), 0);
  await withOfflineProtectedMember(
    settings,
    { profileId },
    "checking the failed import",
    async ({ authority, openStorage }) => {
      const { chats } = await openStorage(createProtectedAgentCatalog());
      const entry = await chats.readEntry(authority, chatId);
      assert.equal(String(entry.updatedAt), version);
      assert.equal(entry.protectedSdkJournal, undefined);
    },
  );

  await t.test(
    "a settled Sparky outage retries once on Luna and commits only its journal",
    async () => {
      await writeFile(
        settings.ownerCopilotDelegationCredentialFile,
        "github_pat_syntheticDelegation",
        {
          mode: 0o600,
        },
      );
      const configuration = { ...settings, ownerSubject: member.subject };
      const messages = ["Synthetic older question.", "Synthetic kept question."];
      const preferenceOwner = await acquireProtectedStateOwner(stateDir);
      assert.ok(preferenceOwner);
      try {
        assert.ok(
          (
            await setCanonicalUserPreferences(
              member.profileId,
              { [chatModelDefaultPreference]: { provider: "sparky", id: sparky.id } },
              { env: environment, assertCurrent: preferenceOwner.assertCurrent },
            )
          )?.ok,
        );
        await resetWorkers();
      } finally {
        preferenceOwner.release();
      }
      const seed = await withOfflineProtectedMember(
        configuration,
        { configuredOwner: true },
        "seeding legacy history",
        async ({ authority, openStorage }) => {
          const { chats } = await openStorage(createProtectedAgentCatalog());
          const chat = await chats.create(authority, "Compacted legacy fixture");
          const scope = { ...chats.scope(authority, chat.id), sessionId: chat.id };
          const lifecycle = (await chats.readEntry(authority, chat.id)).lifecycleRevision ?? null;
          for (const text of messages) {
            await chats.saveUserMessage(authority, chat.id, {
              runId: randomUUID(),
              requestId: randomUUID(),
              text,
              timestamp: Date.now(),
              parentLifecycleRevision: lifecycle,
            });
          }
          const events = await loadTranscriptEvents(scope);
          const kept = events.at(-1);
          assert.ok(isRecord(kept) && typeof kept.id === "string");
          await replaceTranscriptEvents(scope, [
            ...events,
            {
              type: "compaction",
              id: randomUUID(),
              parentId: kept.id,
              firstKeptEntryId: kept.id,
              timestamp: new Date().toISOString(),
              tokensBefore: 100,
              summary: "Synthetic previous summary.",
            },
          ]);
          return {
            profileId: member.profileId,
            chatId: chat.id,
            version: (await chats.read(authority, chat.id)).version,
          };
        },
      );
      const attempts: string[] = [];
      openNativeCopilot.mock.mockImplementation(
        async (authority, opening, route, _mark, _warm, _note, prepare) => {
          assert.ok(prepare && opening.historyOnly && opening.historyCompaction);
          const worker = {
            bootGeneration: randomUUID(),
            workspaceId: randomUUID(),
            jobId: randomUUID(),
          };
          const journal = await prepare(worker, () => worker);
          assert.equal(
            journal.restore,
            undefined,
            "A failed attempt cannot leave a committed journal.",
          );
          const events: object[] = [];
          const append = (type: string, data: object) =>
            events.push({
              id: randomUUID(),
              type,
              data,
              timestamp: new Date().toISOString(),
            });
          return {
            sessionId: opening.sessionId,
            async importHistoryMessage(message) {
              assert.equal(message.role, "user");
              append("user.message", { content: message.text });
            },
            async compactHistory() {
              assert.deepEqual(events.length, messages.length);
              attempts.push(opening.model);
              if (route) {
                assert.equal(opening.github, null);
                throw new NativeSparkyCompactionFailure(503);
              }
              await authority.revalidate();
              assert.equal(opening.github?.kind, "delegated-copilot");
              append("session.compaction_complete", { success: true, trigger: "manual" });
            },
            async sealJournal() {
              assert.equal(opening.model, "gpt-6-luna");
              const files = {
                "events.jsonl": Buffer.from(
                  events.map((event) => `${JSON.stringify(event)}\n`).join(""),
                ),
                "workspace.yaml": Buffer.from("fixture: true\n"),
              };
              const manifest = {
                sdkSessionId: opening.sessionId,
                leaseId: journal.leaseId,
                files: (["events.jsonl", "workspace.yaml"] as const).map((name) => ({
                  name,
                  bytes: files[name].length,
                  sha256: createHash("sha256").update(files[name]).digest("hex"),
                })),
              };
              return {
                manifest,
                source: {
                  assertCurrent: authority.assertCurrent,
                  async manifest() {
                    return manifest;
                  },
                  async read(name, offset, limit) {
                    const file = files[name];
                    const data = file.subarray(offset, offset + limit);
                    return {
                      data,
                      totalBytes: file.length,
                      eof: offset + data.length === file.length,
                    };
                  },
                  async restore() {
                    assert.fail("The importer must not restore a partial compaction.");
                  },
                },
              };
            },
            async close() {
              attempts.push(`closed:${opening.model}`);
            },
            async claim() {
              assert.fail("A migration editor is not an interactive spare.");
            },
            async send() {
              assert.fail("The editor cannot send an interactive turn.");
            },
          };
        },
      );
      await resetWorkers();
      const result = await maintainProtectedChatJournal(configuration, seed);
      assert.ok("generation" in result);
      assert.equal(result.legacyCount, messages.length);
      assert.equal(result.importedCount, messages.length);
      assert.deepEqual(attempts, [
        `sparky/${sparky.id}`,
        `closed:sparky/${sparky.id}`,
        "gpt-6-luna",
        "closed:gpt-6-luna",
      ]);
      await withOfflineProtectedMember(
        configuration,
        { configuredOwner: true },
        "checking committed history",
        async ({ authority, openStorage }) => {
          const { chats } = await openStorage(createProtectedAgentCatalog());
          assert.equal(
            (await chats.readEntry(authority, seed.chatId)).protectedSdkJournal?.generation,
            result.generation,
          );
          assert.deepEqual(
            (await chats.read(authority, seed.chatId)).messages.map(({ text }) => text),
            messages,
          );
        },
      );
    },
  );
});

void test("offline automation maintenance preserves member ownership, retries, revisions and quotas", async (t) => {
  const { environment, stateDir, settings, member, other, resetWorkers } =
    await createOfflineMaintenanceFixture(t);
  const membersBefore = await listProtectedAdmissions(stateDir);
  const profilesBefore = await readUserProfileSnapshot(undefined, { env: environment });
  const command = async (
    input: unknown,
    configuration = settings,
    options?: Parameters<typeof maintainProtectedAutomations>[2],
  ) => {
    // Each CLI invocation starts with fresh workers, unlike this shared-process fixture.
    await resetWorkers();
    return maintainProtectedAutomations(configuration, input, options);
  };
  const inspect = (email = "member@example.test", automationId?: string) =>
    command({ operation: "inspect", email, ...(automationId ? { automationId } : {}) });
  const cli = (text: string) =>
    spawnSync(
      process.execPath,
      ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "automations", "--json"],
      { env: process.env, input: text, encoding: "utf8", timeout: 30_000 },
    );
  const held = await acquireProtectedStateOwner(stateDir);
  assert.ok(held);
  try {
    const locked = cli(JSON.stringify({ operation: "inspect", email: "member@example.test" }));
    assert.equal(locked.status, 1, locked.stderr);
    assert.equal(JSON.parse(locked.stderr).error, "state_busy");
  } finally {
    held.release();
  }
  for (const email of [
    "missing@example.test",
    "unbound@example.test",
    "removed@example.test",
    "revoked@example.test",
  ]) {
    await assert.rejects(inspect(email), /member|profile/i);
  }
  await assert.rejects(
    command({ operation: "inspect", email: "member@example.test", script: "ignored" }),
    /Supply one/,
  );
  const definition = {
    name: "Synthetic digest",
    instructions: "Summarize synthetic information.",
    whenToNotify: "When a useful update appears.",
    agentId: "grogu",
    model: { provider: "sparky", id: "qwen3.8-flash-next" },
    contextAccess: "isolated",
    schedule: { kind: "every", everyMs: 1_800_000 },
  };
  const automationId = randomUUID();
  const create = { operation: "create", email: "member@example.test", automationId, definition };
  await assert.rejects(
    command({
      ...create,
      definition: {
        ...definition,
        schedule: { kind: "cron", expr: "0 8 1 * *", tz: "America/Los_Angeles" },
      },
    }),
    /repeat/,
  );
  const createdReply = cli(JSON.stringify(create));
  assert.equal(createdReply.status, 0, createdReply.stderr);
  const created: Awaited<ReturnType<typeof maintainProtectedAutomations>> = JSON.parse(
    createdReply.stdout,
  );
  assert.ok("automation" in created && created.automation);
  assert.equal(created.automation.id, automationId);
  assert.equal(created.automation.enabled, false);
  assert.equal(created.automation.version, "1");
  assert.equal(created.automation.thinking, "medium");
  const usage = () => readProtectedAutomationStorageUsage(stateDir, member.profileId, () => {});
  const used = await usage();
  assert.equal(used.profileRecords, 1);
  assert.ok(used.profileDefinitionBytes > Buffer.byteLength(JSON.stringify(definition)));
  const retried = await command(create);
  assert.equal("status" in retried && retried.status, "exists");
  assert.deepEqual(await usage(), used);
  await assert.rejects(
    command({ ...create, definition: { ...definition, name: "Different" } }),
    /different definition/,
  );
  await assert.rejects(command({ ...create, email: "other@example.test" }), /another record/);
  await assert.rejects(inspect("other@example.test", automationId), /No owned/);
  const otherCreated = await command({
    ...create,
    email: "other@example.test",
    automationId: randomUUID(),
  });
  assert.ok("automation" in otherCreated);
  const otherBefore = await inspect("other@example.test");
  const patch = {
    operation: "patch",
    email: "member@example.test",
    automationId,
    expectedVersion: "1",
    patch: { enabled: true },
  };
  await assert.rejects(command({ ...patch, patch: { contextAccess: "member" } }), /Supply one/u);
  const enabledReply = cli(JSON.stringify(patch));
  assert.equal(enabledReply.status, 0, enabledReply.stderr);
  const enabled: Awaited<ReturnType<typeof maintainProtectedAutomations>> = JSON.parse(
    enabledReply.stdout,
  );
  assert.ok("automation" in enabled && enabled.automation);
  assert.equal(enabled.automation.enabled, true);
  assert.equal(enabled.automation.version, "2");
  await assert.rejects(command(patch), /not patched/);
  const runOwner = await acquireProtectedStateOwner(stateDir);
  assert.ok(runOwner);
  const encryption = requireProtectedStorageEncryption();
  const recovery = createProtectedAutomationStorageRecoveryOwner(runOwner.assertCurrent);
  const resultIds: string[] = [];
  const runIds: string[] = [];
  try {
    const usersRoot = await root(path.join(stateDir, "users"));
    const chats = createProtectedChats({
      stateDir,
      usersRoot,
      maxChatsPerUser: 100,
      maxFileBytes: protectedMaxFileBytes,
      agentCatalog: createProtectedAgentCatalog(),
    });
    const storage = createStorageAdmission({
      ...protectedStorageMeasurement({
        stateDir,
        usersRoot,
        chats,
        maxFileBytes: protectedMaxFileBytes,
        encryption,
      }),
      limits: settings.storageLimits,
    });
    const common = {
      profileId: member.profileId,
      assertCurrent: runOwner.assertCurrent,
      revalidate: async () => runOwner.assertCurrent(),
      enrollPublication: recovery.enrollPublication,
      reserveStorage: (bytes: number) =>
        storage.reserveStoredData(member.profileId, runOwner.assertCurrent, bytes),
    };
    const lifecycle: ProtectedAutomationLifecycleAuthority = {
      ...common,
      reserveReplacement: (change) =>
        storage.reserveStoredDataReplacement(member.profileId, runOwner.assertCurrent, change),
      reserveBatchReplacement: (change) =>
        storage.reserveStoredDataBatchReplacement(member.profileId, runOwner.assertCurrent, change),
      reserveRecipient: async () => assert.fail("Synthetic jobs have no followers"),
      retireStorage: (entries) =>
        storage.retiredStoredData(entries.map((removed) => ({ removed }))),
      retainUncertainCommit: recovery.retainUncertainCommit,
    };
    const reference = { profileId: member.profileId, automationId };
    const chatId = randomUUID();
    for (let index = 1; index <= 6; index++) {
      const runId = randomUUID();
      runIds.push(runId);
      assert.equal(
        (
          await writeProtectedAutomationLifecycle(
            stateDir,
            {
              ...reference,
              kind: "queue",
              runId,
              definitionRevision: 2,
              contextAccess: "isolated",
              trigger: "scheduled",
              scheduledAtMs: index * 100,
              now: index * 100,
            },
            lifecycle,
          )
        ).status,
        "committed",
      );
      assert.equal(
        (
          await writeProtectedAutomationLifecycle(
            stateDir,
            {
              ...reference,
              kind: "start",
              runId,
              chatId,
              now: index * 100 + 1,
            },
            lifecycle,
          )
        ).status,
        "committed",
      );
      const result = await commitProtectedAutomationFinishedResult(
        stateDir,
        {
          automationId,
          centralOwnerProfileId: member.profileId,
          definitionRevision: 2,
          jobId: automationId,
          runId,
          runAtMs: index * 100,
          completedAtMs: index * 100 + 2,
          automationName: definition.name,
          privateFinalText: `Synthetic result ${index}`,
          transcript: { sessionKey: "synthetic-maintenance-run", sessionId: chatId },
        },
        { ...common, retainUncertainCommit: recovery.retainUncertainResultCommit },
      );
      assert.equal(result.status, "created");
      if (result.status !== "created") {
        assert.fail("Synthetic result was not saved");
      }
      resultIds.push(result.id);
      assert.equal(
        (
          await writeProtectedAutomationLifecycle(
            stateDir,
            {
              ...reference,
              kind: "finish",
              runId,
              now: index * 100 + 3,
              outcome: { status: "succeeded", resultId: result.id },
            },
            lifecycle,
          )
        ).status,
        "committed",
      );
    }
    recovery.assertSettled();
  } finally {
    encryption.dispose();
    runOwner.release();
  }
  const settled = await command({
    ...patch,
    expectedVersion: "2",
    patch: {
      enabled: false,
      schedule: { kind: "cron", expr: "0 8 * * *", tz: "America/Los_Angeles" },
    },
  });
  assert.ok("automation" in settled && settled.automation);
  assert.equal(settled.automation.version, "3");
  assert.equal(settled.automation.enabled, false);
  const tiny = { ...settings, storageLimits: { ...settings.storageLimits, userBytes: 1 } };
  await assert.rejects(
    command({ ...create, automationId: randomUUID() }, tiny),
    /storage|space|quota/i,
  );
  const result = cli(JSON.stringify({ operation: "inspect", email: " MEMBER@example.test " }));
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(result.stdout);
  assert.equal(snapshot.profileId, member.profileId);
  assert.equal(snapshot.automations.length, 1);
  assert.equal(snapshot.automations[0].id, automationId);
  assert.equal(snapshot.automations[0].version, "3");
  assert.equal(snapshot.automations[0].enabled, false);
  assert.deepEqual(
    snapshot.automations[0].runs.map((run: { id: string }) => run.id),
    runIds.slice(1).toReversed(),
  );
  assert.deepEqual(
    snapshot.automations[0].results.map((run: { id: string }) => run.id),
    resultIds.slice(1).toReversed(),
  );
  assert.equal(snapshot.automations[0].runs[0].definitionRevision, 2);
  assert.equal(snapshot.automations[0].results[0].text, "Synthetic result 6");
  assert.ok(!result.stdout.includes(other.profileId));
  assert.deepEqual(await inspect("other@example.test"), otherBefore);
  assert.deepEqual(await listProtectedAdmissions(stateDir), membersBefore);
  assert.deepEqual(await readUserProfileSnapshot(undefined, { env: environment }), profilesBefore);
  const personal = {
    ...create,
    email: "other@example.test",
    automationId: randomUUID(),
    definition: {
      ...definition,
      model: { provider: "github-copilot", id: "gpt-6-luna" },
      thinking: "low",
      schedule: { kind: "cron", expr: "*/30 * * * *", tz: "America/Los_Angeles" },
    },
  };
  await assert.rejects(command(personal), /model/i);
  const luna = { ...withThinking(sparky, { ...sparky, reasoning: true }) };
  const personalCreated = await command(personal, settings, {
    personalModels: async (_stateDir, authority) => {
      assert.equal(authority.profileId, other.profileId);
      return [{ ...luna, provider: "github-copilot", id: "gpt-6-luna" }];
    },
  });
  assert.ok("automation" in personalCreated && personalCreated.automation);
  assert.deepEqual(personalCreated.automation.model, personal.definition.model);
  assert.equal(personalCreated.automation.thinking, "low");
  assert.equal(personalCreated.automation.enabled, false);
  const invalid = cli("{");
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stderr).error, "invalid_input");
});
