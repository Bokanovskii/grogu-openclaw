import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  memoryCpuProcessEntrypoints,
  setMemoryCpuProcessEntrypointsRoot,
} from "../../extensions/memory-core/src/memory/manager-cpu-entrypoints.js";
import {
  runtimeProcessEntrypoints,
  setRuntimeProcessEntrypointsRoot,
} from "../../src/infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../src/infra/runtime-worker-url.js";
import {
  configureProtectedRuntimeWorkers,
  prepareProtectedRuntimeDistribution,
} from "./runtime-workers.js";

void test("protected runtime selects complete production workers and retains source fallback", async (t) => {
  const serviceRoot = path.resolve(".artifacts", `protected-workers-${randomUUID()}`);
  await mkdir(serviceRoot, { recursive: true });
  t.after(async () => {
    setRuntimeProcessEntrypointsRoot(undefined);
    setMemoryCpuProcessEntrypointsRoot(undefined);
    await rm(serviceRoot, { recursive: true, force: true });
  });
  const worker = runtimeProcessEntrypoints.sessionTranscript;
  await configureProtectedRuntimeWorkers(serviceRoot);
  assert.match(fileURLToPath(resolveRuntimeWorkerUrl(worker)), /session-transcript\.worker\.ts$/u);
  assert.match(
    fileURLToPath(resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.ephemeral)),
    /manager-ephemeral\.worker\.ts$/u,
  );

  const dist = path.join(serviceRoot, "dist");
  for (const name of [
    "build-info.json",
    ...Object.values(runtimeProcessEntrypoints).map((e) => e.distWorkerPath),
    ...Object.values(memoryCpuProcessEntrypoints).map((e) => e.distWorkerPath),
  ]) {
    const file = path.join(dist, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "");
  }
  await configureProtectedRuntimeWorkers(serviceRoot);
  assert.equal(
    fileURLToPath(resolveRuntimeWorkerUrl(worker)),
    path.join(dist, "config/sessions/session-transcript.worker.js"),
  );
  assert.equal(
    fileURLToPath(resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.ephemeral)),
    path.join(dist, "extensions/memory-core/memory-ephemeral.worker.js"),
  );
  await assert.rejects(
    prepareProtectedRuntimeDistribution(serviceRoot),
    /missing extensions\/duckduckgo/u,
  );
  for (const name of [
    "extensions/duckduckgo/openclaw.plugin.json",
    "extensions/memory-core/openclaw.plugin.json",
    "extensions/memory-core/src/memory/manager-ephemeral.worker.ts",
  ]) {
    const file = path.join(serviceRoot, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "");
  }
  await assert.rejects(
    prepareProtectedRuntimeDistribution(serviceRoot),
    /missing extensions\/brave/u,
  );
  const brave = path.join(serviceRoot, "extensions/brave/openclaw.plugin.json");
  await mkdir(path.dirname(brave), { recursive: true });
  await writeFile(brave, "");
  await prepareProtectedRuntimeDistribution(serviceRoot);
  await rm(path.join(dist, memoryCpuProcessEntrypoints.ephemeral.distWorkerPath));
  await assert.rejects(
    configureProtectedRuntimeWorkers(serviceRoot),
    /worker build is incomplete/u,
  );
  await writeFile(path.join(dist, memoryCpuProcessEntrypoints.ephemeral.distWorkerPath), "");
  await rm(path.join(dist, worker.distWorkerPath));
  await assert.rejects(
    configureProtectedRuntimeWorkers(serviceRoot),
    /worker build is incomplete/u,
  );
});

void test("protected member memory workers leave no transformer children behind", async (t) => {
  const serviceRoot = path.resolve(".artifacts", `protected-worker-children-${randomUUID()}`);
  t.after(() => rm(serviceRoot, { recursive: true, force: true }));
  // Source workers never report loaded, so the stale route fails at this bound.
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      fileURLToPath(new URL("./runtime-workers-fixture.ts", import.meta.url)),
      serviceRoot,
      "3",
    ],
    { timeout: 30_000 },
  );
  // Only the service thread's own transformer may remain.
  assert.deepEqual(JSON.parse(stdout), { zombies: 0, transformers: 1 });
});
