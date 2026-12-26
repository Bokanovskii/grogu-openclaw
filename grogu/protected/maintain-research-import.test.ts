import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import { ResearchLedger } from "../plugins/research-topics/ledger.js";
import { parseRequest, researchInactivityRule } from "../plugins/research-topics/schema.js";
import {
  addProtectedSubject,
  bindProtectedAdmission,
  bindProtectedProfile,
} from "./admission-store.js";
import { createProtectedAutomationStorageRecoveryOwner } from "./automation-storage-recovery.js";
import {
  backfillProtectedResearchTopicEnds,
  backfillProtectedResearchTopicTitles,
  importProtectedResearchTopics,
} from "./maintain-research-import.js";
import {
  createProtectedResearchStorage,
  protectedResearchDatabasePath,
} from "./research-storage.js";
import { parseRuntimeSettings, sparkyRef } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { provisionProtectedStorageKeyAndMigrate } from "./storage-key.js";

void test("personal Research import copies only the owner's topics into their member lane once", async (t) => {
  const home = path.resolve(".artifacts", `research-import-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const personalDir = path.join(home, "personal");
  for (const directory of [
    home,
    stateDir,
    personalDir,
    path.join(home, "config"),
    path.join(home, "secrets"),
  ]) {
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
  const addMember = async (email: string) => {
    const identity = { issuer: settings.accessIssuer, subject: randomUUID() };
    assert.equal(await addProtectedSubject(stateDir, identity), "added");
    assert.ok(
      await bindProtectedAdmission(
        stateDir,
        { ...identity, email },
        setupOwner.assertCurrent,
        () => {},
      ),
    );
    const profile = await ensureCanonicalUserProfileForVerifiedIdentity(identity, {
      env: environment,
    });
    assert.ok(await bindProtectedProfile(stateDir, { ...identity, profileId: profile.id }));
    return profile.id;
  };
  let owner: string;
  let other: string;
  try {
    await provisionProtectedStorageKeyAndMigrate(setupOwner.assertCurrent);
    owner = await addMember("owner@example.test");
    other = await addMember("other@example.test");
  } finally {
    setupOwner.release();
  }

  const sourceLedger = path.join(personalDir, "ledger.sqlite");
  const personal = new ResearchLedger(
    sourceLedger,
    fileURLToPath(new URL("../plugins/research-topics/index.ts", import.meta.url)),
  );
  const personalRequest = (value: unknown) =>
    personal.run(
      (scope) =>
        scope.execute({
          type: "request",
          input: {
            request: parseRequest(value),
            now: 1_000,
            caller: { sessionKey: "agent:main:telegram", sessionId: "personal-chat" },
            mainSession: { sessionKey: "agent:main:main", sessionId: "personal-main" },
          },
        }),
      () => {},
      true,
    );
  const alpha = {
    id: "alpha",
    title: "Alpha goal",
    brief: "Synthetic brief",
    why: "Synthetic reason",
    notes: "Synthetic notes",
    priority: "high",
    purpose: "watch",
    workState: "monitoring",
    monitoringReason: "Waiting for a synthetic release",
    nextDueAtMs: 5_000,
    completionRule: "Stop when released.",
    origin: "noticed",
    notifyBar: "Only material changes.",
    aliases: ["alpha alias"],
    tags: ["synthetic"],
  };
  try {
    await personalRequest({ action: "add", ...alpha });
    await personalRequest({
      action: "add",
      id: "beta",
      title: "Beta goal",
      completionRule: "Stop when answered.",
    });
    await personalRequest({
      action: "complete",
      id: "beta",
      expectedRevision: 1,
      reason: "Answered.",
    });
    await personalRequest({ action: "add", id: "delta", title: "Availability lead" });
    await personalRequest({ action: "add", id: "gamma", title: "Forgotten goal" });
    await personalRequest({ action: "forget", id: "gamma", expectedRevision: 1 });
  } finally {
    await personal.close();
  }
  const sourceBytes = await readFile(sourceLedger);
  const sourceMtime = (await stat(sourceLedger)).mtimeMs;
  const sourceFiles = await readdir(personalDir);

  const memberLane = protectedResearchDatabasePath(stateDir, owner, "member");
  const command = async (input: unknown) => {
    // Each CLI invocation starts with fresh workers, unlike this shared-process fixture.
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
    await closeOpenClawAgentDatabasesAsync(stateDir);
    return importProtectedResearchTopics(settings, input);
  };
  const dryRun = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "research-import", "--json"],
    {
      env: process.env,
      input: JSON.stringify({ email: "OWNER@example.test", sourceLedger, dryRun: true }),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout), {
    dryRun: true,
    imported: ["alpha", "beta", "delta"],
    exists: [],
    skipped: [],
  });
  assert.equal(existsSync(memberLane), false);

  const input = { email: "owner@example.test", sourceLedger };
  assert.deepEqual(await command(input), {
    dryRun: false,
    imported: ["alpha", "beta", "delta"],
    exists: [],
    skipped: [],
  });
  assert.deepEqual(await command(input), {
    dryRun: false,
    imported: [],
    exists: ["alpha", "beta", "delta"],
    skipped: [],
  });

  const repair = {
    email: input.email,
    endStates: [
      {
        lane: "member",
        id: "delta",
        expectedRevision: 1,
        completionRule: "The source confirms whether this lead is available.",
      },
    ],
  };
  await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
  await closeOpenClawAgentDatabasesAsync(stateDir);
  await assert.rejects(
    backfillProtectedResearchTopicEnds(settings, {
      ...repair,
      endStates: [{ ...repair.endStates[0]!, expectedRevision: 2 }],
    }),
    /Reload the active topic/u,
  );
  await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
  await closeOpenClawAgentDatabasesAsync(stateDir);
  assert.deepEqual(await backfillProtectedResearchTopicEnds(settings, repair), {
    dryRun: false,
    topics: [{ lane: "member", id: "delta", expectedRevision: 1 }],
  });
  const rename = {
    email: input.email,
    titles: [{ lane: "member", id: "alpha", expectedRevision: 1, title: "Alpha research lead" }],
  };
  await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
  await closeOpenClawAgentDatabasesAsync(stateDir);
  await assert.rejects(
    backfillProtectedResearchTopicTitles(settings, {
      ...rename,
      titles: [{ ...rename.titles[0]!, title: "A title with too many words" }],
      dryRun: true,
    }),
    /2–5 words/u,
  );
  await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
  await closeOpenClawAgentDatabasesAsync(stateDir);
  assert.deepEqual(await backfillProtectedResearchTopicTitles(settings, rename), {
    dryRun: false,
    topics: [{ lane: "member", id: "alpha", expectedRevision: 1 }],
  });

  const readOwner = await acquireProtectedStateOwner(stateDir);
  assert.ok(readOwner);
  const recovery = createProtectedAutomationStorageRecoveryOwner(readOwner.assertCurrent);
  const research = createProtectedResearchStorage({
    stateDir,
    assertCurrent: readOwner.assertCurrent,
    admit: async () => assert.fail("Reads need no storage admission"),
    retireStoredData: () => assert.fail("Reads retire nothing"),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  try {
    const authority = {
      profileId: owner,
      assertCurrent: readOwner.assertCurrent,
      revalidate: async () => readOwner.assertCurrent(),
    };
    const get = (id: string) =>
      research.ledger(authority, "member").run(
        (scope) =>
          scope.execute({
            type: "request",
            input: { request: { action: "lookup", id }, now: Date.now() },
          }),
        readOwner.assertCurrent,
        false,
      );
    const listed = await research
      .ledger(authority, "member")
      .listTopics({ limit: 50 }, readOwner.assertCurrent);
    assert.deepEqual(
      listed.topics.map((topic) => [topic.id, topic.revision, topic.status]),
      [
        ["alpha", 2, "active"],
        ["beta", 1, "active"],
        ["delta", 2, "active"],
      ],
    );
    const imported = await get("alpha");
    assert.ok(imported && typeof imported === "object" && "brief" in imported);
    assert.equal(imported.brief, `${alpha.brief}\n\n## Original topic title\n\n${alpha.title}`);
    assert.deepEqual(imported, {
      ...imported,
      ...alpha,
      title: "Alpha research lead",
      brief: imported.brief,
      completionRule: `${alpha.completionRule} ${researchInactivityRule}`,
      status: "active",
      sessionRefs: [],
      sources: [],
      destinations: [],
    });
    assert.equal(
      (await research.ledger(authority, "member").readTopicDetail("delta", readOwner.assertCurrent))
        ?.completionRule,
      repair.endStates[0]!.completionRule,
    );
    assert.deepEqual(
      await research.ledger(authority, "isolated").listTopics({ limit: 1 }, () => {}),
      { topics: [], nextCursor: null },
    );
  } finally {
    await research.close();
    recovery.close();
    readOwner.release();
  }
  assert.equal(existsSync(protectedResearchDatabasePath(stateDir, other, "member")), false);
  assert.equal(existsSync(protectedResearchDatabasePath(stateDir, owner, "isolated")), false);
  assert.deepEqual(await readFile(sourceLedger), sourceBytes);
  assert.equal((await stat(sourceLedger)).mtimeMs, sourceMtime);
  assert.deepEqual(await readdir(personalDir), sourceFiles);
});
