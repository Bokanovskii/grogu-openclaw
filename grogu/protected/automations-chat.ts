import { randomUUID } from "node:crypto";
import type { ProtectedAutomationProposal } from "../../packages/gateway-protocol/src/protected-conversations.js";
import type { ProtectedAutomationRecord } from "../../packages/gateway-protocol/src/protected.js";
import {
  isAutomationsChatProposalPatch,
  type AutomationsChatBindings,
  type AutomationProposalValidationErrors,
} from "./automations-chat/contract.js";
import {
  listProtectedAutomationRecords,
  readProtectedAutomationRecord,
  type StoredAutomationRecord,
} from "./automations-store.js";
import {
  applyProtectedAutomationPatch,
  validateProtectedAutomationDraft,
  type AutomationValidationCatalog,
} from "./automations.js";
import { isManagedResearchAutomation } from "./managed-research.js";

type Authority = Parameters<typeof listProtectedAutomationRecords>[1];

function invalidProposal(errors: AutomationProposalValidationErrors) {
  return {
    status: "invalid" as const,
    writeApplied: false as const,
    errors,
    message: "Correct the listed fields and call automations_propose again. Nothing was saved.",
  };
}

export function createProtectedAutomationsChatBindings(input: {
  stateDir: string;
  validationCatalog: () => Promise<AutomationValidationCatalog>;
  defaultContextAccess: "isolated" | "member";
  authority: Authority;
  revalidate: () => Promise<void>;
  present: (automation: StoredAutomationRecord) => ProtectedAutomationRecord;
  publishProposal: (proposal: ProtectedAutomationProposal) => Promise<void>;
}): AutomationsChatBindings {
  const runCurrent = async <T>(run: () => Promise<T>): Promise<T> => {
    input.authority.assertCurrent();
    await input.revalidate();
    input.authority.assertCurrent();
    const result = await run();
    await input.revalidate();
    input.authority.assertCurrent();
    return result;
  };
  const readOwned = async (automationId: string) =>
    isManagedResearchAutomation(input.authority.profileId, automationId)
      ? undefined
      : readProtectedAutomationRecord(
          input.stateDir,
          { profileId: input.authority.profileId, automationId },
          input.authority,
        );
  return {
    async list(params) {
      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;
      return runCurrent(async () => {
        const automations = (
          await listProtectedAutomationRecords(input.stateDir, input.authority)
        ).filter(
          (automation) => !isManagedResearchAutomation(input.authority.profileId, automation.id),
        );
        return {
          status: "ok",
          writeApplied: false,
          total: automations.length,
          offset,
          limit,
          automations: automations.slice(offset, offset + limit).map(input.present),
        };
      });
    },
    async read({ automationId }) {
      return runCurrent(async () => {
        const automation = await readOwned(automationId);
        return automation
          ? { status: "found", writeApplied: false, automation: input.present(automation) }
          : { status: "not_found", writeApplied: false };
      });
    },
    async proposeCreate({ draft }) {
      return runCurrent(async () => {
        const validation = validateProtectedAutomationDraft(
          draft,
          await input.validationCatalog(),
          undefined,
          { defaultContextAccess: input.defaultContextAccess },
        );
        if (!validation.valid) {
          return invalidProposal(validation.errors);
        }
        await input.publishProposal({
          id: randomUUID(),
          kind: "create",
          draft: validation.draft,
        });
        return { status: "proposed", writeApplied: false, draft: validation.draft };
      });
    },
    async proposePatch({ automationId, expectedVersion, patch }) {
      return runCurrent(async () => {
        if (!isAutomationsChatProposalPatch(patch)) {
          return invalidProposal([
            {
              field: "patch",
              code: "invalid_value",
              message: "Enter a valid set of proposed changes.",
            },
          ]);
        }
        const current = await readOwned(automationId);
        if (!current) {
          return { status: "not_found", writeApplied: false };
        }
        if (current.version !== expectedVersion) {
          return {
            status: "version_mismatch",
            writeApplied: false,
            currentVersion: current.version,
          };
        }
        if (current.enabled) {
          return { status: "unavailable", writeApplied: false, reason: "automation_active" };
        }
        const definition = applyProtectedAutomationPatch(current, patch);
        const validation = validateProtectedAutomationDraft(
          definition,
          await input.validationCatalog(),
          {
            id: current.agentId,
          },
        );
        if (!validation.valid) {
          return invalidProposal(validation.errors);
        }
        await input.publishProposal({
          id: randomUUID(),
          kind: "update",
          automationId,
          expectedVersion,
          draft: validation.draft,
          patch,
        });
        return {
          status: "proposed",
          writeApplied: false,
          automationId,
          expectedVersion,
          draft: validation.draft,
        };
      });
    },
  };
}
