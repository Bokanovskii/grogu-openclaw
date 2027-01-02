import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { safeParseJson } from "@openclaw/normalization-core";
import { requireDirectorySync, syncDirectory } from "../../src/infra/directory-durability.js";
import { isMissingPathError } from "../../src/infra/errors.js";
import type { ProtectedFailure, ProtectedHostFailureReason } from "./api-response-outcomes.js";

const directoryName = (stateDir: string) => path.join(stateDir, "telemetry", "incoming-failures");
const batchName = /^\d{13}-[a-f0-9-]{36}\.json$/u;

async function checkDirectory(directory: string) {
  for (const target of [path.dirname(directory), directory]) {
    const stat = await lstat(target);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      throw new Error("Protected failure handoff requires owner-only directories");
    }
  }
}

export function createFailureHandoff(stateDir: string) {
  const directory = directoryName(stateDir);
  let pending = new Map<string, ProtectedFailure>();
  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> | undefined;
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      void flush().catch(() => console.error("[protected-telemetry] failure handoff not saved"));
    }, 1_000).unref();
  };
  async function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (writing) {
      return writing.then(flush);
    }
    if (!pending.size) {
      return;
    }
    const batch = pending;
    pending = new Map();
    let published = false;
    writing = (async () => {
      const created = await mkdir(directory, { recursive: true, mode: 0o700 });
      await checkDirectory(directory);
      const file = path.join(directory, `${Date.now()}-${randomUUID()}.json`);
      await replaceFileAtomic({
        filePath: file,
        content: JSON.stringify([...batch.values()]),
        mode: 0o600,
        syncTempFile: true,
        syncParentDir: false,
        copyFallbackOnPermissionError: false,
      });
      published = true;
      requireDirectorySync(await syncDirectory(directory), "Protected failure handoff");
      if (created) {
        requireDirectorySync(
          await syncDirectory(path.dirname(directory)),
          "Protected failure handoff parent",
        );
        if (created === path.dirname(directory)) {
          requireDirectorySync(await syncDirectory(stateDir), "Protected telemetry parent");
        }
      }
    })();
    try {
      await writing;
    } catch (error) {
      if (!published) {
        for (const row of batch.values()) {
          // Keep each original receipt unchanged if publication had an uncertain outcome.
          pending.set(row.failure_id, row);
        }
      }
      throw error;
    } finally {
      writing = undefined;
      if (pending.size) {
        schedule();
      }
    }
  }
  function enqueue(row: ProtectedFailure) {
    const key =
      row.kind === "http" && !row.trace_id && !row.request_id
        ? JSON.stringify([
            row.kind,
            row.method,
            row.route,
            row.status,
            row.reason,
            row.reconnect_reason,
            row.field,
            row.test_traffic,
          ])
        : row.failure_id;
    const prior = pending.get(key);
    if (row.kind === "http" && prior?.kind === "http") {
      prior.count += row.count;
      prior.at_ms = Math.max(prior.at_ms, row.at_ms);
      prior.latency_ms = Math.max(prior.latency_ms, row.latency_ms);
    } else if (!prior) {
      pending.set(key, row);
    }
    schedule();
  }
  return { enqueue, flush };
}

export async function publishHostFailure(
  stateDir: string,
  reason: ProtectedHostFailureReason,
  atMs = Date.now(),
  receiptId: string = randomUUID(),
) {
  const handoff = createFailureHandoff(stateDir);
  handoff.enqueue({
    failure_id: receiptId,
    at_ms: atMs,
    trace_id: null,
    kind: "host",
    reason,
    count: 1,
  });
  await handoff.flush();
}

export async function ingestFailureHandoff(
  stateDir: string,
  commit: (failures: unknown) => Promise<void>,
) {
  const directory = directoryName(stateDir);
  let names: string[];
  try {
    await checkDirectory(directory);
    names = await readdir(directory);
  } catch (error) {
    if (isMissingPathError(error)) {
      return;
    }
    throw error;
  }
  for (const name of names
    .filter((candidate) => batchName.test(candidate))
    .toSorted()
    .slice(0, 60)) {
    const file = path.join(directory, name);
    await using handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.()
    ) {
      throw new Error("Protected failure handoff requires owner-only regular files");
    }
    // Invalid payloads get a contract rejection, never raw text.
    await commit(safeParseJson(await handle.readFile("utf8")));
    await unlink(file);
  }
}
