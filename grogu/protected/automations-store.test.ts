import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ProtectedAutomationDraft } from "../../packages/gateway-protocol/src/protected.js";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import {
  withExistingOpenClawStateDatabaseReadOnly,
  withOpenClawStateDatabaseReadSnapshot,
} from "../../src/state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../src/state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../src/state/openclaw-state-worker-store.js";
import {
  createProtectedAutomationWithAdmission,
  patchProtectedAutomationWithAdmission,
} from "../../src/state/protected-automation-operations.js";
import { readStoredDefinition } from "../../src/state/protected-automation-storage-codec.js";
import type {
  ProtectedAutomationCommittedBytes,
  ProtectedAutomationStoredBytes,
} from "../../src/state/protected-automations.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { addProtectedSubject, bindProtectedProfile } from "./admission-store.js";
import { bindProtectedAutomationJobWithAdmission } from "./automation-binding.test-support.js";
import { createProtectedAutomationsChatBindings } from "./automations-chat.js";
import {
  readProtectedAutomationStorageUsage,
  createProtectedAutomationRecord,
  saveProtectedAutomationPatch,
} from "./automations-store.js";
import { createProtectedAutomationCatalog } from "./automations.js";
import { createStorageAdmission } from "./capacity.js";
import { managedPersonalConnectionsId } from "./managed-research.js";
import {
  captureProtectedStateWorkerContext,
  prepareProtectedSharedState,
} from "./state-worker-context.js";

void test("protected automation records are private, bound to revisions, and survive process restart", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-records-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const issuer = "https://synthetic.example";
  const addMember = async (subject: string) => {
    assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
    const profile = await ensureCanonicalUserProfileForVerifiedIdentity(
      { issuer, subject },
      { env: { OPENCLAW_STATE_DIR: stateDir } },
    );
    assert.equal(
      await bindProtectedProfile(stateDir, { issuer, subject, profileId: profile.id }),
      true,
    );
    return profile.id;
  };
  const ownerProfileId = await addMember(randomUUID());
  const otherProfileId = await addMember(randomUUID());
  const context = () =>
    captureOpenClawStateWorkerContext({ env: { OPENCLAW_STATE_DIR: stateDir } });
  const authority = (profileId: string) => ({
    profileId,
    assertCurrent: () => {},
  });
  const definition: ProtectedAutomationDraft = {
    name: "Synthetic morning summary",
    instructions: "Summarize synthetic test material.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "research",
    model: { provider: "sparky", id: "00000000-0000-4000-8000-000000000001" },
    thinking: "low",
    contextAccess: "isolated",
    schedule: { kind: "every", everyMs: 60_000 },
  };

  const admitted: ProtectedAutomationStoredBytes[] = [];
  const committed: ProtectedAutomationCommittedBytes[] = [];
  await assert.rejects(
    createProtectedAutomationWithAdmission(
      context(),
      { profileId: ownerProfileId, definition, now: Date.now() },
      {
        ...authority(ownerProfileId),
        admitStorage: () => {
          throw new Error("Synthetic storage refusal");
        },
      },
    ),
    /Synthetic storage refusal/u,
  );
  assert.deepEqual(
    await executeOpenClawStateWorker(context(), {
      type: "protectedAutomations.list",
      input: { profileId: ownerProfileId },
    }),
    [],
  );
  const created = await createProtectedAutomationWithAdmission(
    context(),
    { profileId: ownerProfileId, definition, now: Date.now() },
    {
      ...authority(ownerProfileId),
      admitStorage: (facts) => admitted.push(facts),
      onStorageCommitted: (facts) => committed.push(facts),
    },
  );
  assert.equal(created.status, "created");
  if (created.status !== "created") {
    return;
  }
  assert.match(
    created.automation.id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(created.automation.visibility, "private");
  assert.equal(created.automation.definitionRevision, 1);
  assert.equal(created.automation.enabled, false);
  assert.equal(created.automation.relation, "owner");
  const definitionBytes = Buffer.byteLength(JSON.stringify(definition), "utf8");
  assert.deepEqual(admitted, [
    {
      automationId: created.automation.id,
      currentStoredBytes: 0,
      nextStoredBytes: definitionBytes,
    },
  ]);
  assert.deepEqual(committed, [{ ...admitted[0], committedStoredBytes: definitionBytes }]);
  assert.equal(
    (await readProtectedAutomationStorageUsage(stateDir, ownerProfileId, () => {}))
      .profileDefinitionBytes,
    definitionBytes,
  );
  const updatedDefinition = { ...definition, instructions: "Updated synthetic instructions." };
  const updatedBytes = Buffer.byteLength(JSON.stringify(updatedDefinition), "utf8");
  const committedRevisions: number[] = [];
  const updated = await patchProtectedAutomationWithAdmission(
    context(),
    {
      profileId: ownerProfileId,
      automationId: created.automation.id,
      expectedRevision: 1,
      definition: updatedDefinition,
      now: Date.now(),
    },
    {
      ...authority(ownerProfileId),
      admitStorage: (facts) => admitted.push(facts),
      onStorageCommitted: (facts) => committed.push(facts),
      onDefinitionCommitted: (revision) => committedRevisions.push(revision),
    },
  );
  assert.equal(updated.status, "updated");
  assert.deepEqual(committedRevisions, [2]);
  assert.deepEqual(admitted[1], {
    automationId: created.automation.id,
    currentStoredBytes: definitionBytes,
    nextStoredBytes: updatedBytes,
  });
  assert.deepEqual(committed[1], { ...admitted[1], committedStoredBytes: updatedBytes });
  assert.deepEqual(
    (
      await executeOpenClawStateWorker(context(), {
        type: "protectedAutomations.list",
        input: { profileId: ownerProfileId },
      })
    ).map(({ id }) => id),
    [created.automation.id],
  );
  assert.deepEqual(
    await executeOpenClawStateWorker(context(), {
      type: "protectedAutomations.list",
      input: { profileId: otherProfileId },
    }),
    [],
  );
  assert.deepEqual(
    await executeOpenClawStateWorker(context(), {
      type: "protectedAutomations.list",
      input: { profileId: "inactive-member" },
    }),
    [],
  );
  assert.equal(
    await executeOpenClawStateWorker(context(), {
      type: "protectedAutomations.read",
      input: { profileId: otherProfileId, automationId: created.automation.id },
    }),
    undefined,
  );
  assert.equal(
    await executeOpenClawStateWorker(context(), {
      type: "protectedAutomations.read",
      input: { profileId: "inactive-member", automationId: created.automation.id },
    }),
    undefined,
  );
  const sharingRef = {
    profileId: otherProfileId,
    automationId: created.automation.id,
    storageOverheadBytes: 0,
  };
  assert.ok(
    await executeOpenClawStateWorker(context(), {
      type: "protectedSharing.publishAutomation",
      input: { ...sharingRef, profileId: ownerProfileId, now: 1 },
    }),
  );
  assert.equal(
    (
      await executeOpenClawStateWorker(context(), {
        type: "protectedAutomations.read",
        input: { profileId: ownerProfileId, automationId: created.automation.id },
      })
    )?.id,
    created.automation.id,
  );
  for (const following of [false, true]) {
    if (following) {
      assert.ok(
        await executeOpenClawStateWorker(context(), {
          type: "protectedSharing.followAutomation",
          input: { ...sharingRef, now: 2 },
        }),
      );
    }
    assert.deepEqual(
      await executeOpenClawStateWorker(context(), {
        type: "protectedAutomations.list",
        input: { profileId: otherProfileId },
      }),
      [],
    );
    assert.equal(
      await executeOpenClawStateWorker(context(), {
        type: "protectedAutomations.read",
        input: sharingRef,
      }),
      undefined,
    );
  }
  await executeOpenClawStateWorker(context(), {
    type: "protectedSharing.unfollowAutomation",
    input: sharingRef,
  });
  assert.equal(
    await executeOpenClawStateWorker(context(), {
      type: "protectedAutomations.read",
      input: sharingRef,
    }),
    undefined,
  );
  assert.ok(
    await executeOpenClawStateWorker(context(), {
      type: "protectedSharing.followAutomation",
      input: { ...sharingRef, now: 3 },
    }),
  );
  assert.ok(
    await executeOpenClawStateWorker(context(), {
      type: "protectedSharing.unpublishAutomation",
      input: { ...sharingRef, profileId: ownerProfileId },
    }),
  );
  assert.equal(
    await executeOpenClawStateWorker(context(), {
      type: "protectedAutomations.read",
      input: sharingRef,
    }),
    undefined,
  );
  assert.deepEqual(
    await createProtectedAutomationWithAdmission(
      context(),
      { profileId: "inactive-member", definition, now: Date.now() },
      authority("inactive-member"),
    ),
    { status: "member_inactive" },
  );

  const jobId = `cron_${randomUUID()}`;
  const bindingInput = {
    profileId: ownerProfileId,
    automationId: created.automation.id,
    jobId,
    definitionRevision: 2,
  };
  const binding = await bindProtectedAutomationJobWithAdmission(
    context(),
    { ...bindingInput, now: Date.now() },
    authority(ownerProfileId),
  );
  assert.equal(binding.status, "bound");
  assert.equal(
    (
      await bindProtectedAutomationJobWithAdmission(
        context(),
        { ...bindingInput, definitionRevision: 3, now: Date.now() },
        authority(ownerProfileId),
      )
    ).status,
    "definition_revision_mismatch",
  );
  assert.equal(
    (
      await bindProtectedAutomationJobWithAdmission(
        context(),
        { ...bindingInput, profileId: otherProfileId, now: Date.now() },
        authority(otherProfileId),
      )
    ).status,
    "owner_mismatch",
  );
  assert.equal(
    (
      await bindProtectedAutomationJobWithAdmission(
        context(),
        { ...bindingInput, jobId: `cron_${randomUUID()}`, now: Date.now() },
        authority(ownerProfileId),
      )
    ).status,
    "binding_conflict",
  );
  const storedBinding = await executeOpenClawStateWorker(context(), {
    type: "protectedAutomations.readJobBinding",
    input: { jobId },
  });
  assert.equal(storedBinding?.jobId, jobId);
  assert.equal(storedBinding?.automationId, created.automation.id);
  assert.equal(storedBinding?.centralOwnerProfileId, ownerProfileId);
  assert.equal(storedBinding?.definitionRevision, 2);
  assert.ok(Number.isSafeInteger(storedBinding?.createdAt));
  assert.ok(Number.isSafeInteger(storedBinding?.updatedAt));

  const usage = await readProtectedAutomationStorageUsage(stateDir, ownerProfileId, () => {});
  const retryDefinition = { ...definition, contextAccess: "member" as const };
  const createBytes = Buffer.byteLength(JSON.stringify(retryDefinition), "utf8") + 4096;
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const admission = createStorageAdmission({
    stateDir,
    usersRoot: await root(stateDir),
    encryption,
    maxFileBytes: 1024,
    limits: {
      globalBytes: usage.totalDefinitionBytes + usage.totalRecords * 4096 + 16 * 1024 + createBytes,
      userBytes:
        usage.profileDefinitionBytes + usage.profileRecords * 4096 + 16 * 1024 + createBytes,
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
    automationUsage: readProtectedAutomationStorageUsage.bind(null, stateDir),
  });
  const heldTurn = await admission(ownerProfileId, () => {}, "turn");
  try {
    const failedCreate = await admission("inactive-member", () => {}, "automation");
    try {
      assert.equal(
        await createProtectedAutomationRecord(
          stateDir,
          { profileId: "inactive-member", definition: retryDefinition, now: Date.now() },
          authority("inactive-member"),
          failedCreate,
        ),
        undefined,
      );
    } finally {
      failedCreate.release();
    }
    const retryCreate = await admission(ownerProfileId, () => {}, "automation");
    try {
      const retried = await createProtectedAutomationRecord(
        stateDir,
        { profileId: ownerProfileId, definition: retryDefinition, now: Date.now() },
        authority(ownerProfileId),
        retryCreate,
      );
      assert.equal(retried?.name, definition.name);
    } finally {
      retryCreate.release();
    }
  } finally {
    heldTurn.release();
  }

  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "--input-type=module",
      "--eval",
      [
        'import { captureOpenClawStateWorkerContext } from "./src/state/openclaw-state-worker-context.ts";',
        'import { executeOpenClawStateWorker } from "./src/state/openclaw-state-worker-store.ts";',
        "const context = captureOpenClawStateWorkerContext({",
        "  env: { OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR },",
        "});",
        "const record = await executeOpenClawStateWorker(context, {",
        '  type: "protectedAutomations.read",',
        "  input: {",
        "    profileId: process.env.AUTOMATION_PROFILE_ID,",
        "    automationId: process.env.AUTOMATION_ID,",
        "  },",
        "});",
        "console.log(JSON.stringify(record));",
      ].join("\n"),
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: stateDir,
        AUTOMATION_PROFILE_ID: ownerProfileId,
        AUTOMATION_ID: created.automation.id,
      },
    },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).id, created.automation.id);

  const isolated = await createProtectedAutomationWithAdmission(
    context(),
    {
      profileId: ownerProfileId,
      definition: { ...definition, contextAccess: "isolated" },
      now: Date.now(),
    },
    authority(ownerProfileId),
  );
  assert.equal(isolated.status, "created");
  if (isolated.status !== "created") {
    return;
  }
  const edited = await patchProtectedAutomationWithAdmission(
    context(),
    {
      profileId: ownerProfileId,
      automationId: isolated.automation.id,
      expectedRevision: 1,
      definition: { ...definition, name: "Edited isolated automation" },
      now: Date.now(),
    },
    authority(ownerProfileId),
  );
  assert.equal(edited.status, "updated");
  if (edited.status === "updated") {
    assert.equal(edited.automation.definition.contextAccess, "isolated");
  }
  if (edited.status !== "updated") {
    return;
  }
  const upgraded = await patchProtectedAutomationWithAdmission(
    context(),
    {
      profileId: ownerProfileId,
      automationId: isolated.automation.id,
      expectedRevision: 2,
      definition: { ...edited.automation.definition, contextAccess: "member" },
      now: edited.automation.updatedAt + 1000,
    },
    authority(ownerProfileId),
  );
  assert.equal(upgraded.status, "updated");
  if (upgraded.status === "updated") {
    assert.equal(upgraded.automation.id, isolated.automation.id);
    assert.equal(upgraded.automation.definition.contextAccess, "member");
    assert.equal(upgraded.automation.definitionRevision, 3);
    assert.equal(upgraded.automation.updatedAt, edited.automation.updatedAt);
    assert.deepEqual(
      upgraded.automation.definition.schedule,
      edited.automation.definition.schedule,
    );
  }

  const managedId = managedPersonalConnectionsId(ownerProfileId);
  assert.equal(
    (
      await createProtectedAutomationWithAdmission(
        context(),
        {
          profileId: ownerProfileId,
          automationId: managedId,
          definition: { ...definition, contextAccess: "member", name: "Personal Connections" },
          now: Date.now(),
        },
        authority(ownerProfileId),
      )
    ).status,
    "created",
  );
  const chat = (profileId: string) =>
    createProtectedAutomationsChatBindings({
      stateDir,
      authority: authority(profileId),
      revalidate: async () => {},
      proposalModelIds: [],
      modelDefault: async () => undefined,
      validationCatalog: async () => assert.fail("A managed job must not be editable in chat."),
      publishProposal: async () => assert.fail("A managed job must not produce an edit card."),
      present: (automation) => ({ ...automation, nextCheckAt: null }),
    });
  const mine = await chat(ownerProfileId).list({ limit: 1 });
  assert.partialDeepStrictEqual(mine, {
    managedAutomations: [{ name: "Personal Connections", enabled: false }],
    writeApplied: false,
  });
  assert.equal(mine.automations.length, 1);
  assert.notEqual(mine.automations[0]?.id, managedId);
  assert.partialDeepStrictEqual(await chat(otherProfileId).list({}), { managedAutomations: [] });
  assert.deepEqual(
    await chat(ownerProfileId).proposePatch({
      automationId: managedId,
      expectedVersion: "1",
      patch: { whenToNotify: "Never." },
    }),
    { status: "not_found", writeApplied: false },
  );
});

void test("encrypted automation writes admit and settle actual stored bytes", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "protected-automation-storage-"));
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "key");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
  const previousKey = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyPath;
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
  };
  t.after(async () => {
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(env));
    if (previousKey === undefined) {
      delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
    } else {
      process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = previousKey;
    }
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    await rm(home, { recursive: true, force: true });
  });
  await prepareProtectedSharedState(stateDir, () => {});
  const issuer = "https://synthetic.example";
  const subject = randomUUID();
  assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
  const profile = await ensureCanonicalUserProfileForVerifiedIdentity({ issuer, subject }, { env });
  assert.equal(
    await bindProtectedProfile(stateDir, { issuer, subject, profileId: profile.id }),
    true,
  );
  const definition: ProtectedAutomationDraft = {
    name: "Synthetic encrypted automation",
    instructions: "Summarize synthetic material.",
    whenToNotify: "Only when useful.",
    agentId: "research",
    model: { provider: "sparky", id: "00000000-0000-4000-8000-000000000001" },
    thinking: "low",
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const context = captureProtectedStateWorkerContext(stateDir);
  const admitted: ProtectedAutomationStoredBytes[] = [];
  const committed: ProtectedAutomationCommittedBytes[] = [];
  const authority = {
    profileId: profile.id,
    assertCurrent: () => {},
    admitStorage: (facts: ProtectedAutomationStoredBytes) => admitted.push(facts),
    onStorageCommitted: (facts: ProtectedAutomationCommittedBytes) => committed.push(facts),
  };
  await assert.rejects(
    createProtectedAutomationWithAdmission(
      context,
      { profileId: profile.id, definition, now: 1 },
      {
        ...authority,
        admitStorage: () => {
          throw new Error("storage refused");
        },
      },
    ),
    /storage refused/u,
  );
  let revoked = false;
  const aborted: ProtectedAutomationStoredBytes[] = [];
  await assert.rejects(
    createProtectedAutomationWithAdmission(
      context,
      { profileId: profile.id, definition, now: 1 },
      {
        profileId: profile.id,
        assertCurrent: () => {
          if (revoked) {
            throw new Error("member authority revoked");
          }
        },
        admitStorage: () => {
          revoked = true;
        },
        onStorageAborted: (facts) => aborted.push(facts),
      },
    ),
    /member authority revoked/u,
  );
  assert.equal(aborted.length, 1);
  assert.deepEqual(
    await executeOpenClawStateWorker(context, {
      type: "protectedAutomations.list",
      input: { profileId: profile.id },
    }),
    [],
  );
  const pacedDefinition = { ...definition, pacing: { minMs: 60_000, maxMs: 90_000 } };
  const created = await createProtectedAutomationWithAdmission(
    context,
    { profileId: profile.id, definition: pacedDefinition, now: 2 },
    authority,
  );
  assert.equal(created.status, "created");
  if (created.status !== "created") {
    return;
  }
  assert.deepEqual(created.automation.definition, pacedDefinition);
  const readStored = () => {
    const database = new DatabaseSync(resolveOpenClawStateSqlitePath(env), { readOnly: true });
    try {
      return database
        .prepare(
          "SELECT definition_json, length(CAST(definition_json AS BLOB)) AS bytes FROM protected_automations WHERE id = ?",
        )
        .get(created.automation.id);
    } finally {
      database.close();
    }
  };
  const stored = readStored();
  assert.ok(
    stored && typeof stored.definition_json === "string" && typeof stored.bytes === "number",
  );
  assert.equal(stored.definition_json.includes(definition.instructions), false);
  assert.equal(admitted[0]?.currentStoredBytes, 0);
  const chargedBytes = stored.bytes + 16;
  assert.equal(admitted[0]?.nextStoredBytes, chargedBytes);
  assert.equal(committed[0]?.committedStoredBytes, chargedBytes);
  assert.equal(
    (await readProtectedAutomationStorageUsage(stateDir, profile.id, () => {}))
      .profileDefinitionBytes,
    chargedBytes,
  );
  // A pre-pacing reader selects only the old encrypted JSON, not the new bound columns.
  const readFromDatabase = () =>
    withExistingOpenClawStateDatabaseReadOnly(
      ({ db }) => {
        const row = db
          .prepare("SELECT id, definition_json FROM protected_automations WHERE id = ?")
          .get(created.automation.id);
        assert.ok(row && typeof row.id === "string" && typeof row.definition_json === "string");
        return JSON.parse(
          readStoredDefinition(db, { id: row.id, definition_json: row.definition_json }),
        );
      },
      { path: resolveOpenClawStateSqlitePath(env), env },
    );
  assert.deepEqual(readFromDatabase(), definition);
  await assert.rejects(
    patchProtectedAutomationWithAdmission(
      context,
      {
        profileId: profile.id,
        automationId: created.automation.id,
        expectedRevision: 1,
        definition: { ...definition, pacing: { minMs: 61_000, maxMs: 90_000 } },
        now: 3,
      },
      authority,
    ),
    /pacing range/u,
  );
  const changedDefinition = { ...definition, instructions: "An updated synthetic instruction." };
  const result = await patchProtectedAutomationWithAdmission(
    context,
    {
      profileId: profile.id,
      automationId: created.automation.id,
      expectedRevision: 1,
      definition: changedDefinition,
      now: 3,
    },
    authority,
  );
  assert.equal(result.status, "updated");
  const updated = readStored();
  assert.equal(admitted[1]?.currentStoredBytes, chargedBytes);
  assert.equal(admitted[1]?.nextStoredBytes, updated?.bytes);
  assert.equal(committed[1]?.committedStoredBytes, updated?.bytes);
  assert.equal(
    (
      await executeOpenClawStateWorker(context, {
        type: "protectedAutomations.read",
        input: { profileId: profile.id, automationId: created.automation.id },
      })
    )?.definition.instructions,
    changedDefinition.instructions,
  );
  assert.deepEqual(readFromDatabase(), changedDefinition);
  assert.deepEqual(
    await withOpenClawStateDatabaseReadSnapshot(async () => readFromDatabase(), {
      path: resolveOpenClawStateSqlitePath(env),
      env,
    }),
    changedDefinition,
  );

  const follow = {
    profileId: profile.id,
    automationId: created.automation.id,
    expectedRevision: 2,
    expectedResearchTopicIds: [],
    topicsOnly: true,
    definition: { ...changedDefinition, researchTopicIds: ["course-watch"] },
    now: 4,
  };
  const followed = await patchProtectedAutomationWithAdmission(context, follow, authority);
  assert.equal(followed.status, "updated");
  if (followed.status === "updated") {
    assert.equal(followed.automation.definitionRevision, 2);
    assert.equal(followed.automation.updatedAt, 3);
    assert.deepEqual(followed.automation.definition.researchTopicIds, ["course-watch"]);
  }
  const stale = await patchProtectedAutomationWithAdmission(
    context,
    { ...follow, definition: { ...changedDefinition, researchTopicIds: ["other-watch"] } },
    authority,
  );
  assert.equal(stale.status, "version_mismatch");
  const ordinaryEdit = await patchProtectedAutomationWithAdmission(
    context,
    {
      profileId: profile.id,
      automationId: created.automation.id,
      expectedRevision: 2,
      definition: { ...changedDefinition, name: "Renamed automation" },
      now: 5,
    },
    authority,
  );
  assert.equal(ordinaryEdit.status, "updated");
  if (ordinaryEdit.status === "updated") {
    assert.equal(ordinaryEdit.automation.definitionRevision, 3);
    assert.deepEqual(ordinaryEdit.automation.definition.researchTopicIds, ["course-watch"]);
  }

  const legacy = await createProtectedAutomationWithAdmission(
    context,
    { profileId: profile.id, definition: { ...definition, agentId: "travel" }, now: 4 },
    authority,
  );
  assert.equal(legacy.status, "created");
  if (legacy.status !== "created") {
    return;
  }
  const { id: automationId } = legacy.automation;
  const enabled = await patchProtectedAutomationWithAdmission(
    context,
    { profileId: profile.id, automationId, expectedRevision: 1, enabled: true, now: 5 },
    authority,
  );
  assert.equal(enabled.status, "updated");
  const catalog = createProtectedAutomationCatalog({
    agents: {
      defaultAgentId: "grogu",
      agents: [{ id: "grogu", name: "Grogu", description: "Test agent", tools: [] }],
    },
    models: [
      { ...definition.model, label: "Synthetic", thinking: { levels: ["low"], default: "low" } },
    ],
  });
  assert.ok(catalog);
  const retainedDefinition = {
    ...changedDefinition,
    model: { provider: "github-copilot" as const, id: "gpt-6-luna" },
    schedule: { kind: "cron" as const, expr: "*/15 * * * *", tz: "America/Los_Angeles" },
    pacing: undefined,
  };
  const retained = await createProtectedAutomationWithAdmission(
    context,
    { profileId: profile.id, definition: retainedDefinition, now: 5 },
    authority,
  );
  assert.equal(retained.status, "created");
  if (retained.status !== "created") {
    return;
  }
  const edit = (patch: Parameters<typeof saveProtectedAutomationPatch>[1]["patch"]) =>
    saveProtectedAutomationPatch(
      stateDir,
      {
        automationId: retained.automation.id,
        expectedVersion: "1",
        patch,
        catalog,
        retainedAgent: (id) => ({ id }),
      },
      authority,
      {
        revalidate: async () => {},
        admitStorage: async () => ({
          chargeAutomationPatch() {},
          settleAutomationPatch() {},
          assertResult() {},
          release() {},
        }),
      },
    );
  assert.equal((await edit({ thinking: "medium" })).status, "invalid");
  assert.equal((await edit({ schedule: retainedDefinition.schedule })).status, "invalid");
  const saved = await edit({ instructions: "Keep the existing model and cadence." });
  assert.equal(saved.status, "updated");
  if (saved.status === "updated") {
    assert.equal(saved.automation.instructions, "Keep the existing model and cadence.");
    assert.deepEqual(saved.automation.model, retainedDefinition.model);
    assert.deepEqual(saved.automation.schedule, retainedDefinition.schedule);
  }
  const paused = await saveProtectedAutomationPatch(
    stateDir,
    {
      automationId,
      expectedVersion: "2",
      patch: { enabled: false },
      catalog,
      retainedAgent: () => undefined,
    },
    authority,
    {
      revalidate: async () => {},
      admitStorage: async () => ({
        chargeAutomationPatch() {},
        settleAutomationPatch() {},
        assertResult() {},
        release() {},
      }),
    },
  );
  assert.equal(paused.status, "updated");
  if (paused.status === "updated") {
    assert.equal(paused.automation.enabled, false);
  }
});
