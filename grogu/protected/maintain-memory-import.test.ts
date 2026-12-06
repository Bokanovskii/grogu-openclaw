import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createMemberMemoryNoteReader } from "../../extensions/memory-core/api.js";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import {
  addProtectedSubject,
  bindProtectedAdmission,
  bindProtectedProfile,
} from "./admission-store.js";
import { ProtectedError } from "./errors.js";
import { importProtectedMemoryNotes } from "./maintain-memory-import.js";
import { createMemberMemoryReadFiles } from "./memory-files.js";
import { parseRuntimeSettings, sparkyRef } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import {
  provisionProtectedStorageKeyAndMigrate,
  requireProtectedStorageEncryption,
} from "./storage-key.js";

void test("personal memory import copies only safe owner notes into Alcove memory once", async (t) => {
  const home = path.resolve(".artifacts", `memory-import-${randomUUID()}`);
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
  const ownerSubject = randomUUID();
  const delegationFile = path.join(home, "secrets", "copilot-requests-pat");
  await writeFile(delegationFile, "github_pat_syntheticDelegation", { mode: 0o600 });
  const settings = parseRuntimeSettings({
    origin: "https://chat.bokanovski.com",
    accessIssuer: "https://synthetic.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    port: 19789,
    stateDir,
    allowedSubjects: [],
    ownerSubject,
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
  const addMember = async (email: string, subject: string) => {
    const identity = { issuer: settings.accessIssuer, subject };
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
  try {
    await provisionProtectedStorageKeyAndMigrate(setupOwner.assertCurrent);
    owner = await addMember("owner@example.test", ownerSubject);
    await addMember("other@example.test", randomUUID());
  } finally {
    setupOwner.release();
  }

  const writeExport = async (name: string, notes: { path: string; content: string }[]) => {
    const file = path.join(personalDir, name);
    const bytes = Buffer.from(
      JSON.stringify({ format: "grogu-personal-memory-export", version: 1, notes }),
    );
    await writeFile(file, bytes);
    return { sourceExport: file, sha256: createHash("sha256").update(bytes).digest("hex") };
  };
  const safe = [
    { path: "MEMORY.md", content: "# Memory\n\nPrefers concise answers.\n" },
    { path: "USER.md", content: "Lives in a synthetic city.\n" },
    { path: "memory/2026-11-01.md", content: "Synthetic daily note.\n" },
  ];
  const source = await writeExport("export.json", [
    ...safe,
    {
      path: "memory/keys.md",
      content: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF\n",
    },
    { path: "DREAMS.md", content: "Dream diary.\n" },
    { path: "memory/../escape.md", content: "Escape.\n" },
    { path: "memory/empty.md", content: " \n" },
  ]);
  const sourceBytes = await readFile(source.sourceExport);
  const sourceMtime = (await stat(source.sourceExport)).mtimeMs;
  const skipped = [
    { path: "DREAMS.md", reason: "Not a personal memory note path." },
    { path: "memory/../escape.md", reason: "Not a personal memory note path." },
    { path: "memory/empty.md", reason: "Note is empty." },
    {
      path: "memory/keys.md",
      reason:
        "Note looks like it contains a credential or secret. Remove it from the export and rerun.",
    },
  ];
  const command = async (input: unknown) => {
    // Each CLI invocation starts with fresh workers, unlike this shared-process fixture.
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
    await closeOpenClawAgentDatabasesAsync(stateDir);
    return importProtectedMemoryNotes(settings, input);
  };
  const refusal = async (input: unknown, code: string) =>
    await assert.rejects(command(input), (error: unknown) => {
      assert.ok(error instanceof ProtectedError, String(error));
      assert.equal(error.code, code);
      return true;
    });

  await refusal(
    { email: "owner@example.test", ...source, sha256: "0".repeat(64) },
    "source_hash_mismatch",
  );
  await refusal({ email: "other@example.test", ...source }, "owner_only");

  const userDirectory = path.join(stateDir, "users", authorizedUserFilesDirectory(owner));
  const dryRun = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "memory-import", "--json"],
    {
      env: process.env,
      input: JSON.stringify({ email: "OWNER@example.test", ...source, dryRun: true }),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout), {
    dryRun: true,
    imported: ["MEMORY.md", "USER.md", "memory/2026-11-01.md"],
    exists: [],
    skipped,
  });
  assert.equal(existsSync(userDirectory), false);

  const input = { email: "owner@example.test", ...source };
  assert.deepEqual(await command(input), {
    dryRun: false,
    imported: ["MEMORY.md", "USER.md", "memory/2026-11-01.md"],
    exists: [],
    skipped,
  });
  assert.deepEqual(await command(input), {
    dryRun: false,
    imported: [],
    exists: ["MEMORY.md", "USER.md", "memory/2026-11-01.md"],
    skipped,
  });
  const changed = await writeExport("changed.json", [
    { path: "MEMORY.md", content: "A different memory.\n" },
  ]);
  assert.deepEqual(await command({ email: "owner@example.test", ...changed }), {
    dryRun: false,
    imported: [],
    exists: [],
    skipped: [{ path: "MEMORY.md", reason: "A different imported note already exists." }],
  });

  const readOwner = await acquireProtectedStateOwner(stateDir);
  assert.ok(readOwner);
  const encryption = requireProtectedStorageEncryption();
  const files = await createAuthorizedUserFiles({
    usersRoot: await root(path.join(stateDir, "users")),
    profileId: owner,
    assertCurrent: readOwner.assertCurrent,
    maxBytes: null,
    encryption,
  });
  try {
    const notes = createMemberMemoryNoteReader(createMemberMemoryReadFiles(files));
    const importedPath = (notePath: string) => `memory/imports/personal-grogu/${notePath}`;
    assert.deepEqual(
      (await notes.list()).map((note) => note.path).toSorted(),
      safe.map((note) => importedPath(note.path)).toSorted(),
    );
    for (const note of safe) {
      assert.equal(await notes.readFull(importedPath(note.path)), note.content);
    }
  } finally {
    files.dispose();
    encryption.dispose();
    readOwner.release();
  }
  assert.deepEqual(await readFile(source.sourceExport), sourceBytes);
  assert.equal((await stat(source.sourceExport)).mtimeMs, sourceMtime);
});
