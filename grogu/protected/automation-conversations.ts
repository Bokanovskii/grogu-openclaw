import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ProtectedMessage } from "@openclaw/gateway-protocol/protected";
import type {
  ProtectedAutomationAlert,
  ProtectedAutomationReplyContext,
  ProtectedAutomationReplyRequest,
  ProtectedAutomationReplyResponse,
  ProtectedAutomationStartRequest,
  ProtectedAutomationCreationReceipt,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import type { CompletionReceipt, ResearchPublication } from "../plugins/research-topics/schema.js";
import {
  isProtectedMainChat,
  type createProtectedChats,
  type ProtectedChatAuthority,
} from "./chats.js";
import { ProtectedError } from "./errors.js";

type Chats = ReturnType<typeof createProtectedChats>;
export type ConversationAdmission = ProtectedChatAuthority & {
  revalidate(): Promise<void>;
  turnRunId?: string;
  managedResearch?: true;
};
type Result = { alert: Omit<ProtectedAutomationAlert, "runId">; text: string };

// UUID v4 form is required by the native protected chat owner. The hash binds a server operation
// to one member without allowing a model or client to choose a session identity.
export function protectedConversationId(profileId: string, operation: string) {
  const bytes = createHash("sha256")
    .update(JSON.stringify([profileId, operation]))
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createProtectedAutomationConversations(input: {
  chats: Chats;
  readResult(
    authority: ConversationAdmission,
    automationId: string,
    resultId: string,
  ): Promise<Result>;
  assertPublicationSource(
    authority: ConversationAdmission,
    publication: ResearchPublication,
    expectedUnboundResultId?: string,
  ): Promise<{ automationName: string } | undefined>;
  withStorage<T>(
    authority: ConversationAdmission,
    kind: "create" | "turn",
    operation: () => Promise<T>,
    createdChatId?: string,
  ): Promise<T>;
  assertIdle(profileId: string, chatId: string, turnRunId?: string): void;
  creation?: {
    assertRequest?(
      authority: ConversationAdmission,
      request: ProtectedAutomationStartRequest,
    ): void;
    save(
      authority: ConversationAdmission,
      automationId: string,
      request: ProtectedAutomationStartRequest,
      previouslySaved: boolean,
    ): Promise<void>;
    activate(authority: ConversationAdmission, automationId: string): Promise<void>;
    read(
      authority: ConversationAdmission,
      automationId: string,
      request: ProtectedAutomationStartRequest,
    ): Promise<ProtectedAutomationCreationReceipt | undefined>;
  };
}) {
  const pending = new Map<string, Promise<unknown>>();
  const current = async <T>(authority: ConversationAdmission, operation: () => Promise<T>) => {
    authority.assertCurrent();
    await authority.revalidate();
    authority.assertCurrent();
    const result = await operation();
    await authority.revalidate();
    authority.assertCurrent();
    return result;
  };
  const serial = <T>(authority: ConversationAdmission, operation: () => Promise<T>) => {
    const previous = pending.get(authority.profileId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => current(authority, operation));
    pending.set(authority.profileId, next);
    void next
      .finally(() => {
        if (pending.get(authority.profileId) === next) {
          pending.delete(authority.profileId);
        }
      })
      .catch(() => {});
    return next;
  };
  const main = async (authority: ConversationAdmission) => {
    const chatId = protectedConversationId(authority.profileId, "main");
    const existing = (await input.chats.list(authority)).find((chat) => chat.id === chatId);
    if (existing) {
      if (!existing.main || existing.automationRun || existing.authoring || existing.side) {
        throw new ProtectedError(409, "chat_conflict", "The Main conversation identity conflicts.");
      }
      return { chatId };
    }
    await input.withStorage(
      authority,
      "create",
      async () => {
        authority.assertCurrent();
        await input.chats.create(authority, "Main", "grogu", undefined, undefined, {
          chatId,
          kind: "main",
        });
      },
      chatId,
    );
    return { chatId };
  };
  const append = async (
    authority: ConversationAdmission,
    chatId: string,
    message:
      | Parameters<Chats["appendConversationMessage"]>[2]
      | ((
          authority: ConversationAdmission,
        ) => Promise<Parameters<Chats["appendConversationMessage"]>[2]>),
  ) => {
    const assertCurrent = () => {
      authority.assertCurrent();
      input.assertIdle(authority.profileId, chatId, authority.turnRunId);
    };
    assertCurrent();
    return input.withStorage(authority, "turn", async () => {
      const admission = { ...authority, assertCurrent };
      const prepared = typeof message === "function" ? await message(admission) : message;
      assertCurrent();
      return input.chats.appendConversationMessage(admission, chatId, prepared);
    });
  };
  const assertResearchPublication = async (
    authority: ConversationAdmission,
    publication: ResearchPublication,
    expectedUnboundResultId?: string,
  ) => {
    const chatId = publication.sessionId;
    if (input.chats.scope(authority, chatId).sessionKey !== publication.sessionKey) {
      throw new ProtectedError(403, "forbidden", "Research destination is outside this member.");
    }
    const destination = await input.chats.readEntry(authority, chatId);
    if (
      destination.protectedAutomationRunId ||
      destination.protectedAuthoringKind ||
      (destination.lifecycleRevision ?? null) !== publication.destinationLifecycleRevision ||
      (publication.kind === "main" &&
        (!isProtectedMainChat(destination) ||
          chatId !== protectedConversationId(authority.profileId, "main")))
    ) {
      throw new ProtectedError(409, "delivery_pending", "Research destination is unavailable.");
    }
    await input.chats.assertUnmarkedPublicationChat(authority, chatId);
    const source = await input.assertPublicationSource(
      authority,
      publication,
      expectedUnboundResultId,
    );
    await authority.revalidate();
    authority.assertCurrent();
    return source;
  };
  const latest = async (authority: ConversationAdmission, automationId: string, topicId?: string) =>
    (await input.chats.list(authority))
      .filter(
        (chat) =>
          chat.automationReply?.automationId === automationId &&
          chat.automationReply.topicId === topicId &&
          !chat.automationRun &&
          !chat.authoring,
      )
      .toSorted((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))[0];
  const replySource = async (
    authority: ConversationAdmission,
    automationId: string,
    resultId: string,
    topicId?: string,
  ): Promise<{ result: Result; messages?: ProtectedMessage[] }> => {
    const result = await input.readResult(authority, automationId, resultId);
    if (topicId === undefined) {
      return { result };
    }
    const mainId = protectedConversationId(authority.profileId, "main");
    const chat = await input.chats.read(authority, mainId);
    await input.chats.assertUnmarkedPublicationChat(authority, mainId);
    const messages = chat.messages.filter(
      (message) =>
        message.automationAlert?.automationId === automationId &&
        message.automationAlert.resultId === resultId &&
        message.automationAlert.topicId === topicId,
    );
    if (!messages.length) {
      throw new ProtectedError(404, "not_found", "The retained topic result is unavailable.");
    }
    return { result: { ...result, alert: { ...result.alert, topicId } }, messages };
  };
  const selectReplyResult = (
    source: Awaited<ReturnType<typeof replySource>>,
    mainMessageId?: string,
  ): Result => {
    if (!source.messages) {
      return source.result;
    }
    const selected = mainMessageId
      ? source.messages.filter((message) => message.id === mainMessageId)
      : source.messages;
    const message = selected.length === 1 ? selected[0] : undefined;
    if (!message) {
      throw new ProtectedError(
        422,
        "invalid_message",
        "Select the exact retained Research update in Main.",
      );
    }
    return { ...source.result, text: message.text };
  };
  return {
    start(authority: ConversationAdmission, request: ProtectedAutomationStartRequest) {
      return serial(authority, async () => {
        if (!input.creation) {
          throw new ProtectedError(503, "unavailable", "Automation creation is unavailable.");
        }
        input.creation.assertRequest?.(authority, request);
        const { chatId } = await main(authority);
        const operations = await input.chats.creationOperations(authority, chatId);
        const previous = operations.find(
          (item) => item.request?.requestId === request.requestId,
        )?.request;
        if (previous && !isDeepStrictEqual(previous, request)) {
          throw new ProtectedError(
            409,
            "request_conflict",
            "This operation already describes another automation.",
          );
        }
        const receipt = operations.find(
          (item) =>
            item.receipt?.requestId === request.requestId &&
            item.receipt.status !== "saved-not-started",
        )?.receipt;
        if (receipt) {
          const saved = await input.creation.read(authority, receipt.automationId, request);
          if (!saved) {
            throw new ProtectedError(
              404,
              "automation_unavailable",
              "The automation for this completed request is no longer available.",
            );
          }
          return { receipt: saved, created: false };
        }
        if (!previous) {
          await append(authority, chatId, {
            operationId: `protected-automation-create-intent:${request.requestId}`,
            text: "",
            creationIntent: request,
          });
        }
        const automationId = protectedConversationId(
          authority.profileId,
          `automation-create:${request.requestId}`,
        );
        await input.creation.save(
          authority,
          automationId,
          request,
          operations.some((item) => item.receipt?.requestId === request.requestId),
        );
        let error: { code: string; message: string } | undefined;
        if (request.start) {
          try {
            await input.creation.activate(authority, automationId);
          } catch (cause) {
            if (!(cause instanceof ProtectedError)) {
              throw cause;
            }
            error = { code: cause.code, message: cause.message };
          }
        }
        const saved = await input.creation.read(authority, automationId, request);
        if (!saved) {
          throw new ProtectedError(
            409,
            "creation_pending",
            "The operation has not settled. Reconcile this request before creating another.",
          );
        }
        if (error || saved.status === "saved-not-started") {
          const issue = error ?? {
            code: "activation_pending",
            message: "No run or next check is confirmed. Reconcile this operation.",
          };
          const partial = { ...saved, status: "saved-not-started" as const, error: issue };
          await append(authority, chatId, {
            operationId: `protected-automation-create-partial:${request.requestId}:${saved.version}`,
            text: `${saved.definition.name} was saved, but has not started. ${issue.message}`,
            creationReceipt: partial,
          });
          return { receipt: partial, created: !previous };
        }
        await append(authority, chatId, {
          operationId: `protected-automation-created:${request.requestId}`,
          text:
            saved.status === "started"
              ? `${saved.definition.name} is active.`
              : `${saved.definition.name} was saved as a paused draft.`,
          creationReceipt: saved,
        });
        return { receipt: saved, created: !previous };
      });
    },
    reconcileCreation(authority: ConversationAdmission, requestId: string) {
      return current(authority, async () => {
        if (!input.creation) {
          throw new ProtectedError(503, "unavailable", "Automation creation is unavailable.");
        }
        const chatId = protectedConversationId(authority.profileId, "main");
        const operations = await input.chats.creationOperations(authority, chatId);
        const receipt = operations.find(
          (item) =>
            item.receipt?.requestId === requestId && item.receipt.status !== "saved-not-started",
        )?.receipt;
        if (receipt) {
          const terminalRequest = operations.find(
            (item) => item.request?.requestId === requestId,
          )?.request;
          if (!terminalRequest) {
            throw new ProtectedError(409, "creation_pending", "The saved request is unavailable.");
          }
          const saved = await input.creation.read(authority, receipt.automationId, terminalRequest);
          if (!saved) {
            throw new ProtectedError(
              404,
              "automation_unavailable",
              "The automation for this completed request is no longer available.",
            );
          }
          return saved;
        }
        const request = operations.find((item) => item.request?.requestId === requestId)?.request;
        if (!request) {
          throw new ProtectedError(404, "not_found", "Creation request not found.");
        }
        const saved = await input.creation.read(
          authority,
          protectedConversationId(authority.profileId, `automation-create:${requestId}`),
          request,
        );
        if (!saved) {
          if (operations.some((item) => item.receipt?.requestId === requestId)) {
            throw new ProtectedError(
              404,
              "automation_unavailable",
              "The saved automation for this request is no longer available.",
            );
          }
          throw new ProtectedError(
            409,
            "creation_pending",
            "The save has not settled. Retry only this request.",
          );
        }
        return saved;
      });
    },
    main: (authority: ConversationAdmission) => serial(authority, () => main(authority)),
    assertResearchPublication,
    anchors(authority: ConversationAdmission) {
      return current(authority, async () => {
        const chatId = protectedConversationId(authority.profileId, "main");
        if (!(await input.chats.list(authority)).some((chat) => chat.id === chatId && chat.main)) {
          return [];
        }
        const chat = await input.chats.read(authority, chatId);
        if (await input.chats.isOwnerPrivate(authority, chatId)) {
          return [];
        }
        return chat.messages.flatMap((message) =>
          message.automationAlert
            ? [
                {
                  ...message.automationAlert,
                  main: { chatId, messageId: message.id },
                  text: message.text,
                },
              ]
            : [],
        );
      });
    },
    availability(
      authority: ConversationAdmission,
      automationId: string,
      resultId: string,
      topicId?: string,
    ) {
      return current(authority, async () => {
        await replySource(authority, automationId, resultId, topicId);
        return { latestChatId: (await latest(authority, automationId, topicId))?.id ?? null };
      });
    },
    deliver(
      authority: ConversationAdmission,
      result: { alert: ProtectedAutomationAlert; text: string },
    ) {
      return serial(authority, async () => {
        // A saved inbox/result is not current read authority. Publication and follow are checked
        // again before every actual transcript append, including a retry.
        const admitted = await input.readResult(
          authority,
          result.alert.automationId,
          result.alert.resultId,
        );
        const { chatId } = await main(authority);
        const receipt = await append(authority, chatId, {
          operationId: `protected-automation-alert:${result.alert.runId}`,
          text: admitted.text,
          requireUnmarkedDestination: true,
          alert: {
            ...admitted.alert,
            runId: result.alert.runId,
            ...(result.alert.automationName ? { automationName: result.alert.automationName } : {}),
          },
        });
        return { chatId, messageId: receipt.messageId, text: receipt.text };
      });
    },
    deliverResearch(
      authority: ConversationAdmission,
      publication: ResearchPublication,
      topicTitle?: string,
    ): Promise<CompletionReceipt> {
      return serial(authority, async () => {
        if (!publication.resultId) {
          throw new ProtectedError(
            409,
            "delivery_pending",
            "Research delivery requires its committed native result.",
          );
        }
        const chatId = publication.sessionId;
        const { resultId } = publication;
        const receipt = await append(authority, chatId, async (admission) => {
          const source = await assertResearchPublication(admission, publication);
          return {
            operationId: `protected-research-publication:${publication.operationId}`,
            text: publication.message,
            expectedLifecycleRevision: publication.destinationLifecycleRevision,
            requireUnmarkedDestination: true,
            ...(publication.kind === "main" && publication.automationId !== null
              ? {
                  alert: {
                    automationId: publication.automationId,
                    resultId,
                    audience: "owner" as const,
                    runId: publication.runId,
                    ...source,
                    ...(publication.topicId !== null ? { topicId: publication.topicId } : {}),
                    ...(topicTitle ? { topicTitle } : {}),
                  },
                }
              : {}),
          };
        });
        return {
          kind: publication.kind === "main" ? "owner_inbox" : "session_message",
          sessionKey: publication.sessionKey,
          sessionId: chatId,
          messageId: receipt.messageId,
          completedAtMs: receipt.completedAtMs,
        };
      });
    },
    reply(
      authority: ConversationAdmission,
      automationId: string,
      request: ProtectedAutomationReplyRequest,
    ): Promise<ProtectedAutomationReplyResponse> {
      return serial(authority, async () => {
        selectReplyResult(
          await replySource(authority, automationId, request.resultId, request.topicId),
          request.mainMessageId,
        );
        const owned = await input.chats.list(authority);
        for (const chat of owned) {
          for (const binding of await input.chats.conversationBindings(authority, chat.id)) {
            if (binding.requestId !== request.requestId) {
              continue;
            }
            if (
              binding.context.automationId !== automationId ||
              !isDeepStrictEqual(binding.request, request)
            ) {
              throw new ProtectedError(
                409,
                "request_conflict",
                "This reply request identifies another result.",
              );
            }
            return { chatId: chat.id, context: binding.context, created: false };
          }
        }
        let chatId: string;
        let created = false;
        if (request.destination === "main") {
          chatId = (await main(authority)).chatId;
          const chat = await input.chats.read(authority, chatId);
          const selected = chat.messages.find((message) => message.id === request.mainMessageId);
          if (
            !selected?.automationAlert ||
            selected.automationAlert.automationId !== automationId ||
            selected.automationAlert.resultId !== request.resultId ||
            selected.automationAlert.topicId !== request.topicId
          ) {
            throw new ProtectedError(
              422,
              "invalid_message",
              "Select the exact automation alert in Main.",
            );
          }
        } else {
          const linked =
            request.destination === "latest"
              ? await latest(authority, automationId, request.topicId)
              : undefined;
          if (request.destination === "latest" && !linked) {
            throw new ProtectedError(404, "not_found", "No linked chat is currently accessible.");
          }
          chatId =
            linked?.id ??
            protectedConversationId(authority.profileId, `reply:${request.requestId}`);
          const context: ProtectedAutomationReplyContext = {
            bindingId: protectedConversationId(authority.profileId, `binding:${request.requestId}`),
            automationId,
            resultId: request.resultId,
            ...(request.topicId ? { topicId: request.topicId } : {}),
          };
          if (!linked) {
            const interrupted = owned.find((chat) => chat.id === chatId);
            if (
              interrupted &&
              (interrupted.automationReply?.automationId !== automationId ||
                interrupted.automationReply.resultId !== request.resultId ||
                interrupted.automationReply.topicId !== request.topicId ||
                !isDeepStrictEqual(
                  (await input.chats.readEntry(authority, chatId)).pluginExtensions?.[
                    "alcove-conversations"
                  ]?.request,
                  request,
                ))
            ) {
              throw new ProtectedError(
                409,
                "request_conflict",
                "This reply request identifies another chat.",
              );
            }
            if (!interrupted) {
              await input.withStorage(
                authority,
                "create",
                () =>
                  input.chats.create(
                    authority,
                    "Automation discussion",
                    "grogu",
                    undefined,
                    undefined,
                    {
                      chatId,
                      kind: "reply",
                      requestId: request.requestId,
                      request,
                      context,
                    },
                  ),
                chatId,
              );
              created = true;
            }
          }
        }
        const context: ProtectedAutomationReplyContext = {
          bindingId: protectedConversationId(authority.profileId, `binding:${request.requestId}`),
          automationId,
          resultId: request.resultId,
          ...(request.topicId ? { topicId: request.topicId } : {}),
        };
        await append(authority, chatId, {
          operationId: `protected-reply-binding:${request.requestId}`,
          text: "",
          binding: { requestId: request.requestId, request, context },
        });
        return { chatId, context, created };
      });
    },
    async resolveReply(authority: ConversationAdmission, chatId: string, bindingId: string) {
      return current(authority, async () => {
        const binding = (await input.chats.conversationBindings(authority, chatId)).find(
          (item) => item.context.bindingId === bindingId,
        );
        if (!binding) {
          throw new ProtectedError(404, "not_found", "Reply context not found.");
        }
        const result = selectReplyResult(
          await replySource(
            authority,
            binding.context.automationId,
            binding.context.resultId,
            binding.context.topicId,
          ),
          binding.request.mainMessageId,
        );
        return { context: binding.context, text: result.text };
      });
    },
  };
}
