import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { createNativeCopilotSession } from "./copilot-turn.mjs";

const luna = "gpt-6-luna";
const haiku = "claude-haiku-5.5";
const browserServer = "alcove_browser";
const article = "https://www.rfc-editor.org/rfc/rfc9110.html";
const articleBody = /stateless\s+application-level\s+protocol/iu;
const docs = /^https:\/\/docs\.github\.com\//u;
const endpoints = [
  "/chat/completions",
  "/v1/messages",
  "/responses",
  "ws:/responses",
  "/interactions",
];
const timeoutMs = 35_000;

function browserConfig(directory) {
  return {
    [browserServer]: {
      type: "stdio",
      command: process.execPath,
      args: [
        join(dirname(fileURLToPath(import.meta.resolve("@playwright/mcp/package.json"))), "cli.js"),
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
      env: { HOME: directory, TMPDIR: directory, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
      workingDirectory: directory,
      tools: ["browser_navigate", "browser_snapshot"],
      deferTools: "never",
    },
  };
}

function observeTool(prompt, matches, resultMatches, replyMatches = () => true) {
  const calls = new Set();
  let invoked = false;
  let completed = false;
  let failed = false;
  return {
    prompt,
    onEvent({ type, data }) {
      if (type === "tool.execution_start" && matches(data)) {
        invoked = true;
        calls.add(data.toolCallId);
      } else if (type === "tool.execution_complete" && calls.delete(data.toolCallId)) {
        completed ||=
          data.success === true && resultMatches(data.result?.content ?? "", data.result);
        failed ||= data.success === false;
      }
    },
    result: (reply) =>
      completed && replyMatches(reply)
        ? "passed"
        : failed
          ? "tool-error"
          : invoked
            ? "no-usable-result"
            : "not-observed",
  };
}

function observeSearch() {
  let progress = "not-observed";
  let hostedResult = "not-observed";
  let source = false;
  let builtinOffered = null;
  let toolHttpStatus = null;
  const matchesSearch = ({ name, toolName = name, mcpToolName }) =>
    toolName === "web_search" ||
    toolName === "functions.web_search" ||
    mcpToolName === "web_search";
  const calls = new Set();
  const builtin = observeTool(
    "",
    matchesSearch,
    (content, result) =>
      /https:\/\/docs\.github\.com\//u.test(content) ||
      result?.citableSources?.some((item) => docs.test(item?.url ?? "")),
  );
  return {
    prompt:
      "Use web search to find the current GitHub Copilot CLI installation documentation. Return its link.",
    async inspect(session) {
      const tools = await session.inspectTools();
      if (tools) {
        builtinOffered = tools.some(matchesSearch);
      }
    },
    onEvent({ type, data }) {
      builtin.onEvent({ type, data });
      if (type === "tool.execution_start" && matchesSearch(data)) {
        calls.add(data.toolCallId);
      } else if (
        type === "tool.execution_complete" &&
        calls.delete(data.toolCallId) &&
        !data.success
      ) {
        const code = data.error?.code;
        if (typeof code === "string" && /^[45]\d\d$/u.test(code)) {
          toolHttpStatus = Number(code);
        }
      }
      if (type === "assistant.server_tool_progress" && data.kind === "web_search") {
        if (["in_progress", "searching", "completed"].includes(data.status)) {
          progress = data.status;
        }
      } else if (type === "assistant.message") {
        for (const item of data.serverTools?.items ?? []) {
          if (
            item?.type === "web_search_call" &&
            ["in_progress", "searching", "completed", "failed", "incomplete"].includes(item.status)
          ) {
            hostedResult = item.status;
            source ||=
              item.status === "completed" &&
              (item.action?.sources?.some((item) => docs.test(item?.url ?? "")) ?? false);
          }
        }
      }
    },
    evidence: () => ({
      progress,
      hostedResult,
      source,
      builtinOffered,
      builtinResult: builtin.result(),
      toolHttpStatus,
    }),
    result(reply) {
      const replyHasLink = /https:\/\/docs\.github\.com\//u.test(reply);
      if (replyHasLink && (source || builtin.result() === "passed")) {
        return "passed";
      }
      if (builtin.result() === "tool-error") {
        return "tool-error";
      }
      if (hostedResult === "failed" || hostedResult === "incomplete") {
        return "search-error";
      }
      return progress === "not-observed" &&
        hostedResult === "not-observed" &&
        builtin.result() === "not-observed"
        ? "not-observed"
        : "no-usable-result";
    },
  };
}

function httpStatus(value) {
  return Number.isInteger(value) && value >= 400 && value <= 599 ? value : null;
}

const [work, primary, probeName, probeModel] = process.argv.slice(2);
if (
  !work ||
  !/^[a-zA-Z0-9._/-]{1,128}$/u.test(primary ?? "") ||
  [haiku, luna].includes(primary) ||
  process.stdin.isTTY
) {
  throw new Error(
    "Use a disposable workspace, a catalog model distinct from Luna and Haiku, and a token pipe.",
  );
}
const token = readFileSync(0, "utf8").trim();
if (!/^github_pat_[A-Za-z0-9_]+$/u.test(token) || token.length > 512) {
  throw new Error("The disposable proof requires a scoped token.");
}
const directory = probeName ? work : await mkdtemp(join(work, "native-copilot-proof-"));

async function catalog() {
  const client = new CopilotClient({
    mode: "coding-agent",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: directory }),
    github: { token, useLoggedInUser: false, telemetryEnabled: false },
  });
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const models = await client.listModels();
    signal.throwIfAborted();
    const ids = new Set(models.map(({ id }) => id));
    return {
      status: "passed",
      httpStatus: null,
      primary: ids.has(primary),
      luna: ids.has(luna),
      haiku: ids.has(haiku),
    };
  } catch (error) {
    return {
      status: signal.aborted ? "timeout" : "catalog-error",
      httpStatus: httpStatus(error?.statusCode ?? error?.status),
      primary: null,
      luna: null,
      haiku: null,
    };
  } finally {
    await client.stop();
  }
}

async function check(model, probe, withBrowser = false) {
  const scratch = await mkdtemp(join(directory, "check-"));
  const signal = AbortSignal.timeout(timeoutMs);
  let session;
  let endpoint = null;
  let statusCode = null;
  let failure = null;
  let status;
  try {
    session = await createNativeCopilotSession({
      directory: scratch,
      sessionId: randomUUID(),
      model,
      token,
      signal,
      ...(withBrowser ? { mcpServers: browserConfig(scratch) } : {}),
    });
    try {
      await probe.inspect?.(session);
    } catch {
      // Null inventory means discovery failed; the actual search can still work.
    }
    const reply = await session.send({
      prompt: probe.prompt,
      timeoutMs,
      signal,
      onEvent(event) {
        const { type, data } = event;
        if (type === "assistant.usage" || type === "model.call_failure") {
          endpoint = endpoints.includes(data.apiEndpoint) ? data.apiEndpoint : endpoint;
        }
        if (type === "model.call_failure") {
          statusCode = httpStatus(data.statusCode) ?? statusCode;
          if (["api", "transport"].includes(data.failureKind)) {
            failure = data.failureKind;
          }
        }
        probe.onEvent(event);
      },
    });
    status = probe.result(reply);
    if (status === "not-observed" && (statusCode || failure)) {
      status = "request-error";
    }
  } catch (error) {
    statusCode ??= httpStatus(error?.statusCode ?? error?.status);
    status = signal.aborted ? "timeout" : session ? "request-error" : "session-error";
  } finally {
    await session?.close();
    await rm(scratch, { recursive: true, force: true });
  }
  return { status, endpoint, httpStatus: statusCode, failure, ...probe.evidence?.() };
}

async function runProbe(name, model) {
  let usedHaiku = false;
  switch (name) {
    case "catalog":
      return catalog();
    case "primarySearch":
    case "lunaSearch":
      return check(model, observeSearch());
    case "nativeFetch":
      return check(
        model,
        observeTool(
          `Use the native web_fetch tool to read ${article}. Summarize its abstract.`,
          (call) =>
            call.toolName === "web_fetch" && !call.mcpServerName && call.arguments?.url === article,
          (content) => articleBody.test(content),
        ),
      );
    case "browser":
      return check(
        model,
        observeTool(
          `Use the browser navigation tool to open ${article}. Do not use web_fetch. Summarize the abstract from the browser.`,
          (call) =>
            (call.mcpConfigServerName ?? call.mcpServerName) === browserServer &&
            call.mcpToolName === "browser_navigate" &&
            call.arguments?.url === article,
          (content) => articleBody.test(content),
        ),
        true,
      );
    case "haiku":
      return check(haiku, {
        prompt: "Reply with the word ready, without tools.",
        onEvent({ type, data }) {
          usedHaiku ||= type === "assistant.usage" && data.model === haiku;
        },
        result: () => (usedHaiku ? "passed" : "not-observed"),
      });
    case "bash":
      return check(
        model,
        observeTool(
          "Use bash to run exactly `uname -s`. Reply with the command's operating system output.",
          (call) => call.toolName === "bash" && call.arguments?.command === "uname -s",
          (content) => /^Linux$/mu.test(content),
          (reply) => /\bLinux\b/u.test(reply),
        ),
      );
    default:
      throw new Error("Unknown disposable proof check.");
  }
}

function runIsolated(name, model) {
  // The SDK does not take an abort signal for startup or catalog discovery.
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), directory, primary, name, model],
    { input: token, encoding: "utf8", timeout: 40_000, killSignal: "SIGKILL", maxBuffer: 16_384 },
  );
  if (result.status === 0) {
    try {
      return JSON.parse(result.stdout);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }
  const status = result.error?.code === "ETIMEDOUT" ? "timeout" : "process-error";
  if (name === "catalog") {
    return { status, httpStatus: null, primary: null, luna: null, haiku: null };
  }
  return {
    status,
    endpoint: null,
    httpStatus: null,
    failure: null,
    ...(name.endsWith("Search") && observeSearch().evidence()),
  };
}

if (probeName) {
  process.stdout.write(`${JSON.stringify(await runProbe(probeName, probeModel))}\n`);
} else {
  try {
    const catalogResult = runIsolated("catalog", primary);
    const webModel = catalogResult.primary === false && catalogResult.luna ? luna : primary;
    const proof = {
      catalog: catalogResult,
      primarySearch: runIsolated("primarySearch", primary),
      lunaSearch: runIsolated("lunaSearch", luna),
      nativeFetch: runIsolated("nativeFetch", webModel),
      haiku: runIsolated("haiku", haiku),
      bash: runIsolated("bash", webModel),
      browser: runIsolated("browser", webModel),
    };
    process.stdout.write(`${JSON.stringify(proof)}\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
