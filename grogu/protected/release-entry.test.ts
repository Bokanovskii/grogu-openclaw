import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createDeferredCore } from "../../src/shared/deferred.js";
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
  readProtectedEntryDisclosure,
} from "./deployment-control.js";
import { createProtectedEntryDisclosures, createProtectedReleaseEntry } from "./release-entry.js";
import { createProtectedServer } from "./server.js";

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

void test("stable status survives runtime shutdown and clears only on verified readiness", async () => {
  let available = true;
  let ready = false;
  let writes = 0;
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
  await entry.control("begin");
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
