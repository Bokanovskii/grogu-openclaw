import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
} from "../infra/sqlite-worker-operation-admission.js";
import type {
  SqliteWorkerAdmissionFactory,
  SqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../infra/sqlite-worker-operation-settlement.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "./openclaw-state-worker-store.js";
import type { ProtectedAdmissionIdentity } from "./protected-admission-current.js";
import type { ProtectedAutomationPersonalReadGrantCommand } from "./protected-automation-personal-read-grants.js";
import type {
  ProtectedAutomationCommittedBytes,
  ProtectedAutomationStoredBytes,
} from "./protected-automations.js";
import type { ProtectedAutomationWorkerOperations } from "./protected-automations.worker.js";

export type ProtectedAutomationMutationAuthority = {
  profileId: string;
  assertCurrent: () => void;
  admitStorage?: (facts: ProtectedAutomationStoredBytes) => void;
  onStorageCommitted?: (facts: ProtectedAutomationCommittedBytes) => void;
  onDefinitionCommitted?: (revision: number) => void;
  onStorageAborted?: (facts: ProtectedAutomationStoredBytes) => void;
  onNativeAdmission?: (
    admission: SqliteWorkerOperationAdmission,
    operation: RetainedWorkerTransactionAdmission,
  ) => void;
};

function assertMutationProfile(profileId: string, authority: ProtectedAutomationMutationAuthority) {
  if (profileId !== authority.profileId) {
    throw new Error("Protected automation mutation profile does not match its authority.");
  }
}

function createMutationAdmission(
  context: OpenClawStateWorkerContext,
  authority: ProtectedAutomationMutationAuthority,
  facts: Record<string, unknown>,
  methodOnly = false,
): SqliteWorkerAdmissionFactory {
  return (operation) => {
    let admittedStorage: ProtectedAutomationStoredBytes | undefined;
    const admission = createSqliteWorkerOperationAdmission((request, grant) => {
      context.admission.assertCurrent();
      authority.assertCurrent();
      if (request.stage !== "transaction" && request.stage !== "commit") {
        throw new Error("Protected automation mutation requires exact member admission.");
      }
      if (isDeepStrictEqual(request.facts, facts)) {
        if (
          request.stage === "commit" &&
          (facts.action === "create" || facts.action === "patch") &&
          !admittedStorage
        ) {
          throw new Error("Protected automation commit requires stored-size admission.");
        }
        if (!grant()) {
          throw new Error("Protected automation mutation admission was not granted.");
        }
        return;
      }
      if (
        request.stage !== "transaction" ||
        admittedStorage ||
        !isRecord(request.facts) ||
        !isRecord(request.facts.storage)
      ) {
        throw new Error("Protected automation storage requires exact member admission.");
      }
      const { storage, ...baseFacts } = request.facts;
      const { automationId, currentStoredBytes, nextStoredBytes } = storage;
      if (
        !isDeepStrictEqual(baseFacts, facts) ||
        (facts.action !== "create" && facts.action !== "patch") ||
        typeof automationId !== "string" ||
        !automationId ||
        (facts.action === "patch" && automationId !== facts.automationId) ||
        typeof currentStoredBytes !== "number" ||
        !Number.isSafeInteger(currentStoredBytes) ||
        currentStoredBytes < 0 ||
        (facts.action === "create" && currentStoredBytes !== 0) ||
        typeof nextStoredBytes !== "number" ||
        !Number.isSafeInteger(nextStoredBytes) ||
        nextStoredBytes < 0 ||
        !isDeepStrictEqual(storage, { automationId, currentStoredBytes, nextStoredBytes })
      ) {
        throw new Error("Protected automation storage facts are invalid.");
      }
      const capturedStorage = { automationId, currentStoredBytes, nextStoredBytes };
      if (
        !grant(() => {
          authority.admitStorage?.(capturedStorage);
          admittedStorage = capturedStorage;
        })
      ) {
        throw new Error("Protected automation mutation admission was not granted.");
      }
    });
    observeSqliteWorkerCommittedFacts(admission, ({ facts: committed }) => {
      if (facts.action !== "create" && facts.action !== "patch") {
        return;
      }
      if (!isRecord(committed) || !isRecord(committed.storage) || !admittedStorage) {
        throw new Error("Protected automation commit is missing storage facts.");
      }
      const { storage, ...baseFacts } = committed;
      const { definitionRevision, ...mutationFacts } = baseFacts;
      const { committedStoredBytes, ...storedBytes } = storage;
      const expectedRevision = facts.expectedRevision;
      if (
        !isDeepStrictEqual(mutationFacts, facts) ||
        (facts.action === "patch"
          ? typeof expectedRevision !== "number" ||
            (definitionRevision !== expectedRevision && definitionRevision !== expectedRevision + 1)
          : definitionRevision !== undefined) ||
        !isDeepStrictEqual(storedBytes, admittedStorage) ||
        typeof committedStoredBytes !== "number" ||
        committedStoredBytes !== admittedStorage.nextStoredBytes
      ) {
        throw new Error("Protected automation commit has invalid storage facts.");
      }
      if (typeof definitionRevision === "number" && !methodOnly) {
        authority.onDefinitionCommitted?.(definitionRevision);
      }
      authority.onStorageCommitted?.({ ...admittedStorage, committedStoredBytes });
    });
    authority.onNativeAdmission?.(admission, operation);
    void operation.settled.then((outcome) => {
      if (outcome.kind !== "unknown" && admittedStorage && !admission.committed) {
        authority.onStorageAborted?.(admittedStorage);
      }
    });
    return { admission, nativeLocations: [context.admission.databasePath] };
  };
}

export function createProtectedAutomationWithAdmission(
  context: OpenClawStateWorkerContext,
  input: ProtectedAutomationWorkerOperations["protectedAutomations.create"]["input"],
  authority: ProtectedAutomationMutationAuthority,
) {
  const captured = structuredClone(input);
  assertMutationProfile(captured.profileId, authority);
  const facts = {
    kind: "protected-automation",
    action: "create",
    profileId: captured.profileId,
  };
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedAutomations.create", input: captured }),
    {
      assertCurrent: () => authority.assertCurrent(),
      createAdmission: createMutationAdmission(context, authority, facts),
    },
  );
}

export function patchProtectedAutomationWithAdmission(
  context: OpenClawStateWorkerContext,
  input: ProtectedAutomationWorkerOperations["protectedAutomations.patch"]["input"],
  authority: ProtectedAutomationMutationAuthority,
) {
  const captured = structuredClone(input);
  assertMutationProfile(captured.profileId, authority);
  const methodOnly =
    (captured.howToCheck !== undefined || captured.restoreHowToCheckRevision !== undefined) &&
    captured.definition === undefined &&
    captured.enabled === undefined;
  const facts = {
    kind: "protected-automation",
    action: "patch",
    profileId: captured.profileId,
    automationId: captured.automationId,
    expectedRevision: captured.expectedRevision,
    enabled: captured.enabled,
    reviewedEnable: captured.reviewedEnable,
    ...(captured.restoreHowToCheckRevision !== undefined && {
      restoreHowToCheckRevision: captured.restoreHowToCheckRevision,
    }),
  };
  const restore = captured.restoreHowToCheckRevision;
  return runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      methodOnly &&
      restore !== undefined &&
      captured.howToCheck === undefined &&
      captured.reviewedEnable === undefined
        ? scope.execute({
            type: "protectedAutomations.restoreHowToCheck",
            input: {
              profileId: captured.profileId,
              automationId: captured.automationId,
              expectedRevision: captured.expectedRevision,
              now: captured.now,
              revision: restore,
            },
          })
        : scope.execute({ type: "protectedAutomations.patch", input: captured }),
    {
      assertCurrent: () => authority.assertCurrent(),
      createAdmission: createMutationAdmission(context, authority, facts, methodOnly),
    },
  );
}

/** Private owner boundary. The host supplies the verified human and its configured owner. */
export async function runProtectedAutomationPersonalReadGrantForOwner(
  context: OpenClawStateWorkerContext,
  command: ProtectedAutomationPersonalReadGrantCommand,
  authority: {
    human: ProtectedAdmissionIdentity;
    configuredOwner: { issuer: string; subject: string };
    assertCurrent(): void;
  },
) {
  const { human, configuredOwner } = authority;
  authority.assertCurrent();
  if (human.issuer !== configuredOwner.issuer || human.subject !== configuredOwner.subject) {
    return { status: "owner_required" as const };
  }
  const input = structuredClone({ command, member: human });
  let committed: unknown;
  const result = await runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "protectedAutomations.personalReadGrant", input }),
    {
      assertCurrent: () => authority.assertCurrent(),
      createAdmission: () => {
        const admission = createSqliteWorkerOperationAdmission(({ stage, facts }, grant) => {
          context.admission.assertCurrent();
          authority.assertCurrent();
          if (
            (stage !== "transaction" && stage !== "commit") ||
            !isDeepStrictEqual(facts, input) ||
            !grant()
          ) {
            throw new Error("Scheduled personal read grant requires exact owner admission.");
          }
        });
        observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
          committed = facts;
        });
        return { admission, nativeLocations: [context.admission.databasePath] };
      },
    },
  );
  context.admission.assertCurrent();
  authority.assertCurrent();
  if (
    (result.status === "review_prepared" ||
      result.status === "grant_recorded" ||
      result.status === "revoked") &&
    !isDeepStrictEqual(result, committed)
  ) {
    throw new Error("Scheduled personal read grant write has no verified commit receipt.");
  }
  return result;
}
