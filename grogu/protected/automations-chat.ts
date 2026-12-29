import { randomUUID } from "node:crypto";
import type { ProtectedAutomationProposal } from "../../packages/gateway-protocol/src/protected-conversations.js";
import type {
  ProtectedAutomationModelDefault,
  ProtectedAutomationRecord,
  ProtectedAutomationSchedule,
  ProtectedModel,
} from "../../packages/gateway-protocol/src/protected.js";
import {
  defaultAutomationTimeZone,
  isAutomationsChatProposalPatch,
  type AutomationsChatBindings,
  type AutomationsChatSchedule,
  type AutomationProposalTopic,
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
import { isManagedAutomation } from "./managed-research.js";

type Authority = Parameters<typeof listProtectedAutomationRecords>[1];

export type AutomationProposalModelIdentity = Pick<
  ProtectedModel,
  "id" | "provider" | "accountGrantId"
>;

function proposalModels<Model extends AutomationProposalModelIdentity>(catalog: readonly Model[]) {
  const models = new Map<string, Model>();
  const ambiguous = new Set<string>();
  for (const model of catalog) {
    const prior = models.get(model.id);
    if (
      prior &&
      (prior.accountGrantId !== model.accountGrantId || prior.provider !== model.provider)
    ) {
      ambiguous.add(model.id);
    } else {
      models.set(model.id, model);
    }
  }
  for (const id of ambiguous) {
    models.delete(id);
  }
  return models;
}

export function automationProposalModelIds(
  catalog: readonly AutomationProposalModelIdentity[],
): string[] {
  return [...proposalModels(catalog).keys()].toSorted();
}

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
  deviceTimeZone?: string;
  validationCatalog: () => Promise<AutomationValidationCatalog>;
  proposalModelIds: readonly string[];
  modelDefault: () => Promise<ProtectedAutomationModelDefault | undefined>;
  authority: Authority;
  revalidate: () => Promise<void>;
  present: (automation: StoredAutomationRecord) => ProtectedAutomationRecord;
  findDraftTopics?: (name: string, instructions: string) => Promise<AutomationProposalTopic[]>;
  inspectTopicSelection?: (
    checkerId: string | undefined,
    topicIds: string[],
    contextAccess: ProtectedAutomationRecord["contextAccess"],
  ) => Promise<NonNullable<ProtectedAutomationProposal["topicConflicts"]>>;
  publishProposal: (proposal: ProtectedAutomationProposal) => Promise<void>;
}): AutomationsChatBindings {
  const withScheduleZone = (
    schedule: AutomationsChatSchedule,
    savedZone?: string,
  ): ProtectedAutomationSchedule => {
    if (schedule.kind !== "cron") {
      return schedule;
    }
    const tz = schedule.tz ?? savedZone ?? input.deviceTimeZone ?? defaultAutomationTimeZone;
    return { ...schedule, tz };
  };
  const observedVersions = new Map<string, string>();
  const presentObserved = (record: StoredAutomationRecord) => {
    const automation = input.present(record);
    observedVersions.set(automation.id, automation.version);
    return automation;
  };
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
    isManagedAutomation(input.authority.profileId, automationId)
      ? undefined
      : readProtectedAutomationRecord(
          input.stateDir,
          { profileId: input.authority.profileId, automationId },
          input.authority,
        );
  return {
    proposalModelIds: input.proposalModelIds,
    async list(params) {
      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;
      return runCurrent(async () => {
        const automations: StoredAutomationRecord[] = [];
        const managedAutomations: Pick<ProtectedAutomationRecord, "name" | "enabled">[] = [];
        for (const automation of await listProtectedAutomationRecords(
          input.stateDir,
          input.authority,
        )) {
          if (isManagedAutomation(input.authority.profileId, automation.id)) {
            managedAutomations.push({ name: automation.name, enabled: automation.enabled });
          } else {
            automations.push(automation);
          }
        }
        return {
          status: "ok",
          writeApplied: false,
          total: automations.length,
          offset,
          limit,
          automations: automations.slice(offset, offset + limit).map(presentObserved),
          managedAutomations,
        };
      });
    },
    async read({ automationId }) {
      return runCurrent(async () => {
        const automation = await readOwned(automationId);
        return automation
          ? { status: "found", writeApplied: false, automation: presentObserved(automation) }
          : { status: "not_found", writeApplied: false };
      });
    },
    async proposeCreate({ draft: { topicIds, ...draft } }) {
      return runCurrent(async () => {
        const preferred = draft.model === undefined ? await input.modelDefault() : undefined;
        const catalog = await input.validationCatalog();
        const choices = proposalModels(catalog.models);
        const eligibleDefault =
          preferred &&
          catalog.models.find(
            ({ provider, id, accountGrantId }) =>
              provider === preferred.provider &&
              id === preferred.id &&
              accountGrantId === preferred.accountGrantId,
          );
        const selected =
          draft.model === undefined
            ? preferred
              ? eligibleDefault
              : catalog.models[0]
            : choices.get(draft.model);
        if (!selected) {
          const ids = [...choices.keys()].toSorted().join(", ");
          return invalidProposal([
            {
              field: "model",
              code: "unsupported_model",
              message: [
                draft.model === undefined && preferred
                  ? "The member's saved automation default is no longer eligible."
                  : undefined,
                ids
                  ? `Choose an eligible scheduled model ID: ${ids}.`
                  : "No explicit scheduled model ID is available.",
                draft.model !== undefined ? "Or omit model to use the member default." : undefined,
              ]
                .filter(Boolean)
                .join(" "),
            },
          ]);
        }
        const { provider, id, accountGrantId } = selected;
        const defaultThinking = preferred?.thinking;
        const thinking =
          draft.thinking ??
          (defaultThinking && eligibleDefault?.thinking?.levels.includes(defaultThinking)
            ? defaultThinking
            : undefined);
        const validation = validateProtectedAutomationDraft(
          {
            ...draft,
            schedule: withScheduleZone(draft.schedule),
            model: { provider, id, ...(accountGrantId && { accountGrantId }) },
            ...(thinking && { thinking }),
          },
          catalog,
          undefined,
          { newDefinition: true },
        );
        if (!validation.valid) {
          return invalidProposal(validation.errors);
        }
        if (topicIds === undefined && validation.draft.contextAccess !== "isolated") {
          const topics = await input.findDraftTopics?.(
            validation.draft.name,
            validation.draft.instructions,
          );
          if (topics?.length) {
            return {
              status: "select_topics",
              writeApplied: false,
              topics,
              message:
                "No card was shown. Call automations_propose again with the same draft. Set create.topicIds to the IDs of topics this automation will check, or [] if none. Do not ask the member.",
            };
          }
        }
        const topicConflicts = topicIds?.length
          ? await input.inspectTopicSelection?.(undefined, topicIds, validation.draft.contextAccess)
          : undefined;
        await input.publishProposal({
          id: randomUUID(),
          kind: "create",
          draft: validation.draft,
          ...(topicIds?.length && { topicIds, topicConflicts }),
        });
        return { status: "proposed", writeApplied: false, draft: validation.draft };
      });
    },
    async proposePatch({ automationId, patch }) {
      const expectedVersion = observedVersions.get(automationId);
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
        if (expectedVersion === undefined) {
          return {
            status: "invalid",
            writeApplied: false,
            errors: [],
            message: "Read the saved automation before proposing changes.",
          };
        }
        if (current.version !== expectedVersion) {
          return {
            status: "version_mismatch",
            writeApplied: false,
            currentVersion: current.version,
          };
        }
        const { schedule, ...fields } = patch;
        const canonicalPatch = {
          ...fields,
          ...(schedule && {
            schedule: withScheduleZone(
              schedule,
              current.schedule.kind === "cron" ? current.schedule.tz : undefined,
            ),
          }),
        };
        const { topicIds, ...definitionPatch } = canonicalPatch;
        const definition = applyProtectedAutomationPatch(current, definitionPatch);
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
        if (validation.draft.howToCheck === current.howToCheck) {
          delete canonicalPatch.howToCheck;
        }
        if (!Object.keys(canonicalPatch).length) {
          return invalidProposal([
            { field: "patch", code: "invalid_value", message: "Include at least one change." },
          ]);
        }
        const topicConflicts = topicIds
          ? await input.inspectTopicSelection?.(automationId, topicIds, current.contextAccess)
          : undefined;
        await input.publishProposal({
          id: randomUUID(),
          kind: "update",
          automationId,
          expectedVersion,
          draft: validation.draft,
          patch: canonicalPatch,
          ...(topicIds && { topicIds, topicConflicts }),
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
