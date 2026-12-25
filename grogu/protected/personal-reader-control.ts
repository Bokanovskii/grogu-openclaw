import childProcess from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createLocalConnectionRpcClient } from "./local-connection-rpc.js";
import {
  connectorReadFailure,
  messagesReadPhaseObserver,
  type ConnectorReadStage,
  type ForegroundPersonalReadOperator,
} from "./personal-mcp-foreground-admission.js";
import {
  matchesLocalPersonalMcpBinding,
  type LocalPersonalMcpBinding,
} from "./personal-mcp-rpc-client.js";
import type { ScheduledCalendarRead } from "./personal-mcp-scheduled-calendar.js";
import type { MessagesReadPhase } from "./telemetry-contract.js";

type Operator = Omit<ForegroundPersonalReadOperator, "sessionId" | "slot"> &
  Required<Pick<ForegroundPersonalReadOperator, "observeStatus">>;
type Grant = Parameters<Operator["admit"]>[0];
type Registration = Omit<Grant, "generation" | "runId">;
type ScheduledHost = ScheduledCalendarRead["host"];
type ScheduledRegistration = ScheduledCalendarRead["registration"];
type ScheduledLaunch = Parameters<ScheduledHost["admit"]>[0];
type RuntimeTls = Omit<Parameters<typeof createLocalConnectionRpcClient>[0], "port">;
const limit = 4096;
const unavailable = (stage: ConnectorReadStage) =>
  connectorReadFailure(stage, "Personal reader control is unavailable.");

async function measureReadPhase<T>(phase: MessagesReadPhase, operation: () => Promise<T>) {
  const note = messagesReadPhaseObserver.getStore();
  if (!note) {
    return operation();
  }
  const started = performance.now();
  try {
    return await operation();
  } finally {
    note(phase, Math.round(performance.now() - started));
  }
}

function control(
  action: "status" | "admit" | "retire",
  binding: Registration | Grant | ScheduledRegistration | ScheduledLaunch,
): Promise<unknown> {
  const body = JSON.stringify({ action, binding });
  if (Buffer.byteLength(body) > limit) {
    throw unavailable("control-failed");
  }
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(
      "/usr/bin/sudo",
      ["-n", "--", "/Library/PrivilegedHelperTools/ai.grogu.personal-reader-control"],
      {
        cwd: "/",
        env: {},
        encoding: "utf8",
        maxBuffer: limit,
        timeout: action === "status" ? 5_000 : 65_000,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (error) {
          reject(unavailable("control-failed"));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(unavailable("control-failed"));
        }
      },
    );
    child.stdin?.once("error", () => reject(unavailable("control-failed")));
    child.stdin?.end(body);
  });
}

function requireReceipt(
  value: unknown,
  status: "launched" | "retired",
  binding: Grant | ScheduledLaunch,
) {
  if (!isDeepStrictEqual(value, { status, binding })) {
    throw unavailable(
      isRecord(value) && value.status === "unavailable"
        ? "control-refused"
        : "admit-binding-mismatch",
    );
  }
}

function isConnected(value: unknown) {
  return isRecord(value) && Object.keys(value).length === 1 && value.status === "connected";
}

async function waitForReader(
  call: ReturnType<typeof createLocalConnectionRpcClient>,
  binding: LocalPersonalMcpBinding,
  signal: AbortSignal,
  verify?: () => Promise<void>,
) {
  const note = messagesReadPhaseObserver.getStore();
  const deadline = Date.now() + 5_000;
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const started = performance.now();
  let attempts = 0;
  try {
    await probeReader(call, binding, deadline, waiting, verify, () => attempts++);
    note?.("messages_ready_ms", Math.round(performance.now() - started));
  } catch (error) {
    throw waiting.aborted && !signal.aborted ? unavailable("reader-not-ready") : error;
  } finally {
    note?.("messages_ready_retries", Math.max(0, attempts - 1));
  }
}

async function probeReader(
  call: ReturnType<typeof createLocalConnectionRpcClient>,
  binding: LocalPersonalMcpBinding,
  deadline: number,
  waiting: AbortSignal,
  verify?: () => Promise<void>,
  onProbe?: () => void,
) {
  while (Date.now() < deadline) {
    await verify?.();
    waiting.throwIfAborted();
    const probeDeadline = Math.min(deadline, Date.now() + 500);
    let response: unknown;
    try {
      onProbe?.();
      response = await call(
        { action: "ready", binding },
        { deadlineMs: probeDeadline, signal: waiting },
      );
    } catch {
      // Launch acknowledgement can precede the listener. Never probe with a provider tool.
      await delay(100, undefined, { signal: waiting });
      continue;
    }
    if (!isRecord(response) || !matchesLocalPersonalMcpBinding(response, binding)) {
      throw unavailable("reader-binding-mismatch");
    }
    return;
  }
  throw unavailable("reader-not-ready");
}

/** Source bridge; the caller must supply the live owner of the durable registration. */
export function createPersonalReaderForegroundOperator({
  generation,
  tls,
  assertEnabled,
}: {
  generation: string;
  tls: RuntimeTls;
  assertEnabled: (binding: Registration, signal: AbortSignal) => Promise<void>;
}): Operator {
  const rpc = { ...tls, port: 18792 };
  const call = createLocalConnectionRpcClient(rpc);
  const verify = async (binding: Registration, signal: AbortSignal) => {
    signal.throwIfAborted();
    await measureReadPhase("messages_registration_ms", () => assertEnabled(binding, signal));
    signal.throwIfAborted();
  };
  return {
    generation,
    async observeStatus(binding, signal) {
      const { generation: registrationGeneration, ...login } = binding;
      const registration = { ...login, registrationGeneration };
      await verify(registration, signal);
      const status = await measureReadPhase("messages_sudo_status_ms", () =>
        control("status", registration),
      );
      await verify(registration, signal);
      if (isConnected(status)) {
        return { binding, state: "connected" };
      }
      return undefined;
    },
    async admit(binding, signal) {
      const {
        profileId,
        sessionId,
        connectionId,
        registrationGeneration,
        generation: grantGeneration,
        runId,
      } = binding;
      const registration = { profileId, sessionId, connectionId, registrationGeneration };
      await verify(registration, signal);
      requireReceipt(
        await measureReadPhase("messages_sudo_admit_ms", () => control("admit", binding)),
        "launched",
        binding,
      );
      await waitForReader(
        call,
        { profileId, connectionId, generation: grantGeneration, runId },
        signal,
      );
      await verify(registration, signal);
      return { binding, rpc };
    },
    async retire(binding) {
      requireReceipt(await control("retire", binding), "retired", binding);
    },
  };
}

/** Source only; the scheduled owner supplies live occurrence authority and continuity. */
export function createPersonalReaderScheduledCalendarHost(tls: RuntimeTls): ScheduledHost {
  const call = createLocalConnectionRpcClient({ ...tls, port: 18792 });
  return {
    async observeStatus(binding, signal) {
      signal.throwIfAborted();
      const status = await control("status", binding);
      signal.throwIfAborted();
      return isConnected(status) ? binding : undefined;
    },
    async admit(binding, signal, verify) {
      await verify();
      signal.throwIfAborted();
      requireReceipt(await control("admit", binding), "launched", binding);
      const { profileId, connectionId, generation, runId } = binding;
      await waitForReader(call, { profileId, connectionId, generation, runId }, signal, verify);
      await verify();
      signal.throwIfAborted();
      return { binding, call };
    },
    async retire(binding) {
      requireReceipt(await control("retire", binding), "retired", binding);
      return binding;
    },
  };
}
