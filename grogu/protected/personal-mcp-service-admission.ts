import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import path from "node:path";
import type { loadPersonalMcpServiceConfig } from "./personal-mcp-service-config.js";

type Config = Awaited<ReturnType<typeof loadPersonalMcpServiceConfig>>;

async function createMarker(file: string) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const handle = await open(file, flags, 0o600).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return undefined;
    }
    throw error;
  });
  if (!handle) {
    return undefined;
  }
  try {
    await handle.sync();
    return await handle.stat();
  } finally {
    await handle.close();
  }
}

export async function claimPersonalMcpServiceAdmission({ admission, service }: Config) {
  const { profileId, connectionId, generation } = service.binding;
  const digest = createHash("sha256")
    .update(JSON.stringify([profileId, connectionId, generation]))
    .digest("hex");
  const active = path.join(admission.path, "active");
  const used = path.join(admission.path, `used-${digest}`);
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

  async function withDirectory<T>(operation: (sync: () => Promise<void>) => Promise<T>) {
    const handle = await open(admission.path, directoryFlags);
    try {
      const current = await handle.stat();
      const expected = admission.info;
      if (
        current.dev !== expected.dev ||
        current.ino !== expected.ino ||
        current.uid !== expected.uid ||
        current.mode !== expected.mode
      ) {
        throw new Error("Host admission directory changed.");
      }
      return await operation(() => handle.sync());
    } finally {
      await handle.close();
    }
  }

  return withDirectory(async (sync) => {
    if (Date.now() >= service.expiresAtMs) {
      return undefined;
    }
    const marker = await createMarker(active);
    if (!marker) {
      return undefined;
    }
    const removeActive = async (syncDirectory: () => Promise<void>) => {
      const current = await lstat(active);
      if (current.dev !== marker.dev || current.ino !== marker.ino || !current.isFile()) {
        throw new Error("Active host admission changed.");
      }
      await unlink(active);
      await syncDirectory();
    };
    // Keep active on unexpected failure. No later process can infer cleanup from a dead PID.
    if (!(await createMarker(used))) {
      await removeActive(sync);
      return undefined;
    }
    await sync();
    return () => withDirectory(removeActive);
  });
}
