import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import cases from "./calendar-mcp/CalendarPolicyCases.json" with { type: "json" };
import { createAppleCalendarReadPolicy } from "./personal-mcp-calendar-policy.js";
import { createLocalPersonalMcpRpcDispatch } from "./personal-mcp-rpc.js";
import { createPersonalMcpBroker } from "./personal-mcp.js";

const binding = {
  profileId: "member",
  connectionId: "calendar",
  generation: "generation",
  runId: "run",
};
const authority = {
  profileId: binding.profileId,
  signal: new AbortController().signal,
  assertCurrent() {},
  async revalidate() {},
};

void test("the broker and RPC dispatcher enforce the same Calendar policy as the native fixture", async () => {
  const readTools = createAppleCalendarReadPolicy(["selected-a"]);
  const eventTool = readTools.find(({ name }) => name === "calendar_list_events");
  assert.ok(eventTool && Type.IsRefine(eventTool.arguments));
  const refinements = eventTool.arguments["~refine"];
  const range = refinements[0];
  assert.ok(range);
  assert.equal(
    Reflect.set(range, "check", () => true),
    false,
  );
  assert.equal(Reflect.set(refinements, "length", 0), false);
  const signal = new AbortController().signal;
  const replyText = '{"events":[],"truncated":false}';
  const reply = { content: [{ type: "text" as const, text: replyText }] };
  const brokerCalls: unknown[] = [];
  const dispatchCalls: unknown[] = [];
  const broker = createPersonalMcpBroker([
    {
      id: binding.connectionId,
      profileId: binding.profileId,
      revoked: signal,
      readTools,
      client: {
        async callTool({ name, arguments: args }) {
          brokerCalls.push([name, args]);
          return reply;
        },
      },
    },
  ]).bindRun(authority);
  assert.ok(broker);
  const dispatch = createLocalPersonalMcpRpcDispatch(binding, authority, {
    revoked: signal,
    readTools,
    connector: {
      async call(name, args) {
        dispatchCalls.push([name, JSON.parse(args)]);
        return reply;
      },
    },
  });
  assert.deepEqual(await broker.list(), [
    {
      id: binding.connectionId,
      tools: ["calendar_status", "calendar_list_calendars", "calendar_list_events"],
    },
  ]);

  const expected: unknown[] = [];
  for (const [index, [name, args, allowed]] of cases.entries()) {
    assert.ok(typeof name === "string" && typeof allowed === "boolean");
    const brokerCall = broker.read(binding.connectionId, name, args);
    const dispatchCall = async () =>
      dispatch(
        {
          connectionId: binding.connectionId,
          generation: binding.generation,
          runId: binding.runId,
          tool: name,
          arguments: args,
        },
        {
          requestId: String(index),
          deadlineMs: Date.now() + 10_000,
          signal,
          guardRelease: (check) => check(),
        },
      );
    if (allowed) {
      assert.equal(await brokerCall, replyText, `broker case ${index + 1}`);
      assert.deepEqual(await dispatchCall(), reply, `dispatcher case ${index + 1}`);
      expected.push([name, args]);
    } else {
      await assert.rejects(brokerCall, /unavailable|invalid/iu, `broker case ${index + 1}`);
      await assert.rejects(dispatchCall, /unavailable/u, `dispatcher case ${index + 1}`);
    }
  }
  assert.deepEqual(brokerCalls, expected);
  assert.deepEqual(dispatchCalls, expected);
});

void test("Calendar policy rejects invalid selections and keeps the original exact IDs", async () => {
  for (const ids of [
    [],
    [""],
    ["selected-a", " \t\u0085"],
    ["selected-a", "selected-a"],
    ["\ud800"],
  ]) {
    assert.throws(() => createAppleCalendarReadPolicy(ids), /unique, valid calendar IDs/u);
  }
  const selected = ["caf\u00e9"];
  const readTools = createAppleCalendarReadPolicy(selected);
  selected[0] = "foreign";
  const broker = createPersonalMcpBroker([
    {
      id: binding.connectionId,
      profileId: binding.profileId,
      revoked: new AbortController().signal,
      readTools,
      client: {
        async callTool() {
          return { content: [{ type: "text", text: "synthetic event" }] };
        },
      },
    },
  ]).bindRun(authority);
  assert.ok(broker);
  const window = { start: "2026-03-08T00:00:00Z", end: "2026-03-09T00:00:00Z" };
  for (const calendarId of ["foreign", "cafe\u0301"]) {
    await assert.rejects(
      broker.read(binding.connectionId, "calendar_list_events", { ...window, calendarId }),
      /invalid/iu,
    );
  }
  assert.equal(
    await broker.read(binding.connectionId, "calendar_list_events", {
      ...window,
      calendarId: "caf\u00e9",
    }),
    "synthetic event",
  );
});
