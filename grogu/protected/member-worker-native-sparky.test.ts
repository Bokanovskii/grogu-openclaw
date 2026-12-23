import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:https";
import { test } from "node:test";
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
