import assert from "node:assert/strict";
import { test } from "node:test";
import { createOwnerWorkerInference } from "./member-worker-owner-inference.js";

const request = (model: string) =>
  Buffer.from(
    JSON.stringify({
      model,
      stream: true,
      messages: [{ role: "user", content: "Hi", name: "untrusted" }],
      url: "https://not-the-provider.invalid",
      authorization: "untrusted",
      enable_thinking: true,
    }),
  );

test("owner inference binds model and destination and refuses to replay provider backpressure", async (t) => {
  let dispatches = 0;
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    resolveCredential: async () => "fixture-token",
    fetch: async (target, init) => {
      dispatches++;
      assert.equal(String(target), "https://provider.invalid/v1/chat/completions");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: "owner-model",
        messages: [{ role: "user", content: "Hi" }],
        stream: true,
        stream_options: { include_usage: true },
        enable_thinking: false,
      });
      return new Response("private provider details", { status: 429 });
    },
  });
  await assert.rejects(infer(request("other-model"), t.signal).next(), { code: "invalid_request" });
  assert.equal(dispatches, 0);
  await assert.rejects(infer(request("owner-model"), t.signal).next(), {
    code: "provider_busy",
    message: "The model provider is busy.",
  });
  await assert.rejects(infer(request("owner-model"), t.signal).next(), { code: "conflict" });
  assert.equal(dispatches, 1);
});

test("owner inference revalidates authority after obtaining the credential", async (t) => {
  const lifetime = new AbortController();
  const infer = createOwnerWorkerInference({
    authority: {
      signal: lifetime.signal,
      assertCurrent() {},
      async revalidate() {
        lifetime.abort();
      },
    },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    resolveCredential: async () => "fixture-token",
    fetch: async () => assert.fail("Revoked inference must not reach the provider."),
  });
  await assert.rejects(infer(request("owner-model"), t.signal).next(), { name: "AbortError" });
});

test("owner inference cancels the provider body when its consumer leaves", async (t) => {
  let cancelled = false;
  const firstFrame = Buffer.from('data: {"choices":[]}\n\n');
  const infer = createOwnerWorkerInference({
    authority: { signal: t.signal, assertCurrent() {}, async revalidate() {} },
    baseUrl: "https://provider.invalid/v1",
    model: "owner-model",
    resolveCredential: async () => "fixture-token",
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(firstFrame);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      ),
  });
  for await (const frame of infer(request("owner-model"), t.signal)) {
    assert.deepEqual(frame, firstFrame);
    break;
  }
  assert.equal(cancelled, true);
});
