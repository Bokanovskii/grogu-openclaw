import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { createPersonalMcpBroker } from "./personal-mcp.js";

const readTool = {
  name: "read_events",
  arguments: Type.Object(
    { limit: Type.Integer({ minimum: 1, maximum: 10 }) },
    {
      additionalProperties: false,
    },
  ),
};

function run(profileId: string) {
  return {
    profileId,
    signal: new AbortController().signal,
    assertCurrent() {},
    async revalidate() {},
  };
}

const approval = async () => ({
  action: "accept" as const,
  content: { approval_choice: "ALLOW_ONCE" },
});

function readRequest(connectionId: string, tool: string, input: unknown) {
  const { signal, assertCurrent, revalidate } = run("delivery");
  return {
    connectionId,
    tool,
    input,
    signal,
    assertCurrent,
    revalidate,
    release: (text: string) => text,
  };
}

void test("only admitted, schema-valid reads reach the member's fixed MCP client", async (t) => {
  const server = new Server(
    { name: "synthetic-calendar", version: "1" },
    {
      capabilities: { tools: {} },
    },
  );
  const client = new Client({ name: "synthetic-protected-runner", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(() => client.close());
  t.after(() => server.close());
  const calls: unknown[] = [];
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    calls.push(params);
    if (params.arguments?.limit === 2) {
      return { isError: true, content: [{ type: "text", text: "private details" }] };
    }
    if (params.arguments?.limit === 3) {
      return { content: [{ type: "text", text: "é".repeat(16_385) }] };
    }
    return {
      content: [{ type: "text", text: "synthetic event" }],
      structuredContent: { hidden: "not returned" },
    };
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const broker = createPersonalMcpBroker([
    {
      id: "calendar",
      profileId: "member-a",
      client,
      revoked: new AbortController().signal,
      readTools: [readTool],
    },
    {
      id: "private",
      profileId: "member-b",
      client: { callTool: async () => assert.fail("Wrong member's transport was reached.") },
      revoked: new AbortController().signal,
      readTools: [readTool],
    },
  ]);
  assert.equal(broker.bindRun(run("unconfigured")), undefined);
  const tools = broker.bindRun(run("member-a"));
  assert.ok(tools);
  assert.deepEqual(await tools.list(), [{ id: "calendar", tools: ["read_events"] }]);
  await assert.rejects(tools.read("private", "read_events", { limit: 1 }), /unavailable/u);
  await assert.rejects(tools.read("calendar", "write_event", { limit: 1 }), /unavailable/u);
  await assert.rejects(tools.read("calendar", "read_events", { limit: 11 }), /invalid/iu);
  await assert.rejects(
    tools.read("calendar", "read_events", { limit: 1, profileId: "member-b" }),
    /invalid/iu,
  );
  assert.deepEqual(calls, []);
  const args = { limit: 1 };
  const result = tools.read("calendar", "read_events", args);
  args.limit = 9;
  assert.equal(await result, "synthetic event");
  assert.deepEqual(calls, [{ name: "read_events", arguments: { limit: 1 } }]);
  await assert.rejects(tools.read("calendar", "read_events", { limit: 2 }), {
    message: "The personal connection read failed.",
  });
  await assert.rejects(tools.read("calendar", "read_events", { limit: 3 }), /32 KiB/u);
});

void test("connection revocation and deadline discard replies even when the transport ignores abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const timeout of [false, true]) {
    const revocation = new AbortController();
    const entered = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<Awaited<ReturnType<Client["callTool"]>>>();
    const broker = createPersonalMcpBroker([
      {
        id: "calendar",
        profileId: "member-a",
        client: {
          async callTool(_request, _schema, options) {
            assert.ok(options?.signal);
            entered.resolve(options.signal);
            return late.promise;
          },
        },
        revoked: revocation.signal,
        readTools: [readTool],
      },
    ]);
    const tools = broker.bindRun(run("member-a"));
    assert.ok(tools);
    const rejected = assert.rejects(
      tools.read("calendar", "read_events", { limit: 1 }),
      timeout ? /timed out/u : /has ended/u,
    );
    const signal = await entered.promise;
    if (timeout) {
      t.mock.timers.tick(10_000);
    } else {
      revocation.abort(new Error("not a public reason"));
    }
    await rejected;
    assert.equal(signal.aborted, true);
    if (!timeout) {
      assert.deepEqual(await tools.list(), []);
      await assert.rejects(tools.read("calendar", "read_events", { limit: 1 }), /unavailable/u);
    }
    late.resolve({ content: [{ type: "text", text: "late private data" }] });
  }
});

void test("loss of live authority during a successful read blocks delivery", async () => {
  let live = true;
  const broker = createPersonalMcpBroker([
    {
      id: "calendar",
      profileId: "member-a",
      client: {
        async callTool() {
          live = false;
          return { content: [{ type: "text", text: "must not be delivered" }] };
        },
      },
      revoked: new AbortController().signal,
      readTools: [readTool],
    },
  ]);
  const tools = broker.bindRun({
    ...run("member-a"),
    async revalidate() {
      assert.equal(live, true);
    },
  });
  assert.ok(tools);
  await assert.rejects(tools.read("calendar", "read_events", { limit: 1 }), /has ended/u);
});

void test("a declined or disconnected foreground approval cannot be reused", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof approval>>>();
  const entered = Promise.withResolvers<void>();
  const disconnected = new AbortController();
  let approvalCalls = 0;
  let providerCalls = 0;
  const broker = createPersonalMcpBroker([
    {
      id: "calendar",
      profileId: "member-a",
      client: {
        async callTool() {
          providerCalls++;
          return { content: [{ type: "text", text: "unauthorized fake result" }] };
        },
      },
      revoked: new AbortController().signal,
      readTools: [readTool],
      foreground: {
        kind: "calendar",
        async approveRead() {
          if (++approvalCalls === 1) {
            return { action: "decline" };
          }
          entered.resolve();
          return pending.promise;
        },
      },
    },
  ]);
  const request = readRequest("calendar", "read_events", { limit: 1 });
  const admitted = { ...run("member-a"), sessionHash: "session-a", runId: randomUUID() };
  const local = broker.bindRun(admitted);
  assert.ok(local);
  await assert.rejects(local.read("calendar", "read_events", { limit: 1 }), /unavailable/u);
  const denied = broker.bindPrivateRead(admitted);
  const read = broker.bindPrivateRead({ ...admitted, runId: randomUUID() });
  assert.ok(denied && read);
  await assert.rejects(denied(request), /approval was not granted/u);
  await assert.rejects(denied(request), /unavailable/u);
  const canceled = assert.rejects(read({ ...request, signal: disconnected.signal }), /has ended/u);
  await Promise.race([entered.promise, canceled]);
  disconnected.abort();
  await canceled;
  pending.resolve(await approval());
  await assert.rejects(read(request), /unavailable/u);
  assert.equal(approvalCalls, 2);
  assert.equal(providerCalls, 0);
});
