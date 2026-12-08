import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ProtectedAttachment } from "../../packages/gateway-protocol/src/protected-attachments.js";
import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import type { ProtectedSdkJournalMessage } from "../../src/config/sessions/types.js";
import { LruCache } from "../../src/infra/lru-cache.js";
import { protectedAttachmentPolicy } from "./attachments.js";
import type { SdkJournalRecord, SdkJournalRecordRange } from "./sdk-journal-storage.js";

type SdkJournalImageReference = { assetId: string; metadata: ProtectedAttachment };
type SdkJournalImage = SdkJournalImageReference & { range: SdkJournalRecordRange };
const imagePolicy = protectedAttachmentPolicy(null);
export const sdkJournalImageFilename = /^sdk-image-[a-f0-9-]{36}-[0-9]+$/u;

export type SdkJournalProjection = {
  messages: ProtectedMessage[];
  messageTimes: ReadonlyMap<string, number>;
  userEventByMessageId: ReadonlyMap<string, string>;
  images: ReadonlyMap<string, SdkJournalImage>;
  firstMessageCheckpointErrorId?: string;
  lastMessageId?: string;
  replyUserByMessageId: ReadonlyMap<string, string>;
  replyEventByMessageId: ReadonlyMap<string, string>;
};

export type SdkJournalImportedMessage = ProtectedSdkJournalMessage;

type SdkJournalImportSource = SdkJournalImportedMessage &
  Pick<ProtectedMessage, "text"> & {
    nativeImages?: readonly { mimeType: string; sha256: string }[];
    toolRequests?: readonly import("./member-worker-contract.js").NativeHistoryToolRequest[];
    sourceTurnId?: string;
  };

export type SdkJournalImportedToolEvent =
  | {
      afterMessageCount: number;
      type: "tool.execution_start";
      turnId: string;
      request: import("./member-worker-contract.js").NativeHistoryToolRequest;
    }
  | {
      afterMessageCount: number;
      type: "tool.execution_complete";
      turnId: string;
      toolCallId: string;
      success: boolean;
      text: string;
    };

export function sdkJournalTailBoundary(
  projection: SdkJournalProjection,
  userMessageId: string,
  replyMessageId: string,
): string | undefined {
  const [user, reply] = projection.messages.slice(-2);
  if (
    user?.id !== userMessageId ||
    user.role !== "user" ||
    reply?.id !== replyMessageId ||
    projection.lastMessageId !== replyMessageId ||
    projection.replyUserByMessageId.get(replyMessageId) !== userMessageId ||
    reply.role !== "assistant" ||
    reply.status !== "complete"
  ) {
    return undefined;
  }
  return projection.userEventByMessageId.get(userMessageId);
}

/** Bind the legacy IDs only after the SDK returns the exact imported root event sequence. */
export async function verifySdkJournalImport(
  chatId: string,
  source: readonly SdkJournalImportSource[],
  records: AsyncIterable<SdkJournalRecord> | Iterable<SdkJournalRecord>,
  notificationTargets: readonly string[],
  linkedMessageTargets: readonly string[] = [],
  toolEvents?: readonly SdkJournalImportedToolEvent[],
) {
  if (
    new Set(source.map(({ id }) => id)).size !== source.length ||
    source.some(({ id }) => !id.trim())
  ) {
    throw new Error("The imported SDK history does not match the source message set.");
  }
  const identities = new Map<string, SdkJournalImportedMessage>();
  let checkedTools = 0;
  let compacted = false;
  async function* bindRecords() {
    for await (const record of records) {
      const { event } = record;
      if (
        isRecord(event) &&
        event.agentId === undefined &&
        event.checkpoint !== true &&
        event.ephemeral !== true
      ) {
        if (toolEvents && event.type === "session.compaction_complete") {
          if (
            compacted ||
            identities.size !== source.length ||
            checkedTools !== toolEvents.length ||
            !isRecord(event.data) ||
            event.data.success !== true ||
            event.data.trigger !== "manual"
          ) {
            throw new Error("The SDK did not seal a compaction after the full imported history.");
          }
          compacted = true;
        }
        if (
          toolEvents &&
          (event.type === "tool.execution_start" || event.type === "tool.execution_complete")
        ) {
          const expected = toolEvents[checkedTools++];
          if (
            !expected ||
            expected.type !== event.type ||
            expected.afterMessageCount !== identities.size ||
            !isRecord(event.data) ||
            event.data.turnId !== expected.turnId ||
            (expected.type === "tool.execution_start"
              ? event.data.toolCallId !== expected.request.toolCallId ||
                event.data.toolName !== expected.request.name ||
                !isDeepStrictEqual(event.data.arguments, expected.request.arguments)
              : event.data.toolCallId !== expected.toolCallId ||
                event.data.success !== expected.success ||
                (expected.success
                  ? !isRecord(event.data.result) || event.data.result.content !== expected.text
                  : !isRecord(event.data.error) || event.data.error.message !== expected.text))
          ) {
            throw new Error("The imported SDK history changed a tool event or its order.");
          }
        }
      }
      if (
        isRecord(event) &&
        event.agentId === undefined &&
        event.checkpoint !== true &&
        event.ephemeral !== true &&
        (event.type === "user.message" || event.type === "assistant.message")
      ) {
        const expected = source[identities.size];
        if (
          !expected ||
          !isRecord(event.data) ||
          typeof event.id !== "string" ||
          identities.has(event.id) ||
          event.type !== `${expected.role}.message` ||
          event.data.content !== expected.text ||
          (expected.sourceTurnId !== undefined && event.data.turnId !== expected.sourceTurnId) ||
          (expected.toolRequests !== undefined &&
            !isDeepStrictEqual(event.data.toolRequests, expected.toolRequests))
        ) {
          throw new Error("The imported SDK history changed a source message or its order.");
        }
        const {
          text: _text,
          nativeImages,
          sourceTurnId: _turn,
          toolRequests: _tools,
          ...identity
        } = expected;
        const blobs = Array.isArray(event.data.attachments) ? event.data.attachments : [];
        if (
          blobs.length !== (nativeImages?.length ?? 0) ||
          nativeImages?.some(({ mimeType, sha256 }, position) => {
            const blob: unknown = blobs[position];
            return (
              !isRecord(blob) ||
              blob.type !== "blob" ||
              blob.mimeType !== mimeType ||
              typeof blob.data !== "string" ||
              createHash("sha256").update(Buffer.from(blob.data, "base64")).digest("hex") !== sha256
            );
          })
        ) {
          throw new Error("The imported SDK history changed a source image.");
        }
        identities.set(event.id, identity);
      }
      yield record;
    }
  }
  const projected = await projectSdkJournal(chatId, bindRecords(), identities);
  const visible = source.filter(
    (message) => !message.modelOnly && !isHiddenSdkJournalOperation(message),
  );
  if (
    identities.size !== source.length ||
    (toolEvents !== undefined && (!compacted || checkedTools !== toolEvents.length)) ||
    projected.messages.length !== visible.length ||
    !isDeepStrictEqual(
      projected.messages,
      visible.map(
        ({
          text,
          nativeImages: _nativeImages,
          sourceTurnId: _turn,
          toolRequests: _tools,
          ...message
        }) => publicImportedMessage(message, text),
      ),
    )
  ) {
    throw new Error("The SDK journal did not preserve every Main message target.");
  }
  const byId = new Map(projected.messages.map((message) => [message.id, message]));
  if (notificationTargets.some((id) => !byId.get(id)?.automationAlert)) {
    throw new Error("A saved Main notification target is missing from the imported SDK history.");
  }
  if (linkedMessageTargets.some((id) => !byId.has(id))) {
    throw new Error("A saved Research outcome target is missing from the imported SDK history.");
  }
  return [...identities];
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
  if (
    !appended ||
    !isDeepStrictEqual(
      projection.messages,
      isHiddenSdkJournalOperation(metadata)
        ? previous
        : [...previous, publicImportedMessage(metadata, text)],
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
    ownerTestSessionHash: _ownerTestSessionHash,
    replyUsage: _replyUsage,
    sourceRunIds: _sourceRunIds,
    modelOnly: _modelOnly,
    native: _native,
    nativeFirstMessage: _nativeFirstMessage,
    firstMessageCheckpointErrorId: _firstMessageCheckpointErrorId,
    ...message
  }: SdkJournalImportedMessage,
  text: string,
): ProtectedMessage {
  return { ...message, text };
}

export function isHiddenSdkJournalOperation({
  operation,
}: Pick<SdkJournalImportedMessage, "operation">) {
  return operation?.kind === "binding" || operation?.kind === "creationIntent";
}

type ProjectionScope = { profileId: string; chatId: string; lifecycleRevision: string };

export function createSdkJournalProjectionCache() {
  const cache = new LruCache<{ projection: SdkJournalProjection; bytes: number }>(32, {
    maxBytes: 16 * 1024 * 1024,
    sizeOf: (entry) => entry.bytes,
  });
  return {
    async read(
      scope: ProjectionScope,
      generation: string,
      assertCurrent: () => void,
      events: () => AsyncIterable<SdkJournalRecord> | Iterable<SdkJournalRecord>,
      imported?: ReadonlyMap<string, SdkJournalImportedMessage>,
    ): Promise<SdkJournalProjection> {
      assertCurrent();
      const key = JSON.stringify([
        scope.profileId,
        scope.chatId,
        scope.lifecycleRevision,
        generation,
      ]);
      let entry = cache.get(key);
      if (!entry) {
        const projection = await projectSdkJournal(scope.chatId, events(), imported);
        assertCurrent();
        entry = {
          projection,
          bytes: Buffer.byteLength(
            JSON.stringify({
              messages: projection.messages,
              anchors: [...projection.userEventByMessageId],
              images: [...projection.images],
            }),
          ),
        };
        cache.set(key, entry);
      }
      return structuredClone(entry.projection);
    },
    clear(scope: Pick<ProjectionScope, "profileId"> & { chatId?: string }) {
      const parts =
        scope.chatId === undefined ? [scope.profileId] : [scope.profileId, scope.chatId];
      const prefix = `${JSON.stringify(parts).slice(0, -1)},`;
      for (const key of cache.keys()) {
        if (key.startsWith(prefix)) {
          cache.delete(key);
        }
      }
    },
  };
}

/** Project visible root conversation events, not wire prompts or internal SDK events. */
export async function projectSdkJournal(
  chatId: string,
  events: AsyncIterable<SdkJournalRecord> | Iterable<SdkJournalRecord>,
  imported?: ReadonlyMap<string, SdkJournalImportedMessage>,
  checkpoint?: { firstMessageId: string },
): Promise<SdkJournalProjection> {
  const messages: ProtectedMessage[] = [];
  const messageTimes = new Map<string, number>();
  const append = (message: ProtectedMessage, timestamp: unknown) => {
    messages.push(message);
    const time = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
    if (Number.isFinite(time)) {
      messageTimes.set(message.id, time);
    }
  };
  const userEventByMessageId = new Map<string, string>();
  const replyByUserId = new Map<string, ProtectedMessage>();
  const replyUserByMessageId = new Map<string, string>();
  const replyEventByMessageId = new Map<string, string>();
  const reasoning = new Map<string, string[]>();
  const seen = new Set<string>();
  const imageReferences = new Map<string, SdkJournalImageReference>();
  const imageRecords = new Map<string, SdkJournalRecordRange>();
  let currentUserId: string | undefined;
  let nativeFirstMessage = false;
  let checkpointMessageId = checkpoint?.firstMessageId;
  let firstMessageCheckpointErrorId: string | undefined;
  let lastMessageId: string | undefined;
  let activeTurn: { userId: string; turnId: string } | undefined;
  const markOutcome = (
    userId: string,
    id: string,
    status: "failed" | "interrupted",
    timestamp: unknown,
  ) => {
    const reply = replyByUserId.get(userId);
    if (reply) {
      if (reply.status !== "failed") {
        reply.status = status;
      }
    } else {
      const message: ProtectedMessage = { id, role: "assistant", text: "", status };
      append(message, timestamp);
      replyByUserId.set(userId, message);
    }
  };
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
      imageRecords.set(event.data.assetId, range);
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
    if (
      (event.type === "user.message" && data.delivery !== "steering") ||
      event.type === "session.resume" ||
      event.type === "session.shutdown"
    ) {
      currentUserId = undefined;
      nativeFirstMessage = false;
      activeTurn = undefined;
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
      lastMessageId = legacy.id;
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
      if (data.delivery !== "steering") {
        currentUserId = id;
        nativeFirstMessage = legacy?.native === true && legacy.nativeFirstMessage === true;
        reasoning.clear();
      }
      const attachments = Array.isArray(data.attachments)
        ? data.attachments.slice(0, imagePolicy.maxAttachments).flatMap((attachment, index) => {
            const filename = `sdk-image-${event.id}-${index}`;
            if (
              !sdkJournalImageFilename.test(filename) ||
              !isRecord(attachment) ||
              attachment.type !== "blob" ||
              typeof attachment.assetId !== "string" ||
              !/^sha256:[a-f0-9]{64}$/u.test(attachment.assetId) ||
              typeof attachment.mimeType !== "string" ||
              !imagePolicy.imageMimeTypes.includes(attachment.mimeType) ||
              typeof attachment.byteLength !== "number" ||
              !Number.isSafeInteger(attachment.byteLength) ||
              attachment.byteLength < 1 ||
              attachment.byteLength > imagePolicy.maxImageBytes
            ) {
              return [];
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
            return [metadata];
          })
        : [];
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
      lastMessageId = id;
    } else if (event.type === "assistant.turn_start" && typeof data.turnId === "string") {
      checkpointMessageId = undefined;
      activeTurn = currentUserId ? { userId: currentUserId, turnId: data.turnId } : undefined;
    } else if (event.type === "abort" && activeTurn) {
      markOutcome(activeTurn.userId, event.id, "interrupted", event.timestamp);
      activeTurn = undefined;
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
      const userId =
        typeof data.originatingMessageId === "string"
          ? data.originatingMessageId
          : nativeFirstMessage && activeTurn && activeTurn.turnId === turnId
            ? activeTurn.userId
            : undefined;
      if (!userId || !userEventByMessageId.has(userId) || !data.content.trim()) {
        continue;
      }
      const prior = replyByUserId.get(userId);
      const thought = turnId ? reasoning.get(turnId)?.join("\n") : undefined;
      if (prior) {
        lastMessageId = prior.id;
        prior.text = prior.text ? `${prior.text}\n\n${data.content}` : data.content;
        if (thought) {
          prior.reasoning = [prior.reasoning, thought].filter(Boolean).join("\n");
        }
      } else {
        const reply: ProtectedMessage = {
          ...(legacy?.native && publicImportedMessage(legacy, data.content)),
          id: event.id,
          role: "assistant",
          text: data.content,
          ...(thought ? { reasoning: thought } : {}),
        };
        append(reply, event.timestamp);
        lastMessageId = reply.id;
        replyByUserId.set(userId, reply);
        replyUserByMessageId.set(reply.id, userId);
        replyEventByMessageId.set(reply.id, event.id);
      }
      if (turnId) {
        reasoning.delete(turnId);
      }
    } else if (event.type === "assistant.turn_end" && typeof data.turnId === "string") {
      // This ends one model iteration, not the request; failures and aborts emit it too.
      reasoning.delete(data.turnId);
      if (data.turnId === activeTurn?.turnId) {
        const reply = replyByUserId.get(activeTurn.userId);
        if (reply && !reply.status) {
          reply.status = "complete";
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
      markOutcome(data.originatingMessageId, event.id, "failed", event.timestamp);
    }
  }
  const images = new Map<string, SdkJournalImage>();
  const missingImages = new Set<string>();
  for (const [filename, image] of imageReferences) {
    const range = imageRecords.get(image.assetId);
    if (range) {
      images.set(filename, { ...image, range });
    } else {
      missingImages.add(image.metadata.id);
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
  return {
    messages,
    messageTimes,
    userEventByMessageId,
    images,
    ...(firstMessageCheckpointErrorId && { firstMessageCheckpointErrorId }),
    lastMessageId,
    replyUserByMessageId,
    replyEventByMessageId,
  };
}
