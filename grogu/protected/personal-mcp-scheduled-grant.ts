import { isDeepStrictEqual } from "node:util";
import type { ProtectedPersonalConnectionRead } from "@openclaw/gateway-protocol/protected";
import type { ProtectedScheduledPersonalReadFailure } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import type { ProtectedAutomationStorageRecord } from "../../src/state/protected-automations.js";
import type { FreshScheduledStart } from "./automation-lifecycle-store.js";
import { createPersonalMcpBroker, type PersonalMcpConnector } from "./personal-mcp.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type SyntheticPausedGrant = Readonly<{
  profileId: string;
  automationId: string;
  definitionRevision: number;
  operation: ProtectedPersonalConnectionRead;
  expiresAt: number;
  revoked: AbortSignal;
}>;

type PausedAutomationFacts = Pick<
  ProtectedAutomationStorageRecord,
  "id" | "centralOwnerProfileId" | "definitionRevision" | "enabled" | "relation"
>;

/** Matches review scope only. A matching paused definition is not an admitted occurrence. */
export function createSyntheticPausedPersonalReadPolicy(grant?: SyntheticPausedGrant) {
  const reviewed = grant && { ...grant, operation: structuredClone(grant.operation) };
  return (input: {
    profileId: string;
    automationId: string;
    automation: PausedAutomationFacts | undefined;
    operation: ProtectedPersonalConnectionRead;
    now: number;
  }): boolean => {
    const { automation, operation, now } = input;
    return (
      reviewed !== undefined &&
      automation !== undefined &&
      !reviewed.revoked.aborted &&
      Number.isSafeInteger(reviewed.expiresAt) &&
      Number.isSafeInteger(now) &&
      now >= 0 &&
      now < reviewed.expiresAt &&
      reviewed.profileId !== "" &&
      input.profileId === reviewed.profileId &&
      automation.centralOwnerProfileId === reviewed.profileId &&
      automation.relation === "owner" &&
      reviewed.automationId !== "" &&
      input.automationId === reviewed.automationId &&
      automation.id === reviewed.automationId &&
      Number.isSafeInteger(reviewed.definitionRevision) &&
      reviewed.definitionRevision > 0 &&
      automation.definitionRevision === reviewed.definitionRevision &&
      !automation.enabled &&
      reviewed.operation.connectionId !== "" &&
      operation.connectionId === reviewed.operation.connectionId &&
      reviewed.operation.tool !== "" &&
      operation.tool === reviewed.operation.tool &&
      isDeepStrictEqual(operation.arguments, reviewed.operation.arguments)
    );
  };
}

type Occurrence = FreshScheduledStart["occurrence"];
type SyntheticOccurrence = {
  occurrence: Readonly<Occurrence>;
  check(operation: ProtectedPersonalConnectionRead): Promise<boolean>;
};

type SyntheticExecution = {
  // The fixture owns one generation. Replacement must abort this generation's signal.
  connector: Omit<PersonalMcpConnector, "syntheticForeground">;
  releaseForTest: (this: void, text: string) => undefined;
};

type ScheduledPersonalReadFailureReason =
  | "needs_review"
  | "binding_mismatch"
  | "unavailable"
  | "reauthorization_required";

const scheduledPersonalReadFailureCodes = {
  needs_review: "personal_read_needs_review",
  binding_mismatch: "personal_read_needs_review",
  unavailable: "personal_read_connection_unavailable",
  reauthorization_required: "personal_read_reauthorization_required",
} as const satisfies Record<
  ScheduledPersonalReadFailureReason,
  ProtectedScheduledPersonalReadFailure
>;

/** Private host injection with no production connector registration or delivery. */
export type SyntheticScheduledPersonalRead = {
  grant: SyntheticPausedGrant;
  member: ProtectedAdmissionIdentity;
  operation: ProtectedPersonalConnectionRead;
  executionForTest?: SyntheticExecution;
  inspectFailureForTest?(
    occurrence: Readonly<Occurrence>,
  ): Promise<ScheduledPersonalReadFailureReason | undefined>;
  onOccurrence(scope: SyntheticOccurrence, completion?: Promise<"released" | "discarded">): void;
};

export function createSyntheticScheduledPersonalRead(
  stateDir: string,
  injection?: SyntheticScheduledPersonalRead,
) {
  if (!injection) {
    return undefined;
  }
  const { grant, onOccurrence, executionForTest, inspectFailureForTest } = injection;
  if (executionForTest && inspectFailureForTest) {
    throw new Error("Use only one scheduled personal read fixture.");
  }
  const member = structuredClone(injection.member);
  const operation = structuredClone(injection.operation);
  const matches = createSyntheticPausedPersonalReadPolicy(grant);
  const { automationId, expiresAt, revoked } = grant;
  const execution = executionForTest && {
    broker: createPersonalMcpBroker([executionForTest.connector]),
    release: executionForTest.releaseForTest,
  };
  let boundRevision: number | undefined;
  const retirement = new AbortController();
  let pendingPatches = 0;
  let patchGeneration = 0;
  const current = () => !revoked.aborted && Date.now() < expiresAt;
  const retire = () => retirement.abort();
  return {
    retire(profileId: string, id?: string) {
      if (profileId === member.profileId && (id === undefined || id === automationId)) {
        retire();
      }
    },
    beginPatch(profileId: string, id: string) {
      if (profileId !== member.profileId || id !== automationId) {
        return undefined;
      }
      pendingPatches++;
      const generation = ++patchGeneration;
      return {
        retire,
        finish() {
          pendingPatches--;
        },
        prepareEnable(automation: ProtectedAutomationStorageRecord, now: number) {
          if (
            retirement.signal.aborted ||
            boundRevision !== undefined ||
            pendingPatches !== 1 ||
            generation !== patchGeneration ||
            !matches({ profileId, automationId: id, automation, operation, now })
          ) {
            return undefined;
          }
          return {
            review: { pausedUpdatedAt: automation.updatedAt, member },
            bind(committed: ProtectedAutomationStorageRecord) {
              if (
                !retirement.signal.aborted &&
                generation === patchGeneration &&
                current() &&
                committed.enabled
              ) {
                boundRevision = committed.definitionRevision;
              }
            },
          };
        },
      };
    },
    // Called only inside the lifecycle store's settled fresh-start branch, never from history.
    start(
      { occurrence }: FreshScheduledStart,
      live: { member: ProtectedAdmissionIdentity; assertCurrent(): void; signal: AbortSignal },
    ) {
      if (
        retirement.signal.aborted ||
        boundRevision === undefined ||
        !current() ||
        live.signal.aborted ||
        !isDeepStrictEqual(member, live.member) ||
        occurrence.profileId !== member.profileId ||
        occurrence.automationId !== automationId ||
        occurrence.definitionRevision !== boundRevision
      ) {
        return undefined;
      }
      const captured = Object.freeze({ ...occurrence });
      const context = captureProtectedStateWorkerContext(stateDir);
      const occurrenceCurrent = async () => {
        live.assertCurrent();
        const allowed = await runOpenClawStateWorkerOperation(
          context,
          (worker) =>
            worker.execute({
              type: "protectedAutomationLifecycle.scheduledOccurrenceCurrent",
              input: { occurrence: captured, member },
            }),
          { assertCurrent: live.assertCurrent, signal: live.signal },
        );
        live.assertCurrent();
        return allowed;
      };
      const currentAt = (generation: number) =>
        !pendingPatches &&
        generation === patchGeneration &&
        !retirement.signal.aborted &&
        current() &&
        !live.signal.aborted;
      const scope: SyntheticOccurrence = {
        occurrence: captured,
        async check(requested) {
          const generation = patchGeneration;
          if (!currentAt(generation) || !isDeepStrictEqual(requested, operation)) {
            return false;
          }
          return (await occurrenceCurrent()) && currentAt(generation);
        },
      };
      // The settled fresh-start branch reaches this once per occurrence. A worker
      // read is only a snapshot; readForRun also fences the actual side effects.
      const generation = patchGeneration;
      const unavailable = () => new Error("The scheduled personal read is no longer available.");
      const completion = execution?.broker
        .readForRun(
          {
            profileId: captured.profileId,
            signal: AbortSignal.any([live.signal, revoked, retirement.signal]),
            assertCurrent() {
              if (!currentAt(generation)) {
                throw unavailable();
              }
              live.assertCurrent();
            },
            async revalidate() {
              if (!(await scope.check(operation))) {
                throw unavailable();
              }
            },
          },
          operation,
          execution.release,
        )
        .then(
          () => "released" as const,
          () => "discarded" as const,
        );
      onOccurrence(scope, completion);
      if (!inspectFailureForTest) {
        return undefined;
      }
      // The occurrence and the synthetic fixture lifetime are separate from the durable grant.
      const occurrenceStillLive = () =>
        !pendingPatches &&
        generation === patchGeneration &&
        !retirement.signal.aborted &&
        !live.signal.aborted;
      return async () => {
        if (!occurrenceStillLive() || !(await occurrenceCurrent()) || !occurrenceStillLive()) {
          return undefined;
        }
        const failure = await inspectFailureForTest(captured);
        if (failure === undefined || !occurrenceStillLive()) {
          return undefined;
        }
        if (!Object.hasOwn(scheduledPersonalReadFailureCodes, failure)) {
          throw new Error("Invalid scheduled personal read failure.");
        }
        if (!(await occurrenceCurrent()) || !occurrenceStillLive()) {
          return undefined;
        }
        return {
          code: scheduledPersonalReadFailureCodes[failure],
          assertCurrent() {
            if (!occurrenceStillLive()) {
              throw unavailable();
            }
            live.assertCurrent();
          },
        };
      };
    },
  };
}

export type SyntheticScheduledPersonalReadOwner = NonNullable<
  ReturnType<typeof createSyntheticScheduledPersonalRead>
>;
