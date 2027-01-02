// Prepare standalone script graphs before native process guards begin.
export const scriptProcessEntrypoints = {
  packageDistInventory: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "write-package-dist-inventory",
    distWorkerPath: "legacy-finalizer/scripts/write-package-dist-inventory.js",
  },
  anthropicPromptProbe: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "anthropic-prompt-probe",
    distWorkerPath: "legacy-finalizer/scripts/anthropic-prompt-probe.js",
  },
  cliStartupMetadata: {
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "write-cli-startup-metadata",
    distWorkerPath: "legacy-finalizer/scripts/write-cli-startup-metadata.js",
  },
} as const;
