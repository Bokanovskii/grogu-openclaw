import assert from "node:assert/strict";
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

void test("a denied approval or a disconnect during revalidation never dispatches", async () => {
  const pending = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const disconnected = new AbortController();
  const broker = createPersonalMcpBroker([
    {
      id: "calendar",
      profileId: "member-a",
      client: {
        async callTool() {
          return assert.fail("Unapproved read reached the provider");
        },
      },
      revoked: new AbortController().signal,
      readTools: [readTool],
      syntheticForeground: "calendar",
    },
  ]);
  const operation = { connectionId: "calendar", tool: "read_events", arguments: { limit: 1 } };
  const admitted = run("member-a");
  const delivery = { ...run("delivery"), release: (text: string | null) => text };
  const local = broker.bindRun(admitted);
  assert.ok(local);
  await assert.rejects(local.read("calendar", "read_events", { limit: 1 }), /unavailable/u);
  const denied = broker.bindPrivateRead(admitted);
  const read = broker.bindPrivateRead(run("member-a"));
  assert.ok(denied && read);
  assert.throws(() => denied.prepare({ ...operation, tool: "unknown" }), /unavailable/u);
  const deniedId = denied.prepare(operation).id;
  assert.equal(await denied.complete({ id: deniedId, decision: "deny" }, delivery), null);
  await assert.rejects(
    denied.complete({ id: deniedId, decision: "allow_once" }, delivery),
    /unavailable/u,
  );
  const answer = { id: read.prepare(operation).id, decision: "allow_once" } as const;
  const canceled = assert.rejects(
    read.complete(answer, {
      ...delivery,
      signal: disconnected.signal,
      async revalidate() {
        entered.resolve();
        await pending.promise;
      },
    }),
    /has ended/u,
  );
  await Promise.race([entered.promise, canceled]);
  await assert.rejects(read.complete(answer, delivery), /unavailable/u);
  disconnected.abort();
  await canceled;
  pending.resolve();
});
