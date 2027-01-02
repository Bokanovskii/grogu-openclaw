#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  candidateLoopbackOrigin,
  createCandidateLaneClient,
} from "./candidate-proof-lane-client.mjs";
import { assertLiveLane, laneIdentity } from "./candidate-tool-rerun-proof.mjs";

const uploadFile = "release-a-read.txt";
const models = ["gpt-6-luna", "claude-haiku-5.5"];
const fileReaders = new Set(["bash", "view", "read_file", "read", "rg", "grep"]);
const strictPrompt = `Use the mounted upload path Alcove supplies for ${uploadFile}, not a path built from its display name. Read that upload with exactly two tool calls. First use Bash with head -n 1 to read only line 1. Then use view to read line 2. Reply with just the two lines, in order.`;

function ordinaryFailure(outcome, answer, marker, tools) {
  if (outcome !== "done") {
    return "turn incomplete";
  }
  if (answer?.includes(marker)) {
    return null;
  }
  return tools.some(({ tool, status }) => status === "done" && fileReaders.has(tool))
    ? "answer missing after a completed read"
    : "no completed file-reading tool call observed";
}

export async function runUpload({ client, model, strict = false, record }) {
  const requestId = randomUUID();
  const witness = strict ? `bash-${randomUUID()}\nview-${randomUUID()}` : `upload-${randomUUID()}`;
  const row = {
    requestId,
    model,
    kind: strict ? "strict-telemetry" : "ordinary-upload",
    outcome: "incomplete",
    tools: [],
  };
  try {
    const result = await client.firstTurn(
      {
        requestId,
        provider: "github-copilot",
        model,
        account: "server",
        title: "Disposable upload proof",
        text: strict ? strictPrompt : "What is the code in the attached file?",
      },
      (id) => {
        row.chatId = id;
      },
      new File([`${witness}\n`], uploadFile, { type: "text/plain" }),
      (activity) => row.tools.push(activity),
    );
    row.outcome = result.outcome;
  } catch (error) {
    row.turnError = error.message;
  }
  let messages;
  let answer;
  try {
    const saved = row.chatId
      ? await client.chat(row.chatId)
      : await client.recoverFirstTurn(requestId);
    if (saved) {
      row.chatId ??= saved.id;
      ({ messages } = saved);
      const index = messages.findIndex(
        (message) => message.role === "user" && message.requestId === requestId,
      );
      if (index >= 0 && messages[index + 1]?.role === "assistant") {
        answer = messages[index + 1].text;
      }
    }
  } catch (error) {
    row.cleanupError = `Could not save the fixture chat before deletion: ${error.message}`;
  }
  if (strict) {
    row.exactAnswer = answer?.trim() === witness;
    const settled = row.tools.filter(({ status }) => status !== "running");
    row.expectedTools =
      settled.length === 2 &&
      settled.every(
        ({ tool, status }, index) => status === "done" && tool === ["bash", "view"][index],
      );
    row.passed = row.outcome === "done" && row.exactAnswer && row.expectedTools;
  } else {
    if (row.outcome === "done" && !answer?.includes(witness)) {
      try {
        const evidence = await client.runEvidence(requestId);
        row.healthToolCalls = evidence.events?.filter(({ type }) => type === "tool.call");
      } catch (error) {
        row.healthError = error.message;
      }
    }
    const tools = row.healthToolCalls?.length
      ? row.healthToolCalls.map(({ facts }) => ({
          tool: facts.tool,
          status: facts.exit_code !== undefined && facts.exit_code !== 0 ? "failed" : facts.status,
        }))
      : row.tools.filter(({ tool }) => tool !== "bash");
    row.failure = ordinaryFailure(row.outcome, answer, witness, tools);
    row.passed = row.failure === null;
  }
  await record(row.passed ? row : { ...row, messages });
  if (row.chatId && !row.cleanupError) {
    const cleanup = { kind: "upload-cleanup", requestId, chatId: row.chatId };
    try {
      await client.deleteUploadProofChat(row.chatId);
      cleanup.verified404 = true;
    } catch (error) {
      cleanup.error = row.cleanupError = error.message;
    }
    await record(cleanup);
  }
  return row;
}

async function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(
      ["stage", "host", "host-commit", "inputs", "pin", "receipt"].map((key) => [
        key,
        { type: "string" },
      ]),
    ),
  });
  const { stage, host, inputs, pin, receipt } = values;
  const hostCommit = values["host-commit"];
  assert.match(
    stage ?? "",
    /^\/Users\/groguQualification\/\.grogu-release-scratch\/grogu-proof-[a-zA-Z0-9_]+$/u,
  );
  assert.equal(realpathSync(stage), stage);
  assert(host?.startsWith(`${stage}/`) && realpathSync(host) === host && inputs && receipt);
  assert.match(hostCommit ?? "", /^[a-f0-9]{40}$/u);
  assert.match(pin ?? "", /^[a-f0-9]{64}$/u);
  const gate = path.join(stage, "gate");
  const token = (await readFile(path.join(gate, "lane-token"), "utf8")).trim();
  const launched = JSON.parse(await readFile(path.join(gate, "lane-identity.json"), "utf8"));
  assertLiveLane({ host, inputs, pin, token, launched });
  const identity = laneIdentity({ host, hostCommit, inputs, pin });
  const client = createCandidateLaneClient({
    base: "http://127.0.0.1:19889/api/protected/v1",
    origin: candidateLoopbackOrigin,
    token,
  });
  const file = await open(receipt, "wx", 0o600);
  try {
    const record = async (row) => {
      await file.appendFile(`${JSON.stringify(row)}\n`);
      if (row.messages) {
        await file.sync();
      }
    };
    await record({ kind: "ordinary-upload-proof", identity });
    await client.signIn();
    await client.prepareBrowserProfile();
    let passed = true;
    let cleanupVerified = true;
    for (const model of models) {
      const ordinary = await runUpload({ client, model, record });
      passed = ordinary.passed && passed;
      cleanupVerified = !ordinary.cleanupError && cleanupVerified;
    }
    await record({ kind: "blocking-gate", passed });
    for (const model of models) {
      const strict = await runUpload({ client, model, strict: true, record });
      cleanupVerified = !strict.cleanupError && cleanupVerified;
    }
    await record({ kind: "fixture-cleanup", verified: cleanupVerified });
    if (!passed) {
      throw new Error("Ordinary upload gate failed; see the receipt.");
    }
    if (!cleanupVerified) {
      process.stderr.write(
        "Some upload fixture chats could not be saved or verified deleted; see the receipt.\n",
      );
    }
  } finally {
    await file.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
