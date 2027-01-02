// Keep CLI main guards and lazy-import probes on physical prepared modules.
export const toolingMtsEntrypoints = {
  tsdownDeclarationBoundary: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/lib/tsdown-declaration-boundary",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/lib/tsdown-declaration-boundary.js",
  },
  managedChildProcess: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/lib/managed-child-process",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/lib/managed-child-process.js",
  },
  tsgoCoreTestShards: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/run-tsgo-core-test-shards",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/run-tsgo-core-test-shards.js",
  },
  tsgoCoreBoundary: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/check-tsgo-core-boundary",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/check-tsgo-core-boundary.js",
  },
  tsgo: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/run-tsgo",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/run-tsgo.js",
  },
  crabboxSourceCapsule: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/crabbox-source-capsule",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/crabbox-source-capsule.js",
  },
  crabboxStaging: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/crabbox-staging",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/crabbox-staging.js",
  },
  crabboxStagingClaims: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/crabbox-staging-claims",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/crabbox-staging-claims.js",
  },
  crabboxStagingArtifacts: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/crabbox-staging-artifacts",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/crabbox-staging-artifacts.js",
  },
  deadcodeExports: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/check-deadcode-exports",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/check-deadcode-exports.js",
  },
  deadcodeUnusedFiles: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/check-deadcode-unused-files",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/check-deadcode-unused-files.js",
  },
  releaseMetadata: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/check-release-metadata-only",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/check-release-metadata-only.js",
  },
  gatewayWatch: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/check-gateway-watch-regression",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/check-gateway-watch-regression.js",
  },
  controlPlane: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/check-built-plugin-control-plane-modules",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/check-built-plugin-control-plane-modules.js",
  },
  runtimePostbuild: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/runtime-postbuild",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/runtime-postbuild.js",
  },
  runNode: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/run-node",
    sourceExtension: ".mts",
    distWorkerPath: "legacy-finalizer/scripts/run-node.js",
  },
} as const;
