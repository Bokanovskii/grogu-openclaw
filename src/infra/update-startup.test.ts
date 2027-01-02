// Covers startup update discovery and model catalog refresh.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { writeUpdateInstallReceiptRowSync } from "./restart-sentinel-store.js";
import { createGatewayUpdateLifecycle } from "./update-check-lifecycle.js";
import type { UpdateCheckResult } from "./update-check.js";
import { createDevGitStatus } from "./update-startup-git.test-support.js";

const {
  checkTelemetryUpdateMock,
  getRuntimeConfigMock,
  refreshRemoteModelCatalogMock,
  scheduleGatewayRestartMock,
  startManagedServiceUpdateHandoffMock,
  versionMock,
} = await vi.hoisted(() => import("./update-startup.test-support.js"));

const UPDATE_CHECK_STATE_KEY = "update.checkState";

type PersistedUpdateCheckState = {
  lastCheckedAt?: string;
  lastCheckedChannel?: "stable" | "extended-stable" | "beta" | "dev";
  lastNotifiedVersion?: string;
  lastNotifiedTag?: string;
  lastAvailableVersion?: string;
  lastAvailableTag?: string;
  autoInstallId?: string;
  autoFirstSeenVersion?: string;
  autoFirstSeenTag?: string;
  autoFirstSeenAt?: string;
  autoLastAttemptVersion?: string;
  autoLastAttemptAt?: string;
};

describe("update-startup", () => {
  let testState: OpenClawTestState;
  let scheduler: ReturnType<typeof createTestGatewayScheduler>;
  let clock: ReturnType<typeof createGatewaySchedulerClock>;
  let resolveOpenClawPackageRoot: (typeof import("./openclaw-root.js"))["resolveOpenClawPackageRoot"];
  let checkUpdateStatus: (typeof import("./update-check.js"))["checkUpdateStatus"];
  let resolveNpmChannelTag: (typeof import("./update-check.js"))["resolveNpmChannelTag"];
  let runCommandWithTimeout: (typeof import("../process/exec.js"))["runCommandWithTimeout"];
  let runGatewayUpdateCheckOwner: (typeof import("./update-startup.js"))["runGatewayUpdateCheck"];
  let createGatewayUpdateCheck: (typeof import("./update-startup.js"))["createGatewayUpdateCheck"];
  let getUpdateAvailable: (typeof import("./update-status-state.js"))["getUpdateAvailable"];
  let getUpdateEffectiveChannel: (typeof import("./update-startup.js"))["getUpdateEffectiveChannel"];
  let getUpdateSchedule: (typeof import("./update-status-state.js"))["getUpdateSchedule"];
  let refreshGatewayUpdateStatus: (typeof import("./update-status-schedule.js"))["refreshGatewayUpdateStatus"];
  let resetUpdateAvailableStateForTest: (typeof import("./update-startup.js"))["resetUpdateAvailableStateForTest"];
  let loaded = false;
  const updateChecks = new Set<ReturnType<typeof createGatewayUpdateCheck>>();

  type UpdateCheckFixtureParams = Omit<
    Parameters<typeof createGatewayUpdateCheck>[0],
    "getConfig" | "log" | "isNixMode" | "lifecycle" | "applyRemoteCatalogUpdate"
  > & {
    cfg: OpenClawConfig;
    log?: Parameters<typeof createGatewayUpdateCheck>[0]["log"];
    isNixMode?: boolean;
    applyRemoteCatalogUpdate?: Parameters<
      typeof createGatewayUpdateCheck
    >[0]["applyRemoteCatalogUpdate"];
  };

  function createTestUpdateCheck({
    cfg,
    log = { info: vi.fn() },
    isNixMode = false,
    applyRemoteCatalogUpdate = async () => "unchanged",
    ...params
  }: UpdateCheckFixtureParams) {
    const check = createGatewayUpdateCheck({
      ...params,
      log,
      isNixMode,
      getConfig: () => cfg,
      applyRemoteCatalogUpdate,
      lifecycle: createGatewayUpdateLifecycle(scheduler),
    });
    updateChecks.add(check);
    return check;
  }

  function scheduleGatewayUpdateCheck(params: UpdateCheckFixtureParams) {
    const check = createTestUpdateCheck(params);
    check.start();
    return check.stop;
  }

  function runGatewayUpdateCheck({
    cfg,
    log = { info: vi.fn() },
    isNixMode = false,
    allowInTests = true,
    ...params
  }: Omit<Parameters<typeof runGatewayUpdateCheckOwner>[0], "getConfig" | "log" | "isNixMode"> & {
    cfg: OpenClawConfig;
    log?: UpdateCheckFixtureParams["log"];
    isNixMode?: boolean;
  }) {
    return runGatewayUpdateCheckOwner({
      ...params,
      log,
      isNixMode,
      allowInTests,
      getConfig: () => cfg,
    });
  }

  function readPersistedUpdateCheckState(): PersistedUpdateCheckState | null {
    return readConfigMachineState<PersistedUpdateCheckState>(UPDATE_CHECK_STATE_KEY) ?? null;
  }

  function expectLastTelemetryConfig(config: OpenClawConfig) {
    const call = checkTelemetryUpdateMock.mock.lastCall;
    expect([call?.[0](), call?.[1]]).toEqual([config, { surface: "gateway" }]);
  }

  function writePersistedUpdateCheckState(state: PersistedUpdateCheckState): void {
    writeConfigMachineState(UPDATE_CHECK_STATE_KEY, { lastCheckedChannel: "stable", ...state });
  }

  beforeEach(async () => {
    versionMock.value = "1.0.0";
    clock = createGatewaySchedulerClock(Date.parse("2026-01-17T10:00:00Z"));
    vi.spyOn(Date, "now").mockImplementation(clock.clock.now);
    scheduler = createTestGatewayScheduler(clock.clock);
    testState = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-update-check-suite-",
      env: {
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_NO_AUTO_UPDATE: undefined,
        OPENCLAW_SUPERVISOR_MODE: undefined,
        OPENCLAW_SERVICE_KIND: undefined,
        OPENCLAW_SERVICE_MARKER: undefined,
        OPENCLAW_GATEWAY_SERVICE_PID: undefined,
        OPENCLAW_LAUNCHD_LABEL: undefined,
        OPENCLAW_SYSTEMD_UNIT: undefined,
        OPENCLAW_WINDOWS_TASK_NAME: undefined,
        INVOCATION_ID: undefined,
        NODE_ENV: "test",
        VITEST: undefined,
      },
    });
    scheduleGatewayRestartMock.mockClear();
    startManagedServiceUpdateHandoffMock.mockClear();
    // Perf: load mocked modules once (after clock/env are set up).
    if (!loaded) {
      ({ resolveOpenClawPackageRoot } = await import("./openclaw-root.js"));
      ({ checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js"));
      ({ runCommandWithTimeout } = await import("../process/exec.js"));
      ({
        runGatewayUpdateCheck: runGatewayUpdateCheckOwner,
        createGatewayUpdateCheck,
        getUpdateEffectiveChannel,
        resetUpdateAvailableStateForTest,
      } = await import("./update-startup.js"));
      ({ refreshGatewayUpdateStatus } = await import("./update-status-schedule.js"));
      ({ getUpdateAvailable, getUpdateSchedule } = await import("./update-status-state.js"));
      loaded = true;
    }
    vi.mocked(resolveOpenClawPackageRoot).mockClear();
    vi.mocked(checkUpdateStatus).mockClear();
    checkTelemetryUpdateMock.mockReset().mockResolvedValue(null);
    vi.mocked(resolveNpmChannelTag).mockClear();
    vi.mocked(runCommandWithTimeout).mockReset().mockResolvedValue({
      stdout: "",
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    getRuntimeConfigMock.mockReset();
    getRuntimeConfigMock.mockReturnValue({});
    refreshRemoteModelCatalogMock.mockReset().mockResolvedValue({
      status: "unchanged",
      providers: 1,
      models: 1,
      generatedAt: 1_753_500_000_000,
    });
    resetUpdateAvailableStateForTest(scheduler);
    createTestUpdateCheck({ cfg: {} });
  });

  afterEach(async () => {
    await Promise.all([...updateChecks].map((check) => check.stop()));
    updateChecks.clear();
    resetUpdateAvailableStateForTest(scheduler);
    await scheduler.stop();
    vi.restoreAllMocks();
    await testState.cleanup();
  });

  afterAll(closeStateDatabaseForTest);

  it("retries install identity initialization after a failed probe", async () => {
    vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
    vi.mocked(checkUpdateStatus).mockRejectedValueOnce(new Error("probe failed"));

    await expect(getUpdateEffectiveChannel()).rejects.toThrow("probe failed");

    mockPackageInstallStatus();
    await expect(getUpdateEffectiveChannel()).resolves.toBe("stable");
    expect(checkUpdateStatus).toHaveBeenCalledTimes(2);
  });

  it("coalesces configless Git identity before the schedule cache is ready", async ({ signal }) => {
    const entered = createDeferred();
    const probe = createDeferred<UpdateCheckResult>();
    const status = createDevGitStatus({ behind: 0, fetchOk: false });
    vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
    vi.mocked(checkUpdateStatus).mockImplementationOnce(() => {
      entered.resolve();
      return probe.promise;
    });

    const first = getUpdateEffectiveChannel();
    const second = getUpdateEffectiveChannel();
    const channels = Promise.all([first, second]);
    try {
      await withinTest(
        awaitGateBeforeSettlement(entered.promise, channels, "install discovery did not start"),
        signal,
      );
      expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
      probe.resolve(status);

      await expect(channels).resolves.toEqual(["dev", "dev"]);
      await expect(getUpdateEffectiveChannel()).resolves.toBe("dev");
      expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
    } finally {
      probe.resolve(status);
      await Promise.allSettled([channels]);
    }
  });

  function mockPackageUpdateStatus(tag = "latest", version = "2.0.0") {
    mockPackageInstallStatus();
    mockNpmChannelTag(tag, version);
  }

  function mockPackageInstallStatus(root = "/opt/openclaw") {
    vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue(root);
    vi.mocked(checkUpdateStatus).mockResolvedValue({
      root,
      installKind: "package",
      packageManager: "npm",
    } satisfies UpdateCheckResult);
  }

  function mockNpmChannelTag(tag: string, version: string) {
    vi.mocked(resolveNpmChannelTag).mockResolvedValue({
      tag,
      version,
    });
    checkTelemetryUpdateMock.mockResolvedValue({ version });
  }

  function mockDevGitStatus(params?: Parameters<typeof createDevGitStatus>[0]) {
    vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
    const status = createDevGitStatus(params);
    vi.mocked(checkUpdateStatus).mockResolvedValue(status);
    return status;
  }

  function createBetaAutoUpdateConfig() {
    return {
      update: {
        channel: "beta" as const,
        auto: {
          enabled: true,
        },
      },
    };
  }

  function createExtendedStableConfig(params?: { autoEnabled?: boolean }) {
    return {
      update: {
        channel: "extended-stable" as const,
        ...(params?.autoEnabled ? { auto: { enabled: true } } : {}),
      },
    };
  }

  async function runExtendedStableUpdateCheck(
    params: Partial<Parameters<typeof runGatewayUpdateCheck>[0]> = {},
  ) {
    await runGatewayUpdateCheck({ cfg: createExtendedStableConfig(), ...params });
  }

  async function seedExtendedStableAvailability(params?: {
    onUpdateAvailableChange?: Parameters<
      typeof runGatewayUpdateCheck
    >[0]["onUpdateAvailableChange"];
  }) {
    mockPackageInstallStatus();
    mockNpmChannelTag("extended-stable", "2.0.0");
    await runExtendedStableUpdateCheck({
      onUpdateAvailableChange: params?.onUpdateAvailableChange,
    });
  }

  function seedStableAutoRolloutState() {
    writePersistedUpdateCheckState({
      ...readPersistedUpdateCheckState(),
      autoInstallId: "stable-install-id",
      autoFirstSeenVersion: "3.0.0",
      autoFirstSeenTag: "latest",
      autoFirstSeenAt: "2026-01-16T10:00:00.000Z",
    });
  }

  function expectStableAutoRolloutStatePreserved() {
    expect(readPersistedUpdateCheckState()).toMatchObject({
      autoInstallId: "stable-install-id",
      autoFirstSeenVersion: "3.0.0",
      autoFirstSeenTag: "latest",
      autoFirstSeenAt: "2026-01-16T10:00:00.000Z",
    });
  }

  it("appends a bounded, terminal-safe remote note to the automatic update notice", async () => {
    mockPackageInstallStatus();
    checkTelemetryUpdateMock.mockResolvedValue({
      version: "2.0.0",
      note: `\u001b[2KImportant\nnotice ${"x".repeat(600)}`,
    });
    const log = { info: vi.fn() };

    await runGatewayUpdateCheck({
      cfg: {},
      log,
    });

    const message = log.info.mock.calls[0]?.[0];
    expect(message).toContain("Note: Important\\nnotice ");
    expect(message).not.toContain("\u001b");
    expect(message?.split("Note: ")[1]).toHaveLength(500);
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
  });

  it("does not throttle invalid update-check clocks against persisted state", async () => {
    writePersistedUpdateCheckState({
      lastCheckedAt: "2026-01-17T09:30:00.000Z",
    });
    mockPackageUpdateStatus("latest", "2.0.0");
    vi.spyOn(Date, "now").mockReturnValue(8_640_000_000_000_001);

    await runGatewayUpdateCheck({
      cfg: { update: { channel: "stable" } },
    });

    expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
    const parsed = readPersistedUpdateCheckState();
    expect(parsed?.lastCheckedAt).toBe("1970-01-01T00:00:00.000Z");
    expect(parsed?.lastAvailableVersion).toBe("2.0.0");
  });

  it.each([
    {
      channel: "stable" as const,
      persistedTag: undefined,
      expectedTag: "latest",
    },
    {
      channel: "beta" as const,
      persistedTag: "latest",
      expectedTag: "latest",
    },
  ])(
    "hydrates $channel cached availability from its compatible $expectedTag tag",
    async ({ channel, persistedTag, expectedTag }) => {
      writePersistedUpdateCheckState({
        lastCheckedAt: new Date(Date.now()).toISOString(),
        lastCheckedChannel: channel,
        lastAvailableVersion: "2.0.0",
        lastAvailableTag: persistedTag,
      });
      mockPackageInstallStatus();
      const onUpdateAvailableChange = vi.fn();

      await runGatewayUpdateCheck({
        cfg: { update: { channel } },
        onUpdateAvailableChange,
      });

      expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
      expect(resolveNpmChannelTag).not.toHaveBeenCalled();
      expect(onUpdateAvailableChange).toHaveBeenCalledWith({
        currentVersion: "1.0.0",
        latestVersion: "2.0.0",
        channel: expectedTag,
      });
    },
  );

  it("emits an update change when a previously available version becomes current", async () => {
    mockPackageInstallStatus();
    checkTelemetryUpdateMock
      .mockResolvedValueOnce({ version: "2.0.0" })
      .mockResolvedValueOnce({ version: "1.0.0" });
    const onUpdateAvailableChange = vi.fn();
    const params = { cfg: { update: { channel: "stable" as const } }, onUpdateAvailableChange };
    await runGatewayUpdateCheck(params);
    clock.setTime(Date.parse("2026-01-18T11:00:00Z"));
    await runGatewayUpdateCheck(params);
    expect(onUpdateAvailableChange).toHaveBeenNthCalledWith(1, {
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      channel: "latest",
    });
    expect(onUpdateAvailableChange).toHaveBeenNthCalledWith(2, null);
    expect(getUpdateAvailable()).toBeNull();
  });

  it("uses the exact selector for an installed final extended-stable package", async () => {
    versionMock.value = "2026.6.33";
    mockPackageUpdateStatus("extended-stable", "2026.7.33");
    const onUpdateAvailableChange = vi.fn();

    await runGatewayUpdateCheck({
      cfg: {},
      onUpdateAvailableChange,
    });

    expectLastTelemetryConfig({});
    expect(resolveNpmChannelTag).toHaveBeenCalledWith({
      channel: "extended-stable",
    });
    expect(onUpdateAvailableChange).toHaveBeenCalledWith({
      currentVersion: "2026.6.33",
      latestVersion: "2026.7.33",
      channel: "extended-stable",
    });
  });

  it("discovers and deduplicates an exact extended-stable update without auto-applying", async () => {
    const onUpdateAvailableChange = vi.fn();
    mockPackageUpdateStatus("extended-stable", "2.0.0");
    const log = { info: vi.fn() };

    await runExtendedStableUpdateCheck({
      cfg: createExtendedStableConfig({ autoEnabled: true }),
      log,
      onUpdateAvailableChange,
    });
    clock.setTime(Date.parse("2026-01-18T11:00:00Z"));
    await runExtendedStableUpdateCheck({
      cfg: createExtendedStableConfig({ autoEnabled: true }),
      log,
      onUpdateAvailableChange,
    });

    expect(checkTelemetryUpdateMock).toHaveBeenCalledTimes(2);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailableChange).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailableChange).toHaveBeenCalledWith({
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      channel: "extended-stable",
    });
    expect(readPersistedUpdateCheckState()).toMatchObject({
      lastNotifiedVersion: "2.0.0",
      lastNotifiedTag: "extended-stable",
      lastAvailableVersion: "2.0.0",
      lastAvailableTag: "extended-stable",
    });
    expect(startManagedServiceUpdateHandoffMock).not.toHaveBeenCalled();
    expect(scheduleGatewayRestartMock).not.toHaveBeenCalled();
    expect(readPersistedUpdateCheckState()?.autoFirstSeenVersion).toBeUndefined();
  });

  it("clears stale extended-stable availability when exact selector resolution fails", async () => {
    const onUpdateAvailableChange = vi.fn();
    await seedExtendedStableAvailability({ onUpdateAvailableChange });
    seedStableAutoRolloutState();
    onUpdateAvailableChange.mockClear();
    vi.mocked(resolveNpmChannelTag).mockResolvedValue({ tag: "extended-stable", version: null });
    clock.setTime(Date.parse("2026-01-18T11:00:00Z"));
    const log = { info: vi.fn() };

    await runExtendedStableUpdateCheck({ log, onUpdateAvailableChange });

    expect(log.info).not.toHaveBeenCalled();
    expect(onUpdateAvailableChange).toHaveBeenCalledOnce();
    expect(onUpdateAvailableChange).toHaveBeenCalledWith(null);
    expect(getUpdateAvailable()).toBeNull();
    expect(readPersistedUpdateCheckState()?.lastAvailableVersion).toBeUndefined();
    expect(readPersistedUpdateCheckState()?.lastCheckedChannel).toBe("extended-stable");
    expectStableAutoRolloutStatePreserved();
    expect(startManagedServiceUpdateHandoffMock).not.toHaveBeenCalled();
    expect(scheduleGatewayRestartMock).not.toHaveBeenCalled();

    const lookupCount = vi.mocked(resolveNpmChannelTag).mock.calls.length;
    await runExtendedStableUpdateCheck({ log, onUpdateAvailableChange });
    expect(resolveNpmChannelTag).toHaveBeenCalledTimes(lookupCount);
  });

  it("does not resolve the npm channel for an extended-stable Git install", async () => {
    await seedExtendedStableAvailability();
    seedStableAutoRolloutState();
    resetUpdateAvailableStateForTest(scheduler);
    vi.mocked(resolveOpenClawPackageRoot).mockClear();
    vi.mocked(checkUpdateStatus).mockClear();
    vi.mocked(resolveNpmChannelTag).mockClear();
    vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
    vi.mocked(checkUpdateStatus).mockResolvedValue({
      root: "/opt/openclaw",
      installKind: "git",
      packageManager: "unknown",
    } satisfies UpdateCheckResult);
    const onUpdateAvailableChange = vi.fn();

    await runExtendedStableUpdateCheck({ onUpdateAvailableChange });

    expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
    expect(onUpdateAvailableChange).not.toHaveBeenCalled();
    expect(getUpdateAvailable()).toBeNull();
    expect(readPersistedUpdateCheckState()).toMatchObject({
      lastAvailableVersion: "2.0.0",
      lastAvailableTag: "extended-stable",
    });
    expectStableAutoRolloutStatePreserved();
  });

  it("skips all extended-stable work in Nix mode", async () => {
    await runExtendedStableUpdateCheck({ isNixMode: true });

    expect(resolveOpenClawPackageRoot).not.toHaveBeenCalled();
    expect(checkUpdateStatus).not.toHaveBeenCalled();
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
    expect(checkTelemetryUpdateMock).not.toHaveBeenCalled();
    expect(readPersistedUpdateCheckState()).toBeNull();
  });

  it("discovers a dev git update without consulting npm or scheduling a campaign", async () => {
    mockDevGitStatus({
      branch: "HEAD",
      upstreamSource: "tracking",
      repositoryUrl: "https://github.com/example/openclaw",
    });
    const longSubject = "x".repeat(140);
    vi.mocked(runCommandWithTimeout).mockResolvedValueOnce({
      stdout: [
        `aaaaaaa\t${longSubject}`,
        "bbbbbbb\tSecond commit",
        "ccccccc\tThird commit",
        "ddddddd\tFourth commit",
        "eeeeeee\tFifth commit",
        "fffffff\tUnexpected sixth commit",
      ].join("\n"),
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    });
    vi.mocked(resolveNpmChannelTag).mockResolvedValue({
      tag: "dev",
      version: "99.0.0-dev.1",
    });

    await runGatewayUpdateCheck({
      cfg: { update: { channel: "dev", auto: { enabled: true } } },
    });

    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
    expect(getUpdateAvailable()).toEqual({
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      channel: "dev",
      currentSha: "current-sha",
      upstreamRef: "origin/main",
      upstreamSha: "upstream-sha",
      repositoryUrl: "https://github.com/example/openclaw",
      commitsBehind: 2,
      commits: [
        { sha: "aaaaaaa", subject: "x".repeat(120) },
        { sha: "bbbbbbb", subject: "Second commit" },
        { sha: "ccccccc", subject: "Third commit" },
        { sha: "ddddddd", subject: "Fourth commit" },
        { sha: "eeeeeee", subject: "Fifth commit" },
      ],
    });
    expect(getUpdateSchedule()).toMatchObject({ autoEnabled: false });
    expect(getUpdateSchedule()?.campaign).toBeUndefined();
  });

  it("reports current checkout metadata from its matching receipt", async () => {
    const installedAtMs = Date.now() - 60 * 60 * 1000;
    const commitAtMs = installedAtMs - 24 * 60 * 60 * 1000;
    runOpenClawStateWriteTransaction(({ db }) => {
      writeUpdateInstallReceiptRowSync(db, {
        kind: "update",
        status: "ok",
        ts: installedAtMs,
        stats: {
          mode: "git",
          root: "/opt/openclaw",
          after: { sha: "current-sha", version: "1.0.0", upstreamRef: "origin/main" },
        },
      });
    });
    mockDevGitStatus({ behind: 0, commitAtMs });
    await runGatewayUpdateCheck({
      cfg: { update: { channel: "dev" } },
      log: { info: vi.fn() },
      isNixMode: false,
      allowInTests: true,
    });
    expect(runCommandWithTimeout).not.toHaveBeenCalled();
    expect(getUpdateAvailable()).toBeNull();
    expect(getUpdateSchedule()?.install).toEqual({
      kind: "git",
      git: {
        status: "current",
        currentSha: "current-sha",
        upstreamSha: "upstream-sha",
        commitAtMs,
        installedAtMs,
      },
    });
  });

  it.each([
    {
      name: "failed fetch",
      git: { fetchOk: false, ahead: null, behind: null },
      expected: { status: "unavailable", reason: "fetch-failed" },
    },
    {
      name: "missing upstream",
      git: { upstream: null, upstreamSha: null, ahead: null, behind: null },
      expected: { status: "unavailable", reason: "no-upstream" },
    },
    {
      name: "missing receipt-backed upstream ref",
      git: {
        branch: "HEAD",
        upstream: "origin/missing",
        upstreamSource: "receipt" as const,
        upstreamSha: null,
        ahead: null,
        behind: null,
      },
      expected: { status: "unavailable", reason: "no-upstream-sha" },
    },
    {
      name: "incomparable history",
      git: { ahead: null, behind: null },
      expected: { status: "unavailable", reason: "comparison-failed" },
    },
    {
      name: "ahead checkout",
      git: { ahead: 2, behind: 0 },
      expected: { status: "ahead", upstreamSha: "upstream-sha", commitsAhead: 2 },
    },
    {
      name: "diverged checkout",
      git: { ahead: 1, behind: 3 },
      expected: {
        status: "diverged",
        upstreamSha: "upstream-sha",
        commitsAhead: 1,
        commitsBehind: 3,
      },
    },
  ])("reports $name without fabricating current", async ({ git, expected }) => {
    mockDevGitStatus(git);

    await runGatewayUpdateCheck({
      cfg: { update: { channel: "dev", auto: { enabled: true } } },
    });

    expect(getUpdateSchedule()?.install?.git).toEqual({ currentSha: "current-sha", ...expected });
    expect(getUpdateSchedule()?.campaign).toBeUndefined();
  });

  it("joins failed initialization and manual discovery before start", async ({ signal }) => {
    const status = mockDevGitStatus();
    const initial = createDeferred<UpdateCheckResult>();
    const remote = createDeferred<UpdateCheckResult>();
    const initialEntered = createDeferred();
    const remoteEntered = createDeferred();
    vi.mocked(checkUpdateStatus).mockImplementation(({ fetchGit }) => {
      (fetchGit ? remoteEntered : initialEntered).resolve();
      return fetchGit ? remote.promise : initial.promise;
    });
    const check = createTestUpdateCheck({
      cfg: { update: { channel: "dev" } },
    });
    const initializing = check.initialize().catch((error: unknown) => error);
    const refreshing = refreshGatewayUpdateStatus({ update: { channel: "dev" } }).catch(
      (error: unknown) => error,
    );
    let stopped = false;
    try {
      await withinTest(Promise.all([initialEntered.promise, remoteEntered.promise]), signal);
      expect(checkUpdateStatus).toHaveBeenCalledTimes(2);
      const signals = vi.mocked(checkUpdateStatus).mock.calls.map(([options]) => options.signal);
      expect(signals.every((discoverySignal) => discoverySignal && !discoverySignal.aborted)).toBe(
        true,
      );
      const stopping = check.stop().then(() => {
        stopped = true;
      });
      expect(signals.every((discoverySignal) => discoverySignal?.aborted)).toBe(true);
      initial.reject(new Error("synthetic discovery failure"));
      await initializing;
      expect(stopped).toBe(false);
      remote.resolve(status);
      await refreshing;
      await stopping;
      expect(getUpdateSchedule()).toBeNull();
      await expect(getUpdateEffectiveChannel()).rejects.toMatchObject({ name: "AbortError" });
      check.start();
      await clock.advanceBy(0);
      expect(checkUpdateStatus).toHaveBeenCalledTimes(2);
      expect(refreshRemoteModelCatalogMock).not.toHaveBeenCalled();
    } finally {
      initial.resolve(status);
      remote.resolve(status);
      await Promise.all([initializing, refreshing, check.stop()]);
    }
  });

  it("inherits predecessor discovery draining when a replacement stops before start", async ({
    signal,
  }) => {
    const status = mockDevGitStatus();
    const remote = createDeferred<UpdateCheckResult>();
    const entered = createDeferred();
    vi.mocked(checkUpdateStatus).mockImplementationOnce(() => {
      entered.resolve();
      return remote.promise;
    });
    const params = {
      cfg: { update: { channel: "dev" as const } },
      log: { info: vi.fn() },
      isNixMode: false,
    };
    createTestUpdateCheck(params);
    const oldRefresh = refreshGatewayUpdateStatus(params.cfg);
    expect(refreshGatewayUpdateStatus(params.cfg)).toBe(oldRefresh);
    const refreshing = oldRefresh.catch((error: unknown) => error);
    let initializing: Promise<unknown> | undefined;
    let newRefreshing: Promise<unknown> | undefined;
    let stopping: Promise<void> | undefined;
    try {
      await withinTest(entered.promise, signal);
      const oldSignal = vi.mocked(checkUpdateStatus).mock.calls[0]?.[0].signal;
      const replacement = createTestUpdateCheck(params);
      initializing = replacement.initialize().catch((error: unknown) => error);
      const newRefresh = refreshGatewayUpdateStatus(params.cfg);
      expect(newRefresh).not.toBe(oldRefresh);
      expect(refreshGatewayUpdateStatus(params.cfg)).toBe(newRefresh);
      newRefreshing = newRefresh.catch((error: unknown) => error);
      let stopped = false;
      stopping = replacement.stop().then(() => {
        stopped = true;
      });
      expect(oldSignal?.aborted).toBe(true);
      await Promise.resolve();
      expect(stopped).toBe(false);
      expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
      remote.resolve(status);
      await Promise.all([refreshing, initializing, newRefreshing, stopping]);
      expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
    } finally {
      remote.resolve(status);
      await Promise.all([refreshing, initializing, newRefreshing, stopping]);
    }
  });

  it("cancels and joins a commit summary read before stopping discovery", async ({ signal }) => {
    mockDevGitStatus();
    process.env.NODE_ENV = "production";
    const logRead = createDeferred<Awaited<ReturnType<typeof runCommandWithTimeout>>>();
    const entered = createDeferred();
    vi.mocked(runCommandWithTimeout).mockImplementationOnce(() => {
      entered.resolve();
      return logRead.promise;
    });
    const onUpdateAvailableChange = vi.fn();
    const stop = scheduleGatewayUpdateCheck({
      cfg: { update: { channel: "dev" } },
      onUpdateAvailableChange,
    });
    let stopped = false;
    const result = {
      stdout: "abc123\tsynthetic commit\n",
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit" as const,
    };
    const checking = clock.advanceBy(0);
    try {
      await withinTest(entered.promise, signal);
      const [argv, options] = vi.mocked(runCommandWithTimeout).mock.calls[0] ?? [];
      expect(argv).toContain("log");
      const discoverySignal = typeof options === "object" ? options.signal : undefined;
      const stopping = stop().then(() => {
        stopped = true;
      });
      expect(discoverySignal?.aborted).toBe(true);
      await Promise.resolve();
      expect(stopped).toBe(false);
      logRead.resolve(result);
      await stopping;
      expect(onUpdateAvailableChange).not.toHaveBeenCalled();
    } finally {
      logRead.resolve(result);
      await Promise.all([checking, stop()]);
    }
  });

  it("checks dev git availability daily even if the old automatic updater was enabled", async () => {
    mockDevGitStatus();
    process.env.NODE_ENV = "production";
    const stop = scheduleGatewayUpdateCheck({
      cfg: { update: { channel: "dev", auto: { enabled: true } } },
    });
    await clock.advanceBy(0);
    expect(checkUpdateStatus).toHaveBeenCalledTimes(2);
    await clock.advanceBy(24 * 60 * 60 * 1000 - 1);
    expect(checkUpdateStatus).toHaveBeenCalledTimes(2);
    await clock.advanceBy(1);
    expect(checkUpdateStatus).toHaveBeenCalledTimes(3);
    await stop();
  });

  it("uses current config for scheduled update and catalog checks", async () => {
    mockPackageUpdateStatus("beta", "2.0.0-beta.1");
    process.env.NODE_ENV = "production";
    let cfg: OpenClawConfig = { update: { channel: "beta" } };
    const params = {
      getConfig: () => cfg,
      applyRemoteCatalogUpdate: async () => "unchanged" as const,
      log: { info: vi.fn() },
      isNixMode: false,
      lifecycle: createGatewayUpdateLifecycle(scheduler),
    };
    const check = createGatewayUpdateCheck(params);
    updateChecks.add(check);
    check.start();
    await clock.advanceBy(0);
    expect(getUpdateSchedule()?.channel).toBe("beta");

    cfg = {
      update: { channel: "stable" },
      telemetry: { enabled: false },
      models: { catalogRefresh: { enabled: false } },
    };
    await clock.advanceBy(6 * 60 * 60_000);
    expect(refreshRemoteModelCatalogMock).toHaveBeenLastCalledWith({
      config: cfg,
      signal: expect.any(AbortSignal),
    });
    await clock.advanceBy(18 * 60 * 60_000);
    expect(getUpdateSchedule()?.channel).toBe("stable");
    expectLastTelemetryConfig(cfg);
  });

  it("reads telemetry consent after awaited install discovery", async ({ signal }) => {
    mockPackageInstallStatus();
    const discovery = createDeferred<UpdateCheckResult>();
    const entered = createDeferred();
    vi.mocked(checkUpdateStatus).mockImplementationOnce(() => {
      entered.resolve();
      return discovery.promise;
    });
    const status: UpdateCheckResult = {
      root: "/opt/openclaw",
      installKind: "package",
      packageManager: "npm",
    };
    let cfg: OpenClawConfig = { telemetry: { enabled: true } };
    const params = {
      getConfig: () => cfg,
      log: { info: vi.fn() },
      isNixMode: false,
      allowInTests: true,
    };
    const checking = runGatewayUpdateCheckOwner(params);
    try {
      await withinTest(entered.promise, signal);
      cfg = { telemetry: { enabled: false } };
      discovery.resolve(status);
      await checking;

      expect(checkTelemetryUpdateMock).toHaveBeenCalledOnce();
      expectLastTelemetryConfig(cfg);
    } finally {
      discovery.resolve(status);
      await checking;
    }
  });

  it("drains stopped discovery before a replacement scheduler", async ({ signal }) => {
    const oldGitStatus = mockDevGitStatus({ upstreamSha: "old-upstream" });
    const entered = createDeferred();
    const oldFetch = createDeferred<UpdateCheckResult>();
    vi.mocked(checkUpdateStatus)
      .mockResolvedValueOnce(oldGitStatus)
      .mockImplementationOnce(() => {
        entered.resolve();
        return oldFetch.promise;
      });
    process.env.NODE_ENV = "production";
    const onOldSchedule = vi.fn();
    const onOldAvailable = vi.fn();
    const stopOld = scheduleGatewayUpdateCheck({
      cfg: { update: { channel: "dev", auto: { enabled: true } } },
      onUpdateScheduleChange: onOldSchedule,
      onUpdateAvailableChange: onOldAvailable,
    });
    const checking = clock.advanceBy(0);
    let stopReplacement: (() => Promise<void>) | undefined;
    let replacementChecking: ReturnType<typeof clock.advanceBy> = undefined;
    try {
      await withinTest(entered.promise, signal);
      const stoppingOld = stopOld();
      mockDevGitStatus({ upstreamSha: "new-upstream", behind: 3 });
      stopReplacement = scheduleGatewayUpdateCheck({
        cfg: { update: { channel: "dev", auto: { enabled: true } } },
      });
      replacementChecking = clock.advanceBy(0);
      await Promise.resolve();
      expect(checkUpdateStatus).toHaveBeenCalledTimes(2);

      oldFetch.resolve(oldGitStatus);
      await Promise.all([checking, stoppingOld, replacementChecking]);

      expect(onOldSchedule).not.toHaveBeenCalled();
      expect(onOldAvailable).not.toHaveBeenCalled();
      expect(getUpdateSchedule()?.channel).toBe("dev");
      expect(getUpdateAvailable()?.upstreamSha).toBe("new-upstream");
    } finally {
      oldFetch.resolve(oldGitStatus);
      await Promise.all([checking, replacementChecking, stopOld(), stopReplacement?.()]);
    }
  });

  it("refreshes the inferred Dev channel for a configless Git installation", async () => {
    mockDevGitStatus({ behind: 2 });
    await runGatewayUpdateCheck({
      cfg: { update: { channel: "dev", auto: { enabled: true } } },
      log: { info: vi.fn() },
      isNixMode: false,
      allowInTests: true,
    });
    const announcement = getUpdateAvailable();
    const schedule = getUpdateSchedule();
    expect(schedule?.campaign).toBeUndefined();
    mockDevGitStatus({
      behind: 3,
      upstreamSha: "new-upstream-sha",
      repositoryUrl: "https://github.com/example/openclaw",
    });

    await refreshGatewayUpdateStatus({});

    expect(checkUpdateStatus).toHaveBeenCalledWith({
      root: "/opt/openclaw",
      signal: expect.any(AbortSignal),
      fetchGit: true,
      includeRegistry: false,
      useDetachedDevUpstream: true,
    });
    expect(getUpdateSchedule()).toEqual({
      ...schedule,
      install: {
        kind: "git",
        git: {
          status: "behind",
          currentSha: "current-sha",
          upstreamSha: "new-upstream-sha",
          repositoryUrl: "https://github.com/example/openclaw",
          commitsBehind: 3,
        },
      },
    });
    expect(getUpdateAvailable()).toBe(announcement);
  });

  it("does not publish an old Dev refresh over a replacement channel", async ({ signal }) => {
    const oldGitStatus = mockDevGitStatus();
    const entered = createDeferred();
    const discovery = createDeferred<UpdateCheckResult>();
    vi.mocked(checkUpdateStatus).mockImplementationOnce(() => {
      entered.resolve();
      return discovery.promise;
    });
    const refresh = refreshGatewayUpdateStatus({ update: { channel: "dev" } });
    try {
      await withinTest(entered.promise, signal);

      await runGatewayUpdateCheck({
        cfg: { update: { channel: "beta", checkOnStart: false } },
      });
      const replacementSchedule = getUpdateSchedule();
      discovery.resolve(oldGitStatus);
      await refresh;

      expect(getUpdateSchedule()).toEqual(replacementSchedule);
    } finally {
      discovery.resolve(oldGitStatus);
      await refresh;
    }
  });

  it("disables all automatic update traffic when checkOnStart is false", async () => {
    mockPackageUpdateStatus("beta", "2.0.0-beta.1");
    const log = { info: vi.fn() };

    await runGatewayUpdateCheck({
      cfg: { update: { ...createBetaAutoUpdateConfig().update, checkOnStart: false } },
      log,
    });

    await clock.advanceBy(60_000);

    expect(log.info).not.toHaveBeenCalled();
    expect(readPersistedUpdateCheckState()).toBeNull();
    expect(checkTelemetryUpdateMock).not.toHaveBeenCalled();
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
    expect(checkUpdateStatus).not.toHaveBeenCalled();
    expect(getUpdateAvailable()).toBeNull();
    expect(getUpdateSchedule()).toMatchObject({ channel: "beta", autoEnabled: false });
  });

  it("disables update notices, telemetry, and auto-update with OPENCLAW_NO_AUTO_UPDATE", async () => {
    mockPackageUpdateStatus("beta", "2.0.0-beta.1");
    process.env.OPENCLAW_NO_AUTO_UPDATE = "1";
    const log = { info: vi.fn() };

    await runGatewayUpdateCheck({
      cfg: createBetaAutoUpdateConfig(),
      log,
    });

    expect(checkTelemetryUpdateMock).not.toHaveBeenCalled();
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
    expect(checkUpdateStatus).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it("joins an aborted catalog refresh when it rejects", async ({ signal }) => {
    let capturedSignal: AbortSignal | undefined;
    const entered = createDeferred();
    const finished = createDeferred<Awaited<ReturnType<typeof refreshRemoteModelCatalogMock>>>();
    refreshRemoteModelCatalogMock.mockImplementationOnce(({ signal: catalogSignal }) => {
      capturedSignal = catalogSignal;
      entered.resolve();
      return finished.promise;
    });
    const stop = scheduleGatewayUpdateCheck({
      cfg: { update: { channel: "extended-stable", checkOnStart: false } },
    });

    let stopped = false;
    const checking = clock.advanceBy(0);
    try {
      await withinTest(entered.promise, signal);
      expect(capturedSignal?.aborted).toBe(false);
      const stopping = stop().then(() => {
        stopped = true;
      });
      expect(capturedSignal?.aborted).toBe(true);
      await Promise.resolve();
      expect(stopped).toBe(false);
      finished.reject(new Error("synthetic catalog cancellation"));
      await stopping;
    } finally {
      finished.resolve({ status: "error", error: "aborted", providers: 0, models: 0 });
      await Promise.all([checking, stop()]);
    }
  });

  it.each(["unchanged", "failed"] as const)(
    "uses the remaining stored TTL after a fresh startup check when adoption is %s",
    async (adoption) => {
      refreshRemoteModelCatalogMock.mockResolvedValueOnce({
        status: "fresh",
        providers: 1,
        models: 1,
        generatedAt: 1_753_500_000_000,
        nextCheckInMs: 1_000,
      });
      const info = vi.fn();
      const stop = scheduleGatewayUpdateCheck({
        cfg: { update: { channel: "extended-stable", checkOnStart: false } },
        log: { info },
        applyRemoteCatalogUpdate: async () => {
          if (adoption === "failed") {
            throw new SyntaxError("synthetic corrupt stored catalog");
          }
          return adoption;
        },
      });

      await clock.advanceBy(0);
      expect(refreshRemoteModelCatalogMock).toHaveBeenCalledTimes(1);
      if (adoption === "failed") {
        // A failed adoption retries with the stored catalog, not after a full TTL.
        expect(info).toHaveBeenCalledWith("remote model catalog check failed", {
          error: expect.stringContaining("SyntaxError"),
        });
      }
      await clock.advanceBy(999);
      expect(refreshRemoteModelCatalogMock).toHaveBeenCalledTimes(1);
      await clock.advanceBy(1);
      expect(refreshRemoteModelCatalogMock).toHaveBeenCalledTimes(2);
      await stop();
    },
  );
});
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
