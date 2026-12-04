import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  memoryCpuProcessEntrypoints,
  setMemoryCpuProcessEntrypointsRoot,
} from "../../extensions/memory-core/src/memory/manager-cpu-entrypoints.js";
import {
  runtimeProcessEntrypoints,
  setRuntimeProcessEntrypointsRoot,
} from "../../src/infra/runtime-process-entrypoints.js";

export class ProtectedWorkerBuildError extends Error {}

const incompleteBuildMessage =
  "Protected worker build is incomplete. Rebuild and include the complete dist directory.";

export async function prepareProtectedRuntimeDistribution(serviceRoot: string) {
  for (const provider of ["duckduckgo", "brave"]) {
    if (!existsSync(path.join(serviceRoot, "extensions", provider, "openclaw.plugin.json"))) {
      throw new ProtectedWorkerBuildError(
        `The runtime archive is missing extensions/${provider}, which web search needs. Repackage it.`,
      );
    }
  }
  if (
    !existsSync(path.join(serviceRoot, "extensions", "memory-core", "openclaw.plugin.json")) ||
    !existsSync(
      path.join(
        serviceRoot,
        "extensions",
        "memory-core",
        "src",
        "memory",
        "manager-ephemeral.worker.ts",
      ),
    )
  ) {
    throw new ProtectedWorkerBuildError(
      "The runtime archive is missing Memory Core or its member memory worker. Repackage it.",
    );
  }
  await configureProtectedRuntimeWorkers(serviceRoot);
}

export async function configureProtectedRuntimeWorkers(serviceRoot: string): Promise<void> {
  const dist = path.join(serviceRoot, "dist");
  try {
    await stat(dist);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      setRuntimeProcessEntrypointsRoot(undefined);
      setMemoryCpuProcessEntrypointsRoot(undefined);
      return;
    }
    throw error;
  }

  await Promise.all(
    [
      "build-info.json",
      ...[
        ...Object.values(runtimeProcessEntrypoints),
        ...Object.values(memoryCpuProcessEntrypoints),
      ].map((e) => e.distWorkerPath),
    ].map(async (name) => {
      const info = await stat(path.join(dist, name)).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          throw new ProtectedWorkerBuildError(incompleteBuildMessage, { cause: error });
        }
        throw error;
      });
      if (!info.isFile()) {
        throw new ProtectedWorkerBuildError(incompleteBuildMessage);
      }
    }),
  );
  setRuntimeProcessEntrypointsRoot(serviceRoot);
  setMemoryCpuProcessEntrypointsRoot(serviceRoot);
}
