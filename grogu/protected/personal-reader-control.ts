import childProcess from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createLocalConnectionRpcClient } from "./local-connection-rpc.js";
import type { ForegroundPersonalReadOperator } from "./personal-mcp-foreground-admission.js";
import {
  matchesLocalPersonalMcpBinding,
  type LocalPersonalMcpBinding,
} from "./personal-mcp-rpc-client.js";

type Operator = Omit<ForegroundPersonalReadOperator, "sessionId" | "slot"> &
  Required<Pick<ForegroundPersonalReadOperator, "observeStatus">>;
type Grant = Parameters<Operator["admit"]>[0];
type Registration = Omit<Grant, "generation" | "runId">;
type RuntimeTls = Omit<Parameters<typeof createLocalConnectionRpcClient>[0], "port">;
const limit = 4096;
const unavailable = () => new Error("Personal reader control is unavailable.");

function control(
  action: "status" | "admit" | "retire",
  binding: Registration | Grant,
): Promise<unknown> {
  const body = JSON.stringify({ action, binding });
  if (Buffer.byteLength(body) > limit) {
    throw unavailable();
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
          reject(unavailable());
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(unavailable());
        }
      },
    );
    child.stdin?.once("error", () => reject(unavailable()));
    child.stdin?.end(body);
  });
}

function requireReceipt(value: unknown, status: "launched" | "retired", grant: Grant) {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    value.status !== status ||
    !isRecord(value.binding) ||
    Object.keys(value.binding).length !== 6 ||
    value.binding.profileId !== grant.profileId ||
    value.binding.sessionId !== grant.sessionId ||
    value.binding.connectionId !== grant.connectionId ||
    value.binding.registrationGeneration !== grant.registrationGeneration ||
    value.binding.generation !== grant.generation ||
    value.binding.runId !== grant.runId
  ) {
    throw unavailable();
  }
}

async function waitForReader(
  call: ReturnType<typeof createLocalConnectionRpcClient>,
  binding: LocalPersonalMcpBinding,
  signal: AbortSignal,
) {
  const deadline = Date.now() + 5_000;
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  while (Date.now() < deadline) {
    waiting.throwIfAborted();
    let response: unknown;
    try {
      response = await call(
        { action: "ready", binding },
        { deadlineMs: Math.min(deadline, Date.now() + 500), signal: waiting },
      );
    } catch {
      // Launch acknowledgement can precede the listener. Never probe with a provider tool.
      await delay(100, undefined, { signal: waiting });
      continue;
    }
    if (!isRecord(response) || !matchesLocalPersonalMcpBinding(response, binding)) {
      throw unavailable();
    }
    return;
  }
  throw unavailable();
}

/** Source bridge; the caller must supply the live owner of the durable registration. */
export function createPersonalReaderCalendarOperator({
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
    await assertEnabled(binding, signal);
    signal.throwIfAborted();
  };
  return {
    generation,
    async observeStatus(binding, signal) {
      const { generation: registrationGeneration, ...login } = binding;
      const registration = { ...login, registrationGeneration };
      await verify(registration, signal);
      const status = await control("status", registration);
      await verify(registration, signal);
      if (isRecord(status) && Object.keys(status).length === 1 && status.status === "connected") {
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
      requireReceipt(await control("admit", binding), "launched", binding);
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
