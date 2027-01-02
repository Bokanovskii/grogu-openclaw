import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveShardPlans, runShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import {
  createChangedExtensionConfigShards,
  packChangedExtensionConfigShards,
  resolveChangedExtensionRoots,
} from "../../scripts/lib/ci-extension-test-shards.mts";
import { encodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { isCiProofTestFile } from "../../scripts/lib/ci-proof-test-inventory.mts";
import * as testTimings from "../../scripts/lib/ci-test-timings.mts";
import {
  listExtensionTestFilesForRoots,
  resolveExtensionTestConfig,
} from "../../scripts/lib/extension-test-plan.mts";
import * as extensionTestPlan from "../../scripts/lib/extension-test-plan.mts";
import * as buildPrerequisites from "../../scripts/lib/vitest-build-prerequisites.mts";
import { resolveChangedTestTargetPlan } from "../../scripts/test-projects.test-support.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { isSharedVitestExcludedPath } from "../vitest/vitest.pattern-file.ts";
import {
  gatewayCallsitesGuard,
  createChangedNodeTestShards,
  materializeGatewayCallsitesFixture,
  fallbackGroups,
  selectedFiles,
  expectCanonicalGroupedConcurrency,
} from "./ci-changed-node-test-plan.test-support.js";

const argvTempDirs = useAutoCleanupTempDirTracker(afterEach);

const githubActivityHelper = ".agents/skills/openclaw-pr-maintainer/scripts/github-activity.sh";

function planExtensionTargets(files: string[]) {
  return packChangedExtensionConfigShards(
    createChangedExtensionConfigShards(resolveChangedExtensionRoots(files), {
      targets: new Set(files),
    }),
  );
}

function listExecutableExtensionFiles(roots: string[]) {
  return listExtensionTestFilesForRoots(roots).filter(
    (file) => !isSharedVitestExcludedPath(file, "extensions"),
  );
}

it.each([
  ["test/vitest/vitest.extensions.config.ts", "extensions/crabbox/index.ts"],
  ["test/vitest/vitest.extension-providers.config.ts", "extensions/github-copilot/index.ts"],
])("emits each affected-package file once through %s", async (config, changedPath) => {
  const root = changedPath.split("/").slice(0, 2).join("/");
  const shards = planExtensionTargets(listExecutableExtensionFiles([root]));
  const groups = fallbackGroups(shards);
  const partitions = groups.filter((group) => group.configs.includes(config));
  const expectedFiles = listExecutableExtensionFiles([root]).filter(
    (file) => resolveExtensionTestConfig(file) === config && !isCiProofTestFile(file),
  );
  expect(partitions.length).toBeGreaterThan(0);
  expect(partitions.flatMap((group) => group.includePatterns ?? []).toSorted()).toEqual(
    expectedFiles.toSorted(),
  );
  expect(partitions.every((group) => (group.includePatterns?.length ?? 0) <= 90)).toBe(true);
  const env = {
    OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encodeNodeTestGroups(partitions),
    OPENCLAW_NODE_TEST_PLAN_CONCURRENCY: "1",
    OPENCLAW_NODE_TEST_VITEST_ARGS_JSON: '["--hookTimeout=600000"]',
    OPENCLAW_VITEST_MAX_WORKERS: "2",
  };
  const argv: string[][] = [];
  const includeFiles: unknown[] = [];
  expect(
    await runShardPlans(resolveShardPlans(env), {
      env,
      scratchDir: argvTempDirs.make("changed-extension-argv-"),
      runChild: async (args, childEnv) => {
        argv.push(args);
        const includeFile = expectDefined(
          childEnv.OPENCLAW_VITEST_INCLUDE_FILE,
          "package include file",
        );
        includeFiles.push(JSON.parse(readFileSync(includeFile, "utf8")));
        expect(childEnv.OPENCLAW_VITEST_MAX_WORKERS).toBe("2");
        return 0;
      },
    }),
  ).toBe(0);
  const prefix = [config, "--", "--hookTimeout=600000"];
  expect(argv).toHaveLength(partitions.length);
  expect(argv).toEqual(partitions.map(() => prefix));
  expect(includeFiles).toEqual(partitions.map((group) => group.includePatterns));
});

describe("CI changed Node test plan", () => {
  it("packs database-worker jobs within the file budget without dropping targets", () => {
    const config = "test/vitest/vitest.extension-database-workers.config.ts";
    const files = Array.from(
      { length: 36 },
      (_, index) =>
        `extensions/crabbox/src/native-fixture-${String(index).padStart(2, "0")}.test.ts`,
    );
    const ordinary = "extensions/crabbox/src/ordinary-fixture.test.ts";
    const inventory = [...files, ordinary];
    try {
      vi.spyOn(extensionTestPlan, "listExtensionTestFilesForRoots").mockReturnValue(inventory);
      const resolveConfig = extensionTestPlan.resolveExtensionTestConfig;
      vi.spyOn(extensionTestPlan, "resolveExtensionTestConfig").mockImplementation((target) =>
        files.includes(target) ? config : resolveConfig(target),
      );
      vi.spyOn(buildPrerequisites, "resolveVitestPretestBuildMode").mockReturnValue(undefined);
      vi.spyOn(testTimings, "readCompactGroupTimings").mockReturnValue({});
      const jobs = planExtensionTargets(inventory);
      expect(jobs).toHaveLength(2);
      expect(
        fallbackGroups(jobs)
          .flatMap((group) => group.includePatterns ?? [])
          .toSorted(),
      ).toEqual(inventory.toSorted());
      for (const job of jobs) {
        expect(job.planConcurrency).toBe(1);
        expect(job.predictedSeconds).toBeLessThanOrEqual(300);
        expect(
          fallbackGroups([job])
            .filter((group) => group.configs.includes(config))
            .flatMap((group) => group.includePatterns ?? []).length,
        ).toBeLessThanOrEqual(20);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    { name: "helper alone", changedPaths: [githubActivityHelper] },
    {
      name: "helper trio",
      changedPaths: [
        githubActivityHelper,
        ".agents/skills/openclaw-pr-maintainer/SKILL.md",
        "test/scripts/github-activity-helper.test.ts",
      ],
    },
  ])(
    "keeps hidden maintainer helper targets with canonical tooling metadata for $name",
    ({ changedPaths }) => {
      expect(resolveChangedTestTargetPlan(changedPaths, { broad: true })).toMatchObject({
        mode: "targets",
        targets: expect.arrayContaining(["test/scripts/github-activity-helper.test.ts"]),
      });
      const shards = createChangedNodeTestShards(changedPaths);
      expect(shards).not.toBeNull();
      expect(
        fallbackGroups(shards ?? []).flatMap((group) => group.includePatterns ?? []),
      ).toContain("test/scripts/github-activity-helper.test.ts");
      expectCanonicalGroupedConcurrency(shards);
    },
  );

  it("serializes bounded Memory Core jobs for changed targets", () => {
    const shards = createChangedNodeTestShards([
      "extensions/memory-core/src/memory/mmr.ts",
      "extensions/memory-core/src/memory/mmr.test.ts",
    ]);
    expect(shards).not.toBeNull();
    const memoryShards =
      shards?.filter((shard) =>
        fallbackGroups([shard]).some((group) =>
          group.includePatterns?.some((file) => file.startsWith("extensions/memory-core/")),
        ),
      ) ?? [];
    expect(memoryShards.length).toBeGreaterThan(0);
    for (const shard of memoryShards) {
      expect(shard).toMatchObject({
        planConcurrency: 1,
        predictedSeconds: expect.any(Number),
        requiresDist: false,
        runner: "blacksmith-8vcpu-ubuntu-2404",
      });
      expect(
        fallbackGroups([shard])
          .filter((group) =>
            group.configs.includes("test/vitest/vitest.extension-database-workers.config.ts"),
          )
          .flatMap((group) => group.includePatterns ?? []).length,
      ).toBeLessThanOrEqual(20);
    }
    const groups = fallbackGroups(memoryShards).filter((group) =>
      group.includePatterns?.some((file) => file.startsWith("extensions/memory-core/")),
    );
    expect(
      groups.every(
        (group) =>
          group.configs.length === 1 &&
          group.configs[0] === "test/vitest/vitest.extension-database-workers.config.ts",
      ),
    ).toBe(true);
    const targets = groups
      .flatMap((group) => group.includePatterns ?? [])
      .filter((file) => file.startsWith("extensions/memory-core/"));
    expect(targets).toContain("extensions/memory-core/src/memory/mmr.test.ts");
    expect(targets.length).toBeLessThan(
      listExecutableExtensionFiles(["extensions/memory-core"]).length,
    );
  });

  it.each(["src/agents/simple-completion-runtime.plugin-scope.test.ts"])(
    "prepares runtime artifacts for changed fixture %s",
    (target) => {
      const shards = createChangedNodeTestShards([target]);
      expect(shards).not.toBeNull();
      const owners = shards?.filter((shard) => selectedFiles([shard]).includes(target));
      expect(owners).toHaveLength(1);
      const owner = expectDefined(owners?.[0], "runtime-prepared target owner");
      expect(selectedFiles([owner])).toEqual([target]);
      expect(owner).toMatchObject({
        configs: [],
        requiresDist: false,
        pretestBuildMode: "runtime",
      });
    },
  );

  it.each([13])("prepares generic E2E targets across %s files", (fileCount) => {
    const cwd = argvTempDirs.make("changed-e2e-preparation-");
    const targets = Array.from(
      { length: fileCount },
      (_, index) => `src/example/case-${String(index).padStart(2, "0")}.e2e.test.ts`,
    );
    for (const target of targets) {
      mkdirSync(path.dirname(path.join(cwd, target)), { recursive: true });
      writeFileSync(path.join(cwd, target), "export {};\n");
    }
    const gitOptions = { cwd, env: createNestedGitEnv() };
    execFileSync("git", ["init", "-q"], gitOptions);
    execFileSync("git", ["add", "--", ...targets], gitOptions);
    const shards = createChangedNodeTestShards(targets, { cwd })?.filter((shard) => shard.targets);
    expect(shards).toHaveLength(Math.ceil(fileCount / 12));
    expect(shards?.flatMap((shard) => shard.targets ?? [])).toEqual(targets);
    for (const shard of shards ?? []) {
      expect(shard).toMatchObject({
        configs: [],
        requiresDist: false,
        runner: "blacksmith-8vcpu-ubuntu-2404",
        pretestBuildMode: "runtime",
      });
      expect(shard.targets!.length).toBeLessThanOrEqual(12);
      expect(shard.planConcurrency).toBeUndefined();
    }
  });

  it("keeps unowned root sources and dependency hubs away from unrelated directory tests", () => {
    const cwd = argvTempDirs.make("openclaw-ci-target-");
    mkdirSync(path.join(cwd, "src"));
    writeFileSync(path.join(cwd, "src/value.ts"), "export const value = 1;\n");
    writeFileSync(path.join(cwd, "src/unrelated.test.ts"), "export const unrelated = true;\n");
    materializeGatewayCallsitesFixture(cwd);
    const source = createChangedNodeTestShards(["src/value.ts"], { cwd });
    expect(source).not.toBeNull();
    expect(selectedFiles(source)).toEqual([gatewayCallsitesGuard]);
    expect(selectedFiles(source)).not.toContain("src/unrelated.test.ts");
    writeFileSync(path.join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const onFallback = vi.fn();
    const dependency = createChangedNodeTestShards(["pnpm-lock.yaml"], { cwd, onFallback });
    expect(dependency).not.toBeNull();
    expect(selectedFiles(dependency)).toEqual([gatewayCallsitesGuard]);
    expect(selectedFiles(dependency)).not.toContain("src/unrelated.test.ts");
    expect(onFallback).not.toHaveBeenCalled();
  });
});
