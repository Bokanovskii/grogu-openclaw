// Discovers available updates without changing the installation.
import {
  asDateTimestampMs,
  timestampMsToIsoString,
} from "@openclaw/normalization-core/number-coercion";
import type {
  UpdateAvailable,
  UpdateScheduleState,
} from "../../packages/gateway-protocol/src/index.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RemoteCatalogPublicationResult } from "../model-catalog/remote-overlay.js";
import {
  refreshRemoteModelCatalog,
  REMOTE_MODEL_CATALOG_TTL_MS,
} from "../model-catalog/remote-refresh.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import { VERSION } from "../version.js";
import { isTruthyEnvValue } from "./env.js";
import type { GatewayScheduler } from "./gateway-scheduler.js";
import { checkTelemetryUpdate } from "./telemetry.js";
import {
  channelToNpmTag,
  normalizeUpdateChannel,
  resolveEffectiveUpdateChannel,
  DEFAULT_PACKAGE_CHANNEL,
  type UpdateChannel,
} from "./update-channels.js";
import {
  createGatewayUpdateLifecycle,
  currentUpdateCheckLifecycle,
  type UpdateCheckLifecycle,
} from "./update-check-lifecycle.js";
import { compareSemverStrings, resolveNpmChannelTag } from "./update-check.js";
import { resolveDevGitCommits } from "./update-git-metadata.js";
import {
  prepareStartupUpdateInstall,
  resolveStartupInstallStatus,
  withUpdateInstallStatus,
} from "./update-install-status.js";
import {
  getUpdateSchedule,
  resetUpdateStatusState,
  setUpdateAvailableCache,
  setUpdateScheduleCache,
  withoutUpdateTarget,
} from "./update-status-state.js";

type UpdateCheckState = {
  lastCheckedAt?: string;
  lastCheckedChannel?: UpdateChannel;
  lastNotifiedVersion?: string;
  lastNotifiedTag?: string;
  lastAvailableVersion?: string;
  lastAvailableTag?: string;
};

export async function getUpdateEffectiveChannel(): Promise<UpdateChannel> {
  const { status } = await initializeGatewayUpdateStatus();
  return resolveEffectiveUpdateChannel({
    currentVersion: VERSION,
    installKind: status.installKind,
    git: status.git,
  }).channel;
}

export function resetUpdateAvailableStateForTest(scheduler: GatewayScheduler): void {
  resetUpdateStatusState();
  createGatewayUpdateLifecycle(scheduler);
}

const UPDATE_CHECK_STATE_KEY = "update.checkState";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
function readState(): UpdateCheckState {
  return readConfigMachineState<UpdateCheckState>(UPDATE_CHECK_STATE_KEY) ?? {};
}

function writeState(state: UpdateCheckState): void {
  writeConfigMachineState(UPDATE_CHECK_STATE_KEY, state);
}

function isPersistedAvailabilityForChannel(params: {
  state: UpdateCheckState;
  channel: UpdateChannel;
}): boolean {
  if (params.state.lastCheckedChannel !== params.channel) {
    return false;
  }
  const tag = params.state.lastAvailableTag?.trim();
  if (params.channel === "stable") {
    return !tag || tag === "latest";
  }
  if (params.channel === "beta") {
    return tag === "beta" || tag === "latest";
  }
  return tag === params.channel;
}

function resolvePersistedUpdateAvailable(
  state: UpdateCheckState,
  channel: UpdateChannel,
): UpdateAvailable | null {
  const latestVersion = state.lastAvailableVersion?.trim();
  if (!latestVersion || !isPersistedAvailabilityForChannel({ state, channel })) {
    return null;
  }
  const cmp = compareSemverStrings(VERSION, latestVersion);
  if (cmp == null || cmp >= 0) {
    return null;
  }
  return {
    currentVersion: VERSION,
    latestVersion,
    channel: state.lastAvailableTag?.trim() || channelToNpmTag(channel),
  };
}

function clearAvailabilityState(nextState: UpdateCheckState): void {
  delete nextState.lastAvailableVersion;
  delete nextState.lastAvailableTag;
}

function resolveUpdateCheckNowMs(valueMs: unknown): number {
  return asDateTimestampMs(valueMs) ?? asDateTimestampMs(Date.now()) ?? 0;
}

function resolveUpdateCheckTimestamp(valueMs: unknown): string {
  return (
    timestampMsToIsoString(valueMs) ??
    timestampMsToIsoString(resolveUpdateCheckNowMs(Date.now())) ??
    new Date().toISOString()
  );
}

/** Shares local install discovery within the Gateway lifecycle. */
export function initializeGatewayUpdateStatus(): ReturnType<typeof resolveStartupInstallStatus> {
  return currentUpdateCheckLifecycle().initialize();
}

export async function runGatewayUpdateCheck(
  params: {
    getConfig: () => OpenClawConfig;
    log: { info: (msg: string, meta?: Record<string, unknown>) => void };
    isNixMode: boolean;
    allowInTests?: boolean;
    onUpdateAvailableChange?: (updateAvailable: UpdateAvailable | null) => void;
    onUpdateScheduleChange?: (schedule: UpdateScheduleState) => void;
    signal?: AbortSignal;
  },
  lifecycle = currentUpdateCheckLifecycle(),
): Promise<void> {
  return lifecycle.run((signal) =>
    runGatewayUpdateCheckOwned(
      { ...params, signal: params.signal ? AbortSignal.any([signal, params.signal]) : signal },
      lifecycle,
    ),
  );
}

async function runGatewayUpdateCheckOwned(
  params: Parameters<typeof runGatewayUpdateCheck>[0] & { signal: AbortSignal },
  lifecycle: UpdateCheckLifecycle,
): Promise<void> {
  const setAvailable = (next: UpdateAvailable | null) =>
    setUpdateAvailableCache({ next, onUpdateAvailableChange: params.onUpdateAvailableChange });
  const setSchedule = (next: UpdateScheduleState) =>
    setUpdateScheduleCache({ next, onUpdateScheduleChange: params.onUpdateScheduleChange });
  params.signal?.throwIfAborted();
  if (!params.allowInTests && (process.env.VITEST || process.env.NODE_ENV === "test")) {
    return;
  }
  if (params.isNixMode) {
    return;
  }
  const cfg = params.getConfig();
  const configChannel = normalizeUpdateChannel(cfg.update?.channel);
  const checksDisabledByEnv = isTruthyEnvValue(process.env.OPENCLAW_NO_AUTO_UPDATE);
  if (cfg.update?.checkOnStart === false || checksDisabledByEnv) {
    setAvailable(null);
    const schedule = getUpdateSchedule();
    const channel = configChannel ?? schedule?.channel ?? DEFAULT_PACKAGE_CHANNEL;
    const currentSchedule =
      schedule?.channel === channel ? schedule : { channel, autoEnabled: false };
    setSchedule(withoutUpdateTarget({ ...currentSchedule, autoEnabled: false }));
    return;
  }
  const {
    installStatus,
    channel: configuredChannel,
    readOnlySchedule,
  } = await prepareStartupUpdateInstall(lifecycle.initialize, configChannel, params.signal);
  if (readOnlySchedule) {
    setAvailable(null);
    setSchedule(readOnlySchedule);
    return;
  }
  const schedule = getUpdateSchedule();
  const initialSchedule: UpdateScheduleState =
    schedule?.channel === configuredChannel
      ? { ...schedule, autoEnabled: false }
      : { channel: configuredChannel, autoEnabled: false };
  setSchedule(initialSchedule);

  if (configuredChannel === "extended-stable" || configuredChannel === "dev") {
    setSchedule(
      withUpdateInstallStatus(
        getUpdateSchedule() ?? initialSchedule,
        installStatus.status,
        configuredChannel === "dev",
        installStatus.installReceipt,
        installStatus.root,
      ),
    );
  }
  if (configuredChannel === "extended-stable" && installStatus.status.installKind !== "package") {
    setAvailable(null);
    setSchedule(withoutUpdateTarget(getUpdateSchedule() ?? initialSchedule));
    return;
  }

  const isDevGit = configuredChannel === "dev" && installStatus.status.installKind === "git";
  const telemetryUpdate = await checkTelemetryUpdate(params.getConfig, { surface: "gateway" });
  params.signal?.throwIfAborted();
  const state = readState();
  const rawNow = Date.now();
  const now = resolveUpdateCheckNowMs(rawNow);
  const rawNowIsValid = asDateTimestampMs(rawNow) !== undefined;
  const lastCheckedAt = state.lastCheckedAt ? Date.parse(state.lastCheckedAt) : null;
  const persistedAvailable = isDevGit
    ? null
    : resolvePersistedUpdateAvailable(state, configuredChannel);
  const cacheMatchesChannel = state.lastCheckedChannel === configuredChannel;
  const shouldBypassSharedThrottle = isDevGit || !cacheMatchesChannel;
  setAvailable(persistedAvailable);
  if (persistedAvailable) {
    setSchedule({
      ...(getUpdateSchedule() ?? initialSchedule),
      target: { kind: "package", version: persistedAvailable.latestVersion },
    });
  }
  if (
    !shouldBypassSharedThrottle &&
    rawNowIsValid &&
    lastCheckedAt &&
    Number.isFinite(lastCheckedAt) &&
    now - lastCheckedAt < UPDATE_CHECK_INTERVAL_MS
  ) {
    return;
  }

  const { root, status, installReceipt } = installStatus;
  setSchedule(
    withUpdateInstallStatus(
      getUpdateSchedule() ?? initialSchedule,
      status,
      isDevGit,
      installReceipt,
      root,
    ),
  );

  const nextState: UpdateCheckState = {
    ...state,
    lastCheckedAt: resolveUpdateCheckTimestamp(now),
    lastCheckedChannel: configuredChannel,
  };
  if (!cacheMatchesChannel) {
    clearAvailabilityState(nextState);
  }

  if (isDevGit) {
    clearAvailabilityState(nextState);
    const git = status.git;
    if (
      typeof git?.behind !== "number" ||
      git.behind <= 0 ||
      !git.sha ||
      !git.upstream ||
      !git.upstreamSha
    ) {
      setAvailable(null);
      setSchedule(withoutUpdateTarget(getUpdateSchedule() ?? initialSchedule));
      writeState(nextState);
      return;
    }
    const currentSha = git.sha;
    const upstreamRef = git.upstream;
    const upstreamSha = git.upstreamSha;
    const commitsBehind = git.behind;
    const commits = await resolveDevGitCommits({
      root: git.root,
      currentSha,
      upstreamSha,
      signal: params.signal,
    });
    params.signal?.throwIfAborted();

    const target: NonNullable<UpdateScheduleState["target"]> = {
      kind: "git",
      upstreamRef,
      upstreamSha,
      commitsBehind,
    };
    const nextAvailable: UpdateAvailable = {
      currentVersion: VERSION,
      latestVersion: VERSION,
      channel: "dev",
      currentSha,
      upstreamRef,
      upstreamSha,
      ...(git.repositoryUrl ? { repositoryUrl: git.repositoryUrl } : {}),
      commitsBehind,
      commits,
    };
    setAvailable(nextAvailable);
    setSchedule({ ...(getUpdateSchedule() ?? initialSchedule), target });

    writeState(nextState);
    return;
  }

  if (status.installKind !== "package") {
    clearAvailabilityState(nextState);
    setAvailable(null);
    setSchedule(withoutUpdateTarget(getUpdateSchedule() ?? initialSchedule));
    writeState(nextState);
    return;
  }

  const channel = configuredChannel;
  const resolved =
    channel !== "stable"
      ? await resolveNpmChannelTag({ channel })
      : {
          tag: "latest",
          version: telemetryUpdate?.version ?? null,
        };
  params.signal?.throwIfAborted();
  const tag = resolved.tag;
  if (!resolved.version) {
    if (channel === "extended-stable") {
      clearAvailabilityState(nextState);
      setAvailable(null);
      setSchedule(withoutUpdateTarget(getUpdateSchedule() ?? initialSchedule));
    }
    writeState(nextState);
    return;
  }
  const cmp = compareSemverStrings(VERSION, resolved.version);
  if (cmp != null && cmp < 0) {
    const nextAvailable: UpdateAvailable = {
      currentVersion: VERSION,
      latestVersion: resolved.version,
      channel: tag,
    };
    const target: NonNullable<UpdateScheduleState["target"]> = {
      kind: "package",
      version: resolved.version,
    };
    setSchedule({ ...(getUpdateSchedule() ?? initialSchedule), target });
    setAvailable(nextAvailable);
    nextState.lastAvailableVersion = resolved.version;
    nextState.lastAvailableTag = tag;
    const shouldNotify =
      state.lastNotifiedVersion !== resolved.version || state.lastNotifiedTag !== tag;
    if (shouldNotify) {
      const updateNotice = `update available (${tag}): v${resolved.version} (current v${VERSION}).`;
      const note = telemetryUpdate?.note
        ? sanitizeTerminalText(telemetryUpdate.note).trim().slice(0, 500)
        : undefined;
      params.log.info(note ? `${updateNotice} Note: ${note}` : updateNotice);
      nextState.lastNotifiedVersion = resolved.version;
      nextState.lastNotifiedTag = tag;
    }
  } else {
    clearAvailabilityState(nextState);
    setAvailable(null);
    setSchedule(withoutUpdateTarget(getUpdateSchedule() ?? initialSchedule));
  }

  writeState(nextState);
}

export function createGatewayUpdateCheck(params: {
  lifecycle: UpdateCheckLifecycle;
  getConfig: () => OpenClawConfig;
  applyRemoteCatalogUpdate: (signal: AbortSignal) => Promise<RemoteCatalogPublicationResult>;
  log: { info: (msg: string, meta?: Record<string, unknown>) => void };
  isNixMode: boolean;
  onUpdateAvailableChange?: (updateAvailable: UpdateAvailable | null) => void;
  onUpdateScheduleChange?: (schedule: UpdateScheduleState) => void;
}): {
  initialize: () => ReturnType<typeof resolveStartupInstallStatus>;
  start: () => void;
  stop: () => Promise<void>;
} {
  const { lifecycle } = params;
  let started = false;
  return {
    initialize: lifecycle.initialize,
    stop: lifecycle.stop,
    start: () => {
      if (started || lifecycle.signal.aborted) {
        return;
      }
      started = true;
      lifecycle.schedule("update.check", async () => {
        try {
          await runGatewayUpdateCheck(params, lifecycle);
        } catch {
          // Discovery failures must not crash or retire the Gateway update loop.
        }
        return UPDATE_CHECK_INTERVAL_MS;
      });
      lifecycle.schedule("update.remote-model-catalog", async () => {
        let nextCheckInMs = REMOTE_MODEL_CATALOG_TTL_MS;
        try {
          const result = await refreshRemoteModelCatalog({
            config: params.getConfig(),
            signal: lifecycle.signal,
          });
          if (lifecycle.signal.aborted) {
            return REMOTE_MODEL_CATALOG_TTL_MS;
          }
          nextCheckInMs =
            result.status === "fresh" ? result.nextCheckInMs : REMOTE_MODEL_CATALOG_TTL_MS;
          if (result.status === "error") {
            params.log.info(
              "remote model catalog refresh failed; next check in 6 hours, or run openclaw models refresh",
              { error: result.error },
            );
          } else if (result.status !== "disabled") {
            const state = await params.applyRemoteCatalogUpdate(lifecycle.signal);
            if (state === "published") {
              params.log.info("remote model catalog applied");
            } else if (state === "superseded") {
              params.log.info("remote model catalog check superseded; deferred to the next check");
            }
          }
        } catch (error) {
          if (!lifecycle.signal.aborted) {
            params.log.info("remote model catalog check failed", { error: String(error) });
          }
        }
        return nextCheckInMs;
      });
    },
  };
}
