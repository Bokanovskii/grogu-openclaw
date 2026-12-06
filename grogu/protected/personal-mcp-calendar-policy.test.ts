import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import cases from "./calendar-mcp/CalendarPolicyCases.json" with { type: "json" };
import {
  createAppleCalendarReadPolicy,
  projectAppleCalendarEvents,
  projectScheduledCalendarEvents,
} from "./personal-mcp-calendar-policy.js";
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
  assert.throws(
    () => createAppleCalendarReadPolicy([], "apple-calendar-scheduled-v1"),
    /unique, valid calendar IDs/u,
  );
  for (const ids of [[""], ["selected-a", " \t\u0085"], ["selected-a", "selected-a"], ["\ud800"]]) {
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

void test("scheduled Calendar validates only explicitly opted-in metadata without changing foreground bytes", () => {
  const operation = {
    calendarId: "selected-a",
    start: "2026-03-08T00:00:00Z",
    end: "2026-03-09T00:00:00Z",
    limit: 3,
  };
  const selectedIds = [operation.calendarId, "selected-b"];
  const event = {
    title: "Planning",
    start: "2026-03-08T01:00:00Z",
    end: "2026-03-08T02:00:00Z",
    isAllDay: false,
  };
  const encode = (...fields: Record<string, unknown>[]) =>
    JSON.stringify({
      events: fields.map((row) => Object.assign({ calendarId: operation.calendarId }, event, row)),
      truncated: false,
    });
  const read = (text: string) =>
    projectScheduledCalendarEvents(text, operation, selectedIds, "apple-calendar-scheduled-v1");
  const approved = { location: "Room 5", calendarName: "Project calendar", attendeeCount: 0 };
  const text = encode({}, approved);
  assert.deepEqual(read(text), { events: [event, { ...event, ...approved }], truncated: false });
  assert.deepEqual(projectScheduledCalendarEvents(text, operation, selectedIds), {
    events: [event, event],
    truncated: false,
  });
  assert.equal(
    projectAppleCalendarEvents(text, operation, selectedIds),
    '{"events":[{"title":"Planning","start":"2026-03-08T01:00:00Z","end":"2026-03-08T02:00:00Z","isAllDay":false},{"title":"Planning","start":"2026-03-08T01:00:00Z","end":"2026-03-08T02:00:00Z","isAllDay":false}],"truncated":false}',
  );
  for (const fields of [
    { location: null },
    { calendarName: 1 },
    { attendeeCount: "0" },
    { attendeeCount: 1.5 },
    { attendeeCount: -1 },
    { attendeeCount: Number.MAX_SAFE_INTEGER + 1 },
    { location: "example.invalid/path" },
    { location: "user@example.invalid" },
    { calendarName: "private\u202e" },
    { calendarName: "\ud800" },
    { location: "é".repeat(513) },
  ]) {
    assert.throws(() => read(encode(fields)), /invalid/i, JSON.stringify(fields));
  }
  for (const key of ["title", "location", "calendarName"]) {
    assert.throws(() => read(encode({ [key]: "Embedded selected-b value" })), /invalid/i, key);
  }
});

void test("an empty foreground selection reads every calendar with runtime calendar names", async () => {
  const calls: unknown[] = [];
  const broker = createPersonalMcpBroker([
    {
      id: binding.connectionId,
      profileId: binding.profileId,
      revoked: new AbortController().signal,
      readTools: createAppleCalendarReadPolicy([]),
      client: {
        async callTool({ arguments: args }) {
          calls.push(args);
          return { content: [{ type: "text", text: "synthetic events" }] };
        },
      },
    },
  ]).bindRun(authority);
  assert.ok(broker);
  const window = { start: "2026-03-08T00:00:00Z", end: "2026-03-09T00:00:00Z" };
  for (const args of [window, { ...window, calendarId: "any-granted" }]) {
    assert.equal(
      await broker.read(binding.connectionId, "calendar_list_events", args),
      "synthetic events",
    );
  }
  assert.deepEqual(calls, [window, { ...window, calendarId: "any-granted" }]);
  await assert.rejects(
    broker.read(binding.connectionId, "calendar_list_events", { ...window, calendarId: "" }),
    /invalid/iu,
  );

  const operation = { ...window, limit: 5 };
  const row = { title: "Planning", start: "2026-03-08T01:00:00Z", end: "2026-03-08T02:00:00Z" };
  const text = (...events: Record<string, unknown>[]) =>
    JSON.stringify({
      events: events.map((event) => Object.assign({}, row, { isAllDay: false }, event)),
      truncated: false,
    });
  assert.equal(
    projectAppleCalendarEvents(
      text(
        { calendarId: "home", calendarName: "Home" },
        { calendarId: "work", calendarName: "owner@example.invalid" },
      ),
      operation,
      [],
    ),
    JSON.stringify({
      events: [
        { ...row, calendarName: "Home", isAllDay: false },
        { ...row, calendarName: "owner@example.invalid", isAllDay: false },
      ],
      truncated: false,
    }),
  );
  for (const event of [
    { calendarId: "home" },
    { calendarId: "", calendarName: "Home" },
    { calendarId: "home", calendarName: "" },
    { calendarId: "home", calendarName: "private\u202e" },
  ]) {
    assert.throws(() => projectAppleCalendarEvents(text(event), operation, []), /invalid/iu);
  }
});
