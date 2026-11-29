import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMemberNetworkChannel } from "./channel.js";
import {
  networkLimits,
  parseJobNetworkRequest,
  parseJobNetworkResponse,
  type HostNetworkExchange,
} from "./contract.js";
import { createMemberNetworkPolicy } from "./policy.js";

function owner() {
  const lifecycle = new AbortController();
  const control = new AbortController();
  let current = true;
  return {
    authority: {
      isCurrent: () => current,
      signal: lifecycle.signal,
      expiresAt: Date.now() + 60_000,
    },
    binding: { workspaceId: randomUUID(), jobId: randomUUID(), channelId: randomUUID() },
    control,
    lifecycle,
    revokeAuthority() {
      current = false;
    },
  };
}

function reply(request: HostNetworkExchange, messages: unknown[] = []) {
  const { maxMessages: _maxMessages, messages: _messages, ...binding } = request;
  return { ...binding, messages };
}

void test("private exchange binds recipe requests and revocation to its admitted Job", async () => {
  const fixture = owner();
  const policy = createMemberNetworkPolicy();
  const requests: HostNetworkExchange[] = [];
  const channel = createMemberNetworkChannel(policy, fixture.authority, fixture.binding, {
    signal: fixture.control.signal,
    async exchange(request) {
      requests.push(request);
      return reply(
        request,
        requests.length === 1
          ? [
              {
                type: "open.fetch",
                streamId: randomUUID(),
                recipeId: "absent",
                method: "GET",
              },
            ]
          : [],
      );
    },
  });
  fixture.binding.jobId = randomUUID();
  await channel.exchange();
  await channel.job.settled();
  await channel.exchange();
  assert.equal(requests[1]?.jobId, requests[0]?.jobId);
  assert.ok(
    requests[1]?.messages.some(
      (event) => event.type === "outcome" && event.reason === "recipe_unknown",
    ),
  );
  await channel.close("member_removed");
  assert.deepEqual(requests.at(-1)?.messages, [{ type: "revoked", reason: "member_removed" }]);
  await assert.rejects(channel.exchange(), /transport_failed/);
});

void test("mismatched bindings, unknown fields, bad chunks and overlarge batches abort without replay", async () => {
  for (const corrupt of [
    (value: ReturnType<typeof reply>) => ({ ...value, jobId: randomUUID() }),
    (value: ReturnType<typeof reply>) => ({ ...value, channelId: randomUUID() }),
    (value: ReturnType<typeof reply>) => ({ ...value, requestId: randomUUID() }),
    (value: ReturnType<typeof reply>) => ({ ...value, maxMessages: 8 }),
    (value: ReturnType<typeof reply>) => ({
      ...value,
      messages: [
        {
          type: "data",
          streamId: randomUUID(),
          base64: "YQ",
        },
      ],
    }),
    (value: ReturnType<typeof reply>) => ({
      ...value,
      messages: Array.from({ length: 3 }, () => ({
        type: "data",
        streamId: randomUUID(),
        base64: Buffer.alloc(24 * 1024).toString("base64"),
      })),
    }),
  ]) {
    const fixture = owner();
    let calls = 0;
    const channel = createMemberNetworkChannel(
      createMemberNetworkPolicy(),
      fixture.authority,
      fixture.binding,
      {
        signal: fixture.control.signal,
        async exchange(request) {
          calls++;
          return corrupt(reply(request));
        },
      },
    );
    await assert.rejects(channel.exchange());
    await assert.rejects(channel.exchange(), /transport_failed/);
    assert.equal(calls, 1);
    await channel.job.settled();
  }
});

void test("authority lost during a native await discards guest operations and sends only revocation", async () => {
  const fixture = owner();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests: HostNetworkExchange[] = [];
  const channel = createMemberNetworkChannel(
    createMemberNetworkPolicy(),
    fixture.authority,
    fixture.binding,
    {
      signal: fixture.control.signal,
      async exchange(request) {
        requests.push(request);
        if (requests.length === 1) {
          await gate;
          return reply(request, [
            { type: "open.browser", streamId: randomUUID(), hostname: "127.0.0.1", port: 80 },
          ]);
        }
        return reply(request);
      },
    },
  );
  const running = channel.exchange();
  await assert.rejects(channel.exchange(), /stream_protocol/);
  fixture.revokeAuthority();
  release?.();
  await running;
  await channel.close("member_removed");
  assert.equal(requests.length, 2);
  assert.ok(requests[1]?.messages.every((event) => event.type === "revoked"));
});

void test("bounded queue applies backpressure and transport failure has no network fallback", async () => {
  const fixture = owner();
  const requests: HostNetworkExchange[] = [];
  const channel = createMemberNetworkChannel(
    createMemberNetworkPolicy(),
    fixture.authority,
    fixture.binding,
    {
      signal: fixture.control.signal,
      async exchange(request) {
        requests.push(request);
        if (requests.length === 1) {
          return reply(
            request,
            Array.from({ length: 8 }, () => ({
              type: "open.fetch",
              streamId: randomUUID(),
              recipeId: "absent",
              method: "GET",
            })),
          );
        }
        if (requests.length === 2) {
          return reply(request);
        }
        throw new Error("Synthetic native transport failure");
      },
    },
  );

  await channel.exchange();
  await channel.job.settled();
  const ninth = await channel.job.receive({
    type: "open.fetch",
    streamId: randomUUID(),
    recipeId: "absent",
    method: "GET",
  });
  assert.equal(ninth.accepted, true);
  await channel.exchange();
  await channel.job.settled();
  assert.equal(requests[1]?.messages.length, 8);
  await assert.rejects(channel.exchange(), /transport_failed/);
  assert.ok(Buffer.byteLength(JSON.stringify(requests[1])) <= networkLimits.frameBytes);
  await assert.rejects(channel.exchange(), /transport_failed/);
});

void test("job revocation cancels an awaited native phase before final revoke-before-cancel settlement", async () => {
  const fixture = owner();
  const requests: HostNetworkExchange[] = [];
  let normalSignal: AbortSignal | undefined;
  const channel = createMemberNetworkChannel(
    createMemberNetworkPolicy(),
    fixture.authority,
    fixture.binding,
    {
      signal: fixture.control.signal,
      async exchange(request, signal) {
        requests.push(request);
        if (requests.length === 1) {
          normalSignal = signal;
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        return reply(request);
      },
    },
  );
  const running = channel.exchange();
  const cancelled = assert.rejects(running, /grant_inactive/);
  await channel.close("turn_closed");
  await cancelled;
  assert.equal(normalSignal?.aborted, true);
  assert.deepEqual(requests.at(-1)?.messages, [{ type: "revoked", reason: "turn_closed" }]);
});

void test("Job IPC accepts canonical packets without identities, extra fields or excessive decoded batches", () => {
  const request = {
    version: "member-network-job-v1",
    requestId: randomUUID(),
    maxMessages: 8,
    messages: [
      { type: "open.browser", streamId: randomUUID(), hostname: "public.test", port: 443 },
    ],
  };
  assert.deepEqual(parseJobNetworkRequest(request), request);
  for (const extra of [
    { jobId: randomUUID() },
    { grantBrowser: true },
    { endpoint: "http://127.0.0.1" },
  ]) {
    assert.throws(() => parseJobNetworkRequest({ ...request, ...extra }));
  }
  for (const requestId of [
    "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
    "00000000-0000-0000-0000-000000000000",
  ]) {
    assert.throws(() => parseJobNetworkRequest({ ...request, requestId }));
  }
  for (const hostname of ["public\0.test", "\ud800", "\u00e9".repeat(127)]) {
    assert.throws(() =>
      parseJobNetworkRequest({
        ...request,
        messages: [{ ...request.messages[0], hostname }],
      }),
    );
  }
  const opened = {
    type: "opened",
    streamId: randomUUID(),
    kind: "fetch",
    httpStatus: 200,
    headers: { contentType: "text/plain" },
  };
  const response = { version: request.version, requestId: request.requestId, messages: [opened] };
  for (const contentType of ["text/plain\0", "\ud800", "\u00e9".repeat(513)]) {
    assert.throws(() =>
      parseJobNetworkResponse({
        ...response,
        messages: [{ ...opened, headers: { contentType } }],
      }),
    );
  }
  assert.deepEqual(
    parseJobNetworkResponse({
      ...response,
      messages: [{ ...opened, headers: { contentType: "\u00e9".repeat(512) } }],
    }).version,
    request.version,
  );
  assert.throws(() =>
    parseJobNetworkRequest({
      ...request,
      messages: Array.from({ length: 3 }, () => ({
        type: "data",
        streamId: randomUUID(),
        base64: Buffer.alloc(24 * 1024).toString("base64"),
      })),
    }),
  );
  assert.throws(() =>
    parseJobNetworkResponse({
      version: request.version,
      requestId: request.requestId,
      messages: [],
      error: { code: "not-ready" },
    }),
  );
  assert.throws(() =>
    parseJobNetworkResponse({
      version: request.version,
      requestId: request.requestId,
      error: { code: "not_ready" },
    }),
  );
  for (const code of ["revoked", "pending"]) {
    assert.deepEqual(
      parseJobNetworkResponse({
        version: request.version,
        requestId: request.requestId,
        error: { code },
      }),
      { version: request.version, requestId: request.requestId, error: { code } },
    );
  }
});
