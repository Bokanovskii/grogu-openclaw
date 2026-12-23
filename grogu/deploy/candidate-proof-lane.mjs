#!/usr/bin/env node
// Real-account release proof through the public origin; never starts a candidate VM.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  alcoveProofFetch,
  readAlcoveOwnerProofHeaders,
  runAlcoveProofTransport,
} from "../../scripts/lib/alcove-proof-transport.mjs";
import { openCandidateProofEvidence } from "./candidate-proof-evidence.mjs";
import {
  createCandidateLaneClient,
  matchesCandidateHealthOutcome,
} from "./candidate-proof-lane-client.mjs";

const origin = "https://chat.bokanovski.com";
const base = `${origin}/api/protected/v1`;
const { values } = parseArgs({
  options: {
    host: { type: "string" },
    evidence: { type: "string" },
    "gmail-query": { type: "string", default: "in:inbox newer_than:30d" },
  },
});
assert(
  /^[a-f0-9]{40}$/u.test(values.host ?? "") && values.evidence,
  "Supply --host with the exact installed release commit and --evidence with a new private path.",
);

function assertServingRelease() {
  const [liveCommit, directory, processDirectory, pid, started] = execFileSync(
    "/usr/bin/ssh",
    [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "User=root",
      "grogubot",
      [
        "set -eu",
        "service=/Users/groguProtected/service",
        "test ! -e /var/run/ai.grogu.protected.release",
        "pid=$(/usr/sbin/lsof -nP -a -iTCP@127.0.0.1:19791 -sTCP:LISTEN -Fp | /usr/bin/sed -n 's/^p//p')",
        'case "$pid" in ""|*[!0-9]*) exit 1 ;; esac',
        'test "$(/bin/ps -p "$pid" -o user= | /usr/bin/xargs)" = groguProtected',
        '/usr/bin/plutil -extract sourceCommit raw "$service/grogu-release.json"',
        '/usr/bin/stat -f "%d:%i" "$service"',
        '/usr/sbin/lsof -nP -a -p "$pid" -d cwd -F Di | /usr/bin/awk \'/^D/{device=substr($0,2)} /^i/{print device ":" substr($0,2)}\'',
        'printf "%s\\n" "$pid"',
        '/bin/ps -p "$pid" -o lstart=',
        "test ! -e /var/run/ai.grogu.protected.release",
      ].join("\n"),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 },
  )
    .trim()
    .split("\n");
  assert(liveCommit === values.host, "The expected release is not installed.");
  assert(
    /^[1-9]\d*$/u.test(pid ?? "") && started,
    "The serving listener identity was unavailable.",
  );
  const [device, inode] = (processDirectory ?? "").split(":");
  assert(
    /^0x[0-9a-f]+$/iu.test(device) &&
      /^\d+$/u.test(inode) &&
      directory === `${BigInt(device)}:${inode}`,
    "The listener is not running from the installed release directory.",
  );
  return { pid, started, directory };
}

const headers = await runAlcoveProofTransport(() => readAlcoveOwnerProofHeaders(origin));
/** @type {typeof fetch} */
const proofFetch = (input, init) => {
  assert(typeof input === "string" && input.startsWith(`${base}/`), "Unexpected proof origin.");
  const requestHeaders = new Headers(init?.headers);
  for (const [name, value] of headers) {
    requestHeaders.set(name, value);
  }
  return alcoveProofFetch(input, {
    ...init,
    headers: requestHeaders,
    redirect: "error",
    cache: "no-store",
    signal: init?.signal ?? AbortSignal.timeout(120_000),
  });
};
/** @type {typeof fetch} */
const ownerFetch = (input, init) => {
  const requestHeaders = new Headers(init?.headers);
  requestHeaders.set("X-Grogu-Owner-Storage", "owner");
  if (ownerProfile) {
    requestHeaders.set("X-Grogu-Profile", ownerProfile);
  }
  return proofFetch(input, { ...init, headers: requestHeaders });
};
async function ownerRequest(route, init) {
  const response = await ownerFetch(`${base}${route}`, init);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Owner proof ${route.split("?")[0]} returned HTTP ${response.status}.`);
  }
  return response;
}

const client = createCandidateLaneClient({ base, origin, fetch: proofFetch });
const ownerEvidence = createCandidateLaneClient({ base, origin, fetch: ownerFetch });
let ownerProfile;
const runtimeIdentity = assertServingRelease();
const evidence = await openCandidateProofEvidence(values.evidence);
const searchPrompt =
  "Use web_search to find a Seattle Kraken news article, then use web_fetch on that article. " +
  "Reply in two sentences with the source URL.";

/** @param {{ deadlineMs?: number; expectedOutcome?: string }} [healthOptions] */
async function recordRun(surface, requestId, result, healthOptions) {
  const expectedOutcome =
    healthOptions?.expectedOutcome ?? (result.outcome === "done" ? "completed" : undefined);
  let health;
  try {
    health = await ownerEvidence.runEvidence(requestId, {
      deadlineMs: healthOptions?.deadlineMs,
      expectedOutcome,
    });
  } catch (error) {
    await evidence.record({ surface, requestId, passed: false, telemetry: "health-read-failed" });
    throw error;
  }
  const tools = result.tools ?? [];
  const recorded =
    !("telemetry" in health) && matchesCandidateHealthOutcome(health.run.outcome, expectedOutcome);
  const passed =
    recorded &&
    result.outcome === "done" &&
    tools.some((tool) => tool.kind === "search" && tool.status === "done") &&
    tools.some((tool) => tool.kind === "fetch" && tool.status === "done") &&
    !tools.some((tool) => tool.tool === "tool_search_tool");
  await evidence.record({ surface, requestId, passed, firstDeltaMs: result.firstDeltaMs, health });
  assert(recorded, "Expected terminal Health evidence was not recorded; keep the proof fixture.");
  return passed;
}

async function proofTurn(surface, requestId, send) {
  try {
    return await send();
  } catch (error) {
    const status =
      error instanceof Error ? / -> HTTP (\d{3})$/u.exec(error.message)?.[1] : undefined;
    await evidence.record({
      surface,
      requestId,
      passed: false,
      refusal: status ? { httpStatus: Number(status) } : { kind: "transport-failed" },
    });
    throw error;
  }
}
async function connectorProof() {
  const { user } = await (await ownerRequest("/me")).json();
  assert(/^[a-f0-9-]{36}$/u.test(user?.id ?? ""), "The owner profile is unavailable.");
  ownerProfile = user.id;
  const { connections } = await (await ownerRequest("/personal-connections/status")).json();
  const statuses = connections
    .filter(({ kind }) => ["gmail", "calendar", "seaglass"].includes(kind))
    .map(({ kind, state }) => ({ kind, state }));
  await evidence.record({ surface: "personal-connections", statuses });
  assert(
    statuses.some(({ kind, state }) => kind === "gmail" && state === "connected") &&
      statuses.some(({ kind }) => kind === "calendar" || kind === "seaglass"),
    "The expected owner connectors were not available.",
  );
  const gmail = await ownerRequest("/personal-connections/gmail-search", {
    method: "POST",
    body: JSON.stringify({ query: values["gmail-query"], limit: 1 }),
  });
  const frame = await runAlcoveProofTransport(() => gmail.json());
  const passed = frame.kind === "result" && Array.isArray(frame.threads);
  await evidence.record({ surface: "gmail", passed });
  assert(passed, "The owner Gmail read did not return a result.");
}

async function chatProof() {
  const firstRequestId = randomUUID();
  const model = "gpt-6-luna";
  let regular;
  await evidence.record({ fixture: "first-turn", requestId: firstRequestId });
  const firstResult = await proofTurn("regular", firstRequestId, () =>
    client.firstTurn(
      {
        requestId: firstRequestId,
        title: "Release proof: disposable",
        provider: "github-copilot",
        model,
        account: "server",
        text: searchPrompt,
        timeZone: "America/Los_Angeles",
      },
      async (chatId) => {
        regular = chatId;
        await evidence.record({ fixture: "chat", chatId, requestId: firstRequestId });
      },
    ),
  );
  const regularPassed = await recordRun("regular", firstRequestId, firstResult);
  assert(
    regular && firstResult.outcome !== "incomplete",
    "First Send did not settle; keep the disposable fixture.",
  );
  const side = await client.newSideChat(regular);
  const sideRequestId = randomUUID();
  const sideResult = await proofTurn("side", sideRequestId, () =>
    client.turn(side, searchPrompt, model, sideRequestId),
  );
  let passed = (await recordRun("side", sideRequestId, sideResult)) && regularPassed;
  assert(sideResult.outcome !== "incomplete", "Send did not settle; keep the disposable fixture.");
  await client.deleteChat(regular);
  await assert.rejects(client.chat(regular), /HTTP 404/u);
  await assert.rejects(client.chat(side), /HTTP 404/u);
  const main = await client.mainChat();
  const before = await client.chat(main);
  assert(before.main, "Proof Main identity was not confirmed.");
  const requestId = randomUUID();
  await evidence.record({ fixture: "main-tail", chatId: main, requestId });
  const result = await proofTurn("main", requestId, () =>
    client.turn(main, searchPrompt, model, requestId),
  );
  passed = (await recordRun("main", requestId, result)) && passed;
  assert(
    result.outcome !== "incomplete",
    "Main Send did not settle; keep its tail for reconciliation.",
  );
  const current = await client.chat(main);
  const [user, reply, ...extra] = current.messages.slice(before.messages.length);
  const mainPrefix = JSON.stringify(before.messages);
  assert(
    JSON.stringify(current.messages.slice(0, before.messages.length)) === mainPrefix,
    "The Main prefix changed during the proof.",
  );
  assert(
    current.main &&
      user?.role === "user" &&
      user.requestId === requestId &&
      reply?.role === "assistant" &&
      extra.length === 0,
    "The Main tail does not match the proof turn.",
  );
  await client.deleteTail(main, current.version, user.id, reply.id);
  assert(JSON.stringify((await client.chat(main)).messages) === mainPrefix);
  assert(passed, "One or more chat surfaces did not prove the base web tools.");
}

async function automationProof() {
  const automation = await client.createAutomation({
    name: `Release proof: ${randomUUID()}`,
    agentId: "grogu",
    instructions: searchPrompt,
    whenToNotify: "Never notify.",
    model: { provider: "github-copilot", id: "gpt-6-luna" },
    contextAccess: "isolated",
    schedule: { kind: "every", everyMs: 1_800_000 },
  });
  await evidence.record({ fixture: "automation", automationId: automation.id });
  assert(automation.enabled === false, "The proof automation was not created disabled.");
  const runId = await client.runAutomation(automation);
  await evidence.record({ fixture: "automation-run", automationId: automation.id, runId });
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const run = (await client.automationRunHistory(automation.id)).find(({ id }) => id === runId);
    if (run && ["succeeded", "failed", "skipped"].includes(run.status)) {
      const runChat = (await client.chats()).find(
        ({ automationRun }) => automationRun?.automationId === automation.id,
      );
      const messages = runChat ? (await client.chat(runChat.id)).messages : [];
      const passed = await recordRun(
        "automation",
        runId,
        {
          outcome: run.status === "succeeded" ? "done" : run.status,
          tools: messages.flatMap(({ activity }) => activity ?? []),
        },
        {
          deadlineMs: deadline,
          expectedOutcome: run.status === "succeeded" ? "completed" : run.status,
        },
      );
      await client.deleteAutomation(automation.id);
      if (runChat) {
        await assert.rejects(client.chat(runChat.id), /HTTP 404/u);
      }
      assert(passed, "Automation did not prove the base web tools.");
      return;
    }
    await sleep(5000);
  }
  throw new Error("Automation did not settle; keep the disposable fixture.");
}

try {
  await connectorProof();
  const testProfile = await client.signIn();
  assert(
    /^[a-f0-9-]{36}$/u.test(testProfile ?? "") && testProfile !== ownerProfile,
    "Writable proof requires a separate test profile.",
  );
  await chatProof();
  await automationProof();
  assert.deepEqual(assertServingRelease(), runtimeIdentity, "The serving runtime changed.");
  await evidence.record({ kind: "release", host: values.host, runtimeIdentity, passed: true });
  process.stdout.write("Public real-account release proof passed.\n");
} finally {
  await evidence.close();
}
