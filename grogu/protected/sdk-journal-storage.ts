import { createHash, randomUUID } from "node:crypto";
import { detectMime } from "@openclaw/media-core/mime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../src/infra/sqlite-worker-contract.js";
import { chatSdkJournalDirectory } from "./chat-files.js";
import { validProtectedChatId } from "./chat-session-store.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import {
  parseSdkJournalSnapshot,
  stageSdkJournalSnapshotFile,
  type SdkJournalGeneration,
  type SdkJournalLease,
  type SdkJournalSnapshotManifest,
  type StoredSdkJournal,
} from "./sdk-journal-snapshot.js";

type SnapshotSource = Parameters<typeof stageSdkJournalSnapshotFile>[1];
type JournalName = SdkJournalSnapshotManifest["files"][number]["name"];

function journalDirectory(chatId: string, generation: string) {
  if (!validProtectedChatId(chatId) || !validProtectedChatId(generation)) {
    throw new Error("The SDK journal requires a valid protected chat and generation.");
  }
  return `${chatSdkJournalDirectory(chatId)}/${generation}`;
}

/** Install through the caller's charged member files while it holds chat write admission. */
export async function publishSdkJournalSnapshot(options: {
  lease: SdkJournalLease;
  manifest: unknown;
  source: SnapshotSource;
  files: Pick<AuthorizedUserFiles, "create" | "remove">;
  commit(next: StoredSdkJournal, acknowledge: () => void): Promise<void>;
  retainForRecovery(generation: SdkJournalGeneration, error: unknown): void;
}): Promise<StoredSdkJournal> {
  const { lease, source, files } = options;
  source.assertCurrent();
  const manifest = parseSdkJournalSnapshot(options.manifest, {
    leaseId: lease.leaseId,
    sdkSessionId: lease.expected?.sdkSessionId,
  });
  const next = {
    generation: randomUUID(),
    sdkSessionId: manifest.sdkSessionId,
    files: manifest.files,
  };
  const directory = journalDirectory(lease.chatId, next.generation);
  let stagingStarted = false;
  let committing = false;
  let committed = false;
  try {
    for (const file of manifest.files) {
      let index = 0;
      await stageSdkJournalSnapshotFile(file, source, async (chunk) => {
        stagingStarted = true;
        await files.create(`${directory}/${file.name}/${index++}`, Buffer.from(chunk));
      });
    }

    source.assertCurrent();
    committing = true;
    await options.commit(next, () => {
      committed = true;
    });
    if (!committed) {
      throw new Error("The SDK journal generation was not acknowledged.");
    }
  } catch (error) {
    if (committed || (committing && hasSqliteWorkerOutcomeUnknown(error))) {
      options.retainForRecovery(next, error);
    } else if (stagingStarted) {
      try {
        await files.remove(directory);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "SDK journal staging cleanup failed.", {
          cause: cleanupError,
        });
      }
    }
    throw error;
  } finally {
    // A lost reply does not undo an acknowledged pointer change.
    if (committed && lease.expected) {
      try {
        await files.remove(journalDirectory(lease.chatId, lease.expected.generation));
      } catch (error) {
        options.retainForRecovery(lease.expected, error);
      }
    }
  }
  return next;
}

export function openCommittedSdkJournal(options: {
  chatId: string;
  journal: StoredSdkJournal;
  files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">;
}) {
  const { files, journal } = options;
  const directory = journalDirectory(options.chatId, journal.generation);
  return async (name: JournalName, offset: number, limit: number) => {
    files.assertCurrent();
    const file = journal.files.find((entry) => entry.name === name);
    if (!file || !Number.isSafeInteger(offset) || offset < 0 || offset >= file.bytes) {
      throw new Error("Invalid SDK journal snapshot offset.");
    }

    const chunkSize = Math.min(MEMBER_WORKER_CHUNK_BYTES, file.bytes - offset);
    if (
      offset % MEMBER_WORKER_CHUNK_BYTES !== 0 ||
      !Number.isSafeInteger(limit) ||
      limit < chunkSize ||
      limit > MEMBER_WORKER_CHUNK_BYTES
    ) {
      throw new Error("Invalid SDK journal snapshot chunk request.");
    }
    const bytes = await files.read(
      `${directory}/${file.name}/${offset / MEMBER_WORKER_CHUNK_BYTES}`,
    );
    files.assertCurrent();
    if (bytes.byteLength !== chunkSize) {
      throw new Error("Stored SDK journal chunk does not match its manifest.");
    }
    return { data: bytes, totalBytes: file.bytes, eof: offset + chunkSize === file.bytes };
  };
}

export async function* readCommittedSdkJournalEvents(options: {
  chatId: string;
  journal: StoredSdkJournal;
  files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">;
}): AsyncGenerator<unknown> {
  const file = options.journal.files.find(({ name }) => name === "events.jsonl");
  if (!file) {
    throw new Error("The committed SDK journal has no events file.");
  }
  const read = openCommittedSdkJournal(options);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const hash = createHash("sha256");
  let pending = "";
  for (let offset = 0; offset < file.bytes;) {
    const chunk = await read(file.name, offset, MEMBER_WORKER_CHUNK_BYTES);
    hash.update(chunk.data);
    offset += chunk.data.byteLength;
    const lines = (pending + decoder.decode(chunk.data, { stream: !chunk.eof })).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line) {
        const event: unknown = JSON.parse(line);
        yield event;
      }
    }
  }
  if (pending) {
    const event: unknown = JSON.parse(pending);
    yield event;
  }
  if (hash.digest("hex") !== file.sha256) {
    throw new Error("The committed SDK journal events failed checksum verification.");
  }
}

export async function readCommittedSdkJournalImage(
  options: Parameters<typeof readCommittedSdkJournalEvents>[0],
  image: { assetId: string; metadata: { mimeType: string; size: number } },
) {
  const { assetId, metadata } = image;
  let bytes: Buffer | undefined;
  for await (const event of readCommittedSdkJournalEvents(options)) {
    if (
      bytes ||
      !isRecord(event) ||
      event.type !== "session.binary_asset" ||
      !isRecord(event.data) ||
      event.data.assetId !== assetId
    ) {
      continue;
    }
    const { data } = event;
    if (
      data.type !== "image" ||
      data.mimeType !== metadata.mimeType ||
      data.byteLength !== metadata.size ||
      typeof data.data !== "string" ||
      data.data.length !== 4 * Math.ceil(metadata.size / 3)
    ) {
      throw new Error("The saved SDK journal image does not match its metadata.");
    }
    const candidate = Buffer.from(data.data, "base64");
    if (
      candidate.byteLength !== metadata.size ||
      `sha256:${createHash("sha256").update(candidate).digest("hex")}` !== assetId ||
      (await detectMime({ buffer: candidate })) !== metadata.mimeType
    ) {
      throw new Error("The saved SDK journal image failed integrity verification.");
    }
    bytes = candidate;
  }
  return bytes;
}
