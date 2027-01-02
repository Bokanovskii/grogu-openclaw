export const databaseWorkerExtensionTestRoots = ["extensions/memory-core"];

export const databaseWorkerExtensionTestFiles = [
  "extensions/github-copilot/index.test.ts",
  "extensions/crabbox/doctor-contract-api.test.ts",
  "extensions/crabbox/src/doctor.test.ts",
  "extensions/crabbox/index.test.ts",
  "extensions/crabbox/src/crabbox-gateway-methods.test.ts",
  "extensions/crabbox/src/crabbox-worker-enrollment-overlap.test.ts",
  "extensions/crabbox/src/crabbox-worker-node-enrollment.test.ts",
  "extensions/crabbox/src/crabbox-worker-prepared-image.test.ts",
  "extensions/crabbox/src/crabbox-worker-project.test.ts",
  "extensions/crabbox/src/crabbox-worker-provider-desktop.test.ts",
  "extensions/crabbox/src/crabbox-worker-provider.test.ts",
  "extensions/crabbox/src/crabbox-worker-coordinator-retry.test.ts",
  "extensions/crabbox/src/crabbox-worker-stop.test.ts",
  "extensions/crabbox/src/crabbox-worker-provision-cancellation.test.ts",
  "extensions/crabbox/src/crabbox-worker-stop-lifetime.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image-allocation.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image-cli.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image-lifecycle.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image-maintenance.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image-recovery.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image-retirement.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image-store.test.ts",
  "extensions/crabbox/src/crabbox-worker-warm-image.test.ts",
  "extensions/github-copilot/index.test.ts",
];

export function isDatabaseWorkerExtensionRoot(root) {
  return databaseWorkerExtensionTestRoots.includes(root);
}
