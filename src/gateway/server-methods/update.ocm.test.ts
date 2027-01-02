import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveConfigPath, resolveStateDir } from "../../config/paths.js";
import {
  createGatewayUpdateLifecycle,
  type UpdateCheckLifecycle,
} from "../../infra/update-check-lifecycle.js";
import { createUpdateRun, finishUpdateRun, listUpdateRuns } from "../../infra/update-run-ledger.js";
import type { UpdateRunRecord } from "../../infra/update-run-record.js";
import { renderUpdateRunReport } from "../../infra/update-run-report.js";
import { captureFullEnv, deleteTestEnvValue, setTestEnvValue } from "../../test-utils/env.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { createTempHomeEnv, type TempHomeEnv } from "../../test-utils/temp-home.js";

let home: TempHomeEnv;
let lifecycle: UpdateCheckLifecycle;
beforeEach(async () => {
  home = await createTempHomeEnv("openclaw-update-ocm-history-");
  lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler());
});
afterEach(async () => {
  await lifecycle.stop();
  await lifecycle.scheduler.stop();
  await home.restore();
});

const exec = vi.fn<typeof import("../../process/exec.js").runExec>();

async function withManager(
  run: (fixture: {
    capability: Record<string, unknown>;
    job: {
      id: string;
      envName: string;
      state: string;
      progress: string;
      createdAt: string;
      updatedAt: string;
      result: null | {
        outcome: string;
        bindingKind?: string;
        runtimeReleaseVersion: string | null;
        note: string | null;
      };
      error: string | null;
    };
  }) => Promise<void>,
) {
  const env = captureFullEnv();
  const stateDir = resolveStateDir();
  const configPath = resolveConfigPath();
  const root = path.dirname(stateDir);
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(configPath, "{}");
  const capability = {
    protocol: "ocm.upgrade-job",
    protocolVersion: 1,
    supported: true,
    envName: "fixture",
    envRoot: root,
    stateDir,
    configPath,
    bindingKind: "runtime",
    bindingName: "stable",
    operations: ["packaged-upgrade"],
    selectors: ["version", "channel", "runtime"],
  };
  const job = {
    id: "fixture-job",
    envName: "fixture",
    state: "running",
    progress: "Preparing update",
    createdAt: "2026-09-26T00:00:00Z",
    updatedAt: "2026-09-26T00:00:00.001Z",
    result: null as null | {
      outcome: string;
      bindingKind?: string;
      runtimeReleaseVersion: string | null;
      note: string | null;
    },
    error: null as string | null,
  };
  for (const [key, value] of Object.entries({
    OPENCLAW_SUPERVISOR_MODE: "external",
    OCM_SELF: "/trusted/ocm",
    OCM_HOME: root,
    OCM_ACTIVE_ENV: "fixture",
    OCM_ACTIVE_ENV_ROOT: root,
  })) {
    setTestEnvValue(key, value);
  }
  exec.mockReset().mockImplementation(async (_command, args) => {
    if (args[2] === "start") {
      job.id = args[args.indexOf("--request-id") + 1]!;
    }
    return { stdout: JSON.stringify(args[2] === "capabilities" ? capability : job), stderr: "" };
  });
  const command = vi
    .spyOn(await import("../../process/exec.js"), "runExec")
    .mockImplementation(exec);
  try {
    await run({ capability, job });
  } finally {
    command.mockRestore();
    env.restore();
  }
}

it("keeps accepted source jobs readable when new source updates are unavailable", async () => {
  await withManager(async ({ capability, job }) => {
    capability.bindingKind = "launcher";
    capability.bindingName = "main";
    capability.operations = [];
    const { updateStatusHandlers } = await import("./update-status.js");
    const context = { getRuntimeConfig: () => ({ update: { channel: "dev" } }) };
    for (const [state, field] of [
      ["running", "activeRun"],
      ["failed", "lastRun"],
    ] as const) {
      job.state = state;
      job.error = state === "failed" ? "Source recovery requires the operator" : null;
      const respond = vi.fn();
      await expectDefined(
        updateStatusHandlers["update.status"],
        "update.status handler",
      )({
        params: {},
        respond,
        context,
      } as never);
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          [field]: expect.objectContaining({
            runId: `ocm:${job.id}`,
            status: state,
            target: { installationMethod: "ocm" },
          }),
        }),
      );
      respond.mockClear();
      await expectDefined(
        updateStatusHandlers["update.runs.get"],
        "update.runs.get handler",
      )({
        params: { runId: `ocm:${job.id}` },
        respond,
        context,
      } as never);
      expect(respond).toHaveBeenCalledWith(true, {
        run: expect.objectContaining({
          runId: `ocm:${job.id}`,
          status: state,
          target: { installationMethod: "ocm" },
        }),
      });
    }
    expect(exec.mock.calls.every(([, args]) => args[2] !== "start")).toBe(true);
  });
});

it.each([
  { binding: "runtime", outcome: "up-to-date", status: "skipped" },
  { binding: "launcher", outcome: "source-updated", status: "succeeded" },
  { binding: "launcher", outcome: "local-command", status: "skipped" },
])(
  "projects a $binding job with outcome $outcome as $status",
  async ({ binding, outcome, status }) => {
    await withManager(async ({ capability, job }) => {
      const source = binding === "launcher";
      capability.bindingKind = binding;
      capability.bindingName = source ? "main" : "stable";
      capability.operations = [];
      job.state = "succeeded";
      job.result = {
        outcome,
        ...(source ? { bindingKind: "launcher" } : {}),
        runtimeReleaseVersion: source ? null : "2026.9.6",
        note: null,
      };
      const { updateStatusHandlers } = await import("./update-status.js");
      const respond = vi.fn();
      await expectDefined(
        updateStatusHandlers["update.runs.get"],
        "update.runs.get handler",
      )({
        params: { runId: `ocm:${job.id}` },
        respond,
      } as never);
      expect(respond).toHaveBeenLastCalledWith(true, {
        run: expect.objectContaining({
          runId: `ocm:${job.id}`,
          status,
          verification: {},
          ...(source
            ? { target: { kind: "git", installationMethod: "ocm" } }
            : { reason: "already-current" }),
        }),
      });
    });
  },
);

it("preserves native read-only history with an older manager while refusing unavailable managed history", async () => {
  await withManager(async () => {
    exec.mockRejectedValue(
      Object.assign(new Error("Command exited with code 1"), {
        failed: true,
        exitCode: 1,
        stdout: "",
        stderr:
          'ocm: unexpected arguments: capabilities fixture\nRun "/trusted/ocm help" for usage.\n',
      }),
    );
    const run = createUpdateRun({ trigger: "cli" });
    finishUpdateRun(run.runId, { status: "succeeded" });
    const { updateStatusHandlers } = await import("./update-status.js");
    const respond = vi.fn();
    const context = { getRuntimeConfig: () => ({ update: { channel: "dev" } }) };
    await expectDefined(
      updateStatusHandlers["update.status"],
      "update.status handler",
    )({
      params: {},
      respond,
      context,
    } as never);
    expect(respond).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({
        effectiveChannel: "dev",
        lastRun: expect.objectContaining({ runId: run.runId, status: "succeeded" }),
      }),
    );
    await expectDefined(
      updateStatusHandlers["update.runs.list"],
      "update.runs.list handler",
    )({
      params: {},
      respond,
    } as never);
    expect(respond).toHaveBeenLastCalledWith(true, {
      runs: [expect.objectContaining({ runId: run.runId })],
    });
    const get = expectDefined(updateStatusHandlers["update.runs.get"], "update.runs.get handler");
    await get({ params: { runId: run.runId }, respond } as never);
    expect(respond).toHaveBeenLastCalledWith(true, {
      run: expect.objectContaining({ runId: run.runId }),
    });
    await expect(get({ params: { runId: "ocm:missing" }, respond } as never)).rejects.toThrow(
      "OCM update capabilities",
    );
    expect(exec.mock.calls.every(([, args]) => args[2] === "capabilities")).toBe(true);
    expect(listUpdateRuns()).toHaveLength(1);
  });
});

it.each(["timeout", "authentication", "malformed", "binding", "identity", "job-read"])(
  "keeps a manager %s failure visible to read-only status",
  async (failure) => {
    await withManager(async ({ capability }) => {
      if (failure === "identity") {
        deleteTestEnvValue("OCM_ACTIVE_ENV_ROOT");
      } else if (failure === "binding") {
        capability.stateDir = path.dirname(resolveStateDir());
      } else if (failure === "malformed") {
        capability.protocolVersion = 99;
      } else {
        exec.mockImplementation(async (_command, args) => {
          if (failure === "job-read" && args[2] === "capabilities") {
            return { stdout: JSON.stringify(capability), stderr: "" };
          }
          throw Object.assign(new Error("Manager unavailable"), {
            failed: true,
            exitCode: 1,
            timedOut: failure === "timeout",
            stdout: "",
            stderr:
              failure === "authentication"
                ? "OCM authentication failed"
                : 'ocm: unexpected arguments: capabilities fixture\nRun "/trusted/ocm help" for usage.\n',
          });
        });
      }
      const { updateStatusHandlers } = await import("./update-status.js");
      const respond = vi.fn();
      await expect(
        expectDefined(
          updateStatusHandlers["update.status"],
          "update.status handler",
        )({
          params: {},
          respond,
        } as never),
      ).rejects.toThrow();
      expect(respond).not.toHaveBeenCalled();
    });
  },
);

it("redacts manager diagnostics before RPC/UI projection", async () => {
  await withManager(async ({ job }) => {
    const secret = "fixture-ocm-only-not-a-secret-12345";
    const diagnostic = `Package fetch failed: https://example.invalid/pkg?token=${secret}`;
    job.state = "failed";
    job.error = diagnostic;
    const { updateStatusHandlers } = await import("./update-status.js");
    const respond = vi.fn<(ok: boolean, value?: { run: UpdateRunRecord }) => void>();
    await expectDefined(
      updateStatusHandlers["update.runs.get"],
      "update.runs.get handler",
    )({ params: { runId: `ocm:${job.id}` }, respond } as never);
    const response = expectDefined(respond.mock.calls[0]?.[1], "managed update response");
    expect(JSON.stringify(response)).not.toContain(secret);
    expect(renderUpdateRunReport(response.run).markdown).toContain("Package fetch failed");
    expect(renderUpdateRunReport(response.run).markdown).not.toContain(secret);
  });
});
