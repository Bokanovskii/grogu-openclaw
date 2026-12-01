import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { memoryCpuProcessEntrypoints } from "../../extensions/memory-core/src/memory/manager-cpu-entrypoints.js";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "../../src/infra/runtime-worker-url.js";
import { configureProtectedRuntimeWorkers } from "./runtime-workers.js";

// Runs under the protected service's tsx preload and reports this process's direct children.
const [serviceRoot = "", ticks = "0"] = process.argv.slice(2);
const dist = path.join(serviceRoot, "dist");
for (const name of [
  "build-info.json",
  ...[
    ...Object.values(runtimeProcessEntrypoints),
    ...Object.values(memoryCpuProcessEntrypoints),
  ].map((entry) => entry.distWorkerPath),
]) {
  const file = path.join(dist, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    'import { parentPort } from "node:worker_threads"; parentPort?.postMessage("loaded");\n',
  );
}
await configureProtectedRuntimeWorkers(serviceRoot);

// Each member memory lease starts and retires its own worker thread.
for (let tick = 0; tick < Number(ticks); tick += 1) {
  const url = resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.ephemeral);
  const worker = new Worker(url, { execArgv: resolveRuntimeWorkerThreadExecArgv(url) });
  await once(worker, "message");
  await worker.terminate();
}

const children = execFileSync("ps", ["-axo", "pid=,ppid=,stat=,command="], { encoding: "utf8" })
  .split("\n")
  .map((line) => {
    const [pid, ppid, stat = "", ...command] = line.trim().split(/\s+/u);
    return { pid, ppid, stat, command: command.join(" ") };
  })
  .filter((child) => child.pid && child.ppid === String(process.pid) && child.command !== "");
const zombies = children.filter((child) => child.stat.startsWith("Z"));
process.stdout.write(
  JSON.stringify({
    zombies: zombies.length,
    transformers:
      zombies.length + children.filter((child) => child.command.includes("esbuild")).length,
  }),
);
