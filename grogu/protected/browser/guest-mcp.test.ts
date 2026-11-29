import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Page, Request, Response } from "playwright-core";
import { callGuestMcpEpisode, guestMcpCode, type McpReply } from "./guest-mcp.js";
import { createGuestPageFacade } from "./guest-page.js";
import { waitForPageReadiness } from "./readiness.js";
import { createBrowserCapture } from "./snapshot.js";

void test("frozen captures redact values and bind continuations to the current capture", () => {
  const capture = createBrowserCapture();
  const other = createBrowserCapture();
  const raw = '- textbox "Code": synthetic-secret\n' + "x".repeat(28_596);
  const metadata = {
    httpStatus: 200,
    url: "https://example.test/",
    title: "Cities",
    readiness: "loading" as const,
  };
  const first = capture.freeze(metadata, raw);
  assert.equal(first.snapshot.length, 20_000);
  assert.doesNotMatch(first.snapshot, /synthetic-secret/);
  assert.equal(first.readiness, "loading");
  assert.ok(first.nextCursor);
  assert.equal(other.continue(first.nextCursor).status, "invalid");
  const second = capture.continue(first.nextCursor);
  assert.equal(second.status, "ok");
  if (second.status !== "ok") {
    return;
  }
  assert.equal(first.snapshot.length + second.snapshot.length, first.snapshotTotalChars);
  assert.equal(second.nextCursor, undefined);
  capture.freeze(metadata, "new capture");
  assert.equal(capture.continue(first.nextCursor).status, "invalid");
  const limited = capture.freeze(metadata, "x".repeat(1_000_001));
  assert.equal(limited.captureLimited, true);
  assert.equal(limited.snapshotTotalChars, 1_000_000);
  capture.invalidate();
  assert.equal(capture.continue(limited.nextCursor!).status, "invalid");
});

void test("MCP result boundary rejects errors, missing JSON and oversized text instead of echoing raw MCP output", async () => {
  const signal = new AbortController().signal;
  const code = "async (page, browser) => ({ city: 'Seattle' })";
  const cases: Array<{ reply: McpReply | Error; expected: RegExp }> = [
    { reply: new Error("synthetic-secret RPC stack"), expected: /script failed/ },
    {
      reply: { isError: true, content: [{ type: "text", text: "private stack" }] },
      expected: /script failed/,
    },
    { reply: { content: [] }, expected: /no structured result/ },
    { reply: { content: [{ type: "text", text: "invalid JSON" }] }, expected: /malformed JSON/ },
    {
      reply: { content: [{ type: "text", text: '{"result":1}' }] },
      expected: /no browser capture/,
    },
    { reply: { content: [{ type: "text", text: "x".repeat(65_537) }] }, expected: /64 KiB/ },
  ];
  for (const item of cases) {
    await assert.rejects(
      callGuestMcpEpisode({
        client: {
          callTool: async () => {
            if (item.reply instanceof Error) {
              throw item.reply;
            }
            return item.reply;
          },
        },
        parseResponse: (reply) => ({ result: reply.content[0]?.text }),
        code,
        signal,
        deadline: Date.now() + 1_000,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, item.expected);
        assert.doesNotMatch(error.message, /synthetic-secret|private stack/);
        return true;
      },
    );
  }
  const result = {
    result: { cities: ["Seattle"], note: "<script>untrusted text</script>" },
    browser: {
      status: "blocked",
      reason: "The site refused access (HTTP 403).",
      httpStatus: 403,
      url: "https://example.test/",
    },
  };
  const text = await callGuestMcpEpisode({
    client: {
      callTool: async () => ({ content: [{ type: "text", text: JSON.stringify(result) }] }),
    },
    parseResponse: (reply) => ({ result: reply.content[0]?.text }),
    code,
    signal,
    deadline: Date.now() + 1_000,
  });
  assert.deepEqual(JSON.parse(text), result);
  assert.throws(() => guestMcpCode(" "), /nonempty/);
  assert.throws(() => guestMcpCode("x".repeat(48 * 1024 + 1)), /48 KiB/);
});

void test("guest facade records actual document refusal and invalidates capture after navigation or stop", async () => {
  const events = new EventEmitter();
  const frame = {};
  const target = Object.assign(events, {
    mainFrame: () => frame,
    isClosed: () => false,
    ariaSnapshot: async () => "city".repeat(7_149),
    title: async () => "Cities",
    url: () => "https://example.test/",
  });
  // The fixture emits the external Playwright events. It does not implement capture decisions.
  const page = target as unknown as Page;
  const request = {
    isNavigationRequest: () => true,
    frame: () => frame,
    resourceType: () => "document",
  } as unknown as Request;
  const response = (status: number) =>
    ({
      request: () => request,
      status: () => status,
      url: () => target.url(),
    }) as unknown as Response;
  const controller = new AbortController();
  // This budget cannot spend the reserved settle second; capture must report loading.
  const facade = createGuestPageFacade(page, controller.signal, Date.now() + 1_000);
  events.emit("request", request);
  events.emit("response", response(403));
  const refusal = await facade.snapshot();
  assert.deepEqual(refusal, {
    status: "blocked",
    reason: "The site refused access (HTTP 403).",
    httpStatus: 403,
    url: "https://example.test/",
  });
  events.emit("request", request);
  events.emit("response", response(200));
  const first = await facade.snapshot();
  assert.equal(first.status, "ok");
  if (first.status !== "ok") {
    return;
  }
  assert.equal(first.readiness, "loading");
  assert.equal(first.snapshot.length, 20_000);
  assert.ok(first.nextCursor);
  const second = await facade.snapshot({ cursor: first.nextCursor });
  assert.equal(second.status, "ok");
  if (second.status !== "ok") {
    return;
  }
  assert.equal(second.snapshot.length, 8_596);
  events.emit("framenavigated", frame);
  assert.equal((await facade.snapshot({ cursor: first.nextCursor })).status, "invalid");
  controller.abort();
  assert.equal((await facade.snapshot()).status, "unavailable");
  assert.equal(events.listenerCount("request"), 0);
});

void test("readiness remains bounded when the renderer does not return", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  for (const [remaining, wait] of [
    [60_000, 5_000],
    [2_500, 1_500],
  ] as const) {
    const reached = Promise.withResolvers<void>();
    const events = new EventEmitter();
    const target = Object.assign(events, {
      isClosed: () => false,
      evaluate: async () => {
        reached.resolve();
        return new Promise<boolean>(() => {
          // A stuck renderer never completes its evaluation.
        });
      },
    });
    const result = waitForPageReadiness(
      target as unknown as Page,
      { pending: new Set(), changedAt: Date.now() - 500 },
      new AbortController().signal,
      Date.now() + remaining,
    );
    await reached.promise;
    t.mock.timers.tick(wait);
    assert.equal(await result, "loading");
    assert.equal(events.listenerCount("close"), 0);
  }
});
