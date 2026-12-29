#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { alcoveProofFetch } from "./lib/alcove-proof-transport.mjs";

const origin = "https://chat.bokanovski.com";
const customCleanupReserveMs = 120_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const toolCases = [
  [
    "web-search",
    "Search the public web for the title of RFC 2606. Give its title and an inline link to rfc-editor.org.",
    /reserved top level dns names/iu,
    [/^web search$/iu],
  ],
  [
    "workspace",
    "Use four separate tools, in order: (1) create /work/alcove-matrix.txt with one line ALPHA using create, (2) change ALPHA to BRAVO using edit, (3) find BRAVO in that file using grep, (4) run only wc -l on the file using bash. Do not use bash or another tool as a substitute for create, edit, or grep. If a required tool is unavailable, say which one and stop. Then reply exactly: BRAVO 1",
    /\bBRAVO\s+1\b/u,
    [/^create$/iu, /^edit$/iu, /^grep$/iu, /^bash$/iu],
  ],
  [
    "browser",
    "Use Playwright to open https://example.com and inspect its snapshot. Reply with the visible page heading.",
    /example domain/iu,
    [/^open_alcove_browser\b/u, /^browser_navigate\b/u, /^browser_snapshot\b/u],
  ],
];
const uncovered = {
  main: "Main is persistent and cannot be deleted as a disposable fixture.",
  "side-chat": "A separately owned fork fixture is not implemented in this runner.",
  automation: "Manual automation setup and cleanup are not implemented in this runner.",
  "research-lookup-link-unlink": "No isolated Research topic fixture is implemented.",
  "session-history-search": "No separately owned searchable fixture is implemented.",
  "travel-html": "No exact award and HTML artifact comparison is implemented.",
  "steer-and-queue": "No deterministic in-flight fixture is implemented.",
  compaction: "No bounded fixture establishes a real compaction boundary.",
  "model-down-switch": "Do not interrupt a production model to provoke this path.",
  gmail: "The ordinary service-token member has no owner connector grant.",
  messages: "The ordinary service-token member has no owner connector grant.",
  "personal-connections": "Owner-only automation is outside the isolated test member.",
  "exact-tool-ledger": "The ordinary member cannot use the owner-only telemetry reader.",
};

class MatrixError extends Error {}
function diagnosticFacts(value) {
  if (!value) {
    return null;
  }
  const issue = (failure) =>
    failure
      ? {
          phase: failure.phase,
          reason: failure.reason,
          httpStatus: failure.httpStatus ?? null,
        }
      : null;
  return {
    outcome: value.outcome,
    durationMs: value.durationMs,
    issue: issue(value.issue),
    attempts: (value.attempts ?? []).map(({ provider, model, durationMs, issue: failure }) => ({
      provider,
      model,
      durationMs,
      issue: issue(failure),
    })),
  };
}

function activityFacts(event) {
  const name = (event.tool ?? event.label ?? "").split(" · ")[0];
  return /^[a-zA-Z][a-zA-Z0-9_ .-]{0,62}$/u.test(name) &&
    ["running", "done", "failed"].includes(event.status)
    ? { name, status: event.status }
    : null;
}

function requireFact(condition, reason) {
  if (!condition) {
    throw new MatrixError(reason);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      host: { type: "string" },
      until: { type: "string" },
      witness: { type: "string" },
      model: { type: "string" },
      "catalog-only": { type: "boolean" },
      "owner-test": { type: "boolean" },
      "owner-tools": { type: "boolean" },
      tools: { type: "boolean" },
      questions: { type: "string" },
      "question-id": { type: "string", multiple: true },
      grader: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: node scripts/alcove-production-matrix.mjs --host SHA --until UTC --witness NEW_PRIVATE_JSON [--owner-test [--owner-tools]] [--catalog-only | --model PROVIDER/ID] [--tools]\nFor custom synthetic cases use --owner-test --model PROVIDER/ID --questions FILE --grader MODULE [--question-id ID ...].",
    );
    return;
  }
  requireFact(
    !values["owner-test"] || !values.tools,
    "Run public tool fixtures without --owner-test.",
  );
  requireFact(
    !values["owner-tools"] || (values["owner-test"] && !values["catalog-only"]),
    "Run owner tool fixtures with --owner-test and without --catalog-only.",
  );
  const custom = values.questions || values.grader || values["question-id"];
  requireFact(
    !custom ||
      (values.questions &&
        values.grader &&
        values["owner-test"] &&
        values.model &&
        !values["catalog-only"] &&
        !values["owner-tools"] &&
        !values.tools),
    "Custom synthetic questions require a grader, an explicit model, and the isolated owner test.",
  );
  const questions = custom ? JSON.parse(readFileSync(values.questions, "utf8")) : [];
  requireFact(
    Array.isArray(questions) &&
      questions.length <= 12 &&
      (!custom || questions.length > 0) &&
      questions.every(
        (row) =>
          /^[a-z0-9][a-z0-9-]{0,62}$/u.test(row?.id ?? "") &&
          typeof row.prompt === "string" &&
          row.prompt.trim() &&
          row.prompt.length <= 4000,
      ) &&
      new Set(questions.map(({ id }) => id)).size === questions.length,
    "Supply 1–12 synthetic questions with unique IDs and nonempty prompts.",
  );
  const grader = custom ? resolve(values.grader) : undefined;
  if (grader) {
    try {
      execFileSync(process.execPath, ["--check", grader], {
        stdio: ["ignore", "ignore", "ignore"],
        timeout: 5_000,
      });
    } catch {
      throw new MatrixError("The grader must be a readable Node.js script.");
    }
  }
  const selectedIds = new Set(values["question-id"]);
  const selectedQuestions = selectedIds.size
    ? questions.filter(({ id }) => selectedIds.has(id))
    : questions;
  requireFact(
    !selectedIds.size || selectedQuestions.length === selectedIds.size,
    "A selected question ID is not in the file.",
  );
  const deadline = Date.parse(values.until ?? "");
  requireFact(
    values.host &&
      /^[a-f0-9]{40}$/u.test(values.host) &&
      values.witness &&
      deadline > Date.now() + 60_000 &&
      deadline <= Date.now() + 15 * 60_000,
    "Supply the qualified host SHA, a live window up to 15 minutes, and a new private witness path.",
  );
  function verifyHost() {
    const releaseGuard = custom
      ? "if test -e /var/run/ai.grogu.protected.release; then exit 75; fi; "
      : "";
    let manifest;
    try {
      manifest = execFileSync(
        "ssh",
        [
          "-o",
          "BatchMode=yes",
          "grogubot",
          `${releaseGuard}cd /tmp && sudo -n -H -u groguProtected cat /Users/groguProtected/service/grogu-release.json`,
        ],
        { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch (error) {
      throw new MatrixError(
        error.status === 75
          ? "The release lock is held."
          : "The installed revision could not be read.",
      );
    }
    requireFact(
      JSON.parse(manifest).sourceCommit === values.host,
      "Live host does not match the qualified revision.",
    );
  }
  verifyHost();
  const { client_id, client_secret } = JSON.parse(
    readFileSync(join(homedir(), ".config", "grogu-protected", "test-service-token.json"), "utf8"),
  );
  requireFact(
    typeof client_id === "string" &&
      client_id &&
      typeof client_secret === "string" &&
      client_secret,
    "Configure the existing service-token credential file.",
  );
  const headers = {
    Origin: origin,
    "CF-Access-Client-Id": client_id,
    "CF-Access-Client-Secret": client_secret,
    "X-Grogu-Test-Client-Id": client_id,
    "X-Grogu-Test-Client-Secret": client_secret,
  };
  const health = await alcoveProofFetch(`${origin}/healthz`, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { "CF-Access-Client-Id": client_id, "CF-Access-Client-Secret": client_secret },
  });
  await health.body?.cancel();
  requireFact(health.ok, "The qualified host is not ready.");
  const witness = { host: values.host, startedAt: new Date().toISOString(), uncovered, cases: [] };
  const fd = openSync(values.witness, "wx", 0o600);
  closeSync(fd);
  const save = () => writeFileSync(values.witness, `${JSON.stringify(witness, null, 2)}\n`);
  save();
  async function request(path, method, body, version, cutoff = deadline) {
    const remaining = Math.min(deadline, cutoff) - Date.now();
    const isTurn = method === "POST" && path.endsWith("/turns");
    const available = remaining - (custom && isTurn ? customCleanupReserveMs : 0);
    requireFact(available > 1000, "The Release window ended; reconcile the private witness.");
    return alcoveProofFetch(`${origin}/api/protected/v1/${path}`, {
      method: method ?? "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(
        custom && isTurn ? available - 500 : Math.min(isTurn ? 90_000 : 15_000, available - 500),
      ),
      headers: {
        ...headers,
        ...(body && { "Content-Type": "application/json" }),
        ...(version && { "If-Match": version }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  }
  async function json(path, method, body, cutoff) {
    const response = await request(path, method, body, undefined, cutoff);
    if (!response.ok) {
      await response.body?.cancel();
      throw new MatrixError(`${method ?? "GET"} returned HTTP ${response.status}.`);
    }
    return response.json();
  }
  const me = await json("me");
  requireFact(uuid.test(me.user?.id ?? ""), "No admitted test profile.");
  headers["X-Grogu-Profile"] = me.user.id;
  let catalogProfile = me;
  if (values["owner-test"]) {
    const token = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "ai.grogu.alcove-owner-test", "-a", origin, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
    ).trim();
    requireFact(
      /^alcove_owner_test_[A-Za-z0-9_-]{43}$/u.test(token),
      "No valid owner test grant was found in Keychain.",
    );
    headers["X-Grogu-Owner-Test-Token"] = token;
    const owner = await json("me");
    requireFact(
      !me.capabilities?.admin && owner.capabilities?.admin && owner.user?.id === me.user.id,
      "The owner grant does not match the ordinary test member's storage.",
    );
    catalogProfile = owner;
  }
  witness.isolatedOwnerTest = Boolean(values["owner-test"]);
  // Static and automation models do not imply an admitted chat account.
  const copilot = await request("providers/github-copilot/models", "POST", { account: "server" });
  witness.copilotDiscoveryStatus = copilot.status;
  let serverModels = [];
  if (copilot.ok) {
    ({ models: serverModels } = await copilot.json());
    requireFact(
      Array.isArray(serverModels) &&
        serverModels.every(
          (model) => model.provider === "github-copilot" && typeof model.id === "string",
        ),
      "The admitted Copilot catalog returned an invalid response.",
    );
  } else {
    await copilot.body?.cancel();
  }
  const models = [
    ...new Map(
      [
        ...catalogProfile.models.filter((model) => model.provider === "sparky"),
        ...serverModels,
      ].map((model) => [`${model.provider}/${model.id}`, model]),
    ).values(),
  ];
  witness.catalog = models.map(({ provider, id }) => `${provider}/${id}`);
  witness.listedButNotAdmitted = catalogProfile.models
    .map(({ provider, id }) => `${provider}/${id}`)
    .filter((model) => !witness.catalog.includes(model));
  save();
  if (values["catalog-only"]) {
    console.log(
      JSON.stringify({
        host: witness.host,
        isolatedOwnerTest: witness.isolatedOwnerTest,
        catalog: witness.catalog,
        listedButNotAdmitted: witness.listedButNotAdmitted,
        copilotDiscoveryStatus: witness.copilotDiscoveryStatus,
      }),
    );
    process.exitCode = Number(!copilot.ok);
    return;
  }
  requireFact(
    copilot.ok || values.model?.startsWith("sparky/"),
    "Copilot discovery failed. Do not treat a Sparky-only run as a full matrix.",
  );
  const selected = models.filter(
    (model) => !values.model || values.model === `${model.provider}/${model.id}`,
  );
  save();
  requireFact(
    selected.length > 0 && selected.length <= 40,
    "Model selection is empty or exceeds the serial run bound.",
  );
  async function turn(chatId, model, prompt, record) {
    requireFact(deadline - Date.now() > 240_000, "Insufficient window for a turn and cleanup.");
    if (custom) {
      verifyHost();
    }
    const started = performance.now();
    record.requestId = randomUUID();
    save();
    const response = await request(`chats/${chatId}/turns`, "POST", {
      requestId: record.requestId,
      text: prompt,
      provider: model.provider,
      model: model.id,
      ...(model.provider === "github-copilot" && { account: "server" }),
      ...(model.accountGrantId && { accountGrantId: model.accountGrantId }),
    });
    if (!response.ok || !response.body) {
      if (response.headers.get("content-type")?.startsWith("application/json")) {
        const { error } = await response.json();
        if (/^[a-z0-9_]{1,64}$/u.test(error?.code ?? "")) {
          record.errorCode = error.code;
        }
        if (uuid.test(error?.diagnostics?.runId ?? "")) {
          record.runId = error.diagnostics.runId;
          record.admissionDiagnostic = diagnosticFacts(error.diagnostics);
        }
      } else {
        await response.body?.cancel();
      }
      record.admissionHttpStatus = response.status;
      save();
      throw new MatrixError(`Turn admission returned HTTP ${response.status}.`);
    }
    record.activities = [];
    record.streamEvents = {};
    let carry = "";
    let answer = "";
    let lastTextMs;
    let streamedModel;
    let streamedFallback = false;
    for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
      carry += text;
      requireFact(carry.length <= 1024 * 1024, "Turn stream exceeded the frame limit.");
      const frames = carry.split("\n");
      carry = frames.pop();
      for (const frame of frames.filter(Boolean)) {
        const event = JSON.parse(frame);
        if (
          ["start", "delta", "reasoning", "activity", "sources", "file", "done", "error"].includes(
            event.type,
          )
        ) {
          record.streamEvents[event.type] = (record.streamEvents[event.type] ?? 0) + 1;
        }
        if (event.type === "start" && uuid.test(event.runId ?? "")) {
          record.runId = event.runId;
          save();
        } else if (event.type === "delta" && typeof event.text === "string" && event.text) {
          lastTextMs = Math.round(performance.now() - started);
          record.firstTokenMs ??= lastTextMs;
          answer += event.text;
          requireFact(answer.length <= 1024 * 1024, "Reply exceeded the matrix limit.");
        } else if (event.type === "activity") {
          const activity = activityFacts(event);
          if (activity && record.activities.length < 128) {
            record.activities.push(activity);
          }
        } else if (event.type === "done" || event.type === "error") {
          record.terminal = event.type;
          if (event.type === "done") {
            record.finalAnswerMs = lastTextMs;
            streamedModel = event.answeringModel;
            streamedFallback = Boolean(event.modelFallback || event.fallbackReason);
          }
          record.streamDiagnostic = diagnosticFacts(event.diagnostics);
          if (event.type === "error" && /^[a-z0-9_]{1,64}$/u.test(event.code ?? "")) {
            record.errorCode = event.code;
          }
          record.attempts = (event.diagnostics?.attempts ?? []).map(
            ({ provider, model: attemptedModel, reason }) => ({
              provider,
              model: attemptedModel,
              reason,
            }),
          );
        }
      }
    }
    const { chat } = await json(`chats/${chatId}`);
    const saved = chat.messages.findLast((message) => message.role === "assistant");
    record.savedActivities = (saved?.activity ?? [])
      .slice(0, 128)
      .map(activityFacts)
      .filter(Boolean);
    const actual = saved?.answeringModel ?? streamedModel;
    const attempts = record.streamDiagnostic?.attempts;
    const onlyAttempt = attempts?.length === 1 ? attempts[0] : undefined;
    record.actualModel = actual
      ? `${actual.provider}/${actual.id}`
      : onlyAttempt && !onlyAttempt.issue
        ? `${onlyAttempt.provider}/${onlyAttempt.model}`
        : null;
    record.modelFallback = Boolean(
      saved?.modelFallback || saved?.fallbackReason || streamedFallback,
    );
    save();
    requireFact(
      record.runId && record.terminal === "done" && saved?.status === "complete" && answer.trim(),
      "No completed streamed and persisted reply.",
    );
    requireFact(
      record.actualModel === `${model.provider}/${model.id}` && !record.modelFallback,
      "The saved answering model did not match the requested model.",
    );
    return {
      answer,
      saved: saved.text,
      ...(custom && { activities: saved.activity ?? [], sources: saved.sources ?? [] }),
    };
  }
  async function fixture(name, model, exercise) {
    requireFact(
      deadline - Date.now() > 270_000,
      "Insufficient Release window for another fixture and cleanup.",
    );
    verifyHost();
    const record = { name, model: `${model.provider}/${model.id}`, turns: [] };
    witness.cases.push(record);
    const title = `Alcove release QA ${randomUUID()}`;
    record.title = title;
    save();
    let chat;
    const prompts = [];
    try {
      const start = performance.now();
      ({ chat } = await json("chats", "POST", { title }));
      record.openMs = Math.round(performance.now() - start);
      requireFact(
        uuid.test(chat.id ?? "") && chat.title === title && !chat.main && !chat.side,
        "The disposable chat identity could not be confirmed.",
      );
      record.chatId = chat.id;
      save();
      await exercise(async (prompt) => {
        prompts.push(prompt);
        const step = {};
        record.turns.push(step);
        return turn(chat.id, model, prompt, step);
      }, record);
      record.status = "passed";
    } catch (error) {
      record.status = "failed";
      const step = record.turns.at(-1);
      if (
        custom &&
        step?.requestId &&
        !step.terminal &&
        Date.now() >= deadline - customCleanupReserveMs - 1_000
      ) {
        step.windowEndedBeforeAnswer = true;
      }
      record.reason = step?.windowEndedBeforeAnswer
        ? "The approved test window reached its cleanup reserve before a final answer."
        : error instanceof MatrixError
          ? error.message
          : "Unexpected matrix or transport error.";
    } finally {
      save();
      requireFact(
        record.chatId,
        "Fixture creation did not settle; reconcile the recorded title before retrying.",
      );
      const path = `chats/${record.chatId}`;
      const latest = record.turns.at(-1);
      let currentRead = await json(path);
      if (latest?.requestId && (currentRead.activeRun || !latest.terminal)) {
        const recoverUntil = Math.min(Date.now() + 25_000, deadline - 95_000);
        let receipt;
        while (Date.now() < recoverUntil - 1000) {
          const probe = await request(
            `${path}/turns/${latest.requestId}`,
            "GET",
            undefined,
            undefined,
            recoverUntil,
          );
          if (probe.ok) {
            receipt = await probe.json();
            break;
          }
          await probe.body?.cancel();
          requireFact(probe.status === 409, "The exact turn receipt could not be read.");
          await setTimeout(500);
        }
        requireFact(receipt, "The exact turn admission did not settle; cleanup withheld.");
        if (receipt.state === "running") {
          requireFact(
            uuid.test(receipt.runId ?? "") &&
              (!latest.runId || latest.runId === receipt.runId) &&
              (!currentRead.activeRun || currentRead.activeRun.id === receipt.runId),
            "The active run does not match this fixture; cleanup withheld.",
          );
          latest.runId = receipt.runId;
          save();
          const stop = await request(`${path}/runs/${receipt.runId}/stop`, "POST");
          latest.stopStatus = stop.status;
          await stop.body?.cancel();
          save();
          requireFact(stop.ok || stop.status === 404, "The exact fixture run did not stop.");
          const settleUntil = Math.min(Date.now() + 25_000, deadline - 65_000);
          let settled = false;
          while (Date.now() < settleUntil - 1000) {
            currentRead = await json(path, "GET", undefined, settleUntil);
            if (!currentRead.activeRun) {
              settled = true;
              break;
            }
            requireFact(
              currentRead.activeRun.id === receipt.runId,
              "A different run owns this chat.",
            );
            await setTimeout(500);
          }
          requireFact(settled, "The exact fixture run did not settle; cleanup withheld.");
        } else {
          currentRead = await json(path);
        }
      }
      requireFact(
        !currentRead.activeRun,
        "The exact fixture run has not settled; cleanup withheld.",
      );
      const { chat: current } = currentRead;
      requireFact(
        current.title === title && !current.main && !current.side && current.version,
        "Fixture changed; cleanup withheld.",
      );
      const userTurns = current.messages.filter((message) => message.role === "user");
      requireFact(
        userTurns.length <= prompts.length &&
          userTurns.every((message, index) => message.text === prompts[index]),
        "Fixture contains a turn this runner did not own; cleanup withheld.",
      );
      const { diagnostics } = await json(`${path}/turn-diagnostics`);
      requireFact(
        Array.isArray(diagnostics),
        "Saved diagnostics could not be confirmed; cleanup withheld.",
      );
      for (const step of record.turns) {
        step.savedDiagnostic = step.runId
          ? diagnosticFacts(diagnostics.find((row) => row.runId === step.runId))
          : null;
      }
      save();
      const preview = await json(`chats/${record.chatId}/delete-preview`);
      requireFact(
        preview.version &&
          preview.chats?.length === 1 &&
          preview.chats[0].id === record.chatId &&
          preview.sharedArtifacts === 0,
        "The cleanup preview contains other chats or shared files; cleanup withheld.",
      );
      const cleanup = await request(
        `chats/${record.chatId}`,
        "DELETE",
        { artifactRetention: "delete-exclusive", expectedPreviewVersion: preview.version },
        current.version,
      );
      await cleanup.body?.cancel();
      const absent = await request(`chats/${record.chatId}`);
      await absent.body?.cancel();
      record.deleteStatus = cleanup.status;
      record.readbackStatus = absent.status;
      record.deleted = [200, 204].includes(cleanup.status) && absent.status === 404;
      save();
      requireFact(record.deleted, "Fixture did not settle at HTTP 404; stop the matrix.");
    }
  }
  if (custom) {
    for (const question of selectedQuestions) {
      await fixture(question.id, selected[0], async (send, record) => {
        const reply = await send(question.prompt);
        try {
          record.grade = JSON.parse(
            execFileSync(process.execPath, [grader], {
              input: JSON.stringify({ question, reply }),
              encoding: "utf8",
              stdio: ["pipe", "pipe", "ignore"],
              timeout: 5_000,
              killSignal: "SIGKILL",
              maxBuffer: 1024 * 1024,
            }),
          );
        } catch {
          throw new MatrixError("The grader did not return valid JSON within five seconds.");
        }
      });
    }
  }
  for (const model of custom ? [] : selected) {
    await fixture("new-and-resumed", model, async (send) => {
      const nonce = `QA-${randomUUID()}`;
      const first = await send(
        `Reply with exactly ${nonce}. Remember this code for the next turn. Do not use tools.`,
      );
      requireFact(
        first.answer.trim() === nonce && first.saved.trim() === nonce,
        "First reply did not match the exact challenge.",
      );
      const next = await send(
        "From the previous turn, repeat the exact QA code with no other text. Do not use tools.",
      );
      requireFact(
        next.answer.trim() === nonce && next.saved.trim() === nonce,
        "Resumed reply did not recover the exact challenge.",
      );
    });
    if (values["owner-tools"]) {
      await fixture("owner-tool", model, async (send, record) => {
        const nonce = `TOOL-${randomUUID()}`;
        const reply = await send(
          `Use the bash tool exactly once to run printf '%s\\n' '${nonce}'. Do not use any other command or tool. Reply with its output.`,
        );
        requireFact(
          reply.answer.includes(nonce) && reply.saved.includes(nonce),
          "Tool result did not match the exact challenge.",
        );
        const settled = record.turns[0].activities.filter(({ status }) => status !== "running");
        requireFact(
          settled.length === 1 && settled[0].name === "bash" && settled[0].status === "done",
          "Expected one completed bash tool call and no other tool results.",
        );
      });
    }
  }
  if (values.tools) {
    const toolModel =
      selected.find((model) => model.provider === "github-copilot" && model.id === "gpt-6-luna") ??
      (values.model ? selected[0] : undefined);
    requireFact(
      toolModel,
      "Choose an admitted tool model with --model when GPT-6 Luna is unavailable.",
    );
    for (const [name, prompt, expected, tools] of toolCases) {
      await fixture(name, toolModel, async (send, record) => {
        const reply = await send(prompt);
        requireFact(
          expected.test(reply.answer) && expected.test(reply.saved),
          "Tool result did not match the expected answer.",
        );
        let previous = -1;
        for (const tool of tools) {
          const position = record.turns[0].activities.findIndex(
            (row, index) => index > previous && row.status === "done" && tool.test(row.name),
          );
          requireFact(position !== -1, `Missing ordered successful tool activity: ${tool.source}.`);
          previous = position;
        }
      });
    }
  }
  witness.finishedAt = new Date().toISOString();
  save();
  console.log(
    JSON.stringify({
      host: witness.host,
      passed: witness.cases.filter((row) => row.status === "passed").length,
      failed: witness.cases
        .filter((row) => row.status === "failed")
        .map(({ name, model, reason }) => ({ name, model, reason })),
      uncovered: Object.keys(uncovered),
    }),
  );
  process.exitCode = Number(witness.cases.some((row) => row.status === "failed"));
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof MatrixError
      ? error.message
      : "Matrix stopped on an unexpected transport or fixture error. Inspect the private witness.",
  );
  process.exitCode = 1;
}
