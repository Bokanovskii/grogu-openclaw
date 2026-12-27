// Docker E2E scenario catalog.
// Keep lane names, commands, image kind, timeout, resources, and release chunks
// here. Planning and execution live in separate modules.
import { fileURLToPath } from "node:url";
import {
  UPDATE_FIRST_HOP_MISSING_LOAD_PATH_LANE,
  listRecordedFirstHopSourceVersions,
  updateFirstHopCompatLaneName,
} from "./update-first-hop-lanes.mjs";

export type DockerE2eImageKind = "bare" | "functional";
export type DockerE2eReleaseProfile = "beta" | "stable" | "full";
export type DockerE2eReleaseProfileInput = "minimum" | DockerE2eReleaseProfile;
export type DockerE2eLane = {
  cacheKey?: string;
  command: string;
  e2eImageKind?: DockerE2eImageKind;
  estimateSeconds?: number;
  live: boolean;
  name: string;
  needsPackage?: boolean;
  needsLiveImage?: boolean;
  noOutputTimeoutMs?: number;
  prepublishPluginPackages?: string[];
  resources: string[];
  stateScenario?: string;
  timeoutMs?: number;
  upgradeSurvivorScenario?: string;
  weight: number;
};
type LaneOptions = Partial<Omit<DockerE2eLane, "e2eImageKind" | "name">> & {
  e2eImageKind?: DockerE2eImageKind | false;
  provider?: string;
  providers?: string[];
};

const LIVE_DOCKER_DEFAULT_HARNESS_DIR =
  /[\\/]\.release-harness[\\/]/u.test(fileURLToPath(import.meta.url)) &&
  process.env.OPENCLAW_DOCKER_E2E_REPO_ROOT
    ? ".release-harness"
    : ".";
export const BUNDLED_PLUGIN_INSTALL_UNINSTALL_SHARDS = 24;
const updateFirstHopCompatLaneOptions = {
  resources: ["service"],
  stateScenario: "upgrade-survivor",
  // Run 36506342273 (hosted 4-vCPU): projected 2125s x ~1.5 => 3200s inner;
  // add 300s for host-side fixtures, package preparation, and cleanup.
  timeoutMs: 3500 * 1000,
  // Limit npm/disk contention to two hops at npm limit 5; a weight-3 survivor can overlap one.
  weight: 2,
} satisfies LaneOptions;
// Keep source-derived hops separate while running the post-convergence edge case once.
const updateFirstHopCompatLanes = [
  ...listRecordedFirstHopSourceVersions().map((version) =>
    npmLane(updateFirstHopCompatLaneName(version), {
      ...updateFirstHopCompatLaneOptions,
      command: `OPENCLAW_QA_ALLOW_UPDATE_FIRST_HOP=1 OPENCLAW_UPDATE_FIRST_HOP_SCENARIO=source OPENCLAW_UPDATE_FIRST_HOP_SOURCE_VERSIONS=${version} OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:update-first-hop-compat`,
    }),
  ),
  npmLane(UPDATE_FIRST_HOP_MISSING_LOAD_PATH_LANE, {
    ...updateFirstHopCompatLaneOptions,
    command:
      "OPENCLAW_QA_ALLOW_UPDATE_FIRST_HOP=1 OPENCLAW_UPDATE_FIRST_HOP_SCENARIO=missing-load-path OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:update-first-hop-compat",
  }),
];
export function liveDockerScriptCommand(
  script: string,
  envPrefix = "",
  options: { shellPrelude?: string; skipBuild?: boolean } = {},
) {
  const prefix = envPrefix ? `${envPrefix} ` : "";
  const shellPrelude = options.shellPrelude ? `${options.shellPrelude}; ` : "";
  const skipBuild = options.skipBuild === false ? "" : "OPENCLAW_SKIP_DOCKER_BUILD=1 ";
  return `${prefix}${skipBuild}bash -c '${shellPrelude}harness="\${OPENCLAW_DOCKER_E2E_TRUSTED_HARNESS_DIR:-${LIVE_DOCKER_DEFAULT_HARNESS_DIR}}"; OPENCLAW_LIVE_DOCKER_REPO_ROOT="\${OPENCLAW_DOCKER_E2E_REPO_ROOT:-$PWD}" bash "$harness/scripts/${script}"'`;
}

function lane(name: string, options: LaneOptions = {}): DockerE2eLane {
  return {
    cacheKey: options.cacheKey,
    command: options.command ?? `OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:${name}`,
    e2eImageKind:
      options.e2eImageKind === false
        ? undefined
        : (options.e2eImageKind ?? (options.live ? undefined : "functional")),
    estimateSeconds: options.estimateSeconds,
    live: options.live === true,
    noOutputTimeoutMs: options.noOutputTimeoutMs,
    name,
    ...(options.needsPackage ? { needsPackage: true } : {}),
    needsLiveImage: options.needsLiveImage,
    prepublishPluginPackages: options.prepublishPluginPackages,
    resources: options.resources ?? [],
    stateScenario: options.stateScenario,
    timeoutMs: options.timeoutMs,
    upgradeSurvivorScenario: options.upgradeSurvivorScenario,
    weight: options.weight ?? 1,
  };
}

function liveLane(name: string, options: LaneOptions = {}) {
  return lane(name, {
    ...options,
    live: true,
    // Package-backed live lanes use their E2E image; live credentials alone do
    // not require building the separate source live-test image.
    needsLiveImage: options.needsLiveImage ?? !options.e2eImageKind,
    resources: [
      "live",
      ...(options.providers ?? (options.provider ? [options.provider] : [])).map(
        (provider) =>
          `live:${provider === "claude-cli" ? "claude" : provider === "codex-cli" ? "codex" : provider === "google-gemini-cli" ? "gemini" : provider}`,
      ),
      ...(options.resources ?? []),
    ],
    weight: options.weight ?? 3,
  });
}

function npmLane(name: string, options: LaneOptions = {}) {
  return lane(name, {
    ...options,
    e2eImageKind: options.e2eImageKind ?? "bare",
    resources: ["npm", ...(options.resources ?? [])],
    weight: options.weight ?? 2,
  });
}

function serviceLane(name: string, options: LaneOptions = {}) {
  return lane(name, {
    ...options,
    resources: ["service", ...(options.resources ?? [])],
    weight: options.weight ?? 2,
  });
}

const bundledPluginInstallUninstallLanes = Array.from(
  { length: BUNDLED_PLUGIN_INSTALL_UNINSTALL_SHARDS },
  (_, index) =>
    lane(`bundled-plugin-install-uninstall-${index}`, {
      command: `OPENCLAW_BUNDLED_PLUGIN_SWEEP_TOTAL=${BUNDLED_PLUGIN_INSTALL_UNINSTALL_SHARDS} OPENCLAW_BUNDLED_PLUGIN_SWEEP_INDEX=${index} OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:bundled-plugin-install-uninstall`,
      estimateSeconds: 120,
      resources: ["npm"],
      stateScenario: "empty",
    }),
);

export const mainLanes: DockerE2eLane[] = [
  npmLane("cli-installer-distribution", {
    stateScenario: "empty",
    timeoutMs: 30 * 60 * 1000,
    weight: 3,
  }),
  serviceLane("codex-media-path", {
    prepublishPluginPackages: ["@openclaw/codex"],
    resources: ["npm"],
    stateScenario: "empty",
    weight: 3,
  }),
  // Prerelease validation must pair frozen core bytes with matching target plugin bytes.
  // The lanes above leave channel source selection to the published catalog.
  serviceLane("gateway-concurrency", {
    command: liveDockerScriptCommand("e2e/gateway-concurrency-docker.sh"),
    timeoutMs: 10 * 60 * 1000,
    weight: 3,
  }),
  serviceLane("gateway-network"),
  serviceLane("browser-cdp-snapshot", {
    command: "pnpm test:docker:browser-cdp-snapshot",
    stateScenario: "empty",
    timeoutMs: 20 * 60 * 1000,
    weight: 3,
  }),
  serviceLane("sandbox-browser-sidecar", {
    stateScenario: "empty",
    timeoutMs: 20 * 60 * 1000,
    weight: 4,
  }),
  serviceLane("mcp-channels", {
    resources: ["npm"],
    stateScenario: "empty",
    weight: 3,
  }),
  lane("agent-bundle-mcp-tools", {
    stateScenario: "empty",
  }),
  lane("system-agent-rescue", {
    stateScenario: "empty",
  }),
  serviceLane("cron-mcp-cleanup", { resources: ["npm"], stateScenario: "empty", weight: 3 }),
  npmLane("doctor-switch", {
    stateScenario: "empty",
    weight: 3,
  }),
  npmLane("skill-install", {
    stateScenario: "empty",
    timeoutMs: 10 * 60 * 1000,
  }),
  ...updateFirstHopCompatLanes,
  lane("plugins", {
    resources: ["npm", "service"],
    stateScenario: "empty",
    weight: 6,
  }),
  serviceLane("kitchen-sink-rpc", {
    resources: ["npm"],
    stateScenario: "empty",
    timeoutMs: 25 * 60 * 1000,
    weight: 3,
  }),
  ...bundledPluginInstallUninstallLanes,
  lane("plugins-offline", {
    command: "OPENCLAW_PLUGINS_E2E_CLAWHUB=0 OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:plugins",
    resources: ["npm", "service"],
    stateScenario: "empty",
    weight: 6,
  }),
  npmLane("plugin-update", {
    stateScenario: "empty",
  }),
  npmLane("update-corrupt-plugin", {
    stateScenario: "empty",
    timeoutMs: 30 * 60 * 1000,
    weight: 3,
  }),
  npmLane("plugin-lifecycle-matrix", {
    stateScenario: "empty",
    timeoutMs: 12 * 60 * 1000,
  }),
  serviceLane("config-reload", {
    stateScenario: "empty",
  }),
  npmLane("multi-node-update", {
    stateScenario: "empty",
    timeoutMs: 15 * 60 * 1000,
    weight: 3,
  }),
  lane("openai-image-auth", {
    stateScenario: "empty",
  }),
  lane("system-agent-first-run", { stateScenario: "empty" }),
  lane("session-runtime-context", { resources: ["service"] }),
  lane("plugin-binding-command-escape", {
    command: "OPENCLAW_SKIP_DOCKER_BUILD=0 pnpm test:docker:plugin-binding-command-escape",
    e2eImageKind: false,
    resources: ["npm"],
    stateScenario: "empty",
  }),
  lane("qr", {
    command: "pnpm test:docker:qr",
  }),
];

export const tailLanes: DockerE2eLane[] = [
  serviceLane("openai-web-search-minimal", { stateScenario: "empty", timeoutMs: 8 * 60 * 1000 }),
];

const scheduledLaneByName = new Map<string, DockerE2eLane>();
for (const entry of [...mainLanes, ...tailLanes]) {
  if (scheduledLaneByName.has(entry.name)) {
    throw new Error(`duplicate scheduled Docker E2E lane: ${entry.name}`);
  }
  scheduledLaneByName.set(entry.name, entry);
}

function scheduledLane(name: string, overrides: Partial<DockerE2eLane> = {}) {
  const entry = scheduledLaneByName.get(name);
  if (!entry) {
    throw new Error(`unknown scheduled Docker E2E lane: ${name}`);
  }
  return { ...entry, ...overrides };
}

function scheduledLaneList(...names: string[]) {
  return names.map((name) => scheduledLane(name));
}

const releasePathPluginRuntimePluginLanes = scheduledLaneList("plugins");
const releasePathPluginRuntimeServiceLanes = scheduledLaneList(
  "cron-mcp-cleanup",
  "kitchen-sink-rpc",
  "openai-web-search-minimal",
);

const releasePathPluginRuntimeCoreLanes = [
  ...releasePathPluginRuntimePluginLanes,
  ...releasePathPluginRuntimeServiceLanes,
];

const releasePathPluginRuntimeLanes = [
  ...releasePathPluginRuntimePluginLanes,
  ...bundledPluginInstallUninstallLanes,
  ...releasePathPluginRuntimeServiceLanes,
];

const releasePathBundledChannelLanes = scheduledLaneList("plugin-update");

// Public installer smoke needs a published, immutable package version. Keep it
// selectable for post-publish verification, but out of frozen-candidate CI.
export const publicInstallerLanes: DockerE2eLane[] = [
  liveLane("install-e2e-openai", {
    command: liveDockerScriptCommand(
      "test-install-sh-e2e-docker.sh",
      "OPENCLAW_INSTALL_TAG=beta OPENCLAW_E2E_MODELS=openai OPENCLAW_INSTALL_E2E_IMAGE=openclaw-install-e2e-openai:local OPENCLAW_INSTALL_E2E_AGENT_TOOL_SMOKE=0 OPENCLAW_INSTALL_E2E_OPENAI_MODEL=openai/gpt-5.4-mini OPENCLAW_INSTALL_E2E_AGENT_TURN_TIMEOUT_SECONDS=120 OPENCLAW_INSTALL_E2E_OPENAI_PROVIDER_TIMEOUT_SECONDS=120",
      { skipBuild: false },
    ),
    e2eImageKind: "bare",
    provider: "openai",
    resources: ["npm", "service"],
    timeoutMs: 15 * 60 * 1000,
  }),
  liveLane("install-e2e-anthropic", {
    command: liveDockerScriptCommand(
      "test-install-sh-e2e-docker.sh",
      "OPENCLAW_INSTALL_TAG=beta OPENCLAW_E2E_MODELS=anthropic OPENCLAW_INSTALL_E2E_IMAGE=openclaw-install-e2e-anthropic:local",
      { skipBuild: false },
    ),
    e2eImageKind: "bare",
    provider: "claude",
    resources: ["npm", "service"],
  }),
];

const releasePathPackageUpdateOpenAiLanes = [
  liveLane("openai-chat-tools", {
    e2eImageKind: "functional",
    provider: "openai",
    resources: ["service"],
    stateScenario: "empty",
    timeoutMs: 10 * 60 * 1000,
    weight: 2,
  }),
];

// Balance the npm-limited rows without raising per-runner resource caps.
const releasePathPackageOnboardingLanes = scheduledLaneList("doctor-switch", "skill-install");
const releasePathPackageSelfUpgradeLanes = scheduledLaneList(
  ...updateFirstHopCompatLanes.map((entry) => entry.name),
);
const releasePathPackageUpdateCoreLanes = [
  ...releasePathPackageOnboardingLanes,
  ...releasePathPackageSelfUpgradeLanes,
];

const primaryReleasePathChunks: Record<string, DockerE2eLane[]> = {
  core: [
    scheduledLane("qr", { command: "OPENCLAW_SKIP_DOCKER_BUILD=1 pnpm test:docker:qr" }),
    ...scheduledLaneList(
      "gateway-network",
      "config-reload",
      "session-runtime-context",
      "plugin-binding-command-escape",
      "agent-bundle-mcp-tools",
      "mcp-channels",
    ),
  ],
  "package-update-openai": releasePathPackageUpdateOpenAiLanes,
  "package-update-onboarding": releasePathPackageOnboardingLanes,
  "package-update-self-upgrade": releasePathPackageSelfUpgradeLanes,
  "plugins-runtime-plugins": releasePathPluginRuntimePluginLanes,
  "plugins-runtime-services": releasePathPluginRuntimeServiceLanes,
  "plugins-runtime-install-a": bundledPluginInstallUninstallLanes.slice(0, 3),
  "plugins-runtime-install-b": bundledPluginInstallUninstallLanes.slice(3, 6),
  "plugins-runtime-install-c": bundledPluginInstallUninstallLanes.slice(6, 9),
  "plugins-runtime-install-d": bundledPluginInstallUninstallLanes.slice(9, 12),
  "plugins-runtime-install-e": bundledPluginInstallUninstallLanes.slice(12, 15),
  "plugins-runtime-install-f": bundledPluginInstallUninstallLanes.slice(15, 18),
  "plugins-runtime-install-g": bundledPluginInstallUninstallLanes.slice(18, 21),
  "plugins-runtime-install-h": bundledPluginInstallUninstallLanes.slice(21),
};

const betaReleasePathChunks = new Set([
  "package-update-openai",
  "package-update-onboarding",
  "package-update-self-upgrade",
]);

const legacyReleasePathChunks: Record<string, DockerE2eLane[]> = {
  "package-update": [...releasePathPackageUpdateOpenAiLanes, ...releasePathPackageUpdateCoreLanes],
  "package-update-core": releasePathPackageUpdateCoreLanes,
  "plugins-runtime-core": releasePathPluginRuntimeCoreLanes,
  "plugins-runtime": releasePathPluginRuntimeLanes,
  "plugins-integrations": [...releasePathPluginRuntimeLanes, ...releasePathBundledChannelLanes],
  "bundled-channels": releasePathBundledChannelLanes,
};

export function normalizeReleaseProfile(raw: string | null | undefined): DockerE2eReleaseProfile {
  const profile = (raw ?? "stable").trim() || "stable";
  if (profile === "minimum") {
    return "beta";
  }
  if (profile === "beta" || profile === "stable" || profile === "full") {
    return profile;
  }
  throw new Error(
    `release profile must be one of: beta, stable, full. Got: ${JSON.stringify(raw)}`,
  );
}

export function releasePathChunkLanes(
  chunk: string,
  options: { includeOpenWebUI?: boolean; releaseProfile?: DockerE2eReleaseProfileInput } = {},
): DockerE2eLane[] {
  const base = primaryReleasePathChunks[chunk] ?? legacyReleasePathChunks[chunk];
  if (!base) {
    throw new Error(
      `OPENCLAW_DOCKER_ALL_CHUNK must be one of: ${[
        ...Object.keys(primaryReleasePathChunks),
        ...Object.keys(legacyReleasePathChunks),
      ].join(", ")}. Got: ${JSON.stringify(chunk)}`,
    );
  }
  const releaseProfile = normalizeReleaseProfile(options.releaseProfile);
  if (
    releaseProfile === "beta" &&
    Object.hasOwn(primaryReleasePathChunks, chunk) &&
    !betaReleasePathChunks.has(chunk)
  ) {
    return [];
  }
  return base;
}

export function allReleasePathLanes(
  options: Parameters<typeof releasePathChunkLanes>[1] = {},
): DockerE2eLane[] {
  const releaseProfile = normalizeReleaseProfile(options.releaseProfile);
  return Object.keys(primaryReleasePathChunks).flatMap((chunk) =>
    releasePathChunkLanes(chunk, {
      includeOpenWebUI: options.includeOpenWebUI,
      releaseProfile,
    }),
  );
}
