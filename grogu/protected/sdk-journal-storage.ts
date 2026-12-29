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
type AppendUnavailable =
  | "no_prior_events"
  | "events_did_not_grow"
  | "prefix_changed"
  | "not_record_boundary"
  | "prefix_check_unavailable";
type JournalChecks = { sealMs: number; storedPrefixMs: number; recordReadMs: number };
export type VerifySdkJournal = (
  records: AsyncIterable<SdkJournalRecord>,
  readAppend: (() => AsyncIterable<SdkJournalRecord>) | undefined,
  staged: {
    bytes: { journal_bytes: number; written_bytes: number };
    appendUnavailable: AppendUnavailable;
    checks: JournalChecks;
  },
) => Promise<
  | StoredSdkJournal["importedIdentities"]
  | {
      append: NonNullable<StoredSdkJournal["importedIdentities"]>;
      visibleRequestIds?: readonly string[];
    }
  | { identities: StoredSdkJournal["importedIdentities"]; visibleRequestIds: readonly string[] }
>;

function journalDirectory(chatId: string, generation: string) {
  if (!validProtectedChatId(chatId) || !validProtectedChatId(generation)) {
    throw new Error("The SDK journal requires a valid protected chat and generation.");
  }
  return `${chatSdkJournalDirectory(chatId)}/${generation}`;
}

export async function retireSdkJournalGeneration(
  files: Pick<AuthorizedUserFiles, "remove">,
  chatId: string,
  generation: Pick<SdkJournalGeneration, "generation">,
) {
  try {
    await files.remove(journalDirectory(chatId, generation.generation));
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
  verify?: VerifySdkJournal;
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
  let writtenBytes = 0;
  let appendUnavailable: AppendUnavailable = "no_prior_events";
  const checks: JournalChecks = { sealMs: 0, storedPrefixMs: 0, recordReadMs: 0 };
  let eventAppend:
    | { offset: number; sha256: string; verifyPrefix: (() => Promise<void>)[] }
    | undefined;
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
        const appendOffset =
          options.verify &&
          file.name === "events.jsonl" &&
          priorFile &&
          priorFile.bytes > 0 &&
          priorFile.bytes < file.bytes
            ? priorFile.bytes
            : undefined;
        const prefixHash = appendOffset === undefined ? undefined : createHash("sha256");
        const appendHash = appendOffset === undefined ? undefined : createHash("sha256");
        let appendOnRecordBoundary = false;
        const verifyPrefix: (() => Promise<void>)[] = [];
        let prefixChunks = 0;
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
          await stageSdkJournalSnapshotFile(file, fileSource, async (chunk, offset, eof) => {
            if (appendOffset !== undefined) {
              const split = Math.max(0, Math.min(chunk.byteLength, appendOffset - offset));
              prefixHash?.update(chunk.subarray(0, split));
              appendHash?.update(chunk.subarray(split));
              if (split > 0 && offset + split === appendOffset) {
                appendOnRecordBoundary = chunk[split - 1] === 10;
              }
            }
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
            const coversPrefix =
              appendOffset !== undefined &&
              offset + chunk.byteLength - data.byteLength < appendOffset;
            if (coversPrefix) {
              prefixChunks++;
            }
            await files.create(name, data, {
              durable: false,
              ...(coversPrefix && {
                onStored: (verify) => verifyPrefix.push(verify),
              }),
            });
            writtenBytes += data.byteLength;
          });
          if (options.verify && file.name === "events.jsonl" && priorFile?.bytes) {
            if (appendOffset === undefined || !appendHash) {
              appendUnavailable = "events_did_not_grow";
            } else if (prefixHash?.digest("hex") !== priorFile.sha256) {
              appendUnavailable = "prefix_changed";
            } else if (!appendOnRecordBoundary) {
              appendUnavailable = "not_record_boundary";
            } else if (prefixChunks !== verifyPrefix.length) {
              appendUnavailable = "prefix_check_unavailable";
            } else {
              eventAppend = {
                offset: appendOffset,
                sha256: appendHash.digest("hex"),
                verifyPrefix,
              };
            }
          }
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
      const read = openCommittedSdkJournal({ chatId: lease.chatId, journal: next, files });
      const append = eventAppend;
      const verified = await options.verify(
        readSdkJournalRecords(next, read, undefined, checks),
        append &&
          async function* () {
            yield* readSdkJournalRecords(next, read, append, checks);
            // Staging copied this prefix. Check the stored ciphertext before
            // relying on the previous generation's projection.
            const started = performance.now();
            try {
              for (const verify of append.verifyPrefix) {
                await verify();
              }
            } finally {
              checks.storedPrefixMs += performance.now() - started;
            }
          },
        {
          bytes: {
            journal_bytes: manifest.files.reduce((bytes, file) => bytes + file.bytes, 0),
            written_bytes: writtenBytes,
          },
          appendUnavailable,
          checks,
        },
      );
      const withRequestIds = verified && "visibleRequestIds" in verified ? verified : undefined;
      const identityChange = verified && "identities" in verified ? verified.identities : verified;
      const identities =
        identityChange && "append" in identityChange
          ? [...(prior?.importedIdentities ?? []), ...identityChange.append]
          : identityChange;
      next = {
        ...next,
        ...(identities && { importedIdentities: identities }),
        ...(withRequestIds && { visibleRequestIds: withRequestIds.visibleRequestIds }),
      };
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
  append?: { offset: number; sha256: string },
  checks?: JournalChecks,
): AsyncGenerator<SdkJournalRecord> {
  const file = journal.files.find(({ name }) => name === "events.jsonl");
  if (!file) {
    throw new Error("The committed SDK journal has no events file.");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const hash = createHash("sha256");
  let pending = "";
  let recordOffset = append?.offset ?? 0;
  for (
    let offset = recordOffset - (recordOffset % MEMBER_WORKER_CHUNK_BYTES);
    offset < file.bytes;
  ) {
    const limit = Math.min(MEMBER_WORKER_CHUNK_BYTES, file.bytes - offset);
    const readStart = checks && performance.now();
    const chunk = await read(file.name, offset, limit);
    if (checks && readStart !== undefined) {
      checks.recordReadMs += performance.now() - readStart;
    }
    if (
      chunk.data.byteLength !== limit ||
      chunk.totalBytes !== file.bytes ||
      chunk.eof !== (offset + limit === file.bytes)
    ) {
      throw new Error("The SDK journal changed during record verification.");
    }
    const data = chunk.data.subarray(Math.max(0, (append?.offset ?? 0) - offset));
    const hashStart = checks && performance.now();
    hash.update(data);
    if (checks && hashStart !== undefined) {
      checks.sealMs += performance.now() - hashStart;
    }
    offset += chunk.data.byteLength;
    const lines = (pending + decoder.decode(data, { stream: !chunk.eof })).split("\n");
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
  const digestStart = checks && performance.now();
  const digest = hash.digest("hex");
  if (checks && digestStart !== undefined) {
    checks.sealMs += performance.now() - digestStart;
  }
  if (digest !== (append?.sha256 ?? file.sha256)) {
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
