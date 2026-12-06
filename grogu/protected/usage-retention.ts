import { GatewayScheduler, type GatewaySchedulerClock } from "../../src/infra/gateway-scheduler.js";
import { expireProtectedReportEvidence } from "./feedback-store.js";
import { pruneSeatsAeroUsage } from "./seats-aero-usage.js";

const retentionIntervalMs = 5 * 60_000;

export async function startProtectedUsageRetention(
  stateDir: string,
  clock?: GatewaySchedulerClock,
) {
  const scheduler = new GatewayScheduler({ clock });
  const lifetime = new AbortController();
  const pruneTravel = () =>
    pruneSeatsAeroUsage(stateDir, scheduler.now(), {
      signal: lifetime.signal,
      assertCurrent: () => lifetime.signal.throwIfAborted(),
    });
  await expireProtectedReportEvidence(stateDir, scheduler.now());
  await pruneTravel();
  scheduler.schedule({
    id: "protected-report-evidence-retention",
    delayMs: retentionIntervalMs,
    everyMs: retentionIntervalMs,
    run: () => expireProtectedReportEvidence(stateDir, scheduler.now()),
  });
  scheduler.schedule({
    id: "protected-seats-aero-usage-retention",
    delayMs: retentionIntervalMs,
    everyMs: retentionIntervalMs,
    run: pruneTravel,
  });
  return {
    beginClose() {
      lifetime.abort();
      scheduler.beginClose();
    },
    stop() {
      lifetime.abort();
      return scheduler.stop();
    },
  };
}
