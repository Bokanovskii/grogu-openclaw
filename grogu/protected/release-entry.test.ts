import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { waitForAbortSignal } from "../../src/infra/abort-signal.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createProtectedChatDisclosures,
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
  targetDisclosureHeader,
} from "./chat-disclosures.js";
import {
  callProtectedDeploymentControl,
  createProtectedDeploymentControl,
  createProtectedProxyDisclosureRegistrar,
  createProtectedRuntimeDisclosureTransport,
  readProtectedEntryDisclosure,
} from "./deployment-control.js";
import { protectedListenerReadyHeader } from "./maintenance.js";
import {
  createProtectedEntryDisclosures,
  createProtectedReleaseEntry,
  createProtectedTunnelObserver,
  inspectProtectedReleaseCustody,
} from "./release-entry.js";
import {
  createProtectedServer,
  protectedStreamProbeHeader,
  type OnProtectedResponseSettled,
} from "./server.js";

void test("tunnel readiness records one failure per observed drop", async () => {
  const failures: string[] = [];
  let up: boolean | undefined = false;
  const observe = createProtectedTunnelObserver(
    async () => {
      if (up === undefined) {
        throw new TypeError("Synthetic connection refusal");
      }
      return new Response(null, { status: up ? 200 : 503 });
    },
    async (reason) => {
      failures.push(reason);
    },
  );
  for (const state of [false, true, false, false, true, undefined, undefined]) {
    up = state;
    await observe();
  }
  assert.deepEqual(failures, ["tunnel_not_ready", "tunnel_probe_unreachable"]);
});

async function listen(t: TestContext, server: Server, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }));
  t.after(close);
  return { port: address.port, url: `http://127.0.0.1:${address.port}`, close };
}

void test(
  "the live entry fence brackets the exact local guard across TCP delivery",
  { timeout: 10_000 },
  async (t) => {
    const origin = "https://synthetic.example";
    // openclaw-temp-dir: allow the real Unix control socket needs a short, private directory.
    const directory = await mkdtemp(path.join(tmpdir(), "gdf-"));
    const socketPath = path.join(directory, "entry.sock");
    const target = { ownerProfileId: "owner", chatId: "shared" };
    const other = { ...target, ownerProfileId: "other" };
    const local = createProtectedChatDisclosures();
    const transport = createProtectedRuntimeDisclosureTransport(socketPath);
    const legacyRegister = createProtectedProxyDisclosureRegistrar(socketPath);
    const allowMulti = createDeferredCore();
    const multiRegistered = createDeferredCore();
    const runtimeSettled = createDeferredCore();
    const respond =
      (register: typeof legacyRegister, disclosures = local) =>
      async (request: Request, onSettled: OnProtectedResponseSettled) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/healthz") {
          return Response.json({ ready: true });
        }
        const hold = register(request);
        if (pathname === "/unknown") {
          return new Response("synthetic delivery");
        }
        const exact = ["/other", "/multi", "/legacy"].includes(pathname) ? other : target;
        const kind = pathname === "/export" || pathname === "/multi" ? "export" : undefined;
        if (!disclosures.tryHold(exact, onSettled, kind)) {
          return new Response("local closed", { status: 503 });
        }
        try {
          await hold?.(exact, kind);
        } catch {
          return new Response("entry closed", { status: 503 });
        }
        if (pathname === "/multi") {
          multiRegistered.resolve();
          await allowMulti.promise;
          if (!disclosures.tryHold(target, onSettled, "export")) {
            return new Response("later target closed", { status: 503 });
          }
          await hold?.(target, "export");
        }
        if (pathname === "/pending") {
          onSettled(runtimeSettled.resolve);
        }
        return new Response("synthetic delivery");
      };
    let beforeLocal: ((signal: AbortSignal) => Promise<void>) | undefined;
    let localClosed = createDeferredCore();
    const app = transport.bind(
      {
        fetch: respond(transport.register),
        chatDisclosures: {
          async closeTrackedAdmission(exact, signal, mode) {
            await beforeLocal?.(signal);
            const result = await local.closeTrackedAdmission(exact, signal, mode);
            localClosed.resolve();
            return result;
          },
        },
      },
      t.signal,
    );
    const runtime = await listen(t, createProtectedServer(origin, app.fetch));
    const legacy = await listen(
      t,
      createProtectedServer(origin, respond(legacyRegister, createProtectedChatDisclosures())),
    );
    const pending = new Map(
      ["/pending", "/legacy", "/unknown", "/export", "/cancel-fence"].map((route) => [
        route,
        { finish: createDeferredCore(), settled: createDeferredCore() },
      ]),
    );
    const startEntry = async (enableFence = true) => {
      const disclosures = createProtectedEntryDisclosures();
      const entry = createProtectedReleaseEntry({
        origin,
        runtimeUrl: runtime.url,
        disclosures,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const upstream = await fetch(
            ["/legacy", "/mixed", "/unknown"].includes(url.pathname)
              ? `${legacy.url}${url.pathname === "/mixed" ? "/legacy" : url.pathname}`
              : input,
            init,
          );
          const pause = pending.get(url.pathname);
          if (!pause) {
            return upstream;
          }
          const bytes = await upstream.text();
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(Buffer.from("public: "));
              },
              async pull(controller) {
                await pause.finish.promise;
                controller.enqueue(Buffer.from(bytes));
                controller.close();
              },
            }),
            { headers: upstream.headers },
          );
        },
      });
      const control = await createProtectedDeploymentControl(
        socketPath,
        entry.control,
        "entry",
        disclosures,
        enableFence ? entry.closeDisclosureAdmission : undefined,
      );
      const publicServer = await listen(
        t,
        createProtectedServer(origin, (request, onSettled) => {
          const pause = pending.get(new URL(request.url).pathname);
          if (pause) {
            onSettled(pause.settled.resolve);
          }
          return entry.fetch(request, onSettled);
        }),
      );
      return { control, publicServer };
    };
    let running = await startEntry();
    t.after(async () => {
      allowMulti.resolve();
      for (const pause of pending.values()) {
        pause.finish.resolve();
      }
      await running.control.close();
      await rm(directory, { recursive: true });
    });
    const get = (route: string) => fetch(`${running.publicServer.url}${route}`);
    const settle = async (route: string, response: Response) => {
      const pause = pending.get(route)!;
      pause.finish.resolve();
      assert.equal(await response.text(), "public: synthetic delivery");
      await pause.settled.promise;
    };
    const acquire = (use: Parameters<typeof app.withClosedAdmission>[2], signal = t.signal) => {
      localClosed = createDeferredCore();
      const result = app.withClosedAdmission(target, signal, use, "refuse_active_writes");
      return { localClosed: localClosed.promise, result };
    };
    const close = async () => {
      await running.control.close();
      await running.publicServer.close();
    };

    const oldExport = await get("/export");
    assert.equal(local.hasActive(target), false);
    assert.deepEqual(
      await app.withClosedAdmission(
        target,
        t.signal,
        async () => assert.fail("A publicly delivering export must refuse the close."),
        "refuse_active_writes",
      ),
      { status: "exporting" },
    );
    await settle("/export", oldExport);

    const publicPending = await get("/pending");
    await runtimeSettled.promise;
    assert.equal(local.hasActive(target), false);
    const legacyPending = await get("/legacy");
    assert.equal(await readProtectedEntryDisclosure(socketPath, other), "active");
    const unknownPending = await get("/unknown");
    const multi = get("/multi");
    await multiRegistered.promise;

    let releasedAll = false;
    const ready = createDeferredCore<(exact: typeof target) => void>();
    const finish = createDeferredCore();
    const entryClosed = createDeferredCore();
    const startLocal = createDeferredCore();
    beforeLocal = async (signal) => {
      entryClosed.resolve();
      await Promise.race([startLocal.promise, waitForAbortSignal(signal)]);
    };
    const lease = acquire(async ({ assertCurrent, signal }) => {
      ready.resolve(assertCurrent);
      assert.equal(releasedAll, true, "No ready lease while either public response is unsettled.");
      await Promise.race([finish.promise, waitForAbortSignal(signal)]);
      return "used";
    });
    await entryClosed.promise;
    assert.equal(await (await get("/exact")).text(), "entry closed");
    beforeLocal = undefined;
    startLocal.resolve();
    await lease.localClosed;
    assert.equal(await (await get("/exact")).text(), "local closed");
    const unrelated = await get("/other");
    assert.equal(unrelated.headers.has(runtimeDisclosureHeader), false);
    assert.equal(await unrelated.text(), "synthetic delivery");
    assert.deepEqual(await callProtectedDeploymentControl(socketPath, "probe", "entry"), {
      maintenance: false,
      runtime: "ready",
    });
    // Another legacy response, even with an unrelated hold, cannot pass the generation fence.
    const mixed = await get("/mixed");
    assert.equal(mixed.status, 503);
    assert.doesNotMatch(await mixed.text(), /synthetic delivery/u);
    allowMulti.resolve();
    assert.equal(await (await multi).text(), "later target closed");
    await settle("/pending", publicPending);
    await settle("/legacy", legacyPending);
    releasedAll = true;
    await settle("/unknown", unknownPending);
    const assertFirstLease = await ready.promise;
    assertFirstLease(target);
    assert.throws(() => assertFirstLease(other), /does not own/u);
    finish.resolve();
    assert.deepEqual(await lease.result, { status: "completed", value: "used" });
    assert.throws(() => assertFirstLease(target));
    assert.equal(await (await get("/exact")).text(), "synthetic delivery");

    const cancelPending = await get("/cancel-fence");
    const cancelled = new AbortController();
    const cancel = acquire(
      async () => assert.fail("A canceled lease cannot become ready."),
      cancelled.signal,
    );
    const cancelledResult = assert.rejects(cancel.result);
    await cancel.localClosed;
    cancelled.abort();
    await cancelledResult;
    assert.equal(await (await get("/exact")).text(), "synthetic delivery");
    await settle("/cancel-fence", cancelPending);

    const foreign = transport.bind(
      { fetch: respond(transport.register), chatDisclosures: local },
      t.signal,
    );
    await assert.rejects(
      foreign.withClosedAdmission(
        target,
        t.signal,
        async () => assert.fail("A different runtime generation cannot become ready."),
        "refuse_active_writes",
      ),
    );

    const holding = createDeferredCore();
    const disconnect = acquire(async ({ signal, assertCurrent }) => {
      holding.resolve();
      await waitForAbortSignal(signal);
      assert.throws(() => assertCurrent(target), { status: 503, code: "unavailable" });
    });
    const disconnected = assert.rejects(disconnect.result, { status: 503, code: "unavailable" });
    await holding.promise;
    await close();
    await disconnected;
    running = await startEntry(false);
    await assert.rejects(
      app.withClosedAdmission(
        target,
        t.signal,
        async () => assert.fail("A legacy entry cannot confirm closure."),
        "refuse_active_writes",
      ),
    );
    assert.equal(await (await get("/exact")).text(), "synthetic delivery");
    await close();
    running = await startEntry();
    await app.withClosedAdmission(
      target,
      t.signal,
      async ({ assertCurrent }) => assertCurrent(target),
      "refuse_active_writes",
    );
    assert.throws(() => assertFirstLease(target));
  },
);

void test("stable status survives runtime shutdown and clears only on verified readiness", async () => {
  let available = true;
  let ready = false;
  let writes = 0;
  const pendingRead = createDeferredCore<Response>();
  const entry = createProtectedReleaseEntry({
    origin: "https://synthetic.example",
    runtimeUrl: "http://127.0.0.1:19791",
    fetch: async (input, init) => {
      if (!available) {
        throw new Error("Synthetic offline runtime.");
      }
      if (String(input).endsWith("/healthz")) {
        return Response.json({ ready }, { status: ready ? 200 : 503 });
      }
      if (String(input).endsWith("/feedback")) {
        return pendingRead.promise;
      }
      if (init?.method === "POST") {
        writes++;
      }
      return Response.json({ forwarded: true });
    },
  });

  const request = (route: string, method = "GET") =>
    new Request(`https://synthetic.example${route}`, { method });
  const status = async () =>
    (await entry.fetch(request("/api/protected/v1/service-status"))).json();
  assert.deepEqual(await status(), { status: "unavailable" });
  const feedback = entry.fetch(request("/api/protected/v1/chats/chat/feedback"));
  await entry.control("begin");
  pendingRead.resolve(Response.json({ error: { code: "unauthorized" } }, { status: 401 }));
  const refused = await feedback;
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).error.code, "service_maintenance");
  assert.equal((await entry.fetch(request("/api/protected/v1/chats/chat/feedback"))).status, 503);
  assert.equal((await entry.fetch(request("/api/protected/v1/chats/chat"))).status, 200);
  assert.equal((await entry.fetch(request("/api/protected/v1/chats", "POST"))).status, 503);
  assert.equal(writes, 0);
  assert.equal((await entry.fetch(request("/api/protected/v1/logout", "POST"))).status, 200);
  available = false;
  assert.deepEqual(await status(), { status: "maintenance" });
  assert.equal((await entry.fetch(request("/api/protected/v1/chats"))).status, 503);
  await assert.rejects(entry.control("ready"), /not ready/u);
  available = true;
  assert.deepEqual(await status(), { status: "maintenance" });
  await assert.rejects(entry.control("ready"), /not ready/u);
  ready = true;
  await entry.control("ready");
  assert.deepEqual(await status(), { status: "ready" });
  assert.equal((await entry.fetch(request("/api/protected/v1/chats", "POST"))).status, 200);
  entry.stop();
  const stopped = await entry.fetch(request("/api/protected/v1/chats/chat"));
  assert.equal(stopped.status, 503);
  assert.equal((await stopped.json()).error.code, "service_maintenance");
});

void test("a cold entry reopens Sends only after public readiness and owner custody both clear", async (t) => {
  const dirs = createTempDirTracker();
  t.after(dirs.cleanup);
  const home = dirs.make("grogu-release-boot-");
  const releases = path.join(home, "releases");
  const lock = path.join(home, "release.lock");
  const upgrade = path.join(home, "entry-upgrade");
  const adoption = path.join(home, ".grogu-release-adoption.interrupted");
  const generation = path.join(releases, "generation.json");
  let guestReady = false;
  const healthProbed = createDeferredCore();
  const healthResponse = createDeferredCore();
  let holdProbe = false;
  const origin = "https://synthetic.example";
  const entry = createProtectedReleaseEntry({
    origin,
    runtimeUrl: "http://127.0.0.1:19791",
    initialMaintenance: true,
    releaseCustody: () => inspectProtectedReleaseCustody(releases, lock, upgrade),
    fetch: async (input) => {
      if (String(input).endsWith("/healthz")) {
        if (holdProbe) {
          healthProbed.resolve();
          await healthResponse.promise;
        }
        return Response.json(
          { ready: guestReady },
          {
            status: guestReady ? 200 : 503,
            headers: { [protectedListenerReadyHeader]: "true" },
          },
        );
      }
      return Response.json({ accepted: true });
    },
  });
  const send = () =>
    entry.fetch(new Request(`${origin}/api/protected/v1/chats/probe/turns`, { method: "POST" }));
  await entry.reconcileMaintenance(0);
  assert.equal((await send()).status, 503);

  guestReady = true;
  holdProbe = true;
  const checking = entry.reconcileMaintenance(10_000);
  await healthProbed.promise;
  await mkdir(lock);
  healthResponse.resolve();
  await checking;
  assert.equal((await send()).status, 503);

  await mkdir(releases);
  await writeFile(generation, "{}");
  await rm(lock, { recursive: true });
  await entry.reconcileMaintenance(20_000);
  assert.equal((await send()).status, 503);
  await rm(generation);
  await rm(releases, { recursive: true });
  await mkdir(adoption);
  await entry.reconcileMaintenance(30_000);
  assert.equal((await send()).status, 503);
  await rm(adoption, { recursive: true });
  await entry.reconcileMaintenance(40_000);
  assert.deepEqual(await (await send()).json(), { accepted: true });

  await entry.control("begin");
  await entry.reconcileMaintenance(50_000);
  assert.equal(
    (await send()).status,
    503,
    "an explicit release is never reopened by boot recovery",
  );
});

void test("unowned maintenance alerts at the entry without a turn reaching the runtime", async (t) => {
  const alerts: Array<{
    at: string;
    event: string;
    source: string;
    reason: string;
    elapsedMs: number;
  }> = [];
  t.mock.method(process.stderr, "write", (line: string) => {
    if (line.startsWith('{"event":"protected-maintenance-unowned"')) {
      alerts.push(JSON.parse(line));
    }
    return true;
  });
  let locked = true;
  const entry = createProtectedReleaseEntry({
    origin: "https://synthetic.example",
    runtimeUrl: "http://127.0.0.1:19791",
    initialMaintenance: true,
    releaseCustody: () => (locked ? "locked" : "unsettled"),
    fetch: async () => assert.fail("An unsettled deployment must not probe or forward requests."),
  });
  await entry.reconcileMaintenance(0);
  await entry.reconcileMaintenance(400_000);
  assert.equal(alerts.length, 0);
  locked = false;
  await entry.reconcileMaintenance(410_000);
  await entry.reconcileMaintenance(709_999);
  assert.equal(alerts.length, 0);
  await entry.reconcileMaintenance(710_000);
  await entry.reconcileMaintenance(800_000);
  assert.deepEqual(
    alerts.map(({ at, ...alert }) => {
      assert.ok(Number.isFinite(Date.parse(at)));
      return alert;
    }),
    [
      {
        event: "protected-maintenance-unowned",
        source: "entry",
        reason: "unsettled",
        elapsedMs: 300_000,
      },
    ],
  );
});

void test("worker outage changes public health without blocking release maintenance control", async (t) => {
  let guestReady = false;
  let runtimeOffline = false;
  const logs: Array<{ source: string; reason: string; at: string }> = [];
  t.mock.method(process.stderr, "write", (line: string) => {
    if (line.startsWith('{"event":"protected-readiness-503"')) {
      logs.push(JSON.parse(line));
    }
    return true;
  });
  const entry = createProtectedReleaseEntry({
    origin: "https://synthetic.example",
    runtimeUrl: "http://127.0.0.1:19791",
    initialMaintenance: true,
    fetch: async () => {
      if (runtimeOffline) {
        throw new Error("Synthetic private runtime error.");
      }
      return Response.json(
        { ready: guestReady },
        { status: guestReady ? 200 : 503, headers: { [protectedListenerReadyHeader]: "true" } },
      );
    },
  });
  const health = () => entry.fetch(new Request("https://synthetic.example/healthz"));
  const status = () =>
    entry.fetch(new Request("https://synthetic.example/api/protected/v1/service-status"));
  assert.deepEqual(await entry.control("probe"), { maintenance: true, runtime: "ready" });
  assert.deepEqual(await (await status()).json(), { status: "maintenance" });
  assert.equal((await health()).status, 503);
  await entry.control("ready");
  assert.deepEqual(await entry.control("status"), { status: "ready" });
  assert.equal((await health()).status, 503);
  assert.equal((await health()).status, 503);
  assert.deepEqual(await (await status()).json(), { status: "unavailable" });
  runtimeOffline = true;
  assert.equal((await health()).status, 503);
  runtimeOffline = false;
  guestReady = true;
  assert.equal((await health()).status, 200);
  assert.deepEqual(await (await status()).json(), { status: "ready" });
  assert.deepEqual(
    logs.map(({ source, reason }) => [source, reason]),
    [
      ["entry", "maintenance"],
      ["entry", "worker-unavailable"],
      ["entry", "worker-unavailable"],
      ["entry", "runtime-unreachable"],
    ],
  );
  assert(logs.every(({ at }) => Number.isFinite(Date.parse(at))));
});

void test("proxy preserves request authority, query, downloads and accepted stream bytes", async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  let seen: { url: string; init?: RequestInit } | undefined;
  const entry = createProtectedReleaseEntry({
    origin: "https://synthetic.example",
    runtimeUrl: "http://127.0.0.1:19791",
    fetch: async (input, init) => {
      seen = { url: String(input), init };
      return new Response(stream.readable, {
        headers: {
          "content-type": "application/x-ndjson",
          "content-disposition": "attachment; filename=synthetic.ndjson",
          "x-content-type-options": "nosniff",
        },
      });
    },
  });
  const response = await entry.fetch(
    new Request("https://synthetic.example/api/protected/v1/files/a?cursor=b", {
      headers: {
        "cf-access-jwt-assertion": "synthetic",
        "x-grogu-profile": "synthetic-profile",
        [proxyDisclosureHeader]: randomUUID(),
      },
    }),
  );
  await entry.control("begin");
  assert.equal(seen?.url, "http://127.0.0.1:19791/api/protected/v1/files/a?cursor=b");
  assert.equal(new Headers(seen?.init?.headers).get("cf-access-jwt-assertion"), "synthetic");
  assert.equal(new Headers(seen?.init?.headers).get("x-grogu-profile"), "synthetic-profile");
  assert.equal(new Headers(seen?.init?.headers).has(proxyDisclosureHeader), false);
  assert.equal(
    response.headers.get("content-disposition"),
    "attachment; filename=synthetic.ndjson",
  );
  const bytes = response.text();
  await writer.write(new TextEncoder().encode('{"type":"delta","text":"retained"}\n'));
  await writer.close();
  assert.equal(await bytes, '{"type":"delta","text":"retained"}\n');
});

void test("a probed turn flushes its first visible frame through both sockets before completion", async (t) => {
  const origin = "https://synthetic.example";
  const requestId = randomUUID();
  const visible = createDeferredCore<void>();
  const done = createDeferredCore<void>();
  const flushes: Array<{
    hop: string;
    requestId: string;
    ingressUnixMs: number;
    flushUnixMs: number;
  }> = [];
  t.mock.method(console, "info", (label: string, line: string) => {
    if (label === "[protected-stream-probe]") {
      flushes.push(JSON.parse(line));
    }
  });
  const encoder = new TextEncoder();
  const first = '{"type":"reasoning","text":"\u00e9"}\n';
  const firstBytes = encoder.encode(first);
  const split = firstBytes.indexOf(0xc3) + 1;
  const prefix = '{"type":"start"}\n{"type":"reasoning","text":" "}\n';
  const runtime = await listen(
    t,
    createProtectedServer(
      origin,
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode(prefix));
              await visible.promise;
              controller.enqueue(firstBytes.subarray(0, split));
              controller.enqueue(firstBytes.subarray(split));
              await done.promise;
              controller.enqueue(encoder.encode('{"type":"delta","text":"later"}\n'));
              controller.close();
            },
          }),
          {
            headers: {
              "content-type": "application/x-ndjson",
              [protectedStreamProbeHeader]: requestId,
            },
          },
        ),
      undefined,
      "runtime-proxy",
    ),
  );
  const proxy = createProtectedReleaseEntry({ origin, runtimeUrl: runtime.url, fetch });
  const entry = await listen(t, createProtectedServer(origin, proxy.fetch, undefined, "entry"));
  t.after(() => {
    visible.resolve();
    done.resolve();
  });
  const response = await fetch(`${entry.url}/api/protected/v1/first-turns`, {
    method: "POST",
    headers: { [protectedStreamProbeHeader]: "1" },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.headers.has(protectedStreamProbeHeader), false);
  assert.ok(response.body);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const readFrame = async (expected: string) => {
    let bytes = "";
    while (bytes.length < expected.length) {
      const next = await reader.read();
      assert.equal(next.done, false);
      bytes += next.value;
    }
    assert.equal(bytes, expected);
  };
  await readFrame(prefix);
  assert.equal(flushes.length, 0);
  visible.resolve();
  await readFrame(first);
  assert.deepEqual(
    flushes.map((row) => [row.hop, row.requestId]),
    [
      ["runtime-proxy", requestId],
      ["entry", requestId],
    ],
  );
  assert.ok(flushes.every(({ ingressUnixMs, flushUnixMs }) => flushUnixMs >= ingressUnixMs));
  done.resolve();
  assert.deepEqual(await reader.read(), {
    value: '{"type":"delta","text":"later"}\n',
    done: false,
  });
  assert.equal((await reader.read()).done, true);
  assert.equal(flushes.length, 2);
});

void test("public disclosure holds survive overlapping delivery and runtime restart", async (t) => {
  const origin = "https://synthetic.example";
  const directory = await mkdtemp(path.join(tmpdir(), "gde-"));
  const socketPath = path.join(directory, "entry.sock");
  const disclosures = createProtectedEntryDisclosures();
  const control = await createProtectedDeploymentControl(
    socketPath,
    async () => ({ status: "ready" }),
    "entry",
    disclosures,
  );
  t.after(async () => {
    await control.close();
    await rm(directory, { recursive: true });
  });
  const target = { ownerProfileId: "owner", chatId: "shared" };
  const other = { ...target, ownerProfileId: "other" };
  const backend = () => {
    const local = createProtectedChatDisclosures();
    const registrar = createProtectedProxyDisclosureRegistrar(socketPath);
    const server = createProtectedServer(origin, async (request, onSettled) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/legacy") {
        return new Response("legacy");
      }
      const holdAtEntry = registrar(request);
      assert.equal(request.headers.has(proxyDisclosureHeader), false);
      assert.equal(local.tryHold(target, onSettled), true);
      await holdAtEntry?.(target);
      if (pathname === "/handler-error") {
        throw new Error("Synthetic handler failure.");
      }
      if (pathname === "/body-error") {
        return new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error("Synthetic source body failure."));
            },
          }),
        );
      }
      return new Response("synthetic chat");
    });
    return { server, local };
  };
  const firstBackend = backend();
  const runtime = await listen(t, firstBackend.server);
  const pause = () => ({
    resume: createDeferredCore<void>(),
    canceled: createDeferredCore<void>(),
    cancelCleanup: createDeferredCore<void>(),
    settled: createDeferredCore<void>(),
    runtimeId: createDeferredCore<string | null>(),
  });
  const paused = new Map([
    ["/finish", pause()],
    ["/cancel", pause()],
    ["/legacy", pause()],
  ]);
  const finish = paused.get("/finish")!;
  const cancel = paused.get("/cancel")!;
  const legacy = paused.get("/legacy")!;
  const clientAbort = new AbortController();
  const entry = createProtectedReleaseEntry({
    origin,
    runtimeUrl: runtime.url,
    disclosures,
    fetch: async (input, init) => {
      const state = paused.get(new URL(String(input)).pathname);
      if (!state) {
        return fetch(input, init);
      }
      const requestHeaders = new Headers(init?.headers);
      assert.equal(requestHeaders.has(runtimeDisclosureHeader), false);
      assert.equal(requestHeaders.has(targetDisclosureHeader), false);
      const id = requestHeaders.get(proxyDisclosureHeader);
      state.runtimeId.resolve(id);
      const body = await (await fetch(input, init)).text();
      init?.signal?.addEventListener("abort", () => state.resume.resolve(), { once: true });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("public: "));
          },
          async pull(controller) {
            await state.resume.promise;
            controller.enqueue(Buffer.from(body));
            if (!init?.signal?.aborted) {
              controller.close();
            }
          },
          cancel() {
            state.canceled.resolve();
            state.resume.resolve();
            return state.cancelCleanup.promise;
          },
        }),
        { headers: { [proxyDisclosureHeader]: "private", [runtimeDisclosureHeader]: "private" } },
      );
    },
  });
  const publicServer = await listen(
    t,
    createProtectedServer(origin, (request, onSettled) =>
      entry.fetch(request, (release) =>
        onSettled(() => {
          release();
          paused.get(new URL(request.url).pathname)?.settled.resolve();
        }),
      ),
    ),
  );
  t.after(() => {
    clientAbort.abort();
    for (const state of paused.values()) {
      state.resume.resolve();
      state.cancelCleanup.resolve();
    }
  });
  const status = (chat = target) => readProtectedEntryDisclosure(socketPath, chat);
  const supplied = randomUUID();
  const finishResponse = await fetch(`${publicServer.url}/finish`, {
    headers: {
      [proxyDisclosureHeader]: supplied,
      [runtimeDisclosureHeader]: randomUUID(),
      [targetDisclosureHeader]: "forged",
    },
  });
  assert.equal(finishResponse.headers.has(proxyDisclosureHeader), false);
  assert.equal(finishResponse.headers.has(runtimeDisclosureHeader), false);
  const minted = await finish.runtimeId.promise;
  assert.ok(minted && minted !== supplied);
  assert.equal(firstBackend.local.hasActive(target), false);
  assert.equal(await status(), "active");
  assert.equal(await status(other), "idle");
  assert.equal(await status({ ...target, chatId: "different" }), "idle");
  assert.deepEqual(await callProtectedDeploymentControl(socketPath, "status", "entry"), {
    status: "ready",
  });

  for (const id of [supplied, minted]) {
    const forged = await fetch(`${runtime.url}/forged`, {
      headers: { [proxyDisclosureHeader]: id },
    });
    assert.equal(forged.status, 500);
    assert.doesNotMatch(await forged.text(), /synthetic chat/u);
    assert.equal(await status(), "active");
  }

  const cancelResponse = await fetch(`${publicServer.url}/cancel`, {
    signal: clientAbort.signal,
  });
  const cancelReader = cancelResponse.body!.getReader();
  assert.equal(Buffer.from((await cancelReader.read()).value!).toString(), "public: ");
  assert.equal(firstBackend.local.hasActive(target), false);
  await runtime.close();
  const secondBackend = backend();
  const restarted = await listen(t, secondBackend.server, runtime.port);
  assert.equal(secondBackend.local.hasActive(target), false);
  assert.equal(await status(), "active", "A new backend must not clear either public hold.");

  finish.resume.resolve();
  assert.equal(await finishResponse.text(), "public: synthetic chat");
  await finish.settled.promise;
  assert.equal(await status(), "active", "The second public response still owns its hold.");
  clientAbort.abort();
  await assert.rejects(cancelReader.read(), { name: "AbortError" });
  await cancel.canceled.promise;
  assert.equal(await status(), "active", "A closed socket does not settle a canceling body.");
  cancel.cancelCleanup.resolve();
  await cancel.settled.promise;
  assert.equal(await status(), "idle");

  const stale = await fetch(`${restarted.url}/stale`, {
    headers: { [proxyDisclosureHeader]: minted },
  });
  assert.equal(stale.status, 500);
  await stale.text();
  assert.equal(await status(), "idle");

  const legacyResponse = await fetch(`${publicServer.url}/legacy`);
  assert.equal(await status(), "unconfirmed");
  legacy.resume.resolve();
  assert.equal(await legacyResponse.text(), "public: legacy");
  await legacy.settled.promise;
  assert.equal(await status(), "idle");

  for (const [route, code] of [
    ["/handler-error", 500],
    ["/body-error", 503],
  ] as const) {
    const failed = await fetch(`${publicServer.url}${route}`);
    assert.equal(failed.status, code);
    assert.doesNotMatch(await failed.text(), /synthetic chat/u);
    assert.equal(await status(), "idle");
  }
});
