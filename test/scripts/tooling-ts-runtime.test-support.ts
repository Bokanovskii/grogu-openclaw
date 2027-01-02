export const toolingTsEntrypoints = {
  sqliteReliabilityWriter: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/lib/sqlite-reliability-writer",
    distWorkerPath: "legacy-finalizer/scripts/lib/sqlite-reliability-writer.js",
  },
  controlUiI18n: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/control-ui-i18n",
    distWorkerPath: "legacy-finalizer/scripts/control-ui-i18n.js",
  },
  sparkleBuild: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/sparkle-build",
    distWorkerPath: "legacy-finalizer/scripts/sparkle-build.js",
  },
  benchCli: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../scripts/bench-cli-startup",
    distWorkerPath: "legacy-finalizer/scripts/bench-cli-startup.js",
  },
  respawn: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../../src/entry.respawn",
    distWorkerPath: "legacy-finalizer/src/entry.respawn.js",
  },
  processWait: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "../helpers/process-wait",
    distWorkerPath: "legacy-finalizer/test/helpers/process-wait.js",
  },
} as const;
