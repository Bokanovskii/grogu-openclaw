import assert from "node:assert/strict";
import { once } from "node:events";
import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createLocalPersonalMcpConnector } from "./personal-mcp-local.js";

const provider = String.raw`
  const fs = require("node:fs");
  const input = require("node:readline").createInterface({ input: process.stdin });
  const reply = (id, result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  let initialized = false;
  let pending;
  input.on("line", (line) => {
    const request = JSON.parse(line);
    if (request.method === "initialize") {
      reply(request.id, {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "synthetic-provider", version: "1" },
      });
    } else if (request.method === "notifications/initialized") {
      initialized = true;
    } else if (request.method === "tools/list" && initialized) {
      reply(request.id, {
        tools: [{ name: process.env.FIXTURE_TOOL, inputSchema: { type: "object" } }],
        ...(process.env.FIXTURE_MODE === "paged" ? { nextCursor: "unknown" } : {}),
      });
    } else if (request.method === "tools/call") {
      if (process.env.FIXTURE_MODE === "hold") {
        pending = request.id;
        fs.writeFileSync("entered", request.params.name);
      } else {
        if (process.env.FIXTURE_MODE === "changed") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0", method: "notifications/tools/list_changed",
          }) + "\n");
        }
        reply(request.id, result({
          label: process.argv[1],
          state: process.cwd(),
          inherited: process.env.LOCAL_MCP_TEST_AMBIENT ?? null,
          coverage: process.env.NODE_V8_COVERAGE,
          args: request.params.arguments,
        }));
      }
    }
  }).on("close", () => {
    if (pending !== undefined) reply(pending, result("late reply"));
    fs.writeFileSync("stopped", pending === undefined ? "closed" : "late reply attempted");
  });
`;

function fixture(t: TestContext, tool = "read", mode = "normal") {
  const dirs = useAutoCleanupTempDirTracker((cleanup) => t.after(cleanup));
  const manifest = {
    command: process.execPath,
    args: ["-e", provider, "--", "operator-label"],
    env: { FIXTURE_TOOL: tool, FIXTURE_MODE: mode },
    stateDir: dirs.make("local-personal-mcp-"),
    tools: ["read"],
  };
  const revoked = new AbortController();
  const stopped = () => readFile(path.join(manifest.stateDir, "stopped"), "utf8");
  const connector = createLocalPersonalMcpConnector(manifest, revoked.signal);
  return { manifest, revoked, stopped, connector };
}

test("launches one operator snapshot and forwards request fields only as tool data", async (t) => {
  const { connector, manifest, stopped } = fixture(t);
  const previous = process.env.LOCAL_MCP_TEST_AMBIENT;
  const previousCoverage = process.env.NODE_V8_COVERAGE;
  process.env.LOCAL_MCP_TEST_AMBIENT = "not-for-child";
  process.env.NODE_V8_COVERAGE = path.join(manifest.stateDir, "ambient-coverage");
  t.after(() => {
    if (previous === undefined) {
      delete process.env.LOCAL_MCP_TEST_AMBIENT;
    } else {
      process.env.LOCAL_MCP_TEST_AMBIENT = previous;
    }
    if (previousCoverage === undefined) {
      delete process.env.NODE_V8_COVERAGE;
    } else {
      process.env.NODE_V8_COVERAGE = previousCoverage;
    }
  });
  manifest.args[3] = "changed";
  manifest.env.FIXTURE_TOOL = "changed";
  manifest.tools[0] = "changed";
  const args = { command: "/not-a-provider", argv: ["--shell"], stateDir: "/not-a-state-dir" };
  try {
    await connector.start();
    await assert.rejects(connector.call("extra", "{}"), /connection or tool is not available/);
    await assert.rejects(
      connector.call("read", '{"value":"' + "x".repeat(32_768) + '"}'),
      /oversized/,
    );
    await assert.rejects(
      connector.call("read", '{"value":"' + "\u00e9".repeat(16_384) + '"}'),
      /oversized/,
    );
    await assert.rejects(connector.call("read", "[]"), /invalid tool arguments/);
    assert.deepEqual((await connector.call("read", JSON.stringify(args))).content, [
      {
        type: "text",
        text: JSON.stringify({
          label: "operator-label",
          state: manifest.stateDir,
          inherited: null,
          coverage: "",
          args,
        }),
      },
    ]);
  } finally {
    await connector.stop();
  }
  assert.equal(await stopped(), "closed");
  await assert.rejects(connector.start(), /generation cannot start/);
});

test("rejects invalid launch entries and cannot retry after admission fails", async (t) => {
  const { manifest, revoked } = fixture(t);
  assert.throws(
    () => createLocalPersonalMcpConnector({ ...manifest, command: "node" }, revoked.signal),
    /invalid operator manifest/,
  );
  const connector = createLocalPersonalMcpConnector(
    { ...manifest, command: path.join(manifest.stateDir, "absent-provider") },
    revoked.signal,
  );
  try {
    await assert.rejects(connector.start(), /Local MCP provider unavailable/);
    await assert.rejects(connector.start(), /generation cannot start/);
  } finally {
    await connector.stop();
  }
});

test("retires the provider when its startup tool list is wrong or incomplete", async (t) => {
  for (const [tool, mode] of [
    ["extra", "normal"],
    ["read", "paged"],
  ]) {
    const { connector, stopped } = fixture(t, tool, mode);
    try {
      await assert.rejects(connector.start(), /tool list does not match/);
      await assert.rejects(connector.call("read", "{}"), /connection or tool is not available/);
      await assert.rejects(connector.start(), /generation cannot start/);
    } finally {
      await connector.stop();
    }
    assert.equal(await stopped(), "closed");
  }
});

test("does not deliver a reply after the provider reports a changed tool list", async (t) => {
  const { connector, stopped } = fixture(t, "read", "changed");
  try {
    await connector.start();
    await assert.rejects(connector.call("read", "{}"), /operation ended/);
    await assert.rejects(connector.start(), /generation cannot start/);
  } finally {
    await connector.stop();
  }
  assert.equal(await stopped(), "closed");
});

for (const end of ["timeout", "abort", "revoke", "stop"] as const) {
  test(`retires on ${end}, rejects concurrent calls, and discards a late reply`, async (t) => {
    const { connector, manifest, revoked, stopped } = fixture(t, "read", "hold");
    const timer = new AbortController();
    const caller = new AbortController();
    const realTimeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms: number) =>
      ms === 9_000 ? timer.signal : realTimeout.call(AbortSignal, ms),
    );
    try {
      await connector.start();
      const watcher = watch(manifest.stateDir, { signal: t.signal });
      try {
        const entered = once(watcher, "change", { signal: t.signal });
        const result = connector.call("read", "{}", { signal: caller.signal, timeoutMs: 9_000 });
        const rejection = assert.rejects(
          result,
          end === "timeout" ? /timed out/ : /operation ended/,
        );
        assert.equal((await entered)[1], "entered");
        await assert.rejects(connector.call("read", "{}"), /another call is active/);
        const finish = {
          timeout: () => timer.abort(),
          abort: () => caller.abort(),
          revoke: () => revoked.abort(),
          stop: () => void connector.stop(),
        };
        finish[end]();
        await rejection;
        await assert.rejects(connector.start(), /generation cannot start/);
      } finally {
        watcher.close();
      }
    } finally {
      await connector.stop();
    }
    assert.equal(await stopped(), "late reply attempted");
  });
}
