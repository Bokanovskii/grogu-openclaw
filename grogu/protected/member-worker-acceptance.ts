import { randomUUID } from "node:crypto";
import {
  racePromiseWithAbortSignal,
  raceWithTimeout,
  sleepWithAbort,
} from "../../packages/retry/src/index.js";
import { ProtectedError } from "./errors.js";
import type {
  ProtectedScriptBroker,
  ProtectedScriptSession,
  ProtectedScriptTestAdmission,
  ScriptInvocation,
} from "./member-scripts.js";
import {
  MEMBER_WORKER_ACCEPTANCE_OUTPUT_BYTES as outputBytes,
  MEMBER_WORKER_ORCHESTRATION_PROOF_MS,
  MemberWorkerAdmissionFailure,
  MemberWorkerFailure,
  memberWorkerAdmissionCode,
  type MemberWorkerAcceptanceSettlement,
  type MemberWorkerAdmissionCode,
} from "./member-worker-contract.js";

const idleMilliseconds = 601_000;
const probeMilliseconds = 90_000;
const expiryMilliseconds = 45_000;
const cleanupMilliseconds = 180_000;
const evidenceMilliseconds = 5_000;
const probePath = "installed_acceptance.py";
const idleNanoseconds = BigInt(idleMilliseconds) * 1_000_000n;
const runtimeResultPath = "runtime-result.txt";
const runtimePrograms = [
  {
    check: "bash",
    language: "bash",
    path: "runtime-bash.sh",
    source: [
      "set -eu",
      "value=$((6 * 7))",
      'printf "bash:%s\\n" "$value" > runtime-result.txt',
      "cat runtime-result.txt",
      "",
    ].join("\n"),
    expected: "bash:42\n",
  },
  {
    check: "node",
    language: "node",
    path: "runtime-node.mjs",
    source: [
      'import { readFile, writeFile } from "node:fs/promises";',
      "const value = [2, 3, 7].reduce((product, next) => product * next, 1);",
      'await writeFile("runtime-result.txt", `node:${value}\\n`, "utf8");',
      'const result = await readFile("runtime-result.txt", "utf8");',
      'if (result !== "node:42\\n") throw new Error("Node scratch round trip failed.");',
      "process.stdout.write(result);",
      "",
    ].join("\n"),
    expected: "node:42\n",
  },
  {
    check: "python-packages",
    language: "python",
    path: "runtime-packages.py",
    source: [
      "import numpy as np",
      "import pandas as pd",
      "from openpyxl import Workbook, load_workbook",
      "from PIL import Image",
      "squares = np.square(np.array([2, 3, 5], dtype=np.int64))",
      'frame = pd.DataFrame({"value": squares})',
      'total = int(frame["value"].sum())',
      'assert total == 38, "NumPy/pandas calculation failed"',
      "workbook = Workbook()",
      'workbook.active["A1"] = total',
      'workbook.save("runtime.xlsx")',
      "workbook.close()",
      'restored = load_workbook("runtime.xlsx", read_only=True, data_only=True)',
      'assert restored.active["A1"].value == 38, "Workbook round trip failed"',
      "restored.close()",
      'image = Image.new("RGB", (2, 2), (12, 34, 56))',
      'image.save("runtime.png")',
      "image.close()",
      'with Image.open("runtime.png") as restored_image:',
      '    assert restored_image.mode == "RGB" and restored_image.size == (2, 2)',
      "    assert restored_image.getpixel((1, 1)) == (12, 34, 56)",
      'with open("runtime-result.txt", "w", encoding="ascii") as result:',
      '    result.write("python-packages:38\\n")',
      'print("python-packages:38")',
      "",
    ].join("\n"),
    expected: "python-packages:38\n",
  },
] as const;
const runtimeMilliseconds = runtimePrograms.length * (probeMilliseconds + cleanupMilliseconds);
const orchestrationMilliseconds = MEMBER_WORKER_ORCHESTRATION_PROOF_MS + cleanupMilliseconds;
export const memberWorkerAcceptanceControlMs =
  runtimeMilliseconds +
  orchestrationMilliseconds +
  idleMilliseconds +
  2 * probeMilliseconds +
  3 * cleanupMilliseconds +
  expiryMilliseconds +
  20_000;

type Probe = {
  nonce: string;
  timeNs: string;
  monotonicNs: string;
  kernelBootId: string;
  hostStartNs: string;
  hostEndNs: string;
};

export type MemberWorkerAcceptanceEvidence = {
  version: 1;
  outcome: "passed" | "failed";
  stage: string;
  runtimeChecks: (typeof runtimePrograms)[number]["check"][];
  orchestrationProof?: Awaited<ReturnType<ProtectedScriptTestAdmission["runOrchestrationProof"]>>;
  before?: Probe;
  after?: Probe;
  idleElapsedNs?: string;
  expired: boolean;
  cleanup: "not-opened" | "confirmed" | "unconfirmed";
  scopesRetired: boolean;
  retention: "pending" | "confirmed" | "unconfirmed";
  failure?: string;
  failedStageBeforeRetirement?: string;
  settlementFailure?: MemberWorkerAcceptanceSettlement;
  admissionFailure?: {
    phase: "broker-admission" | "current-authority" | "native-readiness" | "browser-module";
    code: MemberWorkerAdmissionCode | "authority-lost" | "aborted";
  };
};

export class MemberWorkerAcceptanceFailure extends Error {
  constructor(readonly evidence: MemberWorkerAcceptanceEvidence) {
    super(`Installed member-worker acceptance failed at ${evidence.stage}.`);
  }
}

export type PrivateMemberWorkerAcceptanceResult = {
  ownership: "operator-synthetic";
  scope: "ordinary-runtime-clock-idle-expiry";
  evidence: MemberWorkerAcceptanceEvidence;
};

/** The live service lease owns admission and one bounded private result, not member records. */
export function createProtectedMemberWorkerAcceptance(options: {
  broker: ProtectedScriptBroker;
  assertCurrent: () => void;
}) {
  let closed = false;
  let controller: AbortController | undefined;
  let admission: ProtectedScriptTestAdmission | undefined;
  let running: Promise<PrivateMemberWorkerAcceptanceResult> | undefined;
  let result: PrivateMemberWorkerAcceptanceResult | undefined;

  function beginClose() {
    closed = true;
    controller?.abort();
  }

  function retain(evidence: MemberWorkerAcceptanceEvidence) {
    const value: PrivateMemberWorkerAcceptanceResult = {
      ownership: "operator-synthetic",
      scope: "ordinary-runtime-clock-idle-expiry",
      evidence: structuredClone(evidence),
    };
    if (Buffer.byteLength(JSON.stringify(value)) > 8192) {
      throw new Error("Private worker acceptance evidence exceeded its bound.");
    }
    result = value;
    return value;
  }

  async function execute(signal: AbortSignal) {
    const lifetime = new AbortController();
    controller = lifetime;
    let authorityFailed = false;
    const current = () => {
      try {
        options.assertCurrent();
      } catch (error) {
        if (!signal.aborted && !lifetime.signal.aborted) {
          authorityFailed = true;
        }
        throw error;
      }
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (closed || controller !== lifetime) {
        throw new Error("The service test admission is retired.");
      }
    };
    let evidence: MemberWorkerAcceptanceEvidence = {
      version: 1,
      outcome: "failed",
      stage: "admission",
      runtimeChecks: [],
      expired: false,
      cleanup: "not-opened",
      scopesRetired: false,
      retention: "pending",
    };
    try {
      current();
      admission = await options.broker.admitTest({
        signal: AbortSignal.any([signal, lifetime.signal]),
        assertCurrent: current,
      });
      evidence = await runMemberWorkerAcceptance({
        broker: options.broker,
        invocation: admission.invocation,
        admission,
        retainEvidence: async (value) => {
          retain(value);
        },
      });
    } catch (error) {
      if (error instanceof MemberWorkerAcceptanceFailure) {
        evidence = structuredClone(error.evidence);
      } else {
        evidence.failure = "admission-failed";
        const preparationFailure =
          error instanceof MemberWorkerAdmissionFailure ? error : undefined;
        evidence.admissionFailure = {
          phase: authorityFailed
            ? "current-authority"
            : (preparationFailure?.phase ?? "broker-admission"),
          code: authorityFailed
            ? "authority-lost"
            : signal.aborted || lifetime.signal.aborted
              ? "aborted"
              : memberWorkerAdmissionCode(preparationFailure ? preparationFailure.cause : error),
        };
      }
    } finally {
      if (admission) {
        try {
          await admission.retire();
          admission = undefined;
        } catch {
          if (evidence.outcome === "failed") {
            evidence.failedStageBeforeRetirement = evidence.stage;
          }
          evidence.outcome = "failed";
          evidence.stage = "admission-retirement";
          evidence.cleanup = "unconfirmed";
          evidence.failure ??= "cleanup-unconfirmed";
        }
      }
      lifetime.abort();
      controller = undefined;
    }
    if (evidence.outcome === "passed") {
      try {
        options.assertCurrent();
        signal.throwIfAborted();
        if (closed) {
          throw new Error("The service test admission is retired.");
        }
      } catch {
        evidence.stage = "final-authority";
        evidence.outcome = "failed";
        evidence.failure = "authority-lost";
      }
    }
    // Receipt retention is this owner-held bounded current result, not a file/log save.
    evidence.retention = "confirmed";
    return structuredClone(retain(evidence));
  }

  return {
    run(signal: AbortSignal) {
      options.assertCurrent();
      signal.throwIfAborted();
      if (closed || running || admission || options.broker.availability().available) {
        throw new ProtectedError(
          409,
          "script_test_unavailable",
          "Restricted worker test unavailable.",
        );
      }
      result = undefined;
      const operation = execute(signal);
      running = operation;
      void operation.then(
        () => {
          if (running === operation) {
            running = undefined;
          }
        },
        () => {
          if (running === operation) {
            running = undefined;
          }
        },
      );
      return operation;
    },
    currentResult() {
      options.assertCurrent();
      return !running && result ? structuredClone(result) : undefined;
    },
    beginClose,
    async shutdown() {
      beginClose();
      await running;
      if (admission) {
        await admission.retire();
        admission = undefined;
      }
      result = undefined;
    },
  };
}

class AcceptanceCheckFailure extends Error {}

function fail(reason: string): never {
  throw new AcceptanceCheckFailure(reason);
}

function unixNanoseconds() {
  return BigInt(Date.now()) * 1_000_000n;
}

function probeSource(nonce: string) {
  return [
    "import json, time",
    `nonce = ${JSON.stringify(nonce)}`,
    'with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as source:',
    "    boot_id = source.read(64).strip()",
    'print(json.dumps({"nonce": nonce, "timeNs": str(time.time_ns()),',
    '                  "monotonicNs": str(time.monotonic_ns()), "kernelBootId": boot_id}, separators=(",", ":")))',
    "",
  ].join("\n");
}

function parseProbe(text: string, nonce: string, start: bigint, end: bigint): Probe {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    fail("probe-format");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("probe-format");
  }
  if (JSON.stringify(value) !== text.trim()) {
    fail("probe-format");
  }
  const fields = Object.keys(value);
  if (
    fields.length !== 4 ||
    !fields.every((field) => ["nonce", "timeNs", "monotonicNs", "kernelBootId"].includes(field)) ||
    !("nonce" in value) ||
    typeof value.nonce !== "string" ||
    !("timeNs" in value) ||
    !("monotonicNs" in value) ||
    !("kernelBootId" in value)
  ) {
    fail("probe-fields");
  }
  if (value.nonce !== nonce) {
    fail("probe-nonce");
  }
  const { timeNs, monotonicNs, kernelBootId } = value;
  if (
    typeof timeNs !== "string" ||
    typeof monotonicNs !== "string" ||
    typeof kernelBootId !== "string" ||
    !/^[1-9][0-9]{0,18}$/.test(timeNs) ||
    !/^[1-9][0-9]{0,18}$/.test(monotonicNs) ||
    BigInt(timeNs) > 9223372036854775807n ||
    BigInt(monotonicNs) > 9223372036854775807n ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(kernelBootId) ||
    kernelBootId === "00000000-0000-0000-0000-000000000000"
  ) {
    fail("probe-fields");
  }
  if (end < start) {
    fail("probe-host-clock-reversed");
  }
  if (BigInt(timeNs) < start) {
    fail("probe-clock-before-window");
  }
  if (BigInt(timeNs) >= end) {
    fail("probe-clock-after-window");
  }
  return {
    nonce,
    timeNs,
    monotonicNs,
    kernelBootId,
    hostStartNs: start.toString(),
    hostEndNs: end.toString(),
  };
}

/** The caller supplies an already-ready broker and live, dedicated synthetic invocation. */
export async function runMemberWorkerAcceptance(options: {
  broker: ProtectedScriptBroker;
  invocation: ScriptInvocation;
  admission?: ProtectedScriptTestAdmission;
  retainEvidence: (evidence: MemberWorkerAcceptanceEvidence) => Promise<void>;
}): Promise<MemberWorkerAcceptanceEvidence> {
  const { broker, invocation } = options;
  const evidence: MemberWorkerAcceptanceEvidence = {
    version: 1,
    outcome: "failed",
    stage: "admission",
    runtimeChecks: [],
    expired: false,
    cleanup: "not-opened",
    scopesRetired: false,
    retention: "pending",
  };
  const sessions = new Set<ProtectedScriptSession>();
  const closing = new Map<ProtectedScriptSession, Promise<void>>();
  const lifetime = new AbortController();
  const deadline = setTimeout(
    () => lifetime.abort(),
    runtimeMilliseconds +
      orchestrationMilliseconds +
      idleMilliseconds +
      2 * probeMilliseconds +
      2 * cleanupMilliseconds +
      expiryMilliseconds,
  );
  deadline.unref?.();
  const signal = AbortSignal.any([invocation.signal, lifetime.signal]);
  const current = { ...invocation, signal };
  async function assertCurrent() {
    signal.throwIfAborted();
    invocation.assertCurrent();
    await racePromiseWithAbortSignal(() => invocation.revalidate(), signal);
    signal.throwIfAborted();
    invocation.assertCurrent();
  }
  function close(session: ProtectedScriptSession): Promise<void> {
    const existing = closing.get(session);
    if (existing) {
      return existing;
    }
    evidence.cleanup = "unconfirmed";
    const observation = raceWithTimeout(
      () => session.close(),
      cleanupMilliseconds,
      () => fail("cleanup-deadline"),
    ).then(() => {
      sessions.delete(session);
      evidence.cleanup = sessions.size ? "unconfirmed" : "confirmed";
    });
    closing.set(session, observation);
    return observation;
  }
  function onAbort() {
    for (const session of sessions) {
      // Register before the broker's abort listener; close removes that listener and is joined below.
      void close(session).catch(() => {});
    }
  }
  signal.addEventListener("abort", onAbort, { once: true });
  async function runProgram(program: {
    language: "bash" | "node" | "python";
    path: string;
    source: string;
    expected?: string;
  }) {
    await assertCurrent();
    const session = options.admission
      ? options.admission.openSession(signal)
      : broker.openSession(current);
    sessions.add(session);
    evidence.cleanup = "unconfirmed";
    const start = unixNanoseconds();
    return raceWithTimeout(
      async () => {
        const written = await session.bindings.write({ path: program.path, text: program.source });
        if (written.writtenBytes !== Buffer.byteLength(program.source)) {
          fail("program-write");
        }
        let status = await session.bindings.execute({
          language: program.language,
          path: program.path,
        });
        while (!status.settled) {
          await sleepWithAbort(250, signal);
          await assertCurrent();
          status = await session.bindings.status();
        }
        const failedChecks: MemberWorkerAcceptanceSettlement["failedChecks"] = [];
        if (status.state !== "exited") {
          failedChecks.push("state");
        }
        if (status.exitCode !== 0) {
          failedChecks.push("exitCode");
        }
        if (!status.executionSettled) {
          failedChecks.push("executionSettled");
        }
        if (status.workspaceClosed) {
          failedChecks.push("workspaceClosed");
        }
        if (status.textTruncated) {
          failedChecks.push("textTruncated");
        }
        if (status.textBytes > outputBytes) {
          failedChecks.push("textBytes");
        }
        if (failedChecks.length > 0) {
          evidence.settlementFailure = {
            failedChecks,
            status: {
              state: status.state,
              settled: status.settled,
              executionSettled: status.executionSettled,
              workspaceClosed: status.workspaceClosed,
              exitCode: status.exitCode,
              textBytes: status.textBytes,
              textTruncated: status.textTruncated,
            },
          };
          fail("program-settlement");
        }
        const output = await session.bindings.output({ offset: 0, limit: outputBytes });
        // Date.now is millisecond-granular; the exclusive endpoint includes that final millisecond.
        const end = unixNanoseconds() + 1_000_000n;
        await assertCurrent();
        if (
          output.offset !== 0 ||
          output.nextOffset !== undefined ||
          output.totalBytes !== status.textBytes ||
          Buffer.byteLength(output.text) !== output.totalBytes
        ) {
          fail("program-output");
        }
        if (program.expected !== undefined) {
          if (output.text !== program.expected) {
            fail("runtime-output");
          }
          const file = await session.bindings.read({
            path: runtimeResultPath,
            offset: 0,
            limit: outputBytes,
          });
          await assertCurrent();
          if (
            file.text !== program.expected ||
            file.offset !== 0 ||
            file.nextOffset !== undefined ||
            file.totalBytes !== Buffer.byteLength(program.expected)
          ) {
            fail("runtime-file");
          }
        }
        return { session, text: output.text, start, end };
      },
      probeMilliseconds,
      () => fail("program-deadline"),
      { signal },
    );
  }
  async function assertRetired(session: ProtectedScriptSession, sourcePath: string) {
    try {
      await session.bindings.read({ path: sourcePath, limit: 1 });
      fail("scope-not-retired");
    } catch (error) {
      if (!(error instanceof ProtectedError) || error.code !== "script_unavailable") {
        throw error;
      }
    }
  }
  async function probe(): Promise<{ session: ProtectedScriptSession; result: Probe }> {
    const nonce = randomUUID();
    const { session, text, start, end } = await runProgram({
      language: "python",
      path: probePath,
      source: probeSource(nonce),
    });
    return { session, result: parseProbe(text, nonce, start, end) };
  }
  try {
    await assertCurrent();
    if (
      (options.admission
        ? options.admission.invocation !== invocation
        : !broker.availability().available) ||
      invocation.inputs.length ||
      invocation.files ||
      invocation.parentRunId !== undefined
    ) {
      fail("admission");
    }
    options.admission?.assertCurrent();
    if (options.admission) {
      evidence.stage = "orchestration-proof";
      evidence.orchestrationProof = await options.admission.runOrchestrationProof(signal);
    }
    for (const program of runtimePrograms) {
      evidence.stage = `runtime-${program.check}`;
      const { session } = await runProgram(program);
      await close(session);
      await assertCurrent();
      await assertRetired(session, runtimeResultPath);
      evidence.runtimeChecks.push(program.check);
    }
    evidence.stage = "first-probe";
    const before = await probe();
    evidence.before = before.result;
    const alive = await before.session.bindings.read({ path: probePath, limit: 1 });
    if (alive.text !== "i") {
      fail("inactive-workspace");
    }
    evidence.stage = "idle";
    const idleStart = process.hrtime.bigint();
    await sleepWithAbort(idleMilliseconds, signal);
    const elapsed = process.hrtime.bigint() - idleStart;
    evidence.idleElapsedNs = elapsed.toString();
    if (elapsed < idleNanoseconds) {
      fail("idle-window");
    }
    await assertCurrent();
    evidence.stage = "expiry";
    await raceWithTimeout(
      async () => {
        while (true) {
          await assertCurrent();
          try {
            await before.session.bindings.read({ path: probePath, limit: 1 });
            fail("workspace-not-expired");
          } catch (error) {
            if (!(error instanceof MemberWorkerFailure)) {
              throw error;
            }
            if (error.reason === "not-found") {
              return;
            }
            // Closing workspaces refuse reads without refreshing their idle timestamp.
            if (error.reason !== "conflict") {
              throw error;
            }
          }
          await sleepWithAbort(250, signal);
        }
      },
      expiryMilliseconds,
      () => fail("expiry-deadline"),
      { signal },
    );
    evidence.expired = true;
    evidence.stage = "expired-cleanup";
    await close(before.session);
    evidence.stage = "resident-probe";
    const after = await probe();
    evidence.after = after.result;
    if (
      after.result.kernelBootId !== before.result.kernelBootId ||
      BigInt(after.result.monotonicNs) - BigInt(before.result.monotonicNs) < idleNanoseconds
    ) {
      fail("guest-reboot-or-short-idle");
    }
    evidence.stage = "scope-retirement";
    await close(after.session);
    await assertCurrent();
    for (const session of [before.session, after.session]) {
      await assertRetired(session, probePath);
    }
    evidence.scopesRetired = true;
    evidence.outcome = "passed";
    evidence.stage = "complete";
  } catch (error) {
    evidence.outcome = "failed";
    evidence.failure =
      error instanceof AcceptanceCheckFailure
        ? error.message
        : error instanceof MemberWorkerFailure
          ? "worker-failure"
          : signal.aborted
            ? "aborted"
            : "operation-failed";
    lifetime.abort();
  } finally {
    clearTimeout(deadline);
    for (const session of sessions) {
      try {
        await close(session);
      } catch {
        evidence.outcome = "failed";
        evidence.cleanup = "unconfirmed";
        evidence.failure ??= "cleanup-unconfirmed";
      }
    }
    signal.removeEventListener("abort", onAbort);
  }
  try {
    await raceWithTimeout(
      () => options.retainEvidence(structuredClone(evidence)),
      evidenceMilliseconds,
      () => fail("evidence-deadline"),
    );
    evidence.retention = "confirmed";
  } catch {
    evidence.stage = "evidence-retention";
    evidence.outcome = "failed";
    evidence.retention = "unconfirmed";
    evidence.failure = "evidence-retention";
  }
  if (evidence.outcome === "passed") {
    try {
      await raceWithTimeout(assertCurrent, evidenceMilliseconds, () => fail("authority-deadline"), {
        signal,
      });
    } catch {
      evidence.stage = "final-authority";
      evidence.outcome = "failed";
      evidence.failure = "authority-lost";
    }
  }
  if (evidence.outcome !== "passed") {
    throw new MemberWorkerAcceptanceFailure(evidence);
  }
  return evidence;
}
