import assert from "node:assert/strict";
import { test } from "node:test";
import { openNativeSparkyEndpoint } from "../member-runtime/copilot-native-sparky.mjs";
import { MemberWorkerFailure, type NativeSessionFrame } from "./member-worker-contract.js";
import { appendNativeSparkyRequest } from "./member-worker-native-sparky.js";

void test("the Sparky guest and host admit a 14 MiB request, but not another byte", async (t) => {
  const limit = 14 * 1024 * 1024;
  const batch = { chunks: [] as Uint8Array[], bytes: 0 };
  const lifetime = new AbortController();
  const turn = { id: "turn" };
  const endpoint = await openNativeSparkyEndpoint({
    getTurn: () => turn,
    signal: lifetime.signal,
    async publish({
      data,
      last,
      turnId,
      requestId,
    }: Extract<NativeSessionFrame, { type: "sparkyRequest" }>) {
      appendNativeSparkyRequest(batch, data);
      if (last) {
        await endpoint.accept({
          turnId,
          requestId,
          phase: "status",
          status: 200,
          contentType: "application/json",
        });
        await endpoint.accept({ turnId, requestId, phase: "end" });
      }
    },
  });
  t.after(async () => {
    lifetime.abort();
    await endpoint.close();
  });
  const prefix = '{"model":"fixture","messages":[{"role":"user","content":"';
  const suffix = '"}]}';
  const post = (body: string) =>
    fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${endpoint.key}`, "content-type": "application/json" },
      body,
    });
  const payload = `${prefix}${"a".repeat(limit - prefix.length - suffix.length)}${suffix}`;
  assert.equal((await post(payload)).status, 200);
  assert.equal(batch.bytes, limit);
  assert.equal((await post(`${payload} `)).status, 413);
  assert.equal(batch.bytes, limit);
  assert.throws(() => appendNativeSparkyRequest(batch, "IA=="), MemberWorkerFailure);
});
