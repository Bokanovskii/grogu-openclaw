import type { ProtectedAutomationDraft } from "../../packages/gateway-protocol/src/protected.js";
import {
  isProtectedAdmissionCurrent,
  type ProtectedAdmissionIdentity,
} from "./protected-admission-current.js";
import {
  bindProtectedAutomationJob,
  readProtectedAutomationJobBinding,
} from "./protected-automation-job-bindings.js";
import {
  runProtectedAutomationPersonalReadGrant,
  type ProtectedAutomationPersonalReadGrantInput,
} from "./protected-automation-personal-read-grants.js";
import {
  createProtectedAutomation,
  listProtectedAutomations,
  patchProtectedAutomation,
  readProtectedAutomation,
  readProtectedAutomationHowToCheckHistory,
  readProtectedAutomationStorageUsage,
} from "./protected-automations.js";
import type { WorkerOperationHandlers, WorkerOperations } from "./worker-operation-registry.js";

export const protectedAutomationOperations = {
  "protectedAutomations.create": (
    input: {
      profileId: string;
      definition: ProtectedAutomationDraft;
      howToCheck?: string;
      now: number;
      automationId?: string;
    },
    { open },
  ) => createProtectedAutomation(open(), input),
  "protectedAutomations.list": (input: { profileId: string }, { open }) =>
    listProtectedAutomations(open(), input.profileId),
  "protectedAutomations.storageUsage": (input: { profileId: string | null }, { open }) =>
    readProtectedAutomationStorageUsage(open(), input.profileId),
  "protectedAutomations.read": (input: { profileId: string; automationId: string }, { open }) =>
    readProtectedAutomation(open(), input),
  "protectedAutomations.checkRunAuthority": (
    input: {
      member: ProtectedAdmissionIdentity;
      automationId: string;
      version: number;
      isolated: boolean;
    },
    { open },
  ) => {
    const database = open();
    if (!isProtectedAdmissionCurrent(database, input.member)) {
      return "member_inactive" as const;
    }
    const automation = readProtectedAutomation(database, {
      profileId: input.member.profileId,
      automationId: input.automationId,
    });
    // Pausing closes queue admission but does not revoke an already running turn.
    if (
      automation?.relation !== "owner" ||
      automation.centralOwnerProfileId !== input.member.profileId
    ) {
      return "automation_disabled" as const;
    }
    if (
      automation.definitionRevision !== input.version ||
      (automation.definition.contextAccess === "isolated") !== input.isolated
    ) {
      return "definition_changed" as const;
    }
    return "current" as const;
  },
  "protectedAutomations.patch": (input: Parameters<typeof patchProtectedAutomation>[1], { open }) =>
    patchProtectedAutomation(open(), input),
  "protectedAutomations.howToCheckHistory": (
    input: Parameters<typeof readProtectedAutomationHowToCheckHistory>[1],
    { open },
  ) => readProtectedAutomationHowToCheckHistory(open(), input),
  "protectedAutomations.restoreHowToCheck": (
    input: Pick<
      Parameters<typeof patchProtectedAutomation>[1],
      "profileId" | "automationId" | "expectedRevision" | "now"
    > & { revision: number },
    { open },
  ) => {
    const { revision, ...rest } = input;
    return patchProtectedAutomation(open(), { ...rest, restoreHowToCheckRevision: revision });
  },
  "protectedAutomations.personalReadGrant": (
    input: ProtectedAutomationPersonalReadGrantInput,
    { open },
  ) => runProtectedAutomationPersonalReadGrant(open(), input),
  "protectedAutomations.bindJob": (
    input: Parameters<typeof bindProtectedAutomationJob>[1],
    { open },
  ) => bindProtectedAutomationJob(open(), input),
  "protectedAutomations.readJobBinding": (input: { jobId: string }, { open }) =>
    readProtectedAutomationJobBinding(open(), input.jobId),
} satisfies WorkerOperationHandlers;

export type ProtectedAutomationWorkerOperations = WorkerOperations<
  typeof protectedAutomationOperations
>;
