import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { detectMime } from "@openclaw/media-core/mime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ProtectedAttachment } from "../../packages/gateway-protocol/src/protected-attachments.js";
import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import type { ProtectedSdkJournalMessage } from "../../src/config/sessions/types.js";
import { LruCache } from "../../src/infra/lru-cache.js";
import type { JournalCheckpointAttachmentShape } from "../../src/state/protected-run-details.js";
import {
  copilotWorkNote,
  isCopilotReplyToolStart,
  joinCopilotAssistantText,
} from "../member-runtime/copilot-assistant-text.mjs";
import { toolDetails, toolResultText } from "../member-runtime/copilot-tool-details.mjs";
import { protectedAttachmentPolicy } from "./attachments.js";
import { collectSdkReplyRepeats, type ReplyRepeatEvidence } from "./reply-repeat-evidence.js";
import type { SdkJournalRecord, SdkJournalRecordRange } from "./sdk-journal-storage.js";
import type { JournalSuffixRefusalReason } from "./telemetry-contract.js";
import { copyActivityFile, projectToolCallId, withActivityFile } from "./tool-events.js";

type SdkJournalImageReference = { assetId: string; metadata: ProtectedAttachment };
type SdkJournalImageRecord = {
  range: SdkJournalRecordRange;
  derived?: { sourceSha256: string; sha256: string; mimeType: string; size: number };
};
type SdkJournalImage = SdkJournalImageReference & SdkJournalImageRecord;
const directImageAssetId = /^sha256:[a-f0-9]{64}$/u;
const derivedImageAssetId = /^image-[a-z0-9]{4}:sha256:([a-f0-9]{64})$/u;
const imagePolicy = protectedAttachmentPolicy(null);
export const sdkJournalImageFilename = /^sdk-image-[a-f0-9-]{36}-[0-9]+$/u;

export type SdkJournalProjection = {
  messages: ProtectedMessage[];
  userEventByMessageId: ReadonlyMap<string, string>;
  reservedEventIds: ReadonlySet<string>;
  images: ReadonlyMap<string, SdkJournalImage>;
  imageRecords: ReadonlyMap<string, SdkJournalImageRecord>;
  missingImageAssetIds: ReadonlySet<string>;
  firstMessageAttachments?: Pick<
    JournalCheckpointAttachmentShape,
    "entries" | "references" | "rejected"
  >;
  firstMessageCheckpointErrorId?: string;
  lastMessageId?: string;
  trailingProposalCount: number;
  replyRepeatEvidence?: Pick<ReplyRepeatEvidence, "sdkFinal" | "saved">;
  replyUserByMessageId: ReadonlyMap<string, string>;
  replyEventByMessageId: ReadonlyMap<string, string>;
  preservedReplyId?: string;
};

export type SdkJournalImportedMessage = ProtectedSdkJournalMessage;

// These records do not change visible history before the first new user message.
const replyAppendPrelude = new Set([
  "session.resume",
  "session.shutdown",
  "session.model_change",
  "session.compaction_start",
  "session.compaction_complete",
  "session.binary_asset",
  "hook.start",
  "hook.end",
]);

/** Project a new turn apart from a byte-verified prefix. */
export async function projectSdkJournalReplyAppend(
  chatId: string,
  records: AsyncIterable<SdkJournalRecord>,
  previous: SdkJournalProjection,
  requestId: string,
  options?: Parameters<typeof projectSdkJournal>[4],
  steering?: ReadonlyMap<string, string>,
): Promise<{ projection: SdkJournalProjection } | { reason: JournalSuffixRefusalReason }> {
  const append: SdkJournalRecord[] = [];
  let newUser = false;
  for await (const record of records) {
    const { event } = record;
    if (!isRecord(event) || !isRecord(event.data) || typeof event.id !== "string") {
      return { reason: "suffix_invalid_record" };
    }
    const { data } = event;
    if (previous.reservedEventIds.has(event.id)) {
      return { reason: "suffix_duplicate_event" };
    }
    if (
      typeof data.originatingMessageId === "string" &&
      previous.userEventByMessageId.has(data.originatingMessageId)
    ) {
      return { reason: "suffix_prior_user_reference" };
    }
    if (event.type === "user.message") {
      if (
        previous.userEventByMessageId.has(
          typeof data.messageId === "string" ? data.messageId : event.id,
        )
      ) {
        return { reason: "suffix_duplicate_user" };
      }
      if (
        event.agentId !== undefined ||
        event.checkpoint === true ||
        event.ephemeral === true ||
        data.isAutopilotContinuation === true ||
        data.source === "system" ||
        (typeof data.source === "string" &&
          (data.source.startsWith("skill-") || data.source.startsWith("agent-"))) ||
        isRecord(data.fusion)
      ) {
        return { reason: "suffix_non_conversation_user" };
      }
      if (typeof data.content !== "string") {
        return { reason: "suffix_invalid_user_text" };
      }
      if (newUser) {
        if (
          (data.delivery !== "steering" && data.delivery !== "queued") ||
          typeof data.clientTurnId !== "string" ||
          steering?.get(data.clientTurnId) !== data.content ||
          (Array.isArray(data.attachments) && data.attachments.length > 0)
        ) {
          return { reason: "suffix_unmatched_steering" };
        }
      } else if (
        data.delivery === "steering" ||
        data.delivery === "queued" ||
        data.clientTurnId !== requestId
      ) {
        return { reason: "suffix_request_mismatch" };
      }
      newUser = true;
    } else if (
      !newUser &&
      (typeof event.type !== "string" || !replyAppendPrelude.has(event.type))
    ) {
      return { reason: "suffix_prelude_event" };
    }
    append.push(record);
  }
  if (!newUser) {
    return { reason: "suffix_missing_user" };
  }
  const projection = await projectSdkJournal(chatId, append, undefined, undefined, {
    ...options,
    indexedPhotos: previous.imageRecords,
  });
  for (const assetId of previous.missingImageAssetIds) {
    if (projection.imageRecords.has(assetId)) {
      return { reason: "suffix_prior_image_reference" };
    }
  }
  return { projection };
}

export function sdkJournalTailBoundary(
  projection: SdkJournalProjection,
  userMessageId: string,
  replyMessageId: string,
  includeProposals = false,
): { eventId: string; startIndex: number } | undefined {
  const startIndex =
    projection.messages.length - 2 - (includeProposals ? projection.trailingProposalCount : 0);
  const user = projection.messages[startIndex];
  const reply = projection.messages[startIndex + 1];
  if (
    user?.id !== userMessageId ||
    user.role !== "user" ||
    reply?.id !== replyMessageId ||
    projection.lastMessageId !== projection.messages.at(-1)?.id ||
    projection.replyUserByMessageId.get(replyMessageId) !== userMessageId ||
    reply.role !== "assistant" ||
    reply.status !== "complete"
  ) {
    return undefined;
  }
  const eventId = projection.userEventByMessageId.get(userMessageId);
  return eventId === undefined ? undefined : { eventId, startIndex };
}

export async function verifySdkJournalAppend(options: {
  chatId: string;
  previous: readonly ProtectedMessage[];
  identities: readonly (readonly [string, SdkJournalImportedMessage])[];
  records: AsyncIterable<SdkJournalRecord>;
  next: SdkJournalImportedMessage & Pick<ProtectedMessage, "text">;
}) {
  const { chatId, previous, records, next } = options;
  const identities = new Map(options.identities);
  const { text, ...metadata } = next;
  let appended = false;
  async function* bindAppend() {
    for await (const record of records) {
      const { event } = record;
      if (
        isRecord(event) &&
        event.type === "assistant.message" &&
        isRecord(event.data) &&
        event.data.messageId === next.id &&
        event.agentId === undefined &&
        event.checkpoint !== true &&
        event.ephemeral !== true
      ) {
        if (
          appended ||
          typeof event.id !== "string" ||
          identities.has(event.id) ||
          event.data.content !== text
        ) {
          throw new Error("The Main post did not match its native append.");
        }
        identities.set(event.id, metadata);
        appended = true;
      }
      yield record;
    }
  }
  const projection = await projectSdkJournal(chatId, bindAppend(), identities);
  const expected = publicImportedMessage(metadata, text);
  // The SDK stamps the appended event, so its time is only known after the append.
  const appendedAt = projection.messages.at(-1)?.createdAt;
  if (appendedAt !== undefined) {
    expected.createdAt = appendedAt;
  }
  if (
    !appended ||
    !isDeepStrictEqual(
      projection.messages,
      isHiddenSdkJournalOperation(metadata) ? previous : [...previous, expected],
    )
  ) {
    throw new Error("The native Main post changed the existing history.");
  }
  return [...identities];
}

function publicImportedMessage(
  {
    delivery: _delivery,
    operation: _operation,
    creationIntents: _creationIntents,
    automationProposals: _automationProposals,
    ownerTestSessionHash: _ownerTestSessionHash,
    replyUsage: _replyUsage,
    activityFileIds,
    sourceRunIds: _sourceRunIds,
    modelOnly: _modelOnly,
    native: _native,
    nativeFirstMessage: _nativeFirstMessage,
    continuationOfRequestId: _continuationOfRequestId,
    finalAnswerOnlyRequestId: _finalAnswerOnlyRequestId,
    preservedAnswerEventId: _preservedAnswerEventId,
    loadedPlugins: _loadedPlugins,
    firstMessageCheckpointErrorId: _firstMessageCheckpointErrorId,
    mainPostSequence: _mainPostSequence,
    ...message
  }: SdkJournalImportedMessage,
  text: string,
): ProtectedMessage {
  if (activityFileIds && message.activity) {
    const files = new Map(activityFileIds);
    message.activity = message.activity.map((activity) => {
      const file = activity.detail?.file;
      const fileId = files.get(activity.id);
      return file && fileId ? withActivityFile({ ...activity }, { file, fileId }) : activity;
    });
  }
  return { ...message, text };
}

export function isHiddenSdkJournalOperation({
  operation,
}: Pick<SdkJournalImportedMessage, "operation">) {
  return operation?.kind === "binding" || operation?.kind === "creationIntent";
}

type ProjectionScope = {
  profileId: string;
  chatId: string;
  lifecycleRevision: string;
  finalAnswerOnly?: true;
};

export function createSdkJournalProjectionCache() {
  type Entry = { projection: SdkJournalProjection; bytes: number };
  const maxBytes = 16 * 1024 * 1024;
  const cache = new LruCache<Entry>(32, {
    maxBytes,
    sizeOf: (entry) => entry.bytes,
  });
  const oversized = new LruCache<true>(32);
  const fills = new Map<string, Promise<Entry>>();
  const keyFor = (scope: ProjectionScope, generation: string) =>
    JSON.stringify([
      scope.profileId,
      scope.chatId,
      scope.lifecycleRevision,
      generation,
      scope.finalAnswerOnly,
    ]);
  const entryFor = (projection: SdkJournalProjection) => ({
    projection,
    bytes: Buffer.byteLength(
      JSON.stringify({
        messages: projection.messages,
        anchors: [...projection.userEventByMessageId],
        images: [...projection.images],
        imageRecords: [...projection.imageRecords],
        missingImageAssetIds: [...projection.missingImageAssetIds],
      }),
    ),
  });
  const remember = (key: string, entry: Entry) => {
    if (entry.bytes > maxBytes) {
      cache.delete(key);
      oversized.set(key, true);
    } else {
      oversized.delete(key);
      cache.set(key, entry);
    }
  };
  return {
    needsWarmup(scope: ProjectionScope, generation: string) {
      const key = keyFor(scope, generation);
      return !cache.get(key) && !oversized.get(key) && !fills.has(key);
    },
    set(scope: ProjectionScope, generation: string, projection: SdkJournalProjection) {
      remember(keyFor(scope, generation), entryFor(projection));
    },
    async read(
      scope: ProjectionScope,
      generation: string,
      assertCurrent: () => void,
      events: () => AsyncIterable<SdkJournalRecord> | Iterable<SdkJournalRecord>,
      imported?: ReadonlyMap<string, SdkJournalImportedMessage>,
    ): Promise<SdkJournalProjection> {
      assertCurrent();
      const key = keyFor(scope, generation);
      let entry = cache.get(key);
      while (!entry) {
        const filling = fills.get(key);
        if (filling) {
          try {
            entry = await filling;
          } catch {
            // A different caller's file scope can close. This caller can use its own scope.
            assertCurrent();
            entry = cache.get(key);
          }
          continue;
        }
        const fill: Promise<Entry> = Promise.resolve()
          .then(async () => {
            assertCurrent();
            const projection = await projectSdkJournal(
              scope.chatId,
              events(),
              imported,
              undefined,
              {
                finalAnswerOnly: scope.finalAnswerOnly,
              },
            );
            assertCurrent();
            const result = entryFor(projection);
            if (fills.get(key) === fill) {
              remember(key, result);
            }
            return result;
          })
          .finally(() => {
            if (fills.get(key) === fill) {
              fills.delete(key);
            }
          });
        fills.set(key, fill);
        entry = await fill;
      }

      assertCurrent();
      const copy = structuredClone(entry.projection);
      entry.projection.messages.forEach((message, index) => {
        message.activity?.forEach((activity, activityIndex) => {
          const cloned = copy.messages[index]?.activity?.[activityIndex];
          if (cloned) {
            copyActivityFile(activity, cloned);
          }
        });
      });
      return copy;
    },
    clear(scope: Pick<ProjectionScope, "profileId"> & { chatId?: string }) {
      const parts =
        scope.chatId === undefined ? [scope.profileId] : [scope.profileId, scope.chatId];
      const prefix = `${JSON.stringify(parts).slice(0, -1)},`;
      for (const entries of [cache, oversized, fills]) {
        for (const key of entries.keys()) {
          if (key.startsWith(prefix)) {
            entries.delete(key);
          }
        }
      }
    },
  };
}

export function extendSdkJournalProjection(
  before: SdkJournalProjection,
  appended: SdkJournalProjection,
): SdkJournalProjection {
  return {
    ...before,
    messages: [...before.messages, ...appended.messages],
    userEventByMessageId: new Map([
      ...before.userEventByMessageId,
      ...appended.userEventByMessageId,
    ]),
    reservedEventIds: new Set([...before.reservedEventIds, ...appended.reservedEventIds]),
    images: new Map([...before.images, ...appended.images]),
    imageRecords: appended.imageRecords,
    missingImageAssetIds: new Set([
      ...before.missingImageAssetIds,
      ...appended.missingImageAssetIds,
    ]),
    lastMessageId: appended.lastMessageId,
    trailingProposalCount: appended.trailingProposalCount,
    replyUserByMessageId: new Map([
      ...before.replyUserByMessageId,
      ...appended.replyUserByMessageId,
    ]),
    replyEventByMessageId: new Map([
      ...before.replyEventByMessageId,
      ...appended.replyEventByMessageId,
    ]),
  };
}

/** Project visible root conversation events, not wire prompts or internal SDK events. */
export async function projectSdkJournal(
  chatId: string,
  events: AsyncIterable<SdkJournalRecord> | Iterable<SdkJournalRecord>,
  imported?: ReadonlyMap<string, SdkJournalImportedMessage>,
  checkpoint?: { firstMessageId: string },
  options?: {
    observeReplyRequestId?: string;
    finalAnswerOnly?: true;
    finalAnswerOnlyRequestId?: string;
    preservedAnswerEventId?: string;
    indexedPhotos?: Iterable<readonly [string, SdkJournalImageRecord]>;
    notePhoto?: (assetId: string, record: SdkJournalImageRecord) => void;
    notePhotoReference?: (filename: string, reference: SdkJournalImageReference) => void;
  },
): Promise<SdkJournalProjection> {
  const { observeReplyRequestId, finalAnswerOnly } = options ?? {};
  const preservedEvents = new Set<string>();
  const finalAnswerRequests = new Set<string>();
  const finalAnswerUsers = new Set<string>();
  if (options?.finalAnswerOnlyRequestId) {
    finalAnswerRequests.add(options.finalAnswerOnlyRequestId);
  }
  const usesFinalAnswer = (userId: string) => finalAnswerOnly || finalAnswerUsers.has(userId);
  if (options?.preservedAnswerEventId) {
    preservedEvents.add(options.preservedAnswerEventId);
  }
  for (const identity of imported?.values() ?? []) {
    if (identity.finalAnswerOnlyRequestId) {
      finalAnswerRequests.add(identity.finalAnswerOnlyRequestId);
    }
    if (identity.preservedAnswerEventId) {
      preservedEvents.add(identity.preservedAnswerEventId);
    }
  }
  const messages: ProtectedMessage[] = [];
  const append = (message: ProtectedMessage, timestamp: unknown) => {
    const time = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
    if (Number.isFinite(time) && time >= 0) {
      message.createdAt = time;
    }
    messages.push(message);
  };
  const userEventByMessageId = new Map<string, string>();
  const replyByUserId = new Map<string, ProtectedMessage>();
  const replyUserByMessageId = new Map<string, string>();
  const replyEventByMessageId = new Map<string, string>();
  const reasoning = new Map<string, string[]>();
  const seen = new Set<string>();
  const imageReferences = new Map<string, SdkJournalImageReference>();
  const imageRecords = new Map<string, SdkJournalImageRecord>(options?.indexedPhotos);
  let currentUserId: string | undefined;
  let originalRequestId: string | undefined;
  let steeringOriginId: string | undefined;
  let steeringBoundaryId: string | undefined;
  let continuationUserId: string | undefined;
  let nativeFirstMessage = false;
  let checkpointMessageId = checkpoint?.firstMessageId;
  let firstMessageCheckpointErrorId: string | undefined;
  let firstMessageAttachments: SdkJournalProjection["firstMessageAttachments"];
  let lastMessageId: string | undefined;
  let trailingProposalCount = 0;
  const recordTail = (id: string, proposal = false) => {
    // Hidden journal operations are not visible messages, but break the removable suffix.
    trailingProposalCount =
      proposal && lastMessageId === messages.at(-1)?.id ? trailingProposalCount + 1 : 0;
    lastMessageId = id;
  };
  let observedUserId: string | undefined;
  const repeats = observeReplyRequestId ? collectSdkReplyRepeats() : undefined;
  let activeTurn:
    | {
        userId: string;
        turnId: string;
        workStart: number;
        toolStart: number;
        unbound?: { apiCallId: string; text: string };
      }
    | undefined;
  const replyTurns = new Map<string, string>();
  const provisionalText = new Map<
    string,
    { before: string; text: string; eventId: string; turnEnded?: true }
  >();
  const preservedByUser = new Map<string, string>();
  const retainsFinishedAnswer = (userId: string) =>
    preservedByUser.has(userId) &&
    !provisionalText.has(userId) &&
    replyByUserId.get(userId)?.status === "complete";
  const workByUserId = new Map<string, { text: string; positions: Map<string, number> }>();
  const toolCalls = new Map<string, Map<string, { input: unknown; result?: unknown }>>();
  const workFor = (userId: string) => {
    const existing = workByUserId.get(userId);
    if (existing) {
      return existing;
    }
    const work = { text: "", positions: new Map<string, number>() };
    workByUserId.set(userId, work);
    return work;
  };
  const flushReasoning = (userId: string, turnId: string | undefined) => {
    if (!turnId) {
      return;
    }
    const thought = reasoning.get(turnId)?.join("\n");
    reasoning.delete(turnId);
    if (thought) {
      const work = workFor(userId);
      work.text = work.text ? `${work.text}\n${thought}` : thought;
    }
  };
  const placeTool = (userId: string, activityId: string | undefined) => {
    if (activityId) {
      const work = workFor(userId);
      if (!work.positions.has(activityId)) {
        work.positions.set(activityId, work.text.length);
      }
    }
  };
  const moveReplyText = (userId: string, superseded = false) => {
    const reply = replyByUserId.get(userId);
    const pending = provisionalText.get(userId);
    const text = superseded ? reply?.text : pending?.text;
    provisionalText.delete(userId);
    if (reply && text?.trim()) {
      const work = workFor(userId);
      if (superseded && activeTurn?.userId === userId) {
        // A recovery can start tools before it identifies the reply it supersedes.
        const { workStart, toolStart } = activeTurn;
        const note = copilotWorkNote(text, workStart > 0);
        const after = work.text.slice(workStart);
        const insert = after && !workStart ? `${note}\n` : note;
        work.text = work.text.slice(0, workStart) + insert + after;
        let index = 0;
        for (const [activityId, offset] of work.positions) {
          if (index++ >= toolStart) {
            work.positions.set(activityId, offset + insert.length);
          }
        }
      } else {
        work.text += copilotWorkNote(text, work.text.length > 0);
      }
      reply.text = superseded ? "" : (pending?.before ?? "");
      if (!reply.text && reply.status === "complete") {
        delete reply.status;
      }
    }
  };
  const openSteeredSegment = () => {
    if (!currentUserId || !steeringBoundaryId) {
      return;
    }
    const reply = replyByUserId.get(currentUserId);
    if (!reply?.text.trim()) {
      return;
    }
    reply.status ??= "complete";
    steeringOriginId ??= currentUserId;
    if (usesFinalAnswer(currentUserId)) {
      finalAnswerUsers.add(steeringBoundaryId);
    }
    currentUserId = steeringBoundaryId;
    if (activeTurn) {
      activeTurn.userId = currentUserId;
    }
    steeringBoundaryId = undefined;
    return currentUserId;
  };
  const markOutcome = (
    userId: string,
    id: string,
    status: "failed" | "interrupted",
    timestamp: unknown,
    saved?: SdkJournalImportedMessage,
  ) => {
    const reply = replyByUserId.get(userId);
    if (reply) {
      if (reply.status !== "failed") {
        reply.status = status;
      }
    } else {
      // A reply stopped before its first word has no message event, so its steps and files belong to the abort.
      const message: ProtectedMessage = {
        ...(saved?.native && publicImportedMessage(saved, "")),
        id,
        role: "assistant",
        text: "",
        status,
      };
      append(message, timestamp);
      trailingProposalCount = 0;
      replyByUserId.set(userId, message);
      if (status === "interrupted") {
        recordTail(id);
        replyUserByMessageId.set(id, userId);
        replyEventByMessageId.set(id, id);
      }
    }
  };
  // The guest writes the text that a Stop cut off straight after the abort, outside any turn.
  let stoppedUserId: string | undefined;
  for await (const { event, range } of events) {
    if (
      range &&
      isRecord(event) &&
      event.type === "session.binary_asset" &&
      isRecord(event.data) &&
      event.data.type === "image" &&
      typeof event.data.assetId === "string" &&
      !imageRecords.has(event.data.assetId)
    ) {
      const { assetId, data, byteLength, mimeType } = event.data;
      const sourceSha256 = derivedImageAssetId.exec(assetId)?.[1];
      if (directImageAssetId.test(assetId)) {
        imageRecords.set(assetId, { range });
      } else if (
        sourceSha256 &&
        typeof byteLength === "number" &&
        Number.isSafeInteger(byteLength) &&
        byteLength >= 1 &&
        byteLength <= imagePolicy.maxImageBytes &&
        typeof mimeType === "string" &&
        typeof data === "string" &&
        data.length === 4 * Math.ceil(byteLength / 3)
      ) {
        const bytes = Buffer.from(data, "base64");
        if (bytes.length === byteLength && (await detectMime({ buffer: bytes })) === mimeType) {
          // The SDK names a derivative by its input, not its stored bytes.
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          imageRecords.set(assetId, {
            range,
            derived: { sourceSha256, sha256, mimeType, size: byteLength },
          });
        }
      }
      const record = imageRecords.get(assetId);
      if (record) {
        options?.notePhoto?.(assetId, record);
      }
    }
    // Subagent tools have rows too, so this runs before the root-only filter.
    if (isRecord(event) && event.checkpoint !== true && isRecord(event.data) && currentUserId) {
      if (
        isCopilotReplyToolStart(
          { ...event, data: event.data },
          activeTurn?.turnId ?? replyTurns.get(currentUserId),
        )
      ) {
        openSteeredSegment();
      }
      const callId = projectToolCallId(event.data.toolCallId);
      const calls = toolCalls.get(currentUserId) ?? new Map();
      if (callId && event.type === "tool.execution_start" && !calls.has(callId)) {
        calls.set(callId, { input: event.data.arguments });
        toolCalls.set(currentUserId, calls);
        if (event.agentId !== undefined && event.ephemeral !== true) {
          flushReasoning(currentUserId, activeTurn?.turnId);
          placeTool(currentUserId, callId);
        }
      } else if (callId && event.type === "tool.execution_complete") {
        const call = calls.get(callId);
        if (call) {
          call.result = toolResultText(event.data);
        }
      }
    }
    if (
      !isRecord(event) ||
      event.agentId !== undefined ||
      event.checkpoint === true ||
      event.ephemeral === true ||
      typeof event.id !== "string" ||
      seen.has(event.id) ||
      !isRecord(event.data)
    ) {
      continue;
    }
    seen.add(event.id);
    const { data } = event;
    // The SDK restores a saved first prompt before sending its unbound continuation.
    const resumesFirstMessage =
      event.type === "session.resume" &&
      nativeFirstMessage &&
      currentUserId !== undefined &&
      !replyByUserId.has(currentUserId);
    const queuedReply =
      event.type === "user.message" &&
      data.delivery === "queued" &&
      currentUserId !== undefined &&
      replyByUserId.get(currentUserId)?.status === "complete";
    if (
      (event.type === "user.message" && data.delivery !== "steering" && !queuedReply) ||
      (event.type === "session.resume" && !resumesFirstMessage) ||
      event.type === "session.shutdown"
    ) {
      if (currentUserId && usesFinalAnswer(currentUserId)) {
        provisionalText.delete(currentUserId);
      }
      currentUserId = undefined;
      originalRequestId = undefined;
      steeringOriginId = undefined;
      steeringBoundaryId = undefined;
      continuationUserId = undefined;
      nativeFirstMessage = false;
      activeTurn = undefined;
      stoppedUserId = undefined;
    }
    if (resumesFirstMessage) {
      activeTurn = undefined;
      reasoning.clear();
    }
    if (isRecord(data.fusion)) {
      continue;
    }
    const legacy = imported?.get(event.id);
    if (legacy && !legacy.native) {
      if (event.type !== `${legacy.role}.message` || typeof data.content !== "string") {
        throw new Error("An imported SDK message no longer matches its identity.");
      }
      if (legacy.modelOnly) {
        continue;
      }
      recordTail(
        legacy.id,
        legacy.role === "assistant" &&
          legacy.automationProposal !== undefined &&
          legacy.delivery?.operationId ===
            `protected-automation-proposal:${legacy.automationProposal.id}`,
      );
      if (!isHiddenSdkJournalOperation(legacy)) {
        append(publicImportedMessage(legacy, data.content), event.timestamp);
      }
      if (legacy.role === "user") {
        userEventByMessageId.set(legacy.id, event.id);
      }
      continue;
    }
    if (
      event.type === "user.message" &&
      typeof data.content === "string" &&
      typeof data.clientTurnId === "string" &&
      data.clientTurnId
    ) {
      if (
        data.isAutopilotContinuation === true ||
        data.source === "system" ||
        (typeof data.source === "string" &&
          (data.source.startsWith("skill-") || data.source.startsWith("agent-")))
      ) {
        continue;
      }
      const id = typeof data.messageId === "string" ? data.messageId : event.id;
      if (userEventByMessageId.has(id)) {
        continue;
      }
      userEventByMessageId.set(id, event.id);
      if (
        finalAnswerRequests.has(data.clientTurnId) ||
        (queuedReply && currentUserId && usesFinalAnswer(currentUserId))
      ) {
        finalAnswerUsers.add(id);
      }
      if (queuedReply) {
        // The SDK promotes late steering to a queued turn but keeps the original reply origin.
        // The first reply of a new chat has no origin, so its later answers stay unbound too.
        steeringOriginId ??= currentUserId;
        steeringBoundaryId = undefined;
        currentUserId = id;
        activeTurn = undefined;
        reasoning.clear();
      } else if (data.delivery !== "steering") {
        currentUserId = id;
        originalRequestId = data.clientTurnId;
        nativeFirstMessage = legacy?.native === true && legacy.nativeFirstMessage === true;
        reasoning.clear();
      } else {
        steeringBoundaryId = id;
      }
      const entries = Array.isArray(data.attachments) ? data.attachments : [];
      const shape: SdkJournalProjection["firstMessageAttachments"] =
        id === checkpoint?.firstMessageId
          ? { entries: Math.min(entries.length, imagePolicy.maxAttachments + 1), references: 0 }
          : undefined;
      const recordRejection = (
        rejected: NonNullable<JournalCheckpointAttachmentShape["rejected"]>,
      ) => {
        if (shape) {
          shape.rejected ??= rejected;
        }
        return [];
      };
      const attachments = entries
        .slice(0, imagePolicy.maxAttachments)
        .flatMap((attachment, index) => {
          const filename = `sdk-image-${event.id}-${index}`;
          if (!sdkJournalImageFilename.test(filename)) {
            return recordRejection("event_id");
          }
          if (!isRecord(attachment) || attachment.type !== "blob") {
            return recordRejection("entry_type");
          }
          if (attachment.assetId === undefined) {
            switch (attachment.omittedReason) {
              case "too_large":
                return recordRejection("asset_too_large");
              case "asset_unavailable":
                return recordRejection("asset_unavailable");
              case "unsupported_format":
                return recordRejection("asset_unsupported_format");
              default:
                return recordRejection(
                  typeof attachment.data === "string" ? "asset_inline" : "asset_missing",
                );
            }
          }
          if (
            typeof attachment.assetId !== "string" ||
            !(
              directImageAssetId.test(attachment.assetId) ||
              derivedImageAssetId.test(attachment.assetId)
            )
          ) {
            return recordRejection("asset_id");
          }
          if (
            typeof attachment.mimeType !== "string" ||
            !imagePolicy.imageMimeTypes.includes(attachment.mimeType)
          ) {
            return recordRejection("mime");
          }
          if (
            typeof attachment.byteLength !== "number" ||
            !Number.isSafeInteger(attachment.byteLength) ||
            attachment.byteLength < 1 ||
            attachment.byteLength > imagePolicy.maxImageBytes
          ) {
            return recordRejection("size");
          }
          const metadata: ProtectedAttachment = {
            id: `sdk-image~${chatId}~${filename}`,
            name:
              typeof attachment.displayName === "string" && attachment.displayName.trim()
                ? attachment.displayName.slice(0, 128)
                : "Image",
            kind: "image",
            mimeType: attachment.mimeType,
            size: attachment.byteLength,
          };
          imageReferences.set(filename, { metadata, assetId: attachment.assetId });
          options?.notePhotoReference?.(filename, { metadata, assetId: attachment.assetId });
          return [metadata];
        });
      if (shape) {
        shape.references = attachments.length;
        firstMessageAttachments = shape;
      }
      append(
        {
          ...(legacy?.native && publicImportedMessage(legacy, data.content)),
          id,
          role: "user",
          text: data.content,
          requestId: data.clientTurnId,
          ...(attachments.length > 0 && !legacy?.attachments && { attachments }),
        },
        event.timestamp,
      );
      recordTail(id);
      if (data.clientTurnId === observeReplyRequestId) {
        observedUserId = id;
      }
    } else if (event.type === "assistant.turn_start" && typeof data.turnId === "string") {
      checkpointMessageId = undefined;
      const work = currentUserId ? workByUserId.get(currentUserId) : undefined;
      activeTurn = currentUserId
        ? {
            userId: currentUserId,
            turnId: data.turnId,
            workStart: work?.text.length ?? 0,
            toolStart: work?.positions.size ?? 0,
          }
        : undefined;
    } else if (event.type === "abort" && activeTurn) {
      if (!retainsFinishedAnswer(activeTurn.userId)) {
        markOutcome(activeTurn.userId, event.id, "interrupted", event.timestamp, legacy);
        stoppedUserId = activeTurn.userId;
      }
      activeTurn = undefined;
    } else if (
      currentUserId &&
      isCopilotReplyToolStart(
        { ...event, data },
        activeTurn?.turnId ?? replyTurns.get(currentUserId),
      )
    ) {
      const activityId = projectToolCallId(data.toolCallId);
      if (!activityId || !workByUserId.get(currentUserId)?.positions.has(activityId)) {
        moveReplyText(currentUserId);
        flushReasoning(
          currentUserId,
          typeof data.turnId === "string" ? data.turnId : activeTurn?.turnId,
        );
        placeTool(currentUserId, activityId);
        if (activeTurn) {
          activeTurn.unbound = undefined;
        }
      }
    } else if (
      event.type === "assistant.reasoning" &&
      typeof data.turnId === "string" &&
      typeof data.content === "string"
    ) {
      const blocks = reasoning.get(data.turnId) ?? [];
      blocks.push(data.content);
      reasoning.set(data.turnId, blocks);
    } else if (event.type === "assistant.message" && typeof data.content === "string") {
      const turnId = typeof data.turnId === "string" ? data.turnId : undefined;
      const stoppedReply = stoppedUserId && replyByUserId.get(stoppedUserId);
      if (stoppedReply && !turnId && data.originatingMessageId === undefined) {
        stoppedReply.text = joinCopilotAssistantText(stoppedReply.text, data.content);
        stoppedUserId = undefined;
        continue;
      }
      const approvedContinuation =
        legacy?.native === true &&
        legacy.role === "assistant" &&
        legacy.continuationOfRequestId !== undefined &&
        legacy.continuationOfRequestId === originalRequestId &&
        data.originatingMessageId === undefined &&
        activeTurn !== undefined &&
        activeTurn.userId === currentUserId &&
        activeTurn.turnId === turnId;
      if (approvedContinuation && data.content.trim()) {
        continuationUserId = currentUserId;
      }
      let userId =
        typeof data.originatingMessageId === "string"
          ? data.originatingMessageId === steeringOriginId
            ? currentUserId
            : data.originatingMessageId
          : (nativeFirstMessage || continuationUserId === currentUserId) &&
              currentUserId !== undefined &&
              activeTurn &&
              activeTurn.turnId === turnId
            ? activeTurn.userId
            : undefined;
      const requests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
      const declaredTools = requests.length > 0;
      if (
        userId &&
        userId === currentUserId &&
        steeringBoundaryId &&
        (declaredTools || data.content.trim())
      ) {
        const segment = openSteeredSegment();
        if (segment) {
          userId = segment;
        } else if (data.content.trim() && !declaredTools) {
          // A work-only slot keeps its identity and activity, but its eventual answer follows steering.
          const previousReply = replyByUserId.get(userId);
          if (previousReply) {
            messages.splice(messages.indexOf(previousReply), 1);
            messages.push(previousReply);
          }
          steeringBoundaryId = undefined;
        }
      }
      if (!userId || !userEventByMessageId.has(userId)) {
        if (activeTurn && activeTurn.turnId === turnId && data.originatingMessageId === undefined) {
          const apiCallId = typeof data.apiCallId === "string" ? data.apiCallId : undefined;
          const previous = activeTurn.unbound;
          activeTurn.unbound =
            declaredTools || !apiCallId
              ? undefined
              : data.content.trim()
                ? {
                    apiCallId,
                    text: joinCopilotAssistantText(
                      previous?.apiCallId === apiCallId ? previous.text : undefined,
                      data.content,
                    ),
                  }
                : previous;
        }
        continue;
      }
      const prior = replyByUserId.get(userId);
      // A host-approved continuation owns the answer, not the work leading up to it.
      const superseded = approvedContinuation && prior ? messages.indexOf(prior) : -1;
      if (superseded !== -1 && data.content.trim()) {
        moveReplyText(userId, true);
      }
      flushReasoning(userId, turnId);
      if (turnId && (declaredTools || data.content.trim())) {
        replyTurns.set(userId, turnId);
      }
      if (data.content.trim()) {
        const pending = provisionalText.get(userId);
        provisionalText.set(userId, {
          before: pending?.before ?? prior?.text ?? "",
          text: joinCopilotAssistantText(pending?.text, data.content),
          eventId: event.id,
        });
        if (userId === observedUserId) {
          repeats?.append(data.content);
        }
        if (prior && superseded === -1) {
          recordTail(prior.id);
          prior.text = joinCopilotAssistantText(
            prior.text,
            data.content,
            usesFinalAnswer(userId) && pending?.turnEnded,
          );
        } else {
          if (superseded !== -1) {
            messages.splice(superseded, 1);
          }
          const unbound = activeTurn?.unbound;
          const reply: ProtectedMessage = {
            ...(legacy?.native && publicImportedMessage(legacy, data.content)),
            id: event.id,
            role: "assistant",
            text:
              approvedContinuation && unbound && unbound.apiCallId === data.apiCallId
                ? joinCopilotAssistantText(unbound.text, data.content)
                : data.content,
          };
          append(reply, event.timestamp);
          recordTail(reply.id);
          replyByUserId.set(userId, reply);
          replyUserByMessageId.set(reply.id, userId);
          replyEventByMessageId.set(reply.id, event.id);
        }
      }
      if (declaredTools) {
        moveReplyText(userId);
        for (const request of requests) {
          placeTool(userId, isRecord(request) ? projectToolCallId(request.toolCallId) : undefined);
        }
      }
    } else if (event.type === "assistant.turn_end" && typeof data.turnId === "string") {
      // This ends one model iteration, not the request; failures and aborts emit it too.
      reasoning.delete(data.turnId);
      if (data.turnId === activeTurn?.turnId) {
        const pending = provisionalText.get(activeTurn.userId);
        const answerEventId = pending?.eventId;
        const finalIterationOnly = usesFinalAnswer(activeTurn.userId);
        if (!finalIterationOnly) {
          provisionalText.delete(activeTurn.userId);
        }
        const reply = replyByUserId.get(activeTurn.userId);
        if (reply?.text && !reply.status) {
          reply.status = "complete";
        }
        if (finalIterationOnly && pending && reply?.status === "complete") {
          pending.turnEnded = true;
        }
        if (answerEventId) {
          if (
            !finalIterationOnly &&
            preservedEvents.has(answerEventId) &&
            reply?.status === "complete"
          ) {
            preservedByUser.set(activeTurn.userId, answerEventId);
          } else {
            preservedByUser.delete(activeTurn.userId);
          }
        }
        activeTurn = undefined;
      }
    } else if (
      event.type === "session.error" &&
      typeof data.originatingMessageId === "string" &&
      userEventByMessageId.has(data.originatingMessageId)
    ) {
      if (data.errorType === "max_tool_turns") {
        const userEvent = userEventByMessageId.get(data.originatingMessageId)!;
        if (imported?.get(userEvent)?.firstMessageCheckpointErrorId === event.id) {
          continue;
        }
        // The SDK records a limit error when saving the first message with a zero-turn budget.
        if (
          data.originatingMessageId === checkpointMessageId &&
          currentUserId === checkpointMessageId &&
          messages.length === 1
        ) {
          firstMessageCheckpointErrorId = event.id;
          checkpointMessageId = undefined;
          continue;
        }
      }
      const userId =
        data.originatingMessageId === steeringOriginId && currentUserId
          ? currentUserId
          : data.originatingMessageId;
      if (!retainsFinishedAnswer(userId)) {
        markOutcome(data.originatingMessageId, event.id, "failed", event.timestamp);
      }
    }
  }
  for (const [userId, reply] of replyByUserId) {
    // Native metadata from older hosts contains offsets into the live stream.
    delete reply.activityOrder;
    const work = workByUserId.get(userId);
    if (work?.text) {
      reply.reasoning = work.text;
    }
    if (work && reply.activity?.length) {
      const order = reply.activity
        .flatMap(({ id: activityId }) => {
          const reasoningOffset = work.positions.get(activityId);
          return reasoningOffset === undefined ? [] : [{ activityId, reasoningOffset }];
        })
        .toSorted((a, b) => a.reasoningOffset - b.reasoningOffset)
        .slice(0, 128);
      if (order.length) {
        reply.activityOrder = order;
      }
    }
  }
  const images = new Map<string, SdkJournalImage>();
  const missingImages = new Set<string>();
  const missingImageAssetIds = new Set<string>();
  for (const [filename, image] of imageReferences) {
    const record = imageRecords.get(image.assetId);
    if (
      record &&
      (!record.derived ||
        (record.derived.mimeType === image.metadata.mimeType &&
          record.derived.size === image.metadata.size))
    ) {
      images.set(filename, { ...image, ...record });
    } else {
      missingImages.add(image.metadata.id);
      if (!record) {
        missingImageAssetIds.add(image.assetId);
      }
    }
  }
  if (missingImages.size) {
    for (const message of messages) {
      if (message.attachments) {
        const retained = message.attachments.filter(({ id }) => !missingImages.has(id));
        if (retained.length) {
          message.attachments = retained;
        } else {
          delete message.attachments;
        }
      }
    }
  }
  for (const [userId, calls] of toolCalls) {
    const reply = replyByUserId.get(userId);
    if (reply?.activity) {
      reply.activity = reply.activity.map((activity) => {
        const call = calls.get(activity.id);
        const details = call && toolDetails(call.input, call.result);
        return details ? copyActivityFile(activity, { ...activity, details }) : activity;
      });
    }
  }
  const withProposalCards: ProtectedMessage[] = [];
  for (const message of messages) {
    withProposalCards.push(message);
    const eventId = replyEventByMessageId.get(message.id);
    const proposals = eventId && imported?.get(eventId)?.automationProposals;
    if (message.status !== "complete" || !proposals || proposals.length === 0) {
      continue;
    }
    for (const proposal of proposals) {
      withProposalCards.push({
        id: proposal.id,
        role: "assistant",
        status: "complete",
        text: "Automation proposal ready for review.",
        ...(message.createdAt !== undefined && { createdAt: message.createdAt }),
        automationProposal: proposal,
      });
    }
    if (lastMessageId === message.id) {
      lastMessageId = withProposalCards.at(-1)?.id;
      trailingProposalCount = proposals.length;
    }
  }
  const observedReply = observedUserId ? replyByUserId.get(observedUserId) : undefined;
  const preservedUserId = options?.preservedAnswerEventId
    ? [...preservedByUser].find(([, eventId]) => eventId === options.preservedAnswerEventId)?.[0]
    : undefined;
  const preservedReplyId =
    preservedUserId && retainsFinishedAnswer(preservedUserId)
      ? replyByUserId.get(preservedUserId)?.id
      : undefined;
  for (const id of imported?.keys() ?? []) {
    seen.add(id);
  }
  return {
    messages: withProposalCards,
    userEventByMessageId,
    reservedEventIds: seen,
    images,
    imageRecords,
    missingImageAssetIds,
    ...(firstMessageAttachments && { firstMessageAttachments }),
    ...(firstMessageCheckpointErrorId && { firstMessageCheckpointErrorId }),
    lastMessageId,
    trailingProposalCount,
    replyUserByMessageId,
    replyEventByMessageId,
    ...(preservedReplyId && { preservedReplyId }),
    ...(observedReply && repeats && { replyRepeatEvidence: repeats.finish(observedReply.text) }),
  };
}
