import {
  isProtectedScheduledAutomationOccurrenceCurrent,
  markProtectedAutomationInboxRead,
  readProtectedAutomationCountsByProfile,
  readProtectedAutomationLifecycle,
  readProtectedAutomationLifecycleStorageUsage,
  readProtectedAutomationOwnerInbox,
  readProtectedMainPosts,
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
import { sealProtectedMainPost } from "./protected-automation-results-encryption.js";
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
  "protectedAutomationLifecycle.mainPosts": (
    input: Parameters<typeof readProtectedMainPosts>[1],
    { open },
  ) => readProtectedMainPosts(open(), input),
  "protectedAutomationLifecycle.sealMainPost": (
    input: Parameters<typeof sealProtectedMainPost>[1],
    { open },
  ) => sealProtectedMainPost(open(), input),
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
