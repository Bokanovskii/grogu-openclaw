import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";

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
const journalFile = Type.Object(
  {
    name: Type.Union([Type.Literal("events.jsonl"), Type.Literal("workspace.yaml")]),
    bytes: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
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
export type StoredSdkJournal = SdkJournalGeneration & Pick<SdkJournalSnapshotManifest, "files">;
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
    !Number.isSafeInteger(value.files.reduce((total, file) => total + file.bytes, 0))
  ) {
    throw new Error("The SDK journal snapshot does not match the admitted session.");
  }
  return value;
}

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
  writePrivateChunk: (data: Uint8Array) => Promise<void>,
): Promise<void> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < file.bytes;) {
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
    hash.update(chunk.data);
    await writePrivateChunk(chunk.data);
  }
  source.assertCurrent();
  if (hash.digest("hex") !== file.sha256) {
    throw new Error("The SDK journal snapshot checksum did not match.");
  }
}
