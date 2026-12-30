import { createHash, randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { SessionEntry } from "../../src/config/sessions/types.js";
import {
  MEMBER_WORKER_CHUNK_BYTES,
  NATIVE_JOURNAL_RESTORE_CHUNK_BYTES,
  MEMBER_WORKER_VERSION,
  memberWorkerJournalNameSchema,
  parseMemberWorkerJournalRead,
  parseMemberWorkerResponse,
  type MemberWorkerControl,
} from "./member-worker-contract.js";
import type { SdkJournalImportedMessage } from "./sdk-journal-projection.js";

const uuid = Type.String({ pattern: "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$" });
export type SdkJournalGeneration = {
  generation: string;
  sdkSessionId: string;
};
export type SdkJournalLease = {
  leaseId: string;
  profileId: string;
  chatId: string;
  lifecycleRevision: string;
  bootGeneration: string;
  workspaceId: string;
  jobId: string;
  expected: SdkJournalGeneration | null;
};

export function assertSdkJournalPublication(
  lease: SdkJournalLease,
  current: Omit<SdkJournalLease, "expected"> & { committed: SdkJournalGeneration | null },
) {
  if (
    lease.leaseId !== current.leaseId ||
    lease.profileId !== current.profileId ||
    lease.chatId !== current.chatId ||
    lease.lifecycleRevision !== current.lifecycleRevision ||
    lease.bootGeneration !== current.bootGeneration ||
    lease.workspaceId !== current.workspaceId ||
    lease.jobId !== current.jobId ||
    lease.expected?.generation !== current.committed?.generation ||
    lease.expected?.sdkSessionId !== current.committed?.sdkSessionId
  ) {
    throw new Error("The SDK journal publication lease is no longer current.");
  }
}
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const journalFile = Type.Object(
  {
    name: memberWorkerJournalNameSchema,
    bytes: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    sha256: digest,
    prefix: Type.Optional(
      Type.Object(
        {
          bytes: Type.Integer({ minimum: 1 }),
          sha256: digest,
          tailSha256: digest,
          recordBoundary: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
const manifestSchema = Type.Object(
  {
    leaseId: uuid,
    sdkSessionId: uuid,
    files: Type.Array(journalFile, { minItems: 2, maxItems: 2 }),
  },
  { additionalProperties: false },
);
export type SdkJournalSnapshotManifest = Static<typeof manifestSchema>;
export type StoredSdkJournal = SdkJournalGeneration & {
  files: Omit<SdkJournalSnapshotManifest["files"][number], "prefix">[];
  /** Bytes per stored file; absent on generations stored one worker chunk per file. */
  chunkBytes?: number;
  chunks?: NonNullable<SessionEntry["protectedSdkJournal"]>["chunks"];
  importedIdentities?: readonly (readonly [string, SdkJournalImportedMessage])[];
  visibleRequestIds?: readonly string[];
  pageIndex?: NonNullable<SessionEntry["protectedSdkJournal"]>["pageIndex"];
};
type JournalName = Static<typeof journalFile>["name"];

export function parseSdkJournalSnapshot(
  value: unknown,
  admission: { leaseId: string; sdkSessionId?: string },
): SdkJournalSnapshotManifest {
  if (
    !Value.Check(manifestSchema, value) ||
    value.leaseId !== admission.leaseId ||
    (admission.sdkSessionId !== undefined && value.sdkSessionId !== admission.sdkSessionId) ||
    new Set(value.files.map(({ name }) => name)).size !== 2 ||
    value.files.some(({ bytes, prefix }) => prefix !== undefined && prefix.bytes >= bytes) ||
    !Number.isSafeInteger(value.files.reduce((total, file) => total + file.bytes, 0))
  ) {
    throw new Error("The SDK journal snapshot does not match the admitted session.");
  }
  return value;
}

export class SdkJournalChecksumMismatch extends Error {}

export type SdkJournalReadScope = {
  withReadScope<T>(read: () => Promise<T>): Promise<T>;
};

export async function stageSdkJournalSnapshotFile(
  file: SdkJournalSnapshotManifest["files"][number],
  source: {
    assertCurrent(): void;
    read(
      name: JournalName,
      offset: number,
      limit: number,
    ): Promise<{
      data: Uint8Array;
      totalBytes: number;
      eof: boolean;
    }>;
  },
  writePrivateChunk: (data: Uint8Array, offset: number, eof: boolean) => Promise<void>,
  verification?: { start: number; offset: number; sha256: string } | "stored-chunks",
): Promise<void> {
  const append = verification === "stored-chunks" ? undefined : verification;
  const hash = verification === "stored-chunks" ? undefined : createHash("sha256");
  for (let offset = append?.start ?? 0; offset < file.bytes;) {
    source.assertCurrent();
    const limit = Math.min(MEMBER_WORKER_CHUNK_BYTES, file.bytes - offset);
    const chunk = await source.read(file.name, offset, limit);
    source.assertCurrent();
    offset += limit;
    if (
      chunk.data.byteLength !== limit ||
      chunk.totalBytes !== file.bytes ||
      chunk.eof !== (offset === file.bytes)
    ) {
      throw new Error("The SDK journal changed during snapshot transfer.");
    }
    hash?.update(chunk.data.subarray(append ? Math.max(0, append.offset - (offset - limit)) : 0));
    await writePrivateChunk(chunk.data, offset - limit, chunk.eof);
  }
  source.assertCurrent();
  if (hash && hash.digest("hex") !== (append?.sha256 ?? file.sha256)) {
    throw new SdkJournalChecksumMismatch("The SDK journal snapshot checksum did not match.");
  }
}

export function bindSdkJournalWorkerTransfer(options: {
  workspaceId: string;
  jobId: string;
  leaseId: string;
  signal: AbortSignal;
  assertCurrent(): void;
  exchange: MemberWorkerControl["exchange"];
}) {
  const { workspaceId, jobId, leaseId, signal } = options;
  const assertCurrent = () => {
    signal.throwIfAborted();
    options.assertCurrent();
  };
  const envelope = () =>
    ({
      version: MEMBER_WORKER_VERSION,
      requestId: randomUUID(),
      workspaceId,
      jobId,
      leaseId,
    }) as const;
  return {
    assertCurrent,
    async manifest(sdkSessionId: string) {
      const request = { ...envelope(), op: "native.journal.manifest" } as const;
      assertCurrent();
      const response = await options.exchange(request, assertCurrent, signal);
      assertCurrent();
      const manifest = parseMemberWorkerResponse(request, manifestSchema.properties, response);
      return parseSdkJournalSnapshot(manifest, { leaseId, sdkSessionId });
    },
    async restore(
      files: SdkJournalSnapshotManifest["files"],
      read: Parameters<typeof stageSdkJournalSnapshotFile>[1]["read"] &
        Partial<SdkJournalReadScope> & { authenticatedChunks?: true },
    ) {
      const copy = async () => {
        for (const file of files) {
          const batch = Buffer.allocUnsafe(
            Math.min(file.bytes, NATIVE_JOURNAL_RESTORE_CHUNK_BYTES),
          );
          let sent = 0;
          let buffered = 0;
          const flush = async (eof: boolean) => {
            assertCurrent();
            const nextOffset = sent + buffered;
            const request = {
              ...envelope(),
              op: "native.journal.restore",
              name: file.name,
              offset: sent,
              chunk: {
                data: batch.toString("base64", 0, buffered),
                totalBytes: file.bytes,
                eof,
              },
            } as const;
            const response = await options.exchange(request, assertCurrent, signal);
            assertCurrent();
            parseMemberWorkerResponse(
              request,
              { nextOffset: Type.Literal(nextOffset), complete: Type.Literal(eof) },
              response,
            );
            sent = nextOffset;
            buffered = 0;
          };
          await stageSdkJournalSnapshotFile(
            file,
            { assertCurrent, read },
            async (data, _, eof) => {
              batch.set(data, buffered);
              buffered += data.byteLength;
              if (!eof && buffered === batch.byteLength) {
                await flush(false);
              }
            },
            read.authenticatedChunks ? "stored-chunks" : undefined,
          );
          // The guest can start the SDK after the final file arrives.
          await flush(true);
        }
      };
      await (read.withReadScope ? read.withReadScope(copy) : copy());
    },
    async read(name: JournalName, offset: number, limit: number) {
      const request = { ...envelope(), op: "native.journal.read", name, offset, limit } as const;
      assertCurrent();
      const response = await options.exchange(request, assertCurrent, signal);
      assertCurrent();
      return parseMemberWorkerJournalRead(request, response);
    },
  };
}
