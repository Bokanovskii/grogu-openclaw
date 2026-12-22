import { randomUUID } from "node:crypto";
import type { ProtectedPersonalConnectionsStatus } from "@openclaw/gateway-protocol/protected";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import type { MessagesReadFailureCode } from "../../src/state/protected-tool-telemetry.js";
import { createLocalConnectionRpcClient } from "./local-connection-rpc.js";
import {
  createBoundLocalPersonalMcpClient,
  type LocalPersonalMcpBinding,
} from "./personal-mcp-rpc-client.js";

type StatusBinding = Omit<LocalPersonalMcpBinding, "runId"> & Readonly<{ sessionId: string }>;
type Binding = StatusBinding & Readonly<{ runId: string; registrationGeneration: string }>;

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
  | "read-slot-busy"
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

export const personalReadBusyMessage =
  "Another personal read is still running. Wait a few seconds, then call this tool again.";

export function connectorReadFailure(stage: ConnectorReadStage, message: string) {
  return Object.assign(new Error(message), { connectorReadStage: stage });
}

export function connectorReadFailureStage(error: unknown): ConnectorReadStage | "unclassified" {
  return error instanceof Error && "connectorReadStage" in error
    ? (error.connectorReadStage as ConnectorReadStage)
    : "unclassified";
}

export function createForegroundPersonalReadSlot() {
  let busy = false;
  return {
    canPrepare: () => !busy,
    acquire() {
      if (busy) {
        return undefined;
      }
      busy = true;
      return () => {
        busy = false;
      };
    },
  };
}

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
    async run<T>(
      runId: string,
      signal: AbortSignal,
      verify: () => Promise<void>,
      read: (client: ReturnType<typeof createBoundLocalPersonalMcpClient>) => Promise<T>,
    ): Promise<T> {
      signal.throwIfAborted();
      const expected = Object.freeze({
        profileId,
        sessionId,
        connectionId,
        registrationGeneration: generation,
        generation: randomUUID(),
        runId,
      });
      const release = slot.acquire();
      if (!release) {
        throw connectorReadFailure("read-slot-busy", personalReadBusyMessage);
      }
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        const { binding, rpc } = await racePromiseWithAbortSignal(
          () => admit(expected, signal),
          signal,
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
      try {
        await retire(expected);
      } catch {
        // Keep the shared slot occupied if a pending launch or reader could still exist.
        throw connectorReadFailure(
          "retire-unconfirmed",
          "Foreground personal read helper retirement was not confirmed.",
        );
      }
      release();
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    },
  };
}
