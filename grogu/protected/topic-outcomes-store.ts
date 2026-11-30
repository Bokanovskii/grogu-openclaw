import { isDeepStrictEqual } from "node:util";
import { SqliteWorkerError } from "../../src/infra/sqlite-worker-contract.js";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
  type SqliteWorkerOperationAdmission,
} from "../../src/infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../../src/infra/sqlite-worker-operation-settlement.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type { DomainScope } from "../../src/state/openclaw-state-worker-store.types.js";
import { captureTopicOutcomeInput } from "../../src/state/protected-topic-outcomes-input.js";
import type {
  ProtectedTopicOutcomeAuthority,
  ProtectedTopicOutcomeInput,
  ProtectedTopicOutcomeLane,
  ProtectedTopicOutcomeListInput,
  ProtectedTopicOutcomeReadAuthority,
  ProtectedTopicOutcomeReceipt,
  ProtectedTopicOutcomeWriteResult,
} from "../../src/state/protected-topic-outcomes.types.js";
import { protectedAutomationStorageLeases } from "./automation-storage-leases.js";
import { storageEntryOverheadBytes } from "./capacity.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

export type {
  ProtectedTopicOutcomeAuthority,
  ProtectedTopicOutcomeInput,
  ProtectedTopicOutcomeLane,
  ProtectedTopicOutcomeListInput,
  ProtectedTopicOutcomePage,
  ProtectedTopicOutcomeReadAuthority,
  ProtectedTopicOutcomeWriteResult,
} from "../../src/state/protected-topic-outcomes.types.js";

/** Commit before retiring the producer topic. Only a created/duplicate outcome permits deletion. */
export async function writeProtectedTopicOutcome(
  stateDir: string,
  original: ProtectedTopicOutcomeInput,
  authority: ProtectedTopicOutcomeAuthority,
): Promise<ProtectedTopicOutcomeWriteResult> {
  const input = captureTopicOutcomeInput(original);
  if (input.profileId !== authority.profileId) {
    throw new Error("Protected topic outcome authority does not match its member.");
  }
  const context = captureProtectedStateWorkerContext(stateDir);
  // Storage writes share the recipient FIFO; member removal drains their publication owner.
  const lease = protectedAutomationStorageLeases.reserve([
    JSON.stringify([context.admission.databasePath, "recipient", input.profileId]),
  ]);
  if (!lease) {
    throw new Error("Protected topic outcome member could not be reserved.");
  }
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  let enrollment: ReturnType<typeof authority.enrollPublication> | undefined;
  let reservation: Awaited<ReturnType<typeof authority.reserveStorage>> | undefined;
  let receipt: ProtectedTopicOutcomeReceipt | undefined;
  const native: {
    admission?: SqliteWorkerOperationAdmission;
    retained?: RetainedWorkerTransactionAdmission;
  } = {};
  let storageSettled = false;
  let commitStarted = false;
  let writerSettled = false;
  let handedOff = false;
  const settleStorage = () => {
    if (!receipt || !reservation) {
      throw new Error("Protected topic outcome has no retained quota reservation.");
    }
    if (!storageSettled) {
      reservation.settle({ created: true, entries: receipt.write.entries });
      storageSettled = true;
    }
  };
  const releaseStorage = () => {
    if (!storageSettled) {
      reservation?.release();
    }
  };
  const handOff = () => {
    const { admission, retained } = native;
    const expected = receipt;
    if (!admission || !retained || !expected) {
      return;
    }
    authority.retainUncertainCommit({
      admission,
      retained,
      lease,
      verifyReceipt: (facts) => isDeepStrictEqual(facts, expected),
      settleStorage,
      releaseStorage,
    });
    handedOff = true;
  };
  try {
    enrollment = authority.enrollPublication();
    await lease.wait();
    await authority.revalidate();
    assertCurrent();
    const prepared = await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({
          type: "protectedAutomationResults.prepareTopicOutcome",
          input: { outcome: input, entryOverheadBytes: storageEntryOverheadBytes },
        }),
      { assertCurrent },
    );
    assertCurrent();
    if (prepared.status !== "prepared") {
      return prepared;
    }
    const write = prepared.write;
    receipt = { kind: "protected-topic-outcome-committed", write };
    const expected = structuredClone(receipt);
    const bytes = write.entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (!Number.isSafeInteger(bytes)) {
      throw new Error("Protected topic outcome quota bytes are invalid.");
    }
    reservation = await authority.reserveStorage(bytes);
    await authority.revalidate();
    assertCurrent();
    commitStarted = true;
    const result = await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({ type: "protectedAutomationResults.commitTopicOutcome", input: write }),
      {
        assertCurrent,
        createAdmission: (retained) => {
          native.retained = retained;
          const admission = createSqliteWorkerOperationAdmission((request, grant) => {
            if (
              (request.stage !== "transaction" && request.stage !== "commit") ||
              !isDeepStrictEqual(request.facts, expected.write)
            ) {
              throw new Error("Protected topic outcome requires exact write admission.");
            }
            assertCurrent();
            if (!grant()) {
              throw new Error("Protected topic outcome write admission expired.");
            }
          });
          native.admission = admission;
          observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
            if (!isDeepStrictEqual(facts, expected)) {
              throw new Error("Protected topic outcome commit receipt does not match.");
            }
            settleStorage();
          });
          return { admission, nativeLocations: [context.admission.databasePath] };
        },
      },
    ).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const { admission, retained } = native;
    if (!admission || !retained) {
      commitStarted = false;
      if (!result.ok) {
        throw result.error;
      }
      throw new Error("Protected topic outcome completed without native admission.");
    }
    const settlement = await retained.settled;
    writerSettled =
      settlement.kind !== "unknown" ||
      settlement.nativeStopped === true ||
      admission.settlement?.kind === "completed";
    if (storageSettled && writerSettled) {
      if (!result.ok) {
        throw result.error;
      }
      assertCurrent();
      return result.value;
    }
    if (
      settlement.kind === "not-entered" ||
      (settlement.kind === "completed" &&
        admission.settlement?.kind === "completed" &&
        !admission.committed)
    ) {
      releaseStorage();
      reservation = undefined;
      commitStarted = false;
      if (!result.ok) {
        throw result.error;
      }
      throw new Error("Protected topic outcome completed without a commit receipt.");
    }
    handOff();
    const error = new SqliteWorkerError(
      "Protected topic outcome requires native reconciliation",
      "outcome-unknown",
    );
    if (!result.ok) {
      error.cause = result.error;
    }
    throw error;
  } finally {
    if (!handedOff && commitStarted && (!writerSettled || !storageSettled)) {
      handOff();
    }
    if (!handedOff) {
      if (!commitStarted) {
        releaseStorage();
      }
      lease.release();
    }
    enrollment?.finish(handedOff ? "recovery-required" : "settled");
  }
}

async function read<T>(
  stateDir: string,
  authority: ProtectedTopicOutcomeReadAuthority,
  operation: (scope: DomainScope, profileId: string) => Promise<T>,
): Promise<T> {
  const context = captureProtectedStateWorkerContext(stateDir);
  const profileId = authority.profileId;
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  await authority.revalidate();
  assertCurrent();
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) => operation(scope, profileId),
    { assertCurrent },
  );
  assertCurrent();
  return result;
}

export function listProtectedTopicOutcomes(
  stateDir: string,
  input: Omit<ProtectedTopicOutcomeListInput, "profileId">,
  authority: ProtectedTopicOutcomeReadAuthority,
) {
  const captured = structuredClone(input);
  return read(stateDir, authority, (scope, profileId) =>
    scope.execute({
      type: "protectedAutomationResults.topicOutcomes",
      input: { ...captured, profileId },
    }),
  );
}

export function getProtectedTopicOutcome(
  stateDir: string,
  id: string,
  authority: ProtectedTopicOutcomeReadAuthority,
) {
  return read(stateDir, authority, (scope, profileId) =>
    scope.execute({
      type: "protectedAutomationResults.topicOutcome",
      input: { profileId, id },
    }),
  );
}

export function getProtectedTopicClosure(
  stateDir: string,
  input: { topicId: string; lane: ProtectedTopicOutcomeLane },
  authority: ProtectedTopicOutcomeReadAuthority,
) {
  const captured = structuredClone(input);
  return read(stateDir, authority, (scope, profileId) =>
    scope.execute({
      type: "protectedAutomationResults.topicClosure",
      input: { ...captured, profileId },
    }),
  );
}
