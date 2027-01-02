#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, fstatSync, lstatSync, readdirSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createWarmLaneFailureCapture,
  openCandidateProofEvidence,
} from "./candidate-proof-evidence.mjs";
import {
  candidateLoopbackOrigin,
  createCandidateLaneClient,
} from "./candidate-proof-lane-client.mjs";

process.title = "grogu-qualification-warm-lane";
const { values } = parseArgs({
  options: {
    host: { type: "string" },
    inputs: { type: "string" },
    pin: { type: "string" },
    "member-files": { type: "boolean" },
    "ordinary-upload": { type: "boolean" },
  },
});
const stage = process.env.GROGU_STAGE;
const stageInfo = stage && (await lstat(stage));
assert(
  stageInfo &&
    /^(?:\/Users\/groguQualification)\/\.grogu-release-scratch\/grogu-proof-[a-zA-Z0-9_]+$/u.test(
      stage,
    ) &&
    stage === (await realpath(stage)) &&
    stageInfo.isDirectory() &&
    stageInfo.uid === process.getuid() &&
    (stageInfo.mode & 0o777) === 0o700,
  "Start the warm lane in a private groguQualification proof lease.",
);
assert(
  values.host && values.inputs && /^[a-f0-9]{64}$/u.test(values.pin ?? ""),
  "Supply the reviewed --host, --inputs and --pin.",
);
assert(
  values.host.startsWith(`${stage}/`) && values.host === (await realpath(values.host)),
  "The warm host must be inside the qualification lease.",
);

const gate = path.join(stage, "gate");
const home = path.join(stage, "home");
const state = path.join(home, "state");
// The retained launcher shares only <stage>/member-files, which the host opens under state.
const memberFiles = values["member-files"];
const ordinaryUpload = values["ordinary-upload"];
assert(!ordinaryUpload || memberFiles, "--ordinary-upload requires --member-files.");
const vm = memberFiles ? state : path.join(stage, "vm");
const uploadRequestId = memberFiles && !ordinaryUpload ? randomUUID() : undefined;
const uploadTiming = Promise.withResolvers();
const credential = path.join(home, "secrets/copilot-requests-pat");
const config = path.join(home, "config/protected.json");
const tokenFile = path.join(gate, "lane-token");
const identityFile = path.join(gate, "lane-identity.json");
const lease = await lstat(path.join(stage, ".grogu-scratch-lease"), { bigint: true });
const leaseFd = readdirSync("/dev/fd")
  .filter((name) => /^\d+$/u.test(name))
  .map(Number)
  .find((fd) => {
    try {
      const info = fstatSync(fd, { bigint: true });
      return info.dev === lease.dev && info.ino === lease.ino;
    } catch (error) {
      if (error?.code === "EBADF") {
        return false;
      }
      throw error;
    }
  });
assert(leaseFd !== undefined, "The warm lane did not inherit the active scratch lease.");
// Even the baseline host must boot through the current guarded proof driver.
const proofDriver = fileURLToPath(new URL("./member-worker-retained-proof.py", import.meta.url));
const { accessIssuer, accessAudience, ownerSubject, ownerCopilotDelegationPrivateRepository } =
  JSON.parse(await readFile(path.join(stage, "owner-binding.json"), "utf8"));
const credentialInfo = await lstat(credential);
assert(
  credential === (await realpath(credential)) &&
    credentialInfo.isFile() &&
    credentialInfo.uid === stageInfo.uid &&
    credentialInfo.nlink === 1 &&
    (credentialInfo.mode & 0o777) === 0o400,
  "Supply only the read-only Copilot credential in the leased fixture home.",
);
const port = 19889;
const origin = candidateLoopbackOrigin;
const token = `alcove_loopback_owner_${randomBytes(32).toString("base64url")}`;
const loopbackOwnerDigest = createHash("sha256")
  .update(`alcove-loopback-owner-v1\0${token}`)
  .digest("hex");
const controller = new AbortController();
const failureCapture = createWarmLaneFailureCapture();
const client = createCandidateLaneClient({
  base: `http://127.0.0.1:${port}/api/protected/v1`,
  origin,
  token,
  fetch: failureCapture.wrapFetch((input, init) =>
    fetch(input, {
      ...init,
      signal: AbortSignal.any([controller.signal, init?.signal ?? AbortSignal.timeout(3_000)]),
    }),
  ),
});
process.once("SIGINT", () => controller.abort(new Error("Qualification interrupted.")));
process.once("SIGTERM", () => controller.abort(new Error("Qualification interrupted.")));
const env = {
  HOME: home,
  GROGU_STAGE: stage,
  PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(home, "config/openclaw.json"),
  OPENCLAW_PROTECTED_STORAGE_KEY_FILE: path.join(home, "secrets/storage-key"),
};
const children = [];
let watchdogFailure;
function launch(name, command, args, onLine = () => {}) {
  const child = spawn(command, args, {
    cwd: values.host,
    env,
    stdio: ["ignore", "pipe", name === "worker" || name === "host" ? "pipe" : "ignore", leaseFd],
  });
  const exited = once(child, "close").then(([code]) => code);
  children.push({ name, child, exited });
  createInterface({ input: child.stdout }).on("line", onLine);
  if (name === "host") {
    createInterface({ input: child.stderr }).on("line", failureCapture.stderr);
  }
  if (name === "worker") {
    createInterface({ input: child.stderr }).on("line", (line) => {
      watchdogFailure ??= /Live \/healthz (?:returned HTTP \d{3}|unavailable \([a-zA-Z]+\))/u.exec(
        line,
      )?.[0];
    });
  }
  return exited;
}

async function maintain(...args) {
  const code = await launch("maintain", process.execPath, [
    "--import",
    "./scripts/tsx.mjs",
    "./grogu/protected/maintain.ts",
    ...args,
  ]);
  assert.equal(code, 0, "Isolated warm fixture initialization failed.");
}

const evidence = await openCandidateProofEvidence(path.join(gate, "lane-evidence.jsonl"));
let workerReceipt;
let tokenPublished = false;
let identityPublished = false;
let warmUploadProven = false;
let proofPhase = "startup";
let failure;
const stopped = [];
try {
  await Promise.all(
    [...new Set([vm, state, path.dirname(config)])].map((dir) => mkdir(dir, { mode: 0o700 })),
  );
  await writeFile(env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE, randomBytes(32), {
    flag: "wx",
    mode: 0o600,
  });
  const deploy = path.join(stage, "deploy.json");
  await writeFile(deploy, JSON.stringify({ origin, accessIssuer, accessAudience, port: 19789 }), {
    flag: "wx",
    mode: 0o600,
  });
  await maintain("init", "--deploy-json", deploy);
  const defaults = JSON.parse(await readFile(config, "utf8"));
  await writeFile(
    config,
    JSON.stringify({
      ...defaults,
      allowedSubjects: [ownerSubject],
      ownerSubject,
      ownerCopilotAllChats: true,
      ownerCopilotDelegationPrivateRepository,
      loopbackOwnerDigest,
      memberScripts: true,
      memberWorkerEndpoint: path.join(vm, "control.sock"),
      candidatePort: port,
    }),
  );
  await maintain("provision-storage-key");
  controller.signal.throwIfAborted();
  const { promise: workerReady, resolve: ready } = Promise.withResolvers();
  const workerExit = launch(
    "worker",
    "/usr/bin/python3",
    [
      "-B",
      "-I",
      proofDriver,
      vm,
      values.inputs,
      values.pin,
      "--serve",
      ...(memberFiles ? ["--member-files"] : []),
    ],
    (line) => {
      if (line.startsWith('{"candidateWorker": "ready"')) {
        ready();
      } else if (line.startsWith('{"oldBoot":')) {
        workerReceipt = JSON.parse(line);
      }
    },
  ).then((code) => {
    assert.equal(
      code,
      0,
      watchdogFailure ?? "The guarded disposable worker did not settle cleanly.",
    );
    assert(workerReceipt?.diskRemoved, "The disposable worker did not remove its disk.");
  });
  const bounded = async (ms) => {
    await sleep(ms, undefined, { ref: false, signal: controller.signal });
    throw new Error("The isolated warm lane did not reach readiness.");
  };
  await Promise.race([workerReady, workerExit, bounded(8 * 60_000)]);
  // Only an exit the lane did not request fails the arm; gate/restart-host requests one.
  const { promise: hostExit, reject: hostFailed } = Promise.withResolvers();
  hostExit.catch(() => {});
  let hostRestarting = false;
  let hostGeneration = 0;
  const launchHost = () =>
    launch(
      "host",
      process.execPath,
      [
        "--title=grogu-qualification-host",
        "--import",
        "./scripts/tsx.mjs",
        "./grogu/protected/main.ts",
        config,
      ],
      (line) => {
        if (line.startsWith("[protected-turn-timing] ")) {
          const observedEpochMs = Math.ceil(performance.timeOrigin + performance.now());
          appendFileSync(path.join(gate, "host-timing.log"), `${observedEpochMs} ${line}\n`, {
            mode: 0o600,
          });
          const timing = JSON.parse(line.slice("[protected-turn-timing] ".length));
          failureCapture.timing(observedEpochMs, timing);
          if (uploadRequestId && timing.requestId === uploadRequestId) {
            uploadTiming.resolve(timing);
          }
        } else if (line.includes("nativeWarm")) {
          appendFileSync(path.join(gate, "host-timing.log"), `${line}\n`, { mode: 0o600 });
        }
      },
    ).then(() => {
      if (!hostRestarting) {
        hostFailed(new Error("The isolated warm host exited before the arm finished."));
      }
    }, hostFailed);
  launchHost();
  const waitForHost = async () => {
    while (!controller.signal.aborted) {
      const signedIn = await client.signIn().then(
        () => true,
        () => false,
      );
      if (signedIn) {
        return;
      }
      await sleep(500, undefined, { signal: controller.signal });
    }
    controller.signal.throwIfAborted();
  };
  await Promise.race([waitForHost(), hostExit, workerExit, bounded(5 * 60_000)]);
  if (ordinaryUpload) {
    proofPhase = "ordinary-upload-account";
    await client.prepareUploadAccount((await readFile(credential, "utf8")).trim());
  }
  if (uploadRequestId) {
    proofPhase = "warm-upload";
    await Promise.race([
      client.checkWarmUpload({
        requestId: uploadRequestId,
        credential: (await readFile(credential, "utf8")).trim(),
        observeFirstSend: failureCapture.observeFirstSend,
      }),
      hostExit,
      workerExit,
    ]);
    proofPhase = "warm-upload-timing";
    const timing = await Promise.race([uploadTiming.promise, hostExit, workerExit, bounded(5_000)]);
    assert(
      timing.outcome === "complete" && Number.isFinite(timing.marks?.nativeHotClaimed),
      "The upload canary did not claim a warm native worker.",
    );
    warmUploadProven = true;
  }
  await writeFile(
    identityFile,
    JSON.stringify({
      host: values.host,
      inputs: await realpath(values.inputs),
      pin: values.pin,
      loopbackOwnerDigest,
    }),
    { mode: 0o600, flag: "wx" },
  );
  identityPublished = true;
  await writeFile(tokenFile, token, { mode: 0o600, flag: "wx" });
  tokenPublished = true;
  proofPhase = "serving";
  process.stderr.write(`${JSON.stringify({ laneReady: true, port })}\n`);
  // Stops the host the way a release does (drain, then SIGTERM) and starts it again on the same
  // state, so a candidate proof can observe the release rerun.
  const restartHost = async () => {
    await maintain("drain");
    const { child, exited } = children.findLast(({ name }) => name === "host");
    hostRestarting = true;
    child.kill("SIGTERM");
    const code = await Promise.race([exited, sleep(90_000, "timeout", { ref: false })]);
    assert.equal(code, 0, "The warm host did not stop cleanly after the release drain.");
    hostRestarting = false;
    launchHost();
    await Promise.race([waitForHost(), hostExit, workerExit, bounded(5 * 60_000)]);
    hostGeneration += 1;
    const pid = children.findLast(({ name }) => name === "host").child.pid;
    const next = path.join(gate, "host-restarted.next");
    await writeFile(next, JSON.stringify({ generation: hostGeneration, pid }), { mode: 0o600 });
    await rename(next, path.join(gate, "host-restarted"));
    await unlink(path.join(gate, "restart-host"));
    await evidence.record({ kind: "host-restart", generation: hostGeneration, stopCode: code });
  };
  const waitForStop = async () => {
    while (true) {
      controller.signal.throwIfAborted();
      if (lstatSync(path.join(gate, "stop"), { throwIfNoEntry: false })) {
        return;
      }
      if (lstatSync(path.join(gate, "restart-host"), { throwIfNoEntry: false })) {
        await restartHost();
      }
      await sleep(250, undefined, { signal: controller.signal });
    }
  };
  await Promise.race([waitForStop(), hostExit, workerExit]);
  proofPhase = "cleanup";
} catch (error) {
  failure = error;
  throw error;
} finally {
  controller.abort();
  await Promise.allSettled([
    unlink(credential),
    ...(tokenPublished ? [unlink(tokenFile)] : []),
    ...(identityPublished ? [unlink(identityFile)] : []),
  ]).then((results) => {
    for (const result of results) {
      if (result.status === "rejected") {
        process.exitCode = 1;
        process.stderr.write(
          "The host owner must reconcile a disposable credential or lane file.\n",
        );
      }
    }
  });
  for (const { name, child, exited } of children.toReversed()) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    // A child that failed to spawn has a rejected exit; record it instead of skipping cleanup.
    const code = await Promise.race([
      exited.catch(() => "spawn-failed"),
      sleep(90_000, "timeout", { ref: false }),
    ]);
    stopped.push({ name, code });
  }
  const memberFilesObserved = workerReceipt?.candidateServe?.memberFiles === true;
  const uploadPassed = warmUploadProven && memberFilesObserved;
  const failed =
    failure !== undefined ||
    process.exitCode === 1 ||
    !workerReceipt?.diskRemoved ||
    stopped.some(({ code }) => code !== 0) ||
    (memberFiles && !(ordinaryUpload ? memberFilesObserved : uploadPassed));
  const receipt = {
    kind: "warm-lane",
    stopped,
    diskRemoved: workerReceipt?.diskRemoved === true,
    sameDisk: workerReceipt?.sameDisk === true,
    mediaSeal: workerReceipt?.candidateServe?.workerMediaSeal,
    ...(ordinaryUpload && { ordinaryUploadLane: { memberFilesObserved } }),
    ...(uploadRequestId && {
      warmUpload: {
        requestId: uploadRequestId,
        passed: uploadPassed,
      },
    }),
    watchdogFailure,
    ...(failed && { failureEvidence: failureCapture.snapshot(proofPhase, failure) }),
  };
  try {
    await evidence.record(receipt);
  } finally {
    try {
      // The native helper deletes the synced scratch file when this process exits.
      await new Promise((resolve, reject) => {
        process.stdout.write(`${JSON.stringify(receipt)}\n`, (error) =>
          error ? reject(error) : resolve(undefined),
        );
      });
    } finally {
      await evidence.close();
    }
  }
}
assert(
  workerReceipt?.diskRemoved && stopped.every(({ code }) => code === 0),
  "The warm lane did not close every owned process and remove its disposable disk.",
);
assert(
  !memberFiles ||
    ((ordinaryUpload || warmUploadProven) && workerReceipt?.candidateServe?.memberFiles === true),
  "The warm upload proof did not complete with the native member-files share.",
);
