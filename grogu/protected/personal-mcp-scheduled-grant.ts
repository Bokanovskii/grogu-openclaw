import { isDeepStrictEqual } from "node:util";
import type { ProtectedPersonalConnectionRead } from "@openclaw/gateway-protocol/protected";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import type { ProtectedAutomationStorageRecord } from "../../src/state/protected-automations.js";
import type { FreshScheduledStart } from "./automation-lifecycle-store.js";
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

/** Private host injection; neither a connector registry nor a provider dispatch surface. */
export type SyntheticScheduledPersonalRead = {
  grant: SyntheticPausedGrant;
  member: ProtectedAdmissionIdentity;
  operation: ProtectedPersonalConnectionRead;
  onOccurrence(scope: SyntheticOccurrence): void;
};

export function createSyntheticScheduledPersonalRead(
  stateDir: string,
  injection?: SyntheticScheduledPersonalRead,
) {
  if (!injection) {
    return undefined;
  }
  const { grant, onOccurrence } = injection;
  const member = structuredClone(injection.member);
  const operation = structuredClone(injection.operation);
  const matches = createSyntheticPausedPersonalReadPolicy(grant);
  const { automationId, expiresAt, revoked } = grant;
  let boundRevision: number | undefined;
  let retired = false;
  let pendingPatches = 0;
  let patchGeneration = 0;
  const current = () => !revoked.aborted && Date.now() < expiresAt;
  const retire = () => {
    retired = true;
  };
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
            retired ||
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
              if (!retired && generation === patchGeneration && current() && committed.enabled) {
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
        retired ||
        boundRevision === undefined ||
        !current() ||
        live.signal.aborted ||
        !isDeepStrictEqual(member, live.member) ||
        occurrence.profileId !== member.profileId ||
        occurrence.automationId !== automationId ||
        occurrence.definitionRevision !== boundRevision
      ) {
        return;
      }
      const captured = Object.freeze({ ...occurrence });
      const context = captureProtectedStateWorkerContext(stateDir);
      onOccurrence({
        occurrence: captured,
        async check(requested) {
          if (
            pendingPatches ||
            retired ||
            !current() ||
            live.signal.aborted ||
            !isDeepStrictEqual(requested, operation)
          ) {
            return false;
          }
          const generation = patchGeneration;
          live.assertCurrent();
          const allowed = await runOpenClawStateWorkerOperation(
            context,
            (scope) =>
              scope.execute({
                type: "protectedAutomationLifecycle.scheduledOccurrenceCurrent",
                input: { occurrence: captured, member },
              }),
            { assertCurrent: live.assertCurrent },
          );
          live.assertCurrent();
          return (
            allowed &&
            !retired &&
            generation === patchGeneration &&
            current() &&
            !live.signal.aborted
          );
        },
      });
    },
  };
}

export type SyntheticScheduledPersonalReadOwner = NonNullable<
  ReturnType<typeof createSyntheticScheduledPersonalRead>
>;
