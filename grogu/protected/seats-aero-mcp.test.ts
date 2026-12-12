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
  for (const [body, contentType, upstreamError] of [
    [rpcError, "application/json", { code: -32603, summary: "MCP internal error" }],
    [toolError, "text/event-stream", { summary: "MCP tool reported an error" }],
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
      if (upstreamError) {
        assert.equal(delivered, body);
      } else {
        assert.match(delivered, /"isError":true/u);
      }
      assert.equal(evidence.length, 1);
      assert.equal(evidence[0]?.httpStatus, 200);
      assert.deepEqual(evidence[0]?.upstreamError, upstreamError);
      assert.doesNotMatch(JSON.stringify(evidence), /synthetic private itinerary/u);
    } finally {
      mockFetch.mock.restore();
    }
  }
});
