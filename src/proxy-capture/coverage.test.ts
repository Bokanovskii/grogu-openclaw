// Proxy capture coverage tests cover capture coverage accounting and summaries.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildDebugProxyCoverageReport, maybeWarnAboutDebugProxyCoverage } from "./coverage.js";

describe("debug proxy coverage report", () => {
  it("summarizes the remaining transport seams", () => {
    const report = buildDebugProxyCoverageReport();

    expect(report.summary.total).toBe(report.entries.length);
    expect(report.summary.captured).toBe(report.entries.length);
    const entryIds = new Set(report.entries.map((entry) => entry.id));
    expect(entryIds.has("provider-transport-fetch")).toBe(true);
  });

  it("reports existing source modules for every transport seam", () => {
    for (const { id, modulePath } of buildDebugProxyCoverageReport().entries) {
      const sourcePath = fileURLToPath(new URL(`../../${modulePath}`, import.meta.url));
      expect(existsSync(sourcePath), `${id}: ${modulePath}`).toBe(true);
    }
  });

  it("does not warn when there are no known capture gaps", () => {
    const warnings: string[] = [];

    maybeWarnAboutDebugProxyCoverage(
      {
        blobDir: "/tmp/openclaw-debug-proxy-blobs",
        certDir: "/tmp/openclaw-debug-proxy-certs",
        dbPath: "/tmp/openclaw-debug-proxy.sqlite",
        enabled: true,
        proxyUrl: "http://127.0.0.1:8080",
        required: true,
        sessionId: "coverage-test",
        sourceProcess: "test",
      },
      (message) => warnings.push(message),
    );

    expect(warnings).toEqual([]);
  });
});
