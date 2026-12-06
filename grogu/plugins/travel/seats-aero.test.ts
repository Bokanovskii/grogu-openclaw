import assert from "node:assert/strict";
import { test } from "node:test";
import { projectActivity } from "../../protected/tool-events.js";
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
  const lookup = (name: string, field = "origins") => ({
    name,
    description: `Look up ${name}`,
    inputSchema: {
      type: "object",
      required: [field],
      properties: { [field]: {} },
    },
    annotations: { readOnlyHint: true },
  });
  let catalog = [
    lookup("get_flights"),
    {
      ...lookup("create_alert"),
      annotations: { readOnlyHint: true, destructiveHint: true },
    },
    { ...lookup("update_profile"), annotations: { readOnlyHint: false } },
  ];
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
      result = { tools: catalog };
    } else {
      assert.equal(request.method, "tools/call");
      if (!catalog.some(({ name }) => name === request.params.name)) {
        result = {
          isError: true,
          content: [{ type: "text", text: `Tool ${request.params.name} not found` }],
        };
      } else {
        result = { content: [], structuredContent: report };
      }
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  return {
    fetch,
    requests,
    lookup,
    replaceCatalog: (...tools: typeof catalog) => (catalog = tools),
  };
}

void test("Travel discovers only allowed tools and keeps the Pro token at the MCP boundary", async () => {
  const token = "fixture-not-a-real-token";
  const { fetch, requests } = provider(`Bearer ${token}`);
  const attempts: (string | undefined)[] = [];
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
  const rejected = JSON.parse(
    await tool.execute({ ...search, operation: "create_alert" }, invocation),
  );
  assert.match(rejected.error, /not in the current Seats.aero catalog/u);
  assert.deepEqual(rejected.tools, JSON.parse(catalog).tools);
  assert.ok(requests.every(({ method }) => method !== "tools/call"));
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
  assert.deepEqual(attempts, [undefined, undefined, "get_flights"]);
  assert.equal(sources, 1);
});

void test("Travel stops before any provider I/O if the shared allowance is exhausted", async () => {
  const { fetch, requests } = provider(null);
  let discoverAllowed = false;
  const tool = createSeatsAeroTool({
    credential: "anonymous",
    reserve: async (operation) =>
      operation === undefined && discoverAllowed ? "allowed" : "shared-limit",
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

void test("Travel refreshes renamed tools and revised schemas without replaying a call", async () => {
  const { fetch, requests, lookup, replaceCatalog } = provider(null);
  const tool = createSeatsAeroTool({
    credential: "anonymous",
    reserve: async () => "allowed",
    onSource: async () => {},
    fetch,
  });
  const discover = { action: "discover" };
  const initial = await tool.execute(discover, invocation);
  assert.equal(await tool.execute(discover, invocation), initial);
  assert.equal(requests.filter(({ method }) => method === "tools/list").length, 1);

  replaceCatalog(lookup("award_lookup_v2", "route"), lookup("new_deals", "region"));
  const renamed = JSON.parse(await tool.execute(search, invocation));
  assert.match(renamed.error, /rejected that tool or its arguments/u);
  assert.deepEqual(renamed.tools, [
    {
      name: "award_lookup_v2",
      description: "Look up award_lookup_v2",
      inputSchema: { type: "object", required: ["route"], properties: { route: {} } },
    },
    {
      name: "new_deals",
      description: "Look up new_deals",
      inputSchema: { type: "object", required: ["region"], properties: { region: {} } },
    },
  ]);
  const calls = () => requests.filter(({ method }) => method === "tools/call");
  assert.equal(calls().length, 1, "the stale call must not be replayed");

  const renamedCall = { ...search, operation: "award_lookup_v2" };
  replaceCatalog(lookup("award_lookup_v2", "origin"), lookup("new_deals", "region"));
  const mismatch = JSON.parse(await tool.execute(renamedCall, invocation));
  assert.match(mismatch.error, /arguments do not match/u);
  assert.deepEqual(mismatch.tools[0].inputSchema.required, ["origin"]);
  assert.equal(calls().length, 1, "a known schema mismatch must not buy a call");

  const fixed = await tool.execute({ ...renamedCall, arguments: { origin: "JFK" } }, invocation);
  assert.deepEqual(JSON.parse(fixed).result, { flights: [{ flight: "BA117" }] });
  const renamedActivity = projectActivity("travel_awards", "call_renamed", "done", {
    action: "call",
    operation: renamed.tools[0].name,
  });
  assert.equal(renamedActivity?.label, "Seats.aero · award_lookup_v2");
  assert.equal(renamedActivity?.tool, "Seats.aero · award_lookup_v2");
  const deals = await tool.execute(
    { action: "call", operation: "new_deals", arguments: { region: "Europe" } },
    invocation,
  );
  assert.deepEqual(JSON.parse(deals).result, { flights: [{ flight: "BA117" }] });
  assert.equal(calls().length, 3);
});
