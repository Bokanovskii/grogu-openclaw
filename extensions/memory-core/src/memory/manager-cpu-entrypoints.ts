import path from "node:path";

function memoryWorkerEntrypoint(sourceWorkerName: string, distWorkerName: string) {
  return {
    currentModuleUrl: import.meta.url,
    sourceWorkerName,
    distWorkerPath: `extensions/memory-core/${distWorkerName}.js`,
    package: {
      name: "@openclaw/memory-core",
      distWorkerPath: path.posix.join("src/memory", `${sourceWorkerName}.js`),
    },
    // SAFETY: widens the undefined literal to the optional root the worker resolver accepts.
    root: undefined as string | undefined,
  };
}

export const memoryCpuProcessEntrypoints = {
  search: memoryWorkerEntrypoint("manager-search.worker", "memory-search.worker"),
  index: memoryWorkerEntrypoint("manager-index.worker", "memory-index.worker"),
  publication: memoryWorkerEntrypoint("manager-publication.worker", "memory-publication.worker"),
  ephemeral: memoryWorkerEntrypoint("manager-ephemeral.worker", "memory-ephemeral.worker"),
  standingIntents: memoryWorkerEntrypoint("../standing-intents.worker", "standing-intents.worker"),
  entryOrigins: memoryWorkerEntrypoint(
    "../memory-entry-origins.worker",
    "memory-entry-origins.worker",
  ),
};

/**
 * Source-run hosts with a complete build select packaged workers. A source worker
 * thread loads its own TypeScript transformer subprocess, which Node cannot reap
 * once that thread exits.
 */
export function setMemoryCpuProcessEntrypointsRoot(root: string | undefined): void {
  for (const entry of Object.values(memoryCpuProcessEntrypoints)) {
    entry.root = root;
  }
}
