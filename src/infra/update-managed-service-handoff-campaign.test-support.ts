import { expectDefined } from "@openclaw/normalization-core";
import { expect } from "vitest";
import type { ManagedServiceBoundaryOptions } from "./update-managed-service-handoff-boundary-contract.test-support.js";
import type { ManagedServiceManagerBoundaryResult } from "./update-managed-service-handoff-lifecycle.test-support.js";
import { renderUpdateRunReport } from "./update-run-report.js";
import type { UpdateRunResult } from "./update-runner-types.js";

export function registerManagedCampaignFailureTests(
  runManagedServiceManagerBoundary: (
    kind: "systemd",
    options?: ManagedServiceBoundaryOptions,
  ) => Promise<ManagedServiceManagerBoundaryResult>,
  itUnix: ReturnType<typeof import("vitest").it.runIf>,
): void {
  itUnix.each([
    { updaterNotification: undefined, gatewayHealth: "ready" },
    { updaterNotification: "consumed-before-exit", gatewayHealth: "exited" },
    { updaterNotification: undefined, gatewayHealth: "throw" },
  ] as const)(
    "records the child's early refusal without its notification ($updaterNotification, $gatewayHealth)",
    async ({ updaterNotification, gatewayHealth }) => {
      const reason = "update-recovery-pending";
      const repair =
        "Retained package activation is prepared. Run openclaw update repair before retrying.";
      const facts = [
        {
          check: "package-activation",
          code: reason,
          message: "Package publication is incomplete.",
        },
      ];
      const { commands, parentSignal, run, state, sentinel, sensitiveFilesRemoved } =
        await runManagedServiceManagerBoundary("systemd", {
          ledger: true,
          trigger: "campaign",
          controlDisconnect: "transferred",
          validationResult: "child-result",
          helperExitCode: 7,
          recoveryTimeoutMs: 30 * 60_000,
          updaterNotification,
          gatewayHealth,
          updaterResult: {
            status: "error",
            mode: "npm",
            reason,
            recovery: { serviceRestartSafe: false, reason: "runtime-verification-failed" },
            steps: [
              {
                name: "package-activation",
                command: "openclaw update",
                cwd: "",
                durationMs: 0,
                exitCode: 1,
                failureFacts: facts,
                diagnostics: [repair],
                stdoutTail: updaterNotification ? undefined : "diagnostic context ".repeat(4_000),
              },
            ],
            durationMs: 0,
          } satisfies UpdateRunResult,
        });
      expect(commands).toEqual([]);
      expect(parentSignal).toBeNull();
      expect(state.parked).toBeUndefined();
      expect(state.restored).toBeUndefined();
      expect(state).toMatchObject({ healthProbeCount: 1, recoveryProbeTimeoutMs: 3_000 });
      expect(sentinel).toBeNull();
      expect(sensitiveFilesRemoved).toBe(true);
      const recorded = expectDefined(run, "closed campaign run");
      expect(recorded).toMatchObject({ status: "failed", phase: "finished", reason });
      expect(recorded.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            step: "package-activation",
            status: "failed",
            failureFacts: facts,
          }),
          expect.objectContaining({ step: "diagnostic:package-activation", detail: repair }),
          expect.objectContaining({
            step: "managed-service-handoff",
            status: "failed",
            detail: "managed-service-handoff-failed",
          }),
        ]),
      );
      const report = renderUpdateRunReport(recorded).markdown;
      expect(report).toContain(reason);
      expect(report).toContain("Package publication is incomplete.");
      expect(recorded.verification.recovery).toMatchObject({ serviceRestartSafe: false });
      expect(state.triageInput).toMatchObject({
        error: expect.stringContaining(
          gatewayHealth === "ready" ? "Service recovery succeeded." : "Service recovery failed.",
        ),
      });
    },
  );

  itUnix("keeps the handoff failure reason when the child produces no result", async () => {
    const { commands, run } = await runManagedServiceManagerBoundary("systemd", {
      ledger: true,
      trigger: "campaign",
      controlDisconnect: "transferred",
      validationResult: "child-result",
      updaterOutput: "missing",
      helperExitCode: 7,
    });
    expect(commands).toEqual([]);
    expect(run).toMatchObject({ status: "failed", reason: "managed-service-handoff-failed" });
  });
}
