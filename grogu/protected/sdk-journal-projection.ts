import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ProtectedAttachment } from "../../packages/gateway-protocol/src/protected-attachments.js";
import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import { LruCache } from "../../src/infra/lru-cache.js";
import { protectedAttachmentPolicy } from "./attachments.js";
import type { SdkJournalRecord, SdkJournalRecordRange } from "./sdk-journal-storage.js";

type SdkJournalImageReference = { assetId: string; metadata: ProtectedAttachment };
type SdkJournalImage = SdkJournalImageReference & { range: SdkJournalRecordRange };
const imagePolicy = protectedAttachmentPolicy(null);
export const sdkJournalImageFilename = /^sdk-image-[a-f0-9-]{36}-[0-9]+$/u;

export type SdkJournalProjection = {
  messages: ProtectedMessage[];
  userEventByMessageId: ReadonlyMap<string, string>;
  images: ReadonlyMap<string, SdkJournalImage>;
};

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
        const projection = await projectSdkJournal(scope.chatId, events());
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
): Promise<SdkJournalProjection> {
  const messages: ProtectedMessage[] = [];
  const userEventByMessageId = new Map<string, string>();
  const replyByUserId = new Map<string, ProtectedMessage>();
  const reasoning = new Map<string, string[]>();
  const seen = new Set<string>();
  const imageReferences = new Map<string, SdkJournalImageReference>();
  const imageRecords = new Map<string, SdkJournalRecordRange>();
  let currentUserId: string | undefined;
  let activeTurn: { userId: string; turnId: string } | undefined;
  const markOutcome = (userId: string, id: string, status: "failed" | "interrupted") => {
    const reply = replyByUserId.get(userId);
    if (reply) {
      if (reply.status !== "failed") {
        reply.status = status;
      }
    } else {
      const message: ProtectedMessage = { id, role: "assistant", text: "", status };
      messages.push(message);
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
      activeTurn = undefined;
    }
    if (isRecord(data.fusion)) {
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
      messages.push({
        id,
        role: "user",
        text: data.content,
        requestId: data.clientTurnId,
        ...(attachments.length > 0 && { attachments }),
      });
    } else if (event.type === "assistant.turn_start" && typeof data.turnId === "string") {
      activeTurn = currentUserId ? { userId: currentUserId, turnId: data.turnId } : undefined;
    } else if (event.type === "abort" && activeTurn) {
      markOutcome(activeTurn.userId, event.id, "interrupted");
      activeTurn = undefined;
    } else if (
      event.type === "assistant.reasoning" &&
      typeof data.turnId === "string" &&
      typeof data.content === "string"
    ) {
      const blocks = reasoning.get(data.turnId) ?? [];
      blocks.push(data.content);
      reasoning.set(data.turnId, blocks);
    } else if (
      event.type === "assistant.message" &&
      typeof data.content === "string" &&
      typeof data.originatingMessageId === "string" &&
      userEventByMessageId.has(data.originatingMessageId)
    ) {
      const userId = data.originatingMessageId;
      const turnId = typeof data.turnId === "string" ? data.turnId : undefined;
      if (!data.content.trim()) {
        continue;
      }
      const prior = replyByUserId.get(userId);
      const thought = turnId ? reasoning.get(turnId)?.join("\n") : undefined;
      if (prior) {
        prior.text = prior.text ? `${prior.text}\n\n${data.content}` : data.content;
        if (thought) {
          prior.reasoning = [prior.reasoning, thought].filter(Boolean).join("\n");
        }
      } else {
        const reply: ProtectedMessage = {
          id: event.id,
          role: "assistant",
          text: data.content,
          ...(thought ? { reasoning: thought } : {}),
        };
        messages.push(reply);
        replyByUserId.set(userId, reply);
      }
      if (turnId) {
        reasoning.delete(turnId);
      }
    } else if (event.type === "assistant.turn_end" && typeof data.turnId === "string") {
      // This ends one model iteration, not the request; failures and aborts emit it too.
      reasoning.delete(data.turnId);
      if (data.turnId === activeTurn?.turnId) {
        activeTurn = undefined;
      }
    } else if (
      event.type === "session.error" &&
      typeof data.originatingMessageId === "string" &&
      userEventByMessageId.has(data.originatingMessageId)
    ) {
      markOutcome(data.originatingMessageId, event.id, "failed");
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
  return { messages, userEventByMessageId, images };
}
