import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { GatewayClientOptions } from "../gateway/client.js";
import { VERSION } from "../version.js";
import {
  lastCapturedOptions,
  mocks,
  resetRunnerTestState,
  runNodeHost,
} from "./runner.test-support.js";

const send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
  callback(null);
  return true;
});

const temporary = useAutoCleanupTempDirTracker(afterEach);
const launcherChildMarker = Symbol.for("openclaw.node-host.launcher-child");
const launcherProperties = [launcherChildMarker, "connected", "send"] as const;
let originalLauncherProperties: Map<PropertyKey, PropertyDescriptor | undefined>;

function hello() {
  const response: Parameters<NonNullable<GatewayClientOptions["onHelloOk"]>>[0] = {
    type: "hello-ok",
    protocol: 1,
    server: { version: VERSION, connId: "node-update-test" },
    features: { methods: [], events: [] },
    snapshot: { presence: [], health: {}, stateVersion: { presence: 0, health: 0 }, uptimeMs: 0 },
    auth: { role: "node", scopes: [] },
    policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 30_000 },
  };
  lastCapturedOptions()?.onHelloOk?.(response);
}

async function withRunningNodeHost(
  options: Partial<Parameters<typeof runNodeHost>[0]>,
  runTest: (host: {
    running: Promise<void>;
    stop: () => (() => void) | undefined;
  }) => Promise<void>,
) {
  const processOnSpy = vi.spyOn(process, "on");
  const previousExitCode = process.exitCode;
  const running = runNodeHost({ gatewayHost: "gateway.example", gatewayPort: 443, ...options });
  const stop = () => {
    const listener = processOnSpy.mock.calls.find(([event]) => event === "SIGTERM")?.[1];
    listener?.("SIGTERM");
    return listener;
  };
  try {
    await vi.waitFor(() =>
      expect(mocks.startGatewayClientWhenEventLoopReady).toHaveBeenCalledOnce(),
    );
    expect(send).not.toHaveBeenCalled();
    await runTest({ running, stop });
  } finally {
    stop();
    try {
      await running;
    } finally {
      for (const [event, listener] of processOnSpy.mock.calls) {
        if (event === "SIGINT" || event === "SIGTERM") {
          process.off(event, listener);
        }
      }
      process.exitCode = previousExitCode;
      processOnSpy.mockRestore();
    }
  }
}

describe("node runner launcher readiness", () => {
  beforeEach(() => {
    resetRunnerTestState();
    mocks.useFakeRuntime = true;
    mocks.startGatewayClientWhenEventLoopReady.mockResolvedValueOnce({
      ready: true,
      aborted: false,
      elapsedMs: 0,
      maxDriftMs: 0,
      checks: 1,
    });
    send.mockClear();
    vi.stubEnv("OPENCLAW_STATE_DIR", temporary.make("node-runner-launcher-"));
    vi.stubEnv("OPENCLAW_NO_RESPAWN", undefined);
    originalLauncherProperties = new Map(
      launcherProperties.map((key) => [key, Object.getOwnPropertyDescriptor(process, key)]),
    );
    Object.defineProperties(process, {
      [launcherChildMarker]: { configurable: true, value: true },
      connected: { configurable: true, value: true },
      send: { configurable: true, value: send },
    });
  });

  afterEach(() => {
    for (const [key, descriptor] of originalLauncherProperties) {
      if (descriptor) {
        Object.defineProperty(process, key, descriptor);
      } else {
        Reflect.deleteProperty(process, key);
      }
    }
    vi.unstubAllEnvs();
  });

  it.each([
    {
      label: "TLS, a context path, and process-local worker hosting",
      gateway: {
        host: "2001:db8::10",
        port: 8443,
        tls: true,
        tlsFingerprint: "ab".repeat(32),
        contextPath: "/openclaw-gw",
      },
      sharing: true,
      commands: ["fixture.list", "fixture.read"],
      forceWorkerRuns: true,
      desktopSharingEnabled: true,
      companion: true,
      endpointArgs: ["--host", "2001:db8::10", "--port", "8443"],
      optionArgs: [
        "--tls",
        "--share-installed-apps",
        "--context-path",
        "/openclaw-gw",
        "--tls-fingerprint",
        "ab".repeat(32),
        "--commands",
        "fixture.list,fixture.read",
        "--session-host",
        "--desktop-sharing",
        "--auth-from-env",
        "--parent-stdin",
      ],
    },
    {
      label: "plaintext and the restored full command surface",
      gateway: { host: "127.0.0.1", port: 18789, tls: false },
      sharing: false,
      commands: undefined,
      forceWorkerRuns: false,
      desktopSharingEnabled: false,
      companion: false,
      endpointArgs: ["--host", "127.0.0.1", "--port", "18789"],
      optionArgs: ["--no-tls", "--no-share-installed-apps", "--no-desktop-sharing"],
    },
  ])("restarts with effective options for $label without replaying pairing", async (entry) => {
    const effectiveConfig = {
      version: 1 as const,
      nodeId: "persisted-node-id",
      displayName: "Persisted Node",
      gateway: entry.gateway,
      installedAppsSharing: entry.sharing,
      commands: entry.commands,
    };
    mocks.configureNodeHost.mockResolvedValueOnce(effectiveConfig);

    await withRunningNodeHost(
      {
        gatewayBootstrapToken: "one-use-bootstrap-token",
        preferGatewayBootstrapToken: true,
        forceWorkerRuns: entry.forceWorkerRuns,
        desktopSharingEnabled: entry.desktopSharingEnabled,
        gatewayAuthFromEnv: entry.companion,
        parentStdin: entry.companion,
        allCommands: entry.commands === undefined,
      },
      async () => {
        hello();
        await vi.waitFor(() =>
          expect(send).toHaveBeenCalledWith(
            { type: "openclaw.node.ready", version: VERSION },
            expect.any(Function),
          ),
        );

        expect(send.mock.calls.map(([message]) => message)).toEqual([
          {
            type: "openclaw.node.restart-args",
            argv: [
              "node",
              "run",
              ...entry.endpointArgs,
              "--node-id",
              "persisted-node-id",
              "--display-name",
              "Persisted Node",
              ...entry.optionArgs,
            ],
          },
          { type: "openclaw.node.ready", version: VERSION },
        ]);
      },
    );
  });

  it("does not signal launcher readiness for service enrollment", async () => {
    await withRunningNodeHost({ stopAfterFirstConnect: true }, async ({ running, stop }) => {
      hello();
      stop();
      await running;

      expect(send).not.toHaveBeenCalled();
    });
  });
});
