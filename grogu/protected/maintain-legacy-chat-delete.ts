import { Type } from "typebox";
import { Value } from "typebox/value";
import type { SessionEntry } from "../../src/config/sessions/types.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import { uuidPattern } from "../../src/state/protected-feedback.js";
import { createProtectedAgentCatalog } from "./agents.js";
import {
  readProtectedAutomationRunChat,
  writeProtectedAutomationLifecycle,
  type ProtectedAutomationLifecycleAuthority,
} from "./automation-lifecycle-store.js";
import { listOwnedProtectedAutomationStorageRecords } from "./automations-store.js";
import { retireProtectedChatAssets } from "./chat-deletion.js";
import { refuseMaintenance, withOfflineProtectedMember } from "./maintain-member.js";
import { createProtectedMemberArtifacts } from "./member-artifacts.js";
import type { parseRuntimeSettings } from "./settings.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

const inventorySchema = Type.Object(
  {
    profileId: Type.String({ pattern: uuidPattern.source }),
    cutoffMs: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    inspect: Type.Optional(Type.Literal(true)),
    chats: Type.Array(
      Type.Object(
        {
          id: Type.String({ pattern: uuidPattern.source }),
          version: Type.String({ pattern: "^[0-9]{1,16}$" }),
        },
        { additionalProperties: false },
      ),
      { maxItems: 100 },
    ),
  },
  { additionalProperties: false },
);

export async function deleteRetiredProtectedChats(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (!Value.Check(inventorySchema, input) || input.cutoffMs >= Date.now()) {
    refuseMaintenance(
      "invalid_input",
      "Supply one profile, a past cutoff, and exact chat versions.",
    );
  }
  const { profileId, cutoffMs } = input;
  const selected = new Map(input.chats.map(({ id, version }) => [id, version]));
  if (selected.size !== input.chats.length) {
    refuseMaintenance("invalid_input", "Each chat must occur once in the deletion inventory.");
  }
  const assertLegacy = (entry: SessionEntry, version: string) => {
    if (
      entry.protectedSdkJournal ||
      entry.protectedSdkJournalPending ||
      entry.updatedAt > cutoffMs ||
      String(entry.updatedAt) !== version
    ) {
      refuseMaintenance(
        "legacy_chat_changed",
        "A selected chat has a native journal or changed since the approved inventory.",
      );
    }
  };
  const counts = {
    selected: selected.size,
    deleted: 0,
    retainedFiles: 0,
    oldRuns: 0,
    deletedRuns: 0,
  };
  try {
    await withOfflineProtectedMember(
      settings,
      { profileId },
      "deleting retired legacy chats",
      async ({ authority, recovery, openStorage, withFiles }) => {
        const { chats, storage } = await openStorage(createProtectedAgentCatalog());
        const artifacts = createProtectedMemberArtifacts({ stateDir: settings.stateDir, chats });
        const removals: { id: string; version: string; side: boolean }[] = [];
        const runChats = new Map<string, string>();
        for (const [id, version] of selected) {
          const entry = await chats.readEntry(authority, id);
          assertLegacy(entry, version);
          removals.push({ id, version, side: entry.protectedSideParentId !== undefined });
          if (entry.protectedAutomationRunId) {
            if (runChats.has(entry.protectedAutomationRunId)) {
              refuseMaintenance("legacy_run_unbound", "Multiple chats claim the same automation.");
            }
            runChats.set(entry.protectedAutomationRunId, id);
          }
        }
        for (const { id, side } of await chats.list(authority)) {
          if (side && selected.has(side.parentId) && !selected.has(id)) {
            refuseMaintenance(
              "legacy_chat_changed",
              "A selected parent has an unlisted side chat.",
            );
          }
        }
        const histories = new Map<string, { automationId: string; count: number }>();
        const context = captureProtectedStateWorkerContext(settings.stateDir);
        for (const { id: automationId } of await listOwnedProtectedAutomationStorageRecords(
          settings.stateDir,
          authority,
        )) {
          const binding = await readProtectedAutomationRunChat(
            settings.stateDir,
            automationId,
            authority,
          );
          const selectedChatId = runChats.get(automationId);
          if (
            !binding ||
            (selectedChatId && binding.runChatId && binding.runChatId !== selectedChatId) ||
            (selectedChatId && !binding.runChatId && binding.stateCiphertext)
          ) {
            refuseMaintenance(
              "legacy_run_unbound",
              "An automation run chat binding is unavailable or changed.",
            );
          }
          if (binding.runChatId && !selectedChatId) {
            const entry = await chats.readEntry(authority, binding.runChatId);
            if (!entry.protectedSdkJournal && !entry.protectedSdkJournalPending) {
              refuseMaintenance(
                "legacy_run_unbound",
                "A legacy automation run chat is missing from the approved inventory.",
              );
            }
            continue;
          }
          await authority.revalidate();
          const history = await runOpenClawStateWorkerOperation(
            context,
            (scope) =>
              scope.execute({
                type: "protectedAutomationResults.inspectLegacy",
                input: {
                  profileId,
                  automationId,
                  cutoffMs,
                  requireEmpty: selectedChatId && !binding.runChatId ? true : undefined,
                  chat:
                    selectedChatId && binding.runChatId
                      ? {
                          sessionId: selectedChatId,
                          sessionKey: chats.scope(authority, selectedChatId).sessionKey,
                        }
                      : undefined,
                },
              }),
            {
              assertCurrent: () => {
                context.admission.assertCurrent();
                authority.assertCurrent();
              },
            },
          );
          authority.assertCurrent();
          if (history.status === "unbound") {
            refuseMaintenance(
              "legacy_run_unbound",
              "Old automation history has no matching run chat.",
            );
          }
          if (history.status === "changed") {
            refuseMaintenance(
              "legacy_run_changed",
              "An automation has newer, unsettled, or unverified run history.",
            );
          }
          if (selectedChatId) {
            runChats.delete(automationId);
            if (binding.runChatId) {
              histories.set(selectedChatId, { automationId, count: history.count });
              counts.oldRuns += history.count;
            }
          }
        }
        if (runChats.size) {
          refuseMaintenance(
            "legacy_run_unbound",
            "A selected run chat has no owned automation binding.",
          );
        }
        if (input.inspect) {
          return;
        }
        const unexpectedWrite = async (): Promise<never> => {
          throw new Error("Deleting legacy history must not reserve storage.");
        };
        const lifecycle: ProtectedAutomationLifecycleAuthority = {
          ...authority,
          enrollPublication: recovery.enrollPublication,
          retainUncertainCommit: recovery.retainUncertainCommit,
          reserveStorage: unexpectedWrite,
          reserveReplacement: unexpectedWrite,
          reserveBatchReplacement: unexpectedWrite,
          reserveRecipient: unexpectedWrite,
          retireStorage: (entries) =>
            storage.retiredStoredData(entries.map((removed) => ({ removed }))),
        };
        // Side chats are one level deep; retire them before their parent.
        for (const { id, version } of removals.toSorted(
          (a, b) => Number(b.side) - Number(a.side),
        )) {
          await authority.revalidate();
          await chats.delete(authority, id, version, async (entry) => {
            assertLegacy(entry, version);
            const result = await retireProtectedChatAssets({
              stateDir: settings.stateDir,
              authority,
              artifacts,
              withFiles,
              accounting: storage,
              chatIds: [id],
            });
            counts.retainedFiles += result.retainedArtifacts;
            const history = histories.get(id);
            if (history) {
              // Keep the exact chat as a witness until history settles, after asset cleanup.
              const retired = await writeProtectedAutomationLifecycle(
                settings.stateDir,
                { kind: "delete", automationId: history.automationId, profileId, legacyChatId: id },
                lifecycle,
              );
              if (retired.status !== "committed") {
                refuseMaintenance(
                  "legacy_run_changed",
                  "Legacy automation history deletion did not settle.",
                );
              }
              counts.deletedRuns += history.count;
            }
          });
          counts.deleted++;
        }
      },
    );
    return counts;
  } finally {
    process.stderr.write(
      `${JSON.stringify({ event: "protected.legacyChatDeletion", ...counts })}\n`,
    );
  }
}
