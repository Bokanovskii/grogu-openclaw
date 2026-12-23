import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  closeAnswerMs,
  createPageWatchdog,
  forcedCloseText,
  pageProbeAfterMs,
  pageProbeCode,
  restartedServerText,
  serverAnswerMs,
  unresponsivePageText,
} from "./browser-mcp-watchdog.mjs";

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
  assert.match(toClient[0].result.content[0].text, /stopped responding for 18 s/u);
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

test("navigation keeps its own deadline and is never probed", (t) => {
  t.after(() => mock.timers.reset());
  const { watchdog, toServer, advance, call } = harness();
  call(1, "browser_navigate");
  advance(pageProbeAfterMs * 4);
  assert.equal(toServer.length, 1);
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

test("a server that stops answering is restarted and its stuck calls fail", (t) => {
  t.after(() => mock.timers.reset());
  let restarts = 0;
  const { watchdog, toServer, toClient, advance, call, reply } = harness(() => (restarts += 1));
  const initialize = { jsonrpc: "2.0", id: 0, method: "initialize", params: { capabilities: {} } };
  watchdog.fromClient(JSON.stringify(initialize));
  reply(0, { capabilities: {} });
  watchdog.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  call(4, "browser_navigate");
  advance(pageProbeAfterMs);
  const ping = toServer.at(-1);
  assert.equal(ping.method, "ping");
  advance(serverAnswerMs - 1);
  assert.equal(restarts, 0, "The server still has time to answer.");
  toClient.length = 0;
  const sent = toServer.length;
  advance(1);
  assert.equal(restarts, 1);
  assert.deepEqual(
    toServer.slice(sent).map(({ id, method }) => [typeof id, method]),
    [
      ["string", "initialize"],
      ["undefined", "notifications/initialized"],
    ],
  );
  const reinit = toServer.at(-2);
  assert.deepEqual(reinit.params, initialize.params);
  assert.deepEqual(toClient, [
    {
      jsonrpc: "2.0",
      id: 4,
      result: {
        isError: true,
        content: [{ type: "text", text: restartedServerText(pageProbeAfterMs + serverAnswerMs) }],
      },
    },
  ]);
  assert.match(toClient[0].result.content[0].text, /browser stopped responding for 35 s/u);
  // The new server's replay answer stays inside the proxy and the next call works.
  reply(reinit.id, { capabilities: {} });
  call(5, "browser_snapshot");
  const done = { content: [{ type: "text", text: "### Page" }] };
  reply(5, done);
  assert.deepEqual(toClient.at(-1), { jsonrpc: "2.0", id: 5, result: done });
  assert.equal(toClient.length, 2);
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
  const { watchdog, toServer, toClient, advance, call, reply } = harness(() => (restarts += 1));
  call(1, "browser_navigate");
  for (let round = 1; round <= 6; round += 1) {
    advance(pageProbeAfterMs);
    const ping = toServer.at(-1);
    assert.equal(ping.id, `alcove-server-ping-${round}`);
    advance(serverAnswerMs - 1);
    reply(ping.id, {});
  }
  const done = { content: [{ type: "text", text: "### Page" }] };
  reply(1, done);
  assert.equal(restarts, 0);
  assert.deepEqual(toClient, [{ jsonrpc: "2.0", id: 1, result: done }]);
  advance(pageProbeAfterMs * 4);
  assert.equal(toServer.length, 7, "An idle server is not pinged.");
  watchdog.close();
});

test("the proxy exits with a dead server so the client sees the connection close", async (t) => {
  const proxy = spawn(process.execPath, [
    fileURLToPath(new URL("./browser-mcp-watchdog.mjs", import.meta.url)),
    process.execPath,
    "-e",
    'process.stdout.write(\'{"jsonrpc":"2.0","method":"last"}\\n\'); process.exit(3)',
  ]);
  t.after(() => proxy.kill("SIGKILL"));
  // The client keeps stdin open, as the SDK does for the whole session.
  let output = "";
  proxy.stdout.on("data", (chunk) => (output += chunk));
  const [code] = await once(proxy, "exit");
  assert.equal(code, 3);
  assert.equal(output, '{"jsonrpc":"2.0","method":"last"}\n');
});
