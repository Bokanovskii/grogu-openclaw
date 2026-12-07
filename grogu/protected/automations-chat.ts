import { isDeepStrictEqual } from "node:util";
import type { ProtectedAuthoringTurnEvent } from "../../packages/gateway-protocol/src/protected-authoring.js";
import type {
  ProtectedAutomationDraft,
  ProtectedAutomationRecord,
} from "../../packages/gateway-protocol/src/protected.js";
import type {
  AutomationsAuthoringBindings,
  AutomationsChatBindings,
  AutomationsChatListParameters,
  AutomationsChatProposePatchParameters,
  AutomationsChatUpdateParameters,
} from "./automations-chat/contract.js";
import {
  AUTOMATIONS_RUN_REFUSALS,
  isAutomationsChatProposalPatch,
} from "./automations-chat/contract.js";
import {
  createProtectedAutomationRecord,
  listProtectedAutomationRecords,
  readProtectedAutomationRecord,
  saveProtectedAutomationPatch,
  type ProtectedAutomationCreationSafety,
  type SaveProtectedAutomationPatchResult,
  type StoredAutomationRecord,
} from "./automations-store.js";
import {
  applyProtectedAutomationPatch,
  validateProtectedAutomationDraft,
  type AutomationValidationCatalog,
} from "./automations.js";
import { ProtectedError, publicError } from "./errors.js";
import { assertMemberAutomationEditable, isManagedResearchAutomation } from "./managed-research.js";

type Authority = Parameters<typeof listProtectedAutomationRecords>[1];
type AdmitStorage = () => Promise<
  NonNullable<Parameters<typeof createProtectedAutomationRecord>[3]> &
    Awaited<
      ReturnType<NonNullable<Parameters<typeof saveProtectedAutomationPatch>[3]["admitStorage"]>>
    >
>;
type AuthoringEvent = Extract<
  ProtectedAuthoringTurnEvent,
  { type: "automation-draft-update" | "automation-saved" | "automation-save-refused" }
>;

/** Turns the shared PATCH owner's result into a tool result; only "updated" wrote anything. */
function applyUpdate(
  savePatch: (
    input: AutomationsChatUpdateParameters,
  ) => Promise<SaveProtectedAutomationPatchResult>,
  present: (automation: StoredAutomationRecord) => ProtectedAutomationRecord,
): NonNullable<AutomationsChatBindings["update"]> {
  return async (params) => {
    let saved: SaveProtectedAutomationPatchResult;
    try {
      saved = await savePatch(params);
    } catch (error) {
      if (publicError(error).code === "research_managed") {
        return { status: "unavailable", writeApplied: false, reason: "research_managed" };
      }
      throw error;
    }
    switch (saved.status) {
      case "updated":
        return { status: "updated", writeApplied: true, automation: present(saved.automation) };
      case "invalid":
        return { status: "invalid", writeApplied: false, errors: saved.validation.errors };
      case "version_mismatch":
        return {
          status: "version_mismatch",
          writeApplied: false,
          ...(saved.currentVersion ? { currentVersion: saved.currentVersion } : {}),
        };
      case "automation_busy":
        return { status: "unavailable", writeApplied: false, reason: "automation_busy" };
      case "scheduler_required":
        return { status: "unavailable", writeApplied: false, reason: "scheduler_unavailable" };
      case "storage_unavailable":
        return { status: "unavailable", writeApplied: false, reason: "storage_unavailable" };
      case "member_inactive":
        throw new ProtectedError(403, "member_inactive", "This member no longer has access.");
      case "not_found":
        return { status: "not_found", writeApplied: false };
    }
    throw new Error("Unexpected automation patch result");
  };
}

function applyRun(
  runNow: (automationId: string) => Promise<{ runId: string | null } | undefined>,
): NonNullable<AutomationsChatBindings["run"]> {
  return async ({ automationId }) => {
    try {
      const queued = await runNow(automationId);
      return queued
        ? {
            status: "queued",
            writeApplied: true,
            ...(queued.runId ? { runId: queued.runId } : {}),
          }
        : { status: "not_found", writeApplied: false };
    } catch (error) {
      const reason = AUTOMATIONS_RUN_REFUSALS.find((code) => code === publicError(error).code);
      if (reason) {
        return { status: "unavailable", writeApplied: false, reason };
      }
      throw error;
    }
  };
}

export function createProtectedAutomationsChatBindings(input: {
  stateDir: string;
  catalog: AutomationValidationCatalog;
  authority: Authority;
  revalidate: () => Promise<void>;
  present: (automation: StoredAutomationRecord) => ProtectedAutomationRecord;
  start?: AutomationsChatBindings["start"];
  /** The shared member "run now"; undefined when the member owns no such automation. */
  runNow?: (automationId: string) => Promise<{ runId: string | null } | undefined>;
  /** The shared member automation edit; present when this chat may apply edits. */
  savePatch?: (
    input: AutomationsChatUpdateParameters,
  ) => Promise<SaveProtectedAutomationPatchResult>;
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
    ...(input.start ? { start: input.start } : {}),
    ...(input.savePatch ? { update: applyUpdate(input.savePatch, input.present) } : {}),
    ...(input.runNow ? { run: applyRun(input.runNow) } : {}),
    async list(params: AutomationsChatListParameters) {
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
          ? {
              status: "found" as const,
              writeApplied: false as const,
              automation: input.present(automation),
            }
          : { status: "not_found" as const, writeApplied: false as const };
      });
    },
    async proposeCreate({ draft }) {
      return runCurrent(async () => {
        const validation = validateProtectedAutomationDraft(draft, input.catalog);
        if (!validation.valid) {
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: validation.errors,
          };
        }
        return {
          status: "proposed" as const,
          writeApplied: false as const,
          draft: validation.draft,
        };
      });
    },
    async proposePatch(params: AutomationsChatProposePatchParameters) {
      return runCurrent(async () => {
        const { automationId, expectedVersion, patch } = params;
        if (!isAutomationsChatProposalPatch(patch)) {
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: [
              {
                field: "patch",
                code: "invalid_value",
                message: "Enter a valid set of proposed changes.",
              },
            ],
          };
        }
        const current = await readOwned(automationId);
        if (!current) {
          return { status: "not_found" as const, writeApplied: false as const };
        }
        if (!isExpectedVersion(expectedVersion) || current.version !== expectedVersion) {
          return {
            status: "version_mismatch" as const,
            writeApplied: false as const,
            currentVersion: current.version,
          };
        }
        if (current.enabled) {
          return {
            status: "unavailable" as const,
            writeApplied: false as const,
            reason: "automation_active" as const,
          };
        }
        const definition = applyProtectedAutomationPatch(current, patch);
        const validation = validateProtectedAutomationDraft(definition, input.catalog, {
          id: current.agentId,
        });
        if (!validation.valid) {
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: validation.errors,
          };
        }
        return {
          status: "proposed" as const,
          writeApplied: false as const,
          automationId,
          expectedVersion,
          draft: validation.draft,
        };
      });
    },
  };
}

/**
 * One authoring turn over the submitted draft. Draft updates do not create an automation; only an explicit save of
 * exactly the revision sent this turn writes a paused record. An unsaved chat's record id is its
 * chat id, so a retried first save finds the same record instead of creating another.
 */
export function createProtectedAutomationAuthoringBindings(input: {
  stateDir: string;
  catalog: AutomationValidationCatalog;
  retainedAgent: (agentId: string) => { id: string } | undefined;
  authority: Authority;
  revalidate: () => Promise<void>;
  present: (automation: StoredAutomationRecord) => ProtectedAutomationRecord;
  chatId: string;
  boundAutomationId?: string;
  sent: { draft: ProtectedAutomationDraft; draftRevision: string; automationVersion?: string };
  modelSettings: boolean;
  admitStorage: AdmitStorage;
  creationSafety: ProtectedAutomationCreationSafety;
  defaultIsolated: boolean;
  bind: (automation: StoredAutomationRecord) => Promise<boolean>;
  publish: (event: AuthoringEvent) => Promise<void>;
}): AutomationsAuthoringBindings {
  assertMemberAutomationEditable(
    input.authority.profileId,
    input.boundAutomationId ?? input.chatId,
  );
  // The agent runtime may run one message's tool calls in parallel; serialize them so the
  // turn-local revision chain and save decision observe every earlier call.
  let previous: Promise<unknown> = Promise.resolve();
  const runCurrent = <T>(run: () => Promise<T>): Promise<T> => {
    const current = previous.then(async () => {
      input.authority.assertCurrent();
      await input.revalidate();
      input.authority.assertCurrent();
      const result = await run();
      await input.revalidate();
      input.authority.assertCurrent();
      return result;
    });
    previous = current.catch(() => undefined);
    return current;
  };
  const readSaved = async () => {
    const automationId = input.boundAutomationId ?? input.chatId;
    const automation = await readProtectedAutomationRecord(
      input.stateDir,
      { profileId: input.authority.profileId, automationId },
      input.authority,
    );
    return automation ? input.present(automation) : null;
  };
  const validate = (draft: ProtectedAutomationDraft, saved: ProtectedAutomationRecord | null) =>
    validateProtectedAutomationDraft(
      draft,
      input.catalog,
      saved ? input.retainedAgent(saved.agentId) : undefined,
    );
  let draftRevision = BigInt(input.sent.draftRevision);
  let draft = input.sent.draft;
  let saved:
    | Extract<Awaited<ReturnType<AutomationsAuthoringBindings["save"]>>, { status: "saved" }>
    | undefined;
  const refuse = async (
    reason: Extract<AuthoringEvent, { type: "automation-save-refused" }>["reason"],
    currentVersion?: string,
  ) => {
    await input.publish({
      type: "automation-save-refused",
      draftRevision: input.sent.draftRevision,
      reason,
      ...(currentVersion ? { currentVersion } : {}),
    });
    return {
      status: "refused" as const,
      writeApplied: false as const,
      reason: reason === "invalid" ? ("unavailable" as const) : reason,
    };
  };
  const create = async (definition: ProtectedAutomationDraft) => {
    const storage = await input.admitStorage();
    try {
      return await createProtectedAutomationRecord(
        input.stateDir,
        {
          profileId: input.authority.profileId,
          definition,
          now: Date.now(),
          automationId: input.chatId,
        },
        input.authority,
        storage,
        input.creationSafety,
      );
    } finally {
      storage.release();
    }
  };
  return {
    authoring: "automation",
    async read() {
      return runCurrent(async () => ({
        status: "ok" as const,
        writeApplied: false as const,
        draftRevision: String(draftRevision),
        draft,
        saved: await readSaved(),
      }));
    },
    async update(params) {
      return runCurrent(async () => {
        if (
          params.draft.pacing !== undefined &&
          !isDeepStrictEqual(params.draft.pacing, draft.pacing)
        ) {
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: [
              {
                field: "pacing",
                code: "invalid_value",
                message: "Only the member can change the next-check bounds.",
              },
            ],
          };
        }
        if (
          params.draft.contextAccess !== undefined &&
          params.draft.contextAccess !== draft.contextAccess
        ) {
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: [
              {
                field: "contextAccess",
                code: "invalid_value",
                message: "Only the member can change this draft's context access.",
              },
            ],
          };
        }
        const researchTopicIds = params.draft.researchTopicIds ?? draft.researchTopicIds;
        const validation = validate(
          {
            ...params.draft,
            ...(draft.contextAccess ? { contextAccess: draft.contextAccess } : {}),
            ...(draft.pacing ? { pacing: draft.pacing } : {}),
            ...(researchTopicIds ? { researchTopicIds } : {}),
          },
          await readSaved(),
        );
        if (!validation.valid) {
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: validation.errors,
          };
        }
        const updatedDraft =
          researchTopicIds?.length === 0
            ? { ...validation.draft, researchTopicIds: [] }
            : validation.draft;
        const base = draftRevision;
        const next = base + 1n;
        if (String(next).length > 16) {
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: [
              {
                field: "draft",
                code: "invalid_value",
                message: "Reload the draft before editing it.",
              },
            ],
          };
        }
        await input.publish({
          type: "automation-draft-update",
          baseDraftRevision: String(base),
          draftRevision: String(next),
          draft: updatedDraft,
        });
        draftRevision = next;
        draft = updatedDraft;
        return {
          status: "draft_updated" as const,
          writeApplied: false as const,
          draftRevision: String(next),
          draft,
        };
      });
    },
    async save(params) {
      return runCurrent(async () => {
        if (saved) {
          return saved;
        }
        if (
          (params.draftRevision !== undefined &&
            params.draftRevision !== input.sent.draftRevision) ||
          draftRevision !== BigInt(input.sent.draftRevision)
        ) {
          return refuse("draft_changed");
        }
        const placeholders = placeholderFields(input.sent.draft);
        if (placeholders.length > 0) {
          await refuse("invalid");
          return {
            status: "invalid" as const,
            writeApplied: false as const,
            errors: placeholders.map((field) => ({
              field,
              code: "placeholder",
              message: "Replace the [bracketed] placeholder with real details before saving.",
            })),
          };
        }
        let automation: ProtectedAutomationRecord | undefined;
        if (input.boundAutomationId === undefined) {
          const validation = validate(input.sent.draft, null);
          if (!validation.valid) {
            await refuse("invalid");
            return {
              status: "invalid" as const,
              writeApplied: false as const,
              errors: validation.errors,
            };
          }
          const definition =
            input.defaultIsolated && validation.draft.contextAccess === undefined
              ? { ...validation.draft, contextAccess: "isolated" as const }
              : validation.draft;
          const created = await create(definition);
          if (!created) {
            return refuse("unavailable");
          }
          automation = input.present(created);
          // A retried first save finds the record an interrupted save created; it is only this
          // revision's save when the stored definition still equals the sent draft.
          if (!(await input.bind(created)) || !savesDraft(created, definition)) {
            return refuse("version_mismatch", automation.version);
          }
        } else {
          if (input.sent.automationVersion === undefined) {
            return refuse("version_mismatch");
          }
          const { draft: sentDraft } = input.sent;
          const result = await saveProtectedAutomationPatch(
            input.stateDir,
            {
              automationId: input.boundAutomationId,
              expectedVersion: input.sent.automationVersion,
              patch: {
                name: sentDraft.name,
                instructions: sentDraft.instructions,
                whenToNotify: sentDraft.whenToNotify,
                doneWhen: sentDraft.doneWhen ?? null,
                agentId: sentDraft.agentId,
                model: sentDraft.model,
                thinking: sentDraft.thinking ?? null,
                ...(input.modelSettings
                  ? {
                      contextSize: sentDraft.contextSize ?? null,
                      fallbackModel: sentDraft.fallbackModel ?? null,
                    }
                  : {}),
                schedule: sentDraft.schedule,
                ...(sentDraft.researchTopicIds !== undefined
                  ? { researchTopicIds: sentDraft.researchTopicIds }
                  : {}),
                ...(input.catalog.schedule.pacing ? { pacing: sentDraft.pacing ?? null } : {}),
              },
              catalog: input.catalog,
              retainedAgent: input.retainedAgent,
            },
            input.authority,
            { revalidate: input.revalidate, admitStorage: input.admitStorage },
          );
          switch (result.status) {
            case "updated":
              automation = input.present(result.automation);
              break;
            case "invalid":
              await refuse("invalid");
              return {
                status: "invalid" as const,
                writeApplied: false as const,
                errors: result.validation.errors,
              };
            case "version_mismatch":
              return refuse("version_mismatch", result.currentVersion);
            case "not_found":
              return refuse("not_found");
            case "scheduler_required":
            case "automation_busy":
              return refuse("automation_active");
            default:
              return refuse("unavailable");
          }
        }
        input.authority.assertCurrent();
        await input.publish({
          type: "automation-saved",
          draftRevision: input.sent.draftRevision,
          automation,
        });
        saved = { status: "saved" as const, writeApplied: true as const, automation };
        return saved;
      });
    },
  };
}

/** Whether a stored record is exactly this validated draft, as a retried keyed create finds it. */
// Starter and blank drafts mark details the member still has to supply as `[...]`; Markdown links
// are not placeholders.
const placeholderPattern = /\[[^[\]\n]+\](?!\()/u;

function placeholderFields(draft: ProtectedAutomationDraft) {
  return (["name", "instructions", "whenToNotify", "doneWhen"] as const).filter((field) => {
    const value = draft[field];
    return typeof value === "string" && placeholderPattern.test(value);
  });
}

export function savesDraft(automation: StoredAutomationRecord, draft: ProtectedAutomationDraft) {
  const definition = definitionOf(automation);
  return isDeepStrictEqual(
    definition,
    withoutUndefined(
      draft.contextAccess === undefined && automation.contextAccess === "isolated"
        ? { ...draft, contextAccess: "isolated" }
        : draft,
    ),
  );
}

function withoutUndefined<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function definitionOf(automation: StoredAutomationRecord) {
  return withoutUndefined(applyProtectedAutomationPatch(automation, {}));
}

function isExpectedVersion(value: string) {
  return /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value));
}
