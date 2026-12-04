import { randomUUID } from "node:crypto";
import { readDatabasePathIdentitySync } from "../../src/infra/sqlite-worker-identity.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { executeOpenClawStateWorker } from "../../src/state/openclaw-state-worker-store.js";
import {
  protectedGmailAuthorityPath,
  publishProtectedGmailAuthority,
  readProtectedGmailAuthority,
} from "../../src/state/protected-gmail-recovery-authority.js";
import { readOwnerGmailOperator } from "./gmail-operator.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import {
  captureProtectedStateWorkerContext,
  prepareProtectedSharedState,
} from "./state-worker-context.js";

/** Entry for a verified state publisher, not a command for publishing SQLite copies. */
export async function recoverProtectedGmailCredentials(
  stateDir: string,
  publishVerifiedState: (assertCurrent: () => void) => Promise<void>,
) {
  const owner = await acquireProtectedStateOwner(stateDir);
  if (!owner) {
    throw new Error("Stop the protected listener before recovering Gmail credential authority.");
  }
  try {
    const { environment, admission } = captureProtectedStateWorkerContext(stateDir);
    const databasePath = admission.databasePath;
    const filename = protectedGmailAuthorityPath(environment);
    const storageKeyPath = environment.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
    if (!storageKeyPath) {
      throw new Error("Protected Gmail recovery requires a private storage key location.");
    }
    await closeOpenClawStateDatabaseByPathAsync(databasePath);
    if ((await readOwnerGmailOperator(storageKeyPath))?.enrollOnFirstSignIn) {
      throw new Error(
        "Owner Gmail enrollment requires pin-preserving recovery before replacing state.",
      );
    }
    owner.assertCurrent();
    const generation = randomUUID();
    publishProtectedGmailAuthority(filename, { state: "recovering", generation });

    await publishVerifiedState(owner.assertCurrent);
    owner.assertCurrent();
    const before = readDatabasePathIdentitySync(databasePath);
    if (!before.key.startsWith("file:")) {
      throw new Error("Protected Gmail recovery requires an existing shared-state file.");
    }
    let head: string;
    try {
      await prepareProtectedSharedState(stateDir, owner.assertCurrent);
      const context = captureProtectedStateWorkerContext(stateDir);
      head = await executeOpenClawStateWorker(context, {
        type: "protectedGmailCredentials.inspectRecovery",
        input: generation,
      });
      context.admission.assertCurrent();
    } finally {
      await closeOpenClawStateDatabaseByPathAsync(databasePath);
    }
    owner.assertCurrent();
    const after = readDatabasePathIdentitySync(databasePath);
    const pending = readProtectedGmailAuthority(filename);
    if (
      before.key !== after.key ||
      before.birthtime !== after.birthtime ||
      pending.state !== "recovering" ||
      pending.generation !== generation
    ) {
      throw new Error("Protected Gmail shared state changed during recovery verification.");
    }
    publishProtectedGmailAuthority(filename, {
      state: "settled",
      generation,
      head,
      file: after.key,
      birthtime: after.birthtime,
    });
  } finally {
    owner.release();
  }
}
