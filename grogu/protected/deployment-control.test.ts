import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as yieldControl } from "node:timers/promises";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  callProtectedDeploymentControl,
  callProtectedSeatsAeroLogin,
  createProtectedDeploymentControl,
  ownerConnectionsStatusAction,
  readProtectedInstalledOwnerConnectionsStatus,
  seatsAeroLoginAction,
} from "./deployment-control.js";

async function fixture(
  t: TestContext,
  handle: Parameters<typeof createProtectedDeploymentControl>[1],
) {
  let control: Awaited<ReturnType<typeof createProtectedDeploymentControl>> | undefined = undefined;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= control?.close() ?? Promise.resolve());
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    t.after(async () => {
      await close();
      cleanup();
    }),
  );
  const directory = tempDirs.make("gctl-");
  await chmod(directory, 0o700);
  const socketPath = path.join(directory, "control.sock");
  control = await createProtectedDeploymentControl(socketPath, handle);
  return { directory, socketPath, close };
}

test("private Seats.aero control delivers the URL before completion and cancels on disconnect", async (t) => {
  const url = "https://seats.aero/mcp/oauth/authorize";
  const resumed = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const f = await fixture(t, async (action, signal, publish) => {
    assert.equal(action, seatsAeroLoginAction);
    signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
    publish(url);
    await resumed.promise;
    signal.throwIfAborted();
    return { status: "connected" };
  });
  const controller = new AbortController();
  const received = Promise.withResolvers<string>();
  const result = callProtectedSeatsAeroLogin(f.socketPath, controller.signal, received.resolve);
  try {
    assert.equal(await Promise.race([received.promise, result]), url);
    controller.abort();
    await assert.rejects(result, { name: "AbortError" });
    await disconnected.promise;
  } finally {
    resumed.resolve();
  }
  assert.deepEqual(
    await callProtectedSeatsAeroLogin(f.socketPath, new AbortController().signal, (next) =>
      assert.equal(next, url),
    ),
    { status: "connected" },
  );
});

test("private runtime control carries only fixed empty operations", async (t) => {
  const actions: string[] = [];
  const f = await fixture(t, async (action, signal) => {
    signal.throwIfAborted();
    actions.push(action);
    return { operation: action };
  });
  assert.equal((await lstat(f.socketPath)).mode & 0o777, 0o600);
  const operations = [
    "member-worker-acceptance",
    "drain",
    "qualify-owner-copilot",
    "host-storage-alert-20",
    "host-storage-alert-30",
    "host-storage-alert-20-quarantined",
    "host-storage-alert-30-quarantined",
    "worker-storage-alert-warning",
    "worker-storage-alert-critical",
  ];
  for (const action of operations) {
    assert.deepEqual(await callProtectedDeploymentControl(f.socketPath, action), {
      operation: action,
    });
  }
  assert.deepEqual(actions, operations);
  assert.throws(
    () => callProtectedDeploymentControl(f.socketPath, "qualify-owner-copilot", "entry"),
    /Unknown/u,
  );
  for (const action of ["execute", "begin", "ready", "status"]) {
    assert.throws(() => callProtectedDeploymentControl(f.socketPath, action), /Unknown/u);
  }
});

test("candidate reads current owner connector status without accepting credentials", async (t) => {
  const connections = [
    { id: "owner-gmail", kind: "gmail", state: "connected" },
    { id: "fixture-messages", kind: "seaglass", state: "connected" },
  ];
  let result: unknown = { connections };
  const f = await fixture(t, async (action, signal) => {
    assert.equal(action, ownerConnectionsStatusAction);
    signal.throwIfAborted();
    return result;
  });
  const read = () => readProtectedInstalledOwnerConnectionsStatus(f.socketPath);
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "-e",
    `import path from "node:path";
     await import(path.resolve("scripts/tsx.mjs"));
     const { readProtectedInstalledOwnerConnectionsStatus } = await import(
       path.resolve("grogu/protected/deployment-control.ts")
     );
     console.log(JSON.stringify(await readProtectedInstalledOwnerConnectionsStatus(process.argv[1])));`,
    f.socketPath,
  ]);
  assert.deepEqual(JSON.parse(stdout), { connections });
  result = {
    connections: [{ ...connections[0], state: "disconnected", nextStep: { kind: "sign_in" } }],
  };
  assert.deepEqual(await read(), result);
  result = { connections, accessToken: "synthetic-must-not-be-accepted" };
  await assert.rejects(read(), /status was invalid/u);
  assert.throws(
    () => callProtectedDeploymentControl(f.socketPath, ownerConnectionsStatusAction, "entry"),
    /Unknown/u,
  );
});

test("private control rejects methods, payloads and caller-selected options before dispatch", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls += 1;
    return {};
  });
  const cases = [
    { method: "GET", route: "/member-worker-acceptance" },
    { method: "POST", route: "/member-worker-acceptance?runId=chosen" },
    { method: "POST", route: "/qualify-owner-copilot?profile=chosen" },
    { method: "POST", route: "/owner-connections-status?profile=chosen" },
    { method: "POST", route: "/host-storage-alert-30?profile=chosen" },
    { method: "POST", route: "/host-storage-alert-25" },
    { method: "POST", route: "/execute" },
    { method: "POST", route: "/begin" },
    { method: "POST", route: "/ready" },
    { method: "POST", route: "/status" },
    { method: "POST", route: "/begin?target=entry" },
    { method: "POST", route: "/member-worker-acceptance/", body: "" },
    {
      method: "POST",
      route: "/qualify-owner-copilot",
      headers: { "content-length": "1" },
      body: "x",
    },
    {
      method: "POST",
      route: "/member-worker-acceptance",
      headers: { "transfer-encoding": "chunked" },
      body: "",
    },
  ];
  for (const entry of cases) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        {
          socketPath: f.socketPath,
          path: entry.route,
          method: entry.method,
          headers: entry.headers,
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
        },
      );
      request.once("error", reject);
      request.end(entry.body);
    });
    assert.equal(status, 404);
  }
  assert.equal(calls, 0);
  await assert.rejects(
    createProtectedDeploymentControl(f.socketPath, async () => ({})),
    /Another process/u,
  );
  await chmod(f.directory, 0o755);
  await assert.rejects(
    createProtectedDeploymentControl(path.join(f.directory, "other.sock"), async () => ({})),
    /private service-owned/u,
  );
  await chmod(f.directory, 0o700);
});

test("invalid, oversized and failed private results refuse without success-shaped responses", async (t) => {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  const values: unknown[] = [undefined, 1n, circular, "x".repeat(64_001)];
  const f = await fixture(t, async () => {
    if (!values.length) {
      throw new Error("Private handler failure.");
    }
    return values.shift();
  });
  for (let index = 0; index < 5; index += 1) {
    await assert.rejects(
      callProtectedDeploymentControl(f.socketPath, "member-worker-acceptance"),
      /refused/u,
    );
  }
});

for (const disconnect of [false, true]) {
  test(`private control ${disconnect ? "disconnect" : "shutdown"} cancels and joins owned cleanup`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const f = await fixture(t, async (_action, signal) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      entered.resolve();
      await cleanup.promise;
      signal.throwIfAborted();
      return {};
    });
    const request = httpRequest({
      socketPath: f.socketPath,
      path: "/member-worker-acceptance",
      method: "POST",
    });
    request.on("error", () => {});
    request.on("response", (response) => response.resume());
    request.end();
    await entered.promise;
    if (disconnect) {
      request.destroy();
      await aborted.promise;
    }
    let settled = false;
    const closing = f.close().then(() => {
      settled = true;
    });
    await aborted.promise;
    await yieldControl();
    assert.equal(settled, false);
    cleanup.resolve();
    await closing;
    assert.equal(settled, true);
  });
}
