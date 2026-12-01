import { GatewayScheduler, type GatewaySchedulerClock } from "../../src/infra/gateway-scheduler.js";
import { expireProtectedReportEvidence } from "./feedback-store.js";

const retentionIntervalMs = 5 * 60_000;

export async function startProtectedUsageRetention(
  stateDir: string,
  clock?: GatewaySchedulerClock,
) {
  const scheduler = new GatewayScheduler({ clock });
  await expireProtectedReportEvidence(stateDir, scheduler.now());
  scheduler.schedule({
    id: "protected-report-evidence-retention",
    delayMs: retentionIntervalMs,
    everyMs: retentionIntervalMs,
    run: () => expireProtectedReportEvidence(stateDir, scheduler.now()),
  });
  return {
    beginClose: () => scheduler.beginClose(),
    stop: () => scheduler.stop(),
  };
}
