import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { open, readlink } from "node:fs/promises";
import { test } from "node:test";

void test("guest entry preserves deadline refusals and bounded Chromium startup diagnostics", async (t) => {
  const descriptors = {
    platform: Object.getOwnPropertyDescriptor(process, "platform")!,
    version: Object.getOwnPropertyDescriptor(process, "version")!,
  };
  const originalUid = Object.getOwnPropertyDescriptor(process, "getuid");
  const originalDeadline = process.env.GROGU_JOB_DEADLINE_UNIX_MS;
  t.after(() => {
    Object.defineProperties(process, descriptors);
    if (originalUid) {
      Object.defineProperty(process, "getuid", originalUid);
    } else {
      Reflect.deleteProperty(process, "getuid");
    }
    if (originalDeadline === undefined) {
      delete process.env.GROGU_JOB_DEADLINE_UNIX_MS;
    } else {
      process.env.GROGU_JOB_DEADLINE_UNIX_MS = originalDeadline;
    }
  });
  Object.defineProperties(process, {
    platform: { value: "linux", configurable: true },
    version: { value: "v26.13.1", configurable: true },
    getuid: { value: () => 10001, configurable: true },
  });
  t.mock.method(Date, "now", () => 10_000);
  const timers: number[] = [];
  const originalTimer = globalThis.setTimeout;
  t.mock.method(
    globalThis,
    "setTimeout",
    (callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => {
      timers.push(milliseconds ?? 0);
      return originalTimer(callback, milliseconds, ...args);
    },
  );
  let packageReads = 0;
  let proxyUnavailable = true;
  let cleanupFails = false;
  let startup: { exitCode: number | null; signalCode: NodeJS.Signals | null } = {
    exitCode: 1,
    signalCode: null,
  };
  let stderr = Buffer.from("synthetic Chromium startup failure");
  let stderrComplete = true;
  let stderrReadFailed = false;
  let sandboxMode = false;
  let mcpRefusal = true;
  let sandboxText = "PID namespacesYes Network namespacesYes Seccomp-BPF sandboxNo";
  let sandboxReadFailed = false;
  let diagnosticInterrupted = false;
  let sandboxRows = [
    ["PID namespaces", "Yes"],
    ["Network namespaces", "Yes"],
    ["Seccomp-BPF sandbox", "No"],
    ["Unrelated private text", "do not capture"],
  ];
  let chromiumArgs: string[] = [];
  let chromiumChild: ChildProcess;
  let chromiumStream: EventEmitter;
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  t.after(() => {
    for (const [key, descriptor] of [
      ["document", originalDocument],
      ["location", originalLocation],
    ] as const) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  Object.defineProperties(globalThis, {
    document: {
      configurable: true,
      value: {
        readyState: "complete",
        body: {
          get textContent() {
            return sandboxText;
          },
        },
        querySelectorAll: () =>
          sandboxRows.map((row) => ({ cells: row.map((textContent) => ({ textContent })) })),
      },
    },
    location: { configurable: true, value: { href: "chrome://sandbox/" } },
  });
  const sandboxPage = {
    goto: async (_url: string, options: { timeout: number }) => {
      assert.equal(options.timeout, 5_000);
    },
    url: () => "chrome://sandbox/",
    locator: () => ({ textContent: async () => sandboxText }),
    evaluate: async (callback: (...args: unknown[]) => unknown, input: unknown) => {
      chromiumStream.emit("data", Buffer.from(" validation-stage stderr"));
      if (diagnosticInterrupted && input === undefined) {
        process.emit("SIGTERM");
        return new Promise(() => {});
      }
      if (sandboxReadFailed && input === undefined) {
        throw new Error("Synthetic diagnostic read failed.");
      }
      return Reflect.apply(callback, undefined, [input]);
    },
  };
  const browser = {
    newBrowserCDPSession: async () => ({
      send: async () => ({ userAgent: "HeadlessChrome/123", product: "Chrome/123" }),
      detach: async () => undefined,
    }),
    newContext: async () => ({
      newPage: async () => sandboxPage,
      close: async () => undefined,
    }),
    close: async () => {
      Object.assign(chromiumChild, { exitCode: 0 });
      chromiumChild.emit("exit", 0, null);
    },
  };
  t.mock.module(new URL("../../member-runtime/browser-process.mjs", import.meta.url).href, {
    namedExports: { readBrowserProcessEvidence: async () => ({ pid: 123, argv: chromiumArgs }) },
  });
  t.mock.module("node:child_process", {
    namedExports: {
      spawn: (executable: string, args: string[]) => {
        chromiumArgs = [executable, ...args];
        const stream = new EventEmitter();
        const child = Object.assign(new ChildProcess(), {
          stderr: stream,
          ...(sandboxMode ? { pid: 123 } : {}),
        });
        chromiumChild = child;
        chromiumStream = stream;
        queueMicrotask(() => {
          child.emit("spawn");
          stream.emit("data", stderr);
          if (sandboxMode) {
            return;
          }
          Object.assign(child, startup);
          child.emit("exit", startup.exitCode, startup.signalCode);
          if (stderrReadFailed) {
            stream.emit("error", new Error("Fixture stderr read failed."));
          }
          if (stderrComplete) {
            stream.emit("end");
            child.emit("close", startup.exitCode, startup.signalCode);
          }
        });
        return child;
      },
    },
  });
  t.mock.module("node:module", {
    namedExports: {
      createRequire: () => (name: string) => {
        packageReads += 1;
        if (name === "playwright-core/package.json") {
          return { version: "1.66.0-alpha-2026-11-18" };
        }
        if (name === "@playwright/mcp/package.json") {
          return { version: "0.0.86" };
        }
        if (name === "playwright-core") {
          return { chromium: { connectOverCDP: async () => browser } };
        }
        if (name === "playwright-core/lib/utilsBundle") {
          return {
            Client: class {
              async connect() {
                chromiumStream.emit("data", Buffer.from("member-stage private stderr"));
                if (mcpRefusal) {
                  throw new Error("Synthetic post-evidence MCP refusal.");
                }
              }
              async callTool() {
                return {
                  content: [{ type: "text", text: '{"result":1,"browser":{"status":"ok"}}' }],
                };
              }
              async close() {}
            },
            StdioClientTransport: class {
              async close() {}
            },
          };
        }
        if (name === "playwright-core/lib/coreBundle") {
          return {
            tools: {
              parseResponse: (reply: { content: Array<{ text: string }> }) => ({
                result: reply.content[0]?.text,
              }),
            },
          };
        }
        return {};
      },
    },
  });
  t.mock.module("node:fs/promises", {
    namedExports: {
      mkdir: async () => undefined,
      readFile: async (filename: string) =>
        filename.endsWith("DevToolsActivePort")
          ? "12345\n/devtools/browser/synthetic"
          : JSON.stringify({ browsers: [{ name: "chromium", browserVersion: "123" }] }),
      open,
      readlink,
    },
  });
  // Stop at the adapter boundary. This fixture starts no browser, MCP, or external connection.
  t.mock.module(new URL("./guest-proxy.ts", import.meta.url).href, {
    namedExports: {
      startGuestBrowserProxy: async () => {
        if (proxyUnavailable) {
          throw new Error("Fixture relay unavailable.");
        }
        return {
          server: "http://127.0.0.1:12345",
          outcomes: [],
          close: async () => {
            if (cleanupFails) {
              throw new Error("Fixture cleanup failed.");
            }
          },
        };
      },
    },
  });
  const { runGuestBrowserEpisode } = await import("./guest-runtime.js");
  const request = { version: "member-browser-episode-v1", code: "async () => 1" } as const;
  for (const raw of [
    undefined,
    "",
    " 50000",
    "+50000",
    "5e4",
    "50000.1",
    "9007199254740992",
    "12000",
  ]) {
    if (raw === undefined) {
      delete process.env.GROGU_JOB_DEADLINE_UNIX_MS;
    } else {
      process.env.GROGU_JOB_DEADLINE_UNIX_MS = raw;
    }
    await assert.rejects(runGuestBrowserEpisode(request), /actual job deadline/);
  }
  assert.equal(packageReads, 0);
  for (const [raw, expected] of [
    ["50000", 38_000],
    ["100000", 58_000],
  ] as const) {
    process.env.GROGU_JOB_DEADLINE_UNIX_MS = raw;
    timers.length = 0;
    const result = JSON.parse(await runGuestBrowserEpisode(request));
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "Fixture relay unavailable.");
    assert.equal(timers[0], expected);
  }
  proxyUnavailable = false;
  for (const state of [
    { exitCode: 1, signalCode: null },
    { exitCode: null, signalCode: "SIGTRAP" },
  ] as const) {
    startup = state;
    const result = JSON.parse(await runGuestBrowserEpisode(request));
    assert.equal(result.status, "failed");
    assert.match(result.reason, /Chromium exited before/);
    assert.deepEqual(result.diagnostics.chromium, {
      ...state,
      stderrTail: "synthetic Chromium startup failure",
      stderrObservedBytes: stderr.length,
      stderrTruncated: false,
      stderrComplete: true,
      stderrReadFailed: false,
      state: "exited",
    });
    assert.deepEqual(result.network, []);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65_536);
  }
  stderr = Buffer.concat([Buffer.alloc(8_192, 0), Buffer.from("terminal diagnostic")]);
  stderrComplete = false;
  const bounded = JSON.parse(await runGuestBrowserEpisode(request));
  assert.equal(bounded.diagnostics.chromium.stderrObservedBytes, stderr.length);
  assert.equal(Buffer.byteLength(bounded.diagnostics.chromium.stderrTail), 4_096);
  assert.ok(bounded.diagnostics.chromium.stderrTail.endsWith("terminal diagnostic"));
  assert.equal(bounded.diagnostics.chromium.stderrTruncated, true);
  assert.equal(bounded.diagnostics.chromium.stderrComplete, false);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 65_536);
  stderrReadFailed = true;
  const unreadable = JSON.parse(await runGuestBrowserEpisode(request));
  assert.equal(unreadable.diagnostics.chromium.stderrReadFailed, true);
  assert.equal(unreadable.status, "failed");
  sandboxMode = true;
  stderr = Buffer.from("startup stderr");
  stderrReadFailed = false;
  const refused = JSON.parse(await runGuestBrowserEpisode(request));
  assert.equal(refused.reason, "Chromium did not prove its namespace and seccomp sandbox.");
  assert.equal(refused.diagnostics.sandbox.url, "chrome://sandbox/");
  assert.equal(refused.diagnostics.sandbox.readyState, "complete");
  assert.deepEqual(
    refused.diagnostics.sandbox.required.map((row: { value: string; predicateMatch: boolean }) => [
      row.value,
      row.predicateMatch,
    ]),
    [
      ["Yes", true],
      ["Yes", true],
      ["No", false],
    ],
  );
  assert.equal(refused.diagnostics.sandbox.unavailable, false);
  assert.equal(refused.diagnostics.sandbox.readError, false);
  assert.ok(!refused.diagnostics.sandbox.tableText.includes("Unrelated private text"));
  assert.ok(refused.diagnostics.chromium.stderrTail.endsWith("validation-stage stderr"));
  assert.equal(refused.diagnostics.chromium.state, "running");
  assert.equal(refused.diagnostics.chromium.exitCode, null);
  assert.equal(refused.diagnostics.sandbox.bodyText, sandboxText);
  assert.equal(refused.diagnostics.sandbox.bodyTruncated, false);
  sandboxRows = [["PID namespaces", "😀".repeat(5_000)]];
  sandboxText = "😀".repeat(5_000);
  const multibyte = JSON.parse(await runGuestBrowserEpisode(request));
  assert.ok(Buffer.byteLength(multibyte.diagnostics.sandbox.tableText) <= 4_096);
  assert.ok(Buffer.byteLength(multibyte.diagnostics.sandbox.required[0].value) <= 256);
  assert.ok(Buffer.byteLength(multibyte.diagnostics.sandbox.bodyText) <= 4_096);
  assert.ok(!multibyte.diagnostics.sandbox.bodyText.includes("\ufffd"));
  assert.ok(!multibyte.diagnostics.sandbox.tableText.includes("\ufffd"));
  assert.equal(multibyte.diagnostics.sandbox.truncated, true);
  assert.equal(multibyte.diagnostics.sandbox.captureLimited, true);
  assert.equal(multibyte.diagnostics.sandbox.required[1].unavailable, true);
  assert.ok(Buffer.byteLength(JSON.stringify(multibyte)) <= 65_536);
  sandboxReadFailed = true;
  const captureError = JSON.parse(await runGuestBrowserEpisode(request));
  assert.equal(captureError.reason, refused.reason);
  assert.equal(captureError.diagnostics.sandbox.readError, true);
  assert.equal(captureError.diagnostics.sandbox.unavailable, true);
  cleanupFails = true;
  await assert.rejects(runGuestBrowserEpisode(request), /browser episode cleanup failed/);
  cleanupFails = false;
  sandboxReadFailed = false;
  diagnosticInterrupted = true;
  const interrupted = JSON.parse(await runGuestBrowserEpisode(request));
  assert.equal(interrupted.reason, refused.reason);
  assert.equal(interrupted.status, "unavailable");
  assert.equal(interrupted.diagnostics.sandbox.unavailable, true);
  assert.equal(interrupted.diagnostics.sandbox.readError, false);
  diagnosticInterrupted = false;
  for (const invalid of [
    [
      ["PID namespaces", "Yes"],
      ["Network namespaces", "Yes"],
    ],
    [
      ["PID namespaces", "No"],
      ["Network namespaces", "Yes"],
      ["Seccomp-BPF sandbox", "Yes"],
    ],
    [
      ["PID namespaces", "Yes"],
      ["PID namespaces", "Yes"],
      ["Network namespaces", "Yes"],
      ["Seccomp-BPF sandbox", "Yes"],
    ],
    [
      ["PID namespaces", "Yes", "extra"],
      ["Network namespaces", "Yes"],
      ["Seccomp-BPF sandbox", "Yes"],
    ],
    [
      ["PID namespaces", " Yes"],
      ["Network namespaces", "Yes"],
      ["Seccomp-BPF sandbox", "Yes"],
    ],
  ]) {
    sandboxRows = invalid;
    const result = JSON.parse(await runGuestBrowserEpisode(request));
    assert.equal(result.status, "failed");
    assert.equal(result.reason, refused.reason);
  }
  // Chromium 159 creates adjacent td text nodes with no separating whitespace.
  sandboxRows = [
    ["PID namespaces", "Yes"],
    ["Network namespaces", "Yes"],
    ["Seccomp-BPF sandbox", "Yes"],
  ];
  sandboxText = sandboxRows.map((row) => row.join("")).join("");
  const postEvidence = JSON.parse(await runGuestBrowserEpisode(request));
  assert.equal(postEvidence.reason, "Synthetic post-evidence MCP refusal.");
  assert.equal(postEvidence.diagnostics, undefined);
  assert.ok(!JSON.stringify(postEvidence).includes("member-stage private stderr"));
  mcpRefusal = false;
  const successful = JSON.parse(await runGuestBrowserEpisode(request));
  assert.equal(successful.result, 1);
  assert.equal(successful.browser.status, "ok");
  assert.equal(successful.diagnostics, undefined);
  assert.ok(!JSON.stringify(successful).includes("member-stage private stderr"));
  stderr = Buffer.from("😀".repeat(5_000));
  sandboxRows[2]![1] = "No";
  const stderrBound = JSON.parse(await runGuestBrowserEpisode(request));
  assert.ok(Buffer.byteLength(stderrBound.diagnostics.chromium.stderrTail) <= 4_096);
  assert.equal(stderrBound.diagnostics.chromium.stderrTruncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(stderrBound)) <= 65_536);
  stderr = Buffer.alloc(5_000, 0);
  sandboxText = "\0".repeat(5_000);
  sandboxRows = [
    ["PID namespaces", sandboxText],
    ["Network namespaces", sandboxText],
    ["Seccomp-BPF sandbox", sandboxText],
  ];
  const escaped = await runGuestBrowserEpisode(request);
  assert.ok(Buffer.byteLength(escaped) <= 65_536);
  assert.equal(JSON.parse(escaped).reason, refused.reason);
  cleanupFails = true;
  await assert.rejects(runGuestBrowserEpisode(request), /browser episode cleanup failed/);
});
