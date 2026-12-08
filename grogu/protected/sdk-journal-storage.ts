import { createHash, randomUUID } from "node:crypto";
import { detectMime } from "@openclaw/media-core/mime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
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
type VerifyJournal = (
  records: AsyncIterable<SdkJournalRecord>,
) => Promise<StoredSdkJournal["importedIdentities"]>;

function journalDirectory(chatId: string, generation: string) {
  if (!validProtectedChatId(chatId) || !validProtectedChatId(generation)) {
    throw new Error("The SDK journal requires a valid protected chat and generation.");
  }
  return `${chatSdkJournalDirectory(chatId)}/${generation}`;
}

export async function retireSdkJournalGeneration(
  files: Pick<AuthorizedUserFiles, "remove">,
  chatId: string,
  generation: SdkJournalGeneration,
) {
  try {
    await files.remove(journalDirectory(chatId, generation.generation));
  } catch (error) {
    if (!(error instanceof FsSafeError && error.code === "not-found")) {
      throw error;
    }
  }
}

/** Verify the sealed snapshot, or install it through the caller's charged member files. */
export async function publishSdkJournalSnapshot(options: {
  lease: SdkJournalLease;
  manifest: unknown;
  importedIdentities?: StoredSdkJournal["importedIdentities"];
  source: SnapshotSource;
  files: Pick<AuthorizedUserFiles, "assertCurrent" | "create" | "read" | "remove">;
  verify?: VerifyJournal;
  commit: ((next: StoredSdkJournal, acknowledge: () => void) => Promise<void>) | null;
  retainForRecovery(generation: SdkJournalGeneration, error: unknown): void;
}): Promise<StoredSdkJournal> {
  const { lease, source, files } = options;
  source.assertCurrent();
  const manifest = parseSdkJournalSnapshot(options.manifest, {
    leaseId: lease.leaseId,
    sdkSessionId: lease.expected?.sdkSessionId,
  });
  let next: StoredSdkJournal = {
    generation: randomUUID(),
    sdkSessionId: manifest.sdkSessionId,
    files: manifest.files,
    ...(options.importedIdentities && { importedIdentities: options.importedIdentities }),
  };
  if (!options.commit) {
    if (!options.verify) {
      throw new Error("An SDK journal dry run requires history verification.");
    }
    for (const file of manifest.files) {
      if (file.name !== "events.jsonl") {
        await stageSdkJournalSnapshotFile(file, source, async () => {});
      }
    }
    const identities = await options.verify(
      readSdkJournalRecords(next, async (name, offset, limit) => {
        source.assertCurrent();
        const chunk = await source.read(name, offset, limit);
        source.assertCurrent();
        return chunk;
      }),
    );
    source.assertCurrent();
    return { ...next, ...(identities && { importedIdentities: identities }) };
  }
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

    if (options.verify) {
      source.assertCurrent();
      const identities = await options.verify(
        readCommittedSdkJournalRecords({ chatId: lease.chatId, journal: next, files }),
      );
      next = { ...next, ...(identities && { importedIdentities: identities }) };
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
        await retireSdkJournalGeneration(files, lease.chatId, next);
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
        await retireSdkJournalGeneration(files, lease.chatId, lease.expected);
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

export type SdkJournalRecordRange = { offset: number; bytes: number };
export type SdkJournalRecord = { event: unknown; range?: SdkJournalRecordRange };

export function readCommittedSdkJournalRecords(options: {
  chatId: string;
  journal: StoredSdkJournal;
  files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">;
}) {
  return readSdkJournalRecords(options.journal, openCommittedSdkJournal(options));
}

async function* readSdkJournalRecords(
  journal: StoredSdkJournal,
  read: SnapshotSource["read"],
): AsyncGenerator<SdkJournalRecord> {
  const file = journal.files.find(({ name }) => name === "events.jsonl");
  if (!file) {
    throw new Error("The committed SDK journal has no events file.");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const hash = createHash("sha256");
  let pending = "";
  let recordOffset = 0;
  for (let offset = 0; offset < file.bytes;) {
    const limit = Math.min(MEMBER_WORKER_CHUNK_BYTES, file.bytes - offset);
    const chunk = await read(file.name, offset, limit);
    if (
      chunk.data.byteLength !== limit ||
      chunk.totalBytes !== file.bytes ||
      chunk.eof !== (offset + limit === file.bytes)
    ) {
      throw new Error("The SDK journal changed during record verification.");
    }
    hash.update(chunk.data);
    offset += chunk.data.byteLength;
    const lines = (pending + decoder.decode(chunk.data, { stream: !chunk.eof })).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const bytes = Buffer.byteLength(line);
      if (line) {
        const event: unknown = JSON.parse(line);
        yield { event, range: { offset: recordOffset, bytes } };
      }
      recordOffset += bytes + 1;
    }
  }
  if (pending) {
    const event: unknown = JSON.parse(pending);
    yield { event, range: { offset: recordOffset, bytes: Buffer.byteLength(pending) } };
  }
  if (hash.digest("hex") !== file.sha256) {
    throw new Error("The committed SDK journal events failed checksum verification.");
  }
}

export async function readCommittedSdkJournalImage(
  options: Parameters<typeof readCommittedSdkJournalRecords>[0],
  image: {
    assetId: string;
    metadata: { mimeType: string; size: number };
    range: SdkJournalRecordRange;
  },
) {
  const { assetId, metadata, range } = image;
  const end = range.offset + range.bytes;
  const file = options.journal.files.find(({ name }) => name === "events.jsonl");
  if (!file || range.bytes <= 0 || range.offset < 0 || end > file.bytes) {
    throw new Error("The saved SDK journal image is outside the committed event file.");
  }
  const record = Buffer.alloc(range.bytes);
  const read = openCommittedSdkJournal(options);
  let index = 0;
  for (
    let offset = range.offset - (range.offset % MEMBER_WORKER_CHUNK_BYTES);
    offset < end;
    offset += MEMBER_WORKER_CHUNK_BYTES
  ) {
    const { data } = await read("events.jsonl", offset, MEMBER_WORKER_CHUNK_BYTES);
    const part = data.subarray(Math.max(0, range.offset - offset), end - offset);
    record.set(part, index);
    index += part.byteLength;
  }
  const event: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(record),
  );
  if (
    !isRecord(event) ||
    event.type !== "session.binary_asset" ||
    !isRecord(event.data) ||
    event.data.assetId !== assetId ||
    event.data.type !== "image" ||
    event.data.mimeType !== metadata.mimeType ||
    event.data.byteLength !== metadata.size ||
    typeof event.data.data !== "string" ||
    event.data.data.length !== 4 * Math.ceil(metadata.size / 3)
  ) {
    throw new Error("The saved SDK journal image does not match its metadata.");
  }
  const bytes = Buffer.from(event.data.data, "base64");
  if (
    bytes.byteLength !== metadata.size ||
    `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== assetId ||
    (await detectMime({ buffer: bytes })) !== metadata.mimeType
  ) {
    throw new Error("The saved SDK journal image failed integrity verification.");
  }
  return bytes;
}
