import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { readBrowserProcessEvidence } from "./browser-process.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
assert.equal(process.platform, "linux");
assert.equal(process.arch, "arm64");
assert.equal(process.getuid(), 10001);
assert.equal(process.getgid(), 10001);
assert.equal(process.version, "v26.13.1");
const work = await stat("/work");
assert.equal(work.uid, process.getuid(), "Supervisor must supply private /work.");
assert.equal(work.mode & 0o777, 0o700);

const lock = JSON.parse(await readFile(new URL("package-lock.json", import.meta.url)));
for (const name of ["@playwright/mcp", "playwright", "playwright-core"]) {
  const installed = require(`${name}/package.json`).version;
  assert.equal(installed, lock.packages[`node_modules/${name}`].version);
}
const mcpVersion = execFileSync(
  process.execPath,
  [path.join(path.dirname(require.resolve("@playwright/mcp/package.json")), "cli.js"), "--version"],
  { encoding: "utf8", timeout: 10_000, maxBuffer: 8192 },
).trim();
assert.ok(mcpVersion.includes(lock.packages["node_modules/@playwright/mcp"].version));

const scratch = await mkdtemp("/work/node-smoke-");
let browser;
try {
  const file = path.join(scratch, "synthetic.json");
  await writeFile(file, JSON.stringify({ value: 6 * 7 }));
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { value: 42 });
  const { CopilotClient, RuntimeConnection } = await import("@microsoft/copilot-sdk");
  const client = new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: scratch }),
    github: { useLoggedInUser: false },
  });
  try {
    const sdkSession = await client.createSession({
      workingDirectory: scratch,
      model: "image-smoke",
      github: { capi: { enabled: false }, telemetryEnabled: false },
      inference: {
        defaultProvider: "image-smoke",
        providers: [
          {
            name: "image-smoke",
            type: "openai",
            baseUrl: "http://127.0.0.1:1/v1",
            wireApi: "completions",
          },
        ],
      },
      tools: { availableTools: [] },
    });
    await sdkSession.disconnect();
  } finally {
    await client.stop();
  }
  console.log(JSON.stringify({ stage: "copilot-sdk-startup", ok: true }));
  process.stdout.write(
    execFileSync("python3", ["/opt/member-runtime/smoke.py"], {
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 8192,
    }),
  );
  browser = await chromium.launch({
    executablePath: "/opt/chromium/chrome-linux-arm64/chrome",
    chromiumSandbox: true,
    headless: true,
    timeout: 20_000,
    ignoreDefaultArgs: ["--disable-dev-shm-usage"],
  });
  const session = await browser.newBrowserCDPSession();
  const version = await session.send("Browser.getVersion");
  const browserPins = JSON.parse(
    await readFile(
      path.join(path.dirname(require.resolve("playwright-core/package.json")), "browsers.json"),
      "utf8",
    ),
  );
  assert.equal(
    version.product.split("/")[1],
    browserPins.browsers.find((entry) => entry.name === "chromium").browserVersion,
  );
  const browserProcess = await readBrowserProcessEvidence(session);
  // Identity follows the existing browser owner's installed-browser derivation.
  const userAgent = version.userAgent.replace("HeadlessChrome/", "Chrome/");
  const context = await browser.newContext({ userAgent });
  const page = await context.newPage();
  await page.goto("chrome://sandbox");
  const sandbox = await page.locator("body").innerText();
  for (const name of ["PID namespaces", "Network namespaces", "Seccomp-BPF sandbox"]) {
    assert.match(sandbox, new RegExp(`${name}\\s+Yes`), `${name} is required.`);
  }
  await page.goto(
    "data:text/html," + encodeURIComponent("<title>Synthetic acceptance</title><p>42</p>"),
  );
  assert.equal(await page.title(), "Synthetic acceptance");
  assert.equal(await page.locator("p").innerText(), "42");
  assert.equal(await page.evaluate(() => navigator.userAgent), userAgent);
  console.log(
    JSON.stringify({
      stage: "image-content-and-chromium-sandbox",
      ok: true,
      mcp: mcpVersion,
      playwright: require("playwright/package.json").version,
      chromium: version.product,
      browserProcess,
      userAgent,
      featureReady: false,
    }),
  );
} finally {
  await browser?.close();
  await rm(scratch, { recursive: true, force: true });
}
