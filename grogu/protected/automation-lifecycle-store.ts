import { isDeepStrictEqual } from "node:util";
import type { ProtectedScheduledPersonalReadFailure } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import type { ProtectedMessage } from "../../packages/gateway-protocol/src/protected.js";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { SqliteWorkerError } from "../../src/infra/sqlite-worker-contract.js";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
  type SqliteWorkerOperationAdmission,
} from "../../src/infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../../src/infra/sqlite-worker-operation-settlement.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import type {
  ProtectedAutomationLifecycleAuthority,
  ProtectedAutomationLifecycleCommand,
  ProtectedAutomationLifecycleReceipt,
  ProtectedAutomationLifecycleWrite,
  ProtectedAutomationLifecycleAccess,
  ProtectedAutomationLifecycleOwnerAuthority,
} from "../../src/state/protected-automation-lifecycle.types.js";
import {
  protectedAutomationStorageLeaseKeys,
  protectedAutomationStorageLeases,
} from "./automation-storage-leases.js";
import { storageEntryOverheadBytes } from "./capacity.js";
import { ProtectedError } from "./errors.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

export type {
  ProtectedAutomationLifecycleAuthority,
  ProtectedAutomationLifecycleCommand,
  ProtectedAutomationLifecycleRun,
  ProtectedAutomationLifecycleUncertainCommit,
  ProtectedAutomationLifecycleOwnerAuthority,
  ProtectedAutomationOwnerInboxEntry,
} from "../../src/state/protected-automation-lifecycle.types.js";

type ScheduledOccurrenceAuthority = {
  member: ProtectedAdmissionIdentity;
  signal: AbortSignal;
  assertCurrent(): void;
};
export type ScheduledReadStartOwner = {
  start(
    start: FreshScheduledStart,
    live: ScheduledOccurrenceAuthority,
  ):
    | (() => Promise<
        | { code: ProtectedScheduledPersonalReadFailure; assertCurrent(): void }
        | "private-consumed"
        | undefined
      >)
    | undefined;
};
type LifecycleOptions = {
  beforeRemove?(): Promise<void>;
  observeCommit?(): void;
  startSignal?: AbortSignal;
  scheduledRead?: ScheduledOccurrenceAuthority & { owner: ScheduledReadStartOwner };
};

const freshScheduledStart: unique symbol = Symbol("fresh scheduled automation start");
const issuedScheduledStarts = new WeakSet<FreshScheduledStart>();
export type FreshScheduledStart = {
  [freshScheduledStart]: true;
  occurrence: NonNullable<ProtectedAutomationLifecycleWrite["scheduledStart"]>;
};

export function bindFreshScheduledOccurrence(
  stateDir: string,
  start: FreshScheduledStart,
  live: ScheduledOccurrenceAuthority,
) {
  if (!issuedScheduledStarts.has(start)) {
    throw new Error("A settled fresh scheduled start is required.");
  }
  const occurrence = Object.freeze({ ...start.occurrence });
  const member = structuredClone(live.member);
  const context = captureProtectedStateWorkerContext(stateDir);
  return {
    occurrence,
    async isCurrent() {
      live.assertCurrent();
      const allowed = await runOpenClawStateWorkerOperation(
        context,
        (worker) =>
          worker.execute({
            type: "protectedAutomationLifecycle.scheduledOccurrenceCurrent",
            input: { occurrence, member },
          }),
        { assertCurrent: live.assertCurrent, signal: live.signal },
      );
      live.assertCurrent();
      return allowed;
    },
  };
}

/** Caller owns current member authority, admission closure and uncertain native-write recovery. */
export async function writeProtectedAutomationLifecycle(
  stateDir: string,
  original: ProtectedAutomationLifecycleCommand,
  authority: ProtectedAutomationLifecycleAuthority,
  options?: LifecycleOptions,
) {
  const result = await writeLifecycle(
    stateDir,
    original,
    authority,
    { kind: "member" },
    undefined,
    options,
  );
  if (
    (result.status === "how-to-check-reprepare" || result.status === "how-to-check-storage-full") &&
    original.kind === "finish" &&
    original.outcome.status === "succeeded"
  ) {
    const { howToCheck: _howToCheck, ...outcome } = original.outcome;
    const settled = await writeLifecycle(
      stateDir,
      { ...original, outcome },
      authority,
      { kind: "member" },
      undefined,
      options,
    );
    return settled.status === "committed"
      ? { ...settled, howToCheckSkipped: result.reason }
      : settled;
  }
  return result;
}

export async function writeProtectedAutomationLifecycleForOwner(
  stateDir: string,
  command: ProtectedAutomationLifecycleCommand,
  authority: ProtectedAutomationLifecycleOwnerAuthority,
) {
  const captured = structuredClone(command);
  return writeLifecycle(
    stateDir,
    captured,
    authority,
    { kind: "owner", ...structuredClone(authority.operator) },
    () => {
      authority.assertOwnerCurrent();
      if (
        captured.kind === "finish" ||
        captured.kind === "recover-private-interrupted" ||
        captured.kind === "delete"
      ) {
        authority.assertRunStopped(captured.automationId);
      }
    },
  );
}

async function writeLifecycle(
  stateDir: string,
  original: ProtectedAutomationLifecycleCommand,
  authority: ProtectedAutomationLifecycleAuthority,
  access: ProtectedAutomationLifecycleAccess,
  assertOwnerCurrent?: () => void,
  options?: LifecycleOptions,
) {
  const command = structuredClone(original);
  const startSignal = command.kind === "start" ? options?.startSignal : undefined;
  if (command.profileId !== authority.profileId) {
    throw new Error("Protected automation lifecycle authority does not match its owner.");
  }
  const context = captureProtectedStateWorkerContext(stateDir);
  const lease = protectedAutomationStorageLeases.reserve(
    protectedAutomationStorageLeaseKeys(
      context.admission.databasePath,
      command.automationId,
      command.profileId,
    ),
  );
  if (!lease) {
    throw new Error("Protected automation lifecycle identity could not be reserved.");
  }
  let enrollment: ReturnType<typeof authority.enrollPublication> | undefined;
  let reservation: Awaited<ReturnType<typeof authority.reserveStorage>> | undefined;
  let methodReservation: { settle(): void; release(): void } | undefined;
  let batch:
    | {
        change: NonNullable<ProtectedAutomationLifecycleWrite["replacement"]>;
        reservation: Awaited<ReturnType<typeof authority.reserveBatchReplacement>>;
      }
    | undefined;
  let replacement:
    | {
        previous: ProtectedAutomationLifecycleWrite["entries"][number];
        current: ProtectedAutomationLifecycleWrite["entries"][number];
        reservation: Awaited<ReturnType<typeof authority.reserveReplacement>>;
      }
    | undefined;
  // Each follower owns and pays for its own receipt, so each reserves against its own quota.
  const recipients: { reservation: { settle(): void; release(): void }; done: boolean }[] = [];
  const nativeState: {
    admission?: SqliteWorkerOperationAdmission;
    retained?: RetainedWorkerTransactionAdmission;
  } = {};
  let write: ProtectedAutomationLifecycleWrite | undefined;
  let expectedReceipt: ProtectedAutomationLifecycleReceipt | undefined;
  let reservationSettled = false;
  let storageSettled = false;
  let commitStarted = false;
  let writerSettled = false;
  let handedOff = false;
  const assertCurrent = () => {
    startSignal?.throwIfAborted();
    context.admission.assertCurrent();
    authority.assertCurrent();
    assertOwnerCurrent?.();
  };
  const settleStorage = () => {
    const owned = write?.entries.filter((entry) => entry.profileId === command.profileId) ?? [];
    if (!write || (owned.length > 0 && !reservation && !replacement && !batch)) {
      throw new Error("Protected automation lifecycle has no storage reservation.");
    }
    if (!reservationSettled) {
      if (batch) {
        batch.reservation.settle(batch.change.current);
      } else if (replacement) {
        replacement.reservation.settle(replacement.current);
      } else {
        reservation?.settle({ created: owned.length > 0, entries: owned });
      }
      for (const recipient of recipients) {
        if (!recipient.done) {
          recipient.done = true;
          recipient.reservation.settle();
        }
      }
      methodReservation?.settle();
      reservationSettled = true;
    }
    if (!storageSettled) {
      // Retirement is idempotent in the capacity owner, including callback failures and rescans.
      authority.retireStorage(write.retired);
      if (write.retiredDefinition) {
        if (!authority.retireDefinition) {
          throw new Error("Protected automation deletion requires definition retirement.");
        }
        authority.retireDefinition(write.retiredDefinition);
      }
      storageSettled = true;
    }
  };
  const releaseStorage = () => {
    if (!reservationSettled) {
      if (batch) {
        batch.reservation.release(batch.change.previous);
      } else if (replacement) {
        replacement.reservation.release(replacement.previous);
      } else {
        reservation?.release();
      }
      methodReservation?.release();
    }
    for (const recipient of recipients) {
      if (!recipient.done) {
        recipient.done = true;
        recipient.reservation.release();
      }
    }
  };
  const handOff = () => {
    const { admission, retained } = nativeState;
    if (!expectedReceipt || !admission || !retained) {
      return false;
    }
    authority.retainUncertainCommit({
      expectedReceipt,
      admission,
      retained,
      lease,
      storageSettlementAcknowledged: storageSettled,
      settleStorage,
      releaseStorage,
    });
    handedOff = true;
    return true;
  };
  try {
    if (command.kind === "remove" && !authority.retireDefinition) {
      throw new Error("Protected automation deletion requires definition retirement.");
    }
    enrollment = authority.enrollPublication();
    await lease.wait(startSignal);
    startSignal?.throwIfAborted();
    await racePromiseWithAbortSignal(() => authority.revalidate(), startSignal);
    assertCurrent();
    // A follower that cannot take its receipt is left out; it never blocks the owner or others.
    const skipped: string[] = [];
    for (;;) {
      const planned =
        command.kind === "deliver" && skipped.length
          ? { ...command, skipRecipients: [...skipped] }
          : command;
      const prepared = await racePromiseWithAbortSignal(
        () =>
          runOpenClawStateWorkerOperation(
            context,
            (scope) =>
              scope.execute({
                type: "protectedAutomationLifecycle.prepare",
                input: { command: planned, access, entryOverheadBytes: storageEntryOverheadBytes },
              }),
            { assertCurrent, signal: startSignal },
          ),
        startSignal,
      );
      assertCurrent();
      if (prepared.status !== "prepared") {
        return prepared;
      }
      write = prepared.write;
      let refused: string | undefined;
      for (const entry of write.entries) {
        if (entry.profileId === command.profileId) {
          continue;
        }
        const previous = write.retired.find(
          (retired) =>
            retired.profileId === entry.profileId &&
            retired.id.split(":")[0] === entry.id.split(":")[0],
        );
        const held = await authority.reserveRecipient(entry.profileId, {
          previous,
          current: entry,
        });
        if (!held) {
          refused = entry.profileId;
          break;
        }
        recipients.push({ reservation: held, done: false });
      }
      if (!refused) {
        break;
      }
      for (const recipient of recipients.splice(0)) {
        recipient.reservation.release();
      }
      skipped.push(refused);
    }
    const owned = write.entries.filter((entry) => entry.profileId === command.profileId);
    const bytes = owned.reduce((sum, entry) => sum + entry.bytes, 0);
    if (!Number.isSafeInteger(bytes)) {
      throw new Error("Protected automation lifecycle allocation is invalid.");
    }
    const [current] = owned;
    const previous =
      current && owned.length === 1
        ? write.retired.find(
            (entry) =>
              entry.profileId === current.profileId &&
              entry.id.split(":")[0] === current.id.split(":")[0],
          )
        : undefined;
    if (write.replacement) {
      batch = {
        change: write.replacement,
        reservation: await authority.reserveBatchReplacement(write.replacement),
      };
    } else if (previous && current) {
      replacement = {
        previous,
        current,
        reservation: await authority.reserveReplacement({ previous, current }),
      };
    } else if (bytes > 0) {
      reservation = await authority.reserveStorage(bytes);
    }
    if (write.howToCheckStorage) {
      if (!authority.reserveHowToCheck) {
        throw new Error("How to check requires storage admission.");
      }
      try {
        methodReservation = await authority.reserveHowToCheck(write.howToCheckStorage);
      } catch (error) {
        if (
          error instanceof ProtectedError &&
          (error.code === "quota_exceeded" || error.code === "storage_full")
        ) {
          return {
            status: "how-to-check-storage-full" as const,
            reason:
              error.code === "quota_exceeded"
                ? ("how_to_check_quota_exceeded" as const)
                : ("how_to_check_storage_full" as const),
          };
        }
        throw error;
      }
    }
    await racePromiseWithAbortSignal(() => authority.revalidate(), startSignal);
    assertCurrent();
    if (command.kind === "remove" && options?.beforeRemove) {
      // Native preparation rejects stale, foreign, bound or busy definitions before chat cleanup.
      // The held lifecycle lease prevents runs and definition edits throughout cleanup and removal.
      await options.beforeRemove();
      await authority.revalidate();
      assertCurrent();
    }
    const facts = write;
    expectedReceipt = { kind: "protected-automation-lifecycle-committed", write };
    const receipt = expectedReceipt;
    commitStarted = true;
    // The worker cancels a queued request but retains a dispatched write until settlement.
    const outcome = await runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute({ type: "protectedAutomationLifecycle.commit", input: facts }),
      {
        assertCurrent,
        signal: startSignal,
        createAdmission: (operation) => {
          nativeState.retained = operation;
          const admission = createSqliteWorkerOperationAdmission((request, grant) => {
            if (
              (request.stage !== "transaction" && request.stage !== "commit") ||
              !isDeepStrictEqual(request.facts, facts)
            ) {
              throw new Error("Protected automation lifecycle requires exact write admission.");
            }
            assertCurrent();
            if (!grant()) {
              throw new Error("Protected automation lifecycle write admission was not granted.");
            }
          });
          nativeState.admission = admission;
          observeSqliteWorkerCommittedFacts(admission, ({ facts: observed }) => {
            if (!isDeepStrictEqual(observed, receipt)) {
              throw new Error("Protected automation lifecycle commit receipt does not match.");
            }
            options?.observeCommit?.();
            settleStorage();
          });
          return { admission, nativeLocations: [context.admission.databasePath] };
        },
      },
    ).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const { admission, retained } = nativeState;
    if (!admission || !retained) {
      commitStarted = false;
      if (!outcome.ok) {
        throw outcome.error;
      }
      throw new Error("Protected automation lifecycle completed without native admission.");
    }
    const native = await retained.settled;
    writerSettled =
      native.kind !== "unknown" ||
      native.nativeStopped === true ||
      admission.settlement?.kind === "completed";
    if (storageSettled && writerSettled) {
      if (!outcome.ok) {
        throw outcome.error;
      }
      assertCurrent();
      // The exact native receipt matched this plan. This is commit evidence, not live authority.
      if (outcome.value.status !== "committed") {
        return outcome.value;
      }
      const methodOutcome: { howToCheckSkipped?: "how_to_check_revision_changed" } =
        command.kind === "finish" &&
        command.outcome.status === "succeeded" &&
        command.outcome.howToCheck &&
        !receipt.write.howToCheckStorage
          ? { howToCheckSkipped: "how_to_check_revision_changed" }
          : {};
      if (receipt.write.scheduledStart) {
        const scheduledRead = options?.scheduledRead;
        const freshStart = Object.freeze<FreshScheduledStart>({
          [freshScheduledStart]: true,
          occurrence: Object.freeze({ ...receipt.write.scheduledStart }),
        });
        issuedScheduledStarts.add(freshStart);
        const runScheduledRead =
          scheduledRead && !scheduledRead.signal.aborted
            ? scheduledRead.owner.start(freshStart, {
                member: scheduledRead.member,
                signal: scheduledRead.signal,
                assertCurrent: () => {
                  assertCurrent();
                  scheduledRead.assertCurrent();
                },
              })
            : undefined;
        return {
          ...outcome.value,
          ...methodOutcome,
          scheduledStart: receipt.write.scheduledStart,
          ...(runScheduledRead ? { runScheduledRead } : {}),
        };
      }
      return { ...outcome.value, ...methodOutcome };
    }
    if (
      native.kind === "not-entered" ||
      (native.kind === "completed" &&
        admission.settlement?.kind === "completed" &&
        !admission.committed)
    ) {
      releaseStorage();
      reservation = undefined;
      methodReservation = undefined;
      replacement = undefined;
      batch = undefined;
      commitStarted = false;
      if (!outcome.ok) {
        throw outcome.error;
      }
      if (
        (command.kind === "remove" && outcome.value.status !== "committed") ||
        (command.kind === "queue" && outcome.value.status === "definition-changed") ||
        outcome.value.status === "how-to-check-reprepare"
      ) {
        return outcome.value;
      }
      throw new Error("Protected automation lifecycle completed without a commit receipt.");
    }
    handOff();
    const error = new SqliteWorkerError(
      "Protected automation lifecycle requires native reconciliation",
      "outcome-unknown",
    );
    if (!outcome.ok) {
      error.cause = outcome.error;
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

type ReadAuthority = Pick<
  ProtectedAutomationLifecycleAuthority,
  "profileId" | "revalidate" | "assertCurrent"
>;

export async function listProtectedAutomationLifecycleRuns(
  stateDir: string,
  automationId: string,
  authority: ReadAuthority,
  runId?: string,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const profileId = authority.profileId;
  await authority.revalidate();
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.runs",
        input: { profileId, automationId, runId },
      }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        authority.assertCurrent();
      },
    },
  );
  authority.assertCurrent();
  return result;
}

export async function listProtectedAutomationOwnerInbox(
  stateDir: string,
  authority: ReadAuthority,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const profileId = authority.profileId;
  await authority.revalidate();
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedAutomationLifecycle.inbox", input: { profileId } }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        authority.assertCurrent();
      },
    },
  );
  authority.assertCurrent();
  return result;
}

export async function readProtectedAutomationPushPending(
  stateDir: string,
  authority: ReadAuthority,
  input: { automationId: string; claim: string; runIds: string[] },
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  await authority.revalidate();
  return runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.pushPending",
        input: { ...input, profileId: authority.profileId },
      }),
    { assertCurrent },
  );
}

export async function updateProtectedAutomationPushDelivery(
  stateDir: string,
  authority: ReadAuthority,
  input: { automationId: string; profileId: string; runId: string; previous: string; next: string },
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  await authority.revalidate();
  return runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.updatePushDelivery",
        input: { ...input, ownerProfileId: authority.profileId },
      }),
    {
      assertCurrent,
      createAdmission: () => ({
        nativeLocations: [context.admission.databasePath],
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          if (request.stage !== "transaction" && request.stage !== "commit") {
            throw new Error("Automation push write admission is invalid.");
          }
          assertCurrent();
          if (!grant()) {
            throw new Error("Automation push write admission expired.");
          }
        }),
      }),
    },
  );
}

export async function listProtectedMainPosts(
  stateDir: string,
  authority: ReadAuthority,
  input: {
    chatId: string;
    postId?: string;
    sequences?: readonly number[];
    resultId?: string;
    resultIds?: readonly string[];
    automationId?: string;
    after?: number;
    before?: number;
    limit: number;
  },
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  await authority.revalidate();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  const posts = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.conversationPosts",
        input: { ...input, profileId: authority.profileId },
      }),
    { assertCurrent },
  );
  assertCurrent();
  return posts;
}

export async function listProtectedConversationPostSequences(
  stateDir: string,
  authority: ReadAuthority,
  chatIds: readonly string[],
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  await authority.revalidate();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  const rows = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.conversationPostSequences",
        input: { profileId: authority.profileId, chatIds },
      }),
    { assertCurrent },
  );
  assertCurrent();
  return rows;
}

export async function listProtectedMainPostHistory(
  stateDir: string,
  authority: ReadAuthority,
  chatId: string,
  resultId?: string,
) {
  const pageSize = 200;
  const posts: Awaited<ReturnType<typeof listProtectedMainPosts>> = [];
  let before: number | undefined;
  for (;;) {
    const page = await listProtectedMainPosts(stateDir, authority, {
      chatId,
      resultId,
      before,
      limit: pageSize,
    });
    posts.push(...page);
    if (page.length < pageSize) {
      return posts.toReversed();
    }
    before = page.at(-1)?.sequence;
  }
}

export async function publishProtectedMainPost(
  stateDir: string,
  authority: ProtectedAutomationLifecycleAuthority,
  input: {
    chatId: string;
    lifecycleRevision: string;
    message: ProtectedMessage;
    now: number;
    researchReplay?: (
      savedAlert: NonNullable<ProtectedMessage["automationAlert"]>,
      savedText: string,
    ) => { text: string; allowTopicMove?: boolean };
  },
) {
  const { chatId, lifecycleRevision, message, now } = input;
  const alert = message.automationAlert;
  if (!alert) {
    throw new Error("A Main automation publication requires its alert identity.");
  }
  const context = captureProtectedStateWorkerContext(stateDir);
  await authority.revalidate();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  const sealed = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.sealAutomationPost",
        input: { profileId: authority.profileId, chatId, message },
      }),
    { assertCurrent },
  );
  assertCurrent();
  const result = await writeProtectedAutomationLifecycle(
    stateDir,
    {
      kind: "publish-automation-post",
      profileId: authority.profileId,
      automationId: alert.automationId,
      runId: alert.runId,
      resultId: alert.resultId,
      chatId,
      lifecycleRevision,
      postId: message.id,
      ciphertext: sealed.ciphertext,
      now,
    },
    authority,
  );
  if (result.status !== "committed" && result.status !== "unchanged") {
    return { status: result.status };
  }
  const [post] = await listProtectedMainPosts(stateDir, authority, {
    chatId,
    postId: message.id,
    limit: 1,
  });
  const savedAlert = post?.message.automationAlert;
  // Render the same finding using the saved heading when the current title changed.
  const replay =
    input.researchReplay && result.status === "unchanged" && post && savedAlert
      ? input.researchReplay(savedAlert, post.message.text)
      : undefined;
  const comparable = (candidate: ProtectedMessage) => {
    if (!replay || !candidate.automationAlert) {
      return candidate;
    }
    // The native replay already verified the destination generation and result.
    // A completed topic's display fields may no longer be available.
    const {
      topicTitle: _title,
      topicShortTitle: _short,
      ...automationAlert
    } = candidate.automationAlert;
    return { ...candidate, automationAlert };
  };
  const expected = replay
    ? {
        ...sealed.message,
        text: replay.text,
        ...(replay.allowTopicMove &&
          savedAlert?.topicId &&
          sealed.message.automationAlert?.topicId && {
            automationAlert: { ...sealed.message.automationAlert, topicId: savedAlert.topicId },
          }),
      }
    : sealed.message;
  if (!post || !isDeepStrictEqual(comparable(post.message), comparable(expected))) {
    throw new Error("The committed Main post does not match its publication request.");
  }
  return { status: "published" as const, post };
}

export async function markProtectedAutomationInboxRead(
  stateDir: string,
  runIds: string[],
  authority: ReadAuthority,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const assertCurrent = () => {
    context.admission.assertCurrent();
    authority.assertCurrent();
  };
  await authority.revalidate();
  const receipt = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.markInboxRead",
        input: { profileId: authority.profileId, runIds, now: Date.now() },
      }),
    {
      assertCurrent,
      createAdmission: () => ({
        nativeLocations: [context.admission.databasePath],
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          if (request.stage !== "transaction" && request.stage !== "commit") {
            throw new Error("Automation inbox read write admission is invalid.");
          }
          assertCurrent();
          if (!grant()) {
            throw new Error("Automation inbox read write admission expired.");
          }
        }),
      }),
    },
  );
  await authority.revalidate();
  return receipt;
}

export async function readProtectedAutomationLastScheduledAttempt(
  stateDir: string,
  automationId: string,
  authority: ReadAuthority,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const profileId = authority.profileId;
  await authority.revalidate();
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.lastScheduledAttempt",
        input: { profileId, automationId },
      }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        authority.assertCurrent();
      },
    },
  );
  authority.assertCurrent();
  return result;
}

export async function readProtectedAutomationRunState(
  stateDir: string,
  automationId: string,
  authority: ReadAuthority,
  signal?: AbortSignal,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const profileId = authority.profileId;
  await authority.revalidate();
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.runState",
        input: { profileId, automationId },
      }),
    {
      assertCurrent: () => {
        signal?.throwIfAborted();
        context.admission.assertCurrent();
        authority.assertCurrent();
      },
      signal,
    },
  );
  authority.assertCurrent();
  return result;
}

export async function canReadProtectedIsolatedAutomationRunChat(
  stateDir: string,
  input: {
    action: "list" | "history" | "send" | "status" | "search";
    automationId: string;
    currentChatId: string;
    targetChatId: string;
  },
  authority: ReadAuthority,
) {
  if (
    (input.action !== "list" && input.action !== "history") ||
    input.currentChatId === input.targetChatId
  ) {
    return false;
  }
  const context = captureProtectedStateWorkerContext(stateDir);
  const originInput = {
    profileId: authority.profileId,
    automationId: input.automationId,
    chatId: input.targetChatId,
  };
  await authority.revalidate();
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({ type: "protectedAutomationLifecycle.isolatedRunChat", input: originInput }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        authority.assertCurrent();
      },
    },
  );
  authority.assertCurrent();
  return result;
}

export async function readProtectedAutomationLifecycleStorageUsage(
  stateDir: string,
  assertCurrent: () => void,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  return runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({ type: "protectedAutomationLifecycle.storageUsage", input: undefined }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        assertCurrent();
      },
    },
  );
}

export async function readProtectedAutomationUsage(
  stateDir: string,
  input: { profileId?: string; cursor?: string },
  assertCurrent: () => void,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedAutomationLifecycle.usage", input }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        assertCurrent();
      },
    },
  );
}

export function readProtectedAutomationCountsByProfile(
  stateDir: string,
  assertCurrent: () => void,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  return runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({ type: "protectedAutomationLifecycle.countsByProfile", input: undefined }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        assertCurrent();
      },
    },
  );
}

/** Startup/removal control sees only the active run reference, never a transcript or result text. */
export async function readProtectedAutomationInterruptedRunForOwner(
  stateDir: string,
  automationId: string,
  authority: ProtectedAutomationLifecycleOwnerAuthority,
) {
  const context = captureProtectedStateWorkerContext(stateDir);
  const input = {
    profileId: authority.profileId,
    automationId,
    access: { kind: "owner" as const, ...structuredClone(authority.operator) },
  };
  await authority.revalidate();
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedAutomationLifecycle.interruptedRun", input }),
    {
      assertCurrent: () => {
        context.admission.assertCurrent();
        authority.assertCurrent();
        authority.assertOwnerCurrent();
      },
    },
  );
  authority.assertCurrent();
  authority.assertOwnerCurrent();
  return result;
}

export function settleProtectedAutomationInterruptedRunForOwner(
  stateDir: string,
  automationId: string,
  run: NonNullable<Awaited<ReturnType<typeof readProtectedAutomationInterruptedRunForOwner>>>,
  authority: ProtectedAutomationLifecycleOwnerAuthority,
) {
  const identity = {
    automationId,
    profileId: authority.profileId,
    runId: run.runId,
    now: Date.now(),
  };
  if (run.kind !== undefined) {
    if (
      run.kind !== "private" ||
      typeof run.definitionRevision !== "number" ||
      typeof run.scheduledAtMs !== "number"
    ) {
      throw new Error("Protected scheduled custody awaits native reconciliation.");
    }
    return writeProtectedAutomationLifecycleForOwner(
      stateDir,
      {
        ...identity,
        kind: "recover-private-interrupted",
        definitionRevision: run.definitionRevision,
        scheduledAtMs: run.scheduledAtMs,
      },
      authority,
    );
  }
  return writeProtectedAutomationLifecycleForOwner(
    stateDir,
    { ...identity, kind: "finish", outcome: { status: "failed", errorCode: "interrupted" } },
    authority,
  );
}
