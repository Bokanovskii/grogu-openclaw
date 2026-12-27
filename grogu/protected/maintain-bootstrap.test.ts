import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { sparkyRef } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

async function serviceHome(t: TestContext) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "protected-bootstrap-"));
  const stateDir = path.join(home, "state");
  t.after(async () => {
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
    await fs.rm(home, { recursive: true, force: true });
  });
  await fs.mkdir(stateDir, { mode: 0o700 });
  const env = {
    ...process.env,
    HOME: home,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
  };
  const workspace = path.join(stateDir, "workspace");
  const bootstrap = path.join(workspace, "BOOTSTRAP.md");
  const node = (args: string[]) =>
    spawnSync(process.execPath, ["--import", "./scripts/tsx.mjs", ...args], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
  const workspaceScript = (body: string) => {
    const result = node([
      "--input-type=module",
      "--eval",
      `const w = await import("./src/agents/workspace.js");
       const dir = ${JSON.stringify(workspace)};
       ${body}
       process.exit(0);`,
    ]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return {
    home,
    stateDir,
    workspace,
    bootstrap,
    retire: () => node(["grogu/protected/maintain.ts", "retire-bootstrap"]),
    archiveResidue: () => node(["grogu/protected/maintain.ts", "archive-residue"]),
    maintain: (...args: string[]) => node(["grogu/protected/maintain.ts", ...args]),
    // Older protected releases seeded the shared workspace through this path.
    seedLegacyWorkspace: () =>
      workspaceScript("await w.ensureAgentWorkspace({ dir, ensureBootstrapFiles: true });"),
    skipBootstrapRun: () =>
      workspaceScript(`
        await w.ensureAgentWorkspace({ dir, ensureBootstrapFiles: false });
        process.stdout.write(await w.resolveWorkspaceBootstrapStatus(dir));`),
  };
}

void test("a newly initialized host passes the release check before the first listener starts", async (t) => {
  const service = await serviceHome(t);
  const configDir = path.join(service.home, "config");
  const secretsDir = path.join(service.home, "secrets");
  await fs.mkdir(configDir, { mode: 0o700 });
  await fs.mkdir(secretsDir, { mode: 0o700 });
  await fs.writeFile(path.join(secretsDir, "storage-key"), Buffer.alloc(32, 1), { mode: 0o600 });
  const deployPath = path.join(configDir, "cloudflare-deploy.json");
  await fs.writeFile(
    deployPath,
    JSON.stringify({
      origin: "https://chat.example.net",
      accessIssuer: "https://example.cloudflareaccess.com",
      accessAudience: "a".repeat(64),
      port: 19789,
    }),
    { mode: 0o600 },
  );

  const initialized = service.maintain("init", "--deploy-json", deployPath);
  assert.equal(initialized.status, 0, initialized.stderr);
  const checked = service.maintain("release-check");
  assert.equal(checked.status, 0, checked.stderr);
});

void test("owner test issuance persists only a digest under the stopped-listener lock", async (t) => {
  const service = await serviceHome(t);
  const configDir = path.join(service.home, "config");
  const configPath = path.join(configDir, "protected.json");
  await fs.mkdir(configDir, { mode: 0o700 });
  await fs.writeFile(
    configPath,
    JSON.stringify({
      origin: "https://chat.bokanovski.com",
      port: 19789,
      accessIssuer: "https://example.cloudflareaccess.com",
      accessAudience: "a".repeat(64),
      stateDir: service.stateDir,
      allowedSubjects: [],
      sparkySecret: sparkyRef,
      ownerCopilotDelegationCredentialFile: "/private/isolated/secrets/copilot-requests-pat",
      storageLimits: { userBytes: 1024, globalBytes: 2048, freeFloorBytes: 1024 },
      ownerSubject: "11111111-1111-1111-1111-111111111111",
      testClientId: `${"b".repeat(32)}.access`,
    }),
    { mode: 0o600 },
  );
  const listener = await acquireProtectedStateOwner(service.stateDir);
  assert.ok(listener);
  try {
    const refused = service.maintain("owner-test", "issue");
    assert.notEqual(refused.status, 0);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /Stop the listener/u);
  } finally {
    listener.release();
  }
  const issued = service.maintain("owner-test", "issue");
  assert.equal(issued.status, 0, issued.stderr);
  const token = issued.stdout.trim();
  assert.ok(/^alcove_owner_test_[A-Za-z0-9_-]{43}$/u.test(token));
  const stored = await fs.readFile(configPath, "utf8");
  assert.ok(!stored.includes(token));
  assert.ok(!issued.stderr.includes(token));
  assert.match(JSON.parse(stored).ownerTestDigest, /^[a-f0-9]{64}$/u);
  const revoked = service.maintain("owner-test", "revoke");
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(revoked.stdout, "");
  assert.equal(JSON.parse(await fs.readFile(configPath, "utf8")).ownerTestDigest, undefined);
});

void test("retire-bootstrap removes only the generated default and child runs continue", async (t) => {
  const service = await serviceHome(t);
  const absent = service.retire();
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(absent.stdout, "No workspace BOOTSTRAP.md to retire.\n");

  service.seedLegacyWorkspace();
  const agents = await fs.readFile(path.join(service.workspace, "AGENTS.md"), "utf8");
  await fs.access(service.bootstrap);
  assert.equal(service.skipBootstrapRun(), "pending");

  const listener = await acquireProtectedStateOwner(service.stateDir);
  assert.ok(listener);
  try {
    const refused = service.retire();
    assert.notEqual(refused.status, 0);
    assert.equal(refused.stderr, "Stop the listener before retiring the workspace bootstrap.\n");
    await fs.access(service.bootstrap);
  } finally {
    listener.release();
  }

  const retired = service.retire();
  assert.equal(retired.status, 0, retired.stderr);
  assert.equal(retired.stdout, "Generated workspace BOOTSTRAP.md retired.\n");
  await assert.rejects(fs.access(service.bootstrap), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(service.workspace, "AGENTS.md"), "utf8"), agents);
  assert.equal(service.skipBootstrapRun(), "complete");
  await assert.rejects(fs.access(service.bootstrap), { code: "ENOENT" });

  const repeated = service.retire();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(repeated.stdout, "No workspace BOOTSTRAP.md to retire.\n");
});

void test("retire-bootstrap keeps customized or linked files without printing them", async (t) => {
  const service = await serviceHome(t);
  service.seedLegacyWorkspace();
  const generated = await fs.readFile(service.bootstrap, "utf8");
  const refusal = "Workspace BOOTSTRAP.md is not the generated default; it was kept.\n";

  const customized = `${generated}\nprivate-onboarding-note\n`;
  await fs.writeFile(service.bootstrap, customized);
  const edited = service.retire();
  assert.notEqual(edited.status, 0);
  assert.equal(edited.stderr, refusal);
  assert.equal(edited.stdout, "");
  assert.equal(await fs.readFile(service.bootstrap, "utf8"), customized);

  const outside = path.join(path.dirname(service.stateDir), "outside.md");
  await fs.writeFile(outside, generated);
  await fs.rm(service.bootstrap);
  await fs.symlink(outside, service.bootstrap);
  const linked = service.retire();
  assert.notEqual(linked.status, 0);
  assert.equal(linked.stderr, refusal);
  assert.ok((await fs.lstat(service.bootstrap)).isSymbolicLink());
  assert.equal(await fs.readFile(outside, "utf8"), generated);
});

void test("archive-residue derives configured roots and reports metadata only", async (t) => {
  const service = await serviceHome(t);
  const archiveRoot = path.join(service.stateDir, "agents", "protected", "sessions");
  const coldRoot = path.join(archiveRoot, "cold");
  const retainedStage = path.join(archiveRoot, "interrupted.jsonl-stage");
  const coldStage = path.join(coldRoot, "interrupted.tmp.zst");
  await fs.mkdir(coldRoot, { recursive: true, mode: 0o700 });
  await fs.writeFile(retainedStage, "retained-payload-must-not-be-read");
  await fs.writeFile(coldStage, "cold-payload-must-not-be-read");
  await fs.chmod(retainedStage, 0);
  await fs.chmod(coldStage, 0);

  const listener = await acquireProtectedStateOwner(service.stateDir);
  assert.ok(listener);
  try {
    const refused = service.archiveResidue();
    assert.notEqual(refused.status, 0);
    assert.equal(
      refused.stderr,
      "Protected state is busy; stop the listener or wait for maintenance to finish.\n",
    );
    assert.equal(refused.stdout, "");
  } finally {
    listener.release();
  }

  const result = service.archiveResidue();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(!result.stdout.includes("payload-must-not-be-read"));
  const report = JSON.parse(result.stdout) as {
    writerQuiescence: string;
    candidates: Array<{ root: string; name: string; status: string }>;
    aliases: Array<{
      root: string;
      physicalRoot: string;
      reason: "resolved-path" | "duplicate-physical-root";
      aliasOf?: string;
    }>;
    races: unknown[];
    errors: unknown[];
    truncations: unknown[];
  };
  assert.equal(report.writerQuiescence, "not-established");
  assert.deepEqual(
    report.candidates
      .map((candidate) => [candidate.root, candidate.name, candidate.status])
      .toSorted((left, right) => left[1]!.localeCompare(right[1]!)),
    [
      [archiveRoot, "interrupted.jsonl-stage", "unknown"],
      [coldRoot, "interrupted.tmp.zst", "unknown"],
    ],
  );
  const expectedAliases = (
    await Promise.all(
      [archiveRoot, coldRoot].map(async (root) => ({
        root,
        physicalRoot: await fs.realpath(root),
        reason: "resolved-path" as const,
      })),
    )
  ).filter(({ root, physicalRoot }) => root !== physicalRoot);
  assert.deepEqual(
    report.aliases.toSorted((left, right) => left.root.localeCompare(right.root)),
    expectedAliases.toSorted((left, right) => left.root.localeCompare(right.root)),
  );
  assert.deepEqual(report.races, []);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.truncations, []);
});
