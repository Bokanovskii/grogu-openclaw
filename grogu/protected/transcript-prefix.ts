import { createHash } from "node:crypto";

export type TranscriptPrefix = Readonly<{ eventCount: number; digest: string }>;

export function digestTranscriptRecords(records: readonly unknown[]): string {
  const hash = createHash("sha256");
  for (const record of records) {
    hash.update(JSON.stringify(record));
    hash.update("\n");
  }
  return hash.digest("hex");
}

/** Verify the retained bytes before projecting a point-in-time disclosure. */
export function readVerifiedTranscriptPrefix<T>(
  events: readonly T[],
  reference: TranscriptPrefix,
  offset = 0,
): T[] | undefined {
  const { eventCount, digest } = reference;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(eventCount) ||
    eventCount < 0 ||
    eventCount > events.length - offset
  ) {
    return undefined;
  }
  const prefix = events.slice(offset, offset + eventCount);
  return digestTranscriptRecords(prefix) === digest ? prefix : undefined;
}
