import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createPageWatchdog,
  pageProbeAfterMs,
  pageProbeCode,
  unresponsivePageText,
} from "./browser-mcp-watchdog.mjs";

function harness() {
  mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const toServer = [];
  const toClient = [];
  const watchdog = createPageWatchdog({
    toServer: (line) => toServer.push(JSON.parse(line)),
    toClient: (line) => toClient.push(JSON.parse(line)),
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
