import { loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGatewayStartupTrace } from "../../src/gateway/server-startup-trace.js";
import {
  migrateAuthorizedUserFiles,
  verifyAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { createSubsystemLogger } from "../../src/logging/subsystem.js";
import { withReleaseCompiledPluginEntrypoints } from "../../src/plugins/release-compiled-entrypoints.js";
import { loadProtectedCompiledStartupPlugins } from "./compiled-startup-plugins.js";
import {
  createProtectedDeploymentControl,
  createProtectedRuntimeDisclosureTransport,
  getStorageAlertAction,
  getTurnToolEvidenceRunId,
  ownerConnectionsStatusAction,
  ownerCopilotQualificationAction,
  ownerGmailDelegationAction,
  seatsAeroLoginAction,
} from "./deployment-control.js";
import { readSettingsJson } from "./deployment-settings.js";
import { ProtectedError, publicError } from "./errors.js";
import { hasCandidateLaneSettings, withProtectedLoopbackOwner } from "./loopback-owner.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import { createProtectedMemberWorkerAcceptance } from "./member-worker-acceptance.js";
import {
  MemberWorkerConnectionLost,
  MemberWorkerFailure,
  memberWorkerErrorKind,
} from "./member-worker-contract.js";
import { createMemberWorkerControl } from "./member-worker-control.js";
import { NativeSparePreparationFailure } from "./member-worker-native-session.js";
import { prepareNativeSparkyHeartbeat } from "./member-worker-native-sparky.js";
import { stampReleaseTiming, timeReleasePhase } from "./release-timing.js";
import {
  prepareProtectedRuntimeDistribution,
  ProtectedWorkerBuildError,
} from "./runtime-workers.js";
import {
  parseRuntimeSettings,
  protectedMaxFileBytes,
  protectedOpenClawConfig,
  readOptionalSparkySettings,
  readOwnerCopilotDelegationCredential,
  verifyOwnerCopilotDelegationRepositoryDenial,
  sparky,
} from "./settings.js";
import { describeStartupFailure } from "./startup-failure.js";
import { traceProtectedStartupImport } from "./startup-module-trace.js";
import {
  requireProtectedStorageEncryption,
  resolveProtectedStorageKeyFile,
} from "./storage-key.js";
import { createProtectedSharedTurnRuntime } from "./turn-runtime.js";
import type { ProtectedModel } from "./turns.js";

const copilot: ProtectedModel = {
  provider: "github-copilot",
  id: "gpt-5.3-codex",
  label: "GitHub Copilot",
};

let releaseStateOwner = () => {};

class ProtectedStartupError extends Error {}

function startPhaseBreakdown() {
  let startedAt = performance.now();
  const timings: Array<[string, number]> = [];
  return {
    timings,
    record(name: string) {
      const now = performance.now();
      timings.push([name, Math.round(now - startedAt)]);
      startedAt = now;
    },
  };
}

function startupHostSample(point: "start" | "end"): Array<[string, number]> {
  return [
    [`${point}UnixMs`, Date.now()],
    [`${point}Load1`, Math.round((loadavg()[0] ?? 0) * 100) / 100],
  ];
}

export async function startProtectedRuntime(configPath: string | undefined) {
  const startupTrace = createGatewayStartupTrace(
    createSubsystemLogger("protected-startup"),
    0,
    false,
    { logPhases: true },
  );
  startupTrace.mark("process.bootstrap");
  if (!configPath || !path.isAbsolute(configPath)) {
    throw new Error("Missing absolute runtime configuration path");
  }
  const stateDir = process.env.OPENCLAW_STATE_DIR;
  const configFile = path.join(path.dirname(configPath), "openclaw.json");
  if (
    !stateDir ||
    !path.isAbsolute(stateDir) ||
    process.env.OPENCLAW_CONFIG_PATH !== configFile ||
    process.getuid?.() === 0
  ) {
    throw new Error("Protected runtime requires isolated process state and an unprivileged user");
  }
  const serviceRoot = fileURLToPath(new URL("../..", import.meta.url));
  await prepareProtectedRuntimeDistribution(serviceRoot);
  const behindReleaseEntry = process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY === "1";
  const entries = behindReleaseEntry
    ? await startupTrace.measure("protected.compiled-plugin-admission", () =>
        loadProtectedCompiledStartupPlugins(serviceRoot),
      )
    : [];
  if (behindReleaseEntry) {
    startupTrace.detail("protected.compiled-plugins", [["entries", entries.length]]);
  }
  return await withReleaseCompiledPluginEntrypoints(entries, () =>
    startProtectedRuntimeWithEntries({
      configPath,
      stateDir,
      serviceRoot,
      behindReleaseEntry,
      startupTrace,
    }),
  );
}

async function startProtectedRuntimeWithEntries({
  configPath,
  stateDir,
  serviceRoot,
  behindReleaseEntry,
  startupTrace,
}: {
  configPath: string;
  stateDir: string;
  serviceRoot: string;
  behindReleaseEntry: boolean;
  startupTrace: ReturnType<typeof createGatewayStartupTrace>;
}) {
  const storageKeyPath = resolveProtectedStorageKeyFile();
  const { acquireProtectedStateOwner } = await import("./state-owner.js");
  const stateOwner = await acquireProtectedStateOwner(stateDir);
  if (!stateOwner) {
    throw new ProtectedStartupError(
      "Another process owns the service state. Stop it before starting.",
    );
  }
  releaseStateOwner = () => stateOwner.release();
  const rawSettings = await readSettingsJson(configPath);
  let settings: ReturnType<typeof parseRuntimeSettings>;
  try {
    settings = parseRuntimeSettings(rawSettings);
  } catch (error) {
    if (error instanceof Error) {
      throw new ProtectedStartupError(error.message, { cause: error });
    }
    throw error;
  }
  startupTrace.mark("protected.distribution-and-state-owner");
  if (behindReleaseEntry && hasCandidateLaneSettings(settings)) {
    throw new ProtectedStartupError(
      "The candidate proof lane settings are not allowed behind the release entry.",
    );
  }
  if (settings.stateDir !== stateDir) {
    throw new ProtectedStartupError(
      "Protected runtime settings do not match the admitted state directory.",
    );
  }
  const { origin, accessIssuer, accessAudience, allowedSubjects, port } = settings;
  const sparkySettings = await readOptionalSparkySettings(
    path.resolve(path.dirname(configPath), "../secrets/sparky.json"),
  );
  const ownerCopilotDelegation = await readOwnerCopilotDelegationCredential(
    settings.ownerCopilotDelegationCredentialFile,
  )
    .then(async (credential) => {
      await verifyOwnerCopilotDelegationRepositoryDenial(
        credential.token,
        settings.ownerCopilotDelegationPrivateRepository,
      );
      return credential;
    })
    .catch((error: unknown) => {
      throw new ProtectedStartupError(
        "The protected owner Copilot delegation credential is unavailable or failed the private repository denial check.",
        {
          cause: error,
        },
      );
    });
  const { root } = await import("../../src/infra/fs-safe.js");
  const { createProtectedStaticClient } = await import("./static-client.js");
  const bundleDir = fileURLToPath(new URL("../../protected-client/", import.meta.url));
  const disclosureTransport = behindReleaseEntry
    ? createProtectedRuntimeDisclosureTransport(
        path.join(path.dirname(configPath), "entry-control.sock"),
      )
    : undefined;
  const staticClient = behindReleaseEntry
    ? undefined
    : await createProtectedStaticClient(await root(bundleDir, { symlinks: "reject" }));
  const stateRoot = await root(stateDir);
  await stateRoot.mkdir("users", { private: true });
  await stateRoot.mkdir("workspace", { private: true });
  const usersRoot = await root(path.join(stateRoot.rootReal, "users"));
  const storageEncryption = requireProtectedStorageEncryption();
  try {
    await verifyAuthorizedUserFiles({
      usersRoot,
      assertCurrent: () => stateOwner.assertCurrent(),
      maxBytes: protectedMaxFileBytes,
      encryption: storageEncryption,
    });
    startupTrace.mark("protected.file-verification");
    const { prepareProtectedSharedState } = await import("./state-worker-context.js");
    await prepareProtectedSharedState(stateDir, () => stateOwner.assertCurrent());
    const { admitProtectedPhysicalAgentStorage } = await import("./agent-storage.js");
    admitProtectedPhysicalAgentStorage(() => stateOwner.assertCurrent());
    startupTrace.mark("protected.state-admission");
    await migrateAuthorizedUserFiles({
      usersRoot,
      assertCurrent: () => stateOwner.assertCurrent(),
      maxBytes: protectedMaxFileBytes,
      encryption: storageEncryption,
    });
    startupTrace.mark("protected.file-migration");
  } finally {
    storageEncryption.dispose();
  }
  const workspaceDir = path.join(stateRoot.rootReal, "workspace");
  const agentDir = path.join(stateRoot.rootReal, "agents", "protected", "agent");
  const imports = startPhaseBreakdown();
  const { createProviderRelay } = await import("./provider-relay.js");
  imports.record("providerRelayMs");
  imports.record("secretResolverMs");
  const turnsStart = startupHostSample("start");
  const turnsImport = await traceProtectedStartupImport(
    serviceRoot,
    () => import("./native-turn-runner.js"),
  );
  const turnsEnd = startupHostSample("end");
  const { createNativeProtectedTurns, loadNativeProtectedTurnDependencies } = turnsImport.module;
  imports.record("turnsMs");
  const { withThinking } = await import("./models.js");
  imports.record("modelsMs");
  const { resolveBundledProviderStaticCatalogModel } =
    await import("../../src/agents/embedded-agent-runner/model.static-catalog.js");
  imports.record("catalogMs");
  const { createCloudflareAccessVerifier, protectedTestClientSubject } =
    await import("./identity.js");
  imports.record("identityMs");
  const { createProtectedHttp } = await import("./http.js");
  imports.record("httpMs");
  const { createProtectedMemberMemory } = await import("./member-memory.js");
  imports.record("memberMemoryMs");
  const { createProtectedMemoryReview } = await import("./memory-review.js");
  imports.record("memoryReviewMs");
  const { createProtectedServer } = await import("./server.js");
  const { closeProtectedServer } = await import("./server-close.js");
  imports.record("serverMs");
  const admissionStore = await import("./admission-store.js");
  imports.record("admissionStoreMs");
  const { startProtectedUsageRetention } = await import("./usage-retention.js");
  imports.record("usageRetentionMs");
  const { startProtectedCopilotTokenAlerts } = await import("./copilot-token.js");
  const { createProtectedInviteAwarePolicySync, supportsProtectedInvitePolicy } =
    await import("./policy-sync.js");
  imports.record("policySyncMs");
  startupTrace.mark("protected.runtime-imports");
  startupTrace.detail("protected.runtime-import-breakdown", imports.timings);
  startupTrace.detail("protected.turn-module-loads", [
    ...turnsStart,
    ...turnsEnd,
    ...turnsImport.metrics,
  ]);
  await admissionStore.migrateProtectedSubjects(stateDir, {
    subjects: allowedSubjects,
    issuer: accessIssuer,
  });
  // Membership features (automations, storage limits, run admission) read admission rows; the test
  // client bypasses Access policy but still needs one. An owner removal stays in force.
  if (
    settings.testClientId &&
    (await admissionStore.addProtectedSubject(stateDir, {
      issuer: accessIssuer,
      subject: protectedTestClientSubject(settings.testClientId),
    })) === "removed"
  ) {
    process.stderr.write(
      "Protected test client was removed by the owner; configure a new client ID to test again.\n",
    );
  }
  const admissions = await admissionStore.listProtectedAdmissions(stateDir);
  startupTrace.mark("protected.member-admission");
  const runtimeLifetime = new AbortController();
  const baseConfig = protectedOpenClawConfig(
    stateRoot.rootReal,
    serviceRoot,
    false,
    sparkySettings?.baseUrl,
  );
  const personalConnection = settings.localPersonalConnections
    ? await (
        await import("./installed-seaglass.js")
      ).loadInstalledSeaglass(
        settings,
        admissions,
        stateOwner.assertCurrent,
        runtimeLifetime.signal,
        baseConfig.models?.providers?.[sparky.provider]?.baseUrl,
        settings.privateConnectorCopilotOrigin,
      )
    : undefined;
  const config =
    personalConnection || (behindReleaseEntry && settings.ownerGmail)
      ? protectedOpenClawConfig(stateRoot.rootReal, serviceRoot, true, sparkySettings?.baseUrl)
      : baseConfig;
  const { publishConfiguredModelRuntimeSnapshots } =
    await import("../../src/gateway/server-startup-model-runtime.js");
  startupTrace.mark("protected.provider-config");
  await publishConfiguredModelRuntimeSnapshots({
    cfg: config,
    isCurrent: () => {
      stateOwner.assertCurrent();
      return true;
    },
    workspaceDir,
    startupTrace,
  });
  startupTrace.mark("sidecars.model-runtime");
  const allowed = new Set(
    admissions
      .filter((admission) => admission.status === "approved" && admission.subject)
      .map((admission) => admission.subject!),
  );
  const invitePolicySupported =
    settings.ownerSubject !== undefined && (await supportsProtectedInvitePolicy());
  const policySync = createProtectedInviteAwarePolicySync(stateDir, invitePolicySupported);
  const accessVerifier = createCloudflareAccessVerifier({
    issuer: accessIssuer,
    audience: accessAudience,
    isAllowed: ({ subject }) => allowed.has(subject),
    bindVerifiedIdentity: async (identity, assertCurrent) => {
      return admissionStore.bindProtectedAdmission(stateDir, identity, assertCurrent, () => {
        allowed.add(identity.subject);
        policySync.trigger();
      });
    },
    testClientId: settings.testClientId,
    ownerTestGrant:
      settings.ownerTestDigest && settings.ownerSubject && settings.testClientId
        ? (await import("./owner-test-grant.js")).createProtectedOwnerTestGrant(
            settings.ownerSubject,
            settings.testClientId,
            settings.ownerTestDigest,
          )
        : undefined,
    origin,
  });
  const verifyIdentity =
    settings.loopbackOwnerDigest && settings.ownerSubject
      ? withProtectedLoopbackOwner(accessVerifier, {
          digest: settings.loopbackOwnerDigest,
          issuer: accessIssuer,
          ownerSubject: settings.ownerSubject,
          isAllowed: ({ subject }) => allowed.has(subject),
        })
      : accessVerifier;
  const models = await Promise.all(
    (sparkySettings ? [sparky, copilot] : [copilot]).map(async (model) => {
      if (model.provider === "sparky") {
        return withThinking(model, { ...model, reasoning: true });
      }
      const catalog = await resolveBundledProviderStaticCatalogModel({
        provider: model.provider,
        modelId: model.id,
        cfg: config,
        workspaceDir,
      });
      return withThinking(
        {
          ...model,
          ...(catalog?.contextWindow ? { contextWindow: catalog.contextWindow } : {}),
        },
        catalog,
      );
    }),
  );
  const sharedTurnRuntime = createProtectedSharedTurnRuntime(
    { config, agentDir, workspaceDir },
    models,
  );
  startupTrace.mark("protected.catalog");
  const ownerProfileId = admissions.find(
    ({ status, issuer, subject, profileId }) =>
      status === "approved" &&
      issuer === accessIssuer &&
      subject === settings.ownerSubject &&
      subject !== undefined &&
      profileId,
  )?.profileId;
  if (ownerProfileId) {
    try {
      const { warmProtectedOwnerAliasReader } = await import("./state-worker-context.js");
      await warmProtectedOwnerAliasReader(
        stateRoot.rootReal,
        ownerProfileId,
        stateOwner.assertCurrent,
      );
    } catch (error) {
      stateOwner.assertCurrent();
      process.stderr.write(
        `Protected owner alias warm-up unavailable (${publicError(error).code}).\n`,
      );
    }
  }
  const memberMemory = createProtectedMemberMemory();
  startupTrace.mark("protected.owner-alias-reader");
  const copilotTestSubject =
    settings.memberScripts && settings.ownerSubject && settings.testClientId
      ? protectedTestClientSubject(settings.testClientId)
      : undefined;
  const ownerCopilotEnabled =
    settings.ownerCopilotAllChats === true ||
    settings.ownerCopilotScheduled === true ||
    settings.ownerCopilotChat !== undefined ||
    copilotTestSubject !== undefined;
  const scripts = createProtectedScriptBroker({
    enabled: settings.memberScripts === true,
    control: createMemberWorkerControl(settings.memberWorkerEndpoint),
    onWarmRetired: (event): void => app.recordWarmRetired(event),
    onNativeExchangeFailed: (phase, failure, warmOrigin, preparation): void =>
      app.recordNativeExchangeFailed(phase, failure, warmOrigin, preparation),
    onWorkerMemoryTelemetry: (samples) => {
      void app.recordWorkerMemory(samples).catch((error: unknown) => {
        console.warn("[protected-telemetry] worker memory write failed:", publicError(error).code);
      });
    },
    onFence: (phase, error) => {
      process.stderr.write(
        `${JSON.stringify({
          event: "protected-script-broker-fenced",
          phase,
          code: publicError(error).code,
          ...(error instanceof MemberWorkerFailure && {
            workerReason: error.reason,
            operation: error.operation,
          }),
          ...(error instanceof MemberWorkerConnectionLost && {
            transport: "connection-lost",
            operation: error.operation,
          }),
        })}\n`,
      );
    },
    onCleanupError: (error) => {
      if (error instanceof NativeSparePreparationFailure) {
        process.stderr.write(
          `${JSON.stringify({
            event: "protected-native-spare-prepare-failed",
            phase: error.phase,
            reason: error.exchangeReason,
            openElapsedMs: error.openElapsedMs,
          })}\n`,
        );
        return;
      }
      const reason =
        error instanceof MemberWorkerFailure
          ? `: ${error.reason}${error.operation ? ` (${error.operation})` : ""}`
          : `: ${memberWorkerErrorKind(error)}`;
      process.stderr.write(
        `Protected script cleanup failed (${publicError(error).code}${reason}).\n`,
      );
    },
  });
  await scripts.start().catch((error: unknown) => {
    const scope = scripts.availability().available ? "networkless execution" : "runtime";
    process.stderr.write(`Protected script ${scope} unavailable (${publicError(error).code}).\n`);
  });
  const scriptAcceptance = createProtectedMemberWorkerAcceptance({
    broker: scripts,
    assertCurrent: () => stateOwner.assertCurrent(),
  });
  const accessInvites =
    invitePolicySupported && settings.ownerSubject
      ? (await import("./access-invites.js")).createProtectedAccessInvites({
          stateDir,
          accessIssuer,
          ownerSubject: settings.ownerSubject,
          triggerPolicy: policySync.trigger,
          policyStatus: policySync.getStatus,
          verifySetupIdentity: verifyIdentity.verifySetupIdentity,
          onClaim: (subject) => {
            allowed.add(subject);
          },
        })
      : undefined;
  const ownerGmail = settings.ownerGmail
    ? await (async () => {
        if (process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY !== "1") {
          throw new ProtectedStartupError("Owner Gmail requires the installed protected release.");
        }
        const { createOwnerGmail } = await import("./owner-gmail.js");
        const { readOwnerGmailOperator } = await import("./gmail-operator.js");
        const { createProtectedGmailCredentialStore } = await import("./gmail-credential-store.js");
        const operator = await readOwnerGmailOperator(storageKeyPath);
        if (!operator) {
          throw new ProtectedStartupError("Owner Gmail operator configuration is required.");
        }
        const owner = admissions.find(
          (entry) =>
            entry.status === "approved" &&
            entry.issuer === accessIssuer &&
            entry.subject === settings.ownerSubject &&
            entry.profileId === operator.profileId,
        );
        if (!owner) {
          throw new ProtectedStartupError("Owner Gmail requires the admitted owner profile.");
        }
        return createOwnerGmail({
          origin,
          operator,
          store: createProtectedGmailCredentialStore(stateDir, stateOwner.assertCurrent, {
            profileId: operator.profileId,
            clientId: operator.clientId,
          }),
        });
      })()
    : undefined;
  const sparkyBaseUrl = config.models?.providers?.sparky?.baseUrl;
  const resolveSparkyKey = async () => {
    if (!sparkySettings) {
      throw new Error("Sparky is not configured.");
    }
    return sparkySettings.apiKey;
  };
  let firstSendAccepted = false;
  const app = createProtectedHttp({
    origin,
    filesOrigin: settings.filesOrigin,
    stateDir,
    accessIssuer,
    probeGuestReadiness:
      settings.memberScripts || ownerCopilotEnabled ? scripts.probeGuestReadiness : undefined,
    ownerSubject: settings.ownerSubject,
    ownerCopilotDelegation,
    heartbeatSparky: sparkyBaseUrl
      ? prepareNativeSparkyHeartbeat(
          { baseUrl: sparkyBaseUrl, model: sparky.id, resolveCredential: resolveSparkyKey },
          scripts,
          stateOwner.assertCurrent,
        )
      : undefined,
    ownerCopilotChat: settings.ownerCopilotChat,
    ownerCopilotAllChats: settings.ownerCopilotAllChats,
    ownerCopilotScheduled: settings.ownerCopilotScheduled,
    copilotTestSubject,
    ownerTestStorageSubject:
      settings.ownerTestDigest && settings.ownerSubject && settings.testClientId
        ? protectedTestClientSubject(settings.testClientId)
        : undefined,
    reportReader:
      settings.reportReaderDigest && settings.ownerSubject && settings.testClientId
        ? (await import("./report-reader.js")).createProtectedReportReader({
            digest: settings.reportReaderDigest,
            ownerSubject: settings.ownerSubject,
            testClientId: settings.testClientId,
          })
        : undefined,
    onRemoveSubject: (subject) => {
      allowed.delete(subject);
      verifyIdentity.invalidateSubject(subject);
    },
    onPolicyChanged: policySync.trigger,
    isPolicyInFlight: policySync.isInFlight,
    getPolicyStatus: policySync.getStatus,
    accessInvites,
    usersRoot,
    directory: {
      issuer: accessIssuer,
      get allowedSubjects() {
        return [...allowed];
      },
    },
    maxChatsPerUser: 100,
    maxFileBytes: protectedMaxFileBytes,
    storageLimits: settings.storageLimits,
    assertStorageHostCurrent: () => stateOwner.assertCurrent(),
    ...(disclosureTransport ? { proxyDisclosures: disclosureTransport.register } : {}),
    privateConnectorCopilotOrigin: behindReleaseEntry
      ? settings.privateConnectorCopilotOrigin
      : undefined,
    verifyIdentity,
    answerAccessProof: verifyIdentity.answerProof,
    onUserSendAccepted() {
      if (!firstSendAccepted) {
        firstSendAccepted = true;
        stampReleaseTiming("first-send", "end");
      }
    },
    providerRelay: createProviderRelay(),
    memberMemory,
    memoryReview: createProtectedMemoryReview(),
    ...personalConnection,
    localPersonalConnections: settings.localPersonalConnections,
    ownerGmail,
    turns: createNativeProtectedTurns({
      config,
      workspaceDir,
      agentDir,
      memberMemory,
      scripts,
      models,
      sharedTurnRuntime,
      resolveSparkyKey,
    }),
  });
  startupTrace.mark("protected.runtime-composition");
  stateOwner.assertCurrent();
  const [warmupMs, recoveryMs, nativeDependenciesMs, chatProjectionMs] = await Promise.all([
    (async () => {
      const started = performance.now();
      await sharedTurnRuntime.warm("protected").catch((error: unknown) => {
        stateOwner.assertCurrent();
        process.stderr.write(
          `Protected model warm-up was unavailable (${publicError(error).code}); the first matching turn will prepare it.\n`,
        );
      });
      return performance.now() - started;
    })(),
    (async () => {
      const started = performance.now();
      const recovered = await app.recoverTransient(stateOwner.assertCurrent);
      if (recovered.skipped) {
        throw new ProtectedStartupError(
          "Child ownership is ambiguous. Inspect the isolated state before starting.",
        );
      }
      await app.seedDelegatedUsage();
      await app.startChatModelFallback();
      await app.recoverFirstTurnFiles(stateOwner.assertCurrent);
      return performance.now() - started;
    })(),
    (async () => {
      const started = performance.now();
      await loadNativeProtectedTurnDependencies().catch((error: unknown) => {
        stateOwner.assertCurrent();
        process.stderr.write(
          `Protected native turn dependencies could not preload (${publicError(error).code}).\n`,
        );
      });
      return performance.now() - started;
    })(),
    (async () => {
      const started = performance.now();
      await app.warmChatProjection();
      return performance.now() - started;
    })(),
  ]);
  startupTrace.mark("protected.model-warmup-and-recovery");
  startupTrace.detail("protected.model-warmup-and-recovery-breakdown", [
    ["warmupMs", warmupMs],
    ["recoveryMs", recoveryMs],
    ["nativeDependenciesMs", nativeDependenciesMs],
    ["chatProjectionMs", chatProjectionMs],
  ]);
  const scheduler = startPhaseBreakdown();
  const schedulerStartedAt = performance.now();
  const schedulerStart = startupHostSample("start");
  const schedulerCpu = process.cpuUsage();
  const memberSteps = new Map<string, number>();
  const recordMemberStep = (name: string, durationMs: number) => {
    memberSteps.set(name, (memberSteps.get(name) ?? 0) + durationMs);
  };
  const recoveryReady = Promise.withResolvers<void>();
  const listenerReady = Promise.withResolvers<void>();
  const schedulerStartup = app
    .startAutomations(stateOwner.assertCurrent, scheduler.record, recordMemberStep, () => {
      recoveryReady.resolve();
      return listenerReady.promise;
    })
    .catch((error: unknown) => {
      throw new ProtectedStartupError(
        `Protected automations could not start (${publicError(error).code}). Check owner access and protected storage recovery before restarting.`,
        { cause: error },
      );
    });
  await Promise.race([recoveryReady.promise, schedulerStartup]);
  startupTrace.mark("protected.scheduler-recovery");
  await timeReleasePhase("artifact-recovery", () => app.recoverInterruptedArtifacts());
  startupTrace.mark("protected.artifact-recovery");
  const retention = await startProtectedUsageRetention(stateDir, app.expireRetainedEvidence);
  const tokenAlerts = startProtectedCopilotTokenAlerts(stateDir, accessIssuer);
  scheduler.record("usageRetentionMs");
  policySync.trigger();
  const entryDisclosures = disclosureTransport?.bind(app, runtimeLifetime.signal);
  const server = createProtectedServer(
    origin,
    entryDisclosures?.fetch ?? app.fetch,
    staticClient,
    behindReleaseEntry ? "runtime-proxy" : "direct",
    stateDir,
    behindReleaseEntry ? undefined : settings.filesOrigin,
  );
  const ingestFailures = () =>
    app.ingestRequestFailures().catch((error: unknown) => {
      console.warn(
        "[protected-telemetry] failure handoff could not be ingested:",
        publicError(error).code,
      );
    });
  let failureIngestTimer: NodeJS.Timeout | undefined;
  const ingestFailureLoop = async () => {
    await ingestFailures();
    if (!runtimeLifetime.signal.aborted) {
      failureIngestTimer = setTimeout(() => void ingestFailureLoop(), 5_000).unref();
    }
  };
  let seatsAeroLoginActive = false;
  const deploymentControl = await createProtectedDeploymentControl(
    path.join(path.dirname(configPath), "runtime-control.sock"),
    async (action, signal, publishUrl) => {
      stateOwner.assertCurrent();
      const storageAlert = getStorageAlertAction(action);
      const toolEvidenceRunId = getTurnToolEvidenceRunId(action);
      let result: unknown;
      if (action === "member-worker-acceptance") {
        result = await scriptAcceptance.run(signal);
      } else if (action === ownerCopilotQualificationAction) {
        result = await app.qualifyOwnerCopilot(signal);
      } else if (toolEvidenceRunId) {
        const { readProtectedTurnToolEvidence } = await import("./feedback-store.js");
        stateOwner.assertCurrent();
        signal.throwIfAborted();
        result = await readProtectedTurnToolEvidence(stateDir, toolEvidenceRunId);
      } else if (action === seatsAeroLoginAction) {
        if (!settings.ownerSubject) {
          return {
            status: "failed",
            message: "Configure the protected Alcove owner before connecting Seats.aero.",
          };
        }
        if (seatsAeroLoginActive) {
          return {
            status: "failed",
            message: "Another Seats.aero sign-in is running. Finish or cancel it first.",
          };
        }
        seatsAeroLoginActive = true;
        try {
          const { runProtectedTravelLoopbackLogin } = await import("./travel-oauth.js");
          stateOwner.assertCurrent();
          signal.throwIfAborted();
          await runProtectedTravelLoopbackLogin(
            AbortSignal.any([signal, runtimeLifetime.signal]),
            publishUrl,
          );
          result = { status: "connected" };
        } catch (error) {
          if (!(error instanceof ProtectedError)) {
            throw error;
          }
          result =
            error.code === "travel_oauth_connected"
              ? { status: "already-connected" }
              : { status: "failed", message: error.message };
        } finally {
          seatsAeroLoginActive = false;
        }
      } else if (action === ownerGmailDelegationAction) {
        result = ownerGmail ? await ownerGmail.delegateAccess(signal) : { status: "unavailable" };
      } else if (action === ownerConnectionsStatusAction && behindReleaseEntry) {
        result = await app.readInstalledOwnerConnectionsStatus(
          AbortSignal.any([signal, runtimeLifetime.signal, AbortSignal.timeout(25_000)]),
        );
      } else if (action === "drain") {
        scriptAcceptance.beginClose();
        result = await app.drainUserRequests(undefined, "release");
      } else if (storageAlert) {
        const { notifyProtectedHostStorage, notifyProtectedWorkerStorage } =
          await import("./push.js");
        const owner = {
          stateDir,
          issuer: accessIssuer,
          ownerSubject: settings.ownerSubject,
          assertCurrent: () => {
            stateOwner.assertCurrent();
            signal.throwIfAborted();
          },
        };
        owner.assertCurrent();
        const accepted =
          "thresholdGiB" in storageAlert
            ? await notifyProtectedHostStorage({ ...owner, ...storageAlert })
            : await notifyProtectedWorkerStorage({ ...owner, ...storageAlert });
        result = { accepted };
      } else {
        throw new Error("Unknown runtime deployment operation.");
      }
      stateOwner.assertCurrent();
      signal.throwIfAborted();
      return result;
    },
  );
  const stopKeyRefresh = verifyIdentity.startKeyRefresh();
  startupTrace.mark("protected.deployment-control");
  const stop = (exitCode: number) => {
    if (runtimeLifetime.signal.aborted) {
      return;
    }
    runtimeLifetime.abort();
    clearTimeout(failureIngestTimer);
    listenerReady.resolve();
    startupTrace.close();
    stopKeyRefresh();
    scriptAcceptance.beginClose();
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      process.exit(1);
    }, 8_000);
    retention.beginClose();
    tokenAlerts.beginClose();
    void closeProtectedServer(
      server,
      {
        shutdown: async () => {
          await Promise.all([
            app.shutdown().finally(async () => {
              await scriptAcceptance.shutdown().finally(async () => {
                await scripts.shutdown();
              });
            }),
            retention.stop(),
            tokenAlerts.stop(),
            policySync.stop(),
            deploymentControl.close(),
          ]);
        },
      },
      stateDir,
    )
      .then(() => {
        releaseStateOwner();
        process.exit(exitCode);
      })
      .catch(() => {
        process.stderr.write("Protected listener could not settle cleanly.\n");
        process.exit(1);
      })
      .finally(() => clearTimeout(deadline));
  };
  server.once("error", () => {
    process.stderr.write("Protected listener failed.\n");
    void recordRuntimeFailure(stateDir, "runtime_listener_failed").then(() => stop(1));
  });
  process.once("SIGTERM", () => stop(0));
  void schedulerStartup.then(
    (workload) => {
      const schedulerCpuUsed = process.cpuUsage(schedulerCpu);
      startupTrace.detail("protected.scheduler-and-retention", [
        ["durationMs", performance.now() - schedulerStartedAt],
      ]);
      startupTrace.detail("protected.scheduler-breakdown", scheduler.timings);
      if (workload) {
        const { members, memberWorkloads } = workload;
        memberWorkloads.sort(
          (a, b) =>
            a.automations - b.automations ||
            a.enabledAutomations - b.enabledAutomations ||
            a.publications.member - b.publications.member ||
            a.publications.isolated - b.publications.isolated ||
            (a.mainItems ?? -1) - (b.mainItems ?? -1),
        );
        startupTrace.detail("protected.scheduler-workload", [
          ["members", members],
          ["memberWorkloads", JSON.stringify(memberWorkloads)],
        ]);
      }
      startupTrace.detail("protected.member-startup-breakdown", [
        ["schedulerCpuMs", Math.round((schedulerCpuUsed.user + schedulerCpuUsed.system) / 1000)],
        ...schedulerStart,
        ...startupHostSample("end"),
        ...[...memberSteps]
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([name, ms]): [string, number] => [name, Math.round(ms)]),
      ]);
    },
    async (error: unknown) => {
      if (!runtimeLifetime.signal.aborted) {
        process.stderr.write(`${describeStartupFailure(error)}\n`);
        scriptAcceptance.beginClose();
        const recordFailure = recordRuntimeFailure(stateDir, "runtime_scheduler_failed");
        try {
          const result = await app.drainUserRequests();
          if (!result.drained) {
            process.stderr.write(
              `Protected startup failure interrupted ${result.remainingUserRequests} remaining operations after drain.\n`,
            );
          }
        } catch {
          process.stderr.write("Protected startup failure could not drain accepted work.\n");
        } finally {
          await recordFailure;
          stop(1);
        }
      }
    },
  );
  server.listen(
    settings.candidatePort ?? (behindReleaseEntry ? port + 2 : port),
    "127.0.0.1",
    () => {
      scheduler.record("listenerMs");
      startupTrace.mark("ready");
      stampReleaseTiming("listener-ready", "end");
      void timeReleasePhase("storage-measurement", () => app.initializeStorageMeasurement()).catch(
        (error: unknown) => {
          if (!runtimeLifetime.signal.aborted) {
            process.stderr.write(
              `Protected startup storage measurement failed (${publicError(error).code}); storage admission will measure on demand.\n`,
            );
          }
        },
      );
      listenerReady.resolve();
      void ingestFailureLoop();
    },
  );
}

async function failProtectedStartup(error: unknown): Promise<never> {
  const storageFailure =
    error instanceof Error &&
    /Protected storage key|Protected storage encryption|is encrypted but its key is unavailable|could not be opened with the configured storage key|invalid encryption key check/iu.test(
      error.message,
    );
  process.stderr.write(
    storageFailure
      ? "Protected runtime initialization failed. Restore the original storage key or provision it before startup; never replace a lost key.\n"
      : `${error instanceof ProtectedStartupError || error instanceof ProtectedWorkerBuildError ? error.message : "Protected runtime initialization failed. Check isolated runtime configuration."}\n`,
  );
  let detail: string;
  try {
    detail = describeStartupFailure(error);
  } catch {
    detail = "Startup failure details could not be formatted.";
  }
  process.stderr.write(`${detail}\n`);
  await recordRuntimeFailure(
    process.env.OPENCLAW_STATE_DIR,
    storageFailure ? "runtime_storage_unavailable" : "runtime_start_failed",
  );
  // A failed startup can already own database workers. Keep the lease until process death.
  process.exit(1);
}

async function recordRuntimeFailure(
  stateDir: string | undefined,
  reason:
    | "runtime_start_failed"
    | "runtime_storage_unavailable"
    | "runtime_listener_failed"
    | "runtime_scheduler_failed",
) {
  if (!stateDir || !path.isAbsolute(stateDir) || process.getuid?.() === 0) {
    return;
  }
  try {
    const { publishHostFailure } = await import("./telemetry-failure-handoff.js");
    await publishHostFailure(stateDir, reason);
  } catch {
    process.stderr.write("Protected runtime failure telemetry could not be saved.\n");
  }
}

if (import.meta.main) {
  void startProtectedRuntime(process.argv[2]).catch(failProtectedStartup);
}
