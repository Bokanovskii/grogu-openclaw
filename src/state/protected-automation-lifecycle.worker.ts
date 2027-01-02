import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import {
  isProtectedScheduledAutomationOccurrenceCurrent,
  markProtectedAutomationInboxRead,
  readProtectedAutomationCountsByProfile,
  readProtectedAutomationLifecycle,
  readProtectedAutomationLifecycleStorageUsage,
  readProtectedAutomationOwnerInbox,
  readProtectedAutomationLastScheduledAttempt,
  readProtectedAutomationRunState,
  readProtectedAutomationUsage,
  readProtectedIsolatedAutomationRunChat,
  readProtectedAutomationInterruptedRun,
} from "./protected-automation-lifecycle-read.js";
import { typed } from "./protected-automation-lifecycle-storage.js";
import {
  admit,
  commitProtectedAutomationLifecycle,
  prepareProtectedAutomationLifecycle,
} from "./protected-automation-lifecycle.js";
import { isOwner } from "./protected-automation-results.js";
import {
  automationConversationPost,
  readProtectedConversationPostSequences,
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
    input: { profileId: string; automationId: string; claim: string; runIds: string[] },
    { open },
  ) => {
    const database = open();
    admit(database);
    if (!isOwner(database, input.profileId, input.automationId)) {
      return [];
    }
    const query = typed(database.db)
      .selectFrom("protected_automation_owner_inbox")
      .select(["profile_id as profileId", "run_id as runId", "push_delivery as delivery"])
      .where("automation_id", "=", input.automationId)
      .where("run_id", "in", input.runIds)
      .where(({ or, eb }) =>
        or([eb("push_delivery", "=", "pending"), eb("push_delivery", "like", "claim:%")]),
      )
      .where("push_delivery", "!=", input.claim)
      .orderBy("sequence");
    return executeSqliteQuerySync(database.db, query).rows;
  },
  "protectedAutomationLifecycle.updatePushDelivery": (
    input: {
      profileId: string;
      automationId: string;
      runId: string;
      ownerProfileId: string;
      previous: string;
      next: string;
    },
    { writeAdmitted },
  ) =>
    writeAdmitted(
      (database) => {
        const { profileId, automationId, runId, ownerProfileId, previous, next } = input;
        if (!isOwner(database, ownerProfileId, automationId)) {
          return false;
        }
        const result = executeSqliteQuerySync(
          database.db,
          typed(database.db)
            .updateTable("protected_automation_owner_inbox")
            .set({ push_delivery: next })
            .where("profile_id", "=", profileId)
            .where("automation_id", "=", automationId)
            .where("run_id", "=", runId)
            .where("push_delivery", "=", previous),
        );
        return result.numAffectedRows === 1n;
      },
      { receipt: "result" },
    ),
  "protectedAutomationLifecycle.conversationPosts": (
    input: Parameters<typeof readProtectedConversationPosts>[1],
    { open },
  ) => readProtectedConversationPosts(open(), input),
  "protectedAutomationLifecycle.conversationPostSequences": (
    input: Parameters<typeof readProtectedConversationPostSequences>[1],
    { open },
  ) => readProtectedConversationPostSequences(open(), input),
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
