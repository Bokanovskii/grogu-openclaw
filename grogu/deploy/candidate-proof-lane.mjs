#!/usr/bin/env node
// Candidate proof lane: boots an exact candidate host and guest on Grogubot beside production,
// with disposable state and the owner's real accounts, then proves real requests. See
// grogu/protected/README.md#candidate-proof-lane. Run as groguProtected; prints one JSON receipt.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage =
  "Usage: candidate-proof-lane.mjs --host /reviewed/host --inputs /reviewed/inputs --pin SHA256 " +
  "[--production-home /Users/groguProtected] [--port 19889] [--samples 6]";
const { values } = parseArgs({
  options: {
    host: { type: "string" },
    inputs: { type: "string" },
    pin: { type: "string" },
    "production-home": { type: "string", default: "/Users/groguProtected" },
    port: { type: "string", default: "19889" },
    samples: { type: "string", default: "6" },
    model: { type: "string", default: "gpt-6-luna" },
  },
});
const port = Number(values.port);
const samples = Number(values.samples);
if (
  !values.host ||
  !path.isAbsolute(values.host) ||
  !values.inputs ||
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
const token = `alcove_loopback_owner_${randomBytes(32).toString("base64url")}`;
const digest = createHash("sha256").update(`alcove-loopback-owner-v1\0${token}`).digest("hex");
const origin = "https://chat.bokanovski.com";
const base = `http://127.0.0.1:${port}/api/protected/v1`;
const capabilities = [
  "activity-details-v1",
  "activity-timing-v1",
  "automation-conversations-v1",
  "automation-delete-run-chats-v1",
  "automation-results-v1",
  "automation-runs-v1",
  "side-chats-v1",
].join(",");
const receipt = { startedAt: new Date().toISOString(), port, checks: {}, latency: {} };
const children = [];
const tails = new Map();

const redact = (text) => text.replaceAll(token, "[redacted]");

function track(name, child) {
  tails.set(name, "");
  const keep = (chunk) => tails.set(name, (tails.get(name) + chunk).slice(-8192));
  child.stdout?.setEncoding("utf8").on("data", keep);
  child.stderr?.setEncoding("utf8").on("data", keep);
  children.push({ name, child, exited: once(child, "exit").then(([code]) => code) });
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

let profile;
async function api(route, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Origin", origin);
  headers.set("X-Alcove-Capabilities", capabilities);
  if (profile) {
    headers.set("X-Grogu-Profile", profile);
  }
  if (init.body) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(`${base}${route}`, { ...init, headers, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${init.method ?? "GET"} ${route.split("?")[0]} -> HTTP ${response.status}`);
  }
  return response.status === 204 ? undefined : response;
}
const json = async (route, init) => await (await api(route, init))?.json();
const post = (body) => ({ method: "POST", body: JSON.stringify(body) });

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
      profile = (await json("/me")).user.id;
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error("The candidate host did not answer /me.");
}

async function turn(chatId, text, model = values.model) {
  const started = performance.now();
  const response = await api(`/chats/${chatId}/turns`, {
    ...post({ provider: "github-copilot", model, text, timeZone: "America/Los_Angeles" }),
  });
  const result = { firstDeltaMs: undefined, tools: [], text: "", outcome: "incomplete" };
  let buffered = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffered += chunk;
    let index;
    while ((index = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, index).trim();
      buffered = buffered.slice(index + 1);
      if (!line) {
        continue;
      }
      const event = JSON.parse(line);
      if (event.type === "delta") {
        result.firstDeltaMs ??= Math.round(performance.now() - started);
        result.text += event.text;
      } else if (event.type === "activity" && event.status !== "running") {
        result.tools.push({ kind: event.kind, tool: event.tool, status: event.status });
      } else if (event.type === "done" || event.type === "error") {
        result.outcome = event.type === "done" ? "done" : `error:${event.code ?? "unknown"}`;
      }
    }
  }
  return result;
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

async function newChat(title) {
  return (await json("/chats", post({ title }))).chat.id;
}

async function checks() {
  const regular = await newChat("Candidate lane: regular");
  receipt.checks.regular = baseToolsProof(await turn(regular, searchPrompt));
  const side = (
    await json(`/chats/${regular}/side`, post({ requestId: randomUUID(), title: "Side" }))
  ).chat.id;
  receipt.checks.side = baseToolsProof(await turn(side, searchPrompt));
  const main = (await json("/conversations/main")).chatId;
  receipt.checks.main = baseToolsProof(await turn(main, searchPrompt));
  await api(`/chats/${side}`, { method: "DELETE" });
  await api(`/chats/${regular}`, { method: "DELETE" });

  const { automation } = await json(
    "/automations",
    post({
      name: "Candidate lane search",
      instructions: `${searchPrompt} Save that as the result.`,
      whenToNotify: "Never notify.",
      model: { provider: "github-copilot", id: values.model },
      contextAccess: "isolated",
      schedule: { kind: "every", everyMs: 7 * 24 * 60 * 60_000 },
    }),
  );
  try {
    const { runId } = await json(`/automations/${automation.id}/run`, {
      method: "POST",
      headers: { "If-Match": automation.version },
    });
    const deadline = Date.now() + 10 * 60_000;
    let finished;
    while (!finished && Date.now() < deadline) {
      await sleep(5000);
      finished = (await json(`/automations/${automation.id}/runs`)).runs.find(
        (entry) => entry.runId === runId,
      );
    }
    const runChat = (await json("/chats")).chats.find(
      (chat) => chat.automationRun?.automationId === automation.id,
    );
    const messages = runChat ? (await json(`/chats/${runChat.id}`)).chat.messages : [];
    const proof = baseToolsProof({
      outcome: finished?.text.trim() ? "done" : "incomplete",
      tools: messages.flatMap((message) => message.activity ?? []),
    });
    receipt.checks.automation = {
      ...proof,
      runChatFound: Boolean(runChat),
      hasSourceUrl: /https?:\/\//u.test(finished?.text ?? ""),
      passed: proof.passed && /https?:\/\//u.test(finished.text),
    };
  } finally {
    await api(`/automations/${automation.id}?deleteRunChats=true`, { method: "DELETE" });
  }

  for (const model of ["gpt-6-luna", "claude-haiku-5.5"]) {
    const latencies = [];
    for (let index = 0; index < samples; index += 1) {
      const chat = await newChat(`Candidate lane latency ${index + 1}`);
      try {
        const result = await turn(chat, "Reply with exactly: ok", model);
        if (result.outcome !== "done" || result.firstDeltaMs === undefined) {
          throw new Error(`${model} latency sample ${index + 1} ended ${result.outcome}`);
        }
        latencies.push(result.firstDeltaMs);
      } finally {
        await api(`/chats/${chat}`, { method: "DELETE" });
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
  const keepStage = worker !== undefined && (worker.code !== 0 || !receipt.worker?.diskRemoved);
  await rm(home, { recursive: true, force: true });
  receipt.stateRemoved = true;
  if (keepStage) {
    receipt.stageRetained = stage;
  } else {
    await rm(stage, { recursive: true, force: true });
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
