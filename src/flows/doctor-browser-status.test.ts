import { expect, it, vi } from "vitest";
import { CORE_HEALTH_CHECKS } from "./doctor-core-checks.js";
import { runBrowserHealth } from "./doctor-health-contribution-runners.gateway.js";

const note = vi.hoisted(() => vi.fn());
vi.mock(import("../../packages/terminal-core/src/note.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  note,
}));

it("reports the retired Browser plugin without offering a successful repair", async () => {
  const check = CORE_HEALTH_CHECKS.find((entry) => entry.id === "core/doctor/browser");
  if (!check?.repair) {
    throw new Error("Missing Browser diagnostic");
  }
  const context = {
    cfg: {},
    configPath: "openclaw.json",
    mode: "fix" as const,
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  };
  await runBrowserHealth();
  expect(note).toHaveBeenCalledWith(
    expect.stringContaining("Browser health check is unavailable"),
    "Browser",
  );
  const findings = await check.detect(context);
  expect(findings).toEqual([
    expect.objectContaining({
      message: expect.stringContaining("Browser health check is unavailable"),
    }),
  ]);
  expect(await check.repair(context, findings)).toMatchObject({
    status: "failed",
    reason: expect.stringContaining("Browser extension native-host repair is unavailable"),
    changes: [],
  });
  expect(await check.repair({ ...context, dryRun: true }, findings)).toMatchObject({
    status: "skipped",
    changes: [],
  });
});
