import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { validateGuestBrowserModule } from "./member-script-browser.js";

test("actual browser broker frames select the guest browser policy and immutable job inputs", async (t) => {
  const modulePath =
    process.env.GROGU_BROWSER_MODULE_FIXTURE ??
    ".artifacts/member-runtime/member-tools/browser.mjs";
  const ordinary =
    process.env.GROGU_ORDINARY_POLICY_FIXTURE ?? ".artifacts/member-browser-source/seccomp.json";
  const module = validateGuestBrowserModule(await fs.readFile(modulePath));
  // openclaw-temp-dir: allow short path is required by the real guest AF_UNIX endpoint.
  const root = await fs.mkdtemp("/tmp/gb-");
  const endpoint = "/private/var/db/ai.grogu.member-worker-socket/control.sock";
  const endpointDirectory = "/private/var/db/ai.grogu.member-worker-socket";
  const path = join(root, "control.sock");
  const python = spawn(
    "python3",
    ["-B", "grogu/deploy/member_worker_browser.test.py", "--socket", root, resolve(ordinary)],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const lines = createInterface({ input: python.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  let stderr = "";
  python.stderr.on("data", (bytes: Buffer) => {
    stderr += bytes.toString();
  });
  let broker:
    | ReturnType<typeof import("./member-scripts.js").createProtectedScriptBroker>
    | undefined;
  t.after(async () => {
    try {
      await broker?.shutdown();
    } finally {
      python.stdin.end();
      if (python.exitCode === null) {
        await once(python, "exit");
      }
      lines.close();
      t.mock.restoreAll();
      assert.equal(python.exitCode, 0, stderr);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  async function next() {
    const line = await iterator.next();
    assert.equal(line.done, false, stderr);
    return JSON.parse(line.value ?? "") as {
      ready?: boolean;
      captures: { args: string[]; inputs: Record<string, string> }[];
      stageFiles: string[];
    };
  }
  async function query(value: object) {
    python.stdin.write(`${JSON.stringify(value)}\n`);
    return next();
  }
  assert.equal((await next()).ready, true);
  const originalLstat = fs.lstat;
  const originalConnect = net.createConnection;
  const uid = process.getuid?.() ?? 501;
  const gid = process.getgid?.() ?? 20;
  t.mock.module("node:fs/promises", {
    namedExports: {
      ...fs,
      lstat: async (requested: string) => {
        const stat = await originalLstat(requested === endpoint ? path : root);
        Object.defineProperties(stat, {
          uid: { value: requested === endpoint ? uid : 0 },
          gid: { value: requested === endpointDirectory ? 498 : gid },
          ...(requested === endpointDirectory ? { mode: { value: 0o40731 } } : {}),
        });
        return stat;
      },
    },
  });
  t.mock.module("node:net", {
    namedExports: {
      ...net,
      createConnection: (options: { path: string }) => {
        assert.equal(options.path, endpoint);
        return originalConnect({ path });
      },
    },
  });
  const { createMemberWorkerControl } = await import("./member-worker-control.js");
  const { createProtectedScriptBroker } = await import("./member-scripts.js");
  const errors: unknown[] = [];
  async function episode(language: "browser" | "node" | "python" | "bash", mode?: string) {
    await broker?.shutdown();
    broker = createProtectedScriptBroker({
      enabled: true,
      control: createMemberWorkerControl(),
      loadBrowserModule: async () => module,
      onCleanupError: (error) => errors.push(error),
    });
    await broker.start();
    const controller = new AbortController();
    const session = broker.openSession({
      memberId: "source-member",
      sessionId: randomUUID(),
      runId: randomUUID(),
      signal: controller.signal,
      assertCurrent: () => controller.signal.throwIfAborted(),
      revalidate: async () => controller.signal.throwIfAborted(),
      inputs: [],
    });
    await session.bindings.write({ path: "source", text: code });
    if (mode) {
      await query({ op: "mode", mode });
    }
    await session.bindings.execute({ language, path: "source" });
    const state = await query({ op: "join" });
    // Docker deliberately refuses at create; only native cleanup, not host execution success, is proven.
    const status = await session.bindings.status();
    assert.equal(status.state, "failed");
    assert.equal(status.settled, true);
    await broker.shutdown();
    return state;
  }
  const code = "async () => 'original admitted source'";
  let state = await episode("browser", "work");
  assert.equal(state.captures.length, 1);
  const browser = state.captures[0];
  assert.ok(browser);
  assert.ok(
    browser.args.some((arg) => arg.endsWith("/browser-seccomp.json")),
    "The real private browser execution must not drop into ordinary Node seccomp.",
  );
  assert.ok(browser.args.includes("--user=10001:10001"));
  assert.ok(browser.args.includes("--network=none"));
  assert.ok(browser.args.includes("--security-opt=no-new-privileges"));
  assert.equal(Object.keys(browser.inputs).length, 3);
  assert.equal(
    Object.entries(browser.inputs).find(([name]) => name.endsWith("-code.js"))?.[1],
    code,
  );
  assert.equal(browser.inputs["browser.mjs"], module.toString("utf8"));
  assert.equal(
    browser.args.filter((arg) => arg.startsWith("type=bind,src=") && arg.endsWith(",readonly"))
      .length,
    3,
  );
  assert.deepEqual(state.stageFiles, []);

  for (const language of ["node", "python", "bash"] as const) {
    state = await episode(language);
    const ordinaryJob = state.captures.at(-1);
    assert.ok(ordinaryJob);
    assert.ok(ordinaryJob.args.some((arg) => arg.endsWith("/seccomp.json")));
    assert.equal(
      ordinaryJob.args.some((arg) => arg.endsWith("/browser-seccomp.json")),
      false,
    );
    assert.deepEqual(ordinaryJob.inputs, {});
  }
  const beforeTamper = state.captures.length;
  state = await episode("browser", "snapshot");
  assert.equal(state.captures.length, beforeTamper);
  assert.deepEqual(state.stageFiles, []);
  assert.equal(state.captures.length, 4);
  assert.deepEqual(errors, []);
});
