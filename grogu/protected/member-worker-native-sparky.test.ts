import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:https";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import {
  PROXY_FIXTURE_CERTIFICATE,
  PROXY_FIXTURE_KEY,
} from "../../src/test-helpers/proxy-tls-fixture.js";
import { openNativeSparkyEndpoint } from "../member-runtime/copilot-native-sparky.mjs";
import { MemberWorkerFailure, type NativeSessionFrame } from "./member-worker-contract.js";
import {
  appendNativeSparkyRequest,
  exchangeNativeSparkyResponse,
  prepareNativeSparkyRelay,
} from "./member-worker-native-sparky.js";
import {
  appendSparkyRequestOutcome,
  readSparkyRequestOutcomes,
  type SparkyRequestOutcomes,
} from "./reply-repeat-evidence.js";

for (const scenario of ["outage", "blip", "slow-recovery"] as const) {
  void test(`Sparky outage recovery: ${scenario}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const receipts: unknown[] = [];
    const headers = Promise.withResolvers<Response>();
    let attempts = 0;
    const answer = () =>
      new Response('{"choices":[{"message":{"content":"Recovered"}}]}', {
        headers: { "content-type": "application/json" },
      });
    t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
      attempts++;
      if (attempts === 1) {
        return new Response(null, { status: 530, headers: { "retry-after": "120" } });
      }
      if (scenario === "outage") {
        if (attempts === 2) {
          throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        }
        return new Response(null, { status: 503 });
      }
      if (scenario === "slow-recovery") {
        const signal = init.signal;
        assert.ok(signal);
        signal.addEventListener("abort", () => headers.reject(signal.reason), { once: true });
        return headers.promise;
      }
      return answer();
    });
    const frames = exchangeNativeSparkyResponse(
      prepareNativeSparkyRelay({
        baseUrl: "https://provider.test/v1",
        model: "fixture",
        resolveCredential: async () => "synthetic",
      }),
      JSON.stringify({ model: "fixture", messages: [] }),
      { assertCurrent() {}, async revalidate() {} },
      new AbortController().signal,
      "turn",
      "request",
      undefined,
      undefined,
      (outcome) => receipts.push(outcome),
      true,
    );
    let settled = false;
    const first = frames.next().then((result) => {
      settled = true;
      return result.value;
    });
    await setImmediate();
    assert.equal(attempts, 1);
    assert.equal(settled, false, "The relay must not hand the first 5xx back to the SDK");
    if (scenario === "outage") {
      for (let retry = 0; retry < 5; retry++) {
        t.mock.timers.tick(10_000);
        await setImmediate();
      }
      t.mock.timers.tick(9_999);
      assert.equal(settled, false);
      t.mock.timers.tick(1);
      assert.partialDeepStrictEqual(await first, { phase: "disconnect", outageStatus: 503 });
      assert.ok((await frames.next()).done);
      assert.deepEqual(
        readSparkyRequestOutcomes({ requests: receipts, truncated: false })?.requests.map(
          ({ httpStatus, termination, transportErrorCode }) =>
            httpStatus ?? [termination, transportErrorCode],
        ),
        [530, ["upstream_fetch_failed", "ECONNREFUSED"], 503, 503, 503, 503],
      );
    } else {
      t.mock.timers.tick(10_000);
      await setImmediate();
      assert.equal(attempts, 2);
      if (scenario === "slow-recovery") {
        t.mock.timers.tick(224_000);
        assert.equal(settled, false, "No deadline applies while waiting on a retry's response");
        headers.resolve(answer());
      }
      assert.partialDeepStrictEqual(await first, { phase: "status", status: 200 });
      const { value: data } = await frames.next();
      assert.equal(data?.phase, "data");
      assert.match(Buffer.from(data.data, "base64").toString(), /Recovered/u);
      assert.equal((await frames.next()).value?.phase, "end");
      assert.equal(receipts.length, 2);
    }
  });
}

void test("Sparky diagnostics keep all early failures and cancellations after later requests", () => {
  const evidence: SparkyRequestOutcomes = { requests: [], truncated: false };
  appendSparkyRequestOutcome(evidence, { openedMs: 0, finishReason: "stop" });
  appendSparkyRequestOutcome(evidence, {
    openedMs: 1,
    sentMs: 2,
    closedMs: 30_546,
    termination: "upstream_fetch_failed",
    transportErrorCode: "UND_ERR_HEADERS_TIMEOUT",
  });
  appendSparkyRequestOutcome(evidence, {
    openedMs: 3,
    sentMs: 4,
    headersMs: 5,
    termination: "sdk_cancelled",
  });
  appendSparkyRequestOutcome(evidence, { openedMs: 6, httpStatus: 503 });
  const furtherFailures = Array.from({ length: 17 }, (_, index) => 10 + index);
  for (const openedMs of furtherFailures) {
    appendSparkyRequestOutcome(evidence, { openedMs, termination: "host_cancelled" });
  }
  const recent = Array.from({ length: 16 }, (_, index) => 30 + index);
  for (const openedMs of recent) {
    appendSparkyRequestOutcome(evidence, { openedMs, finishReason: "stop" });
  }
  const retained = readSparkyRequestOutcomes(structuredClone(evidence));
  assert.equal(retained?.truncated, true);
  assert.deepEqual(
    retained.requests.map(({ openedMs }) => openedMs),
    [1, 3, 6, ...furtherFailures, ...recent],
  );
  assert.equal(retained.requests[0]?.sentMs, 2);
  assert.equal(retained.requests[0]?.headersMs, undefined);
  assert.equal(retained.requests[0]?.transportErrorCode, "UND_ERR_HEADERS_TIMEOUT");
  assert.equal(retained.requests[1]?.headersMs, 5);
  assert.equal(retained.requests[1]?.termination, "sdk_cancelled");
  assert.equal(retained.requests[2]?.httpStatus, 503);
});

for (const status of [undefined, 400, 530] as const) {
  void test(`Sparky retains ${status === undefined ? "a failed fetch" : `upstream HTTP ${status}`}`, async (t) => {
    const receipts: unknown[] = [];
    const errorBody =
      status === 400
        ? { error: { code: "invalid_request_error", message: "Synthetic rejected arguments." } }
        : null;
    t.mock.method(globalThis, "fetch", async () => {
      if (status === undefined) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("private transport detail"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          }),
        });
      }
      return errorBody ? Response.json(errorBody, { status }) : new Response(null, { status });
    });
    const frames = exchangeNativeSparkyResponse(
      prepareNativeSparkyRelay({
        baseUrl: "https://provider.test/v1",
        model: "fixture",
        resolveCredential: async () => "synthetic",
      }),
      JSON.stringify({ model: "fixture", stream: true, messages: [] }),
      { assertCurrent() {}, async revalidate() {} },
      new AbortController().signal,
      "turn",
      "request",
      undefined,
      undefined,
      (outcome, _openedAt, sentAt) => {
        assert.equal(sentAt, undefined);
        receipts.push(outcome);
      },
    );
    const statuses: number[] = [];
    const body: Buffer[] = [];
    for await (const frame of frames) {
      if (frame.phase === "status") {
        statuses.push(frame.status);
      } else if (frame.phase === "data") {
        body.push(Buffer.from(frame.data, "base64"));
      }
    }
    assert.deepEqual(statuses, [status ?? 502]);
    assert.equal(Buffer.concat(body).toString(), errorBody ? JSON.stringify(errorBody) : "");
    const retained = readSparkyRequestOutcomes({ requests: receipts, truncated: false });
    assert.equal(retained?.requests.length, 1);
    assert.equal(retained.requests[0]?.httpStatus, status);
    assert.equal(
      retained.requests[0]?.termination,
      status === undefined ? "upstream_fetch_failed" : undefined,
    );
    assert.equal(
      retained.requests[0]?.transportErrorCode,
      status === undefined ? "UND_ERR_CONNECT_TIMEOUT" : undefined,
    );
    assert.doesNotMatch(JSON.stringify(retained), /private transport detail/u);
  });
}

for (const body of [
  '{"error":{"code":"unsupported_capability","message":"The selected model does not support the requested reasoning effort","param":null,"type":"invalid_request_error"}}data: {"error":{"code":"gateway_error","message":"gateway returned status 400","param":null,"type":"invalid_request_error"}}\n\n',
  'data: {"error":\ndata: {"code":"unsupported_capability","message":"The selected model does not support this."}}\n\n',
]) {
  void test(`Sparky classifies a ${body.startsWith("data:") ? "multiline SSE" : "292-byte embedded"} provider error inside HTTP 200`, async (t) => {
    const byteLength = Buffer.byteLength(body);
    if (!body.startsWith("data:")) {
      assert.equal(byteLength, 292);
    }
    const receipts: unknown[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const bytes = Buffer.from(body);
              for (let at = 0; at < bytes.length; at += 17) {
                controller.enqueue(bytes.subarray(at, at + 17));
              }
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const chunks: Buffer[] = [];
    for await (const frame of exchangeNativeSparkyResponse(
      prepareNativeSparkyRelay({
        baseUrl: "https://provider.test/v1",
        model: "fixture",
        resolveCredential: async () => "synthetic",
      }),
      JSON.stringify({ model: "fixture", stream: true, messages: [] }),
      { assertCurrent() {}, async revalidate() {} },
      new AbortController().signal,
      "turn",
      "request",
      undefined,
      undefined,
      (outcome) => receipts.push(outcome),
    )) {
      if (frame.phase === "data") {
        chunks.push(Buffer.from(frame.data, "base64"));
      }
    }
    assert.equal(Buffer.concat(chunks).toString(), body);
    const retained = readSparkyRequestOutcomes({ requests: receipts, truncated: false });
    assert.partialDeepStrictEqual(retained?.requests, [
      {
        httpStatus: 200,
        termination: "upstream_stream_provider_error",
        providerErrorCode: "unsupported_capability",
        responseBytes: byteLength,
      },
    ]);
    for (const evidence of [receipts, retained]) {
      assert.doesNotMatch(JSON.stringify(evidence), /selected model|gateway returned/u);
    }
  });
}

void test("Sparky marks the actual request send before the provider replies", async (t) => {
  let receivedAt: number | undefined;
  const provider = createServer(
    { cert: PROXY_FIXTURE_CERTIFICATE, key: PROXY_FIXTURE_KEY },
    (request, response) => {
      request.resume();
      request.once("end", () => {
        receivedAt = performance.now();
        response.writeHead(503, { "content-type": "application/json" }).end("{}");
      });
    },
  );
  const previous = getGlobalDispatcher();
  const trusted = new Agent({ connect: { ca: PROXY_FIXTURE_CERTIFICATE } });
  setGlobalDispatcher(trusted);
  t.after(async () => {
    setGlobalDispatcher(previous);
    try {
      await trusted.close();
    } finally {
      await provider[Symbol.asyncDispose]();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address === "object");

  const timings: Array<{ openedAt: number; sentAt?: number; headersAt?: number }> = [];
  const frames = exchangeNativeSparkyResponse(
    prepareNativeSparkyRelay({
      baseUrl: `https://127.0.0.1:${address.port}/v1`,
      model: "fixture",
      resolveCredential: async () => "synthetic",
    }),
    JSON.stringify({ model: "fixture", messages: [] }),
    { assertCurrent() {}, async revalidate() {} },
    new AbortController().signal,
    "turn",
    "request",
    undefined,
    undefined,
    (_outcome, openedAt, sentAt, headersAt) => timings.push({ openedAt, sentAt, headersAt }),
  );
  const statuses: number[] = [];
  for await (const frame of frames) {
    if (frame.phase === "status") {
      statuses.push(frame.status);
    }
  }
  assert.deepEqual(statuses, [503]);
  assert.equal(timings.length, 1);
  const [timing] = timings;
  assert.ok(timing && timing.sentAt !== undefined && timing.headersAt !== undefined);
  assert.ok(receivedAt !== undefined && receivedAt <= timing.headersAt);
  assert.ok(timing.openedAt <= timing.sentAt && timing.sentAt <= receivedAt);
});

void test("the Sparky guest and host admit a 14 MiB request, but not another byte", async (t) => {
  const limit = 14 * 1024 * 1024;
  const batch = { chunks: [] as Uint8Array[], bytes: 0 };
  const lifetime = new AbortController();
  const turn = { id: "turn" };
  const endpoint = await openNativeSparkyEndpoint({
    continueFromJournal: undefined,
    getTurn: () => turn,
    model: "fixture",
    onRequestClose: undefined,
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
