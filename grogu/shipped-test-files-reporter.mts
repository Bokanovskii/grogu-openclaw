import { appendFileSync } from "node:fs";
import type { Reporter, SerializedError, TestModule, TestRunEndReason } from "vitest/node";
import { normalizeTrackedRepoPath } from "../scripts/test-report-utils.mts";

export type ShippedTestFileOutcome = "passed" | "failed" | "skipped";

export function recordShippedTestFile(
  report: string,
  file: string,
  state: ShippedTestFileOutcome,
  durationMs: number,
): void {
  const line = `${state}\t${Math.round(durationMs)}\t${normalizeTrackedRepoPath(file)}`;
  appendFileSync(report, `${line}\n`);
  console.log(`[shipped-file]\t${line}`);
}

export default class ShippedTestFilesReporter implements Reporter {
  private readonly reported = new Map<string, ShippedTestFileOutcome>();

  onTestModuleEnd(module: TestModule): void {
    const state = module.state();
    if (state === "pending" || state === "queued" || this.reported.get(module.id) === state) {
      return;
    }
    const report = process.env.ALCOVE_SHIPPED_TEST_FILES_REPORT;
    if (!report) {
      throw new Error("Missing ALCOVE_SHIPPED_TEST_FILES_REPORT.");
    }
    recordShippedTestFile(report, module.moduleId, state, module.diagnostic().duration);
    this.reported.set(module.id, state);
  }

  onTestRunEnd(
    modules: readonly TestModule[],
    _errors: readonly SerializedError[],
    reason: TestRunEndReason,
  ): void {
    if (reason === "interrupted") {
      return;
    }
    for (const module of modules) {
      this.onTestModuleEnd(module);
    }
  }
}
