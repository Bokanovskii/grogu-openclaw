import { open } from "node:fs/promises";
import path from "node:path";

/** @param {string} file A new, operator-private path outside disposable state. */
export async function openCandidateProofEvidence(file) {
  if (!path.isAbsolute(file)) {
    throw new Error("Candidate evidence requires an absolute path.");
  }
  const handle = await open(file, "wx", 0o600);
  let failed = false;

  /** @param {unknown} record Already projected, safe proof evidence. */
  async function recordEvidence(record) {
    try {
      await handle.writeFile(`${JSON.stringify(record)}\n`);
      await handle.sync();
    } catch (error) {
      failed = true;
      throw error;
    }
  }

  return {
    record: recordEvidence,
    /** @template T
     * @param {() => Promise<unknown>} collect
     * @param {() => Promise<T>} cleanup */
    async beforeCleanup(collect, cleanup) {
      if (failed) {
        throw new Error("Candidate state cannot be removed after an evidence export failure.");
      }
      try {
        const record = await collect();
        if (record === undefined) {
          throw new Error("Candidate evidence was not collected.");
        }
        await recordEvidence(record);
      } catch (error) {
        failed = true;
        throw error;
      }
      return await cleanup();
    },
    async close() {
      await handle.close();
    },
  };
}
