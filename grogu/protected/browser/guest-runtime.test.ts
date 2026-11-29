import assert from "node:assert/strict";
import { open, readlink } from "node:fs/promises";
import { test } from "node:test";

void test("guest entry refuses invalid job deadlines and includes admission time in its work budget", async (t) => {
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
        throw new Error("Fixture relay unavailable.");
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
});
