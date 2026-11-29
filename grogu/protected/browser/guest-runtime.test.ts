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
  t.mock.module("node:child_process", {
    namedExports: {
      spawn: () => {
        const stream = new EventEmitter();
        const child = Object.assign(new ChildProcess(), { stderr: stream });
        queueMicrotask(() => {
          child.emit("spawn");
          stream.emit("data", stderr);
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
        return {};
      },
    },
  });
  t.mock.module("node:fs/promises", {
    namedExports: { mkdir: async () => undefined, readFile: async () => "", open, readlink },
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
  cleanupFails = true;
  await assert.rejects(runGuestBrowserEpisode(request), /browser episode cleanup failed/);
});
