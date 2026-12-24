import assert from "node:assert/strict";
import { existsSync, watch } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { withTestDir } from "../../src/test-helpers/temp-dir.js";
import { createSeaglassReaderConnector } from "./personal-reader-seaglass.js";
import { writeSyntheticSeaglassReader } from "./personal-reader-seaglass.test-support.js";

const unavailable = /^Error: Seaglass reader is unavailable\.$/u;
const failureMarker = (code: string) =>
  `SEAGLASS_FAILURE:${code}\nSeaglass reader could not complete the request.\n`;

void test("one-shot reader starts only for a valid operation, sends one object through EOF, and cannot relaunch", async () => {
  await withTestDir({ prefix: "seaglass-one-shot-" }, async (dir) => {
    const reply = { chat_id: 7, n_messages: 0, messages: [] };
    const command = await writeSyntheticSeaglassReader(dir, reply);
    const connector = createSeaglassReaderConnector(command, new AbortController().signal);
    const starts = join(dir, "provider-starts");
    try {
      await connector.start();
      await assert.rejects(connector.call("sync_index", "{}"), unavailable);
      await assert.rejects(connector.call("recent_messages", "{}"), unavailable);
      await assert.rejects(
        connector.call("search_messages", '{"query":"door code","include_text":false}'),
        unavailable,
      );
      await assert.rejects(
        connector.call("search_messages", '{"day":"today","since":"2026-01-01"}'),
        unavailable,
      );
      await assert.rejects(connector.call("count_messages", '{"limit":5}'), unavailable);
      await assert.rejects(
        connector.call("get_conversation", '{"chat_id":7,"command":"bad"}'),
        unavailable,
      );
      await assert.rejects(
        connector.call("get_conversation", `${" ".repeat(16_384)}{"chat_id":7}`),
        unavailable,
      );
      assert.equal(existsSync(starts), false);
      assert.deepEqual(await connector.call("get_conversation", '{"chat_id":7}'), {
        content: [{ type: "text", text: JSON.stringify(reply) }],
      });
      assert.equal(
        await readFile(join(dir, "calendar-calls"), "utf8"),
        '{"name":"get_conversation","arguments":{"chat_id":7}}',
      );
      await assert.rejects(connector.call("search_messages", "{}"), unavailable);
      assert.equal(await readFile(starts, "utf8"), "start\n");
    } finally {
      await connector.stop();
    }
  });
});

void test("one-shot reader forwards only a bounded failure from a settled child", async (t) => {
  const report = (stderr: string, code = 1) =>
    `process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(${code}));`;
  await t.test("recognized failure", async () => {
    await withTestDir({ prefix: "seaglass-failure-" }, async (dir) => {
      const command = await writeSyntheticSeaglassReader(
        dir,
        {},
        report(failureMarker("database-locked")),
      );
      const connector = createSeaglassReaderConnector(command, new AbortController().signal);
      try {
        await connector.start();
        assert.deepEqual(await connector.call("search_messages", "{}"), {
          isError: true,
          content: [{ type: "text", text: "The Messages reader could not complete the read." }],
          _meta: { messagesReadFailure: "database-locked" },
        });
      } finally {
        await connector.stop();
      }
    });
  });
  const cases = {
    multiple: "process.stdout.write(reply + reply);",
    malformed: 'process.stdout.write("{bad}\\n");',
    "invalid UTF-8": "process.stdout.write(Buffer.from([123, 255, 125, 10]));",
    "missing newline": "process.stdout.write(reply.trimEnd());",
    "oversized stdout": 'process.stdout.write("x".repeat(32_769));',
    "oversized stderr": 'process.stderr.write("private".repeat(1024));',
    "failed exit":
      'process.stderr.write("private diagnostic"); process.stdout.write(reply, () => process.exit(1));',
    "wrong argv exit": "process.stdout.write(reply, () => process.exit(2));",
    "unknown marker": report(failureMarker("private-diagnostic")),
    "extra stderr": report(`${failureMarker("database-locked")}private\n`),
    "marker on wrong exit": report(failureMarker("database-locked"), 2),
    "marker with stdout": `process.stdout.write(reply); ${report(failureMarker("database-locked"))}`,
  };
  for (const [name, finish] of Object.entries(cases)) {
    await t.test(name, async () => {
      await withTestDir({ prefix: "seaglass-bad-output-" }, async (dir) => {
        const command = await writeSyntheticSeaglassReader(dir, {}, finish);
        const connector = createSeaglassReaderConnector(command, new AbortController().signal);
        try {
          await connector.start();
          await assert.rejects(connector.call("search_messages", "{}"), unavailable);
          await assert.rejects(connector.call("search_messages", "{}"), unavailable);
          assert.equal(await readFile(join(dir, "provider-starts"), "utf8"), "start\n");
        } finally {
          await connector.stop();
        }
      });
    });
  }
});

void test("cancellation withholds an early reply from a still-running reader and joins child exit", async () => {
  await withTestDir({ prefix: "seaglass-cancel-" }, async (dir) => {
    const command = await writeSyntheticSeaglassReader(
      dir,
      {},
      "process.stdout.write(reply); setInterval(() => {}, 60_000);",
    );
    const marker = join(dir, "provider-stopped");
    await writeFile(marker, "");
    const readStarted = Promise.withResolvers<void>();
    const watcher = watch(marker, { persistent: false }, () => readStarted.resolve());
    const request = new AbortController();
    const connector = createSeaglassReaderConnector(command, new AbortController().signal);
    try {
      await connector.start();
      const read = connector.call("search_messages", "{}", { signal: request.signal });
      const rejected = assert.rejects(read, unavailable);
      await Promise.race([
        readStarted.promise,
        rejected.then(() => assert.fail("Reader stopped before consuming the request.")),
      ]);
      const pid = Number(await readFile(marker, "utf8"));
      assert.ok(pid > 1);
      assert.doesNotThrow(() => process.kill(pid, 0));
      request.abort();
      await rejected;
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      await assert.rejects(connector.call("search_messages", "{}"), unavailable);
      assert.equal(await readFile(join(dir, "provider-starts"), "utf8"), "start\n");
    } finally {
      watcher.close();
      await connector.stop();
    }
  });
});
