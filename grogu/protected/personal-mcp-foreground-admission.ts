import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ProtectedPersonalConnectionsStatus } from "@openclaw/gateway-protocol/protected";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import type { MessagesReadFailureCode } from "../../src/state/protected-tool-telemetry.js";
import { createLocalConnectionRpcClient } from "./local-connection-rpc.js";
import {
  createBoundLocalPersonalMcpClient,
  type LocalPersonalMcpBinding,
} from "./personal-mcp-rpc-client.js";
import type { MessagesReadPhase } from "./telemetry-contract.js";

type StatusBinding = Omit<LocalPersonalMcpBinding, "runId"> & Readonly<{ sessionId: string }>;
type Binding = StatusBinding & Readonly<{ runId: string; registrationGeneration: string }>;

type NoteReadPhase = (phase: MessagesReadPhase, ms: number) => void;
export const messagesReadPhaseObserver = new AsyncLocalStorage<NoteReadPhase>();

/**
 * Where a foreground connector read stopped. Stages name host checks only, so
 * they can be logged without paths, bindings, or connector content.
 */
export type ConnectorReadStage =
  | MessagesReadFailureCode
  | "invalid-request"
  | "connection-unavailable"
  | "selection-unavailable"
  | "contract-unavailable"
  | "status-disconnected"
  | "broker-refused"
  | "approval-mismatch"
  | "read-declined"
  | "run-ended"
  | "timeout"
  | "control-failed"
  | "control-refused"
  | "admit-binding-mismatch"
  | "reader-not-ready"
  | "reader-binding-mismatch"
  | "retire-unconfirmed"
  | "read-failed"
  | "refresh-failed"
  | "credential-unavailable"
  | "read-error-result"
  | "read-unsupported-content"
  | "read-too-large";

export function connectorReadFailure(stage: ConnectorReadStage, message: string) {
  return Object.assign(new Error(message), { connectorReadStage: stage });
}

export function connectorReadFailureStage(error: unknown): ConnectorReadStage | "unclassified" {
  return error instanceof Error && "connectorReadStage" in error
    ? (error.connectorReadStage as ConnectorReadStage)
    : "unclassified";
}

/**
 * One helper launch per login session at a time. Later reads wait in FIFO order instead
 * of failing; an unconfirmed retirement closes the slot because a launch may still exist.
 */
export function createForegroundPersonalReadSlot() {
  let busy = false;
  let closed = false;
  const waiters: Array<{ wake: () => void; refuse: () => void }> = [];
  const retired = () =>
    connectorReadFailure(
      "retire-unconfirmed",
      "Foreground personal read helper retirement was not confirmed.",
    );
  const lease = () => {
    let held = true;
    return {
      release() {
        if (!held) {
          return;
        }
        held = false;
        const next = waiters.shift();
        if (next) {
          next.wake();
        } else {
          busy = false;
        }
      },
      close() {
        held = false;
        closed = true;
        for (const waiter of waiters.splice(0)) {
          waiter.refuse();
        }
      },
    };
  };
  return {
    canPrepare: () => !closed,
    async acquire(signal: AbortSignal) {
      signal.throwIfAborted();
      if (closed) {
        throw retired();
      }
      if (busy) {
        await new Promise<void>((resolve, reject) => {
          const waiter = {
            wake() {
              signal.removeEventListener("abort", abort);
              resolve();
            },
            refuse() {
              signal.removeEventListener("abort", abort);
              reject(retired());
            },
          };
          const abort = () => {
            waiters.splice(waiters.indexOf(waiter), 1);
            reject(signal.reason);
          };
          waiters.push(waiter);
          signal.addEventListener("abort", abort, { once: true });
        });
      }
      busy = true;
      return lease();
    },
  };
}

export type ForegroundPersonalReadLease = Awaited<
  ReturnType<ReturnType<typeof createForegroundPersonalReadSlot>["acquire"]>
>;

export type ForegroundPersonalReadOperator = Readonly<{
  sessionId: string;
  // Long-lived registration for this login. The grant's generation is fresh per approved run.
  generation: string;
  slot?: ReturnType<typeof createForegroundPersonalReadSlot>;
  // Observe host-owned readiness for this generation without launching the helper or provider.
  observeStatus?: (
    this: void,
    binding: StatusBinding,
    signal: AbortSignal,
  ) => Promise<
    | Readonly<{
        binding: StatusBinding;
        state: ProtectedPersonalConnectionsStatus["connections"][number]["state"];
      }>
    | undefined
  >;
  // Recheck the live registration, issue the exact one-use grant, and return after readiness.
  admit: (
    this: void,
    binding: Binding,
    signal: AbortSignal,
  ) => Promise<
    Readonly<{
      binding: Binding;
      rpc: Readonly<Parameters<typeof createLocalConnectionRpcClient>[0]>;
    }>
  >;
  // Resolve only when no launch for this request can still start or be running.
  // The request identifies the launch even when admit fails or returns a mismatched receipt.
  retire: (this: void, binding: Binding) => Promise<void>;
}>;

export function createForegroundPersonalReadAdmission(
  profileId: string,
  connectionId: string,
  {
    sessionId,
    generation,
    admit,
    retire,
    slot = createForegroundPersonalReadSlot(),
  }: ForegroundPersonalReadOperator,
) {
  if (!profileId || !connectionId || !sessionId || !generation) {
    throw new Error("Invalid foreground personal read operator binding.");
  }
  return {
    sessionId,
    canPrepare: slot.canPrepare,
    acquire: slot.acquire,
    async run<T>(
      lease: ForegroundPersonalReadLease,
      runId: string,
      signal: AbortSignal,
      verify: () => Promise<void>,
      read: (client: ReturnType<typeof createBoundLocalPersonalMcpClient>) => Promise<T>,
      notePhase?: NoteReadPhase,
    ): Promise<T> {
      if (signal.aborted) {
        lease.release();
        signal.throwIfAborted();
      }
      const expected = Object.freeze({
        profileId,
        sessionId,
        connectionId,
        registrationGeneration: generation,
        generation: randomUUID(),
        runId,
      });
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        const admissionStarted = performance.now();
        const { binding, rpc } = await racePromiseWithAbortSignal(
          () => admit(expected, signal),
          signal,
        ).finally(() =>
          notePhase?.("messages_admission_ms", Math.round(performance.now() - admissionStarted)),
        );
        if (
          binding.profileId !== expected.profileId ||
          binding.sessionId !== expected.sessionId ||
          binding.connectionId !== expected.connectionId ||
          binding.registrationGeneration !== expected.registrationGeneration ||
          binding.generation !== expected.generation ||
          binding.runId !== expected.runId
        ) {
          throw connectorReadFailure(
            "admit-binding-mismatch",
            "The foreground personal read helper returned a different binding.",
          );
        }
        await verify();
        const client = createBoundLocalPersonalMcpClient(
          expected,
          createLocalConnectionRpcClient(rpc),
        );
        outcome = { ok: true, value: await read(client) };
      } catch (error) {
        outcome = { ok: false, error };
      }
      const retirementStarted = performance.now();
      try {
        await retire(expected);
      } catch {
        // A pending launch or reader could still exist, so no later read may start.
        lease.close();
        throw connectorReadFailure(
          "retire-unconfirmed",
          "Foreground personal read helper retirement was not confirmed.",
        );
      } finally {
        notePhase?.("messages_retirement_ms", Math.round(performance.now() - retirementStarted));
      }
      lease.release();
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    },
  };
}
