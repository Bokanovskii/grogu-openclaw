import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

const require = createRequire("/opt/member-runtime/package.json");
const { Client, StdioClientTransport } = require("playwright-core/lib/utilsBundle");
const { tools } = require("playwright-core/lib/coreBundle");
const mcp = require("@playwright/mcp/package.json");
const cli = join(dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");
const browserPins = require(
  join(dirname(require.resolve("playwright-core/package.json")), "browsers.json"),
);
const started = performance.now();
const client = new Client({ name: "grogu-operator-capacity", version: "1" }, { capabilities: {} });
let requests = 0;
let requestUserAgent;
const page = '<!doctype html><title>Grogu capacity</title><main id="result">42</main>';
const server = createServer((request, response) => {
  if (++requests > 32 || request.method !== "GET" || request.url !== "/") {
    response.writeHead(404).end();
    return;
  }
  requestUserAgent = request.headers["user-agent"];
  response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" }).end(page);
});
let transport;
let diagnostics = "";
const result = { scope: "trusted-operator-predeployment-only", mcpVersion: mcp.version };

async function call(name, args) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000 });
  assert.notEqual(response.isError, true, JSON.stringify(response).slice(0, 8192));
  return response;
}

function value(response) {
  const parsed = tools.parseResponse(response);
  assert.equal(typeof parsed.result, "string", "The maintained MCP response has no Result.");
  return JSON.parse(parsed.result);
}

try {
  assert.equal(process.getuid(), 10001);
  assert.equal(process.version, "v26.13.1");
  assert.equal(mcp.version, "0.0.86");
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      cli,
      "--browser",
      "chromium",
      "--headless",
      "--executable-path",
      "/opt/chromium/chrome-linux-arm64/chrome",
      "--isolated",
      "--sandbox",
      "--timeout-action",
      "5000",
      "--timeout-navigation",
      "10000",
    ],
    cwd: "/work",
    env: {
      HOME: "/work/home",
      TMPDIR: "/work",
      PATH: "/opt/node/bin:/usr/local/bin:/usr/bin:/bin",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    stderr: "pipe",
    maxBufferSize: 65536,
  });
  transport.stderr.on("data", (chunk) => {
    diagnostics = (diagnostics + chunk.toString()).slice(-8192);
  });
  await client.connect(transport, { timeout: 10000 });
  const schemas = new Map(
    (await client.listTools({}, { timeout: 10000 })).tools.map((tool) => [
      tool.name,
      tool.inputSchema,
    ]),
  );
  for (const [name, field] of [
    ["browser_navigate", "url"],
    ["browser_evaluate", "function"],
    ["browser_run_code_unsafe", "code"],
  ]) {
    assert.equal(
      schemas.get(name)?.properties?.[field]?.type,
      "string",
      `The pinned MCP changed ${name}.`,
    );
  }
  assert.ok(schemas.has("browser_close"), "The pinned MCP has no browser_close.");
  const navigationStarted = performance.now();
  await call("browser_navigate", { url: `http://127.0.0.1:${server.address().port}/` });
  result.startupSeconds = (performance.now() - navigationStarted) / 1000;
  result.page = value(
    await call("browser_evaluate", {
      function:
        "() => ({title:document.title,value:Number(document.querySelector('#result').textContent)})",
    }),
  );
  assert.deepEqual(result.page, { title: "Grogu capacity", value: 42 });
  result.pageUserAgent = value(
    await call("browser_evaluate", { function: "() => navigator.userAgent" }),
  );
  result.requestUserAgent = requestUserAgent;
  result.browser = value(
    await call("browser_run_code_unsafe", {
      code: `async (page) => {
      const session = await page.context().browser().newBrowserCDPSession();
      try {
        const version = await session.send('Browser.getVersion');
        const info = await session.send('SystemInfo.getProcessInfo');
        const browsers = info.processInfo.filter((entry) => entry.type === 'browser');
        if (browsers.length !== 1 || !Number.isSafeInteger(browsers[0].id) || browsers[0].id <= 0)
          throw new Error('The existing browser PID is ambiguous.');
        const pid = browsers[0].id;
        const fs = process.getBuiltinModule('fs');
        const read = (path, limit) => {
          const fd = fs.openSync(path, 'r');
          const bytes = Buffer.alloc(limit + 1);
          let size = 0;
          try {
            while (size < bytes.length) {
              const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
              if (!count) break;
              size += count;
            }
          } finally { fs.closeSync(fd); }
          if (size > limit) throw new Error('Private procfs receipt exceeds its budget.');
          return bytes.subarray(0, size);
        };
        if (fs.readlinkSync('/proc/' + pid + '/exe') !== '/opt/chromium/chrome-linux-arm64/chrome')
          throw new Error('The browser executable does not match the pinned path.');
        const cgroup = read('/proc/self/cgroup', 4096).toString();
        if (read('/proc/' + pid + '/cgroup', 4096).toString() !== cgroup)
          throw new Error('The browser is outside the MCP job cgroup.');
        const parents = [];
        let ancestor = pid;
        for (let depth = 0; ancestor !== process.pid && depth < 8; ++depth) {
          const status = read('/proc/' + ancestor + '/status', 8192).toString();
          const uid = /^Uid:\\s+([^\\n]+)$/m.exec(status);
          const parent = /^PPid:\\s+(\\d+)$/m.exec(status);
          if (!uid || uid[1].trim().split(/\\s+/).some((value) => Number(value) !== 10001) || !parent)
            throw new Error('The browser parent chain is not job-owned.');
          parents.push(ancestor);
          ancestor = Number(parent[1]);
          if (!ancestor) break;
        }
        if (ancestor !== process.pid) throw new Error('The browser is not a child of this MCP server.');
        const bytes = read('/proc/' + pid + '/cmdline', 8192);
        if (!bytes.length || bytes[bytes.length - 1] !== 0)
          throw new Error('The actual browser argv is missing or truncated.');
        const args = bytes.toString().split('\\0').slice(0, -1);
        if (args[0] !== '/opt/chromium/chrome-linux-arm64/chrome')
          throw new Error('The actual browser argv has an unexpected executable.');
        const result = {product:version.product,userAgent:version.userAgent,args,
          browserPid:pid,mcpPid:process.pid,parents,cgroup,argvSource:'job-private procfs'};
        if (Buffer.byteLength(JSON.stringify(result)) > 16384)
          throw new Error('The browser receipt exceeds its response budget.');
        return result;
      } finally { await session.detach(); }
    }`,
    }),
  );
  assert.equal(
    result.browser.product.split("/")[1],
    browserPins.browsers.find((entry) => entry.name === "chromium").browserVersion,
  );
  assert.equal(result.browser.mcpPid, transport.pid, "The receipt belongs to another MCP process.");
  result.normalizedIdentityAcceptance = "unclaimed; unchanged MCP defaults";
  for (const arg of result.browser.args) {
    assert.ok(
      !["--no-sandbox", "--disable-seccomp-filter-sandbox", "--disable-namespace-sandbox"].includes(
        arg,
      ),
      "The MCP browser disabled a sandbox layer.",
    );
  }
  await call("browser_navigate", { url: "chrome://sandbox" });
  result.sandbox = value(
    await call("browser_evaluate", { function: "() => document.body.innerText" }),
  );
  for (const name of ["PID namespaces", "Network namespaces", "Seccomp-BPF sandbox"]) {
    assert.match(result.sandbox, new RegExp(`${name}\\s+Yes`), `${name} is required.`);
  }
  await call("browser_close", {});
  result.ok = true;
} catch (error) {
  result.ok = false;
  result.error = String(error).slice(0, 8192);
  result.diagnostics = diagnostics;
  process.exitCode = 1;
} finally {
  await client.close();
  server.closeAllConnections();
  await new Promise((resolve) => {
    server.close(resolve);
  });
}
result.seconds = (performance.now() - started) / 1000;
console.log(JSON.stringify(result));
