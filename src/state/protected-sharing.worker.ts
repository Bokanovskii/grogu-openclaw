import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { isSqliteStorageValueEncryptionStrict } from "../storage/sqlite-encryption.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "./openclaw-state-db.js";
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
import {
  matchesProtectedChatShare,
  writeProtectedChatSharePin,
  type ProtectedChatShareExpectation,
  type ProtectedChatSharePin,
} from "./protected-chat-share-view.js";
import { listProtectedPublicAutomations } from "./protected-public-automations.js";
import {
  claimProtectedChatShare,
  createProtectedChatShare,
  deleteProtectedChatShare,
  disableProtectedMainMessagesConsent,
  enableProtectedMainMessagesConsent,
  isProtectedChatOwnerPrivate,
  listProtectedSharedChats,
  readProtectedChatAccess,
  readProtectedChatShare,
  readProtectedMainMessagesConsent,
  readProtectedMainMessagesSettings,
  readProtectedSharingStorageUsage,
  removeProtectedChatShareRecipient,
  reserveProtectedOwnerPrivateChat,
  resolveProtectedChatShare,
  retireProtectedLegacyMainPrivacyMarker,
} from "./protected-sharing.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

function refreshProtectedChatSharePin(
  database: OpenClawStateDatabase,
  input: ProtectedChatShareExpectation & { shareId: string; pin: ProtectedChatSharePin },
): boolean {
  const admit = (stage: "transaction" | "commit") =>
    requestSqliteWorkerOperationAdmission({ stage, facts: input });
  admit("transaction");
  return runOpenClawStateWriteTransaction(
    (current) => {
      const { db } = current;
      const link = resolveProtectedChatShare(current, {
        profileId: input.ownerProfileId,
        shareId: input.shareId,
      });
      if (
        !isSqliteStorageValueEncryptionStrict(db) ||
        link?.access !== "owner" ||
        !matchesProtectedChatShare(link, input)
      ) {
        return false;
      }
      writeProtectedChatSharePin(db, input, input.pin);
      admit("commit");
      return true;
    },
    { path: database.path },
    { operationLabel: "protected.sharing.share.refreshPin" },
  );
}

export const protectedSharingOperations = {
  "protectedSharing.reserveOwnerPrivateChat": (
    input: Parameters<typeof reserveProtectedOwnerPrivateChat>[1],
    { open },
  ) => reserveProtectedOwnerPrivateChat(open(), input),
  "protectedSharing.retireLegacyMainPrivacyMarker": (
    input: Parameters<typeof retireProtectedLegacyMainPrivacyMarker>[1],
    { open },
  ) => retireProtectedLegacyMainPrivacyMarker(open(), input),
  "protectedSharing.enableMainMessagesConsent": (
    input: Parameters<typeof enableProtectedMainMessagesConsent>[1],
    { open },
  ) => enableProtectedMainMessagesConsent(open(), input),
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
  "protectedSharing.create": (
    input: Parameters<typeof createProtectedChatShare>[1] & { pin?: ProtectedChatSharePin },
    { open },
  ) => {
    const { pin } = input;
    if (!pin) {
      return createProtectedChatShare(open(), input);
    }
    requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: input });
    return createProtectedChatShare(open(), input, (db) => {
      if (!isSqliteStorageValueEncryptionStrict(db)) {
        throw new Error("Pinned sharing requires strict protected storage.");
      }
      writeProtectedChatSharePin(db, input, pin);
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: input });
    });
  },
  "protectedSharing.refreshPin": (
    input: Parameters<typeof refreshProtectedChatSharePin>[1],
    { open },
  ) => refreshProtectedChatSharePin(open(), input),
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
