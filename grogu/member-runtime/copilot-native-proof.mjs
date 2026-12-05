import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createNativeCopilotSession } from "./copilot-turn.mjs";

const [work, searchModel, claudeModel = "claude-haiku-5.5"] = process.argv.slice(2);
if (!work || !searchModel || searchModel === claudeModel || process.stdin.isTTY) {
  throw new Error(
    "Use a disposable VM workspace, two distinct catalog model IDs, and a token pipe.",
  );
}
const token = readFileSync(0, "utf8").trim();
const directory = await mkdtemp(join(work, "native-copilot-proof-"));
const lifetime = AbortSignal.timeout(180_000);
let session;
let stage = "sign-in";
try {
  session = await createNativeCopilotSession({
    directory,
    sessionId: randomUUID(),
    model: searchModel,
    token,
    signal: lifetime,
  });
  stage = "hosted search";
  let hostedSearch = false;
  const searchReply = await session.send({
    prompt:
      "Use hosted web search to find the current GitHub Copilot CLI installation documentation. Return its link.",
    timeoutMs: 60_000,
    signal: lifetime,
    onEvent(event) {
      if (event.type === "assistant.server_tool_progress") {
        hostedSearch ||= event.data.kind === "web_search" && event.data.status === "completed";
      }
    },
  });
  assert.equal(hostedSearch, true, "Copilot did not report completion of a hosted search.");
  assert.match(searchReply, /https?:\/\/docs\.github\.com\//u);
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
  process.stdout.write(`${JSON.stringify({ hostedSearch, actualModel, shellCompleted })}\n`);
} catch {
  process.stderr.write(
    `Native Copilot proof failed during ${stage}. No provider payload was printed.\n`,
  );
  process.exitCode = 1;
} finally {
  await session?.close();
  await rm(directory, { recursive: true, force: true });
}
