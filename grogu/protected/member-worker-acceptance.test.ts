import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as yieldControl } from "node:timers/promises";
import { ProtectedError } from "./errors.js";
import { createProtectedScriptBroker, type ScriptInvocation } from "./member-scripts.js";
import {
  MemberWorkerAcceptanceFailure,
  createProtectedMemberWorkerAcceptance,
  memberWorkerAcceptanceControlMs,
  runMemberWorkerAcceptance,
  type MemberWorkerAcceptanceEvidence,
} from "./member-worker-acceptance.js";
import type { MemberWorkerControl, MemberWorkerRequest } from "./member-worker-contract.js";

const epoch = 1_700_000_000_000;
const bootId = "8f68ae71-c4e9-4a36-9b22-f716e1d37d01";
type ProbeData = { nonce: string; timeNs: string; monotonicNs: string; kernelBootId: string };

// External guest receipts only. This suite exercises the real broker/runner, not elapsed VM proof.
async function fixture(
  t: TestContext,
  options: {
    probe?: (value: ProbeData, sequence: number) => unknown;
    expiryError?: string;
    cleanupError?: string;
    retain?: (value: MemberWorkerAcceptanceEvidence) => Promise<void>;
    revalidate?: () => Promise<void>;
    revokeOnRetain?: boolean;
    restricted?: boolean;
    readinessError?: string;
    readinessThrow?: unknown;
    readinessGate?: Promise<void>;
    readinessEntered?: () => void;
    loadBrowserModule?: () => Promise<Uint8Array>;
    assertCurrent?: () => void;
    runtimeFailure?: {
      language: "bash" | "node" | "python";
      kind: "execution" | "output" | "file";
      cleanup?: boolean;
    };
    runtimeGate?: Promise<void>;
    runtimeEntered?: () => void;
  } = {},
) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: epoch });
  let monotonic = 0n;
  t.mock.method(process.hrtime, "bigint", () => monotonic);
  const calls: { op: string; at: number; workspaceId?: string; language?: string }[] = [];
  const workspaces = new Map<
    string,
    {
      source: string;
      sourcePath: string;
      output: string;
      resultFile?: string;
      exitCode: number;
      cleanupFailure?: boolean;
      closed: boolean;
    }
  >();
  const errors: unknown[] = [];
  const reports: MemberWorkerAcceptanceEvidence[] = [];
  let sequence = 0;
  let expired = false;
  let notifyIdle!: () => void;
  const inactive = new Promise<void>((resolve) => {
    notifyIdle = resolve;
  });
  const controller = new AbortController();
  const invocation: ScriptInvocation = {
    memberId: "acceptance-member",
    sessionId: "acceptance-session",
    runId: "acceptance-run",
    signal: controller.signal,
    assertCurrent() {
      controller.signal.throwIfAborted();
    },
    async revalidate() {
      controller.signal.throwIfAborted();
      await options.revalidate?.();
      controller.signal.throwIfAborted();
    },
    inputs: [],
  };
  const control: MemberWorkerControl = {
    async exchange(request: MemberWorkerRequest, current) {
      current();
      const workspaceId = "workspaceId" in request ? request.workspaceId : undefined;
      calls.push({
        op: request.op,
        at: Date.now(),
        workspaceId,
        ...("language" in request ? { language: request.language } : {}),
      });
      const envelope = {
        version: request.version,
        requestId: request.requestId,
        op: request.op,
        ...(workspaceId ? { workspaceId } : {}),
        ...("jobId" in request ? { jobId: request.jobId } : {}),
        ...(request.op === "network.exchange"
          ? { channelId: request.channelId, networkVersion: request.networkVersion }
          : {}),
      };
      if (request.op === "readiness") {
        options.readinessEntered?.();
        await options.readinessGate;
        if (options.readinessThrow !== undefined) {
          throw options.readinessThrow;
        }
        if (options.readinessError) {
          return { ...envelope, error: options.readinessError };
        }
        return { ...envelope, ready: true };
      }
      if (request.op === "workspace.open") {
        workspaces.set(request.workspaceId, {
          source: "",
          sourcePath: "",
          output: "",
          exitCode: 0,
          closed: false,
        });
        return { ...envelope, opened: true };
      }
      assert.ok(workspaceId);
      const workspace = workspaces.get(workspaceId);
      assert.ok(workspace);
      if (request.op === "workspace.close") {
        if (
          workspace.cleanupFailure ||
          (options.cleanupError && workspace.sourcePath === "installed_acceptance.py")
        ) {
          return { ...envelope, error: options.cleanupError ?? "not-found" };
        }
        workspace.closed = true;
        return { ...envelope, closing: true, settled: true };
      }
      if (request.op === "workspace.write") {
        const data = Buffer.from(request.data, "base64");
        workspace.sourcePath = request.path;
        workspace.source += data.toString("utf8");
        return {
          ...envelope,
          nextOffset: request.offset + data.length,
          complete: request.offset + data.length === request.totalBytes,
        };
      }
      if (request.op === "workspace.execute") {
        if (request.path !== "installed_acceptance.py") {
          assert.ok(["bash", "node", "python"].includes(request.language));
          const output =
            request.language === "bash"
              ? "bash:42\n"
              : request.language === "node"
                ? "node:42\n"
                : "python-packages:38\n";
          const failure =
            options.runtimeFailure?.language === request.language
              ? options.runtimeFailure
              : undefined;
          workspace.output = failure?.kind === "output" ? "wrong result\n" : output;
          workspace.resultFile = failure?.kind === "file" ? "wrong file\n" : output;
          workspace.exitCode = failure?.kind === "execution" ? 1 : 0;
          workspace.cleanupFailure = failure?.cleanup;
          return { ...envelope, accepted: true };
        }
        assert.equal(request.language, "python");
        const nonceLine = workspace.source.split("\n").find((line) => line.startsWith("nonce = "));
        assert.ok(nonceLine);
        const nonce: unknown = JSON.parse(nonceLine.slice(8));
        assert.ok(typeof nonce === "string");
        const value: ProbeData = {
          nonce,
          timeNs: (BigInt(Date.now()) * 1_000_000n + 500_000n).toString(),
          monotonicNs: (123_000_000_000n + monotonic).toString(),
          kernelBootId: bootId,
        };
        sequence += 1;
        workspace.output = `${JSON.stringify(options.probe?.(value, sequence) ?? value)}\n`;
        return { ...envelope, accepted: true };
      }
      if (request.op === "network.exchange") {
        // A completed guest Job has already closed its channel. The real broker polls settlement.
        return { ...envelope, error: "not-ready" };
      }
      if (request.op === "workspace.status") {
        return {
          ...envelope,
          state: "exited",
          settled: true,
          executionSettled: true,
          workspaceClosed: false,
          exitCode: workspace.exitCode,
          textBytes: Buffer.byteLength(workspace.output),
          textTruncated: false,
        };
      }
      if (request.op === "workspace.output" || request.op === "workspace.read") {
        if (
          request.op === "workspace.read" &&
          request.path === "runtime-result.txt" &&
          workspace.sourcePath === "runtime-node.mjs"
        ) {
          options.runtimeEntered?.();
          await options.runtimeGate;
        }
        if (
          request.op === "workspace.read" &&
          workspace.sourcePath === "installed_acceptance.py" &&
          expired &&
          sequence === 1
        ) {
          return { ...envelope, error: options.expiryError ?? "not-found" };
        }
        const bytes = Buffer.from(
          request.op === "workspace.output"
            ? workspace.output
            : request.path === "runtime-result.txt"
              ? (workspace.resultFile ?? "")
              : workspace.source,
        );
        const data = bytes.subarray(request.offset, request.offset + request.limit);
        if (request.op === "workspace.read" && workspace.sourcePath === "installed_acceptance.py") {
          notifyIdle();
        }
        return {
          ...envelope,
          data: data.toString("base64"),
          totalBytes: bytes.length,
          eof: request.offset + data.length === bytes.length,
        };
      }
      throw new Error(`Unexpected fixture operation: ${request.op}`);
    },
  };
  const broker = createProtectedScriptBroker({
    control,
    enabled: !options.restricted,
    loadBrowserModule: options.loadBrowserModule,
    onCleanupError: (error) => errors.push(error),
  });
  assert.equal((await broker.start()).available, !options.restricted);
  const owner = createProtectedMemberWorkerAcceptance({
    broker,
    assertCurrent() {
      controller.signal.throwIfAborted();
      options.assertCurrent?.();
    },
  });
  const result = options.restricted
    ? owner.run(controller.signal).then((value) => value.evidence)
    : runMemberWorkerAcceptance({
        broker,
        invocation,
        async retainEvidence(value) {
          reports.push(value);
          if (options.revokeOnRetain) {
            controller.abort();
          }
          await options.retain?.(value);
        },
      });
  // Observe failures immediately even while a test waits at an explicit guest boundary.
  const observed = result.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  return {
    calls,
    errors,
    reports,
    workspaces,
    controller,
    broker,
    invocation,
    owner,
    observed,
    async idle() {
      await Promise.race([
        inactive,
        observed.then((observation) => {
          const failure =
            "error" in observation && observation.error instanceof MemberWorkerAcceptanceFailure
              ? JSON.stringify(observation.error.evidence)
              : "completed before the inactive-workspace boundary";
          throw new Error(`${failure}; operations: ${calls.map((call) => call.op).join(", ")}`);
        }),
      ]);
      await yieldControl();
    },
    advance(milliseconds: number, elapsedNs = BigInt(milliseconds) * 1_000_000n) {
      expired = true;
      monotonic += elapsedNs;
      t.mock.timers.tick(milliseconds);
    },
  };
}

test("service-held test readiness never publishes member bindings and retains a private receipt", async (t) => {
  const f = await fixture(t, { restricted: true });
  await f.idle();
  assert.deepEqual(
    f.calls.filter((call) => call.op === "workspace.execute").map((call) => call.language),
    ["bash", "node", "python", "python"],
  );
  assert.deepEqual(f.broker.availability(), { available: false, reason: "disabled" });
  assert.throws(() => f.broker.openSession(f.invocation), /unavailable/u);
  assert.throws(() => f.owner.run(new AbortController().signal), /unavailable/u);
  assert.equal(f.owner.currentResult(), undefined);
  f.advance(601_000);
  const result = await f.observed;
  assert.ok("value" in result);
  assert.equal(result.value.outcome, "passed");
  assert.equal(result.value.cleanup, "confirmed");
  assert.equal(result.value.scopesRetired, true);
  const receipt = f.owner.currentResult();
  assert.equal(receipt?.ownership, "operator-synthetic");
  assert.equal(receipt?.scope, "ordinary-runtime-clock-idle-expiry");
  assert.deepEqual(receipt?.evidence.runtimeChecks, ["bash", "node", "python-packages"]);
  assert.deepEqual(
    f.calls.filter((call) => call.op === "workspace.execute").map((call) => call.language),
    ["bash", "node", "python", "python", "python"],
  );
  assert.equal(receipt?.evidence.retention, "confirmed");
  assert.equal(receipt?.evidence.admissionFailure, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 8192);
  assert.throws(() => f.broker.openSession(f.invocation), /unavailable/u);
  assert.ok([...f.workspaces.values()].every((workspace) => workspace.closed));
  await f.owner.shutdown();
  assert.equal(f.owner.currentResult(), undefined);
  await f.broker.shutdown();
});

for (const [language, kind, reason, cleanup] of [
  ["bash", "execution", "program-settlement", false],
  ["node", "output", "runtime-output", false],
  ["python", "file", "runtime-file", true],
] as const) {
  test(`ordinary ${language} ${kind} failure cannot qualify clock/idle acceptance`, async (t) => {
    const f = await fixture(t, {
      restricted: true,
      runtimeFailure: { language, kind, cleanup },
    });
    const result = await f.observed;
    assert.ok("value" in result);
    assert.equal(result.value.outcome, "failed");
    assert.equal(result.value.failure, reason);
    if (kind === "execution") {
      assert.deepEqual(result.value.settlementFailure, {
        failedChecks: ["exitCode"],
        status: {
          state: "exited",
          settled: true,
          executionSettled: true,
          workspaceClosed: false,
          exitCode: 1,
          textBytes: 8,
          textTruncated: false,
        },
      });
    } else {
      assert.equal(result.value.settlementFailure, undefined);
    }
    assert.equal(result.value.idleElapsedNs, undefined);
    assert.equal(result.value.cleanup, cleanup ? "unconfirmed" : "confirmed");
    assert.equal(
      result.value.failedStageBeforeRetirement,
      cleanup ? "runtime-python-packages" : undefined,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(f.owner.currentResult())) < 8192);
    assert.equal(f.broker.availability().available, false);
    if (cleanup) {
      await assert.rejects(f.owner.shutdown(), /cleanup/u);
      await assert.rejects(f.broker.shutdown(), /cleanup/u);
    } else {
      await f.owner.shutdown();
      await f.broker.shutdown();
    }
  });
}

test("revocation during Node scratch read joins cleanup before any clock probe", async (t) => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const f = await fixture(t, {
    restricted: true,
    runtimeEntered: entered.resolve,
    runtimeGate: gate.promise,
  });
  await entered.promise;
  f.controller.abort();
  gate.resolve();
  const result = await f.observed;
  assert.ok("value" in result);
  assert.equal(result.value.outcome, "failed");
  assert.equal(result.value.failure, "aborted");
  assert.deepEqual(result.value.runtimeChecks, ["bash"]);
  assert.equal(result.value.cleanup, "confirmed");
  assert.ok([...f.workspaces.values()].every((workspace) => workspace.closed));
  assert.equal(
    [...f.workspaces.values()].some(
      (workspace) => workspace.sourcePath === "installed_acceptance.py",
    ),
    false,
  );
  await f.owner.shutdown();
  await f.broker.shutdown();
});

test("restricted test admission mints only held synthetic identities and refuses cross-run reuse", async (t) => {
  const f = await fixture(t);
  await f.idle();
  await assert.rejects(
    f.broker.admitTest({ signal: new AbortController().signal, assertCurrent() {} }),
    /unavailable/u,
  );
  f.controller.abort();
  await f.observed;
  let replacement = false;
  const broker = createProtectedScriptBroker({
    enabled: false,
    control: {
      async exchange(request, current) {
        current();
        assert.equal(request.op, "readiness");
        return replacement ? { ...request, error: "capacity" } : { ...request, ready: true };
      },
    },
    onCleanupError(error) {
      throw error;
    },
  });
  const admission = await broker.admitTest({
    signal: new AbortController().signal,
    assertCurrent() {},
  });
  assert.match(admission.invocation.memberId, /^operator-synthetic-/u);
  assert.notEqual(admission.invocation.runId, f.invocation.runId);
  assert.deepEqual(admission.invocation.inputs, []);
  assert.equal(admission.invocation.files, undefined);
  await assert.rejects(
    runMemberWorkerAcceptance({
      broker,
      admission,
      invocation: { ...admission.invocation, runId: "other-run" },
      retainEvidence: async () => {},
    }),
    (error: unknown) =>
      error instanceof MemberWorkerAcceptanceFailure && error.evidence.failure === "admission",
  );
  await admission.retire();
  assert.throws(() => admission.openSession(new AbortController().signal), /abort|unavailable/u);
  replacement = true;
  const replacementOwner = createProtectedMemberWorkerAcceptance({ broker, assertCurrent() {} });
  const result = await replacementOwner.run(new AbortController().signal);
  assert.equal(result.evidence.stage, "admission");
  assert.equal(result.evidence.cleanup, "not-opened");
  assert.deepEqual(result.evidence.admissionFailure, {
    phase: "native-readiness",
    code: "capacity",
  });
  await replacementOwner.shutdown();
  await broker.shutdown();
});

test("operator admission runs only the fixed boot-qualified stream and closes its workspace", async () => {
  for (const mode of ["unavailable", "out-of-order", "ready"] as const) {
    const operations: string[] = [];
    let workspace: string | undefined;
    let job: string | undefined;
    const broker = createProtectedScriptBroker({
      enabled: false,
      control: {
        async supportsOrchestrationProof(current) {
          current();
          return mode !== "unavailable";
        },
        async exchange(request, current) {
          current();
          const { op } = request;
          operations.push(op);
          if (op === "readiness") {
            return { ...request, ready: true };
          }
          if (op === "workspace.open") {
            workspace = request.workspaceId;
            const { memberKey: _memberKey, ...binding } = request;
            return { ...binding, opened: true };
          }
          assert.ok("workspaceId" in request);
          assert.equal(request.workspaceId, workspace);
          if (op === "orchestration.start") {
            job = request.jobId;
            return { ...request, accepted: true };
          }
          if (op === "orchestration.exchange") {
            assert.equal(request.jobId, job);
            const { afterSequence, ...binding } = request;
            if (afterSequence === 0) {
              return {
                ...binding,
                event: { sequence: mode === "out-of-order" ? 2 : 1, text: "Worker " },
              };
            }
            if (afterSequence === 1) {
              return { ...binding, event: { sequence: 2, text: "complete." } };
            }
            assert.equal(afterSequence, 2);
            return { ...binding, complete: true };
          }
          assert.equal(op, "workspace.close");
          return { ...request, closing: true, settled: true };
        },
      },
      onCleanupError(error) {
        throw error;
      },
    });
    const signal = new AbortController().signal;
    const admission = await broker.admitTest({ signal, assertCurrent() {} });
    try {
      if (mode === "out-of-order") {
        await assert.rejects(admission.runOrchestrationProof(signal), /invalid-request/u);
      } else {
        assert.deepEqual(
          await admission.runOrchestrationProof(signal),
          mode === "ready" ? { outcome: "passed", events: 2 } : { outcome: "unavailable" },
        );
      }
      assert.deepEqual(operations, [
        "readiness",
        ...(mode === "unavailable"
          ? []
          : [
              "workspace.open",
              "orchestration.start",
              "orchestration.exchange",
              ...(mode === "ready" ? ["orchestration.exchange", "orchestration.exchange"] : []),
              "workspace.close",
            ]),
      ]);
    } finally {
      await admission.retire();
      await broker.shutdown();
    }
  }
});

test("service drain or shutdown cancels the held idle test and permanently closes admission", async (t) => {
  const f = await fixture(t, { restricted: true });
  await f.idle();
  f.owner.beginClose();
  assert.throws(() => f.owner.run(new AbortController().signal), /unavailable/u);
  const result = await f.observed;
  assert.ok("value" in result);
  assert.equal(result.value.outcome, "failed");
  assert.equal(result.value.cleanup, "confirmed");
  assert.ok([...f.workspaces.values()].every((workspace) => workspace.closed));
  assert.equal(f.owner.currentResult()?.evidence.outcome, "failed");
  await f.owner.shutdown();
  assert.equal(f.owner.currentResult(), undefined);
  await f.broker.shutdown();
});

test("service authority revoked during native readiness cannot mint a usable invocation", async (t) => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const f = await fixture(t, {
    restricted: true,
    readinessGate: gate.promise,
    readinessEntered: entered.resolve,
  });
  await entered.promise;
  f.controller.abort();
  gate.resolve();
  const result = await f.observed;
  assert.ok("value" in result);
  assert.equal(result.value.outcome, "failed");
  assert.equal(result.value.stage, "admission");
  assert.equal(result.value.cleanup, "not-opened");
  assert.deepEqual(result.value.admissionFailure, {
    phase: "native-readiness",
    code: "aborted",
  });
  assert.equal(f.workspaces.size, 0);
  assert.equal(f.broker.availability().available, false);
  await f.owner.shutdown();
  await f.broker.shutdown();
});

for (const cleanupError of [undefined, "not-found"] as const) {
  test(`restricted cancellation retains ${cleanupError ? "unconfirmed" : "confirmed"} cleanup`, async (t) => {
    const f = await fixture(t, { restricted: true, cleanupError });
    await f.idle();
    f.controller.abort();
    const result = await f.observed;
    assert.ok("value" in result);
    assert.equal(result.value.outcome, "failed");
    assert.equal(result.value.cleanup, cleanupError ? "unconfirmed" : "confirmed");
    assert.equal(result.value.failure, "aborted");
    assert.equal(f.broker.availability().available, false);
    if (cleanupError) {
      await assert.rejects(f.owner.shutdown(), /cleanup/u);
      await assert.rejects(f.broker.shutdown(), /cleanup/u);
    } else {
      await f.owner.shutdown();
      await f.broker.shutdown();
    }
  });
}

test("unavailable native readiness returns bounded failed operator evidence without workspace admission", async (t) => {
  const entered = Promise.withResolvers<void>();
  const f = await fixture(t, {
    restricted: true,
    readinessError: "not-ready",
    readinessEntered: () => entered.resolve(),
  });
  await entered.promise;
  await yieldControl();
  f.advance(120_000);
  const result = await f.observed;
  assert.ok("value" in result);
  assert.equal(result.value.outcome, "failed");
  assert.equal(result.value.failure, "admission-failed");
  assert.deepEqual(result.value.admissionFailure, {
    phase: "native-readiness",
    code: "unknown",
  });
  assert.equal(f.workspaces.size, 0);
  assert.equal(f.broker.availability().available, false);
  assert.ok(Buffer.byteLength(JSON.stringify(f.owner.currentResult())) < 8192);
  await f.owner.shutdown();
  await f.broker.shutdown();
});

for (const [name, options, expected] of [
  [
    "typed transport refusal",
    {
      readinessThrow: new ProtectedError(
        503,
        "script_transport_unavailable",
        "private transport detail",
      ),
    },
    { phase: "native-readiness", code: "script_transport_unavailable" },
  ],
  [
    "matched worker capacity refusal",
    { readinessError: "capacity" },
    { phase: "native-readiness", code: "capacity" },
  ],
  [
    "invalid worker error envelope",
    { readinessError: "unrecognized-private-detail" },
    { phase: "native-readiness", code: "unknown" },
  ],
  [
    "unknown error with a misleading code",
    {
      readinessThrow: Object.assign(new Error("private secret /private/member/path"), {
        code: "script_browser_unavailable",
      }),
    },
    { phase: "native-readiness", code: "unknown" },
  ],
  [
    "browser module validation",
    { loadBrowserModule: async () => new Uint8Array([1]) },
    { phase: "browser-module", code: "script_browser_unavailable" },
  ],
] as const) {
  test(`private admission classifies ${name} without retaining error details`, async (t) => {
    const f = await fixture(t, { restricted: true, ...options });
    const result = await f.observed;
    assert.ok("value" in result);
    assert.equal(result.value.failure, "admission-failed");
    assert.equal(result.value.outcome, "failed");
    assert.equal(result.value.stage, "admission");
    assert.equal(result.value.cleanup, "not-opened");
    assert.equal(result.value.retention, "confirmed");
    assert.deepEqual(result.value.runtimeChecks, []);
    assert.deepEqual(result.value.admissionFailure, expected);
    assert.equal(f.workspaces.size, 0);
    const receipt = JSON.stringify(f.owner.currentResult());
    assert.doesNotMatch(
      receipt,
      /private secret|private transport detail|unrecognized-private-detail|\/private/u,
    );
    assert.ok(Buffer.byteLength(receipt) < 8192);
    await f.owner.shutdown();
    await f.broker.shutdown();
  });
}

test("private admission distinguishes lost current authority from a worker failure", async (t) => {
  let revoked = false;
  const f = await fixture(t, {
    restricted: true,
    readinessEntered() {
      revoked = true;
    },
    assertCurrent() {
      if (revoked) {
        revoked = false;
        throw new Error("private state owner detail");
      }
    },
  });
  const result = await f.observed;
  assert.ok("value" in result);
  assert.equal(result.value.failure, "admission-failed");
  assert.deepEqual(result.value.admissionFailure, {
    phase: "current-authority",
    code: "authority-lost",
  });
  assert.doesNotMatch(JSON.stringify(f.owner.currentResult()), /private state owner detail/u);
  assert.equal(f.workspaces.size, 0);
  await f.owner.shutdown();
  await f.broker.shutdown();
});

test("missing private worker transport stays a failed broker admission", async () => {
  const broker = createProtectedScriptBroker({ enabled: false, onCleanupError() {} });
  const owner = createProtectedMemberWorkerAcceptance({ broker, assertCurrent() {} });
  const result = await owner.run(new AbortController().signal);
  assert.equal(result.evidence.failure, "admission-failed");
  assert.equal(result.evidence.cleanup, "not-opened");
  assert.deepEqual(result.evidence.admissionFailure, {
    phase: "broker-admission",
    code: "script_unavailable",
  });
  await owner.shutdown();
  await broker.shutdown();
});

test("requires traffic-free elapsed idle, bound expiry, same resident guest, and owned retirement", async (t) => {
  const f = await fixture(t);
  await f.idle();
  const beforeWait = f.calls.length;
  f.advance(600_000);
  await yieldControl();
  assert.equal(f.calls.length, beforeWait);
  f.advance(1000);
  const result = await f.observed;
  assert.ok("value" in result);
  assert.equal(result.value.outcome, "passed");
  assert.equal(result.value.idleElapsedNs, "601000000000");
  assert.equal(result.value.expired, true);
  assert.equal(result.value.cleanup, "confirmed");
  assert.equal(result.value.scopesRetired, true);
  assert.equal(result.value.retention, "confirmed");
  assert.equal(f.reports[0]?.retention, "pending");
  assert.equal(f.calls.filter((call) => call.op === "readiness").length, 1);
  assert.equal(f.workspaces.size, 5);
  assert.ok([...f.workspaces.values()].every((workspace) => workspace.closed));
  assert.deepEqual(f.errors, []);
});

test("a timer firing before real host monotonic601s cannot qualify expiry", async (t) => {
  const f = await fixture(t);
  await f.idle();
  f.advance(601_000, 600_999_999_999n);
  const result = await f.observed;
  assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
  assert.equal(result.error.evidence.failure, "idle-window");
  assert.equal(result.error.evidence.expired, false);
  assert.equal(result.error.evidence.cleanup, "confirmed");
});

test("not-found is not accepted as cleanup and a guest reboot is not idle-expiry evidence", async (t) => {
  const f = await fixture(t, {
    probe: (value, sequence) =>
      sequence === 2 ? { ...value, kernelBootId: "5c22dba9-7064-43b9-a7f6-563ced7b3c99" } : value,
  });
  await f.idle();
  f.advance(601_000);
  const result = await f.observed;
  assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
  assert.equal(result.error.evidence.failure, "guest-reboot-or-short-idle");
  assert.equal(result.error.evidence.cleanup, "confirmed");
  assert.equal(f.calls.filter((call) => call.op === "workspace.close").length, 5);
});

for (const [name, failure, probe] of [
  ["invalid format", "probe-format", () => []],
  ["invalid clock fields", "probe-fields", (value: ProbeData) => ({ ...value, timeNs: "0" })],
  ["stale clock", "probe-clock-before-window", (value: ProbeData) => ({ ...value, timeNs: "1" })],
  [
    "future clock",
    "probe-clock-after-window",
    (value: ProbeData) => ({ ...value, timeNs: "9223372036854775807" }),
  ],
  ["wrong nonce", "probe-nonce", (value: ProbeData) => ({ ...value, nonce: "unrelated" })],
] as const) {
  test(`refuses ${name} and retains failure without entering idle`, async (t) => {
    const f = await fixture(t, { probe });
    const result = await f.observed;
    assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
    assert.equal(result.error.evidence.failure, failure);
    assert.equal(result.error.evidence.before, undefined);
    assert.equal(result.error.evidence.idleElapsedNs, undefined);
    assert.equal(result.error.evidence.cleanup, "confirmed");
    assert.equal(f.reports[0]?.outcome, "failed");
  });
}

test("uncertain cleanup retains custody and is not retried by the runner", async (t) => {
  const f = await fixture(t, { expiryError: "internal-error", cleanupError: "not-found" });
  await f.idle();
  f.advance(601_000);
  const result = await f.observed;
  assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
  assert.equal(result.error.evidence.expired, false);
  assert.equal(result.error.evidence.cleanup, "unconfirmed");
  assert.equal(result.error.evidence.outcome, "failed");
  assert.equal(
    f.calls.filter(
      (call) =>
        call.op === "workspace.close" &&
        f.workspaces.get(call.workspaceId ?? "")?.sourcePath === "installed_acceptance.py",
    ).length,
    1,
  );
  assert.ok(
    [...f.workspaces.values()].some(
      (workspace) => workspace.sourcePath === "installed_acceptance.py" && !workspace.closed,
    ),
  );
});

test("cancellation joins one failed cleanup rather than replaying automatic close", async (t) => {
  const f = await fixture(t, { cleanupError: "not-found" });
  await f.idle();
  f.controller.abort();
  const result = await f.observed;
  assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
  assert.equal(result.error.evidence.failure, "aborted");
  assert.equal(result.error.evidence.cleanup, "unconfirmed");
  assert.equal(
    f.calls.filter(
      (call) =>
        call.op === "workspace.close" &&
        f.workspaces.get(call.workspaceId ?? "")?.sourcePath === "installed_acceptance.py",
    ).length,
    1,
  );
});

test("late evidence retention cannot produce a passing workflow receipt", async (t) => {
  let notify!: () => void;
  const entered = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = await fixture(t, {
    async retain() {
      notify();
      await pending;
    },
  });
  await f.idle();
  f.advance(601_000);
  await entered;
  await yieldControl();
  f.advance(5000);
  const result = await f.observed;
  assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
  assert.equal(result.error.evidence.retention, "unconfirmed");
  assert.equal(result.error.evidence.stage, "evidence-retention");
  finish();
  await yieldControl();
  assert.equal(f.reports[0]?.retention, "pending");
});

test("a stalled authority callback is bounded before any workspace admission", async (t) => {
  const f = await fixture(t, { revalidate: () => new Promise<void>(() => {}) });
  f.advance(memberWorkerAcceptanceControlMs);
  const result = await f.observed;
  assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
  assert.equal(result.error.evidence.failure, "aborted");
  assert.equal(result.error.evidence.cleanup, "not-opened");
  assert.equal(f.workspaces.size, 0);
});

test("authority revoked during retention cannot return a passing receipt", async (t) => {
  const f = await fixture(t, { revokeOnRetain: true });
  await f.idle();
  f.advance(601_000);
  const result = await f.observed;
  assert.ok("error" in result && result.error instanceof MemberWorkerAcceptanceFailure);
  assert.equal(result.error.evidence.stage, "final-authority");
  assert.equal(result.error.evidence.retention, "confirmed");
  assert.equal(result.error.evidence.cleanup, "confirmed");
});
