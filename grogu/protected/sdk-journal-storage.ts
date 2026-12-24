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
  SdkJournalChecksumMismatch,
  stageSdkJournalSnapshotFile,
  type SdkJournalGeneration,
  type SdkJournalLease,
  type SdkJournalSnapshotManifest,
  type StoredSdkJournal,
} from "./sdk-journal-snapshot.js";

type SnapshotSource = Parameters<typeof stageSdkJournalSnapshotFile>[1];

/**
 * Each stored file costs a synchronous fsync on the host event loop, so new generations group
 * worker chunks into larger files. Generations without chunkBytes use one file per worker chunk.
 */
export const SDK_JOURNAL_STORED_CHUNK_BYTES = MEMBER_WORKER_CHUNK_BYTES * 32;

function storedChunkBytes(journal: Pick<StoredSdkJournal, "chunkBytes">) {
  const bytes = journal.chunkBytes ?? MEMBER_WORKER_CHUNK_BYTES;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes % MEMBER_WORKER_CHUNK_BYTES !== 0) {
    throw new Error("The committed SDK journal has an invalid chunk size.");
  }
  return bytes;
}

/** Keeps stored chunks within the deployment's per-file limit, in whole worker chunks. */
export function sdkJournalStoredChunkBytes(maxFileBytes: number | null) {
  if (maxFileBytes === null) {
    return SDK_JOURNAL_STORED_CHUNK_BYTES;
  }
  const whole = Math.floor(maxFileBytes / MEMBER_WORKER_CHUNK_BYTES) * MEMBER_WORKER_CHUNK_BYTES;
  return Math.min(SDK_JOURNAL_STORED_CHUNK_BYTES, Math.max(MEMBER_WORKER_CHUNK_BYTES, whole));
}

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

const snapshotReaders = new Map<string, { count: number; retired: boolean }>();

export function holdSdkJournalGeneration(
  files: Pick<AuthorizedUserFiles, "remove">,
  chatId: string,
  generation: Pick<SdkJournalGeneration, "generation">,
) {
  const key = journalDirectory(chatId, generation.generation);
  const held = snapshotReaders.get(key) ?? { count: 0, retired: false };
  held.count++;
  snapshotReaders.set(key, held);
  const release = async () => {
    if (--held.count === 0) {
      snapshotReaders.delete(key);
      if (held.retired) {
        await retireSdkJournalGeneration(files, chatId, generation);
      }
    }
  };
  let released: Promise<void> | undefined;
  return () => (released ??= release());
}

export async function retireSdkJournalGeneration(
  files: Pick<AuthorizedUserFiles, "remove">,
  chatId: string,
  generation: Pick<SdkJournalGeneration, "generation">,
) {
  const key = journalDirectory(chatId, generation.generation);
  const held = snapshotReaders.get(key);
  if (held) {
    held.retired = true;
    return;
  }
  try {
    await files.remove(key);
  } catch (error) {
    if (!(error instanceof FsSafeError && error.code === "not-found")) {
      throw error;
    }
  }
}

/** Verify and install the sealed snapshot through the caller's charged member files. */
export async function publishSdkJournalSnapshot(options: {
  lease: SdkJournalLease;
  manifest: unknown;
  importedIdentities?: StoredSdkJournal["importedIdentities"];
  source: SnapshotSource;
  /** The lease's expected generation; its stored bytes stand in for an unchanged worker prefix. */
  committed?: StoredSdkJournal;
  files: Pick<
    AuthorizedUserFiles,
    "assertCurrent" | "create" | "read" | "remove" | "removeFile" | "sync"
  >;
  noteTransfer?(transfer: {
    reusedBytes: number;
    workerBytes: number;
    prefixMismatches: number;
  }): void;
  /** The per-file limit enforced by files.create, when the deployment sets one. */
  maxFileBytes: number | null;
  verify?: VerifyJournal;
  commit: (next: StoredSdkJournal, acknowledge: () => void) => Promise<void>;
  retainForRecovery(generation: SdkJournalGeneration, error: unknown): void;
}): Promise<StoredSdkJournal> {
  const { lease, source, files } = options;
  const chunkBytes = sdkJournalStoredChunkBytes(options.maxFileBytes);
  source.assertCurrent();
  const manifest = parseSdkJournalSnapshot(options.manifest, {
    leaseId: lease.leaseId,
    sdkSessionId: lease.expected?.sdkSessionId,
  });
  let next: StoredSdkJournal = {
    generation: randomUUID(),
    sdkSessionId: manifest.sdkSessionId,
    files: manifest.files,
    chunkBytes,
    ...(options.importedIdentities && { importedIdentities: options.importedIdentities }),
  };
  const directory = journalDirectory(lease.chatId, next.generation);
  let stagingStarted = false;
  let committing = false;
  let committed = false;
  const staged: string[] = [];
  const prior =
    options.committed && options.committed.generation === lease.expected?.generation
      ? options.committed
      : undefined;
  const readCommitted =
    prior && openCommittedSdkJournal({ chatId: lease.chatId, journal: prior, files });
  const transfer = { reusedBytes: 0, workerBytes: 0, prefixMismatches: 0 };
  try {
    for (const file of manifest.files) {
      const priorFile = prior?.files.find((entry) => entry.name === file.name);
      // SDK journals grow by appending, so only whole worker chunks before the old end are reused.
      let reuse = priorFile
        ? Math.floor(Math.min(priorFile.bytes, file.bytes) / MEMBER_WORKER_CHUNK_BYTES) *
          MEMBER_WORKER_CHUNK_BYTES
        : 0;
      for (;;) {
        const names: string[] = [];
        let index = 0;
        let pending: Uint8Array[] = [];
        let pendingBytes = 0;
        let reused = 0;
        const reusing = reuse;
        const fileSource: SnapshotSource = {
          assertCurrent: source.assertCurrent,
          async read(name, offset, limit) {
            if (!readCommitted || offset >= reusing) {
              const chunk = await source.read(name, offset, limit);
              transfer.workerBytes += chunk.data.byteLength;
              return chunk;
            }
            const { data } = await readCommitted(name, offset, limit);
            reused += data.byteLength;
            return { data, totalBytes: file.bytes, eof: offset + data.byteLength === file.bytes };
          },
        };
        try {
          // The worker's whole-file checksum still binds any reused prefix.
          await stageSdkJournalSnapshotFile(file, fileSource, async (chunk, _offset, eof) => {
            pending.push(chunk);
            pendingBytes += chunk.byteLength;
            if (pendingBytes < chunkBytes && !eof) {
              return;
            }
            const data = Buffer.concat(pending, pendingBytes);
            pending = [];
            pendingBytes = 0;
            stagingStarted = true;
            const name = `${directory}/${file.name}/${index++}`;
            names.push(name);
            staged.push(name);
            // Durability comes from one async flush below; a synchronous fsync per
            // file would stall every member's requests on the shared event loop.
            await files.create(name, data, { durable: false });
          });
          transfer.reusedBytes += reused;
          break;
        } catch (error) {
          if (!(error instanceof SdkJournalChecksumMismatch) || reusing === 0) {
            throw error;
          }
          // A rewritten journal, such as after compaction, is copied whole from the worker.
          transfer.prefixMismatches++;
          for (const name of names) {
            await files.removeFile(name);
            staged.splice(staged.indexOf(name), 1);
          }
          reuse = 0;
        }
      }
    }
    await files.sync(staged);
    options.noteTransfer?.(transfer);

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
  const storedBytes = storedChunkBytes(journal);
  // Sequential worker reads fall inside one stored chunk until it is exhausted.
  let cached: { name: JournalName; index: number; bytes: Buffer } | undefined;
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
    const index = Math.floor(offset / storedBytes);
    if (cached?.name !== file.name || cached.index !== index) {
      const bytes = await files.read(`${directory}/${file.name}/${index}`);
      files.assertCurrent();
      if (bytes.byteLength !== Math.min(storedBytes, file.bytes - index * storedBytes)) {
        throw new Error("Stored SDK journal chunk does not match its manifest.");
      }
      cached = { name: file.name, index, bytes };
    }
    const start = offset - index * storedBytes;
    const data = cached.bytes.subarray(start, start + chunkSize);
    return { data, totalBytes: file.bytes, eof: offset + chunkSize === file.bytes };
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
    derived?: { sha256: string };
  },
) {
  const { assetId, metadata, range, derived } = image;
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
    `sha256:${createHash("sha256").update(bytes).digest("hex")}` !==
      (derived ? `sha256:${derived.sha256}` : assetId) ||
    (await detectMime({ buffer: bytes })) !== metadata.mimeType
  ) {
    throw new Error("The saved SDK journal image failed integrity verification.");
  }
  return bytes;
}
