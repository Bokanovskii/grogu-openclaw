import { afterEach, expect, it, vi } from "vitest";
import {
  createGatewayActiveWorkSnapshot,
  waitForGatewayActiveWork,
  waitForGatewayUserTurns,
} from "../../infra/gateway-active-work.js";
import { getDiagnosticSessionActivitySnapshot } from "../../logging/diagnostic-run-activity.js";
import {
  beginGatewayUserTurnDrain,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { drainGatewayActiveWork } from "./run-loop-drain.js";

afterEach(() => {
  resetGatewayWorkAdmission();
  vi.useRealTimers();
});

it.each(["automation-only", "user-finishes", "user-deadline"] as const)(
  "bounded native restart drains %s without waiting for automation completion",
  async (scenario) => {
    vi.useFakeTimers();
    const automation = tryBeginGatewayRootWorkAdmission("cron:synthetic");
    const releaseUser = scenario === "automation-only" ? undefined : beginGatewayUserTurnDrain();
    const cancelCron = vi.fn();
    const aggregateWait = vi.fn(waitForGatewayActiveWork);
    const warnings: string[] = [];
    const restarting = drainGatewayActiveWork({
      request: {
        action: "restart",
        signal: "SIGUSR2",
        acceptedAtMs: performance.now(),
        restartIntent: { waitMs: 120_000 },
      },
      runtime: {
        createGatewayActiveWorkSnapshot,
        waitForGatewayActiveWork: aggregateWait,
        waitForGatewayUserTurns,
        abortEmbeddedAgentRun: vi.fn(() => false),
        abortActiveCronTaskRuns: cancelCron,
        markGatewayDraining: vi.fn(),
        listActiveEmbeddedRunSessionIds: () => [],
        getDiagnosticSessionActivitySnapshot,
      },
      drainTimeoutMs: 120_000,
      restartDrainDeadlineAt: Date.now() + 120_000,
      recordCounts: () => {},
      recordWarning: (warning) => warnings.push(warning),
      logger: { info: () => {}, warn: () => {} },
    });
    try {
      expect(cancelCron).toHaveBeenCalledOnce();
      if (scenario === "user-finishes") {
        releaseUser?.();
        await vi.advanceTimersByTimeAsync(250);
      } else if (scenario === "user-deadline") {
        let done = false;
        void restarting.then(() => {
          done = true;
        });
        await vi.advanceTimersByTimeAsync(119_999);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(await restarting).toBe(scenario === "user-deadline");
      expect(aggregateWait).not.toHaveBeenCalled();
      expect(createGatewayActiveWorkSnapshot().counts.rootRequests).toBeGreaterThan(0);
      expect(warnings.length).toBe(scenario === "user-deadline" ? 1 : 0);
    } finally {
      releaseUser?.();
      automation?.release();
      await vi.advanceTimersByTimeAsync(250);
      await restarting;
    }
  },
);
