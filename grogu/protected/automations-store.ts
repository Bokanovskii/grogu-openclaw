import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  protectedAutomationPacingLimits,
  PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT,
  type ProtectedAutomationDraft,
  type ProtectedAutomationDraftValidation,
  type ProtectedAutomationPatchRequest,
  type ProtectedAutomationRecord,
} from "../../packages/gateway-protocol/src/protected.js";
import { SqliteWorkerError } from "../../src/infra/sqlite-worker-contract.js";
import type { SqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../../src/infra/sqlite-worker-operation-settlement.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import type { ProtectedAutomationRetirementUncertainCommit } from "../../src/state/protected-automation-lifecycle.types.js";
import {
  createProtectedAutomationWithAdmission,
  patchProtectedAutomationWithAdmission,
  type ProtectedAutomationMutationAuthority,
} from "../../src/state/protected-automation-operations.js";
import type { ProtectedAutomationStorageRecord } from "../../src/state/protected-automations.js";
import {
  protectedAutomationStorageLeaseKeys,
  protectedAutomationStorageLeases,
} from "./automation-storage-leases.js";
import {
  applyProtectedAutomationPatch,
  protectedAutomationAgentId,
  validateProtectedAutomationDraft,
  type AutomationValidationCatalog,
} from "./automations.js";
import type { StorageAdmission } from "./capacity.js";
import { ProtectedError } from "./errors.js";
import type { SyntheticScheduledPersonalReadOwner } from "./personal-mcp-scheduled-grant.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

type SyntheticPatch = NonNullable<ReturnType<SyntheticScheduledPersonalReadOwner["beginPatch"]>>;

type ScheduledReadPatchOwner = {
  beginPatch(
    profileId: string,
    id: string,
  ):
    | (Pick<SyntheticPatch, "retire" | "finish"> &
        Partial<Pick<SyntheticPatch, "prepareEnable">> & { onCommitted?(): void })
    | undefined;
};
function context(stateDir: string) {
  return captureProtectedStateWorkerContext(stateDir);
}

function assertCurrent(
  workerContext: ReturnType<typeof captureProtectedStateWorkerContext>,
  authority: ProtectedAutomationMutationAuthority,
) {
  workerContext.admission.assertCurrent();
  authority.assertCurrent();
}

export type StoredAutomationRecord = Omit<
  ProtectedAutomationRecord,
  "nextCheckAt" | "nextCheckReason"
>;

export type ProtectedAutomationCreationSafety = {
  hasRunHistory(automationId: string): Promise<boolean>;
  enrollPublication(): { finish(outcome: "settled" | "recovery-required"): void };
  retainUncertainCreateCommit(handle: ProtectedAutomationRetirementUncertainCommit): void;
  reconcile(): void;
};

export function projectProtectedAutomationRecord(
  automation: ProtectedAutomationStorageRecord,
): StoredAutomationRecord {
  const thinking = automation.definition.thinking;
  if (!thinking) {
    throw new Error("Stored protected automation has no resolved thinking level.");
  }
  return {
    ...automation.definition,
    ...(automation.howToCheck !== undefined && { howToCheck: automation.howToCheck }),
    ...(automation.howToCheckUpdated && { howToCheckUpdated: automation.howToCheckUpdated }),
    thinking,
    id: automation.id,
    version: String(automation.definitionRevision),
    enabled: automation.enabled,
    state: automation.enabled ? "active" : "paused",
  };
}

async function readAutomation(
  stateDir: string,
  input: { profileId: string; automationId: string },
  authority: ProtectedAutomationMutationAuthority,
) {
  const workerContext = context(stateDir);
  return runOpenClawStateWorkerOperation(
    workerContext,
    (scope) => scope.execute({ type: "protectedAutomations.read", input }),
    { assertCurrent: () => assertCurrent(workerContext, authority) },
  );
}

export function checkProtectedAutomationRunAuthority(
  stateDir: string,
  member: ProtectedAdmissionIdentity,
  { automationId, version, isolated }: { automationId: string; version: number; isolated: boolean },
  assertRunCurrent: () => void,
) {
  return runOpenClawStateWorkerOperation(
    context(stateDir),
    (scope) =>
      scope.execute({
        type: "protectedAutomations.checkRunAuthority",
        input: { member, automationId, version, isolated },
      }),
    { assertCurrent: assertRunCurrent },
  );
}

export async function readOwnedProtectedAutomationStorageRecord(
  stateDir: string,
  automationId: string,
  authority: ProtectedAutomationMutationAuthority,
): Promise<ProtectedAutomationStorageRecord | undefined> {
  const automation = await readAutomation(
    stateDir,
    { profileId: authority.profileId, automationId },
    authority,
  );
  return automation?.relation === "owner" &&
    automation.centralOwnerProfileId === authority.profileId
    ? automation
    : undefined;
}

export async function listOwnedProtectedAutomationStorageRecords(
  stateDir: string,
  authority: ProtectedAutomationMutationAuthority,
): Promise<ProtectedAutomationStorageRecord[]> {
  const workerContext = context(stateDir);
  const records = await runOpenClawStateWorkerOperation(
    workerContext,
    (scope) =>
      scope.execute({
        type: "protectedAutomations.list",
        input: { profileId: authority.profileId },
      }),
    { assertCurrent: () => assertCurrent(workerContext, authority) },
  );
  return records.filter(
    (automation) =>
      automation.relation === "owner" && automation.centralOwnerProfileId === authority.profileId,
  );
}

export async function listProtectedAutomationRecords(
  stateDir: string,
  authority: ProtectedAutomationMutationAuthority,
): Promise<StoredAutomationRecord[]> {
  const records = await listOwnedProtectedAutomationStorageRecords(stateDir, authority);
  return records.map(projectProtectedAutomationRecord);
}

export async function readProtectedAutomationRecord(
  stateDir: string,
  input: { profileId: string; automationId: string },
  authority: ProtectedAutomationMutationAuthority,
): Promise<StoredAutomationRecord | undefined> {
  const automation = await readAutomation(stateDir, input, authority);
  return automation?.relation === "owner"
    ? projectProtectedAutomationRecord(automation)
    : undefined;
}

export function readProtectedAutomationHowToCheckHistory(
  stateDir: string,
  automationId: string,
  authority: ProtectedAutomationMutationAuthority,
) {
  const workerContext = context(stateDir);
  return runOpenClawStateWorkerOperation(
    workerContext,
    (scope) =>
      scope.execute({
        type: "protectedAutomations.howToCheckHistory",
        input: { profileId: authority.profileId, automationId },
      }),
    { assertCurrent: () => assertCurrent(workerContext, authority) },
  );
}

export async function readProtectedAutomationStorageUsage(
  stateDir: string,
  profileId: string | null,
  assertAuthorityCurrent: () => void,
) {
  const workerContext = context(stateDir);
  return runOpenClawStateWorkerOperation(
    workerContext,
    (scope) => scope.execute({ type: "protectedAutomations.storageUsage", input: { profileId } }),
    {
      assertCurrent: () => {
        workerContext.admission.assertCurrent();
        assertAuthorityCurrent();
      },
    },
  );
}

export async function createProtectedAutomationRecord(
  stateDir: string,
  input: {
    profileId: string;
    definition: ProtectedAutomationDraft;
    now: number;
    automationId?: string;
  },
  authority: ProtectedAutomationMutationAuthority,
  storage: Pick<
    StorageAdmission,
    "chargeAutomationCreate" | "settleAutomationCreate" | "assertResult" | "retainPendingWrite"
  >,
  safety?: ProtectedAutomationCreationSafety,
): Promise<StoredAutomationRecord | undefined> {
  const workerContext = context(stateDir);
  const { howToCheck, ...definition } = input.definition;
  const creation = { ...input, definition, howToCheck };
  if (input.definition.contextAccess !== "isolated") {
    const result = await createProtectedAutomationWithAdmission(workerContext, creation, {
      ...authority,
      admitStorage: ({ nextStoredBytes }) => storage.chargeAutomationCreate(nextStoredBytes),
      onStorageCommitted: ({ committedStoredBytes, automationId }) =>
        storage.settleAutomationCreate(committedStoredBytes, true, automationId),
      onStorageAborted: ({ nextStoredBytes }) =>
        storage.settleAutomationCreate(nextStoredBytes, false),
    });
    storage.assertResult();
    return result.status === "created" || result.status === "exists"
      ? projectProtectedAutomationRecord(result.automation)
      : undefined;
  }
  if (!safety) {
    throw new Error("Isolated automation creation requires run-chat admission.");
  }
  const automationId = input.automationId ?? randomUUID();
  const lease = protectedAutomationStorageLeases.reserve(
    protectedAutomationStorageLeaseKeys(
      workerContext.admission.databasePath,
      automationId,
      input.profileId,
    ),
  );
  if (!lease) {
    throw new Error("Protected automation creation identity could not be reserved.");
  }
  let enrollment: ReturnType<ProtectedAutomationCreationSafety["enrollPublication"]> | undefined;
  let native:
    | {
        admission: SqliteWorkerOperationAdmission;
        operation: RetainedWorkerTransactionAdmission;
      }
    | undefined;
  let chargedBytes: number | undefined;
  let storageSettled = false;
  let writerSettled = false;
  let retained = false;
  const releasePending = storage.retainPendingWrite();
  const settleStorage = (created: boolean) => {
    if (!storageSettled && chargedBytes !== undefined) {
      storage.settleAutomationCreate(chargedBytes, created, created ? automationId : undefined);
      storageSettled = true;
    }
  };
  const retainNative = () => {
    if (!native || retained) {
      return;
    }
    safety.retainUncertainCreateCommit({
      admission: native.admission,
      retained: native.operation,
      lease,
      verifyReceipt: (facts) =>
        chargedBytes !== undefined &&
        isDeepStrictEqual(facts, {
          kind: "protected-automation",
          action: "create",
          profileId: input.profileId,
          storage: {
            automationId,
            currentStoredBytes: 0,
            nextStoredBytes: chargedBytes,
            committedStoredBytes: chargedBytes,
          },
        }),
      settleStorage: () => {
        settleStorage(true);
        releasePending();
      },
      releaseStorage: () => {
        settleStorage(false);
        releasePending();
      },
    });
    retained = true;
  };
  try {
    enrollment = safety.enrollPublication();
    await lease.wait();
    assertCurrent(workerContext, authority);
    const existing = await readAutomation(
      stateDir,
      { profileId: input.profileId, automationId },
      authority,
    );
    if (!existing && (await safety.hasRunHistory(automationId))) {
      throw new ProtectedError(
        409,
        "automation_history_conflict",
        "This automation ID has existing run history. Start a separate isolated automation.",
      );
    }
    assertCurrent(workerContext, authority);
    const outcome = await createProtectedAutomationWithAdmission(
      workerContext,
      { ...creation, automationId },
      {
        ...authority,
        admitStorage: ({ automationId: admittedId, nextStoredBytes }) => {
          if (admittedId !== automationId) {
            throw new Error("Protected automation creation identity changed.");
          }
          storage.chargeAutomationCreate(nextStoredBytes);
          chargedBytes = nextStoredBytes;
        },
        onStorageCommitted: () => settleStorage(true),
        onStorageAborted: () => settleStorage(false),
        onNativeAdmission: (admission, operation) => {
          native = { admission, operation };
        },
      },
    ).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const currentNative = native;
    if (currentNative) {
      const settled = await currentNative.operation.settled;
      writerSettled =
        settled.kind !== "unknown" && (outcome.ok || chargedBytes === undefined || storageSettled);
      if (!writerSettled) {
        retainNative();
        throw new SqliteWorkerError(
          "Protected automation creation requires native reconciliation.",
          "outcome-unknown",
        );
      }
    }
    if (!outcome.ok) {
      throw outcome.error;
    }
    storage.assertResult();
    return outcome.value.status === "created" || outcome.value.status === "exists"
      ? projectProtectedAutomationRecord(outcome.value.automation)
      : undefined;
  } finally {
    if (native && !writerSettled && !retained) {
      retainNative();
    }
    if (!retained) {
      lease.release();
      releasePending();
    }
    enrollment?.finish(retained ? "recovery-required" : "settled");
    if (retained) {
      safety.reconcile();
    }
  }
}

async function patchProtectedAutomationRecord(
  stateDir: string,
  input: {
    profileId: string;
    automationId: string;
    expectedRevision: number;
    definition?: ProtectedAutomationDraft;
    howToCheck?: string | null;
    restoreHowToCheckRevision?: number;
    enabled?: boolean;
    now: number;
  },
  authority: ProtectedAutomationMutationAuthority,
  storage: Pick<
    StorageAdmission,
    "chargeAutomationPatch" | "settleAutomationPatch" | "assertResult"
  >,
  scheduledRead?: ScheduledReadPatchOwner,
) {
  const workerContext = context(stateDir);
  const patch =
    input.definition !== undefined || input.enabled !== undefined
      ? scheduledRead?.beginPatch(input.profileId, input.automationId)
      : undefined;
  let native:
    | {
        admission: SqliteWorkerOperationAdmission;
        operation: RetainedWorkerTransactionAdmission;
      }
    | undefined;
  let storageCommitted = false;
  try {
    const current = await readOwnedProtectedAutomationStorageRecord(
      stateDir,
      input.automationId,
      authority,
    );
    if (!current) {
      return { status: "automation_not_found" as const };
    }
    if (current.definitionRevision !== input.expectedRevision) {
      return { status: "version_mismatch" as const };
    }
    const review =
      input.enabled === true && !input.definition
        ? patch?.prepareEnable?.(current, input.now)
        : undefined;
    const result = await patchProtectedAutomationWithAdmission(
      workerContext,
      { ...input, ...(review ? { reviewedEnable: review.review } : {}) },
      {
        ...authority,
        admitStorage: ({ currentStoredBytes, nextStoredBytes }) =>
          storage.chargeAutomationPatch(currentStoredBytes, nextStoredBytes),
        onStorageCommitted: ({ currentStoredBytes, committedStoredBytes }) => {
          patch?.onCommitted?.();
          if (input.enabled === false) {
            patch?.retire();
          }
          storage.settleAutomationPatch(currentStoredBytes, committedStoredBytes, true);
          storageCommitted = true;
        },
        onStorageAborted: ({ currentStoredBytes, nextStoredBytes }) =>
          storage.settleAutomationPatch(currentStoredBytes, nextStoredBytes, false),
        ...(patch && {
          onNativeAdmission: (admission, operation) => {
            native = { admission, operation };
          },
        }),
      },
    );
    storage.assertResult();
    if (patch && result.status === "updated") {
      if (
        !native ||
        (await native.operation.settled).kind !== "completed" ||
        !native.admission.committed ||
        !storageCommitted
      ) {
        patch.retire();
        throw new Error(
          "Protected automation grant mutation did not settle with a commit receipt.",
        );
      }
      assertCurrent(workerContext, authority);
      storage.assertResult();
      if (result.enabledFromReview) {
        review?.bind(result.automation);
      }
    }
    return result.status === "updated"
      ? projectProtectedAutomationRecord(result.automation)
      : result;
  } catch (error) {
    if (
      patch &&
      native &&
      ((await native.operation.settled).kind === "unknown" ||
        (native.admission.committed && !storageCommitted))
    ) {
      patch.retire();
    }
    throw error;
  } finally {
    patch?.finish();
  }
}

export type SaveProtectedAutomationPatchResult =
  | { status: "updated"; automation: StoredAutomationRecord }
  | { status: "not_found" }
  | { status: "version_mismatch"; currentVersion?: string }
  | { status: "automation_busy" }
  | { status: "how_to_check_version_not_found" }
  | { status: "context_change_unavailable" }
  | { status: "scheduler_required" }
  | { status: "invalid"; validation: Extract<ProtectedAutomationDraftValidation, { valid: false }> }
  | { status: "member_inactive" }
  | { status: "storage_unavailable" };

/** The versioned save path for field and authoring-chat edits. */
export async function saveProtectedAutomationPatch(
  stateDir: string,
  input: {
    automationId: string;
    expectedVersion: string;
    patch: ProtectedAutomationPatchRequest;
    restoreHowToCheckRevision?: number;
    catalog: AutomationValidationCatalog;
    retainedAgent: (agentId: string) => { id: string } | undefined;
  },
  authority: ProtectedAutomationMutationAuthority,
  deps: {
    revalidate: () => Promise<void>;
    authorizeContextChange?: () => void;
    scheduledRead?: ScheduledReadPatchOwner;
    schedulerAvailable?: boolean;
    provision?: () => Promise<void>;
    admitStorage?: () => Promise<
      Pick<
        StorageAdmission,
        "chargeAutomationPatch" | "settleAutomationPatch" | "assertResult" | "release"
      >
    >;
  },
): Promise<SaveProtectedAutomationPatchResult> {
  const authorizeContextChange =
    input.patch.contextAccess === undefined ? undefined : deps.authorizeContextChange;
  if (input.patch.contextAccess !== undefined && !authorizeContextChange) {
    return { status: "context_change_unavailable" };
  }
  const revalidate = async () => {
    await deps.revalidate();
    authorizeContextChange?.();
  };
  if (
    !/^[1-9]\d*$/u.test(input.expectedVersion) ||
    !Number.isSafeInteger(Number(input.expectedVersion))
  ) {
    return { status: "version_mismatch" };
  }
  await revalidate();
  const current = await readProtectedAutomationRecord(
    stateDir,
    { profileId: authority.profileId, automationId: input.automationId },
    authority,
  );
  if (!current) {
    return { status: "not_found" };
  }
  if (current.version !== input.expectedVersion) {
    return { status: "version_mismatch", currentVersion: current.version };
  }
  const provision = input.patch.enabled === true ? deps.provision : undefined;
  if (input.patch.enabled === true && (!deps.schedulerAvailable || !provision)) {
    return { status: "scheduler_required" };
  }
  if (
    !input.catalog.schedule.pacing &&
    ("pacing" in input.patch || (current.pacing && input.patch.schedule))
  ) {
    return {
      status: "invalid",
      validation: {
        valid: false,
        errors: [
          {
            field: "pacing",
            code: "unsupported_schedule",
            message: "Update Alcove before changing a model-chosen schedule.",
          },
        ],
      },
    };
  }
  // A legacy client can still pause a paced job or edit its name without seeing or changing the bounds.
  const catalog =
    current.pacing && !input.catalog.schedule.pacing
      ? {
          ...input.catalog,
          schedule: { ...input.catalog.schedule, pacing: protectedAutomationPacingLimits },
        }
      : input.catalog;
  const { howToCheck, ...definitionPatch } = input.patch;
  if (
    typeof howToCheck === "string" &&
    (howToCheck.length > PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT || !howToCheck.isWellFormed())
  ) {
    const tooLong = howToCheck.length > PROTECTED_AUTOMATION_HOW_TO_CHECK_LIMIT;
    return {
      status: "invalid",
      validation: {
        valid: false,
        errors: [
          {
            field: "howToCheck",
            code: tooLong ? "too_long" : "invalid_value",
            message: tooLong
              ? "How to check exceeds the character limit."
              : "Enter well-formed text for How to check.",
          },
        ],
      },
    };
  }
  const changesDefinition = Object.keys(definitionPatch).some((key) => key !== "enabled");
  const validatesDefinition = changesDefinition || input.patch.enabled === true;
  let definition: ProtectedAutomationDraft | undefined;
  // Pausing preserves the stored definition, even if its model or schedule is no longer selectable.
  if (validatesDefinition) {
    const retainedAgent = input.retainedAgent(current.agentId);
    const candidate = applyProtectedAutomationPatch(
      retainedAgent ? current : { ...current, agentId: protectedAutomationAgentId },
      input.patch,
    );
    const reenable = input.patch.enabled === true;
    const validation = validateProtectedAutomationDraft(candidate, catalog, retainedAgent, {
      retained: {
        primaryModel:
          !reenable &&
          !("model" in input.patch || "thinking" in input.patch || "contextSize" in input.patch),
        fallbackModel: !reenable && !("fallbackModel" in input.patch),
        schedule: !reenable && !("schedule" in input.patch || "pacing" in input.patch),
      },
    });
    if (!validation.valid) {
      return { status: "invalid", validation };
    }
    if (changesDefinition) {
      const { howToCheck: _howToCheck, ...resolvedDefinition } = validation.draft;
      definition = {
        ...resolvedDefinition,
        schedule: input.patch.schedule ? validation.draft.schedule : current.schedule,
      };
    }
  }
  if (!deps.admitStorage) {
    return { status: "storage_unavailable" };
  }
  const storage = await deps.admitStorage();
  try {
    await revalidate();
    // Provisioning has its own receipt. Keep this admission active so both writes share one scan.
    await provision?.();
    const updated = await patchProtectedAutomationRecord(
      stateDir,
      {
        profileId: authority.profileId,
        automationId: input.automationId,
        expectedRevision: Number(input.expectedVersion),
        ...(definition ? { definition } : {}),
        ...(howToCheck !== undefined && { howToCheck }),
        ...(input.restoreHowToCheckRevision !== undefined && {
          restoreHowToCheckRevision: input.restoreHowToCheckRevision,
        }),
        ...(input.patch.enabled !== undefined && { enabled: input.patch.enabled }),
        now: Date.now(),
      },
      {
        ...authority,
        assertCurrent() {
          authority.assertCurrent();
          authorizeContextChange?.();
        },
      },
      storage,
      deps.scheduledRead,
    );
    if (!("status" in updated)) {
      authority.assertCurrent();
      return {
        status: "updated",
        automation: updated,
      };
    }
    switch (updated.status) {
      case "member_inactive":
      case "version_mismatch":
      case "automation_busy":
      case "how_to_check_version_not_found":
      case "context_change_unavailable":
      case "scheduler_required":
        return { status: updated.status };
      default:
        return { status: "not_found" };
    }
  } finally {
    storage.release();
  }
}
