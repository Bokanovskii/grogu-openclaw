import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mock, test } from "node:test";
import mcp from "playwright-core/lib/utilsBundle";
import {
  closeAnswerMs,
  createPageWatchdog,
  forcedCloseText,
  openBrowserEndpoint,
  pageProbeAfterMs,
  pageProbeCode,
  restartedServerText,
  serverAnswerMs,
  unresponsivePageText,
} from "./browser-mcp-watchdog.mjs";
import { browserScriptPhaseKey } from "./browser-page-setup.mjs";

function harness(restart) {
  mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const toServer = [];
  const toClient = [];
  const watchdog = createPageWatchdog({
    toServer: (line) => toServer.push(JSON.parse(line)),
    toClient: (line) => toClient.push(JSON.parse(line)),
    restart,
    now: () => clock,
  });
  const advance = (ms) => {
    clock += ms;
    mock.timers.tick(ms);
  };
  const call = (id, name) =>
    watchdog.fromClient(
      JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name } }),
    );
  const reply = (id, result) => watchdog.fromServer(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const probeResult = (alive) => ({
    content: [{ type: "text", text: `### Result\n${alive}\n` }],
  });
  return { watchdog, toServer, toClient, advance, call, reply, probeResult };
}

test("a hung page step is closed and fails with a specific reason", (t) => {
  t.after(() => mock.timers.reset());
  const { watchdog, toServer, toClient, advance, call, reply, probeResult } = harness();
  call(7, "browser_evaluate");
  advance(pageProbeAfterMs - 1);
  assert.equal(toServer.length, 1, "No probe before the page has been busy long enough.");
  advance(1);
  const probe = toServer[1];
  assert.equal(probe.params.name, "browser_run_code_unsafe");
  assert.equal(probe.params.arguments.code, pageProbeCode);
  advance(3000);
  reply(probe.id, probeResult(false));
  assert.equal(toClient.length, 0, "The probe answer never reaches the SDK.");
  // Closing the page makes Playwright reject the stuck call.
  reply(7, {
    isError: true,
    content: [{ type: "text", text: "### Error\nError: Target page has been closed" }],
  });
  assert.deepEqual(toClient, [
    {
      jsonrpc: "2.0",
      id: 7,
      result: {
        isError: true,
        content: [{ type: "text", text: unresponsivePageText(pageProbeAfterMs + 3000) }],
      },
    },
  ]);
  assert.match(
    toClient[0].result.content[0].text,
    /stopped responding for 18 s.*Navigate to the page again to continue/u,
  );
  watchdog.close();
});

test("a stuck call rejected before the probe answers still gets the specific reason", (t) => {
  t.after(() => mock.timers.reset());
  const { watchdog, toServer, toClient, advance, call, reply, probeResult } = harness();
  call(9, "browser_evaluate");
  advance(pageProbeAfterMs);
  const probe = toServer[1];
  advance(3000);
  // Real Playwright MCP order: page.close() rejects the stuck call first.
  reply(9, {
    isError: true,
    content: [{ type: "text", text: "### Error\nTarget page, context or browser has been closed" }],
  });
  assert.equal(toClient.length, 0, "The stuck call waits for the probe verdict.");
  reply(probe.id, probeResult(false));
  assert.equal(toClient.length, 1);
  assert.match(toClient[0].result.content[0].text, /stopped responding for 18 s/u);
  watchdog.close();
});

test("a slow but responsive page keeps running without a cap", (t) => {
  t.after(() => mock.timers.reset());
  const { watchdog, toServer, toClient, advance, call, reply, probeResult } = harness();
  call("a", "browser_wait_for");
  for (let round = 1; round <= 3; round += 1) {
    advance(pageProbeAfterMs);
    const probe = toServer.at(-1);
    assert.equal(probe.id, `alcove-page-probe-${round}`);
    reply(probe.id, probeResult(true));
  }
  const done = { content: [{ type: "text", text: "### Result\nok" }] };
  reply("a", done);
  assert.deepEqual(toClient, [{ jsonrpc: "2.0", id: "a", result: done }]);
  advance(pageProbeAfterMs * 2);
  assert.equal(toServer.length, 4, "Settled calls are no longer probed.");
  watchdog.close();
});

test("a hung navigation closes the page and gives the next navigation a clean start", (t) => {
  t.after(() => mock.timers.reset());
  const { watchdog, toServer, toClient, advance, call, reply, probeResult } = harness();
  call(1, "browser_navigate");
  advance(pageProbeAfterMs);
  const probe = toServer[1];
  assert.equal(probe?.params.name, "browser_run_code_unsafe");
  advance(6_000);
  reply(1, {
    isError: true,
    content: [{ type: "text", text: "### Error\nTarget page, context or browser has been closed" }],
  });
  reply(probe.id, probeResult(false));
  assert.match(
    toClient[0].result.content[0].text,
    /stopped responding for 21 s while it was opening.*The site did not answer\. Use another source instead of opening it again\./u,
  );

  call(2, "browser_navigate");
  const recovered = { content: [{ type: "text", text: "### Page\n- Page Title: Recovery" }] };
  reply(2, recovered);
  assert.deepEqual(toClient[1], { jsonrpc: "2.0", id: 2, result: recovered });
  watchdog.close();
});

void test("a missing locator directs script recovery without replaying earlier steps", (t) => {
  t.after(() => mock.timers.reset());
  const { watchdog, toClient, call, reply } = harness();
  const text = "### Error\nTimeoutError: locator.innerText: Timeout 30000ms exceeded.";
  const result = { isError: true, content: [{ type: "text", text }] };
  call(1, "browser_run_code_unsafe");
  reply(1, result);
  const recovered = toClient[0].result;
  assert.equal(recovered.isError, true);
  assert.ok(recovered.content[0].text.startsWith(text));
  assert.match(recovered.content[0].text, /Earlier steps may have run.*Inspect the current page/u);
  assert.match(recovered.content[0].text, /optional.*report the missing element/u);

  const unexpected = {
    isError: true,
    content: [{ type: "text", text: "### Error\nTypeError: Unexpected script error" }],
  };
  call(2, "browser_run_code_unsafe");
  reply(2, unexpected);
  assert.deepEqual(toClient[1].result, unexpected);
  watchdog.close();
});

test("a navigation that times out waiting for DOMContentLoaded directs the model to inspect the existing page", (t) => {
  t.after(() => mock.timers.reset());
  const { watchdog, toClient, call, reply } = harness();
  const timeout =
    '### Error\nTimeoutError: browserBackend.callTool: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://example.test/", waiting until "domcontentloaded"\n';
  const navigationResult = { isError: true, content: [{ type: "text", text: timeout }] };
  call(1, "browser_navigate");
  reply(1, navigationResult);
  assert.equal(toClient[0].result.isError, true);
  const recovery = toClient[0].result.content[0].text;
  assert.ok(recovery.startsWith(timeout));
  assert.match(recovery.slice(timeout.length), /browser_snapshot once/u);
  assert.match(recovery.slice(timeout.length), /do not repeat/u);

  const failedConnection = {
    isError: true,
    content: [{ type: "text", text: "### Error\nError: net::ERR_NAME_NOT_RESOLVED" }],
  };
  call(2, "browser_navigate");
  reply(2, failedConnection);
  assert.deepEqual(toClient[1].result, failedConnection);
  watchdog.close();
});

test("a lost page probe preserves the navigation error and restarts the browser", (t) => {
  t.after(() => mock.timers.reset());
  let restarts = 0;
  const { watchdog, toServer, toClient, advance, call, reply } = harness(() => (restarts += 1));
  call(1, "browser_navigate");
  advance(pageProbeAfterMs);
  const ping = toServer.find(({ method }) => method === "ping");
  reply(ping.id, {});
  const timeout = {
    isError: true,
    content: [
      {
        type: "text",
        text: '### Error\nTimeoutError: browserBackend.callTool: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://example.test/", waiting until "domcontentloaded"\n',
      },
    ],
  };
  reply(1, timeout);
  advance(serverAnswerMs);
  assert.equal(restarts, 1);
  assert.deepEqual(
    toClient,
    [{ jsonrpc: "2.0", id: 1, result: timeout }],
    "Do not suggest a snapshot of a page that no longer exists.",
  );
  watchdog.close();
});

test("a server that stops answering is retired and its stuck calls fail", (t) => {
  t.after(() => mock.timers.reset());
  let restarts = 0;
  const { watchdog, toServer, toClient, advance, call } = harness(() => (restarts += 1));
  call(4, "browser_navigate");
  advance(pageProbeAfterMs);
  assert.ok(toServer.some(({ method }) => method === "ping"));
  advance(serverAnswerMs - 1);
  assert.equal(restarts, 0, "The server still has time to answer.");
  toClient.length = 0;
  const sent = toServer.length;
  advance(1);
  assert.equal(restarts, 1);
  assert.equal(toServer.length, sent, "Do not send requests to the retired server.");
  assert.deepEqual(toClient, [
    {
      jsonrpc: "2.0",
      id: 4,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: restartedServerText(pageProbeAfterMs + serverAnswerMs, "browser_navigate"),
          },
        ],
      },
    },
  ]);
  assert.match(
    toClient[0].result.content[0].text,
    /browser stopped responding for 35 s while opening the page.*Use another source instead of opening it again\./u,
  );
  watchdog.close();
});

test("a close that hangs on a responsive server stops the browser and succeeds", (t) => {
  t.after(() => mock.timers.reset());
  let restarts = 0;
  const { watchdog, toServer, toClient, advance, call, reply } = harness(() => (restarts += 1));
  call(1, "browser_close");
  advance(closeAnswerMs - 1);
  assert.equal(restarts, 0, "Closing still has time to finish.");
  advance(1);
  assert.equal(restarts, 1);
  assert.deepEqual(toClient, [
    {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: forcedCloseText(closeAnswerMs) }] },
    },
  ]);
  // The new server serves the next call, and the old close deadline never fires again.
  call(2, "browser_navigate");
  reply(2, { content: [{ type: "text", text: "### Page" }] });
  advance(pageProbeAfterMs + serverAnswerMs);
  assert.equal(restarts, 1);
  assert.equal(toServer.filter(({ method }) => method === "ping").length, 0);
  watchdog.close();
});

test("a cancelled close never restarts the server", (t) => {
  t.after(() => mock.timers.reset());
  let restarts = 0;
  const { watchdog, toClient, advance, call } = harness(() => (restarts += 1));
  call(1, "browser_close");
  watchdog.fromClient(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
  );
  advance(closeAnswerMs + pageProbeAfterMs + serverAnswerMs);
  assert.equal(restarts, 0);
  assert.deepEqual(toClient, []);
  watchdog.close();
});

test("a close that answers in time keeps the server", (t) => {
  t.after(() => mock.timers.reset());
  let restarts = 0;
  const { watchdog, toClient, advance, call, reply } = harness(() => (restarts += 1));
  call(1, "browser_close");
  const closed = { content: [{ type: "text", text: "### Result\nNo open tabs." }] };
  reply(1, closed);
  advance(closeAnswerMs * 2);
  assert.equal(restarts, 0);
  assert.deepEqual(toClient, [{ jsonrpc: "2.0", id: 1, result: closed }]);
  watchdog.close();
});

test("a slow page on a responsive server keeps loading without a cap", (t) => {
  t.after(() => mock.timers.reset());
  let restarts = 0;
  const { watchdog, toServer, toClient, advance, call, reply, probeResult } = harness(
    () => (restarts += 1),
  );
  call(1, "browser_navigate_back");
  for (let round = 0; round < 5; round += 1) {
    const sent = toServer.length;
    advance(pageProbeAfterMs);
    const packets = toServer.slice(sent);
    const probe = packets.find(({ params }) => params?.name === "browser_run_code_unsafe");
    const ping = packets.find(({ method }) => method === "ping");
    assert.ok(probe && ping);
    reply(probe.id, probeResult(true));
    reply(ping.id, {});
  }
  const done = { content: [{ type: "text", text: "### Page" }] };
  reply(1, done);
  assert.equal(restarts, 0);
  assert.deepEqual(toClient, [{ jsonrpc: "2.0", id: 1, result: done }]);
  const sent = toServer.length;
  advance(pageProbeAfterMs * 4);
  assert.equal(toServer.length, sent, "An idle browser is not probed.");
  watchdog.close();
});

test(
  "a stalled browser startup fails explicitly and the next action starts a fresh browser",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const startup = Promise.withResolvers();
    let launches = 0;
    const gate = createServer((_req, res) => {
      if (++launches === 1) {
        startup.resolve();
      } else {
        res.end();
      }
    }).listen(0, "127.0.0.1");
    t.after(() => {
      gate.closeAllConnections();
      gate.close();
    });
    await once(gate, "listening");
    const proxy = await openBrowserEndpoint({
      command: process.execPath,
      args: [
        "-e",
        `const { createInterface } = require("node:readline");
       const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
       createInterface({ input: process.stdin }).on("line", async (line) => {
         const { id, method, params } = JSON.parse(line);
         if (method === "initialize" || method === "ping") send(id, {});
         if (method !== "tools/call") return;
         if (params.name === "browser_wait_for") {
           await fetch(${JSON.stringify(`http://127.0.0.1:${gate.address().port}`)});
           send(id, { isError: true, content: [{ type: "text", text: "Either time, text or textGone must be provided" }] });
         } else {
           send(id, { content: [{ type: "text", text: params.arguments.url }] });
         }
       });`,
      ],
    });
    t.after(() => proxy.close());
    const client = new mcp.Client({ name: "fixture", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new mcp.StreamableHTTPClientTransport(new URL(proxy.config.url), {
        requestInit: { headers: proxy.config.headers },
      }),
    );
    const call = (url) =>
      client.callTool({ name: "browser_navigate", arguments: { url } }, undefined, {
        timeout: 180_000,
      });
    const first = call("https://example.test/first");
    await startup.promise;
    t.mock.timers.tick(60_000);
    const failure = await first;
    assert.equal(failure.isError, true);
    assert.match(failure.content[0].text, /The browser stopped responding/u);
    assert.equal(launches, 1, "The failed action must not be replayed.");
    const next = await call("https://example.test/next");
    assert.equal(next.content[0].text, "https://example.test/next");
    assert.equal(launches, 2);
  },
);

test("the browser relay gives parallel navigations their own page results in arrival order", async (t) => {
  let started = Promise.withResolvers();
  let release = Promise.withResolvers();
  const gate = createServer(async (_req, res) => {
    started.resolve();
    await release.promise;
    res.end();
  }).listen(0, "127.0.0.1");
  t.after(() => {
    release.resolve();
    gate.closeAllConnections();
    gate.close();
  });
  await once(gate, "listening");
  const proxy = await openBrowserEndpoint({
    command: process.execPath,
    args: [
      "-e",
      `const { createInterface } = require("node:readline");
       let page;
       let pending = false;
       const send = (id, text, isError) => console.log(JSON.stringify({
         jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text }] },
       }));
       createInterface({ input: process.stdin }).on("line", async (line) => {
         const { id, method, params } = JSON.parse(line);
         if (method === "initialize") {
           console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { capabilities: {} } }));
         } else if (method === "tools/call" && params.name === "browser_wait_for") {
           send(id, "Either time, text or textGone must be provided", true);
         } else if (method === "tools/call") {
           if (pending) return send(id, "Page changed before the previous result was ready", true);
           if (params.name === "browser_navigate") {
             page = params.arguments.url;
             if (page === "https://example.test/first") {
               pending = true;
               await fetch(${JSON.stringify(`http://127.0.0.1:${gate.address().port}`)});
               pending = false;
             }
           }
           send(id, page);
         }
       });`,
    ],
  });
  t.after(() => proxy.close());
  const client = new mcp.Client({ name: "fixture", version: "1" });
  t.after(() => client.close());
  const transport = new mcp.StreamableHTTPClientTransport(new URL(proxy.config.url), {
    requestInit: { headers: proxy.config.headers },
  });
  await client.connect(transport);
  const actions = [
    ["browser_navigate", "https://example.test/first"],
    ["browser_navigate", "https://example.test/second"],
    ["browser_snapshot"],
    ["browser_navigate", "https://example.test/third"],
  ];
  const batch = async (offset) => {
    const response = await fetch(proxy.config.url, {
      method: "POST",
      headers: {
        ...proxy.config.headers,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": transport.sessionId,
      },
      body: JSON.stringify(
        actions.map(([name, url], id) => ({
          jsonrpc: "2.0",
          id: id + offset,
          method: "tools/call",
          params: { name, arguments: url ? { url } : {} },
        })),
      ),
    });
    assert.equal(response.status, 200);
    return (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
  };
  const parallel = batch(0);
  await started.promise;
  release.resolve();
  assert.deepEqual(
    (await parallel).map(({ id, result }) => [id, result.content[0].text]),
    [
      [0, actions[0][1]],
      [1, actions[1][1]],
      [2, actions[1][1]],
      [3, actions[3][1]],
    ],
  );
  started = Promise.withResolvers();
  release = Promise.withResolvers();
  const turn = new AbortController();
  proxy.setTurnSignal(turn.signal);
  const interrupted = batch(4);
  await started.promise;
  turn.abort();
  release.resolve();
  assert.deepEqual(
    (await interrupted).filter(({ error }) => error).map(({ id, error }) => [id, error.code]),
    [
      [5, -32800],
      [6, -32800],
      [7, -32800],
    ],
  );
  proxy.setTurnSignal(new AbortController().signal);
  const next = await client.callTool({
    name: "browser_navigate",
    arguments: { url: actions[3][1] },
  });
  assert.equal(next.content[0].text, actions[3][1]);
});

test("the browser endpoint stays lazy and recovers from exit or page crash without replay", async (t) => {
  let startups = 0;
  const firstStartup = Promise.withResolvers();
  const release = Promise.withResolvers();
  const gate = createServer(async (_req, res) => {
    const startup = ++startups;
    if (startup === 1) {
      firstStartup.resolve();
      await release.promise;
    }
    res.writeHead(startup === 2 ? 503 : 200).end();
  }).listen(0, "127.0.0.1");
  t.after(() => {
    release.resolve();
    gate.closeAllConnections();
    gate.close();
  });
  await once(gate, "listening");
  const proxy = await openBrowserEndpoint({
    command: process.execPath,
    args: [
      "-e",
      `const { createInterface } = require("node:readline");
    let crashed = false;
    const send = (packet) => console.log(JSON.stringify({ jsonrpc: "2.0", ...packet }));
    createInterface({ input: process.stdin }).on("line", async (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { capabilities: {} } });
      if (method === "tools/call") {
        if (params.name === "browser_wait_for") {
          const ready = await fetch(${JSON.stringify(`http://127.0.0.1:${gate.address().port}`)});
          if (!ready.ok) process.exit(4);
          send({ id, result: { isError: true, content: [{ type: "text", text: "Either time, text or textGone must be provided" }] } });
          return;
        }
        if (params.name === "browser_navigate") crashed = true;
        if (crashed) {
          send({ id, result: { isError: true, content: [{ type: "text", text: "### Error\\nError: browserBackend.callTool: Target crashed " }] } });
          return;
        }
        if (params.name === "browser_run_code_unsafe") {
          if (!params._meta?.[${JSON.stringify(browserScriptPhaseKey)}]) process.exit(5);
          send({ id, result: { content: [{ type: "text", text: "script result" }], _meta: {
            [${JSON.stringify(browserScriptPhaseKey)}]: {
              navigation_ms: 31, sleep_ms: 12, wait_ms: 9, read_ms: 3, screenshot_ms: 16, tab_count: 2,
            },
            unrelated: true,
          } } });
          return;
        }
        if (params.name !== "browser_snapshot") process.exit(3);
        if (params._meta?.progressToken !== undefined) {
          send({method:"notifications/progress", params:{progressToken:params._meta.progressToken, progress:1}});
        }
        send({ id, result: { content: [{ type: "text", text: params.name.repeat(20000) }] } });
      }
    });`,
    ],
  });
  t.after(() => proxy.close());
  assert.equal((await fetch(proxy.config.url)).status, 403);
  const client = new mcp.Client({ name: "fixture", version: "1" });
  t.after(() => client.close());
  const transport = new mcp.StreamableHTTPClientTransport(new URL(proxy.config.url), {
    requestInit: { headers: proxy.config.headers },
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 25);
  assert.match(
    tools.find(({ name }) => name === "browser_navigate")?.description ?? "",
    /reuses the current tab; read each page before navigating/iu,
  );
  assert.equal(startups, 0);
  const post = (packet, signal) =>
    fetch(proxy.config.url, {
      method: "POST",
      signal,
      headers: {
        ...proxy.config.headers,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": transport.sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...packet }),
    });
  const requestId = "overtaken-action";
  assert.equal(
    (await post({ method: "notifications/cancelled", params: { requestId } })).status,
    202,
  );
  const overtaken = await post({
    id: requestId,
    method: "tools/call",
    params: { name: "browser_click" },
  });
  assert.match(await overtaken.text(), /Browser action cancelled/u);
  const abort = new AbortController();
  const clickId = "queued-action";
  const cancelled = post(
    { id: clickId, method: "tools/call", params: { name: "browser_click" } },
    abort.signal,
  ).then((response) => response.text());
  const aborted = assert.rejects(cancelled, { name: "AbortError" });
  await firstStartup.promise;
  const progress = Promise.withResolvers();
  await proxy.admitToolCall("sdk-cold");
  const snapshot = client.callTool(
    { name: "browser_snapshot", _meta: { "com.github.copilot/toolCallId": "sdk-cold" } },
    undefined,
    { onprogress: progress.resolve },
  );
  assert.equal(
    (await post({ method: "notifications/cancelled", params: { requestId: clickId } })).status,
    202,
  );
  abort.abort();
  await aborted;
  release.resolve();
  const done = await snapshot;
  assert.equal((await progress.promise).progress, 1);
  assert.equal(done.content[0].text, "browser_snapshot".repeat(20000));
  const coldTiming = proxy.finishToolCall("sdk-cold");
  assert.ok(coldTiming?.startup_wait_ms > 0);
  assert.ok(coldTiming.backend_ms >= 0);
  assert.equal(proxy.finishToolCall("sdk-cold"), undefined);
  assert.equal(startups, 1);
  await proxy.admitToolCall("sdk-unmatched");
  await client.callTool({
    name: "browser_snapshot",
    _meta: { "com.github.copilot/toolCallId": "delayed-other-call" },
  });
  assert.equal(proxy.finishToolCall("sdk-unmatched")?.backend_ms, undefined);
  await proxy.admitToolCall("sdk-warm");
  await client.callTool({
    name: "browser_snapshot",
    _meta: { "com.github.copilot/toolCallId": "sdk-warm" },
  });
  const warmTiming = proxy.finishToolCall("sdk-warm");
  assert.equal(warmTiming?.startup_wait_ms, undefined);
  assert.ok(warmTiming.backend_ms >= 0);
  await proxy.admitToolCall("sdk-script");
  const script = await client.callTool({
    name: "browser_run_code_unsafe",
    arguments: { code: "async () => 1" },
    _meta: { "com.github.copilot/toolCallId": "sdk-script" },
  });
  assert.equal(script.content[0].text, "script result");
  assert.deepEqual(script._meta, { unrelated: true });
  assert.deepEqual(proxy.finishToolCall("sdk-script")?.script, {
    navigation_ms: 31,
    sleep_ms: 12,
    wait_ms: 9,
    read_ms: 3,
    screenshot_ms: 16,
    tab_count: 2,
  });
  const failure = await client.callTool({ name: "browser_close" });
  assert.match(failure.content[0].text, /Playwright exited before answering \(exit 3\)/u);
  const startupFailure = await client.callTool({ name: "browser_snapshot" });
  assert.match(startupFailure.content[0].text, /Playwright exited before answering \(exit 4\)/u);
  const recovered = await client.callTool({ name: "browser_snapshot" });
  assert.equal(recovered.content[0].text, "browser_snapshot".repeat(20000));
  assert.equal(startups, 3);
  const crash = await client.callTool({
    name: "browser_navigate",
    arguments: { url: "about:blank" },
  });
  assert.equal(crash.isError, true);
  assert.deepEqual(crash.content, [
    { type: "text", text: "### Error\nError: browserBackend.callTool: Target crashed " },
  ]);
  assert.equal(startups, 3, "the crash must not replay the failed action");
  const next = await client.callTool({ name: "browser_snapshot" });
  assert.equal(next.content[0].text, "browser_snapshot".repeat(20000));
  assert.equal(startups, 4);
});
