import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { createProtectedServer } from "./server.js";

void test("response settlement covers bodyless replies, handler errors, and disconnected requests", async (t) => {
  const entered = createDeferredCore<void>();
  const resume = createDeferredCore<void>();
  const disconnected = createDeferredCore<void>();
  const settled = new Map<string, () => void>();
  const server = createProtectedServer("https://alcove.example", async (request, onSettled) => {
    const path = new URL(request.url).pathname;
    onSettled(() => settled.get(path)!());
    if (path === "/error") {
      throw new Error("Synthetic handler error");
    }
    if (path === "/stream-error") {
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("Synthetic stream error"));
          },
        }),
      );
    }
    if (path === "/disconnect") {
      request.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
      entered.resolve();
      await resume.promise;
      return new Response(
        new ReadableStream({
          cancel() {
            bodyCanceled = true;
          },
        }),
      );
    }
    return new Response(null, { status: 204 });
  });
  let bodyCanceled = false;
  const transportClosed = new Set<string>();
  server.prependListener("request", (incoming, outgoing) => {
    const path = incoming.url!;
    outgoing.once("finish", () => transportClosed.add(path));
    outgoing.once("close", () => transportClosed.add(path));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    resume.resolve();
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  const start = (path: string, signal?: AbortSignal) => {
    const completion = createDeferredCore<{ closed: boolean; canceled: boolean }>();
    settled.set(path, () =>
      completion.resolve({ closed: transportClosed.has(path), canceled: bodyCanceled }),
    );
    return {
      response: fetch(`http://127.0.0.1:${address.port}${path}`, { signal }),
      completion: completion.promise,
    };
  };
  for (const [path, status] of [
    ["/empty", 204],
    ["/error", 500],
  ] as const) {
    const request = start(path);
    const response = await request.response;
    assert.equal(response.status, status);
    assert.equal(await response.text().then(Boolean), status === 500);
    assert.deepEqual(await request.completion, { closed: true, canceled: false });
  }
  const streamFailure = start("/stream-error");
  await assert.rejects(async () => (await streamFailure.response).text());
  assert.deepEqual(await streamFailure.completion, { closed: true, canceled: false });

  const request = start("/disconnect", abort.signal);
  const failure = assert.rejects(request.response, { name: "AbortError" });
  await entered.promise;
  abort.abort();
  await failure;
  await disconnected.promise;
  resume.resolve();
  assert.deepEqual(await request.completion, { closed: true, canceled: true });
});
