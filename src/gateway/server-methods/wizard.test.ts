// Wizard server-method tests cover stable lifecycle errors for process-local sessions.
import fs from "node:fs/promises";
import { __setFsSafeTestHooksForTest } from "@openclaw/fs-safe/test-hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getPluginCache,
  type PluginCache,
} from "../../plugins/plugin-cache.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  getPluginRuntimeGenerationRegistry,
  withPluginRuntimeGenerationScope,
} from "../../plugins/runtime/generation-scope.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import type { RuntimeEnv } from "../../runtime.js";
import type { WizardPrompter } from "../../wizard/prompts.js";
import { WizardSession } from "../../wizard/session.js";
import { createWizardSessionTracker } from "../server-wizard-sessions.js";

const setupTargetLock = vi.hoisted(() => ({
  beforeRelease: undefined as Promise<void> | undefined,
  releaseReached: undefined as (() => void) | undefined,
}));

vi.mock("../../infra/file-lock.js", async () => {
  const actual = await vi.importActual<typeof import("../../infra/file-lock.js")>(
    "../../infra/file-lock.js",
  );
  return {
    ...actual,
    withFileLock: async <T>(
      filePath: string,
      options: Parameters<typeof actual.acquireFileLock>[1],
      run: () => Promise<T>,
    ): Promise<T> => {
      const lock = await actual.acquireFileLock(filePath, options);
      try {
        return await run();
      } finally {
        setupTargetLock.releaseReached?.();
        await setupTargetLock.beforeRelease;
        await lock.release();
      }
    },
  };
});

import {
  createAdmittedWizardSession,
  respondSetupAdmissionBusy,
  runExclusiveSystemAgentSetupActivation,
  whenAdmittedWizardSessionSettled,
} from "./setup-admission.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions } from "./types.js";
import { type ChannelSetupWizardRunner, wizardHandlers } from "./wizard.js";

afterEach(() => {
  __setFsSafeTestHooksForTest(undefined);
});

type WizardTestContext = Pick<
  GatewayRequestContext,
  "wizardSessions" | "channelWizardRunner" | "findRunningWizard" | "purgeWizardSession"
>;

function createWizardContext(channelWizardRunner: ChannelSetupWizardRunner): WizardTestContext {
  const wizardSessions: WizardTestContext["wizardSessions"] = new Map();
  return {
    wizardSessions,
    channelWizardRunner,
    findRunningWizard: () => null,
    purgeWizardSession: (sessionId: string) => wizardSessions.delete(sessionId),
  };
}

function readSuccessfulResponse(respond: ReturnType<typeof vi.fn>): Record<string, unknown> {
  expect(respond).toHaveBeenCalledOnce();
  const [ok, result] = respond.mock.calls[0] ?? [];
  expect(ok).toBe(true);
  expect(result).toBeDefined();
  return result as Record<string, unknown>;
}

async function invokeWizard(
  method: "wizard.start" | "wizard.next",
  params: Record<string, unknown>,
  context: WizardTestContext,
): Promise<Record<string, unknown>> {
  const respond = vi.fn();
  const handler = expectDefined(wizardHandlers[method], `wizardHandlers[${method}] test invariant`);
  await handler({ params, respond, context } as never);
  return readSuccessfulResponse(respond);
}

async function cancelWizardSessions(
  sessions: Map<string, import("../../wizard/session.js").WizardSession>,
) {
  for (const session of sessions.values()) {
    session.cancel();
    await whenAdmittedWizardSessionSettled(session);
  }
}

async function admitLockingWizard(
  context: Pick<WizardTestContext, "wizardSessions">,
  runner: (prompter: WizardPrompter) => Promise<void>,
  respond: GatewayRequestHandlerOptions["respond"],
) {
  const sessionId = `admitted-${context.wizardSessions.size}`;
  const session = await createAdmittedWizardSession(() => new WizardSession(runner));
  if (!session) {
    respondSetupAdmissionBusy(respond);
    return;
  }
  context.wizardSessions.set(sessionId, session);
  respond(true, { sessionId, status: session.getStatus() }, undefined);
}

describe("wizard session lookup", () => {
  it.each([
    { method: "wizard.next", params: { sessionId: "expired" } },
    { method: "wizard.cancel", params: { sessionId: "expired" } },
    { method: "wizard.status", params: { sessionId: "expired" } },
  ] as const)("returns structured details from $method", async ({ method, params }) => {
    const respond = vi.fn();
    const handler = expectDefined(
      wizardHandlers[method],
      `wizardHandlers[${method}] test invariant`,
    );

    await handler({
      req: { type: "req", id: "wizard-missing", method, params },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: { wizardSessions: new Map() } as never,
    } as GatewayRequestHandlerOptions);

    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "INVALID_REQUEST",
      message: "wizard not found",
      details: { code: "WIZARD_NOT_FOUND" },
    });
  });
});

describe("hosted wizard runtime isolation", () => {
  it.each([false, true])(
    "wizard.start keeps plugin resources separate from Gateway boot until the runner settles (cancel=%s)",
    async (cancel) => {
      await using bootCache = createPluginCache({ kind: "process" });
      const metadataSnapshot = createPluginMetadataSnapshotFixture();
      bindPluginMetadataSnapshotCache(metadataSnapshot, bootCache);
      const pluginRegistry = createEmptyPluginRegistry();
      const bootInstance = new PluginInstance("gateway-boot");
      bootCache.instances.add(bootInstance);
      const readBoot = bootInstance.wrap(() => "gateway available");
      const wizardInstance = new PluginInstance("hosted-wizard");
      const events: string[] = [];
      wizardInstance.lifecycle.onDispose(() => {
        events.push("wizard disposed");
      });
      const readWizard = wizardInstance.wrap(() => "post-write complete");
      const finishPostWrite = createDeferred();
      const observed = createDeferred<{
        cache: PluginCache;
        metadata: ReturnType<typeof getCurrentPluginMetadataSnapshot>;
        registry: ReturnType<typeof getPluginRuntimeGenerationRegistry>;
      }>();
      const tracker = createWizardSessionTracker();
      const runner = async (_opts: unknown, _runtime: RuntimeEnv, prompter: WizardPrompter) => {
        const cache = getPluginCache();
        cache.instances.add(wizardInstance);
        observed.resolve({
          cache,
          metadata: getCurrentPluginMetadataSnapshot(),
          registry: getPluginRuntimeGenerationRegistry(),
        });
        prompter.progress("Finishing channel setup");
        await finishPostWrite.promise;
        events.push(readWizard());
      };
      const context = { ...tracker, channelWizardRunner: runner };

      try {
        const start = await withPluginRuntimeGenerationScope(
          { metadataSnapshot, pluginRegistry },
          async () => {
            const result = await invokeWizard("wizard.start", { flow: "channels" }, context);
            expect(getPluginCache()).toBe(bootCache);
            expect(getCurrentPluginMetadataSnapshot()).toBe(metadataSnapshot);
            expect(getPluginRuntimeGenerationRegistry()).toBe(pluginRegistry);
            return result;
          },
        );
        expect(start).toMatchObject({ status: "running", done: false });
        const session = expectDefined(
          tracker.wizardSessions.get(String(start.sessionId)),
          "hosted wizard session",
        );
        const scope = await observed.promise;
        expect(scope.cache).not.toBe(bootCache);
        expect(scope.metadata).toBeUndefined();
        expect(scope.registry).toBeUndefined();

        if (cancel) {
          const respond = vi.fn();
          await expectDefined(
            wizardHandlers["wizard.cancel"],
            "wizard.cancel test invariant",
          )({ params: { sessionId: start.sessionId }, respond, context } as never);
          expect(readSuccessfulResponse(respond)).toMatchObject({ status: "cancelled" });
        }

        expect(events).toEqual([]);
        expect(readWizard()).toBe("post-write complete");
        finishPostWrite.resolve();
        await whenAdmittedWizardSessionSettled(session);
        expect(events).toEqual(["post-write complete", "wizard disposed"]);
        expect(() => readWizard()).toThrow("reloaded or disabled");
        expect(readBoot()).toBe("gateway available");
      } finally {
        finishPostWrite.resolve();
        await cancelWizardSessions(tracker.wizardSessions);
        await wizardInstance.dispose();
      }
    },
  );

  it.each([
    { exitCode: 0, status: "done" },
    { exitCode: 23, status: "error" },
  ] as const)(
    "contains wizard exit $exitCode without exiting the Gateway",
    async ({ exitCode, status }) => {
      const processExit = vi.spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`Gateway process exit ${code}`);
      });
      const tracker = createWizardSessionTracker();
      const runner = async (runtime: RuntimeEnv, prompter: WizardPrompter) => {
        await prompter.outro("wizard complete");
        runtime.exit(exitCode);
      };
      const context = {
        ...tracker,
        channelWizardRunner: async (
          _opts: unknown,
          runtime: RuntimeEnv,
          prompter: WizardPrompter,
        ) => runner(runtime, prompter),
      };

      try {
        const startRespond = vi.fn();
        await expectDefined(
          wizardHandlers["wizard.start"],
          "wizard.start test invariant",
        )({
          params: { flow: "channels" },
          respond: startRespond,
          context,
        } as never);
        expect(startRespond).toHaveBeenCalledOnce();
        const [, start] = startRespond.mock.calls[0] ?? [];
        expect(start).toMatchObject({ done: false, status: "running" });

        const nextRespond = vi.fn();
        await expectDefined(
          wizardHandlers["wizard.next"],
          "wizard.next test invariant",
        )({
          params: {
            sessionId: start.sessionId,
            answer: { stepId: start.step.id, value: null },
          },
          respond: nextRespond,
          context,
        } as never);
        expect(nextRespond).toHaveBeenCalledOnce();
        const [, result] = nextRespond.mock.calls[0] ?? [];
        expect(result).toMatchObject({ done: true, status });
        if (exitCode !== 0) {
          expect(result.error).toContain(String(exitCode));
        }
        expect(processExit).not.toHaveBeenCalled();
      } finally {
        processExit.mockRestore();
      }
    },
  );
});

describe("wizard setup ownership", () => {
  it("rejects a locking wizard while structured setup owns admission, then permits it", async () => {
    const structuredStarted = createDeferred();
    const releaseStructured = createDeferred();
    const structured = runExclusiveSystemAgentSetupActivation(async () => {
      structuredStarted.resolve();
      await releaseStructured.promise;
    });
    await structuredStarted.promise;
    const tracker = createWizardSessionTracker();
    const runner = vi.fn(async (prompter: WizardPrompter) => {
      await prompter.note("ready");
    });

    const blockedRespond = vi.fn();
    await admitLockingWizard(tracker, runner, blockedRespond);
    try {
      expect(blockedRespond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "UNAVAILABLE", details: { code: "SETUP_ADMISSION_BUSY" } }),
      );
      expect(runner).not.toHaveBeenCalled();
    } finally {
      releaseStructured.resolve();
      await structured;
    }

    const admittedRespond = vi.fn();
    await admitLockingWizard(tracker, runner, admittedRespond);
    expect(admittedRespond.mock.calls[0]?.[1]).toMatchObject({ status: "running" });
    const session = expectDefined(
      [...tracker.wizardSessions.values()][0],
      "admitted wizard session",
    );
    session.cancel();
    await whenAdmittedWizardSessionSettled(session);
  });

  it("keeps a second locking wizard out until the first settles", async () => {
    const runnerSettled = createDeferred();
    const tracker = createWizardSessionTracker();
    const runner = async (prompter: WizardPrompter) => {
      prompter.progress("working");
      await runnerSettled.promise;
    };
    const startRespond = vi.fn();
    await admitLockingWizard(tracker, runner, startRespond);
    expect(startRespond.mock.calls[0]?.[1]).toMatchObject({ status: "running" });

    const secondRespond = vi.fn();
    const secondRunner = vi.fn(async () => {});
    await admitLockingWizard(tracker, secondRunner, secondRespond);
    try {
      expect(secondRespond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          retryable: true,
          details: { code: "SETUP_ADMISSION_BUSY" },
        }),
      );
      expect(secondRunner).not.toHaveBeenCalled();
    } finally {
      runnerSettled.resolve();
      const session = expectDefined(
        [...tracker.wizardSessions.values()][0],
        "active locking wizard session",
      );
      await whenAdmittedWizardSessionSettled(session);
    }
    const structuredTask = vi.fn(async () => "ok");
    await expect(runExclusiveSystemAgentSetupActivation(structuredTask)).resolves.toBe("ok");
    expect(structuredTask).toHaveBeenCalledOnce();
  });

  it("retains gateway work admission between requests until the wizard settles", async () => {
    resetGatewayWorkAdmission();
    const runnerSettled = createDeferred();
    const tracker = createWizardSessionTracker();
    const context = {
      ...tracker,
      channelWizardRunner: async (
        _opts: unknown,
        _runtime: RuntimeEnv,
        prompter: WizardPrompter,
      ) => {
        prompter.progress("working");
        await runnerSettled.promise;
      },
    };

    try {
      await runWithGatewayIndependentRootWorkAdmission(async () => {
        const respond = vi.fn();
        await expectDefined(
          wizardHandlers["wizard.start"],
          "wizard.start test invariant",
        )({ params: { flow: "channels" }, respond, context } as never);
        expect(respond.mock.calls[0]?.[1]).toMatchObject({ status: "running" });
      });

      expect(getActiveGatewayRootWorkCount()).toBe(1);
      runnerSettled.resolve();
      await vi.waitFor(() => {
        expect(getActiveGatewayRootWorkCount()).toBe(0);
      });
    } finally {
      runnerSettled.resolve();
      resetGatewayWorkAdmission();
    }
  });

  it("cleans up detached wizard owners when setup lock release fails", async () => {
    resetGatewayWorkAdmission();
    const runnerSettled = createDeferred();
    const tracker = createWizardSessionTracker();
    const runner = async (prompter: WizardPrompter) => {
      prompter.progress("working");
      await runnerSettled.promise;
    };
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    let lockPath: string | undefined;

    try {
      let sessionId = "";
      await runWithGatewayIndependentRootWorkAdmission(async () => {
        const respond = vi.fn();
        await admitLockingWizard(tracker, runner, respond);
        sessionId = String(respond.mock.calls[0]?.[1]?.sessionId ?? "");
      });
      expect(sessionId).not.toBe("");
      expect(getActiveGatewayRootWorkCount()).toBe(1);

      const cancelRespond = vi.fn();
      await expectDefined(
        wizardHandlers["wizard.cancel"],
        "wizard.cancel test invariant",
      )({ params: { sessionId }, respond: cancelRespond, context: tracker } as never);
      expect(cancelRespond.mock.calls[0]?.[1]).toMatchObject({ status: "cancelled" });

      const releaseError = new Error("setup lock release failed");
      __setFsSafeTestHooksForTest({
        beforeSidecarLockSnapshotOpen: (candidate) => {
          lockPath = candidate;
          throw releaseError;
        },
      });
      runnerSettled.resolve();
      const session = expectDefined(
        tracker.wizardSessions.get(sessionId),
        "cancelled setup session",
      );
      await expect(whenAdmittedWizardSessionSettled(session)).rejects.toBe(releaseError);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      expect.soft(unhandledRejections).toEqual([]);
      expect.soft(getActiveGatewayRootWorkCount()).toBe(0);
      expect.soft(tracker.wizardSessions.has(sessionId)).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      __setFsSafeTestHooksForTest(undefined);
      runnerSettled.resolve();
      resetGatewayWorkAdmission();
      if (lockPath) {
        await fs.rm(lockPath, { force: true });
      }
    }
  });

  it("blocks a replacement wizard until the cancelled runner settles", async () => {
    const runnerSettled = createDeferred();
    const tracker = createWizardSessionTracker();
    const context = {
      ...tracker,
      channelWizardRunner: async (
        _opts: unknown,
        _runtime: RuntimeEnv,
        prompter: WizardPrompter,
      ) => {
        prompter.progress("working");
        await runnerSettled.promise;
      },
    };

    const startRespond = vi.fn();
    await expectDefined(
      wizardHandlers["wizard.start"],
      "wizard.start test invariant",
    )({
      params: { flow: "channels" },
      respond: startRespond,
      context,
    } as never);
    const [, start] = startRespond.mock.calls[0] ?? [];
    expect(start).toMatchObject({ status: "running" });

    const cancelRespond = vi.fn();
    await expectDefined(
      wizardHandlers["wizard.cancel"],
      "wizard.cancel test invariant",
    )({
      params: { sessionId: start.sessionId },
      respond: cancelRespond,
      context,
    } as never);
    expect(cancelRespond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ status: "cancelled" }),
      undefined,
    );

    const blockedRespond = vi.fn();
    await expectDefined(
      wizardHandlers["wizard.start"],
      "wizard.start test invariant",
    )({
      params: { flow: "channels" },
      respond: blockedRespond,
      context,
    } as never);
    try {
      expect(blockedRespond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "UNAVAILABLE", details: { code: "SETUP_ADMISSION_BUSY" } }),
      );
    } finally {
      runnerSettled.resolve();
      await vi.waitFor(() => {
        expect(tracker.wizardSessions.has(start.sessionId)).toBe(false);
      });
    }

    const replacementRespond = vi.fn();
    await expectDefined(
      wizardHandlers["wizard.start"],
      "wizard.start test invariant",
    )({
      params: { flow: "channels" },
      respond: replacementRespond,
      context,
    } as never);
    expect(replacementRespond.mock.calls[0]?.[1]).toMatchObject({ status: "running" });

    await cancelWizardSessions(tracker.wizardSessions);
  });

  it.each([
    ["wizard.status", "done"],
    ["wizard.status", "error"],
    ["wizard.next", "done"],
    ["wizard.next", "error"],
  ] as const)("settles setup admission before %s returns %s", async (method, terminal) => {
    const runnerSettled = createDeferred();
    const releaseSetupTargetLock = createDeferred();
    const setupTargetLockReleaseReached = createDeferred();
    setupTargetLock.beforeRelease = releaseSetupTargetLock.promise;
    setupTargetLock.releaseReached = setupTargetLockReleaseReached.resolve;
    const tracker = createWizardSessionTracker();
    const runner = async (prompter: WizardPrompter) => {
      prompter.progress("working");
      await runnerSettled.promise;
      if (terminal === "error") {
        throw new Error("Provider rejected sign-in");
      }
    };
    let admittedSession: import("../../wizard/session.js").WizardSession | undefined;

    try {
      const startRespond = vi.fn();
      await admitLockingWizard(tracker, runner, startRespond);
      const [, start] = startRespond.mock.calls[0] ?? [];
      expect(start).toMatchObject({ status: "running" });
      admittedSession = expectDefined(
        tracker.wizardSessions.get(start.sessionId),
        "admitted wizard session",
      );

      runnerSettled.resolve();
      await setupTargetLockReleaseReached.promise;
      expect(admittedSession.getStatus()).toBe(terminal);
      await expect(runExclusiveSystemAgentSetupActivation(async () => undefined)).rejects.toThrow(
        "setup is already in progress",
      );

      const replacementRespond = vi.fn();
      let replacementStart: Promise<void> | undefined;
      const statusRespond = vi.fn(() => {
        replacementStart = admitLockingWizard(
          tracker,
          async (prompter) => {
            await prompter.note("replacement ready");
          },
          replacementRespond,
        );
      });
      const statusTask = Promise.resolve(
        expectDefined(
          wizardHandlers[method],
          `${method} test invariant`,
        )({
          params: { sessionId: start.sessionId },
          respond: statusRespond,
          context: tracker,
        } as never),
      );

      await Promise.resolve();
      expect(statusRespond).not.toHaveBeenCalled();
      releaseSetupTargetLock.resolve();
      await statusTask;
      await vi.waitFor(() => expect(replacementStart).toBeDefined());
      await replacementStart;

      expect(statusRespond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ status: terminal }),
        undefined,
      );
      expect(replacementRespond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ status: "running" }),
        undefined,
      );
    } finally {
      runnerSettled.resolve();
      releaseSetupTargetLock.resolve();
      if (admittedSession) {
        await whenAdmittedWizardSessionSettled(admittedSession);
      }
      await cancelWizardSessions(tracker.wizardSessions);
      setupTargetLock.beforeRelease = undefined;
      setupTargetLock.releaseReached = undefined;
    }
  });

  it.each([{}, { flow: "setup" }])("refuses retired guided setup: %j", async (params) => {
    const channelWizardRunner = vi.fn();
    const context = createWizardContext(channelWizardRunner);
    const respond = vi.fn();

    await expectDefined(
      wizardHandlers["wizard.start"],
      "wizard.start test invariant",
    )({
      params,
      respond,
      context,
    } as never);

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(channelWizardRunner).not.toHaveBeenCalled();
    expect(context.wizardSessions.size).toBe(0);
  });
});

describe("wizard step serialization", () => {
  it("strips a sensitive initial value from wizard.start", async () => {
    const context = createWizardContext(async (_opts, _runtime, prompter) => {
      await prompter.text({
        message: "Bot token",
        sensitive: true,
        initialValue: "123456:REAL-SECRET",
      });
    });
    const result = await invokeWizard("wizard.start", { flow: "channels" }, context);
    expect(result.step).toMatchObject({ sensitive: true });
    expect(result.step).not.toHaveProperty("initialValue");
    await cancelWizardSessions(context.wizardSessions);
  });

  it("keeps a plain default but strips the next sensitive one from wizard.next", async () => {
    const context = createWizardContext(async (_opts, _runtime, prompter) => {
      await prompter.text({
        message: "Display name",
        initialValue: "OpenClaw",
      });
      await prompter.text({
        message: "Bot token",
        sensitive: true,
        initialValue: "123456:REAL-SECRET",
      });
    });
    const startResult = await invokeWizard("wizard.start", { flow: "channels" }, context);
    expect(startResult.step).toMatchObject({ initialValue: "OpenClaw" });
    const sessionId = startResult.sessionId;
    expect(typeof sessionId).toBe("string");

    const params = {
      sessionId,
      answer: {
        stepId: (startResult.step as { id: string }).id,
        value: "Renamed",
      },
    };
    const nextResult = await invokeWizard("wizard.next", params, context);
    expect(nextResult.step).toMatchObject({ sensitive: true });
    expect(nextResult.step).not.toHaveProperty("initialValue");
    await cancelWizardSessions(context.wizardSessions);
  });
});
