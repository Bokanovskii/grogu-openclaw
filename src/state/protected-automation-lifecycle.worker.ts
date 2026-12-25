import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import {
  isProtectedScheduledAutomationOccurrenceCurrent,
  markProtectedAutomationInboxRead,
  readProtectedAutomationCountsByProfile,
  readProtectedAutomationLifecycle,
  readProtectedAutomationLifecycleStorageUsage,
  readProtectedAutomationOwnerInbox,
  readProtectedAutomationPushPending,
  updateProtectedAutomationPushDelivery,
  readProtectedAutomationLastScheduledAttempt,
  readProtectedAutomationRunState,
  readProtectedAutomationUsage,
  readProtectedIsolatedAutomationRunChat,
  readProtectedAutomationInterruptedRun,
} from "./protected-automation-lifecycle-read.js";
import {
  commitProtectedAutomationLifecycle,
  prepareProtectedAutomationLifecycle,
} from "./protected-automation-lifecycle.js";
import {
  automationConversationPost,
  readProtectedConversationPosts,
  retireProtectedConversationPosts,
  sealProtectedConversationPost,
  writeProtectedChatPost,
} from "./protected-conversation-posts.js";
import type {
  WorkerOperationHandlers,
  WorkerOperations,
  WorkerWriteOperationContext,
} from "./worker-operation-registry.js";

export const protectedAutomationLifecycleOperations = {
  "protectedAutomationLifecycle.scheduledOccurrenceCurrent": (
    input: Parameters<typeof isProtectedScheduledAutomationOccurrenceCurrent>[1],
    { open },
  ) => isProtectedScheduledAutomationOccurrenceCurrent(open(), input),
  "protectedAutomationLifecycle.prepare": (
    input: Parameters<typeof prepareProtectedAutomationLifecycle>[1],
    { open },
  ) => prepareProtectedAutomationLifecycle(open(), input),
  "protectedAutomationLifecycle.commit": (
    input: Parameters<typeof commitProtectedAutomationLifecycle>[1],
    { open },
  ) => commitProtectedAutomationLifecycle(open(), input),
  "protectedAutomationLifecycle.runs": (
    input: Parameters<typeof readProtectedAutomationLifecycle>[1],
    { open },
  ) => readProtectedAutomationLifecycle(open(), input),
  "protectedAutomationLifecycle.usage": (
    input: Parameters<typeof readProtectedAutomationUsage>[1],
    { open },
  ) => readProtectedAutomationUsage(open(), input),
  "protectedAutomationLifecycle.countsByProfile": (_input: undefined, { open }) =>
    readProtectedAutomationCountsByProfile(open()),
  "protectedAutomationLifecycle.inbox": (
    input: Parameters<typeof readProtectedAutomationOwnerInbox>[1],
    { open },
  ) => readProtectedAutomationOwnerInbox(open(), input),
  "protectedAutomationLifecycle.pushPending": (
    input: Parameters<typeof readProtectedAutomationPushPending>[1],
    { open },
  ) => readProtectedAutomationPushPending(open(), input),
  "protectedAutomationLifecycle.updatePushDelivery": (
    input: Parameters<typeof updateProtectedAutomationPushDelivery>[1],
    { writeAdmitted },
  ) =>
    writeAdmitted((database) => updateProtectedAutomationPushDelivery(database, input), {
      receipt: "result",
    }),
  "protectedAutomationLifecycle.conversationPosts": (
    input: Parameters<typeof readProtectedConversationPosts>[1],
    { open },
  ) => readProtectedConversationPosts(open(), input),
  "protectedAutomationLifecycle.sealAutomationPost": (
    input: { profileId: string; chatId: string; message: ProtectedMessage },
    { open },
  ) => {
    const message = automationConversationPost(input.message);
    const { value: ciphertext } = sealProtectedConversationPost(
      open().db,
      input.profileId,
      input.chatId,
      message,
    );
    return { ciphertext, message };
  },
  "protectedAutomationLifecycle.sealChatPost": (
    input: { profileId: string; chatId: string; message: ProtectedMessage },
    { open },
  ) => sealProtectedConversationPost(open().db, input.profileId, input.chatId, input.message).value,
  "protectedAutomationLifecycle.writeChatPost": (
    input: Parameters<typeof writeProtectedChatPost>[1],
    { writeAdmitted },
  ) => writeAdmitted((database) => writeProtectedChatPost(database, input), { receipt: "result" }),
  "protectedAutomationLifecycle.retireChatPosts": (
    input: { profileId: string; chatId: string },
    { writeAdmitted },
  ) =>
    writeAdmitted(({ db }) => retireProtectedConversationPosts(db, input.profileId, input.chatId)),
  "protectedAutomationLifecycle.markInboxRead": (
    input: Parameters<typeof markProtectedAutomationInboxRead>[1],
    { writeAdmitted },
  ) => writeAdmitted((database) => markProtectedAutomationInboxRead(database, input)),
  "protectedAutomationLifecycle.lastScheduledAttempt": (
    input: Parameters<typeof readProtectedAutomationLastScheduledAttempt>[1],
    { open },
  ) => readProtectedAutomationLastScheduledAttempt(open(), input),
  "protectedAutomationLifecycle.runState": (
    input: Parameters<typeof readProtectedAutomationRunState>[1],
    { open },
  ) => readProtectedAutomationRunState(open(), input),
  "protectedAutomationLifecycle.isolatedRunChat": (
    input: Parameters<typeof readProtectedIsolatedAutomationRunChat>[1],
    { open },
  ) => readProtectedIsolatedAutomationRunChat(open(), input),
  "protectedAutomationLifecycle.storageUsage": (_input: undefined, { open }) =>
    readProtectedAutomationLifecycleStorageUsage(open()),
  "protectedAutomationLifecycle.interruptedRun": (
    input: Parameters<typeof readProtectedAutomationInterruptedRun>[1],
    { open },
  ) => readProtectedAutomationInterruptedRun(open(), input),
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;

export type ProtectedAutomationLifecycleWorkerOperations = WorkerOperations<
  typeof protectedAutomationLifecycleOperations
>;
