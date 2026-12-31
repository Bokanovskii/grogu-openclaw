import { createHash, randomUUID } from "node:crypto";
import { detectMime } from "@openclaw/media-core/mime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../src/infra/sqlite-worker-contract.js";
import { StorageValueCorruptionError } from "../../src/storage/encryption.js";
import { chatSdkJournalDirectory, removeChatSdkJournalGeneration } from "./chat-files.js";
import { validProtectedChatId } from "./chat-session-store.js";
import { ProtectedJournalDamagedError } from "./errors.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { buildSdkJournalPageIndex, currentSdkJournalPageIndex } from "./sdk-journal-page-index.js";
import {
  parseSdkJournalSnapshot,
  SdkJournalChecksumMismatch,
  stageSdkJournalSnapshotFile,
  type SdkJournalGeneration,
  type SdkJournalLease,
  type SdkJournalReadScope,
  type SdkJournalSnapshotManifest,
  type StoredSdkJournal,
} from "./sdk-journal-snapshot.js";
import type { JournalSaveFacts } from "./telemetry-contract.js";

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
type Chunk = NonNullable<StoredSdkJournal["chunks"]>[JournalName][number];
type JournalReader = SnapshotSource["read"] & SdkJournalReadScope & { authenticatedChunks?: true };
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
    staging: NonNullable<JournalSaveFacts["staging"]>;
    appendUnavailable: AppendUnavailable;
    checks: JournalChecks;
  },
) => Promise<
  | StoredSdkJournal["importedIdentities"]
  | {
      append: NonNullable<StoredSdkJournal["importedIdentities"]>;
      visibleRequestIds?: readonly string[];
      indexAppend?: true;
    }
  | { identities: StoredSdkJournal["importedIdentities"]; visibleRequestIds: readonly string[] }
>;

function savedJournalIdentities(identities: NonNullable<StoredSdkJournal["importedIdentities"]>) {
  // Project the same metadata shape that readers get from the saved entry.
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- Match the entry's JSON encoding.
  return JSON.parse(JSON.stringify(identities)) as typeof identities; // SAFETY: The typed entry metadata is JSON-compatible; the round trip drops optional undefined fields.
}

function journalDirectory(chatId: string, generation: string) {
  if (!validProtectedChatId(chatId) || !validProtectedChatId(generation)) {
    throw new Error("The SDK journal requires a valid protected chat and generation.");
  }
  return `${chatSdkJournalDirectory(chatId)}/${generation}`;
}

function retireSdkJournalGeneration(
  files: JournalFiles,
  chatId: string,
  generation: Pick<SdkJournalGeneration, "generation">,
) {
  return removeChatSdkJournalGeneration(files, journalDirectory(chatId, generation.generation));
}

type JournalFiles = Pick<AuthorizedUserFiles, "list" | "remove" | "removeFile">;
export type SdkJournalRetirement = SdkJournalGeneration &
  Partial<Pick<StoredSdkJournal, "chunks" | "files" | "chunkBytes">>;

function chunkPath(chatId: string, generation: string, name: JournalName, index: number) {
  return `${journalDirectory(chatId, generation)}/${name}/${index}`;
}

function referencedChunks(chatId: string, ...journals: (SdkJournalRetirement | null)[]) {
  const generations = new Map<string, Set<string> | null>();
  for (const journal of journals) {
    if (!journal) {
      continue;
    }
    if (!journal.chunks || !journal.files) {
      generations.set(journal.generation, null);
      continue;
    }
    for (const file of journal.files) {
      journal.chunks[file.name].forEach(({ generation }, index) => {
        const current = generations.get(generation);
        if (current !== null) {
          const paths = current ?? new Set<string>();
          paths.add(chunkPath(chatId, generation, file.name, index));
          generations.set(generation, paths);
        }
      });
    }
  }
  return generations;
}

/** Call before the listener admits readers or writers, after a durable checkpoint. */
export async function recoverSdkJournalFiles(
  files: JournalFiles & Pick<AuthorizedUserFiles, "assertCurrent" | "read">,
  chatId: string,
  live: (SdkJournalRetirement | null)[],
  onDamaged?: (chatId: string) => Promise<void>,
) {
  const list = async (directory: string) => {
    try {
      return await files.list(directory);
    } catch (error) {
      if (error instanceof FsSafeError && error.code === "not-found") {
        return [];
      }
      throw error;
    }
  };
  const kept = referencedChunks(chatId, ...live);
  const remove: (() => Promise<void>)[] = [];
  for (const generation of await list(chatSdkJournalDirectory(chatId))) {
    if (!validProtectedChatId(generation)) {
      continue;
    }
    const paths = kept.get(generation);
    if (paths === undefined) {
      remove.push(() => retireSdkJournalGeneration(files, chatId, { generation }));
    } else if (paths !== null) {
      for (const name of ["events.jsonl", "workspace.yaml"] as const) {
        for (const index of await list(`${journalDirectory(chatId, generation)}/${name}`)) {
          const path = `${journalDirectory(chatId, generation)}/${name}/${index}`;
          if (/^(0|[1-9][0-9]*)$/u.test(index) && !paths.has(path)) {
            remove.push(() => files.removeFile(path));
          }
        }
      }
    }
  }
  if (!remove.length) {
    return 0;
  }
  for (const journal of live) {
    if (!journal?.files) {
      continue;
    }
    try {
      const read = openCommittedSdkJournal({
        chatId,
        files,
        journal: { ...journal, files: journal.files },
      });
      for (const file of journal.files) {
        await stageSdkJournalSnapshotFile(
          file,
          { assertCurrent: files.assertCurrent, read },
          async () => {},
          read.authenticatedChunks ? "stored-chunks" : undefined,
        );
      }
    } catch (error) {
      if (
        !(
          error instanceof SdkJournalChecksumMismatch ||
          error instanceof ProtectedJournalDamagedError
        ) &&
        !(error instanceof FsSafeError && error.code === "not-found")
      ) {
        throw error;
      }
      await onDamaged?.(chatId);
      return 0;
    }
  }
  for (const cleanup of remove) {
    await cleanup();
  }
  return remove.length;
}

// Pin only actual reads, not a prepared reader that might never run.
const activeReads = new Map<string, Set<Promise<void>>>();

function pinRead(chatId: string) {
  const reads = activeReads.get(chatId) ?? new Set<Promise<void>>();
  activeReads.set(chatId, reads);
  const { promise, resolve } = Promise.withResolvers<void>();
  reads.add(promise);
  return () => {
    reads.delete(promise);
    if (!reads.size) {
      activeReads.delete(chatId);
    }
    resolve();
  };
}

/** Remove the old version's physical files, except those in the new version's chunk map. */
export async function retireSupersededSdkJournal(
  files: JournalFiles,
  chatId: string,
  previous: SdkJournalRetirement,
  current: StoredSdkJournal | null,
) {
  await Promise.all(activeReads.get(chatId) ?? []);
  const kept = referencedChunks(chatId, current);
  const obsolete = referencedChunks(chatId, previous);
  if (!obsolete.has(previous.generation)) {
    obsolete.set(previous.generation, null);
  }
  for (const [generation, paths] of obsolete) {
    const live = kept.get(generation);
    if (live === undefined) {
      await retireSdkJournalGeneration(files, chatId, { generation });
    } else if (live !== null) {
      for (const path of paths ?? []) {
        if (!live.has(path)) {
          try {
            await files.removeFile(path);
          } catch (error) {
            if (!(error instanceof FsSafeError && error.code === "not-found")) {
              throw error;
            }
          }
        }
      }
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
  files: JournalFiles & Pick<AuthorizedUserFiles, "assertCurrent" | "create" | "read" | "sync">;
  noteTransfer?(transfer: {
    reusedBytes: number;
    workerBytes: number;
    prefixMismatches: number;
  }): void;
  /** The per-file limit enforced by files.create, when the deployment sets one. */
  maxFileBytes: number | null;
  verify?: VerifySdkJournal;
  indexPages?: true;
  onProjection?: Parameters<typeof buildSdkJournalPageIndex>[0]["onProjection"];
  commit: (next: StoredSdkJournal, acknowledge: () => void) => Promise<void>;
  retainForRecovery(generation: SdkJournalRetirement, error: unknown): void;
}): Promise<StoredSdkJournal> {
  const { lease, files, source } = options;
  const chunkBytes = sdkJournalStoredChunkBytes(options.maxFileBytes);
  source.assertCurrent();
  const manifest = parseSdkJournalSnapshot(options.manifest, {
    leaseId: lease.leaseId,
    sdkSessionId: lease.expected?.sdkSessionId,
  });
  let next: StoredSdkJournal = {
    generation: randomUUID(),
    sdkSessionId: manifest.sdkSessionId,
    files: manifest.files.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })),
    chunkBytes,
    ...(options.importedIdentities && { importedIdentities: options.importedIdentities }),
  };
  const directory = journalDirectory(lease.chatId, next.generation);
  let stagingStarted = false;
  let committing = false;
  let committed = false;
  const staged: string[] = [];
  const verifyAppendedChunks: (() => Promise<void>)[] = [];
  const prior =
    options.committed &&
    options.committed.generation === lease.expected?.generation &&
    options.committed.sdkSessionId === lease.expected.sdkSessionId
      ? options.committed
      : undefined;
  const readCommitted =
    prior && openCommittedSdkJournal({ chatId: lease.chatId, journal: prior, files });
  const transfer = { reusedBytes: 0, workerBytes: 0, prefixMismatches: 0 };
  let workerReadMs = 0;
  let chunkWriteMs = 0;
  let chunkHashMs = 0;
  let writtenBytes = 0;
  let appendUnavailable: AppendUnavailable = "no_prior_events";
  const checks: JournalChecks = { sealMs: 0, storedPrefixMs: 0, recordReadMs: 0 };
  const chunks = { "events.jsonl": [] as Chunk[], "workspace.yaml": [] as Chunk[] };
  next.chunks = chunks;
  const priorEvents = prior?.files.find(({ name }) => name === "events.jsonl");
  const eventPrefix = manifest.files.find(({ name }) => name === "events.jsonl")?.prefix;
  const appendSealed =
    prior?.chunkBytes === chunkBytes &&
    prior.chunks &&
    priorEvents &&
    eventPrefix?.bytes === priorEvents.bytes &&
    eventPrefix.sha256 === priorEvents.sha256;
  let eventAppend:
    | { offset: number; sha256: string; verifyPrefix: (() => Promise<void>)[] }
    | undefined;
  const readWorker: SnapshotSource["read"] = async (...args) => {
    const started = performance.now();
    const chunk = await source.read(...args);
    workerReadMs += performance.now() - started;
    transfer.workerBytes += chunk.data.byteLength;
    return chunk;
  };
  const writeChunk = async (
    file: JournalName,
    name: string,
    data: Buffer,
    onStored?: NonNullable<Parameters<typeof files.create>[2]>["onStored"],
  ) => {
    stagingStarted = true;
    staged.push(name);
    const writeStarted = performance.now();
    await files.create(name, data, { durable: false, onStored });
    const hashStarted = performance.now();
    chunkWriteMs += hashStarted - writeStarted;
    chunks[file].push({
      generation: next.generation,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
    chunkHashMs += performance.now() - hashStarted;
    writtenBytes += data.byteLength;
  };
  const stageStarted = performance.now();
  try {
    for (const file of manifest.files) {
      const priorFile = prior?.files.find((entry) => entry.name === file.name);
      const priorChunks = appendSealed ? prior?.chunks?.[file.name] : undefined;
      const prefix = file.prefix;
      if (
        priorChunks &&
        priorFile &&
        file.bytes === priorFile.bytes &&
        file.sha256 === priorFile.sha256
      ) {
        chunks[file.name] = priorChunks;
        transfer.reusedBytes += file.bytes;
        if (file.name === "events.jsonl") {
          appendUnavailable = "events_did_not_grow";
        }
        continue;
      }
      if (
        priorChunks &&
        priorFile &&
        prefix?.bytes === priorFile.bytes &&
        prefix.sha256 === priorFile.sha256
      ) {
        const fullChunks = Math.floor(prefix.bytes / chunkBytes);
        chunks[file.name] = priorChunks.slice(0, fullChunks);
        const start = fullChunks * chunkBytes;
        const previousPartial = start < prefix.bytes ? priorChunks[fullChunks] : undefined;
        const partial = previousPartial && createHash("sha256");
        let pending: Uint8Array[] = [];
        let pendingBytes = 0;
        await stageSdkJournalSnapshotFile(
          file,
          {
            assertCurrent: source.assertCurrent,
            async read(name, offset, limit) {
              if (readCommitted && offset + limit <= prefix.bytes) {
                const { data } = await readCommitted(name, offset, limit);
                return { data, totalBytes: file.bytes, eof: false };
              }
              return readWorker(name, offset, limit);
            },
          },
          async (data, offset, eof) => {
            const overlap = Math.max(0, Math.min(data.byteLength, prefix.bytes - offset));
            if (overlap && partial && previousPartial) {
              partial.update(data.subarray(0, overlap));
              if (
                offset + overlap === prefix.bytes &&
                partial.digest("hex") !== previousPartial.sha256
              ) {
                throw new SdkJournalChecksumMismatch(
                  "The SDK journal snapshot checksum did not match.",
                );
              }
            }
            pending.push(data);
            pendingBytes += data.byteLength;
            if (pendingBytes < chunkBytes && !eof) {
              return;
            }
            const stored = Buffer.concat(pending, pendingBytes);
            pending = [];
            pendingBytes = 0;
            const index = chunks[file.name].length;
            const name = chunkPath(lease.chatId, next.generation, file.name, index);
            await writeChunk(file.name, name, stored, (verify) =>
              verifyAppendedChunks.push(verify),
            );
          },
          { start, offset: prefix.bytes, sha256: prefix.tailSha256 },
        );
        transfer.reusedBytes += start;
        if (file.name === "events.jsonl") {
          const lastOffset =
            Math.floor((prefix.bytes - 1) / MEMBER_WORKER_CHUNK_BYTES) * MEMBER_WORKER_CHUNK_BYTES;
          const oldTail =
            readCommitted &&
            (await readCommitted(file.name, lastOffset, MEMBER_WORKER_CHUNK_BYTES));
          if (
            prefix.recordBoundary &&
            oldTail &&
            oldTail.data[prefix.bytes - lastOffset - 1] === 10
          ) {
            eventAppend = { offset: prefix.bytes, sha256: prefix.tailSha256, verifyPrefix: [] };
          } else {
            appendUnavailable = "not_record_boundary";
          }
        }
        continue;
      }
      // SDK journals grow by appending, so only whole worker chunks before the old end are reused.
      let reuse =
        priorFile && !eventPrefix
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
              return readWorker(name, offset, limit);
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
            const name = `${directory}/${file.name}/${index++}`;
            names.push(name);
            // Durability comes from one async flush below; a synchronous fsync per
            // file would stall every member's requests on the shared event loop.
            const coversPrefix =
              appendOffset !== undefined &&
              offset + chunk.byteLength - data.byteLength < appendOffset;
            if (coversPrefix) {
              prefixChunks++;
            }
            await writeChunk(
              file.name,
              name,
              data,
              coversPrefix ? (verify) => verifyPrefix.push(verify) : undefined,
            );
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
          chunks[file.name] = [];
          for (const name of names) {
            await files.removeFile(name);
            staged.splice(staged.indexOf(name), 1);
          }
          reuse = 0;
        }
      }
    }
    const flushStarted = performance.now();
    await files.sync(staged);
    const flushMs = performance.now() - flushStarted;
    // Read-time hashes authenticate shared files. Only new files need a write receipt.
    for (const verify of verifyAppendedChunks) {
      await verify();
    }
    const stagingMs = performance.now() - stageStarted;
    options.noteTransfer?.(transfer);

    let indexAppend = false;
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
          staging: {
            elapsed_ms: Math.round(stagingMs),
            worker_read_ms: Math.round(workerReadMs),
            chunk_write_ms: Math.round(chunkWriteMs),
            chunk_hash_ms: Math.round(chunkHashMs),
            flush_ms: Math.round(flushMs),
            worker_bytes: transfer.workerBytes,
            prior_format: prior ? (prior.chunks ? "chunked" : "legacy") : "none",
            shared_prefix: Boolean(appendSealed),
          },
          appendUnavailable,
          checks,
        },
      );
      const withRequestIds = verified && "visibleRequestIds" in verified ? verified : undefined;
      indexAppend = Boolean(verified && "indexAppend" in verified && verified.indexAppend);
      const identityChange = verified && "identities" in verified ? verified.identities : verified;
      const identities = identityChange
        ? "append" in identityChange
          ? [...(prior?.importedIdentities ?? []), ...savedJournalIdentities(identityChange.append)]
          : savedJournalIdentities(identityChange)
        : undefined;
      next = {
        ...next,
        ...(identities && { importedIdentities: identities }),
        ...(withRequestIds && { visibleRequestIds: withRequestIds.visibleRequestIds }),
      };
    }
    if (options.indexPages) {
      // The pointer owner retains prior identities unless publication supplies replacements.
      if (prior?.importedIdentities) {
        next.importedIdentities ??= prior.importedIdentities;
      }
      const candidate =
        indexAppend && eventAppend && prior ? currentSdkJournalPageIndex(prior) : undefined;
      if (candidate?.unsupported) {
        next.pageIndex = { ...candidate, generation: next.generation };
      } else if (!indexAppend || candidate) {
        next.pageIndex = await buildSdkJournalPageIndex({
          chatId: lease.chatId,
          journal: next,
          source: openCommittedSdkJournalWindows({ chatId: lease.chatId, journal: next, files }),
          previous: candidate,
          appendOffset: eventAppend?.offset,
          onProjection: options.onProjection,
        });
      }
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
        await retireSupersededSdkJournal(files, lease.chatId, prior ?? lease.expected, next);
      } catch (error) {
        options.retainForRecovery(prior ?? lease.expected, error);
      }
    }
  }
  return next;
}

export function openCommittedSdkJournal(options: {
  chatId: string;
  journal: StoredSdkJournal;
  files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">;
}): JournalReader {
  const { files, journal } = options;
  journalDirectory(options.chatId, journal.generation);
  const storedBytes = storedChunkBytes(journal);
  // Sequential worker reads fall inside one stored chunk until it is exhausted.
  let cached: { name: JournalName; index: number; bytes: Buffer } | undefined;
  const read: SnapshotSource["read"] = async (name, offset, limit) => {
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
      const chunk = journal.chunks?.[file.name]?.[index];
      if (journal.chunks && !chunk) {
        throw new ProtectedJournalDamagedError();
      }
      let bytes: Buffer;
      try {
        bytes = await files.read(
          chunkPath(options.chatId, chunk?.generation ?? journal.generation, file.name, index),
        );
      } catch (error) {
        if (
          error instanceof StorageValueCorruptionError ||
          (error instanceof FsSafeError && error.code === "not-found")
        ) {
          throw new ProtectedJournalDamagedError();
        }
        throw error;
      }
      files.assertCurrent();
      if (
        bytes.byteLength !== Math.min(storedBytes, file.bytes - index * storedBytes) ||
        (chunk && createHash("sha256").update(bytes).digest("hex") !== chunk.sha256)
      ) {
        throw new ProtectedJournalDamagedError();
      }
      cached = { name: file.name, index, bytes };
    }
    const start = offset - index * storedBytes;
    const data = cached.bytes.subarray(start, start + chunkSize);
    return { data, totalBytes: file.bytes, eof: offset + chunkSize === file.bytes };
  };
  return Object.assign(read, {
    ...(journal.chunks && { authenticatedChunks: true as const }),
    async withReadScope<T>(operation: () => Promise<T>): Promise<T> {
      const release = pinRead(options.chatId);
      try {
        return await operation();
      } finally {
        release();
      }
    },
  });
}

export type SdkJournalRecordRange = { offset: number; bytes: number };
export type SdkJournalRecord = { event: unknown; range?: SdkJournalRecordRange };

export async function* readCommittedSdkJournalRecords(options: {
  chatId: string;
  journal: StoredSdkJournal;
  files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">;
}) {
  const release = pinRead(options.chatId);
  try {
    yield* readSdkJournalRecords(options.journal, openCommittedSdkJournal(options));
  } finally {
    release();
  }
}

async function* readSdkJournalRecords(
  journal: StoredSdkJournal,
  read: SnapshotSource["read"],
  append?: { offset: number; sha256: string },
  checks?: JournalChecks,
  window?: { start: number; end: number },
): AsyncGenerator<SdkJournalRecord> {
  const file = journal.files.find(({ name }) => name === "events.jsonl");
  if (!file) {
    throw new Error("The committed SDK journal has no events file.");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const hash = !window && (append || !journal.chunks) ? createHash("sha256") : undefined;
  let pending = "";
  const start = window?.start ?? append?.offset ?? 0;
  const end = window?.end ?? file.bytes;
  if (start === end && window) {
    return;
  }
  let recordOffset = start;
  for (let offset = recordOffset - (recordOffset % MEMBER_WORKER_CHUNK_BYTES); offset < end;) {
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
    const data = chunk.data.subarray(Math.max(0, start - offset), end - offset);
    const hashStart = checks && performance.now();
    hash?.update(data);
    if (checks && hashStart !== undefined) {
      checks.sealMs += performance.now() - hashStart;
    }
    offset += chunk.data.byteLength;
    const lines = (pending + decoder.decode(data, { stream: offset < end })).split("\n");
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
  const digest = hash?.digest("hex");
  if (checks && digestStart !== undefined) {
    checks.sealMs += performance.now() - digestStart;
  }
  if (hash && digest !== (append?.sha256 ?? file.sha256)) {
    if (!append) {
      throw new ProtectedJournalDamagedError();
    }
    throw new Error("The committed SDK journal events failed checksum verification.");
  }
}

export function openCommittedSdkJournalWindows(options: {
  chatId: string;
  journal: StoredSdkJournal;
  files: Pick<AuthorizedUserFiles, "assertCurrent" | "read">;
}) {
  const read = openCommittedSdkJournal(options);
  const bytes = options.journal.files.find(({ name }) => name === "events.jsonl")?.bytes ?? 0;
  return {
    withReadScope: read.withReadScope,
    records(start: number, end: number) {
      if (
        !read.authenticatedChunks ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start > end ||
        end > bytes
      ) {
        throw new Error("Invalid SDK journal page range.");
      }
      return readSdkJournalRecords(options.journal, read, undefined, undefined, { start, end });
    },
  };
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
  await read.withReadScope(async () => {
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
  });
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
