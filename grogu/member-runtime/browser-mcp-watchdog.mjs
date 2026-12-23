// Supervises the Playwright MCP stdio server. Playwright runs page scripts without a
// deadline, so a busy renderer wedges every later page tool. While a page call is
// in flight this proxy asks the server whether the page still answers; a page that
// does not is closed, so the stuck call fails fast and the next navigation works.
// While any request is in flight it also pings the server itself. A server that
// stops answering is restarted, so its stuck calls fail and the next call works.
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const pageProbeAfterMs = 15_000;
const pageAnswerMs = 3_000;
export const serverAnswerMs = 20_000;
// Playwright closes the browser without a deadline, and a wedged Chromium blocks it while
// the server still answers pings. Stopping the server tree closes the browser too.
export const closeAnswerMs = 10_000;
const probePrefix = "alcove-page-probe-";
const pingPrefix = "alcove-server-ping-";
const reinitPrefix = "alcove-server-reinit-";
// Navigation has its own Playwright deadline; tab listing and closing never touch the renderer.
const unwatchedTools = new Set([
  "browser_navigate",
  "browser_navigate_back",
  "browser_tabs",
  "browser_close",
]);
export const pageProbeCode = `async (page) => {
  const alive = await Promise.race([
    page.evaluate(() => 1).then(() => true, () => true),
    new Promise((resolve) => setTimeout(() => resolve(false), ${pageAnswerMs})),
  ]);
  if (!alive) await page.close({ runBeforeUnload: false });
  return alive;
}`;

export function unresponsivePageText(detectedAfterMs) {
  const seconds = Math.round(detectedAfterMs / 1000);
  return `### Error\nError: The page stopped responding for ${seconds} s while this step ran, so Alcove closed it. Navigate to the page again to continue.`;
}

export function restartedServerText(detectedAfterMs) {
  const seconds = Math.round(detectedAfterMs / 1000);
  return `### Error\nError: The browser stopped responding for ${seconds} s while this step ran, so Alcove restarted it. Navigate to the page again to continue.`;
}

export function forcedCloseText(detectedAfterMs) {
  const seconds = Math.round(detectedAfterMs / 1000);
  return `### Result\nThe browser did not close within ${seconds} s, so Alcove stopped it. Navigate to a page to open a new browser.`;
}

function unresponsiveReply(message, detectedAfterMs) {
  return {
    ...message,
    result: {
      ...message.result,
      content: [{ type: "text", text: unresponsivePageText(detectedAfterMs) }],
    },
  };
}

function probeAnswer(message) {
  const text = message.result?.content?.find?.(({ type }) => type === "text")?.text;
  if (message.error || message.result?.isError || typeof text !== "string") {
    return undefined;
  }
  const value = /### Result\s+(true|false)\b/u.exec(text)?.[1];
  return value === undefined ? undefined : value === "true";
}

function navigationRecoveryReply(message) {
  const content = message.result?.isError && message.result.content;
  const first = content?.[0];
  if (
    first?.type !== "text" ||
    typeof first.text !== "string" ||
    !/^### Error\nTimeoutError: browserBackend\.callTool: Timeout \d+ms exceeded\.\nCall log:\n\s+- navigating to [^\n]+, waiting until "domcontentloaded"/u.test(
      first.text,
    )
  ) {
    return undefined;
  }
  return {
    ...message,
    result: {
      ...message.result,
      content: [
        {
          ...first,
          text: `${first.text.trimEnd()}\n\nThe page may already contain usable content. Call browser_snapshot once to inspect the existing page. Use its content only if the page URL and content match the request. Otherwise report the timeout; do not repeat the same navigation.`,
        },
        ...content.slice(1),
      ],
    },
  };
}

// Both directions carry newline-delimited JSON-RPC. Lines that do not parse pass through unchanged.
export function createPageWatchdog({
  toServer,
  toClient,
  restart,
  now = performance.now.bind(performance),
}) {
  const watched = new Map();
  const recovered = new Map();
  const pending = new Map();
  let timer;
  let probe;
  let probes = 0;
  let pingTimer;
  let ping;
  let pings = 0;
  let lastHeard = -Infinity;
  let initialize;
  let initialized;
  const closing = new Map();
  const clearClosing = () => {
    for (const deadline of closing.values()) {
      clearTimeout(deadline);
    }
    closing.clear();
  };
  const armPing = () => {
    clearTimeout(pingTimer);
    pingTimer = undefined;
    if (!restart || ping || !pending.size) {
      return;
    }
    const oldest = Math.min(...[...pending.values()].map(({ started }) => started));
    const quietSince = Math.max(lastHeard, oldest);
    pingTimer = setTimeout(sendPing, Math.max(0, quietSince + pageProbeAfterMs - now()));
    pingTimer.unref?.();
  };
  const sendPing = () => {
    pingTimer = undefined;
    ping = { id: `${pingPrefix}${++pings}`, deadline: setTimeout(restartServer, serverAnswerMs) };
    ping.deadline.unref?.();
    toServer(JSON.stringify({ jsonrpc: "2.0", id: ping.id, method: "ping" }));
  };
  const restartServer = (closedId) => {
    clearTimeout(ping?.deadline);
    ping = undefined;
    clearClosing();
    clearTimeout(timer);
    timer = undefined;
    probe = undefined;
    const stuck = [...pending];
    pending.clear();
    watched.clear();
    recovered.clear();
    restart();
    if (initialize) {
      toServer(JSON.stringify({ ...initialize, id: `${reinitPrefix}${pings}` }));
    }
    if (initialized) {
      toServer(initialized);
    }
    for (const [id, { started, method }] of stuck) {
      if (id === closedId) {
        const content = [{ type: "text", text: forcedCloseText(now() - started) }];
        toClient(JSON.stringify({ jsonrpc: "2.0", id, result: { content } }));
        continue;
      }
      const text = restartedServerText(now() - started);
      toClient(
        JSON.stringify(
          method === "tools/call"
            ? { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } }
            : { jsonrpc: "2.0", id, error: { code: -32603, message: text } },
        ),
      );
    }
  };
  const arm = () => {
    clearTimeout(timer);
    timer = undefined;
    if (probe || !watched.size) {
      return;
    }
    const oldest = Math.min(...[...watched.values()].map(({ started }) => started));
    timer = setTimeout(check, Math.max(0, oldest + pageProbeAfterMs - now()));
    timer.unref?.();
  };
  const check = () => {
    timer = undefined;
    const due = [...watched].filter(([, { started }]) => now() - started >= pageProbeAfterMs);
    if (!due.length) {
      arm();
      return;
    }
    probe = { id: `${probePrefix}${++probes}`, calls: due.map(([id]) => id), held: new Map() };
    toServer(
      JSON.stringify({
        jsonrpc: "2.0",
        id: probe.id,
        method: "tools/call",
        params: { name: "browser_run_code_unsafe", arguments: { code: pageProbeCode } },
      }),
    );
  };
  const settleProbe = (message) => {
    const { calls, held } = probe;
    probe = undefined;
    if (probeAnswer(message) === false) {
      for (const id of calls) {
        const call = watched.get(id);
        if (call) {
          recovered.set(id, now() - call.started);
        }
      }
      for (const [id, { reply, detectedAfterMs }] of held) {
        toClient(JSON.stringify(unresponsiveReply(reply, detectedAfterMs)));
        recovered.delete(id);
      }
    } else {
      for (const { reply } of held.values()) {
        toClient(JSON.stringify(reply));
      }
      // A responsive page keeps running; only an unresponsive page ends a call.
      for (const id of calls) {
        const call = watched.get(id);
        if (call) {
          call.started = now();
        }
      }
    }
    arm();
  };
  const parse = (line) => {
    try {
      const message = JSON.parse(line);
      return message && typeof message === "object" ? message : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    fromClient(line) {
      const message = parse(line);
      const name = message?.params?.name;
      if (message?.method === "initialize") {
        initialize = message;
      } else if (message?.method === "notifications/initialized") {
        initialized = line;
      } else if (message?.method === "notifications/cancelled") {
        // A cancelled request gets no reply, so its deadlines must end here.
        const id = message.params?.requestId;
        clearTimeout(closing.get(id));
        closing.delete(id);
        pending.delete(id);
        armPing();
      }
      if (typeof message?.method === "string" && message.id !== undefined) {
        pending.set(message.id, { started: now(), method: message.method, name });
        armPing();
        if (restart && message.method === "tools/call" && name === "browser_close") {
          const id = message.id;
          const deadline = setTimeout(() => restartServer(id), closeAnswerMs);
          deadline.unref?.();
          closing.set(id, deadline);
        }
      }
      if (
        message?.method === "tools/call" &&
        message.id !== undefined &&
        typeof name === "string" &&
        !unwatchedTools.has(name)
      ) {
        watched.set(message.id, { started: now() });
        arm();
      }
      toServer(line);
    },
    fromServer(line) {
      const message = parse(line);
      lastHeard = now();
      if (ping && message?.id === ping.id) {
        clearTimeout(ping.deadline);
        ping = undefined;
        armPing();
        return;
      }
      if (typeof message?.id === "string" && message.id.startsWith(reinitPrefix)) {
        return;
      }
      const request =
        message?.id !== undefined && message.method === undefined && pending.get(message.id);
      if (request) {
        pending.delete(message.id);
        clearTimeout(closing.get(message.id));
        closing.delete(message.id);
        armPing();
        if (request.method === "tools/call" && request.name === "browser_navigate") {
          const recovery = navigationRecoveryReply(message);
          if (recovery) {
            toClient(JSON.stringify(recovery));
            return;
          }
        }
      }
      if (probe && message?.id === probe.id) {
        settleProbe(message);
        return;
      }
      const call = message?.id === undefined ? undefined : watched.get(message.id);
      if (call) {
        watched.delete(message.id);
        // Closing the page rejects the stuck call before the probe itself answers.
        if (probe?.calls.includes(message.id) && message.result?.isError) {
          probe.held.set(message.id, { reply: message, detectedAfterMs: now() - call.started });
          return;
        }
        const detectedAfterMs = recovered.get(message.id);
        recovered.delete(message.id);
        arm();
        if (detectedAfterMs !== undefined && message.result?.isError) {
          toClient(JSON.stringify(unresponsiveReply(message, detectedAfterMs)));
          return;
        }
      }
      toClient(line);
    },
    close() {
      clearClosing();
      clearTimeout(timer);
      clearTimeout(pingTimer);
      clearTimeout(ping?.deadline);
    },
  };
}

function parentPids() {
  const parents = new Map();
  try {
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/u.test(name))) {
      try {
        // The command name can hold spaces and parentheses, so parse after its closing one.
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        parents.set(Number(pid), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
      } catch {}
    }
  } catch {
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
      .trim()
      .split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
      parents.set(pid, ppid);
    }
  }
  return parents;
}

// Playwright starts Chromium as the leader of its own process group, so killing the
// server's group alone leaves the browser running. Kill every descendant's group too.
function killServerTree(root) {
  const parents = parentPids();
  const tree = [root.pid];
  // Array iteration also visits the children pushed while it runs.
  for (const parent of tree) {
    for (const [pid, ppid] of parents) {
      if (ppid === parent) {
        tree.push(pid);
      }
    }
  }
  for (const pid of tree) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {}
    }
  }
}

function run([command, ...args]) {
  if (!command) {
    process.stderr.write("Usage: browser-mcp-watchdog.mjs <command> [args...]\n");
    process.exit(2);
  }
  let server;
  let generation = 0;
  const start = () => {
    const current = ++generation;
    server = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
    const live = () => current === generation;
    createInterface({ input: server.stdout, crlfDelay: Infinity }).on(
      "line",
      (line) => live() && watchdog.fromServer(line),
    );
    server.stdin.on("error", () => undefined);
    // Exit with the server so the SDK sees the connection close instead of waiting on a dead pipe.
    server.on("close", (code, signal) => {
      if (!live()) {
        return;
      }
      watchdog.close();
      const status = code ?? 128 + (signal === "SIGINT" ? 2 : 15);
      process.stdout.end(() => process.exit(status));
    });
    server.on("error", (error) => {
      if (live()) {
        process.stderr.write(`Alcove could not start the browser server: ${error.message}\n`);
        process.exit(1);
      }
    });
  };
  const watchdog = createPageWatchdog({
    toServer: (line) => server.stdin.write(`${line}\n`),
    toClient: (line) => process.stdout.write(`${line}\n`),
    restart() {
      const wedged = server;
      start();
      killServerTree(wedged);
    },
  });
  start();
  createInterface({ input: process.stdin, crlfDelay: Infinity })
    .on("line", (line) => watchdog.fromClient(line))
    .on("close", () => server.stdin.end());
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => server.kill(signal));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run(process.argv.slice(2));
}
