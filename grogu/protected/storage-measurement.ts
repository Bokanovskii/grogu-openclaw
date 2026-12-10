import { readUserModelAccountGrantStorageAsync } from "../../src/state/user-model-account-operations.js";
import { readProtectedProfileStorageLimit } from "./admission-store.js";
import { readProtectedAutomationLifecycleStorageUsage } from "./automation-lifecycle-store.js";
import { readProtectedAutomationResultStorageUsage } from "./automation-results-read.js";
import { readProtectedAutomationStorageUsage } from "./automations-store.js";
import {
  storageEntryOverheadBytes,
  type measureProtectedStorage,
  type StorageLimits,
} from "./capacity.js";
import { readProtectedFeedbackStorageUsage } from "./feedback-store.js";
import { runProtectedArtifacts } from "./member-artifacts.js";
import { openProtectedMemberFilesRoot } from "./member-files.js";
import { readProtectedResearchStorageUsage } from "./research-storage.js";
import { runProtectedSharing } from "./sharing-store.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

/** The listener and offline maintenance must measure the same stored owners. */
export function protectedStorageMeasurement(
  options: Pick<
    Parameters<typeof measureProtectedStorage>[0],
    "usersRoot" | "encryption" | "chats" | "maxFileBytes"
  > & { stateDir: string },
) {
  return {
    ...options,
    openMemberFilesRoot: () => openProtectedMemberFilesRoot(options.stateDir),
    automationUsage: (profileId: string | null, assertCurrent: () => void) =>
      readProtectedAutomationStorageUsage(options.stateDir, profileId, assertCurrent),
    storedDataUsage: async (_profileId: string | null, assertCurrent: () => void) => [
      ...(await readProtectedResearchStorageUsage(options.stateDir, assertCurrent)),
      ...(await readProtectedFeedbackStorageUsage(
        options.stateDir,
        storageEntryOverheadBytes,
        assertCurrent,
      )),
      ...(await readProtectedAutomationResultStorageUsage(options.stateDir, assertCurrent)),
      ...(await readProtectedAutomationLifecycleStorageUsage(options.stateDir, assertCurrent)),
      ...(await runProtectedSharing(
        options.stateDir,
        "protectedSharing.storageUsage",
        storageEntryOverheadBytes,
        assertCurrent,
      )),
      ...(await runProtectedArtifacts(
        options.stateDir,
        "protectedArtifacts.usage",
        undefined,
        assertCurrent,
      )),
      ...(await readUserModelAccountGrantStorageAsync({
        context: captureProtectedStateWorkerContext(options.stateDir),
      })),
    ],
  };
}

export async function protectedStorageLimitFor(
  options: { stateDir: string; accessIssuer: string; storageLimits?: StorageLimits },
  profile: { id: string; owner: boolean },
  assertCurrent: () => void,
) {
  if (profile.owner || !options.storageLimits) {
    return null;
  }
  const custom = await readProtectedProfileStorageLimit(options.stateDir, {
    profileId: profile.id,
    issuer: options.accessIssuer,
  });
  assertCurrent();
  return custom ?? options.storageLimits.userBytes;
}
