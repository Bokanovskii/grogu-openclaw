import path from "node:path";
import { fileURLToPath } from "node:url";
import { isProtectedChatModelDefault } from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { resolveSecretRefString } from "../../src/secrets/resolve.js";
import { uuidPattern } from "../../src/state/protected-feedback.js";
import { getCanonicalUserPreferences } from "../../src/state/user-preferences.js";
import { readVerifiedUserProfileDirectory } from "../../src/state/user-profile-reads.js";
import { isProtectedAdmissionCurrent, listProtectedAdmissions } from "./admission-store.js";
import { createProtectedAgentCatalog } from "./agents.js";
import {
  canFallbackSparkyChat,
  chatModelFallbackPreference,
  defaultChatModelFallback,
  isChatModelFallbackSettings,
} from "./chat-model-fallback.js";
import type { NativeJournalCompactionRoute } from "./chats.js";
import { refuseMaintenance, withOfflineProtectedMember } from "./maintain-member.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { nativeSessionCredential } from "./member-worker-contract.js";
import { createMemberWorkerControl } from "./member-worker-control.js";
import {
  measureNativeSparkyCompactionRequest,
  NativeSparkyCompactionFailure,
} from "./member-worker-native-sparky.js";
import { createProtectedModelAccounts } from "./model-accounts.js";
import { chatModelDefaultPreference } from "./model-default-preferences.js";
import { createProtectedCopilotModelLookup } from "./models.js";
import {
  protectedOpenClawConfig,
  readOwnerCopilotDelegationCredential,
  verifyOwnerCopilotDelegationRepositoryDenial,
  type parseRuntimeSettings,
} from "./settings.js";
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
    const sparky = config.models?.providers?.sparky;
    let inspectCompactionRequest: ((body: string) => Promise<never>) | undefined;
    const preferences = (profileId: string, key: string) =>
      getCanonicalUserPreferences(profileId, [key], {
        env: chats.env,
        requireExactProfile: true,
      }).then((result) => result?.entries[key]);
    type Accounts = ReturnType<typeof createProtectedModelAccounts>;
    const prepareCopilot = async (
      id: string,
      account: Awaited<ReturnType<Accounts["prepare"]>>,
    ): Promise<NativeJournalCompactionRoute> => {
      const github = nativeSessionCredential(account.credential.accessToken);
      if (!github) {
        refuseMaintenance("provider_credential_required", "Connect this provider first.");
      }
      const models = await createProtectedCopilotModelLookup()(account.credential, {
        profileId: account.requestProfileId,
        signal: authority.signal,
        revalidate: account.revalidate,
        assertCurrent: account.assertCurrent,
        invalidate: account.invalidate,
      });
      if (!models.some(({ model }) => model.id === id)) {
        refuseMaintenance(
          "model_unavailable",
          "The saved Copilot compaction model is unavailable.",
        );
      }
      await account.revalidateOwnSelection();
      return {
        provider: "github-copilot",
        model: id,
        github,
        assertCurrent: account.assertCurrent,
        revalidate: account.revalidateOwnSelection,
      };
    };
    const preparePrimary = async (): Promise<NativeJournalCompactionRoute> => {
      const saved = await preferences(member.profileId, chatModelDefaultPreference);
      if (saved !== undefined && !isProtectedChatModelDefault(saved)) {
        refuseMaintenance("model_unavailable", "The stored chat model default is invalid.");
      }
      if (saved?.provider === "github-copilot") {
        if (input.preflight) {
          refuseMaintenance(
            "journal_preflight_unavailable",
            "No-send wire measurement is available only for a saved Sparky model.",
          );
        }
        if (saved.accountGrantId) {
          refuseMaintenance(
            "model_account_grant_unavailable",
            "Journal compaction cannot charge an interactive account grant offline.",
          );
        }
        const accounts = createProtectedModelAccounts(settings.stateDir, member.assertCurrent);
        return prepareCopilot(saved.id, await accounts.prepare(authority, { modelId: saved.id }));
      }
      const model = saved
        ? sparky?.models.find(({ id }) => saved.provider === "sparky" && id === saved.id)
        : sparky?.models[0];
      const baseUrl = sparky?.baseUrl;
      if (!model || !baseUrl || !model.contextWindow || !model.maxTokens) {
        refuseMaintenance("model_unavailable", "The saved Sparky compaction model is unavailable.");
      }
      if (input.preflight) {
        const limits = {
          id: model.id,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        };
        inspectCompactionRequest = async (body) => {
          throw new CompactionPreflightComplete(measureNativeSparkyCompactionRequest(body, limits));
        };
      }
      return {
        provider: "sparky",
        route: {
          baseUrl,
          model: model.id,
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
      };
    };
    const prepareFallback = async (): Promise<NativeJournalCompactionRoute> => {
      const owner = (await listProtectedAdmissions(settings.stateDir)).find(
        (candidate) =>
          candidate.issuer === settings.accessIssuer &&
          candidate.subject === settings.ownerSubject &&
          candidate.status === "approved" &&
          candidate.profileId,
      );
      if (!owner?.subject || !owner.profileId) {
        refuseMaintenance("model_fallback_unavailable", "The shared model account is unavailable.");
      }
      const ownerAdmission = { ...owner, subject: owner.subject, profileId: owner.profileId };
      const directory = await readVerifiedUserProfileDirectory(
        {
          issuer: ownerAdmission.issuer,
          subjects: [ownerAdmission.subject],
          preferenceKey: "grogu.protected.directory",
          after: null,
          limit: 2,
        },
        { env: chats.env },
      );
      if (directory.people.length !== 1 || directory.people[0]?.id !== ownerAdmission.profileId) {
        refuseMaintenance("model_fallback_unavailable", "The shared model account is unavailable.");
      }
      const ownerCurrent = async () => {
        await member.revalidate();
        if (
          !(await isProtectedAdmissionCurrent(settings.stateDir, ownerAdmission)) ||
          !directory.isCurrent()
        ) {
          refuseMaintenance("model_fallback_unavailable", "The shared model account changed.");
        }
        member.assertCurrent();
        return ownerAdmission.profileId;
      };
      await ownerCurrent();
      const saved =
        (await preferences(ownerAdmission.profileId, chatModelFallbackPreference)) ??
        defaultChatModelFallback;
      if (!isChatModelFallbackSettings(saved) || !saved.enabled || !saved.replacementModel) {
        refuseMaintenance(
          "model_fallback_unavailable",
          "No shared chat fallback model is enabled.",
        );
      }
      const credential = await readOwnerCopilotDelegationCredential(
        settings.ownerCopilotDelegationCredentialFile,
      );
      await verifyOwnerCopilotDelegationRepositoryDenial(
        credential.token,
        settings.ownerCopilotDelegationPrivateRepository,
      );
      const accounts = createProtectedModelAccounts(settings.stateDir, member.assertCurrent, {
        token: credential.token,
        resolveOwnerProfileId: ownerCurrent,
      });
      return prepareCopilot(
        saved.replacementModel.id,
        await accounts.prepareDelegationOwner({
          profileId: ownerAdmission.profileId,
          assertCurrent: member.assertCurrent,
          revalidate: member.revalidate,
        }),
      );
    };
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
      const runImport = (prepareCompaction: () => Promise<NativeJournalCompactionRoute>) =>
        member.withFiles((files) =>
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
              ...(input.preflight && {
                verifyOnly: true,
                inspectCompactionRequest: (body) => {
                  if (!inspectCompactionRequest) {
                    throw new Error("The compaction preflight has no admitted wire limits.");
                  }
                  return inspectCompactionRequest(body);
                },
              }),
              prepareCompaction,
              report(progress) {
                legacyCount = progress.legacyCount ?? legacyCount;
                importedCount = progress.importedCount ?? importedCount;
              },
            },
          }),
        );
      const journal = await runImport(preparePrimary).catch((error: unknown) => {
        if (
          input.preflight ||
          !member.human ||
          !(error instanceof NativeSparkyCompactionFailure) ||
          !canFallbackSparkyChat({ status: error.status, reason: "server_error" })
        ) {
          throw error;
        }
        legacyCount = undefined;
        importedCount = undefined;
        process.stderr.write(
          `Sparky compaction returned HTTP ${error.status}; trying the saved chat fallback.\n`,
        );
        return runImport(prepareFallback);
      });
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
