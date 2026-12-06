import type { Socket } from "node:net";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { waitForAbortSignal } from "../../src/infra/abort-signal.js";
import { listenLocalConnectionRpc } from "./local-connection-rpc.js";
import { createLocalPersonalMcpConnector } from "./personal-mcp-local.js";
import { createLocalPersonalMcpRpcDispatch } from "./personal-mcp-rpc.js";
import type { loadPersonalMcpServiceConfig } from "./personal-mcp-service-config.js";
import { createSeaglassReaderConnector, sealedSeaglassMode } from "./personal-reader-seaglass.js";

type Config = Awaited<ReturnType<typeof loadPersonalMcpServiceConfig>>["service"];
const listenerCloseMs = 5_000;

export class PersonalMcpServiceError extends Error {
  constructor(
    message: string,
    readonly cleanupUnconfirmed = false,
  ) {
    super(message);
  }
}

/** Serves one operator admission. This owner never reconnects or replaces the provider. */
export async function runPersonalMcpService(
  config: Config,
  shutdown: AbortSignal,
  onReady: () => void,
): Promise<void> {
  const remainingMs = config.expiresAtMs - Date.now();
  if (remainingMs <= 0) {
    throw new PersonalMcpServiceError("Operator admission expired before startup.");
  }
  const expiry = AbortSignal.timeout(remainingMs);
  const owner = new AbortController();
  const revoked = AbortSignal.any([shutdown, expiry, owner.signal]);
  const connector =
    config.provider.transport === sealedSeaglassMode
      ? createSeaglassReaderConnector(config.provider.command, revoked)
      : createLocalPersonalMcpConnector(
          { ...config.provider, tools: config.readTools.map(({ name }) => name) },
          revoked,
        );
  const active = AbortSignal.any([revoked, connector.signal]);
  const assertCurrent = () => {
    active.throwIfAborted();
    if (Date.now() >= config.expiresAtMs) {
      throw new PersonalMcpServiceError("Operator admission expired.");
    }
  };
  const sockets = new Set<Socket>();
  const trackSocket = (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const onListenerError = () => owner.abort();
  let server: Awaited<ReturnType<typeof listenLocalConnectionRpc>> | undefined;

  async function stop() {
    owner.abort();
    const listener = server;
    const results = await Promise.allSettled([
      connector.stop(),
      listener &&
        raceWithTimeout(
          () => {
            const closed = listener[Symbol.asyncDispose]();
            // HTTP's connection helpers do not close sockets still in the TLS handshake.
            for (const socket of sockets) {
              socket.destroy();
            }
            return closed;
          },
          listenerCloseMs,
          () => {
            throw new PersonalMcpServiceError("Loopback listener did not close.");
          },
        ),
    ]);
    if (results.some((result) => result.status === "rejected")) {
      throw new PersonalMcpServiceError("Service cleanup was not confirmed. Do not retry.", true);
    }
  }

  let stage = "Provider did not pass startup.";
  try {
    if (shutdown.aborted) {
      return;
    }
    assertCurrent();
    await connector.start();
    stage = "Authenticated loopback listener did not start.";
    assertCurrent();
    const dispatch = createLocalPersonalMcpRpcDispatch(
      config.binding,
      {
        profileId: config.binding.profileId,
        signal: active,
        assertCurrent,
        revalidate: async () => assertCurrent(),
      },
      {
        revoked: active,
        readTools: config.readTools,
        unavailableTools: config.unavailableTools,
        connector,
      },
    );
    server = await listenLocalConnectionRpc(config.rpc, dispatch);
    server.on("connection", trackSocket);
    server.on("error", onListenerError);
    assertCurrent();
    stage = "Service stopped unexpectedly after startup.";
    onReady();
    await waitForAbortSignal(active);
    if (!shutdown.aborted && !expiry.aborted) {
      throw new PersonalMcpServiceError(stage);
    }
  } catch {
    if (!shutdown.aborted) {
      throw new PersonalMcpServiceError(stage);
    }
  } finally {
    await stop();
  }
}
