import { constants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { requireDirectorySync, syncDirectory } from "../../src/infra/directory-durability.js";
import { isMissingPathError } from "../../src/infra/errors.js";
import { telemetryReplay } from "./telemetry-contract.js";

const failedWrite = telemetryReplay.extend({
  id: z.uuid(),
  records: z.unknown(),
});
export type FailedTelemetryWrite = z.infer<typeof failedWrite>;

export function createTelemetryFailureLog(directory: string) {
  const filename = path.join(directory, "failed-writes.jsonl");
  const unreadableFilename = path.join(directory, "failed-writes-unreadable.jsonl");
  async function checkDirectory() {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      throw new Error("Protected telemetry failure log requires an owner-only directory");
    }
  }
  async function openLog(target: string, flags: number) {
    const file = await open(target, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o077) !== 0 ||
        stat.uid !== process.getuid?.()
      ) {
        throw new Error("Protected telemetry failure log requires an owner-only regular file");
      }
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  async function appendLines(target: string, lines: string) {
    const file = await openLog(target, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
    try {
      // A new frame never joins a partial line left by a process exit.
      await file.writeFile(`\n${lines}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    requireDirectorySync(await syncDirectory(directory), "Protected telemetry failure log");
  }
  return {
    async append(entry: FailedTelemetryWrite) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await checkDirectory();
      await appendLines(filename, JSON.stringify(entry));
    },
    async replay(commit: (entry: FailedTelemetryWrite) => Promise<void>) {
      let file;
      try {
        await checkDirectory();
        file = await openLog(filename, constants.O_RDONLY);
      } catch (error) {
        if (isMissingPathError(error)) {
          return;
        }
        throw error;
      }
      const unreadable: string[] = [];
      try {
        for await (const line of file.readLines()) {
          if (!line) {
            continue;
          }
          let entry: FailedTelemetryWrite;
          try {
            entry = failedWrite.parse(JSON.parse(line));
          } catch {
            unreadable.push(JSON.stringify(line));
            continue;
          }
          await commit(entry);
        }
      } finally {
        await file.close();
      }
      if (unreadable.length) {
        await appendLines(unreadableFilename, unreadable.join("\n"));
        console.error(
          "[protected-telemetry] unreadable failure log entries retained:",
          unreadable.length,
        );
      }
      await unlink(filename);
      requireDirectorySync(await syncDirectory(directory), "Protected telemetry failure log");
    },
  };
}
