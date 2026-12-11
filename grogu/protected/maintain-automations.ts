import { isDeepStrictEqual } from "node:util";
import type { ProtectedModel } from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  ProtectedAutomationIdSchema,
  ProtectedAutomationPatchRequestSchema,
  protectedAutomationIntradayLimits,
  protectedAutomationPacingLimits,
} from "../../packages/gateway-protocol/src/protected-automation.js";
import { createProtectedAgentCatalog } from "./agents.js";
import {
  listProtectedAutomationLifecycleRuns,
  writeProtectedAutomationLifecycle,
  type ProtectedAutomationLifecycleAuthority,
} from "./automation-lifecycle-store.js";
import { readProtectedAutomationRunRecord } from "./automation-results-read.js";
import {
  createProtectedAutomationRecord,
  listOwnedProtectedAutomationStorageRecords,
  projectProtectedAutomationRecord,
  readOwnedProtectedAutomationStorageRecord,
  saveProtectedAutomationPatch,
} from "./automations-store.js";
import {
  createProtectedAutomationCatalog,
  validateProtectedAutomationDraft,
} from "./automations.js";
import {
  maintenanceEmail,
  refuseMaintenance as refuse,
  withOfflineProtectedMember,
} from "./maintain-member.js";
import { createProtectedModelAccounts } from "./model-accounts.js";
import { createProtectedCopilotModelLookup, withThinking } from "./models.js";
import { sparky, type parseRuntimeSettings } from "./settings.js";

const emailSchema = Type.String({ minLength: 1, maxLength: 254 });
const inputSchema = Type.Union([
  Type.Object(
    {
      operation: Type.Literal("inspect"),
      email: emailSchema,
      automationId: Type.Optional(ProtectedAutomationIdSchema),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("create"),
      email: emailSchema,
      automationId: ProtectedAutomationIdSchema,
      definition: Type.Unknown(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("prune-unlinked-runs"),
      email: emailSchema,
      automationId: ProtectedAutomationIdSchema,
      beforeMs: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("patch"),
      email: emailSchema,
      automationId: ProtectedAutomationIdSchema,
      expectedVersion: Type.String({ pattern: "^[1-9][0-9]*$", maxLength: 16 }),
      patch: Type.Omit(ProtectedAutomationPatchRequestSchema, ["contextAccess"], {
        additionalProperties: false,
      }),
    },
    { additionalProperties: false },
  ),
]);

type MemberAuthority = { profileId: string; assertCurrent(): void; revalidate(): Promise<void> };

/** The member's own ready server Copilot account supplies the same personal models as HTTP. */
async function memberCopilotModels(
  stateDir: string,
  authority: MemberAuthority,
): Promise<ProtectedModel[]> {
  const accounts = createProtectedModelAccounts(stateDir, () => {});
  if (!accounts.available() || (await accounts.status(authority)).status !== "ready") {
    return [];
  }
  const account = await accounts.prepare(authority);
  const models = await createProtectedCopilotModelLookup()(account.credential, {
    profileId: account.requestProfileId,
    signal: AbortSignal.timeout(60_000),
    revalidate: account.revalidate,
    invalidate: account.invalidate,
  });
  account.assertCurrent();
  return models.map(({ model }) => model);
}

/** One offline operation. No identity, profile, access policy, or run is created here. */
export async function maintainProtectedAutomations(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
  options: { personalModels?: typeof memberCopilotModels } = {},
) {
  if (
    !Value.Check(inputSchema, input) ||
    (input.operation === "patch" && Object.keys(input.patch).length === 0)
  ) {
    refuse(
      "invalid_input",
      "Supply one inspect, create, patch, or prune-unlinked-runs JSON object.",
    );
  }
  const email = maintenanceEmail(input.email);
  const { stateDir } = settings;
  return withOfflineProtectedMember(
    settings,
    email,
    "automation maintenance",
    async ({ profileId, authority, assertCurrent, revalidate, recovery, openStorage }) => {
      const agents = createProtectedAgentCatalog();
      if (input.operation === "prune-unlinked-runs") {
        const { automationId, beforeMs } = input;
        if (beforeMs > Date.now()) {
          refuse("invalid_input", "The prune cutoff cannot be in the future.");
        }
        if (!(await readOwnedProtectedAutomationStorageRecord(stateDir, automationId, authority))) {
          refuse("not_found", "No owned automation matches this ID.");
        }
        const { chats, storage } = await openStorage(agents);
        // The offline state owner excludes chat writers until the lifecycle transaction settles.
        const liveRunChatIds = await chats.readAutomationRunChatIds(authority, automationId);
        if (!liveRunChatIds) {
          refuse("conflict", "Some automation chats cannot be attributed to this member.");
        }
        const unexpectedAllocation = async () =>
          refuse("unexpected_write", "Pruning cannot allocate stored data.");
        const result = await writeProtectedAutomationLifecycle(
          stateDir,
          { kind: "prune-unlinked-runs", profileId, automationId, beforeMs, liveRunChatIds },
          {
            ...authority,
            enrollPublication: recovery.enrollPublication,
            retainUncertainCommit: recovery.retainUncertainCommit,
            reserveStorage: unexpectedAllocation,
            reserveReplacement: unexpectedAllocation,
            reserveBatchReplacement: unexpectedAllocation,
            reserveRecipient: unexpectedAllocation,
            retireStorage: (entries) =>
              storage.retiredStoredData(entries.map((removed) => ({ removed }))),
          },
        );
        if (result.status === "unchanged") {
          return { operation: input.operation, pruned: 0 };
        }
        if (result.status !== "committed" || result.pruned === undefined) {
          refuse(
            result.status,
            result.status === "conflict"
              ? "A legacy automation chat cannot be matched to an exact run."
              : result.status === "busy"
                ? "This automation has queued or active work. Settle it before pruning."
                : "This automation could not be pruned. Inspect its current state before retrying.",
          );
        }
        return { operation: input.operation, pruned: result.pruned };
      }
      // Inspection stays offline; writes admit the member's own personal models like HTTP does.
      const personalModels =
        input.operation === "inspect"
          ? []
          : await (options.personalModels ?? memberCopilotModels)(stateDir, authority);
      const baseCatalog = createProtectedAutomationCatalog({
        agents: { defaultAgentId: agents.defaultAgentId, agents: agents.list() },
        models: [withThinking(sparky, { ...sparky, reasoning: true }), ...personalModels],
        personalModelsAvailable: personalModels.length > 0,
        calendarDraftValidationAvailable: true,
        persistenceAvailable: true,
      });
      if (!baseCatalog) {
        refuse("catalog_unavailable", "The automation catalog is unavailable.");
      }
      const catalog = {
        ...baseCatalog,
        schedule: {
          ...baseCatalog.schedule,
          pacing: protectedAutomationPacingLimits,
          intraday: protectedAutomationIntradayLimits,
        },
      };
      if (input.operation === "inspect") {
        const owned = input.automationId
          ? [
              await readOwnedProtectedAutomationStorageRecord(
                stateDir,
                input.automationId,
                authority,
              ),
            ]
          : await listOwnedProtectedAutomationStorageRecords(stateDir, authority);
        const automations = [];
        for (const record of owned) {
          if (!record) {
            refuse("not_found", "No owned automation matches this ID.");
          }
          const history = await listProtectedAutomationLifecycleRuns(
            stateDir,
            record.id,
            authority,
          );
          if (!history) {
            refuse("not_found", "The owned automation history is unavailable.");
          }
          const runs = history.slice(0, 5);
          const results = [];
          for (const run of runs) {
            if (run.resultId) {
              results.push(
                (
                  await readProtectedAutomationRunRecord(
                    stateDir,
                    { automationId: record.id, id: run.resultId },
                    authority,
                  )
                ).run,
              );
            }
          }
          automations.push({
            ...projectProtectedAutomationRecord(record),
            visibility: record.visibility,
            runs,
            results,
          });
        }
        assertCurrent();
        return { operation: "inspect", profileId, catalog, automations };
      }
      const validation =
        input.operation === "create"
          ? validateProtectedAutomationDraft(input.definition, catalog)
          : undefined;
      if (validation && !validation.valid) {
        refuse(
          "invalid_definition",
          validation.errors.map((error) => `${error.field}: ${error.message}`).join(" "),
        );
      }
      if (input.operation === "create" && validation?.valid) {
        const existing = await readOwnedProtectedAutomationStorageRecord(
          stateDir,
          input.automationId,
          authority,
        );
        if (existing) {
          if (!isDeepStrictEqual(existing.definition, validation.draft)) {
            refuse(
              "id_conflict",
              "This ID already has a different definition. Inspect it before patching.",
            );
          }
          assertCurrent();
          return {
            operation: "create",
            status: "exists",
            automation: projectProtectedAutomationRecord(existing),
          };
        }
      }
      const { chats, storage, limit } = await openStorage(agents);
      const admitStorage = async () => {
        await revalidate();
        return storage(profileId, assertCurrent, "automation", await limit());
      };
      if (input.operation === "create" && validation?.valid) {
        const admitted = await admitStorage();
        try {
          await revalidate();
          const automation = await createProtectedAutomationRecord(
            stateDir,
            {
              profileId,
              automationId: input.automationId,
              definition: validation.draft,
              now: Date.now(),
            },
            authority,
            admitted,
            {
              hasRunHistory: (id) => chats.hasAutomationRunHistory(authority, id),
              enrollPublication: recovery.enrollPublication,
              retainUncertainCreateCommit: recovery.retainUncertainCreateCommit,
              // The offline owner awaits reconciliation before closing its worker below.
              reconcile: () => {},
            },
          );
          if (!automation) {
            refuse("member_inactive", "The member cannot create automations.");
          }
          assertCurrent();
          return { operation: "create", status: "created", automation };
        } finally {
          admitted.release();
        }
      }
      if (input.operation !== "patch") {
        refuse("invalid_definition", "Supply a valid automation definition.");
      }
      const lifecycle: ProtectedAutomationLifecycleAuthority = {
        ...authority,
        enrollPublication: recovery.enrollPublication,
        retainUncertainCommit: recovery.retainUncertainCommit,
        reserveStorage: async (bytes) => {
          await revalidate();
          return storage.reserveStoredData(profileId, assertCurrent, bytes, await limit());
        },
        reserveReplacement: async (change) => {
          await revalidate();
          return storage.reserveStoredDataReplacement(
            profileId,
            assertCurrent,
            change,
            await limit(),
          );
        },
        reserveBatchReplacement: async (change) => {
          await revalidate();
          return storage.reserveStoredDataBatchReplacement(
            profileId,
            assertCurrent,
            change,
            await limit(),
          );
        },
        reserveRecipient: async () =>
          refuse("unexpected_write", "Provisioning cannot write to another member."),
        retireStorage: (entries) => {
          if (entries.length) {
            refuse("unexpected_write", "Provisioning cannot retire stored data.");
          }
        },
      };
      const saved = await saveProtectedAutomationPatch(
        stateDir,
        {
          automationId: input.automationId,
          expectedVersion: input.expectedVersion,
          patch: input.patch,
          catalog,
          retainedAgent: agents.get,
        },
        authority,
        {
          revalidate,
          admitStorage,
          // Offline exclusive ownership substitutes for a running listener, not for provisioning.
          schedulerAvailable: true,
          provision: async () => {
            const provisioned = await writeProtectedAutomationLifecycle(
              stateDir,
              {
                kind: "provision",
                profileId,
                automationId: input.automationId,
              },
              lifecycle,
            );
            if (provisioned.status !== "committed" && provisioned.status !== "unchanged") {
              refuse("automation_unavailable", "The automation cannot be provisioned.");
            }
          },
        },
      );
      if (saved.status !== "updated") {
        refuse(
          saved.status,
          saved.status === "invalid"
            ? saved.validation.errors.map((error) => `${error.field}: ${error.message}`).join(" ")
            : "The automation was not patched. Inspect its current state before retrying.",
        );
      }
      assertCurrent();
      return { operation: "patch", ...saved };
    },
  );
}
