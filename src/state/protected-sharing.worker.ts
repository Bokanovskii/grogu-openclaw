import {
  followProtectedAutomation,
  listProtectedAutomationPublications,
  publishProtectedAutomation,
  readProtectedAutomationAccess,
  readProtectedAutomationRunAccess,
  readProtectedAutomationSharingStorageUsage,
  setProtectedAutomationSubscription,
  unfollowProtectedAutomation,
  unpublishProtectedAutomation,
} from "./protected-automation-sharing.js";
import { listProtectedPublicAutomations } from "./protected-public-automations.js";
import {
  claimProtectedChatShare,
  createProtectedChatShare,
  deleteProtectedChatShare,
  disableProtectedMainMessagesConsent,
  isProtectedChatOwnerPrivate,
  listProtectedSharedChats,
  markExistingProtectedChatPrivate,
  readProtectedChatAccess,
  readProtectedChatShare,
  readProtectedMainMessagesConsent,
  readProtectedMainMessagesSettings,
  readProtectedSharingStorageUsage,
  removeProtectedChatShareRecipient,
  reserveProtectedOwnerPrivateChat,
  resolveProtectedChatShare,
} from "./protected-sharing.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

export const protectedSharingOperations = {
  "protectedSharing.reserveOwnerPrivateChat": (
    input: Parameters<typeof reserveProtectedOwnerPrivateChat>[1],
    { open },
  ) => reserveProtectedOwnerPrivateChat(open(), input),
  "protectedSharing.markExistingChatPrivate": (
    input: Parameters<typeof markExistingProtectedChatPrivate>[1],
    { open },
  ) => markExistingProtectedChatPrivate(open(), input),
  "protectedSharing.readMainMessagesConsent": (
    input: Parameters<typeof readProtectedMainMessagesConsent>[1],
    { open },
  ) => readProtectedMainMessagesConsent(open(), input),
  "protectedSharing.readMainMessagesSettings": (
    input: Parameters<typeof readProtectedMainMessagesSettings>[1],
    { open },
  ) => readProtectedMainMessagesSettings(open(), input),
  "protectedSharing.disableMainMessagesConsent": (
    input: Parameters<typeof disableProtectedMainMessagesConsent>[1],
    { open },
  ) => disableProtectedMainMessagesConsent(open(), input),
  "protectedSharing.isOwnerPrivateChat": (
    input: Parameters<typeof isProtectedChatOwnerPrivate>[1],
    { open },
  ) => isProtectedChatOwnerPrivate(open().db, input),
  "protectedSharing.read": (input: Parameters<typeof readProtectedChatShare>[1], { open }) =>
    readProtectedChatShare(open(), input),
  "protectedSharing.create": (input: Parameters<typeof createProtectedChatShare>[1], { open }) =>
    createProtectedChatShare(open(), input),
  "protectedSharing.delete": (input: Parameters<typeof deleteProtectedChatShare>[1], { open }) =>
    deleteProtectedChatShare(open(), input),
  "protectedSharing.removeRecipient": (
    input: Parameters<typeof removeProtectedChatShareRecipient>[1],
    { open },
  ) => removeProtectedChatShareRecipient(open(), input),
  "protectedSharing.resolve": (input: Parameters<typeof resolveProtectedChatShare>[1], { open }) =>
    resolveProtectedChatShare(open(), input),
  "protectedSharing.claim": (input: Parameters<typeof claimProtectedChatShare>[1], { open }) =>
    claimProtectedChatShare(open(), input),
  "protectedSharing.sharedChats": (
    input: Parameters<typeof listProtectedSharedChats>[1],
    { open },
  ) => listProtectedSharedChats(open(), input),
  "protectedSharing.chatAccess": (input: Parameters<typeof readProtectedChatAccess>[1], { open }) =>
    readProtectedChatAccess(open(), input),
  "protectedSharing.publishAutomation": (
    input: Parameters<typeof publishProtectedAutomation>[1],
    { open },
  ) => publishProtectedAutomation(open(), input),
  "protectedSharing.unpublishAutomation": (
    input: Parameters<typeof unpublishProtectedAutomation>[1],
    { open },
  ) => unpublishProtectedAutomation(open(), input),
  "protectedSharing.followAutomation": (
    input: Parameters<typeof followProtectedAutomation>[1],
    { open },
  ) => followProtectedAutomation(open(), input),
  "protectedSharing.unfollowAutomation": (
    input: Parameters<typeof unfollowProtectedAutomation>[1],
    { open },
  ) => unfollowProtectedAutomation(open(), input),
  "protectedSharing.automationSubscription": (
    input: Parameters<typeof setProtectedAutomationSubscription>[1],
    { open },
  ) => setProtectedAutomationSubscription(open(), input),
  "protectedSharing.publicAutomations": (
    input: Parameters<typeof listProtectedPublicAutomations>[1],
    { open },
  ) => listProtectedPublicAutomations(open(), input),
  "protectedSharing.automationPublications": (
    input: Parameters<typeof listProtectedAutomationPublications>[1],
    { open },
  ) => listProtectedAutomationPublications(open(), input),
  "protectedSharing.automationAccess": (
    input: Parameters<typeof readProtectedAutomationAccess>[1],
    { open },
  ) => readProtectedAutomationAccess(open(), input),
  "protectedSharing.automationRunAccess": (
    input: Parameters<typeof readProtectedAutomationRunAccess>[1],
    { open },
  ) => readProtectedAutomationRunAccess(open(), input),
  // One ledger view for every sharing entry, so HTTP write recovery finds chat and automation ids.
  "protectedSharing.storageUsage": (overheadBytes: number, { open }) => {
    const database = open();
    return [
      ...readProtectedSharingStorageUsage(database, overheadBytes),
      ...readProtectedAutomationSharingStorageUsage(database, overheadBytes),
    ];
  },
} satisfies WorkerOperationHandlers;

export type ProtectedSharingWorkerOperations = WorkerOperations<typeof protectedSharingOperations>;
