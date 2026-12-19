import { createHash } from "node:crypto";
import type { ProtectedModel } from "@openclaw/gateway-protocol/protected";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "../../src/agents/admitted-run-context.js";
import type { OpenClawToolsOptions } from "../../src/agents/openclaw-tools.types.js";
import { withPreparedModelRuntimePluginGenerationScope } from "../../src/agents/prepared-model-runtime-generation-scope.js";
import { withHostSessionAccess } from "../../src/agents/tools/scoped-session-access.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { withPluginRuntimeGenerationScope } from "../../src/plugins/runtime/generation-scope.js";
import { protectedScriptGuidance } from "./agents.js";
import { ATTACHMENT_PLUGIN_ID, ATTACHMENT_TOOL_NAME } from "./attachment-tools/contract.js";
import {
  protectedModelAttachments,
  createAttachmentBindings,
  attachmentGuidance,
} from "./attachments.js";
import { automationRunTools } from "./automation-run-tools.js";
import {
  AUTOMATIONS_CHAT_PLUGIN_ID,
  AUTOMATIONS_CHAT_TOOL_NAMES,
} from "./automations-chat/contract.js";
import { chatFilesDirectory, chatWorkingFiles, restrictChatFiles } from "./chat-files.js";
import { ProtectedError } from "./errors.js";
import { ALCOVE_FILES_PLUGIN_ID } from "./files/contract.js";
import {
  MAIN_CONNECTOR_PLUGIN_ID,
  MAIN_CONNECTOR_RESULT_GUIDANCE,
} from "./main-connector-tools/contract.js";
import type { createProtectedMemberMemory } from "./member-memory.js";
import type { ProtectedScriptBroker, ProtectedScriptSession } from "./member-scripts.js";
import { SCRIPT_PLUGIN_ID } from "./script-tools/contract.js";
import {
  buildProtectedTurnToolNames,
  memberMemoryGuidance,
  memberHistoryRecallGuidance,
  automationsChatInstructions,
  type ProtectedMemberMemoryLease,
  turnAgentPrompt,
  turnCapabilityGuidance,
  withProtectedGatewayAuthority,
  isProtectedTurnProvider,
  openScriptSession,
} from "./turn-runner-context.js";
import {
  protectedTurnRuntimeInput,
  type createProtectedSharedTurnRuntime,
} from "./turn-runtime.js";
import type { ProtectedTurn } from "./turns.js";

export function loadNativeProtectedTurnDependencies() {
  return Promise.all([
    import("../../src/agents/prepared-model-runtime.js"),
    import("../../src/agents/agent-tools.js"),
    import("../../src/agents/embedded-agent-runner/run/attempt-tool-construction-plan.js"),
    import("../../src/agents/installed-skill-runtime.js"),
    import("../../src/plugins/tool-metadata.js"),
    import("./native-protected-turn.js"),
  ]);
}

export function createNativeProtectedTurns(options: {
  config: OpenClawConfig;
  workspaceDir: string;
  agentDir: string;
  models: readonly ProtectedModel[];
  sharedTurnRuntime?: ReturnType<typeof createProtectedSharedTurnRuntime>;
  resolveSparkyKey: () => Promise<string>;
  memberMemory?: ReturnType<typeof createProtectedMemberMemory>;
  scripts: ProtectedScriptBroker;
}) {
  const warmBroker = options.scripts;
  const sparkyBaseUrl = options.config.models?.providers?.sparky?.baseUrl;
  const defaultSparkyModel = options.models.find(({ provider }) => provider === "sparky")?.id;
  const defaultCopilotModel = options.models.find(
    ({ provider }) => provider === "github-copilot",
  )?.id;
  return {
    ...(options.config.tools?.web?.search?.enabled === true
      ? { webSearchAvailable: true as const }
      : {}),
    scriptAvailability: warmBroker.availability,
    stopScripts: warmBroker.closeTurn,
    mainJournalWorker: { openNativeCopilot: warmBroker.openNativeCopilot },
    prepareNativeChatSuccessor: warmBroker.prepareHotSuccessor,
    sparkyJournalRoute(model: string) {
      return sparkyBaseUrl
        ? { model, baseUrl: sparkyBaseUrl, resolveCredential: options.resolveSparkyKey }
        : undefined;
    },
    canPrimeNativeChatWarm: warmBroker.canPrimeHot,
    observeNativeChatWarmActivity: warmBroker.observeHotActivity,
    requestNativeChatWarm(
      invocation: Parameters<typeof warmBroker.requestHot>[0],
      binding: string,
      model: string,
      github: Parameters<typeof warmBroker.requestHot>[3],
      traceSdk: true | undefined,
      provider: "github-copilot" | "sparky",
      journal: Parameters<typeof warmBroker.requestHot>[6] = { generation: null },
      prime?: Parameters<typeof warmBroker.requestHot>[7],
    ) {
      if (!github || (provider === "sparky" && !sparkyBaseUrl)) {
        return;
      }
      // Every warm worker carries the Sparky route and opens on a Copilot model, so a Send can
      // switch provider or model without a miss.
      const sparkyModel = provider === "sparky" ? model : defaultSparkyModel;
      const sparky =
        sparkyModel && sparkyBaseUrl
          ? {
              model: sparkyModel,
              baseUrl: sparkyBaseUrl,
              resolveCredential: options.resolveSparkyKey,
            }
          : undefined;
      return warmBroker.requestHot(
        invocation,
        binding,
        provider === "github-copilot" ? model : (defaultCopilotModel ?? `sparky/${model}`),
        github,
        traceSdk,
        sparky,
        journal,
        prime,
      );
    },
    models: options.models.map<ProtectedModel>((model) => ({
      ...model,
      attachments: protectedModelAttachments(
        model.provider,
        options.config.models?.providers?.[model.provider]?.models.find(
          (item) => item.id === model.id,
        )?.input,
      ),
    })),
    async run(turn: ProtectedTurn): Promise<void> {
      const { provider, model } = turn.input;
      if (
        !isProtectedTurnProvider(provider) ||
        (turn.input.fallback && !isProtectedTurnProvider(turn.input.fallback.provider))
      ) {
        throw new ProtectedError(422, "model_unavailable", "Choose Sparky or GitHub Copilot.");
      }
      const { config } = options;
      const journal = turn.prepareMainJournal;
      if (!journal) {
        throw new ProtectedError(503, "unavailable", "The native chat journal is unavailable.");
      }
      const accessToken =
        provider === "sparky"
          ? await options.resolveSparkyKey()
          : turn.input.credential?.accessToken;
      await turn.revalidate();
      turn.markStep("keyResolved");
      if (!accessToken) {
        throw new ProtectedError(
          401,
          "provider_credential_required",
          "Connect this provider first.",
        );
      }
      const admission = prepareAgentRunAdmission({
        cfg: config,
        operationalRunInstance: createOperationalRunInstanceRef(turn.runId),
        assertSourceCurrent: turn.assertCurrent,
        facts: {
          runId: turn.runId,
          agentId: turn.target.agentId,
          ingress: { kind: "system", boundary: "grogu-protected", state: "present" },
        },
      });
      let memberMemory: ProtectedMemberMemoryLease | undefined;
      let scriptSession: ProtectedScriptSession | undefined;
      try {
        const mainConnectors =
          turn.automationContextAccess !== "isolated" ? turn.nativeConnectors : undefined;
        const chatBindings = turn.automationChat && {
          chat: turn.automationChat,
          proposalModelIds: turn.automationChat.proposalModelIds,
        };
        const automationTools = chatBindings
          ? {
              bindings: chatBindings,
              names: [...AUTOMATIONS_CHAT_TOOL_NAMES],
            }
          : automationRunTools(turn, turn.assertCurrent);
        const researchTopics =
          turn.automationContextAccess === "isolated" ? undefined : turn.researchTopics;
        const fileActions = turn.fileActions;
        const scripts = openScriptSession(options.scripts, turn);
        scriptSession = scripts?.session;
        if (options.memberMemory && turn.automationContextAccess !== "isolated") {
          if (!turn.memoryFiles || !turn.sessionEntry) {
            throw new Error("Member memory requires admitted storage and a current session.");
          }
          memberMemory = await options.memberMemory.open({
            cfg: config,
            profileId: turn.profileId,
            agentId: turn.target.agentId,
            sessionKey: turn.target.sessionKey,
            sessionId: turn.target.nativeSessionId,
            lifecycleRevision: turn.target.lifecycleRevision ?? undefined,
            storePath: turn.target.storePath,
            files: turn.memoryFiles,
            assertCurrent: turn.assertCurrent,
            awaitingFirstCommit: Boolean(turn.prepareMainJournal?.onFirstMessage),
          });
        }
        turn.markStep("memoryOpened");
        const runChatFiles =
          turn.automationContextAccess === "isolated"
            ? restrictChatFiles(turn.files, new Set([turn.id]))
            : turn.files;
        const userFileScope = {
          files: chatWorkingFiles(runChatFiles),
          directory: chatFilesDirectory(turn.id),
          cacheKey: createHash("sha256")
            .update(`${turn.profileId}:${turn.id}:${turn.runId}`)
            .digest("hex"),
        };
        const attachmentBindings =
          !turn.automationContextAccess ||
          turn.availableAttachments?.some((item) => item.kind === "document")
            ? createAttachmentBindings(
                runChatFiles,
                turn.availableAttachments ?? [],
                turn.revalidate,
              )
            : undefined;
        const attachmentTools = attachmentBindings ? [ATTACHMENT_TOOL_NAME] : [];
        const agentSurface = turn.agent.native;
        const executionTools = buildProtectedTurnToolNames(turn, agentSurface, {
          automation: automationTools?.names,
          attachments: attachmentTools,
          memory: memberMemory !== undefined,
          scripts: scriptSession !== undefined,
        });
        const homeLocation = memberMemory ? await memberMemory.readHomeLocation() : undefined;
        const nativePlaceGuidance = [
          homeLocation ? `The member's saved home area is ${JSON.stringify(homeLocation)}.` : "",
          "For a local recommendation or ambiguous place name, use the location in the request or conversation first.",
          homeLocation
            ? "Otherwise start with the member's saved home area when it fits the request."
            : memberMemory
              ? "Otherwise use memory_search to look for the member's saved home area."
              : "",
          "A time zone is only a weak search hint. Do not treat it as evidence that the member or a place is in a particular city.",
          "Confirm the place and the requested fact on its official site. If the place is still ambiguous, distinguish the matches or ask which one the member means.",
          "If you still don't know the area for a local recommendation, ask where to start instead of choosing an unrelated region.",
        ]
          .filter(Boolean)
          .join(" ");
        const systemPrompt = [
          turnAgentPrompt(turn, agentSurface),
          ...(mainConnectors ? [MAIN_CONNECTOR_RESULT_GUIDANCE] : []),
          ...(automationTools && turn.automationChat ? [automationsChatInstructions] : []),
          ...(memberMemory ? [memberMemoryGuidance] : []),
          ...(memberMemory && executionTools.includes("sessions_search")
            ? [memberHistoryRecallGuidance]
            : []),
          ...(nativePlaceGuidance ? [nativePlaceGuidance] : []),
          attachmentBindings ? attachmentGuidance(turn.availableAttachments ?? []) : "",
          protectedScriptGuidance(
            Boolean(scriptSession),
            scripts?.inputs,
            scriptSession?.bindings,
            scripts?.omitted,
          ),
        ].join("\n\n");
        const toolRuntimeBindings = {
          ...(mainConnectors ? { [MAIN_CONNECTOR_PLUGIN_ID]: mainConnectors } : {}),
          ...(attachmentBindings ? { [ATTACHMENT_PLUGIN_ID]: attachmentBindings } : {}),
          ...(automationTools ? { [AUTOMATIONS_CHAT_PLUGIN_ID]: automationTools.bindings } : {}),
          ...(memberMemory ? { "memory-core": memberMemory.binding } : {}),
          ...(researchTopics ? { "research-topics": researchTopics } : {}),
          ...(fileActions ? { [ALCOVE_FILES_PLUGIN_ID]: fileActions } : {}),
          ...(scriptSession ? { [SCRIPT_PLUGIN_ID]: scriptSession.bindings } : {}),
        };
        const pluginGrant = automationTools && {
          pluginId: AUTOMATIONS_CHAT_PLUGIN_ID,
          toolNames: automationTools.names,
        };
        turn.markStep("nativeToolsStarting");
        const [
          { acquireAgentRunPreparedModelRuntime },
          { createOpenClawCodingToolsInternalAsync },
          { applyEmbeddedAttemptToolsAllow },
          { prepareInstalledSkillCatalog },
          { getPluginToolMeta },
          { runNativeProtectedTurn },
        ] = await loadNativeProtectedTurnDependencies();
        await using runtime =
          (await options.sharedTurnRuntime?.acquire(turn.target.agentId, provider, turn.signal)) ??
          (await acquireAgentRunPreparedModelRuntime(
            protectedTurnRuntimeInput(
              {
                config,
                agentId: turn.target.agentId,
                agentDir: options.agentDir,
                workspaceDir: options.workspaceDir,
              },
              provider,
              model,
            ),
            { catalogMode: "static", abortSignal: turn.signal },
          ));
        turn.signal.throwIfAborted();
        return await withProtectedGatewayAuthority(config, turn, () =>
          withPreparedModelRuntimePluginGenerationScope(
            runtime.pluginGeneration,
            () =>
              withPluginRuntimeGenerationScope(runtime.snapshot, () =>
                withHostSessionAccess(turn.sessionAccess, async () => {
                  const names = executionTools.filter(
                    (name) => !["exec", "bash", "web_search", "web_fetch"].includes(name),
                  );
                  const codingToolOptions = {
                    config,
                    agentId: turn.target.agentId,
                    sessionKey: turn.target.sessionKey,
                    sessionId: turn.target.nativeSessionId,
                    workspaceDir: options.workspaceDir,
                    runId: turn.runId,
                    operationalRunInstance: admission.operationalRunInstance,
                    runtimeToolAllowlist: names,
                    toolRuntimeBindings,
                    runtimePluginToolGrant: pluginGrant,
                    abortSignal: turn.signal,
                    disableMessageTool: true,
                    includeToolSearchControls: false,
                    installedSkills: names.includes("skills_read")
                      ? prepareInstalledSkillCatalog({
                          snapshot: agentSurface.skillsSnapshot,
                          workspaceDir: options.workspaceDir,
                          assertCurrent: turn.assertCurrent,
                        })
                      : [],
                    memoryAudience: memberMemory?.binding.audience,
                    userFileScope,
                    assertInvocationCurrent: turn.assertCurrent,
                  } satisfies NonNullable<
                    Parameters<typeof createOpenClawCodingToolsInternalAsync>[0]
                  > &
                    Pick<OpenClawToolsOptions, "assertInvocationCurrent" | "userFileScope">;
                  const tools = applyEmbeddedAttemptToolsAllow(
                    await createOpenClawCodingToolsInternalAsync(
                      codingToolOptions,
                      agentSurface.skillsSnapshot.resolvedSkills,
                    ),
                    names,
                    { toolMeta: getPluginToolMeta },
                  );
                  turn.markStep("nativeToolsReady");
                  const onFirstMessage = journal.onFirstMessage;
                  const memory = memberMemory;
                  return runNativeProtectedTurn({
                    turn:
                      onFirstMessage && memory
                        ? {
                            ...turn,
                            prepareMainJournal: {
                              ...journal,
                              async onFirstMessage() {
                                await memory.bindCommittedSession();
                                await onFirstMessage();
                              },
                            },
                          }
                        : { ...turn, prepareMainJournal: journal },
                    scriptBroker: warmBroker,
                    scriptSession,
                    systemPrompt: `${systemPrompt}\n\n${turnCapabilityGuidance(
                      tools.map(({ name }) => name),
                      mainConnectors?.capabilities,
                    )}`,
                    tools,
                    sparkyBaseUrl: config.models?.providers?.sparky?.baseUrl,
                    resolveSparkyKey: options.resolveSparkyKey,
                  });
                }),
              ),
            () => runtime.snapshot,
          ),
        );
      } finally {
        try {
          admission.close();
        } finally {
          try {
            memberMemory?.release();
          } finally {
            try {
              await scriptSession?.close();
            } finally {
              warmBroker.releaseTurn({ memberId: turn.profileId, runId: turn.runId });
            }
          }
        }
      }
    },
    async steer({ assertCurrent }: { assertCurrent: () => void }) {
      assertCurrent();
      return { queued: false as const };
    },
  };
}
