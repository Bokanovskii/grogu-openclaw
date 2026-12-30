import { setImmediate } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import type { ProtectedSdkJournalPageIndex } from "../../src/config/sessions/protected-sdk-journal-page-index.types.js";
import type { ProtectedSdkJournalMessage } from "../../src/config/sessions/types.js";
import { projectSdkJournal } from "./sdk-journal-projection.js";
import type { StoredSdkJournal } from "./sdk-journal-snapshot.js";
import type { SdkJournalRecord, openCommittedSdkJournalWindows } from "./sdk-journal-storage.js";

// Raise this when projection changes affect exchange boundaries, anchors or photo facts.
const version = 2;
type Source = ReturnType<typeof openCommittedSdkJournalWindows>;
type Exchange = ProtectedSdkJournalPageIndex["exchanges"][number];
type Photo = ProtectedSdkJournalPageIndex["photos"][number];

export function indexedSdkJournalImage(index: ProtectedSdkJournalPageIndex, filename: string) {
  const reference = index.photoReferences.find(([name]) => name === filename);
  if (!reference) {
    return undefined;
  }
  const [, assetId, mimeType, size] = reference;
  const photo = index.photos.find((candidate) => candidate.assetId === assetId);
  if (
    !photo ||
    (photo.derived && (photo.derived.mimeType !== mimeType || photo.derived.size !== size))
  ) {
    return undefined;
  }
  return { ...photo, metadata: { mimeType, size } };
}

export function currentSdkJournalPageIndex(journal: StoredSdkJournal) {
  const index = journal.pageIndex;
  return journal.chunks && index?.version === version && index.generation === journal.generation
    ? index
    : undefined;
}

const anchors = (messages: ProtectedMessage[]): Exchange["anchors"] =>
  messages.map(({ id, role, createdAt }) => ({
    id,
    role,
    ...(createdAt === undefined ? {} : { createdAt }),
  }));

function withoutPhotos(source: Source, start: number, end: number, photos: readonly Photo[]) {
  return (async function* () {
    let offset = start;
    for (const { range } of photos) {
      if (range.offset >= end) {
        break;
      }
      if (range.offset < offset) {
        continue;
      }
      yield* source.records(offset, range.offset);
      // The newline remains in the next window. The parser ignores empty records.
      offset = range.offset + range.bytes;
    }
    yield* source.records(offset, end);
  })();
}

export function projectSdkJournalExchange(options: {
  chatId: string;
  exchange: Pick<Exchange, "start" | "end" | "identityKeys">;
  photos: Photo[];
  source: Source;
  identities: ReadonlyMap<string, ProtectedSdkJournalMessage>;
}) {
  const { chatId, exchange, photos, source, identities } = options;
  const imported = new Map<string, ProtectedSdkJournalMessage>();
  for (const key of exchange.identityKeys ?? []) {
    const identity = identities.get(key);
    if (identity) {
      imported.set(key, identity);
    }
  }
  return projectSdkJournal(
    chatId,
    withoutPhotos(source, exchange.start, exchange.end, photos),
    imported,
    undefined,
    { indexedPhotos: photos.map(({ assetId, ...photo }) => [assetId, photo]) },
  );
}

export async function buildSdkJournalPageIndex(options: {
  chatId: string;
  journal: StoredSdkJournal;
  source: Source;
  previous?: ProtectedSdkJournalPageIndex;
  appendOffset?: number;
  onProjection?: (
    projection: Awaited<ReturnType<typeof projectSdkJournal>>,
    append: boolean,
  ) => void;
}): Promise<ProtectedSdkJournalPageIndex | undefined> {
  const { chatId, journal, source, previous } = options;
  const end = journal.files.find(({ name }) => name === "events.jsonl")?.bytes;
  if (!end || !journal.chunks) {
    return undefined;
  }
  const unavailable = () =>
    previous
      ? undefined
      : {
          version,
          generation: journal.generation,
          unsupported: true as const,
          exchanges: [],
          photos: [],
          photoReferences: [],
        };
  const start = previous ? options.appendOffset : 0;
  if (start === undefined || start >= end) {
    return undefined;
  }
  const boundaries = [start];
  const photos: Photo[] = previous?.photos.slice() ?? [];
  const photoReferences = previous?.photoReferences.slice() ?? [];
  const identities = new Map(journal.importedIdentities);
  const identityPositions: [offset: number, key: string][] = [];
  const seen = new Set<string>();
  const users = new Map<string, number>();
  const linkedThrough = new Map<number, number>();
  let unsupported = false;
  let hasUser = false;
  let openTurn: string | undefined;
  async function* scan(): AsyncGenerator<SdkJournalRecord> {
    for await (const record of source.records(start!, end!)) {
      const { event, range } = record;
      if (!range || !isRecord(event) || !isRecord(event.data)) {
        unsupported = true;
        yield record;
        continue;
      }
      const data = event.data;
      const identity = typeof event.id === "string" ? identities.get(event.id) : undefined;
      if (identity && typeof event.id === "string") {
        identityPositions.push([range.offset, event.id]);
      }
      const root =
        typeof event.id === "string" &&
        event.agentId === undefined &&
        event.checkpoint !== true &&
        event.ephemeral !== true;
      if (root && typeof event.id === "string") {
        if (seen.has(event.id)) {
          unsupported = true;
        }
        seen.add(event.id);
      }
      if (root && event.type === "assistant.turn_start" && typeof data.turnId === "string") {
        openTurn = data.turnId;
      } else if (
        root &&
        (event.type === "abort" ||
          event.type === "session.resume" ||
          event.type === "session.shutdown" ||
          (event.type === "assistant.turn_end" && data.turnId === openTurn))
      ) {
        openTurn = undefined;
      }
      if (
        root &&
        (!identity || identity.native) &&
        event.type === "user.message" &&
        typeof data.clientTurnId === "string" &&
        data.clientTurnId &&
        typeof data.content === "string" &&
        data.isAutopilotContinuation !== true &&
        data.source !== "system" &&
        !(typeof data.source === "string" && /^(skill|agent)-/u.test(data.source)) &&
        !isRecord(data.fusion)
      ) {
        if (hasUser && !openTurn && data.delivery !== "steering" && data.delivery !== "queued") {
          boundaries.push(range.offset);
        }
        hasUser = true;
        const id = typeof data.messageId === "string" ? data.messageId : event.id;
        if (typeof id !== "string" || users.has(id)) {
          unsupported = true;
        } else {
          users.set(id, boundaries.length - 1);
        }
      } else if (root && typeof data.originatingMessageId === "string") {
        const origin = users.get(data.originatingMessageId);
        if (origin !== undefined) {
          linkedThrough.set(origin, boundaries.length - 1);
        } else if (previous) {
          unsupported = true;
        }
      }
      yield record;
    }
  }
  return source.withReadScope(async () => {
    const scanned = await projectSdkJournal(chatId, scan(), identities, undefined, {
      indexedPhotos: previous?.photos.map(({ assetId, ...photo }) => [assetId, photo]),
      notePhoto: (assetId, photo) => photos.push({ assetId, ...photo }),
      notePhotoReference: (filename, { assetId, metadata }) =>
        photoReferences.push([filename, assetId, metadata.mimeType, metadata.size]),
    });
    if (!previous || (!unsupported && hasUser)) {
      options.onProjection?.(scanned, previous !== undefined);
    }
    if (unsupported || (previous && !hasUser)) {
      return unavailable();
    }
    const exchanges = previous?.exchanges.slice() ?? [];
    let through = -1;
    const starts = boundaries.filter((_, index) => {
      // A reference from a later exchange joins the referenced exchange and the gap.
      const split = index > through;
      through = Math.max(through, linkedThrough.get(index) ?? index);
      return split;
    });
    let identityIndex = 0;
    for (const [index, offset] of starts.entries()) {
      if (index > 0 && index % 32 === 0) {
        await setImmediate();
      }
      const exchangeEnd = starts[index + 1] ?? end;
      const identityKeys: string[] = [];
      while (identityIndex < identityPositions.length) {
        const [position, key] = identityPositions[identityIndex]!;
        if (position >= exchangeEnd) {
          break;
        }
        identityKeys.push(key);
        identityIndex++;
      }
      const exchange = {
        start: offset,
        end: exchangeEnd,
        ...(identityKeys.length && { identityKeys }),
      };
      const { messages } =
        starts.length === 1
          ? scanned
          : await projectSdkJournalExchange({ chatId, source, exchange, photos, identities });
      exchanges.push({ ...exchange, anchors: anchors(messages) });
    }
    return { version, generation: journal.generation, exchanges, photos, photoReferences };
  });
}
