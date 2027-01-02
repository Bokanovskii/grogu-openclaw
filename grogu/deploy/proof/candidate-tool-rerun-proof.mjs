#!/usr/bin/env node
// One-shot release-candidate proof for the disposable warm lane (member-worker-warm-lane.mjs).
// Gate 1: base tools really run on a regular chat, a side chat, Main and a member automation,
// proven from completed `tool.call` trace receipts. Gate 2: an automation stopped by a release-style
// host restart ends as interrupted and reruns once from the beginning as a new run with its own run
// ID and run chat; across both runs there is one Main post, one usage row per run and no third run.
// It writes one JSON receipt and exits nonzero on any missing receipt.
// Never point it at production: it refuses any stage outside a groguQualification proof lease.

import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { candidateLoopbackOrigin } from "./candidate-proof-lane-client.mjs";

export const MODEL = { provider: "github-copilot", id: "gpt-6-luna" };
const BASE = "http://127.0.0.1:19889/api/protected/v1";
const ORIGIN = candidateLoopbackOrigin;
// Release stop summary and codes at the restored rule (29091345f5e^ grogu/protected/http.ts).
export const RELEASE_STOP_SUMMARY =
  "Stopped by an Alcove update before the automation could finish.";
// After the rerun settles, wait this long and recheck that no third run started.
export const RERUN_SETTLE_MS = 120_000;
const STAGE_PATTERN =
  /^\/Users\/groguQualification\/\.grogu-release-scratch\/grogu-proof-[a-zA-Z0-9_]+$/u;

// The Copilot SDK names its file tools per model family; any of these proves the capability.
export const TOOL_REQUIREMENTS = {
  web_search: ["web_search"],
  web_fetch: ["web_fetch"],
  bash: ["bash"],
  file_read: ["view", "read_file"],
  file_write: ["create", "edit", "apply_patch", "write_file"],
  topic: ["research_topics"],
};

export function gateOnePrompt(nonce) {
  const file = `candidate-proof-${nonce}.txt`;
  return [
    `Release tool proof ${nonce}. Call each tool below exactly once, in this order. Do not substitute another tool or skip one, even if a step seems redundant.`,
    `1. web_search for: OpenClaw GitHub repository`,
    `2. web_fetch https://example.com`,
    `3. Call apply_patch with this exact add-file patch in the current working directory:`,
    `*** Begin Patch\n*** Add File: ${file}\n+${nonce}\n*** End Patch`,
    `4. Use your file viewing tool (view) to read ${file}.`,
    `5. bash: rm -f ${file} && echo removed-${nonce}`,
    `6. research_topics with {"action":"list","limit":1}`,
    `Then reply with exactly: DONE-${nonce}`,
  ].join("\n");
}

export function gateTwoInstructions(topicId, title, marker) {
  return [
    `Release rerun proof. Follow these steps in order, each exactly once.`,
    `1. Use research_topics lookup for the exact title "${title}". If no topic has that exact title, add it with ${JSON.stringify({ action: "add", id: topicId, title, brief: "Disposable release proof topic. Safe to close." })}. If it exists, make no topic change.`,
    `2. Call bash with: sleep 240 && echo slept`,
    `3. Post exactly ${marker} to Main as your automation result. Do not write a separate Main message, send a different notification, summarize the marker, or include other text in the result.`,
  ].join("\n");
}

/** Gate 1 per surface: every capability needs at least one completed call. */
export function toolCoverage(receipt, requirements = TOOL_REQUIREMENTS) {
  const failures = [];
  if (receipt?.telemetry === "unavailable" || !Array.isArray(receipt?.events)) {
    return { failures: ["trace unavailable"], calls: [] };
  }
  if (receipt.run?.outcome !== "completed") {
    failures.push(`trace outcome ${receipt.run?.outcome ?? "missing"}`);
  }
  const calls = receipt.events
    .filter((event) => event.type === "tool.call")
    .map(({ facts, reason }) => ({ tool: facts.tool, status: facts.status, reason }));
  for (const [capability, names] of Object.entries(requirements)) {
    if (!calls.some(({ tool, status }) => status === "done" && names.includes(tool))) {
      failures.push(`no completed ${capability} call (${names.join("|")})`);
    }
  }
  return { failures, calls };
}

const timingsOf = (trace) =>
  trace.events
    .filter((event) => event.type === "turn.timing")
    .toSorted((a, b) => a.atMs - b.atMs)
    .map(({ facts }) => [facts.ending, facts.interruption_reason ?? null]);
const callsOf = (trace, tool) =>
  trace.events.filter(({ type, facts }) => type === "tool.call" && facts.tool === tool);
const traceUnavailable = (trace) =>
  trace?.telemetry === "unavailable" || !Array.isArray(trace?.events);

/** Gate 2: the stopped run ends interrupted and reruns once, from the beginning, as a new run. */
export function rerunFailures({
  firstRunId,
  automationId,
  marker,
  enabled,
  enabledAfter,
  topicBefore,
  topicObservedAtMs,
  topicsAfter,
  history,
  inbox,
  mainPosts,
  usageRunIds,
  feedback,
  firstTrace,
  rerunTrace,
}) {
  const failures = [];
  if (enabledAfter !== enabled) {
    failures.push(`expected automation enabled=${enabled} after rerun`);
  }
  if (String(topicBefore?.revision) !== "1" || !Number.isFinite(topicObservedAtMs)) {
    failures.push("topic was not observed at revision 1 before restart");
  }
  if (
    topicsAfter.length !== 1 ||
    topicsAfter[0].id !== topicBefore?.id ||
    topicsAfter[0].revision !== topicBefore?.revision
  ) {
    failures.push("expected exactly one matching topic, unchanged after restart");
  }
  const first = history.find(({ id }) => id === firstRunId);
  if (
    first?.trigger !== "manual" ||
    first.status !== "failed" ||
    first.errorCode !== "interrupted" ||
    first.diagnostics?.issue?.reason !== "interrupted" ||
    first.diagnostics?.issue?.summary !== RELEASE_STOP_SUMMARY ||
    !first.runChatId
  ) {
    failures.push(
      `first run ${JSON.stringify(first && { trigger: first.trigger, status: first.status, errorCode: first.errorCode, issue: first.diagnostics?.issue, runChatId: first.runChatId })}`,
    );
  }
  const others = history.filter(({ id, status }) => id !== firstRunId && status !== "skipped");
  if (others.length !== 1) {
    failures.push(`expected exactly one rerun, found ${others.length}`);
  }
  const rerun = others.length === 1 ? others[0] : undefined;
  if (
    rerun &&
    (rerun.status !== "succeeded" ||
      rerun.trigger !== (enabled ? "scheduled" : "manual") ||
      !rerun.runChatId ||
      rerun.runChatId === first?.runChatId ||
      !(rerun.queuedAtMs >= (first?.finishedAtMs ?? Infinity)))
  ) {
    failures.push(
      `rerun ${JSON.stringify({ status: rerun.status, trigger: rerun.trigger, ownChat: Boolean(rerun.runChatId) && rerun.runChatId !== first?.runChatId, queuedAfterStop: rerun.queuedAtMs >= (first?.finishedAtMs ?? Infinity) })}`,
    );
  }
  const runIds = [firstRunId, ...(rerun ? [rerun.id] : [])];
  const posts = inbox.filter(
    (entry) => entry.automationId === automationId || runIds.includes(entry.runId),
  );
  if (
    posts.length !== 1 ||
    !rerun ||
    posts[0].runId !== rerun.id ||
    !posts[0].main ||
    !posts[0].text?.includes(marker)
  ) {
    failures.push(`expected one Main post with the marker from the rerun, found ${posts.length}`);
  }
  if (
    mainPosts.length !== 1 ||
    !rerun ||
    mainPosts[0].runId !== rerun.id ||
    mainPosts[0].automationId !== automationId ||
    mainPosts[0].resultId !== posts[0]?.resultId ||
    mainPosts[0].id !== posts[0]?.main?.messageId ||
    !mainPosts[0].text?.includes(marker)
  ) {
    failures.push(
      `expected exactly one matching message in Main history, found ${mainPosts.length}`,
    );
  }
  if (JSON.stringify(usageRunIds.toSorted()) !== JSON.stringify(runIds.toSorted())) {
    failures.push(`usage rows ${JSON.stringify(usageRunIds)}`);
  }
  const firstFeedback = feedback[firstRunId];
  if (firstFeedback?.status !== "stopped" || firstFeedback.errorCode !== "release") {
    failures.push(`first feedback run ${JSON.stringify(firstFeedback ?? null)}`);
  }
  if (rerun && feedback[rerun.id]?.status !== "complete") {
    failures.push(`rerun feedback run ${JSON.stringify(feedback[rerun.id] ?? null)}`);
  }
  if (traceUnavailable(firstTrace)) {
    failures.push("first run trace unavailable");
  } else {
    const timings = timingsOf(firstTrace);
    if (JSON.stringify(timings) !== JSON.stringify([["stopped", "release_interrupted"]])) {
      failures.push(`first run turn timings ${JSON.stringify(timings)}`);
    }
    const writes = callsOf(firstTrace, "research_topics");
    if (!writes.length || writes.some(({ facts }) => facts.status !== "done")) {
      failures.push(
        `first run research_topics calls ${JSON.stringify(writes.map(({ facts }) => facts.status))}`,
      );
    }
    // turn-timing.ts keeps an unfinished call's status "interrupted"; this proves the stop
    // landed after the write and during the later bash step.
    const lastResearchDone = Math.max(
      ...writes.map(({ atMs, facts }) => atMs + (facts.duration_ms ?? Infinity)),
    );
    if (
      !["bash", "read_bash"]
        .flatMap((tool) => callsOf(firstTrace, tool))
        .some(
          ({ atMs, facts }) =>
            facts.status === "interrupted" &&
            Number.isFinite(lastResearchDone) &&
            atMs >= lastResearchDone,
        )
    ) {
      failures.push("no interrupted Bash work started after topic write");
    }
  }
  if (traceUnavailable(rerunTrace)) {
    failures.push("rerun trace unavailable");
  } else {
    if (rerunTrace.run?.outcome !== "completed") {
      failures.push(`rerun trace outcome ${rerunTrace.run?.outcome ?? "missing"}`);
    }
    const timings = timingsOf(rerunTrace);
    if (JSON.stringify(timings) !== JSON.stringify([["complete", null]])) {
      failures.push(`rerun turn timings ${JSON.stringify(timings)}`);
    }
    // A rerun starts from the beginning, so it repeats step 1 before the later work.
    if (!callsOf(rerunTrace, "research_topics").length) {
      failures.push("rerun did not start from the beginning: no research_topics call");
    }
    if (callsOf(rerunTrace, "research_topics").some(({ facts }) => facts.status !== "done")) {
      failures.push("rerun Research tool did not complete successfully");
    }
    if (!callsOf(rerunTrace, "bash").some(({ facts }) => facts.status === "done")) {
      failures.push("rerun has no completed bash call");
    }
  }
  return failures;
}

/** Exact host, worker and guest identities; throws when any cannot be verified. */
export function laneIdentity({ host, hostCommit, inputs, pin }) {
  const release = JSON.parse(readFileSync(path.join(host, "grogu-release.json"), "utf8"));
  const build = JSON.parse(readFileSync(path.join(host, "dist/build-info.json"), "utf8"));
  if (
    release.kind !== "backend" ||
    release.sourceCommit !== hostCommit ||
    build.commit !== hostCommit
  ) {
    throw new Error("The admitted host package does not match the candidate revision.");
  }
  const pinsBytes = readFileSync(path.join(inputs, "pins.json"));
  const pinsSha = createHash("sha256").update(pinsBytes).digest("hex");
  if (pinsSha !== pin) {
    throw new Error("inputs/pins.json does not match --pin.");
  }
  const pins = JSON.parse(pinsBytes.toString("utf8"));
  if (!/^[a-f0-9]{64}$/u.test(pins.worker ?? "") || typeof pins.next !== "object") {
    throw new Error("pins.json has no worker launcher or next guest identity.");
  }
  return { hostCommit, pinsSha256: pinsSha, worker: pins.worker, guest: pins.next };
}

export function assertLiveLane({ host, inputs, pin, token, launched }) {
  const loopbackOwnerDigest = createHash("sha256")
    .update(`alcove-loopback-owner-v1\0${token}`)
    .digest("hex");
  if (
    launched.host !== realpathSync(host) ||
    launched.inputs !== realpathSync(inputs) ||
    launched.pin !== pin ||
    launched.loopbackOwnerDigest !== loopbackOwnerDigest
  ) {
    throw new Error("The running warm lane did not launch the requested host and worker inputs.");
  }
}

export function loadPackagedLaneClient(host) {
  const deploy = path.join(host, "grogu/deploy");
  const pathInProof = path.join(deploy, "proof/candidate-proof-lane-client.mjs");
  // Paired release comparisons can still admit the sealed predecessor layout.
  const module = lstatSync(pathInProof, { throwIfNoEntry: false })
    ? pathInProof
    : path.join(deploy, "candidate-proof-lane-client.mjs");
  return import(pathToFileURL(module).href);
}

async function runProof() {
  const { values } = parseArgs({
    options: {
      stage: { type: "string" },
      host: { type: "string" },
      "host-commit": { type: "string" },
      inputs: { type: "string" },
      pin: { type: "string" },
      receipt: { type: "string" },
      "main-only": { type: "boolean" },
      "gate2-only": { type: "boolean" },
    },
  });
  const { stage, host, inputs, pin, receipt: receiptPath } = values;
  const hostCommit = values["host-commit"];
  const mainOnly = values["main-only"];
  const gate2Only = values["gate2-only"];
  if (
    (mainOnly && gate2Only) ||
    !STAGE_PATTERN.test(stage ?? "") ||
    !host?.startsWith(`${stage}/`) ||
    !inputs ||
    !/^[a-f0-9]{64}$/u.test(pin ?? "") ||
    !/^[a-f0-9]{40}$/u.test(hostCommit ?? "") ||
    !receiptPath ||
    lstatSync(receiptPath, { throwIfNoEntry: false })
  ) {
    throw new Error(
      "Usage: --stage <lease> --host <lease>/... --host-commit <40 hex> --inputs <dir> --pin <64 hex> --receipt <new file>",
    );
  }
  const gate = path.join(stage, "gate");
  if (realpathSync(stage) !== stage || realpathSync(host) !== host) {
    throw new Error("The host must be a canonical path inside the disposable lease.");
  }
  const token = (await readFile(path.join(gate, "lane-token"), "utf8")).trim();
  const launched = JSON.parse(await readFile(path.join(gate, "lane-identity.json"), "utf8"));
  assertLiveLane({ host, inputs, pin, token, launched });
  const stateDb = path.join(stage, "home/state/state/openclaw.sqlite");
  const receipt = {
    kind: "candidate-tool-rerun-proof",
    startedAt: new Date().toISOString(),
    model: MODEL,
    identity: laneIdentity({ host, hostCommit, inputs, pin }),
    gate1: {},
    gate2: {},
    cleanup: [],
    failures: [],
  };
  const { createCandidateLaneClient } = await loadPackagedLaneClient(host);
  const timedFetch = (input, init = {}) => {
    const url = new URL(input);
    const body =
      url.origin === new URL(BASE).origin &&
      init.method === "POST" &&
      init.body &&
      /^\/api\/protected\/v1\/chats\/[^/]+\/turns$/u.test(url.pathname)
        ? JSON.stringify({ ...JSON.parse(init.body), account: "server" })
        : init.body;
    return fetch(input, { ...init, body, signal: init.signal ?? AbortSignal.timeout(15 * 60_000) });
  };
  const client = createCandidateLaneClient({
    base: BASE,
    origin: ORIGIN,
    token,
    fetch: timedFetch,
  });
  let profile = await client.signIn();
  const raw = async (route, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("Origin", ORIGIN);
    headers.set("X-Grogu-Profile", profile);
    if (init.body) {
      headers.set("Content-Type", "application/json");
    }
    const response = await timedFetch(`${BASE}${route}`, { ...init, headers, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error(
        `${init.method ?? "GET"} ${route.split("?")[0]} -> HTTP ${response.status}`,
      );
      error.status = response.status;
      throw error;
    }
    return await response.json();
  };
  const readTopic = async (id) => {
    try {
      return (await raw(`/research/topics/${id}?lane=member`)).topic;
    } catch (error) {
      if (error.status === 404) {
        return undefined;
      }
      throw error;
    }
  };
  const matchingTopics = async (title) => {
    const matches = [];
    const seen = new Set();
    let cursor;
    do {
      const params = new URLSearchParams({ limit: "50" });
      if (cursor) {
        params.set("cursor", cursor);
      }
      const { topics, nextCursor } = await raw(`/research/topics?${params}`);
      matches.push(...topics.filter((topic) => topic.title === title));
      cursor = nextCursor;
      if (cursor && (seen.has(cursor) || seen.size >= 20)) {
        throw new Error(
          "Could not verify fixture topic uniqueness from the bounded topic listing.",
        );
      }
      if (cursor) {
        seen.add(cursor);
      }
    } while (cursor);
    return matches;
  };
  const settledRun = async (automationId, runId, deadlineMs) => {
    while (Date.now() < deadlineMs) {
      const history = await client.automationRunHistory(automationId);
      const run = history.find(({ id }) => id === runId);
      if (run && ["succeeded", "failed", "skipped"].includes(run.status)) {
        return { run, history };
      }
      await sleep(5_000);
    }
    throw new Error(`Automation run ${runId} did not settle.`);
  };
  const owned = { chats: [], mainTail: undefined, automations: [], topics: [] };
  const settleArms = async (arms, callback) => {
    const outcomes = await Promise.allSettled(arms.map(callback));
    const errors = outcomes
      .filter(({ status }) => status === "rejected")
      .map(({ reason }) => reason);
    if (errors.length) {
      throw new Error(errors.map((error) => String(error)).join("; "));
    }
  };
  const surfaces = {};
  const bounded = (value, limit) =>
    typeof value === "string"
      ? value
          .replace(/\b(?:Bearer\s+\S+|(?:gh[pousr]_|github_pat_)\w+)\b/gu, "[redacted]")
          .slice(0, limit)
      : undefined;
  const captureReply = (surface, reply) => {
    surface.reply = bounded(reply.text, 2048) ?? surface.reply;
    surface.publicToolErrors = (reply.activity ?? [])
      .filter(({ status }) => status === "failed")
      .slice(0, 32)
      .map(({ tool, label, detail }) => ({
        tool,
        label: bounded(label, 200),
        reason: detail?.reason,
        httpStatus: detail?.httpStatus,
      }));
  };
  const saveDiagnostics = async () => {
    const output = await readFile(path.join(gate, "host-timing.log"), "utf8");
    const byId = new Map(Object.values(surfaces).map((surface) => [surface.id, surface]));
    for (const line of output.split("\n")) {
      const match = /^\d+ \[protected-turn-timing\] (.+)$/u.exec(line);
      if (!match) {
        continue;
      }
      const timing = JSON.parse(match[1]);
      const surface = byId.get(timing.requestId) ?? byId.get(timing.evidenceRunId);
      if (!surface) {
        continue;
      }
      (surface.attempts ??= []).push({
        outcome: timing.outcome,
        finishReason: bounded(timing.finishReason, 80) ?? null,
        offeredTools:
          timing.sdkToolExposure?.map(({ phase, tools }) => ({
            phase,
            tools: tools?.map(({ name, deferLoading }) => ({ name, deferLoading })) ?? null,
          })) ?? null,
        sdkFailure: bounded(timing.sdkFailure?.message, 240),
      });
    }
    await writeFile(
      path.join(gate, "tool-surface-diagnostics.json"),
      `${JSON.stringify({ surfaces }, null, 2)}\n`,
      {
        mode: 0o600,
        flag: "wx",
      },
    );
  };

  try {
    if (!gate2Only) {
      // Gate 1: chat surfaces.
      const surfaceTurn = async (surface, chatId) => {
        const nonce = randomUUID().slice(0, 8);
        const requestId = randomUUID();
        const witness = (surfaces[surface] = { id: requestId, chatId });
        const turn = await client.turn(chatId, gateOnePrompt(nonce), MODEL.id, requestId);
        witness.reply = bounded(turn.text, 2048);
        witness.outcome = turn.outcome;
        if (turn.outcome === "incomplete") {
          throw new Error(`${surface} Send did not settle.`);
        }
        const trace = await client.runEvidence(requestId, {
          deadlineMs: Date.now() + 60_000,
          expectedOutcome: "completed",
        });
        const coverage = toolCoverage(trace);
        const { messages } = await client.chat(chatId);
        const userIndex = messages.findIndex(
          (message) => message.role === "user" && message.requestId === requestId,
        );
        if (userIndex >= 0 && messages[userIndex + 1]?.role === "assistant") {
          captureReply(witness, messages[userIndex + 1]);
        }
        receipt.gate1[surface] = { requestId, outcome: turn.outcome, ...coverage };
        return requestId;
      };
      if (!mainOnly) {
        const regular = await client.newChat("Candidate tool proof");
        owned.chats.push(regular);
        await surfaceTurn("regular", regular);
        const side = await client.newSideChat(regular);
        await surfaceTurn("side", side);
      }

      const main = await client.mainChat();
      const before = await client.chat(main);
      if (before.messages.length !== 0) {
        throw new Error("Proof requires a fresh disposable Main chat.");
      }
      owned.mainTail = {
        main,
        prefix: JSON.stringify(before.messages),
        count: before.messages.length,
      };
      const mainRequest = await surfaceTurn("main", main);
      const current = await client.chat(main);
      const [user, reply, ...extra] = current.messages.slice(owned.mainTail.count);
      if (
        JSON.stringify(current.messages.slice(0, owned.mainTail.count)) !== owned.mainTail.prefix ||
        user?.role !== "user" ||
        user.requestId !== mainRequest ||
        reply?.role !== "assistant" ||
        extra.length
      ) {
        throw new Error("The Main tail does not match the proof turn; reconcile it by hand.");
      }
      await client.deleteTail(main, current.version, user.id, reply.id);
      owned.mainTail = undefined;
      if (mainOnly) {
        receipt.gate2 = { status: "skipped", reason: "Independent fresh Main repetition" };
        return;
      }

      const toolAutomation = await client.createAutomation({
        name: `Candidate tool proof ${randomUUID().slice(0, 8)}`,
        agentId: "grogu",
        instructions: gateOnePrompt(randomUUID().slice(0, 8)),
        whenToNotify: "Never",
        model: MODEL,
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 1_800_000 },
      });
      owned.automations.push(toolAutomation.id);
      const toolRunId = await client.runAutomation(toolAutomation);
      surfaces.automation = { id: toolRunId };
      const toolRun = await settledRun(toolAutomation.id, toolRunId, Date.now() + 15 * 60_000);
      if (toolRun.run.runChatId) {
        const { messages } = await client.chat(toolRun.run.runChatId);
        const automationReply = messages.findLast(({ role }) => role === "assistant");
        if (automationReply) {
          captureReply(surfaces.automation, automationReply);
        }
      }
      const toolTrace = await client.runEvidence(toolRunId, {
        deadlineMs: Date.now() + 60_000,
        expectedOutcome: "completed",
      });
      receipt.gate1.automation = {
        runId: toolRunId,
        status: toolRun.run.status,
        ...toolCoverage(toolTrace),
      };
    }

    // Gate 2: release-style host restart during a member automation run.
    const arms = [];
    for (const enabled of [true, false]) {
      const nonce = randomUUID().slice(0, 8);
      const topicId = `candidate-rerun-${nonce}`;
      const title = `Candidate rerun proof ${nonce}`;
      const marker = `RERUN-${nonce}`;
      owned.topics.push(topicId);
      let automation = await client.createAutomation({
        name: title,
        agentId: "grogu",
        instructions: gateTwoInstructions(topicId, title, marker),
        whenToNotify: "Always",
        model: MODEL,
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 1_800_000 },
      });
      owned.automations.push(automation.id);
      if (enabled) {
        ({ automation } = await raw(`/automations/${automation.id}`, {
          method: "PATCH",
          headers: { "If-Match": automation.version },
          body: JSON.stringify({ enabled: true }),
        }));
      }
      if (automation.enabled !== enabled) {
        throw new Error("Fixture automation enablement mismatch.");
      }
      arms.push({ enabled, topicId, title, marker, automation });
    }
    receipt.gate2.arms = arms.map(({ enabled, topicId, marker, automation }) => ({
      enabled,
      topicId,
      marker,
      automationId: automation.id,
    }));
    await settleArms(arms, async (arm, index) => {
      arm.firstRunId = await client.runAutomation(arm.automation);
      receipt.gate2.arms[index].firstRunId = arm.firstRunId;
      for (const deadline = Date.now() + 10 * 60_000; !arm.topicBefore; await sleep(2_000)) {
        if (Date.now() > deadline) {
          throw new Error(`Arm ${index + 1} never wrote its topic.`);
        }
        arm.topicBefore = await readTopic(arm.topicId);
        if (arm.topicBefore) {
          arm.topicObservedAtMs = Date.now();
        }
      }
      if (String(arm.topicBefore.revision) !== "1") {
        throw new Error(`Arm ${index + 1} did not create its topic at revision 1.`);
      }
      receipt.gate2.arms[index].topicRevisionBeforeRestart = arm.topicBefore.revision;
    });
    await sleep(30_000);
    for (const { automation, firstRunId } of arms) {
      const midRun = (await client.automationRunHistory(automation.id)).find(
        ({ id }) => id === firstRunId,
      );
      if (midRun?.status !== "running") {
        throw new Error(`First run ${firstRunId} was not running before the restart.`);
      }
    }
    const restartedFile = path.join(gate, "host-restarted");
    const readGeneration = () => {
      try {
        return JSON.parse(readFileSync(restartedFile, "utf8")).generation;
      } catch (error) {
        if (error.code === "ENOENT") {
          return 0;
        }
        throw error;
      }
    };
    const generation = readGeneration();
    await writeFile(path.join(gate, "restart-host"), arms[0].firstRunId, {
      flag: "wx",
      mode: 0o600,
    });
    for (const deadline = Date.now() + 8 * 60_000; readGeneration() !== generation + 1;) {
      if (Date.now() > deadline) {
        throw new Error("The warm lane did not restart its host.");
      }
      await sleep(1_000);
    }
    receipt.gate2.restart = JSON.parse(readFileSync(restartedFile, "utf8"));
    profile = await client.signIn();
    const mainId = await client.mainChat();
    await settleArms(
      arms,
      async (
        {
          automation: rerunAutomation,
          enabled,
          marker,
          title,
          topicBefore,
          topicObservedAtMs,
          firstRunId,
        },
        index,
      ) => {
        await settledRun(rerunAutomation.id, firstRunId, Date.now() + 5 * 60_000);
        let rerunId;
        for (const deadline = Date.now() + 15 * 60_000; !rerunId; await sleep(5_000)) {
          if (Date.now() > deadline) {
            throw new Error("No rerun of the interrupted automation run settled.");
          }
          rerunId = (await client.automationRunHistory(rerunAutomation.id)).find(
            ({ id, status }) => id !== firstRunId && ["succeeded", "failed"].includes(status),
          )?.id;
        }
        const armReceipt = receipt.gate2.arms[index];
        armReceipt.rerunId = rerunId;
        // A second rerun would start right after this one; the next scheduled slot is 30 minutes out.
        await sleep(RERUN_SETTLE_MS);
        const history = await client.automationRunHistory(rerunAutomation.id);
        const firstTrace = await client.runEvidence(firstRunId, {
          deadlineMs: Date.now() + 60_000,
        });
        const rerunTrace = await client.runEvidence(rerunId, {
          deadlineMs: Date.now() + 60_000,
          expectedOutcome: "completed",
        });
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(stateDb, { readOnly: true });
        let usageRunIds;
        const feedback = {};
        try {
          usageRunIds = db
            .prepare(
              "SELECT run_id FROM protected_usage_runs WHERE run_id IN (?, ?) OR run_id LIKE ? OR run_id LIKE ? ORDER BY run_id",
            )
            .all(firstRunId, rerunId, `${firstRunId}:%`, `${rerunId}:%`)
            .map(({ run_id }) => run_id);
          for (const row of db
            .prepare(
              "SELECT id, status, error_code FROM protected_feedback_runs WHERE id IN (?, ?)",
            )
            .all(firstRunId, rerunId)) {
            feedback[row.id] = { status: row.status, errorCode: row.error_code };
          }
        } finally {
          db.close();
        }
        const inbox = (await raw("/automations/inbox")).entries.filter(
          (entry) =>
            entry.automationId === rerunAutomation.id ||
            [firstRunId, rerunId].includes(entry.runId),
        );
        const { messages: mainMessages } = await client.chat(mainId);
        const mainPosts = mainMessages
          .filter(
            ({ role, text, automationAlert }) =>
              role === "assistant" &&
              (automationAlert?.automationId === rerunAutomation.id ||
                automationAlert?.runId === firstRunId ||
                automationAlert?.runId === rerunId ||
                text?.includes(marker)),
          )
          .map(({ id, text, automationAlert }) => ({
            id,
            text,
            automationId: automationAlert?.automationId,
            runId: automationAlert?.runId,
            resultId: automationAlert?.resultId,
          }));
        for (const post of inbox) {
          post.inboxPreview = post.text;
          delete post.text;
          if (post.main?.chatId !== mainId) {
            continue;
          }
          post.text = mainMessages.find(
            ({ id, role }) => id === post.main.messageId && role === "assistant",
          )?.text;
        }
        const runChatId = history.find(({ id }) => id === rerunId)?.runChatId;
        const rerunAssistant = runChatId
          ? (await client.chat(runChatId)).messages.findLast(({ role }) => role === "assistant")
              ?.text
          : undefined;
        const enabledAfter = (await raw(`/automations/${rerunAutomation.id}`)).automation.enabled;
        const topicsAfter = await matchingTopics(title);
        const failures = rerunFailures({
          firstRunId,
          automationId: rerunAutomation.id,
          marker,
          enabled,
          enabledAfter,
          topicBefore,
          topicObservedAtMs,
          topicsAfter,
          history,
          inbox,
          mainPosts,
          usageRunIds,
          feedback,
          firstTrace,
          rerunTrace,
        });
        const summarizeTrace = (trace) => ({
          outcome: trace.run?.outcome,
          timings: trace.events
            ?.filter(({ type }) => type === "turn.timing")
            .map(({ atMs, facts }) => ({
              atMs,
              ending: facts.ending,
              reason: facts.interruption_reason,
            })),
          calls: trace.events
            ?.filter(({ type }) => type === "tool.call")
            .map(({ facts, atMs, reason, httpStatus }) => ({
              tool: facts.tool,
              status: facts.status,
              startedAtMs: atMs,
              finishedAtMs: Number.isFinite(facts.duration_ms) ? atMs + facts.duration_ms : null,
              reason,
              httpStatus,
              researchFailureCode: facts.research_failure_code,
              argumentCode: facts.argument_code,
              argumentField: facts.argument_field,
            })),
        });
        Object.assign(armReceipt, {
          enabledAfter,
          topicsAfter: topicsAfter.map(({ id, title: topicTitle, revision }) => ({
            id,
            title: topicTitle,
            revision,
          })),
          rerunAssistant,
          mainPosts,
          runs: history.map(
            ({
              id,
              trigger,
              status,
              errorCode,
              runChatId: historyChatId,
              queuedAtMs,
              finishedAtMs,
              diagnostics,
            }) => ({
              id,
              trigger,
              status,
              errorCode,
              runChatId: historyChatId,
              queuedAtMs,
              finishedAtMs,
              issue: diagnostics?.issue && {
                reason: diagnostics.issue.reason,
                summary: diagnostics.issue.summary,
              },
            }),
          ),
          usageRunIds,
          feedback,
          posts: inbox
            .filter(
              (entry) =>
                entry.automationId === rerunAutomation.id ||
                [firstRunId, rerunId].includes(entry.runId),
            )
            .map(({ runId, resultId, inboxPreview, text, main: mainPost }) => ({
              runId,
              resultId,
              inboxPreview,
              text,
              main: mainPost,
            })),
          firstTrace: summarizeTrace(firstTrace),
          rerunTrace: summarizeTrace(rerunTrace),
          failures,
        });
      },
    );
    receipt.gate2.failures = receipt.gate2.arms.flatMap(({ enabled, failures }) =>
      failures.map((failure) => `${enabled ? "enabled" : "paused"}: ${failure}`),
    );
  } catch (error) {
    receipt.failures.push(`aborted: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    const step = async (name, run) => {
      try {
        await run();
        receipt.cleanup.push({ name, ok: true });
      } catch (error) {
        receipt.cleanup.push({ name, ok: false, error: String(error?.message ?? error) });
      }
    };
    await step("restart-request", () =>
      unlink(path.join(gate, "restart-host")).catch((error) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
      }),
    );
    if (owned.mainTail) {
      // Remove only an exact proof pair; anything else stays for manual reconciliation.
      await step("main-tail", async () => {
        const chat = await client.chat(owned.mainTail.main);
        const [user, reply, ...extra] = chat.messages.slice(owned.mainTail.count);
        if (
          user &&
          JSON.stringify(chat.messages.slice(0, owned.mainTail.count)) === owned.mainTail.prefix
        ) {
          if (user.role !== "user" || reply?.role !== "assistant" || extra.length) {
            throw new Error("Main tail is not one proof pair.");
          }
          await client.deleteTail(owned.mainTail.main, chat.version, user.id, reply.id);
        }
      });
    }
    for (const id of owned.chats) {
      await step(`chat ${id}`, () => client.deleteChat(id));
    }
    for (const id of owned.automations) {
      await step(`automation ${id}`, () => client.deleteAutomation(id));
    }
    for (const id of owned.topics) {
      await step(`topic ${id}`, async () => {
        const topic = await readTopic(id);
        if (topic && topic.status !== "closed") {
          await raw(`/research/topics/${id}/close`, {
            method: "POST",
            body: JSON.stringify({
              requestId: randomUUID(),
              expectedRevision: topic.revision,
              lane: "member",
              confirm: true,
            }),
          });
        }
      });
    }
    try {
      await saveDiagnostics();
    } catch (error) {
      receipt.failures.push(`diagnostics: ${bounded(error?.message, 240)}`);
    }
    for (const [surface, result] of Object.entries(receipt.gate1)) {
      receipt.failures.push(...result.failures.map((failure) => `gate1 ${surface}: ${failure}`));
    }
    for (const surface of gate2Only
      ? []
      : mainOnly
        ? ["main"]
        : ["regular", "side", "main", "automation"]) {
      if (!receipt.gate1[surface]) {
        receipt.failures.push(`gate1 ${surface}: not run`);
      }
    }
    if (!receipt.gate2.failures && receipt.gate2.status !== "skipped") {
      receipt.failures.push("gate2: not run");
    }
    receipt.failures.push(...(receipt.gate2.failures ?? []).map((failure) => `gate2: ${failure}`));
    receipt.failures.push(
      ...receipt.cleanup
        .filter(({ ok }) => !ok)
        .map(({ name, error }) => `cleanup ${name}: ${error}`),
    );
    receipt.passed = receipt.failures.length === 0;
    receipt.finishedAt = new Date().toISOString();
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    process.stdout.write(
      `${JSON.stringify({ passed: receipt.passed, failures: receipt.failures })}\n`,
    );
    if (!receipt.passed) {
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runProof();
}
