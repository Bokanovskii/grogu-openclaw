import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const arm = process.argv[2];
const x11 = "/run/grogu-renderer-proof/member-worker-renderer-x11.py";
const headed = arm !== "headless";
const flags = [
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
  "--no-startup-window",
  "--disable-gpu-vsync",
  "--disable-frame-rate-limit",
];
const treatments = new Map([
  ["headless", []],
  ["headed", []],
  ["headed-clock", flags.slice(-2)],
  ["headed-wm", []],
]);
if (!treatments.has(arm) || (headed && !process.env.DISPLAY)) {
  throw new Error("Select a matrix arm and run a headed arm under its own Xvfb display.");
}
if (process.getuid() !== 10001) {
  throw new Error("The native member UID is required.");
}
const nativeCgroup =
  (await readFile("/proc/self/cgroup", "utf8")) === (await readFile("/proc/1/cgroup", "utf8"));
if (!nativeCgroup) {
  throw new Error("The probe is not in the native job's cgroup.");
}

const runtime = "/opt/member-runtime";
const chrome = "/opt/chromium/chrome-linux-arm64/chrome";
const scratch = await mkdtemp(join(process.env.TMPDIR || "/tmp", "row142-"));
const configPath = join(scratch, "mcp.json");
await writeFile(
  configPath,
  JSON.stringify({
    browser: { launchOptions: { args: treatments.get(arm) } },
  }),
  { mode: 0o600 },
);
const args = [
  `${runtime}/node_modules/@playwright/mcp/cli.js`,
  "--browser",
  "chromium",
  "--executable-path",
  chrome,
  "--isolated",
  "--sandbox",
  "--timeout-action",
  "5000",
  "--timeout-navigation",
  "10000",
  "--config",
  configPath,
  "--output-dir",
  scratch,
];
if (!headed) {
  args.push("--headless");
}

let manager;
let managed;
if (arm === "headed-wm") {
  manager = spawn("/usr/bin/python3", ["-B", x11, "manage"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  managed = once(manager, "exit");
  const receipt = await Promise.race([once(manager.stdout, "data"), managed, delay(2000)]);
  if (receipt?.[0]?.toString().trim() !== "ready") {
    manager.kill("SIGTERM");
    throw new Error("The test window manager did not take ownership.");
  }
}

const child = spawn(process.execPath, args, { cwd: scratch, stdio: ["pipe", "pipe", "ignore"] });
const exited = once(child, "exit");
const pending = new Map();
let seq = 0;
const lines = createInterface({ input: child.stdout });
lines.on("line", (line) => {
  const msg = JSON.parse(line);
  pending.get(msg.id)?.(msg);
});
function send(method, params, id) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
}
async function rpc(method, params) {
  const id = ++seq;
  const answer = Promise.withResolvers();
  pending.set(id, answer.resolve);
  const timeout = setTimeout(() => answer.reject(new Error("MCP response timed out.")), 15_000);
  try {
    send(method, params, id);
    const msg = await answer.promise;
    if (msg.error) {
      throw new Error("MCP refused a diagnostic request.");
    }
    return msg.result;
  } finally {
    clearTimeout(timeout);
    pending.delete(id);
  }
}
const tool = (name, input) => rpc("tools/call", { name, arguments: input });
function text(result) {
  return result.content
    .filter(({ type }) => type === "text")
    .map((block) => block.text)
    .join("\n");
}
function requireResult(result, step, pattern) {
  const output = text(result);
  if (result.isError || (pattern && !pattern.test(output))) {
    throw new Error(`Synthetic ${step} did not complete.`);
  }
  return output;
}
async function launchFlags() {
  const direct = await readFile(`/proc/${child.pid}/task/${child.pid}/children`, "utf8");
  const matches = [];
  // Some pinned Playwright builds launch Chromium through one intermediate process.
  for (const pid of direct.trim().split(/\s+/).filter(Boolean)) {
    const nested = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch((error) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
      return "";
    });
    for (const candidate of [pid, ...nested.trim().split(/\s+/).filter(Boolean)]) {
      const argv = await readFile(`/proc/${candidate}/cmdline`, "utf8").catch((error) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
        return "";
      });
      const list = argv.split("\0");
      if (list[0] === chrome && !list.some((arg) => arg.startsWith("--type="))) {
        matches.push(list);
      }
    }
  }
  if (matches.length !== 1) {
    throw new Error("Could not identify the owned Chromium browser process.");
  }
  return Object.fromEntries(flags.map((flag) => [flag, matches[0].includes(flag)]));
}
function windowFacts() {
  if (!headed) {
    return "not-applicable";
  }
  const x = spawnSync("/usr/bin/python3", ["-B", x11, "observe"], {
    encoding: "utf8",
    timeout: 3000,
  });
  const fact = x.stdout?.trim();
  if (x.status !== 0 || !/^(?:unresolved|[012]:\d{1,5}:\d{1,5})$/u.test(fact)) {
    throw new Error("No bounded X11 window receipt.");
  }
  return fact;
}

try {
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "row142", version: "1" },
  });
  send("notifications/initialized");
  const page =
    '<title>Row142 Frame Probe</title><a id="fixture-link" href="#clicked">Fixture link</a><h1>Before click</h1>' +
    '<script>document.querySelector("a").onclick = (event) => {' +
    'event.preventDefault(); document.querySelector("h1").textContent = "Reached target";' +
    "};</script>";
  requireResult(
    await tool("browser_navigate", { url: `data:text/html,${encodeURIComponent(page)}` }),
    "navigation",
  );
  requireResult(
    await tool("browser_wait_for", { text: "Before click" }),
    "initial wait",
    /Waited for Before click/u,
  );
  const launched = await launchFlags();
  const window = windowFacts();
  const result = requireResult(
    await tool("browser_evaluate", {
      function: `async () => {
    let count = 0;
    let frame;
    const tick = () => { count++; frame = requestAnimationFrame(tick); };
    frame = requestAnimationFrame(tick);
    await new Promise(resolve => setTimeout(resolve, 500));
    cancelAnimationFrame(frame);
    return ['CLOCK142', count, document.visibilityState, +document.hasFocus(),
      screen.width, screen.height, outerWidth, outerHeight, innerWidth, innerHeight].join(':');
  }`,
    }),
    "frame clock",
  );
  const sample = /CLOCK142:(\d{1,4}:(?:visible|hidden):[01](?::\d{1,5}){6})/u.exec(result)?.[1];
  if (!sample) {
    throw new Error("No bounded frame-clock result.");
  }
  const clicked = await tool("browser_click", { target: "#fixture-link", element: "Fixture link" });
  const trace = text(clicked);
  const verified =
    !clicked.isError &&
    /Waited for Reached target/u.test(
      requireResult(await tool("browser_wait_for", { text: "Reached target" }), "heading check"),
    );
  console.log(
    JSON.stringify({
      arm,
      nativeCgroup,
      launched,
      window,
      sample,
      selectorPassed: verified,
      actionabilityWait: /waiting for element to be visible, enabled and stable/u.test(trace),
    }),
  );
} finally {
  child.stdin.end();
  const closed = await Promise.race([exited.then(() => true), delay(3000, false)]);
  if (!closed) {
    child.kill("SIGTERM");
    await exited;
  }
  if (manager) {
    manager.kill("SIGTERM");
    await managed;
  }
  lines.close();
  await rm(scratch, { recursive: true, force: true });
}
