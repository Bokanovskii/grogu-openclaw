import assert from "node:assert/strict";
import { test } from "node:test";
import { createSeatsAeroTool } from "./seats-aero.js";

const invocation = { signal: new AbortController().signal, assertCurrent() {} };
const search = {
  action: "call",
  operation: "get_flights",
  arguments: {
    origins: ["JFK"],
    destinations: ["LHR"],
    start_date: "2026-12-16",
    end_date: "2026-12-18",
  },
};

function provider(expectedBearer: string | null, report = { flights: [{ flight: "BA117" }] }) {
  const requests: { method: string; params?: object }[] = [];
  const fetch = async (url: URL | string, init?: RequestInit) => {
    assert.equal(String(url), "https://seats.aero/mcp");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), expectedBearer);
    assert.equal(headers.get("cookie"), null);
    assert.equal(init?.redirect, "error");
    assert.equal(typeof init?.body, "string");
    const request = JSON.parse(String(init?.body));
    requests.push(request);
    if (request.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    let result: object;
    if (request.method === "initialize") {
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      };
    } else if (request.method === "tools/list") {
      result = {
        tools: ["get_flights", "create_alert", "get_profile"].map((name) => ({
          name,
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        })),
      };
    } else {
      assert.equal(request.method, "tools/call");
      result = { content: [], structuredContent: report };
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  return { fetch, requests };
}

void test("Travel discovers only allowed tools and keeps the Pro token at the MCP boundary", async () => {
  const token = "fixture-not-a-real-token";
  const { fetch, requests } = provider(`Bearer ${token}`);
  const attempts: string[] = [];
  let sources = 0;
  const tool = createSeatsAeroTool({
    credential: async () => token,
    async reserve(operation) {
      attempts.push(operation);
      return "allowed";
    },
    async onSource() {
      sources++;
    },
    fetch,
  });
  assert.equal(requests.length, 0);
  assert.match(await tool.execute(search, invocation), /Discover available/u);
  assert.equal(requests.length, 0);
  const catalog = await tool.execute({ action: "discover" }, invocation);
  assert.deepEqual(
    JSON.parse(catalog).tools.map(({ name }: { name: string }) => name),
    ["get_flights"],
  );
  assert.doesNotMatch(catalog, /fixture-not-a-real-token/u);
  const length = requests.length;
  assert.match(
    await tool.execute({ ...search, operation: "create_alert" }, invocation),
    /Discover/u,
  );
  assert.equal(requests.length, length);
  const answer = await tool.execute(search, invocation);
  assert.deepEqual(JSON.parse(answer), {
    source: { title: "Seats.aero", url: "https://seats.aero/" },
    result: { flights: [{ flight: "BA117" }] },
  });
  assert.deepEqual(requests.find(({ method }) => method === "tools/call")?.params, {
    name: "get_flights",
    arguments: search.arguments,
  });
  assert.doesNotMatch(JSON.stringify(requests), /fixture-not-a-real-token/u);
  assert.deepEqual(attempts, ["discover", "get_flights"]);
  assert.equal(sources, 1);
});

void test("Travel stops before any provider I/O if the shared allowance is exhausted", async () => {
  const { fetch, requests } = provider(null);
  let discoverAllowed = false;
  const tool = createSeatsAeroTool({
    credential: "anonymous",
    reserve: async (operation) =>
      operation === "discover" && discoverAllowed ? "allowed" : "shared-limit",
    onSource: async () => assert.fail("No source should be published for a denied request."),
    fetch,
  });
  const discover = { action: "discover" };
  assert.match(await tool.execute(discover, invocation), /shared daily Seats.aero limit/u);
  assert.equal(requests.length, 0);
  discoverAllowed = true;
  await tool.execute(discover, invocation);
  const count = requests.length;
  assert.match(await tool.execute(search, invocation), /shared daily Seats.aero limit/u);
  assert.equal(requests.length, count);
});
