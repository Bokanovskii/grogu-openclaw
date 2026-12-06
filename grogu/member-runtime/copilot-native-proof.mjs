import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNativeCopilotSession } from "./copilot-turn.mjs";

const browserServer = "alcove_browser";
const article = "https://www.rfc-editor.org/rfc/rfc9110.html";
const articleBody = /stateless\s+application-level\s+protocol/iu;
const docs = /^https:\/\/docs\.github\.com\//u;

function observeTool(matches, resultMatches) {
  const calls = new Set();
  let completed = false;
  return {
    onEvent({ type, data }) {
      if (type === "tool.execution_start" && matches(data)) {
        calls.add(data.toolCallId);
      } else if (type === "tool.execution_complete" && calls.delete(data.toolCallId)) {
        completed ||= data.success && resultMatches(data.result?.content ?? "");
      }
    },
    completed: () => completed,
  };
}

const [work, searchModel, claudeModel = "claude-haiku-5.5"] = process.argv.slice(2);
if (!work || !searchModel || searchModel === claudeModel || process.stdin.isTTY) {
  throw new Error(
    "Use a disposable VM workspace, two distinct catalog model IDs, and a token pipe.",
  );
}
const token = readFileSync(0, "utf8").trim();
const directory = await mkdtemp(join(work, "native-copilot-proof-"));
const lifetime = AbortSignal.timeout(300_000);
let session;
let stage = "sign-in";
try {
  session = await createNativeCopilotSession({
    directory,
    sessionId: randomUUID(),
    model: searchModel,
    token,
    mcpServers: {
      [browserServer]: {
        type: "stdio",
        command: process.execPath,
        args: [
          join(
            dirname(fileURLToPath(import.meta.resolve("@playwright/mcp/package.json"))),
            "cli.js",
          ),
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
    },
    signal: lifetime,
  });
  stage = "hosted search";
  let hostedSearch = false;
  let hostedResult = false;
  const searchReply = await session.send({
    prompt:
      "Use hosted web search to find the current GitHub Copilot CLI installation documentation. Return its link.",
    timeoutMs: 60_000,
    signal: lifetime,
    onEvent(event) {
      if (event.type === "assistant.server_tool_progress") {
        hostedSearch ||= event.data.kind === "web_search" && event.data.status === "completed";
      } else if (event.type === "assistant.message") {
        hostedResult ||=
          event.data.serverTools?.items?.some(
            (item) =>
              item?.type === "web_search_call" &&
              item.status === "completed" &&
              item.action?.sources?.some((source) => docs.test(source?.url ?? "")),
          ) ?? false;
      }
    },
  });
  assert.equal(hostedSearch, true, "Copilot did not report completion of a hosted search.");
  assert.equal(hostedResult, true, "Copilot did not return a source in the hosted search result.");
  assert.match(searchReply, /https:\/\/docs\.github\.com\//u);
  stage = "native web fetch";
  const fetch = observeTool(
    (call) =>
      call.toolName === "web_fetch" && !call.mcpServerName && call.arguments?.url === article,
    (content) => articleBody.test(content),
  );
  await session.send({
    prompt: `Use the native web_fetch tool to read ${article}. Summarize its abstract.`,
    timeoutMs: 60_000,
    signal: lifetime,
    onEvent: fetch.onEvent,
  });
  assert.equal(fetch.completed(), true, "Native web_fetch did not return article body text.");
  stage = "guest browser";
  const browser = observeTool(
    (call) =>
      (call.mcpConfigServerName ?? call.mcpServerName) === browserServer &&
      call.mcpToolName === "browser_navigate" &&
      call.arguments?.url === article,
    (content) => articleBody.test(content),
  );
  await session.send({
    prompt: `Use the browser navigation tool to open ${article}. Do not use web_fetch. Summarize the abstract from the browser.`,
    timeoutMs: 60_000,
    signal: lifetime,
    onEvent: browser.onEvent,
  });
  assert.equal(
    browser.completed(),
    true,
    "The model did not use the guest browser to read the article.",
  );
  stage = "Claude and native bash";
  let actualModel;
  const shellCalls = new Set();
  let shellCompleted = false;
  const shellReply = await session.send({
    model: claudeModel,
    prompt: "Use bash to run exactly `uname -s`. Reply with the command's operating system output.",
    timeoutMs: 60_000,
    signal: lifetime,
    onEvent(event) {
      if (event.type === "assistant.usage") {
        actualModel = event.data.model;
      } else if (
        event.type === "tool.execution_start" &&
        event.data.toolName === "bash" &&
        event.data.arguments?.command === "uname -s"
      ) {
        shellCalls.add(event.data.toolCallId);
      } else if (event.type === "tool.execution_complete") {
        shellCompleted ||=
          shellCalls.has(event.data.toolCallId) &&
          event.data.success === true &&
          /^Linux$/mu.test(event.data.result?.content ?? "");
      }
    },
  });
  assert.equal(actualModel, claudeModel, "The SDK did not report the requested Claude model.");
  assert.equal(shellCompleted, true, "Native bash did not complete.");
  assert.match(shellReply, /\bLinux\b/u);
  process.stdout.write(
    `${JSON.stringify({ hostedSearch, hostedResult, nativeFetch: true, browser: true, actualModel, shellCompleted })}\n`,
  );
} catch {
  process.stderr.write(
    `Native Copilot proof failed during ${stage}. No provider payload was printed.\n`,
  );
  process.exitCode = 1;
} finally {
  await session?.close();
  await rm(directory, { recursive: true, force: true });
}
