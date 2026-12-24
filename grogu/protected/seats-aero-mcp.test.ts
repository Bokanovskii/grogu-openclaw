import assert from "node:assert/strict";
import { test } from "node:test";
import type { SeatsAeroCall } from "./seats-aero-mcp.js";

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
