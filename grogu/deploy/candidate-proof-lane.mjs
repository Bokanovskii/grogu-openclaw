#!/usr/bin/env node
// The same-host real-account proof is suspended; the worker refuses to boot on
// a host with a protected installation. See grogu/protected/README.md#candidate-proof-lane.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openCandidateProofEvidence } from "./candidate-proof-evidence.mjs";
import { createCandidateLaneClient } from "./candidate-proof-lane-client.mjs";

const usage =
  "Usage: candidate-proof-lane.mjs --host /reviewed/host --inputs /reviewed/inputs --pin SHA256 " +
  "--evidence /private/new-receipt.jsonl " +
  "[--production-home /Users/groguProtected] [--port 19889] [--samples 6] " +
  "[--gmail-query 'in:inbox newer_than:30d']";
const { values } = parseArgs({
  options: {
    host: { type: "string" },
    inputs: { type: "string" },
    pin: { type: "string" },
    evidence: { type: "string" },
    "production-home": { type: "string", default: "/Users/groguProtected" },
    port: { type: "string", default: "19889" },
    samples: { type: "string", default: "6" },
    model: { type: "string", default: "gpt-6-luna" },
    "gmail-query": { type: "string", default: "in:inbox newer_than:30d" },
  },
});
const port = Number(values.port);
const samples = Number(values.samples);
if (
  !values.host ||
  !path.isAbsolute(values.host) ||
  !values.inputs ||
  !values.evidence ||
  !path.isAbsolute(values.evidence) ||
  !/^[a-f0-9]{64}$/u.test(values.pin ?? "") ||
  !Number.isInteger(port) ||
  !Number.isInteger(samples) ||
  samples < 1 ||
  process.getuid?.() === 0
) {
  process.stderr.write(`${usage}\nRun as the protected service user, not root.\n`);
  process.exit(64);
}

const host = values.host;
const productionHome = values["production-home"];
const qualification = spawnSync(
  "/usr/bin/python3",
  [
    "-B",
    "-I",
    fileURLToPath(new URL("./member-worker-retained-proof.py", import.meta.url)),
    "--check-host",
  ],
  { stdio: "inherit" },
);
if (qualification.status !== 0) {
  process.stderr.write(
    `Candidate host admission failed${qualification.error ? `: ${qualification.error.message}` : "."}\n`,
  );
  process.exit(1);
}
const token = `alcove_loopback_owner_${randomBytes(32).toString("base64url")}`;
const digest = createHash("sha256").update(`alcove-loopback-owner-v1\0${token}`).digest("hex");
const origin = "https://chat.bokanovski.com";
const base = `http://127.0.0.1:${port}/api/protected/v1`;
const client = createCandidateLaneClient({ base, origin, token });
const receipt = { startedAt: new Date().toISOString(), port, checks: {}, latency: {} };
const evidence = await openCandidateProofEvidence(values.evidence);
let evidenceFailed = false;
async function retainRun(requestId, terminal) {
  try {
    const detail = await client.runEvidence(requestId);
    await evidence.record({ kind: "run", ...detail });
    if (terminal && detail.telemetry === "unavailable") {
      throw new Error("Terminal candidate telemetry is unavailable.");
    }
  } catch (error) {
    evidenceFailed = true;
    throw error;
  }
}
const children = [];
const tails = new Map();

const secrets = [token];
const redact = (value) =>
  secrets.reduce((redacted, secret) => redacted.replaceAll(secret, "[redacted]"), value);

function track(name, child) {
  tails.set(name, "");
  const keep = (chunk) => tails.set(name, (tails.get(name) + chunk).slice(-8192));
  child.stdout?.setEncoding("utf8").on("data", keep);
  child.stderr?.setEncoding("utf8").on("data", keep);
  children.push({
    name,
    child,
    exited: once(child, name === "worker" ? "close" : "exit").then(([code]) => code),
  });
  return child;
}

async function runStep(name, command, args, options) {
  track(name, spawn(command, args, options));
  const code = await children.at(-1).exited;
  if (code !== 0) {
    throw new Error(`${name} exited ${code}`);
  }
}

async function privateDir(parent, prefix) {
  return await mkdtemp(path.join(await realpath(parent), prefix));
}

const tmp = os.tmpdir();
const home = await privateDir(tmp, "alcove-candidate-home-");
const stage = await privateDir(tmp, "alcove-candidate-stage-");
const env = {
  HOME: home,
  PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
  OPENCLAW_STATE_DIR: path.join(home, "state"),
  OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
  OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets", "storage-key"),
};
const maintain = (...args) =>
  runStep(
    args[0],
    process.execPath,
    ["--import", path.join(host, "scripts/tsx.mjs"), "grogu/protected/maintain.ts", ...args],
    { cwd: host, env, stdio: ["ignore", "pipe", "pipe"] },
  );

async function prepareHome() {
  for (const dir of ["config", "state", "secrets"]) {
    await mkdir(path.join(home, dir), { mode: 0o700 });
  }
  await writeFile(env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE, randomBytes(32), { mode: 0o600 });
  const production = JSON.parse(
    await readFile(path.join(productionHome, "config", "protected.json"), "utf8"),
  );
  const deploy = path.join(home, "deploy.json");
  const { accessIssuer, accessAudience } = production;
  await writeFile(deploy, JSON.stringify({ origin, accessIssuer, accessAudience, port: 19789 }), {
    mode: 0o600,
  });
  await maintain("init", "--deploy-json", deploy);
  const configPath = path.join(home, "config", "protected.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const copied = [
    "ownerCopilotAllChats",
    "ownerCopilotScheduled",
    "browser",
    "privateConnectorCopilotOrigin",
    "ownerCopilotDelegationPrivateRepository",
  ];
  await rm(configPath);
  await writeFile(
    configPath,
    `${JSON.stringify(
      {
        ...config,
        ...Object.fromEntries(
          copied.filter((key) => key in production).map((k) => [k, production[k]]),
        ),
        allowedSubjects: [production.ownerSubject],
        ownerSubject: production.ownerSubject,
        ownerCopilotDelegationCredentialFile: production.ownerCopilotDelegationCredentialFile,
        memberScripts: true,
        loopbackOwnerDigest: digest,
        memberWorkerEndpoint: path.join(stage, "control.sock"),
        candidatePort: port,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  await maintain("provision-storage-key");
}

function waitForLine(child, pattern, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${pattern}`)),
      timeoutMs,
    );
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      const line = buffered.split("\n").find((entry) => pattern.test(entry));
      if (line) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`exited ${code} before ${pattern}`));
    });
  });
}

async function startHost() {
  const sparky = (
    await readFile(path.join(productionHome, "secrets", "sparky-key"), "utf8")
  ).trim();
  track(
    "host",
    spawn(
      process.execPath,
      [
        "--import",
        path.join(host, "scripts/tsx.mjs"),
        path.join(host, "grogu/protected/main.ts"),
        path.join(home, "config", "protected.json"),
      ],
      { cwd: host, env: { ...env, SPARKY_API_KEY: sparky }, stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    try {
      await client.signIn();
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error("The candidate host did not answer /me.");
}

async function turn(chatId, text, model = values.model) {
  const requestId = crypto.randomUUID();
  let terminal = false;
  try {
    const result = await client.turn(chatId, text, model, requestId);
    terminal = result.outcome !== "incomplete";
    if (!terminal) {
      throw new Error("Candidate turn did not settle before cleanup.");
    }
    return result;
  } finally {
    evidenceFailed ||= !terminal;
    await retainRun(requestId, terminal);
  }
}

const searchPrompt =
  "Use web_search to find the latest Seattle Kraken news, then use web_fetch on one result. " +
  "Reply in two sentences and include the source URL.";

function baseToolsProof(result) {
  const done = (kind) =>
    result.tools.some((entry) => entry.kind === kind && entry.status === "done");
  return {
    outcome: result.outcome,
    firstDeltaMs: result.firstDeltaMs,
    tools: result.tools,
    webSearch: done("search"),
    webFetch: done("fetch"),
    toolSearchUsed: result.tools.some((entry) => entry.tool === "tool_search_tool"),
    passed:
      result.outcome === "done" &&
      done("search") &&
      done("fetch") &&
      !result.tools.some((entry) => entry.tool === "tool_search_tool"),
  };
}

// Production mints a short-lived access token from the owner's existing Gmail grant over its
// service-user-only control socket. It stays in memory and serves one read through the
// candidate's own Gmail adapter; the refresh token never leaves production.
async function delegatedGmailAccess() {
  const response = await new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath: path.join(productionHome, "config", "runtime-control.sock"),
        path: "/owner-gmail-delegation",
        method: "POST",
        timeout: 60_000,
      },
      resolve,
    );
    request.on("timeout", () => request.destroy(new Error("Gmail delegation timed out.")));
    request.on("error", reject);
    request.end();
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error(`Gmail delegation -> HTTP ${response.statusCode}`);
  }
  return JSON.parse(await readText(response));
}

async function gmailCheck() {
  const grant = await delegatedGmailAccess();
  if (grant.status !== "granted") {
    return { status: grant.status, passed: false };
  }
  secrets.push(grant.accessToken);
  const reader = spawn(
    process.execPath,
    [
      "--import",
      path.join(host, "scripts/tsx.mjs"),
      path.join(host, "grogu/protected/candidate-gmail-read.ts"),
    ],
    { cwd: host, env, stdio: ["pipe", "pipe", "pipe"] },
  );
  const exited = once(reader, "exit");
  const [stdout, stderr] = [readText(reader.stdout), readText(reader.stderr)];
  reader.stdin.end(
    JSON.stringify({ accessToken: grant.accessToken, query: values["gmail-query"] }),
  );
  const [[code], output, errors] = await Promise.all([exited, stdout, stderr]);
  if (code !== 0) {
    return { status: "read-failed", error: redact(errors).slice(-2000), passed: false };
  }
  const { threads } = JSON.parse(output);
  return { status: "read", threads, passed: Number.isInteger(threads) };
}

async function checks() {
  await import(path.join(host, "scripts/tsx.mjs"));
  const { readProtectedInstalledOwnerConnectionsStatus } = await import(
    path.join(host, "grogu/protected/deployment-control.ts")
  );
  const { connections } = await readProtectedInstalledOwnerConnectionsStatus(
    path.join(productionHome, "config", "runtime-control.sock"),
  );
  await evidence.record({
    kind: "installed-owner-connection-status",
    connections: connections.map(({ kind, state }) => ({ kind, state })),
  });
  if (!connections.some(({ kind }) => kind === "gmail")) {
    throw new Error("Installed owner Gmail status was unavailable.");
  }
  if (!connections.some(({ kind }) => kind === "seaglass" || kind === "calendar")) {
    throw new Error("Installed owner Messages and Calendar status were unavailable.");
  }
  const regular = await client.newChat("Candidate lane: regular");
  receipt.checks.regular = baseToolsProof(await turn(regular, searchPrompt));
  const side = await client.newSideChat(regular);
  receipt.checks.side = baseToolsProof(await turn(side, searchPrompt));
  const main = await client.mainChat();
  receipt.checks.main = baseToolsProof(await turn(main, searchPrompt));
  await client.deleteChat(regular);

  const automation = await client.createAutomation({
    name: "Candidate lane search",
    instructions: `${searchPrompt} Save that as the result.`,
    whenToNotify: "Never notify.",
    model: { provider: "github-copilot", id: values.model },
    contextAccess: "isolated",
    schedule: { kind: "every", everyMs: 7 * 24 * 60 * 60_000 },
  });
  let runId;
  let settled;
  try {
    runId = await client.runAutomation(automation);
    const deadline = Date.now() + 10 * 60_000;
    while (!settled && Date.now() < deadline) {
      await sleep(5000);
      settled = (await client.automationRunHistory(automation.id)).find(
        (entry) => entry.id === runId && ["succeeded", "failed", "skipped"].includes(entry.status),
      );
    }
    if (!settled) {
      throw new Error("Candidate automation did not settle before its proof deadline.");
    }
    const finished =
      settled?.status === "succeeded"
        ? (await client.automationRuns(automation.id)).find((entry) => entry.runId === runId)
        : undefined;
    const runChat = (await client.chats()).find(
      (chat) => chat.automationRun?.automationId === automation.id,
    );
    const messages = runChat ? (await client.chat(runChat.id)).messages : [];
    const proof = baseToolsProof({
      outcome: finished?.text.trim() ? "done" : (settled?.status ?? "incomplete"),
      tools: messages.flatMap((message) => message.activity ?? []),
    });
    receipt.checks.automation = {
      ...proof,
      runChatFound: Boolean(runChat),
      hasSourceUrl: /https?:\/\//u.test(finished?.text ?? ""),
      passed: proof.passed && /https?:\/\//u.test(finished.text),
    };
  } finally {
    evidenceFailed ||= !settled;
    if (runId) {
      await retainRun(runId, Boolean(settled));
    }
    if (!evidenceFailed) {
      await client.deleteAutomation(automation.id);
    }
  }

  receipt.checks.gmail = await gmailCheck();

  for (const model of ["gpt-6-luna", "claude-haiku-5.5"]) {
    const latencies = [];
    for (let index = 0; index < samples; index += 1) {
      const chat = await client.newChat(`Candidate lane latency ${index + 1}`);
      try {
        const result = await turn(chat, "Reply with exactly: ok", model);
        if (result.outcome !== "done" || result.firstDeltaMs === undefined) {
          throw new Error(`${model} latency sample ${index + 1} ended ${result.outcome}`);
        }
        latencies.push(result.firstDeltaMs);
      } finally {
        if (!evidenceFailed) {
          await client.deleteChat(chat);
        }
      }
    }
    latencies.sort((a, b) => a - b);
    const at = (q) => latencies[Math.ceil(latencies.length * q) - 1];
    receipt.latency[model] = { samples: latencies.length, p50Ms: at(0.5), p95Ms: at(0.95) };
  }
}

async function stop({ name, child, exited }) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
  }
  const code = await Promise.race([exited, sleep(90_000, "timeout")]);
  return { name, code };
}

let failure;
try {
  await prepareHome();
  const proof = track(
    "worker",
    spawn(
      "/usr/bin/python3",
      [
        "-B",
        "-I",
        path.join(host, "grogu/deploy/member-worker-retained-proof.py"),
        stage,
        values.inputs,
        values.pin,
        "--serve",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  await waitForLine(proof, /"candidateWorker": "ready"/u, 8 * 60_000);
  await startHost();
  await checks();
} catch (error) {
  failure = redact(error instanceof Error ? error.message : String(error));
} finally {
  const stopped = [];
  for (const entry of children.toReversed()) {
    stopped.push(await stop(entry));
  }
  receipt.stopped = stopped;
  const worker = stopped.find((entry) => entry.name === "worker");
  const serveReceipt = tails
    .get("worker")
    ?.split("\n")
    .find((line) => line.includes('"candidateServe"'));
  receipt.worker = serveReceipt ? JSON.parse(serveReceipt) : undefined;
  const keepStage =
    worker !== undefined &&
    (worker.code !== 0 || receipt.worker?.diskRemoved !== true || !receipt.worker.candidateServe);
  if (stopped.some(({ code }) => code === "timeout")) {
    evidenceFailed = true;
    failure ??= "Candidate process shutdown was not confirmed.";
  }
  if (keepStage) {
    failure ??= "Candidate worker did not report a settled clean shutdown.";
  }
  try {
    await evidence.beforeCleanup(
      async () => ({
        kind: "lane",
        failed: Boolean(failure),
        stopped,
        worker: receipt.worker,
      }),
      async () => {
        if (!evidenceFailed) {
          await rm(home, { recursive: true, force: true });
          receipt.stateRemoved = true;
        }
        if (!keepStage && !evidenceFailed) {
          await rm(stage, { recursive: true, force: true });
        }
      },
    );
  } catch {
    evidenceFailed = true;
    failure ??= "Candidate evidence export or cleanup failed.";
  } finally {
    await evidence.close();
  }
  if (!receipt.stateRemoved) {
    receipt.stateRetained = home;
  }
  if (keepStage || evidenceFailed) {
    receipt.stageRetained = stage;
  }
}
const all = Object.values(receipt.checks);
receipt.passed = !failure && all.length === 4 && all.every((check) => check.passed);
if (failure) {
  receipt.failure = failure;
  receipt.logTails = Object.fromEntries([...tails].map(([name, text]) => [name, redact(text)]));
}
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
process.exitCode = receipt.passed ? 0 : 1;
