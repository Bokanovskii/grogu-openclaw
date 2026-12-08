import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { resolveSecretRefString } from "../../src/secrets/resolve.js";
import { uuidPattern } from "../../src/state/protected-feedback.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { refuseMaintenance, withOfflineProtectedMember } from "./maintain-member.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { createMemberWorkerControl } from "./member-worker-control.js";
import { measureNativeSparkyCompactionRequest } from "./member-worker-native-sparky.js";
import { protectedOpenClawConfig, sparky, type parseRuntimeSettings } from "./settings.js";
import { listProtectedTopicOutcomes } from "./topic-outcomes-store.js";

const requestSchema = Type.Object(
  {
    profileId: Type.String({ pattern: uuidPattern.source }),
    chatId: Type.String({ pattern: uuidPattern.source }),
    version: Type.String({ pattern: "^[0-9]{1,16}$" }),
    preflight: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

class CompactionPreflightComplete extends Error {
  constructor(readonly facts: ReturnType<typeof measureNativeSparkyCompactionRequest>) {
    super("The local SDK compaction request was measured.");
  }
}

export async function maintainProtectedChatJournal(
  settings: ReturnType<typeof parseRuntimeSettings>,
  input: unknown,
) {
  if (!Value.Check(requestSchema, input)) {
    refuseMaintenance(
      "invalid_input",
      "Supply the member profile ID, chat ID, and exact chat version.",
    );
  }
  const target = { profileId: input.profileId };
  return withOfflineProtectedMember(settings, target, "importing chat history", async (member) => {
    const { chats, storage, limit } = await member.openStorage(createProtectedAgentCatalog());
    const authority = { ...member.authority, signal: AbortSignal.timeout(15 * 60_000) };
    const entry = await chats.readEntry(authority, input.chatId);
    if (String(entry.updatedAt) !== input.version || entry.protectedSdkJournal) {
      refuseMaintenance(
        "version_mismatch",
        "The legacy chat version changed or was already imported.",
      );
    }
    const linkedMessageTargets = new Set<string>();
    let cursor: string | undefined;
    do {
      authority.signal.throwIfAborted();
      const page = await listProtectedTopicOutcomes(
        settings.stateDir,
        { filter: "evidence-completed", limit: 50, cursor },
        authority,
      );
      for (const outcome of page.outcomes) {
        if (outcome.main?.chatId === input.chatId) {
          linkedMessageTargets.add(outcome.main.messageId);
        }
      }
      if (page.nextCursor && page.nextCursor === cursor) {
        throw new Error("Research outcome pagination did not advance.");
      }
      cursor = page.nextCursor;
    } while (cursor);
    const config = protectedOpenClawConfig(
      settings.stateDir,
      fileURLToPath(new URL("../..", import.meta.url)),
    );
    const provider = config.models?.providers?.sparky;
    const model = provider?.models.find(({ id }) => id === sparky.id);
    const baseUrl = provider?.baseUrl;
    let inspectCompactionRequest: ((body: string) => Promise<never>) | undefined;
    if (input.preflight) {
      const contextWindow = model?.contextWindow;
      const maxTokens = model?.maxTokens;
      if (!baseUrl || !contextWindow || !maxTokens) {
        refuseMaintenance(
          "unavailable",
          "The configured Sparky compaction limits are unavailable.",
        );
      }
      inspectCompactionRequest = async (body) => {
        throw new CompactionPreflightComplete(
          measureNativeSparkyCompactionRequest(body, { id: sparky.id, contextWindow, maxTokens }),
        );
      };
    }
    const scripts = createProtectedScriptBroker({
      enabled: settings.memberScripts === true,
      control: createMemberWorkerControl(),
      onCleanupError: () => {
        process.stderr.write("The journal import worker did not settle cleanly.\n");
      },
    });
    const admitted = await storage(
      member.profileId,
      member.assertCurrent,
      "artifact",
      await limit(),
    );
    let legacyCount: number | undefined;
    let importedCount: number | undefined;
    try {
      const readiness = await scripts.start();
      if (!readiness.available) {
        refuseMaintenance("unavailable", "The member journal worker is not available.");
      }
      const journal = await member.withFiles((files) =>
        chats.editSdkJournal({
          authority,
          chatId: input.chatId,
          files: admitted.files(files),
          scripts,
          retainForRecovery() {
            process.stderr.write(
              "The journal commit is uncertain. Reconcile it before retrying.\n",
            );
          },
          edit: {
            type: "import",
            version: input.version,
            notificationTargets: [],
            linkedMessageTargets: [...linkedMessageTargets],
            ...(inspectCompactionRequest && { verifyOnly: true, inspectCompactionRequest }),
            ...(baseUrl && {
              compactionRoute: {
                baseUrl,
                model: sparky.id,
                resolveCredential: () => {
                  if (input.preflight) {
                    throw new Error("A compaction preflight cannot resolve a provider credential.");
                  }
                  return resolveSecretRefString(
                    { source: "file", provider: "maintenance-sparky", id: "value" },
                    {
                      config: {
                        secrets: {
                          providers: {
                            "maintenance-sparky": {
                              source: "file",
                              path: path.resolve(settings.stateDir, "../secrets/sparky-key"),
                              mode: "singleValue",
                              maxBytes: 4096,
                            },
                          },
                        },
                      },
                    },
                  );
                },
              },
            }),
            report(progress) {
              legacyCount = progress.legacyCount ?? legacyCount;
              importedCount = progress.importedCount ?? importedCount;
            },
          },
        }),
      );
      await member.revalidate();
      if (input.preflight) {
        throw new Error("The SDK compaction preflight did not capture a provider request.");
      }
      if (legacyCount === undefined || importedCount !== legacyCount) {
        throw new Error("The committed journal did not report matching message counts.");
      }
      return { chatId: input.chatId, legacyCount, importedCount, generation: journal.generation };
    } catch (error) {
      if (input.preflight && error instanceof CompactionPreflightComplete) {
        await member.revalidate();
        return { ...error.facts, preflight: true as const };
      }
      throw error;
    } finally {
      try {
        await scripts.shutdown();
      } finally {
        admitted.release();
      }
    }
  });
}
