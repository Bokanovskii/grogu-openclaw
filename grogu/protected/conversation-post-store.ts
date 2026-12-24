import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../src/infra/sqlite-worker-contract.js";
import { createSqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type { ProtectedAutomationLifecycleWorkerOperations } from "../../src/state/protected-automation-lifecycle.worker.js";
import { storageEntryOverheadBytes } from "./capacity.js";
import type { StorageAdmission } from "./capacity.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type PostWrite =
  ProtectedAutomationLifecycleWorkerOperations["protectedAutomationLifecycle.writeChatPost"]["input"];

function admitPostWrite(stateDir: string, assertCurrent: () => void) {
  const context = captureProtectedStateWorkerContext(stateDir);
  return {
    context,
    guard: {
      assertCurrent,
      createAdmission: () => ({
        nativeLocations: [context.admission.databasePath],
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          if (request.stage !== "transaction" && request.stage !== "commit") {
            throw new Error("Conversation post received an invalid write admission request.");
          }
          context.admission.assertCurrent();
          assertCurrent();
          if (!grant()) {
            throw new Error("Conversation post write admission expired.");
          }
        }),
      }),
    },
  };
}

export async function publishProtectedChatPost(
  stateDir: string,
  input: Pick<PostWrite, "source" | "target" | "postedAt"> & { message: ProtectedMessage },
  assertCurrent: () => void,
  storage: Pick<StorageAdmission, "reserveStoredData">,
) {
  const { context, guard } = admitPostWrite(stateDir, assertCurrent);
  const { source, target, postedAt, message } = input;
  const ciphertext = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.sealChatPost",
        input: { profileId: target.profileId, chatId: target.chatId, message },
      }),
    { assertCurrent },
  );
  assertCurrent();
  const reservation = storage.reserveStoredData(
    storageEntryOverheadBytes + Buffer.byteLength(ciphertext),
  );
  try {
    const result = await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({
          type: "protectedAutomationLifecycle.writeChatPost",
          input: {
            source,
            target,
            postId: message.id,
            ciphertext,
            postedAt,
            overheadBytes: storageEntryOverheadBytes,
          },
        }),
      guard,
    );
    reservation.settle({
      created: result.status === "posted",
      entries: result.status === "posted" ? [result.entry] : [],
    });
    return result;
  } catch (error) {
    if (!hasSqliteWorkerOutcomeUnknown(error)) {
      reservation.release();
    }
    throw error;
  }
}

export function retireProtectedChatPosts(
  stateDir: string,
  profileId: string,
  chatId: string,
  assertCurrent: () => void,
) {
  const { context, guard } = admitPostWrite(stateDir, assertCurrent);
  return runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.retireChatPosts",
        input: { profileId, chatId },
      }),
    guard,
  );
}
