import { executeOpenClawStateWorker } from "../../src/state/openclaw-state-worker-store.js";
import type { recordProtectedUsage as recordUsage } from "../../src/state/protected-usage.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

export function recordProtectedUsage(stateDir: string, input: Parameters<typeof recordUsage>[1]) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedUsage.record",
    input,
  });
}

export function readProtectedDelegatedModelUsage(stateDir: string, resetsAt: number) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedUsage.delegated",
    input: { resetsAt },
  });
}

export function recordProtectedAutomationPrecheckSkip(
  stateDir: string,
  input: { profileId: string; now: number },
) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedUsage.automationPrecheckSkip",
    input,
  });
}

export function listProtectedUsage(stateDir: string, profileId: string, now: number) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedUsage.list",
    input: { profileId, now },
  });
}

export function listProtectedUsageHistory(stateDir: string, profileId: string, now: number) {
  return executeOpenClawStateWorker(captureProtectedStateWorkerContext(stateDir), {
    type: "protectedUsage.history",
    input: { profileId, now },
  });
}
