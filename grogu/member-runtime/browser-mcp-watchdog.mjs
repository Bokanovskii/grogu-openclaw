// Supervises the Playwright MCP stdio server. Playwright runs page scripts without a
// deadline, so a busy renderer wedges every later page tool. While a page call is
// in flight this proxy asks the server whether the page still answers; a page that
// does not is closed, so the stuck call fails fast and the next navigation works.
// While any request is in flight it also pings the server itself. A server that
// stops answering is retired, so its stuck calls fail and the next call can start it again.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import mcp from "playwright-core/lib/utilsBundle";
import { browserScriptPhaseKey, readBrowserScriptPhases } from "./browser-page-setup.mjs";
import catalog from "./browser-tool-catalog.json" with { type: "json" };

export const pageProbeAfterMs = 15_000;
const pageAnswerMs = 3_000;
const navigationAnswerMs = 6_000;
export const serverAnswerMs = 20_000;
const startupAnswerMs = 60_000;
// Playwright closes the browser without a deadline, and a wedged Chromium blocks it while
// the server still answers pings. Stopping the server tree closes the browser too.
export const closeAnswerMs = 10_000;
const probePrefix = "alcove-page-probe-";
const pingPrefix = "alcove-server-ping-";
const navigationTools = new Set(["browser_navigate", "browser_navigate_back"]);
const unwatchedTools = new Set(["browser_tabs", "browser_close"]);
const probeCode = (answerMs) => `async (page) => {
  const alive = await Promise.race([
    page.evaluate(() => 1).then(() => true, () => true),
    new Promise((resolve) => setTimeout(() => resolve(false), ${answerMs})),
  ]);
  if (!alive) await page.close({ runBeforeUnload: false });
  return alive;
}`;
export const pageProbeCode = probeCode(pageAnswerMs);
// A healthy navigation can spend several seconds running synchronous page scripts.
const navigationProbeCode = probeCode(navigationAnswerMs);

export function unresponsivePageText(detectedAfterMs, step) {
  const seconds = Math.round(detectedAfterMs / 1000);
  if (navigationTools.has(step)) {
    return `### Error\nError: The page stopped responding for ${seconds} s while it was opening, so Alcove closed it. The site did not answer. Use another source instead of opening it again.`;
  }
  return `### Error\nError: The page stopped responding for ${seconds} s while this step ran, so Alcove closed it. Navigate to the page again to continue.`;
}

export function restartedServerText(detectedAfterMs, step) {
  const seconds = Math.round(detectedAfterMs / 1000);
  if (navigationTools.has(step)) {
    return `### Error\nError: The browser stopped responding for ${seconds} s while opening the page, so Alcove stopped it. The site did not answer. Use another source instead of opening it again.`;
  }
  return `### Error\nError: The browser stopped responding for ${seconds} s while this step ran, so Alcove stopped it. Navigate to the page again to start a new browser.`;
}

export function forcedCloseText(detectedAfterMs) {
  const seconds = Math.round(detectedAfterMs / 1000);
  return `### Result\nThe browser did not close within ${seconds} s, so Alcove stopped it. Navigate to a page to open a new browser.`;
}

function unresponsiveReply(message, detectedAfterMs, step) {
  return {
    ...message,
    result: {
      ...message.result,
      content: [{ type: "text", text: unresponsivePageText(detectedAfterMs, step) }],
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

function browserRecoveryReply(name, message) {
  const content = message.result?.isError && message.result.content;
  const first = content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string") {
    return undefined;
  }
  let guidance;
  if (
    name === "browser_navigate" &&
    /^### Error\nTimeoutError: browserBackend\.callTool: Timeout \d+ms exceeded\.\nCall log:\n\s+- navigating to [^\n]+, waiting until "domcontentloaded"/u.test(
      first.text,
    )
  ) {
    guidance =
      "The page may already contain usable content. Call browser_snapshot once to inspect the existing page. Use its content only if the page URL and content match the request. Otherwise report the timeout; do not repeat the same navigation.";
  } else if (
    name === "browser_run_code_unsafe" &&
    /^### Error\nTimeoutError: locator\.\w+: Timeout \d+ms exceeded\b/u.test(first.text)
  ) {
    guidance =
      "The script reached a locator that did not become ready. Earlier steps may have run. Inspect the current page before retrying. If the element is optional, return the facts already found and report the missing element.";
  }
  if (!guidance) {
    return undefined;
  }
  return {
    ...message,
    result: {
      ...message.result,
      content: [
        {
          ...first,
          text: `${first.text.trimEnd()}\n\n${guidance}`,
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
  const failPending = (describe, closedId) => {
    clearTimeout(ping?.deadline);
    ping = undefined;
    clearClosing();
    clearTimeout(timer);
    timer = undefined;
    clearTimeout(pingTimer);
    clearTimeout(probe?.deadline);
    const held = probe?.held;
    probe = undefined;
    const stuck = [...pending];
    pending.clear();
    watched.clear();
    recovered.clear();
    for (const { reply } of held?.values() ?? []) {
      toClient(JSON.stringify(reply));
    }
    for (const [id, { started, method, name }] of stuck) {
      if (id === closedId) {
        const content = [{ type: "text", text: forcedCloseText(now() - started) }];
        toClient(JSON.stringify({ jsonrpc: "2.0", id, result: { content } }));
        continue;
      }
      const text = describe(now() - started, name);
      toClient(
        JSON.stringify(
          method === "tools/call"
            ? { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } }
            : { jsonrpc: "2.0", id, error: { code: -32603, message: text } },
        ),
      );
    }
  };
  const restartServer = (closedId) => {
    restart();
    failPending(restartedServerText, closedId);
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
    const calls = due.map(([id]) => id);
    const deadline =
      restart &&
      setTimeout(() => {
        // Playwright still reads page titles after the probe script returns.
        if (probe.held.size || calls.some((id) => watched.has(id))) {
          restartServer();
        } else {
          probe = undefined;
          arm();
        }
      }, serverAnswerMs);
    deadline?.unref?.();
    probe = { id: `${probePrefix}${++probes}`, calls, held: new Map(), deadline };
    const code = due.some(([, { name }]) => navigationTools.has(name))
      ? navigationProbeCode
      : pageProbeCode;
    toServer(
      JSON.stringify({
        jsonrpc: "2.0",
        id: probe.id,
        method: "tools/call",
        params: { name: "browser_run_code_unsafe", arguments: { code } },
      }),
    );
  };
  const settleProbe = (message) => {
    const { calls, held, deadline } = probe;
    clearTimeout(deadline);
    probe = undefined;
    if (probeAnswer(message) === false) {
      for (const id of calls) {
        const call = watched.get(id);
        if (call) {
          recovered.set(id, now() - call.started);
        }
      }
      for (const [id, { unresponsive }] of held) {
        toClient(JSON.stringify(unresponsive));
        recovered.delete(id);
      }
    } else {
      for (const { reply, recovery } of held.values()) {
        toClient(JSON.stringify(recovery ?? reply));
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
    fromClient(line, { watchPage = true } = {}) {
      const message = parse(line);
      const name = message?.params?.name;
      if (message?.method === "notifications/cancelled") {
        // A cancelled request gets no reply, so its deadlines must end here.
        const id = message.params?.requestId;
        clearTimeout(closing.get(id));
        closing.delete(id);
        pending.delete(id);
        watched.delete(id);
        recovered.delete(id);
        probe?.held.delete(id);
        if (!pending.size) {
          clearTimeout(ping?.deadline);
          ping = undefined;
        }
        armPing();
        arm();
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
        watchPage &&
        message?.method === "tools/call" &&
        message.id !== undefined &&
        typeof name === "string" &&
        !unwatchedTools.has(name)
      ) {
        watched.set(message.id, { started: now(), name });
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
      const request =
        message?.id !== undefined && message.method === undefined && pending.get(message.id);
      let recovery;
      if (request) {
        pending.delete(message.id);
        clearTimeout(closing.get(message.id));
        closing.delete(message.id);
        armPing();
        const crash = message.result?.isError && message.result.content?.[0];
        if (
          restart &&
          request.method === "tools/call" &&
          crash?.type === "text" &&
          /^### Error\n(?:Error: )?(?:[\w]+\.[\w]+: )?(?:(?:Page(?: has)?|Target) crashed[!.]?|Navigation failed because page crashed!)\s*(?:\n|$)/iu.test(
            crash.text,
          )
        ) {
          // A crash reply can arrive without Playwright recovering the current tab.
          restart();
          watched.delete(message.id);
          toClient(line);
          failPending(() => "Playwright transport closed after a page crash.");
          return;
        }
        if (request.method === "tools/call") {
          recovery = browserRecoveryReply(request.name, message);
        }
      }
      if (typeof message?.id === "string" && message.id.startsWith(probePrefix)) {
        if (message.id === probe?.id) {
          settleProbe(message);
        }
        return;
      }
      const call = message?.id === undefined ? undefined : watched.get(message.id);
      if (call) {
        watched.delete(message.id);
        // Closing the page rejects the stuck call before the probe itself answers.
        if (probe?.calls.includes(message.id) && message.result?.isError) {
          probe.held.set(message.id, {
            reply: message,
            recovery,
            unresponsive: unresponsiveReply(message, now() - call.started, call.name),
          });
          return;
        }
        const detectedAfterMs = recovered.get(message.id);
        recovered.delete(message.id);
        arm();
        if (detectedAfterMs !== undefined && message.result?.isError) {
          toClient(JSON.stringify(unresponsiveReply(message, detectedAfterMs, call.name)));
          return;
        }
      }
      toClient(recovery ? JSON.stringify(recovery) : line);
    },
    failPending,
    close() {
      clearClosing();
      clearTimeout(timer);
      clearTimeout(pingTimer);
      clearTimeout(ping?.deadline);
      clearTimeout(probe?.deadline);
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

export async function openBrowserEndpoint({ command, args, env, workingDirectory }) {
  const initializeId = randomUUID();
  const readyId = randomUUID();
  const key = randomUUID();
  const transport = new mcp.StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  const progress = new Map();
  const requests = new Map();
  const waiting = new Map();
  const cancelledBeforeCall = new Set();
  const clearRequest = (id) => {
    progress.delete(requests.get(id)?.token);
    return requests.delete(id);
  };
  const send = (packet) => {
    const relatedRequestId = progress.get(packet.params?.progressToken);
    if (packet.id !== undefined && packet.method === undefined) {
      const request = requests.get(packet.id);
      if (request?.admission && request.sentAt !== undefined) {
        request.admission.timing.backend_ms = Math.round(performance.now() - request.sentAt);
      }
      if (packet.result?._meta && Object.hasOwn(packet.result._meta, browserScriptPhaseKey)) {
        const { [browserScriptPhaseKey]: raw, ...meta } = packet.result._meta;
        const script = readBrowserScriptPhases(raw);
        if (script && request?.admission && request.name === "browser_run_code_unsafe") {
          request.admission.timing.script = script;
        }
        packet.result = { ...packet.result, _meta: meta };
      }
      clearRequest(packet.id);
    }
    void transport.send({ jsonrpc: "2.0", ...packet }, { relatedRequestId }).catch(() => {
      process.stderr.write("Alcove could not deliver a browser MCP response.\n");
    });
  };
  let initialize;
  let backend;
  let turnSignal;
  let turnCancellation;
  let admittedCall;
  const awaitingAdmission = new Map();
  const clearAdmission = () => {
    admittedCall = undefined;
    for (const { resolve } of awaitingAdmission.values()) {
      resolve();
    }
    awaitingAdmission.clear();
  };
  const cancelReply = (id) =>
    send({ id, error: { code: -32800, message: "Browser action cancelled." } });
  const pump = () => {
    if (!waiting.size || turnSignal?.aborted) {
      return;
    }
    if (backend?.cancelled) {
      backend.fail("Browser action cancelled.");
    }
    const current = backend ?? start();
    if (!current.ready || current.activeId !== undefined) {
      return;
    }
    const [id, line] = waiting.entries().next().value;
    waiting.delete(id);
    const request = requests.get(id);
    if (request?.admission) {
      request.sentAt = performance.now();
      if (request.receivedAt < current.readyAt) {
        request.admission.timing.startup_wait_ms = Math.round(current.readyAt - request.receivedAt);
      }
    }
    current.activeId = id;
    current.watchdog.fromClient(line);
  };
  const start = () => {
    const started = performance.now();
    const child = spawn(command, args, {
      cwd: workingDirectory,
      env: { PATH: process.env.PATH, ...env },
      detached: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const state = { ready: false, readyAt: undefined, activeId: undefined, cancelled: false };
    backend = state;
    const retire = () => {
      clearTimeout(startupTimer);
      backend = undefined;
      if (child.pid) {
        killServerTree(child);
      }
    };
    const failWaiting = (message) => {
      for (const id of waiting.keys()) {
        send({ id, result: { isError: true, content: [{ type: "text", text: message }] } });
      }
      waiting.clear();
    };
    const fail = (message) => {
      if (backend !== state) {
        return;
      }
      retire();
      watchdog.failPending(() => message);
      if (!state.ready) {
        failWaiting(message);
      }
    };
    const watchdog = createPageWatchdog({
      toServer: (line) => child.stdin.write(`${line}\n`),
      toClient(line) {
        let packet;
        try {
          packet = JSON.parse(line);
          if (!packet || typeof packet !== "object") {
            throw new Error("Expected a JSON-RPC object.");
          }
        } catch {
          fail("Playwright transport closed: invalid JSON-RPC response.");
          return;
        }
        const { id, result, error, method } = packet;
        if (method !== undefined || (id !== initializeId && id !== readyId)) {
          const closed = requests.get(id)?.name === "browser_close" && result && !result.isError;
          send(packet);
          if (closed) {
            fail("Playwright transport closed: the browser was closed.");
          }
          if (method === undefined && id === state.activeId) {
            state.activeId = undefined;
            queueMicrotask(pump);
          }
          return;
        }
        if (backend !== state) {
          return;
        }
        if (id === initializeId && result && !error) {
          watchdog.fromClient(
            JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          );
          // The pinned CLI creates Chromium before validating tool arguments.
          // An empty wait request reaches that boundary without opening a tab or waiting.
          watchdog.fromClient(
            JSON.stringify({
              jsonrpc: "2.0",
              id: readyId,
              method: "tools/call",
              params: { name: "browser_wait_for", arguments: {} },
            }),
            { watchPage: false },
          );
          return;
        }
        const text = result?.content?.find(({ type }) => type === "text")?.text;
        if (
          id !== readyId ||
          !result?.isError ||
          !text?.includes("Either time, text or textGone must be provided")
        ) {
          fail(
            `Playwright could not initialize: ${error?.message ?? text ?? "No result returned."}`,
          );
        } else {
          clearTimeout(startupTimer);
          state.readyAt = performance.now();
          state.ready = true;
          pump();
        }
      },
      restart() {
        retire();
        if (!state.ready) {
          failWaiting("Playwright transport closed: the server stopped answering during startup.");
        }
      },
    });
    // The MCP server can answer pings while Chromium is still trying to start.
    const startupTimer = setTimeout(
      () => fail(restartedServerText(performance.now() - started)),
      startupAnswerMs,
    );
    startupTimer.unref?.();
    state.watchdog = watchdog;
    state.fail = fail;
    state.stop = () => {
      watchdog.close();
      retire();
    };
    child.on("error", (error) => fail(`Playwright could not start: ${error.message}`));
    child.on("close", (code, signal) =>
      fail(`Playwright exited before answering (${signal ?? `exit ${code}`}).`),
    );
    child.stdin.on("error", (error) => fail(`Playwright transport closed: ${error.message}`));
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (backend === state) {
        watchdog.fromServer(line);
      }
    });
    watchdog.fromClient(JSON.stringify({ ...initialize, id: initializeId }));
    return state;
  };
  const stop = () => {
    turnCancellation?.[Symbol.dispose]();
    clearAdmission();
    waiting.clear();
    requests.clear();
    progress.clear();
    cancelledBeforeCall.clear();
    backend?.stop();
  };
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport exposes callback properties, not EventTarget.
  transport.onmessage = (request) => {
    const { id, method, params } = request;
    const line = JSON.stringify(request);
    if (method === "initialize") {
      initialize = request;
      send({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "Alcove Playwright", version: "1" },
        },
      });
    } else if (method === "tools/list") {
      send({ id, result: { tools: catalog } });
    } else if (method === "ping") {
      send({ id, result: {} });
    } else if (method === "tools/call" && initialize) {
      if (cancelledBeforeCall.delete(id) || turnSignal?.aborted) {
        cancelReply(id);
        return;
      }
      const token = params?._meta?.progressToken;
      const admission =
        admittedCall &&
        !admittedCall.requested &&
        admittedCall.id === params?._meta?.["com.github.copilot/toolCallId"]
          ? admittedCall
          : undefined;
      if (admission) {
        admission.requested = true;
      }
      requests.set(id, { token, name: params?.name, admission, receivedAt: performance.now() });
      if (token !== undefined) {
        progress.set(token, id);
      }
      waiting.set(
        id,
        admission && params.name === "browser_run_code_unsafe"
          ? JSON.stringify({
              ...request,
              params: { ...params, _meta: { ...params._meta, [browserScriptPhaseKey]: true } },
            })
          : line,
      );
      pump();
    } else if (method === "notifications/cancelled") {
      const requestId = params?.requestId;
      if (!clearRequest(requestId)) {
        // A notification POST can overtake its action POST.
        if (cancelledBeforeCall.size >= 1024 && !cancelledBeforeCall.has(requestId)) {
          // Never evict a cancellation and risk running the corresponding action.
          process.stderr.write(
            "Alcove closed browser MCP after too many unmatched cancellations.\n",
          );
          void transport.close();
          return;
        }
        cancelledBeforeCall.add(requestId);
      } else if (!waiting.delete(requestId) && backend?.activeId === requestId) {
        // Cancellation has no reply and does not prove the page stopped changing.
        backend.cancelled = true;
        backend.watchdog.fromClient(line);
        backend.activeId = undefined;
        pump();
      }
    } else if (backend?.ready && method !== "notifications/initialized") {
      backend.watchdog.fromClient(line);
    } else if (id !== undefined) {
      send({ id, error: { code: -32601, message: "Method not found" } });
    }
  };
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport exposes callback properties, not EventTarget.
  transport.onclose = stop;
  const server = createServer((request, response) => {
    if (request.url !== "/mcp" || request.headers.authorization !== `Bearer ${key}`) {
      response.writeHead(403).end();
      return;
    }
    void transport.handleRequest(request, response).catch(() => {
      if (response.headersSent) {
        response.destroy();
      } else {
        response.writeHead(502).end();
      }
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    config: {
      type: "http",
      url: `http://127.0.0.1:${server.address().port}/mcp`,
      headers: { authorization: `Bearer ${key}` },
      deferTools: "never",
    },
    setTurnSignal(signal) {
      turnCancellation?.[Symbol.dispose]();
      turnSignal = signal;
      turnCancellation = addAbortListener(signal, () => {
        clearAdmission();
        for (const id of waiting.keys()) {
          cancelReply(id);
        }
        waiting.clear();
        if (backend?.activeId !== undefined) {
          backend.cancelled = true;
        }
      });
    },
    admitToolCall(id) {
      // Wait before Copilot starts its MCP request timeout, not only at the HTTP relay.
      if (turnSignal?.aborted || admittedCall?.id === id) {
        return;
      }
      if (admittedCall === undefined) {
        admittedCall = { id, timing: { admit_wait_ms: 0 } };
        return;
      }
      if (!awaitingAdmission.has(id)) {
        awaitingAdmission.set(id, { ...Promise.withResolvers(), queuedAt: performance.now() });
      }
      return awaitingAdmission.get(id).promise;
    },
    finishToolCall(id) {
      if (admittedCall?.id !== id) {
        const queued = awaitingAdmission.get(id);
        if (queued) {
          awaitingAdmission.delete(id);
          queued.resolve();
        }
        return;
      }
      const timing = admittedCall.timing;
      const next = awaitingAdmission.entries().next().value;
      admittedCall = undefined;
      if (next) {
        const [nextId, { queuedAt, resolve }] = next;
        admittedCall = {
          id: nextId,
          timing: { admit_wait_ms: Math.round(performance.now() - queuedAt) },
        };
        awaitingAdmission.delete(nextId);
        resolve();
      }
      return timing;
    },
    async close() {
      server.close();
      await transport.close();
      server.closeAllConnections();
    },
  };
}
