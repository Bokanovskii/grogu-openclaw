import { appendFileSync } from "node:fs";
import type { Reporter, TestModule } from "vitest/node";

export default class ShippedTestFilesReporter implements Reporter {
  onTestRunEnd(modules: readonly TestModule[]): void {
    const report = process.env.ALCOVE_SHIPPED_TEST_FILES_REPORT;
    if (!report) {
      throw new Error("Missing ALCOVE_SHIPPED_TEST_FILES_REPORT.");
    }
    const lines = modules.flatMap((module) => {
      const state = module.state();
      return state === "pending" || state === "queued" ? [] : [`${state}\t${module.moduleId}\n`];
    });
    if (lines.length) {
      appendFileSync(report, lines.join(""));
    }
  }
}
