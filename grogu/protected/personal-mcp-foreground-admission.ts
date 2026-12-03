import type { ProtectedPersonalConnectionsStatus } from "@openclaw/gateway-protocol/protected";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { createLocalConnectionRpcClient } from "./local-connection-rpc.js";
import {
  createBoundLocalPersonalMcpClient,
  type LocalPersonalMcpBinding,
} from "./personal-mcp-rpc-client.js";

type Binding = LocalPersonalMcpBinding & Readonly<{ sessionId: string }>;
type StatusBinding = Omit<Binding, "runId">;

export type ForegroundPersonalReadOperator = Readonly<{
  sessionId: string;
  generation: string;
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
  // Recheck the live host grant immediately before the exact launch, and return only after readiness.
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
  { sessionId, generation, admit, retire }: ForegroundPersonalReadOperator,
) {
  if (!profileId || !connectionId || !sessionId || !generation) {
    throw new Error("Invalid foreground personal read operator binding.");
  }
  let consumed = false;
  return {
    sessionId,
    canPrepare: () => !consumed,
    async run<T>(
      runId: string,
      signal: AbortSignal,
      verify: () => Promise<void>,
      read: (client: ReturnType<typeof createBoundLocalPersonalMcpClient>) => Promise<T>,
    ): Promise<T> {
      signal.throwIfAborted();
      if (consumed) {
        throw new Error("The foreground personal read generation is already used.");
      }
      consumed = true;
      const expected = Object.freeze({ profileId, sessionId, connectionId, generation, runId });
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
          binding.generation !== expected.generation ||
          binding.runId !== expected.runId
        ) {
          throw new Error("The foreground personal read helper returned a different binding.");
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
        throw new Error("Foreground personal read helper retirement was not confirmed.");
      }
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    },
  };
}
