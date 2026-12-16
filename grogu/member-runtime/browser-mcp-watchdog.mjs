// Supervises the Playwright MCP stdio server. Playwright runs page scripts without a
// deadline, so a busy renderer wedges every later page tool. While a page call is
// in flight this proxy asks the server whether the page still answers; a page that
// does not is closed, so the stuck call fails fast and the next navigation works.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const pageProbeAfterMs = 15_000;
const pageAnswerMs = 3_000;
const probePrefix = "alcove-page-probe-";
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

// Both directions carry newline-delimited JSON-RPC. Lines that do not parse pass through unchanged.
export function createPageWatchdog({
  toServer,
  toClient,
  now = performance.now.bind(performance),
}) {
  const watched = new Map();
  const recovered = new Map();
  let timer;
  let probe;
  let probes = 0;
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
      clearTimeout(timer);
    },
  };
}

function run([command, ...args]) {
  if (!command) {
    process.stderr.write("Usage: browser-mcp-watchdog.mjs <command> [args...]\n");
    process.exit(2);
  }
  const server = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const watchdog = createPageWatchdog({
    toServer: (line) => server.stdin.write(`${line}\n`),
    toClient: (line) => process.stdout.write(`${line}\n`),
  });
  createInterface({ input: process.stdin, crlfDelay: Infinity })
    .on("line", (line) => watchdog.fromClient(line))
    .on("close", () => server.stdin.end());
  createInterface({ input: server.stdout, crlfDelay: Infinity }).on("line", (line) =>
    watchdog.fromServer(line),
  );
  server.stdin.on("error", () => undefined);
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => server.kill(signal));
  }
  // Exit with the server so the SDK sees the connection close instead of waiting on a dead pipe.
  server.on("close", (code, signal) => {
    watchdog.close();
    const status = code ?? 128 + (signal === "SIGINT" ? 2 : 15);
    process.stdout.end(() => process.exit(status));
  });
  server.on("error", (error) => {
    process.stderr.write(`Alcove could not start the browser server: ${error.message}\n`);
    process.exit(1);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run(process.argv.slice(2));
}
