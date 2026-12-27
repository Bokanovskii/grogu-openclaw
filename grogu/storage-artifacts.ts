import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { withFileLock } from "../src/infra/file-lock.js";
import type { OperatorProfile } from "./operator.js";

/** Release, compaction, and archive commands share one installation-scoped lock. */
export async function withGroguStorageLock<T>(
  profile: OperatorProfile,
  run: (assertCurrent: () => void) => Promise<T>,
): Promise<T> {
  return withFileLock(
    profile.profileFile,
    {
      retries: { retries: 0, factor: 1, minTimeout: 0, maxTimeout: 0 },
      stale: 0,
      staleRecovery: "remove-if-definitely-stale",
    },
    async () => {
      const lockPath = `${await realpath(profile.profileFile)}.lock`;
      const identity = lstatSync(lockPath);
      const assertCurrent = () => {
        const current = lstatSync(lockPath);
        if (
          !current.isFile() ||
          current.nlink !== 1 ||
          current.dev !== identity.dev ||
          current.ino !== identity.ino
        ) {
          throw new Error("Grogu storage maintenance lost its lock; no more files will be removed");
        }
      };
      return run(assertCurrent);
    },
  );
}
