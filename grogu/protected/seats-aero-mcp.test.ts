import assert from "node:assert/strict";
import { test } from "node:test";
import type { SeatsAeroCall } from "./seats-aero-mcp.js";

test("discovery replay keeps native definitions in order and opens a fresh session only on use", async (t) => {
  const { createMcpDiscoveryCache } = await import("./mcp-discovery-cache.js");
  const cache = createMcpDiscoveryCache();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const tools = [
    { name: "two", description: "Find an award.", inputSchema: { type: "object" } },
    { name: "one", description: "Read a route.", inputSchema: { type: "object" } },
  ];
  const protocolVersion = "2025-03-26";
  const sends: Array<{ method: string; session: string | null }> = [];
  let upstreamSession = 0;
  let rejectNextOpen = false;
  const upstream = async (body: string | undefined, headers: Headers) => {
    const request = body ? JSON.parse(body) : { method: "DELETE" };
    const { id, method } = request;
    sends.push({ method, session: headers.get("mcp-session-id") });
    switch (method) {
      case "initialize":
        if (rejectNextOpen) {
          rejectNextOpen = false;
          return new Response("Temporarily unavailable", { status: 503 });
        }
        return Response.json(
          { jsonrpc: "2.0", id, result: { protocolVersion, capabilities: { tools: {} } } },
          { headers: { "mcp-session-id": `upstream-${++upstreamSession}` } },
        );
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list":
        return Response.json({ jsonrpc: "2.0", id, result: { tools } });
      case "tools/call":
        return new Response(null, { status: 403 });
      case "DELETE":
        return new Response(null, { status: 204 });
      default:
        assert.fail(`Unexpected operation: ${method}`);
    }
  };
  const sdk = (member: string, token = "fixture-token") => {
    const session = cache.open(member);
    const headers = new Headers({ authorization: `Bearer ${token}` });
    const request = async (method: string, id?: number, currentToken = token) => {
      const requestHeaders = new Headers(headers);
      requestHeaders.set("authorization", `Bearer ${currentToken}`);
      const body = JSON.stringify({
        jsonrpc: "2.0",
        method,
        id,
        ...(method === "initialize" && { params: { protocolVersion } }),
      });
      const response = await session.request(
        method === "DELETE" ? undefined : body,
        requestHeaders,
        upstream,
      );
      const sessionId = response.headers.get("mcp-session-id");
      if (sessionId) {
        headers.set("mcp-session-id", sessionId);
      }
      return response;
    };
    return Object.assign(request, {
      refresh: () => session.refresh(`Bearer ${token}`, upstream),
      needsRefresh: () => session.needsRefresh,
    });
  };
  const cold = sdk("member");
  await cold("initialize", 1);
  await cold("notifications/initialized");
  const original = await (await cold("tools/list", 2)).json();
  assert.deepEqual(await (await cold("tools/list", 3)).json(), { ...original, id: 3 });
  assert.deepEqual(
    sends.map(({ method }) => method),
    ["initialize", "notifications/initialized", "tools/list"],
  );
  assert.equal((await sdk("other")("initialize", 1)).headers.get("mcp-session-id"), "upstream-2");
  now += 23 * 60 * 60 * 1_000;
  const warm = sdk("member");
  assert.equal((await warm("initialize", 14)).headers.has("mcp-session-id"), false);
  await warm("notifications/initialized");
  assert.deepEqual(await (await warm("ping", 9)).json(), { jsonrpc: "2.0", id: 9, result: {} });
  const restored = await (await warm("tools/list", 15)).json();
  assert.equal(JSON.stringify(restored.result), JSON.stringify(original.result));
  assert.equal(restored.id, 15);
  assert.equal(sends.length, 4);
  assert.equal(warm.needsRefresh(), true);
  tools.reverse();
  await warm.refresh();
  assert.equal(
    JSON.stringify((await (await warm("tools/list", 16)).json()).result),
    JSON.stringify(original.result),
  );
  const next = sdk("member");
  await next("initialize", 1);
  assert.deepEqual((await (await next("tools/list", 2)).json()).result, { tools });
  assert.deepEqual(sends.slice(4), [
    { method: "initialize", session: null },
    { method: "notifications/initialized", session: "upstream-3" },
    { method: "tools/list", session: "upstream-3" },
    { method: "DELETE", session: "upstream-3" },
  ]);
  rejectNextOpen = true;
  const unavailable = await warm("tools/call", 16);
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), "Temporarily unavailable");
  const parallel = await Promise.all([warm("tools/call", 17), warm("tools/call", 18)]);
  assert.deepEqual(
    parallel.map(({ status }) => status),
    [403, 403],
  );
  assert.equal((await warm("DELETE")).status, 204);
  assert.deepEqual(sends.slice(8), [
    { method: "initialize", session: null },
    { method: "initialize", session: null },
    { method: "notifications/initialized", session: "upstream-4" },
    { method: "tools/call", session: "upstream-4" },
    { method: "tools/call", session: "upstream-4" },
    { method: "DELETE", session: "upstream-4" },
  ]);
  const reopened = sdk("member");
  assert.equal((await reopened("initialize", 1)).headers.get("mcp-session-id"), "upstream-5");
  await reopened("tools/list", 2);
  const warmBeforeRotation = sdk("member");
  await warmBeforeRotation("initialize", 1);
  const callsBeforeRotation = sends.length;
  assert.equal((await warmBeforeRotation("tools/list", 2, "changed-token")).status, 409);
  assert.equal((await warmBeforeRotation("tools/call", 3)).status, 409);
  assert.equal(sends.length, callsBeforeRotation);
  assert.equal(
    (await sdk("member", "changed-token")("initialize", 1)).headers.get("mcp-session-id"),
    "upstream-6",
  );
});

test("the fare relay distinguishes HTTP success from upstream MCP errors without logging the body", async (t) => {
  const endpoint = "https://seats.aero/mcp";
  t.mock.module("./travel-oauth.js", {
    namedExports: { seatsAeroEndpoint: endpoint, resolveTravelOAuthIdentity: () => ({}) },
  });
  t.mock.module("../../src/agents/mcp-oauth.js", {
    namedExports: {
      resolveMcpOAuthAccessToken: async () => "synthetic-oauth-token",
      recordMcpOAuthAuthorizationRequired: () => assert.fail("unexpected auth failure"),
    },
  });
  const { relaySeatsAeroMcp } = await import("./seats-aero-mcp.js");
  const privateText = "synthetic private itinerary";
  const rpcError = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32603, message: privateText },
  });
  const toolError = `data: ${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { isError: true, content: [{ type: "text", text: privateText }] },
  })}\n\n`;
  const oversizedResult = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: "x".repeat(20 * 1024) }] },
  });
  for (const [body, contentType, upstreamError, exhausted] of [
    [rpcError, "application/json", { code: -32603, summary: "MCP internal error" }],
    [toolError, "text/event-stream", { summary: "MCP tool reported an error" }],
    [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { isError: true, content: [{ type: "text", text: "Daily API quota exceeded." }] },
      }),
      "application/json",
      { summary: "MCP tool reported an error" },
      true,
    ],
    [oversizedResult, "application/json", undefined],
  ] as const) {
    const mockFetch = t.mock.method(
      globalThis,
      "fetch",
      async (url: Parameters<typeof fetch>[0]) => {
        assert.equal(url, endpoint);
        return new Response(body, { headers: { "content-type": contentType } });
      },
    );
    try {
      const evidence: SeatsAeroCall[] = [];
      const chunks: Buffer[] = [];
      for await (const frame of relaySeatsAeroMcp(
        {
          method: "POST",
          body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_flights"}}',
        },
        { revalidate: async () => {}, assertCurrent: () => {} },
        new AbortController().signal,
        (call) => evidence.push(call),
      )) {
        if (frame.phase === "data") {
          chunks.push(Buffer.from(frame.data, "base64"));
        }
      }
      const delivered = Buffer.concat(chunks).toString();
      assert.equal(evidence.length, 1);
      assert.equal(evidence[0]?.httpStatus, 200, JSON.stringify(evidence));
      if (exhausted) {
        assert.match(delivered, /daily request allowance is used up until .*T00:00:00\.000Z/u);
        assert.equal(evidence[0]?.reason, "daily_quota_exhausted");
        assert.equal(evidence[0]?.relayStatus, 429);
      } else if (upstreamError) {
        assert.equal(delivered, body, JSON.stringify(evidence));
        assert.equal(
          evidence[0]?.reason,
          upstreamError.summary === "MCP tool reported an error" ? "mcp_tool_error" : undefined,
        );
      } else {
        assert.match(delivered, /"isError":true/u);
      }
      assert.deepEqual(evidence[0]?.upstreamError, upstreamError);
      assert.doesNotMatch(JSON.stringify(evidence), /synthetic private itinerary/u);
    } finally {
      mockFetch.mock.restore();
    }
  }
});

test("the fare relay waits out upstream throttles and fails only on the real daily quota", async (t) => {
  const endpoint = "https://seats.aero/mcp";
  let tokens = 0;
  t.mock.module("./travel-oauth.js", {
    namedExports: { seatsAeroEndpoint: endpoint, resolveTravelOAuthIdentity: () => ({}) },
  });
  t.mock.module("../../src/agents/mcp-oauth.js", {
    namedExports: {
      resolveMcpOAuthAccessToken: async () => `synthetic-oauth-token-${++tokens}`,
      recordMcpOAuthAuthorizationRequired: () => assert.fail("unexpected auth failure"),
    },
  });
  const reserve = t.mock.fn(async (_stateDir: string, _input: { automation: boolean }) => ({
    used: 700,
  }));
  t.mock.module("./seats-aero-usage.js", { exports: { admitSeatsAeroUsage: reserve } });
  const { relaySeatsAeroMcp } = await import("./seats-aero-mcp.js");
  const relay = async (answers: Response[], automation?: boolean) => {
    const sent: string[] = [];
    const mockFetch = t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        sent.push(new Headers(init.headers).get("authorization") ?? "");
        return answers.shift()!;
      },
    );
    try {
      const evidence: SeatsAeroCall[] = [];
      const statuses: number[] = [];
      const chunks: Buffer[] = [];
      for await (const frame of relaySeatsAeroMcp(
        {
          method: "POST",
          body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_availability"}}',
        },
        { revalidate: async () => {}, assertCurrent: () => {} },
        new AbortController().signal,
        (call) => evidence.push(call),
        undefined,
        undefined,
        automation === undefined ? undefined : { stateDir: "synthetic", automation },
      )) {
        if (frame.phase === "status") {
          statuses.push(frame.status);
        } else if (frame.phase === "data") {
          chunks.push(Buffer.from(frame.data, "base64"));
        }
      }
      assert.equal(answers.length, 0);
      return { evidence, statuses, sent, text: Buffer.concat(chunks).toString() };
    } finally {
      mockFetch.mock.restore();
    }
  };
  const result = '{"jsonrpc":"2.0","id":1,"result":{"content":[]}}';
  const paced = await relay([
    new Response("slow down", { status: 429, headers: { "retry-after": "0" } }),
    new Response("slow down", {
      status: 429,
      headers: { "retry-after": new Date(0).toUTCString(), "x-ratelimit-remaining": "40" },
    }),
    new Response(result, {
      headers: { "content-type": "application/json", "x-ratelimit-remaining": "39" },
    }),
  ]);
  assert.deepEqual(paced.statuses, [200]);
  assert.equal(paced.text, result);
  assert.equal(paced.evidence[0]?.reason, undefined);
  assert.equal(paced.evidence[0]?.rateLimitRetries, 2);
  assert.equal(paced.evidence[0]?.quotaRemaining, 39);
  // Each retry asks for a current token, since the wait can outlive the old one.
  assert.deepEqual(
    paced.sent,
    [1, 2, 3].map((n) => `Bearer synthetic-oauth-token-${n}`),
  );

  const exhausted = await relay([
    new Response("quota", { status: 429, headers: { "x-ratelimit-remaining": "0" } }),
  ]);
  const resetAt = exhausted.evidence[0]?.quotaResetAt;
  assert.deepEqual(exhausted.statuses, [429]);
  assert.equal(exhausted.evidence[0]?.reason, "daily_quota_exhausted");
  assert.match(resetAt ?? "", /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/u);
  assert.ok(Date.parse(resetAt!) > Date.now());
  assert.match(exhausted.text, new RegExp(`used up until ${resetAt}`, "u"));

  reserve.mock.mockImplementationOnce(
    async () => ({
      used: 700,
      reason: "daily_quota_reserved",
    }),
    1,
  );
  const refused = await relay(
    [new Response("slow down", { status: 429, headers: { "retry-after": "0" } })],
    true,
  );
  assert.equal(refused.sent.length, 1);
  assert.deepEqual(refused.statuses, [429]);
  assert.equal(refused.evidence[0]?.reason, "daily_quota_reserved");
  assert.equal(refused.evidence[0]?.quotaUsed, 700);
  assert.match(refused.text, /reserved for chats/u);
  const chat = await relay([new Response(result)], false);
  assert.deepEqual(chat.statuses, [200]);
  assert.equal(chat.text, result);
});

test("the shared award connection refuses booked trips without contacting Seats.aero", async (t) => {
  const endpoint = "https://seats.aero/mcp";
  t.mock.module("./travel-oauth.js", {
    namedExports: { seatsAeroEndpoint: endpoint, resolveTravelOAuthIdentity: () => ({}) },
  });
  t.mock.module("../../src/agents/mcp-oauth.js", {
    namedExports: {
      resolveMcpOAuthAccessToken: async () => assert.fail("Unexpected token read for booked trips"),
      recordMcpOAuthAuthorizationRequired: () => assert.fail("unexpected auth failure"),
    },
  });
  t.mock.method(globalThis, "fetch", async () => {
    assert.fail("The shared award connection does not authorize trip reads.");
  });
  const { relaySeatsAeroMcp } = await import("./seats-aero-mcp.js");
  const calls: SeatsAeroCall[] = [];
  const frames = [];
  for await (const frame of relaySeatsAeroMcp(
    {
      method: "POST",
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_booked_trips"}}',
    },
    { revalidate: async () => {}, assertCurrent: () => {} },
    new AbortController().signal,
    (call) => calls.push(call),
  )) {
    frames.push(frame);
  }
  assert.deepEqual(frames[0], {
    phase: "status",
    status: 403,
    contentType: "text/plain; charset=utf-8",
  });
  assert.match(
    Buffer.from(frames[1]?.phase === "data" ? frames[1].data : "", "base64").toString(),
    /does not grant access to booked trips/u,
  );
  assert.deepEqual(frames[2], { phase: "end" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.reason, "insufficient_scope");
  assert.equal(calls[0]?.httpStatus, null);
  assert.equal(calls[0]?.relayStatus, 403);
});
