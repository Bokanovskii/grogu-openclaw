import assert from "node:assert/strict";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AnyAgentTool } from "../../src/agents/tools/common.js";
import { createTestPluginApi } from "../../src/plugin-sdk/plugin-test-api.js";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import {
  createPluginCache,
  retirePluginCache,
  withPluginCache,
} from "../../src/plugins/plugin-cache.js";
import { bindPluginInstanceModuleLoader } from "../../src/plugins/plugin-instance-module-loader.js";
import { PluginInstance } from "../../src/plugins/plugin-instance.js";
import type { OpenClawPluginToolFactory } from "../../src/plugins/tool-types.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { captureEnv } from "../../src/test-utils/env.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  messagesWindowProblem,
  type MainConnectorBindings,
} from "./main-connector-tools/contract.js";
import { bindPersonalConnectionsSources } from "./personal-connections-source.js";
import { projectGmailReadFailure } from "./tool-events.js";
import { projectHostToolResult } from "./tool-outcomes.js";

void test("the captured connector package supplies Calendar, Messages, and Gmail tools", async (t) => {
  const dirs = createTempDirTracker();
  const artifacts = fileURLToPath(new URL("../../.artifacts/", import.meta.url));
  await mkdir(artifacts, { recursive: true });
  const fixture = dirs.make("alcove-main-connectors-", artifacts);
  const packageRoot = path.join(fixture, "main-connector-tools");
  const env = captureEnv(["OPENCLAW_STATE_DIR"]);
  process.env.OPENCLAW_STATE_DIR = path.join(fixture, "state");
  const cache = createPluginCache();
  const instance = new PluginInstance("alcove-main-connectors", { cache });
  t.after(async () => {
    try {
      await instance.dispose();
      await retirePluginCache(cache);
    } finally {
      env.restore();
      dirs.cleanup();
    }
  });
  await cp(fileURLToPath(new URL("./main-connector-tools/", import.meta.url)), packageRoot, {
    recursive: true,
  });
  const source = path.join(packageRoot, "index.ts");
  const loaded = withPluginCache(cache, () => {
    bindPluginInstanceModuleLoader({
      instance,
      origin: "config",
      source,
      rootDir: path.dirname(source),
    });
    return instance.loadModule(source);
  });
  assert.ok(isRecord(loaded) && isRecord(loaded.default));
  const { register } = loaded.default;
  assert.ok(typeof register === "function");

  let factory: OpenClawPluginToolFactory<2> | undefined;
  register(
    createTestPluginApi({
      registerTool(tool) {
        if (typeof tool === "object" && "create" in tool && tool.contextVersion === 2) {
          factory = tool;
        }
      },
    }),
  );
  assert.ok(factory);
  let lastReadArgs: object | undefined;
  let rejectMessagesWindow = false;
  const binding: MainConnectorBindings = {
    capabilities: [],
    names: [
      "calendar_list_events",
      "count_messages",
      "gmail_read_thread",
      "gmail_search_threads",
      "search_messages",
    ],
    async read(name, args) {
      lastReadArgs = args;
      if (name === "gmail_read_thread") {
        if ("threadId" in args && args.threadId === "fixture-unavailable") {
          return {
            status: "unavailable",
            message: "Reconnect Gmail in Alcove Settings.",
            gmailReadFailure: "gmail-reauthorization-required",
            gmailHttpStatus: 400,
          };
        }
        return {
          status: "ok",
          text: JSON.stringify({
            messageCount: 12,
            messagesTruncated: true,
            messages: [{ body: "Synthetic thread body." }],
          }),
        };
      }
      if (name === "gmail_search_threads") {
        return {
          status: "ok",
          text: JSON.stringify({ threads: [{ subject: "One" }, { subject: "Two" }] }),
        };
      }
      if (name === "search_messages" && rejectMessagesWindow) {
        return {
          status: "unavailable",
          message: "Messages rejected the arguments.",
          messagesReadFailure: "invalid-arguments",
        };
      }
      if (name === "search_messages" && "query" in args && args.query === "fixture-host-fault") {
        return {
          status: "unavailable",
          message: "The Messages read failed unexpectedly. Try again.",
          hostFault: "async_work_scope_closed",
        };
      }
      if (name === "search_messages" && "query" in args && args.query === "door code") {
        return {
          status: "ok",
          text: JSON.stringify({
            messages: [],
            next_cursor: "1:2",
            search_incomplete: true,
            undecodable: 2,
          }),
        };
      }
      return { status: "ok", text: JSON.stringify({ messages: [] }) };
    },
    assertReleaseCurrent() {},
  };
  const tools = factory.create({
    assertInvocationCurrent() {},
    toolRuntimeBindings: { "alcove-main-connectors": binding },
  });
  assert.ok(Array.isArray(tools));
  assert.deepEqual(tools.map(({ name }) => name).toSorted(), binding.names);
  for (const name of ["count_messages", "search_messages"]) {
    const tool: AnyAgentTool | undefined = tools.find((entry) => entry.name === name);
    assert.ok(tool && isRecord(tool.parameters) && isRecord(tool.parameters.properties), name);
    for (const field of ["since", "until"]) {
      const parameter: unknown = tool.parameters.properties[field];
      assert.ok(isRecord(parameter), `${name}.${field}`);
      assert.match(
        String(parameter.description),
        /Dates use local time\. Date-times require Z or an offset \(e\.g\. 2026-01-02T15:00:00Z\)\./u,
        `${name}.${field}`,
      );
    }
  }
  const gmail = tools.find(({ name }) => name === "gmail_read_thread");
  assert.ok(gmail);
  const result = await gmail.execute("fixture-call", { threadId: "fixture-thread" });
  assert.deepEqual(result.details, { returnedCount: 1 });
  const block = result.content[0];
  assert.ok(block?.type === "text");
  const output: unknown = JSON.parse(block.text);
  assert.ok(isRecord(output));
  assert.equal(output.status, "ok");
  assert.ok(typeof output.result === "string");
  assert.match(output.result, /EXTERNAL_UNTRUSTED_CONTENT/u);
  assert.match(output.result, /Synthetic thread body\./u);
  const unavailable = await gmail.execute("fixture-refusal", { threadId: "fixture-unavailable" });
  assert.deepEqual(unavailable.details, {
    status: "unavailable",
    message: "Reconnect Gmail in Alcove Settings.",
    gmailReadFailure: "gmail-reauthorization-required",
    gmailHttpStatus: 400,
  });
  assert.deepEqual(projectGmailReadFailure(gmail.name, unavailable.details), {
    code: "gmail-reauthorization-required",
    httpStatus: 400,
  });
  const refusal = unavailable.content[0];
  assert.ok(refusal?.type === "text");
  assert.deepEqual(JSON.parse(refusal.text), {
    status: "unavailable",
    message:
      "Reconnect Gmail in Alcove Settings. Report the unavailable connection, not zero or no matches.",
  });
  for (const [name, returnedCount] of [
    ["gmail_search_threads", 2],
    ["search_messages", 0],
  ] as const) {
    const tool: AnyAgentTool | undefined = tools.find((entry) => entry.name === name);
    assert.ok(tool);
    assert.deepEqual((await tool.execute("fixture-page", {})).details, {
      returnedCount,
      ...(name === "search_messages" && { truncated: false }),
    });
  }

  const messages = tools.find(({ name }) => name === "search_messages");
  assert.ok(messages);
  lastReadArgs = undefined;
  const rejected = await messages.execute("fixture-window", { day: "today", since: "2026-12-21" });
  assert.deepEqual(rejected.details, {
    status: "unavailable",
    message: "Use day or since/until, not both. Remove day to read a custom range.",
    messagesReadFailure: "invalid-arguments",
    messagesWindowFailureCode: "mixed_window",
  });
  assert.equal(lastReadArgs, undefined);
  for (const [field, value] of [
    ["since", "2026-01-02T15:00:00"],
    ["until", "2026-01-02t15:00:00"],
  ] as const) {
    const ambiguous = await messages.execute("fixture-offsetless-window", {
      [field]: value,
    });
    assert.partialDeepStrictEqual(ambiguous.details, {
      status: "unavailable",
      messagesWindowFailureCode: `invalid_${field}`,
    });
    assert.match(
      JSON.stringify(ambiguous.content),
      /Add Z for UTC or an offset.*Current local time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}/u,
    );
    assert.equal(lastReadArgs, undefined);
  }
  const retry = { since: "2026-01-02T15:00:00Z", until: "2026-01-02T16:00:00+00:00" };
  await messages.execute("fixture-explicit-window", retry);
  assert.deepEqual(lastReadArgs, retry);
  rejectMessagesWindow = true;
  for (const [args, code] of [
    [{ day: "2026-02-31" }, "invalid_day"],
    [{ since: "2026-02-31" }, "invalid_since"],
  ] as const) {
    const invalid: typeof rejected = await messages.execute("fixture-invalid-window", args);
    assert.deepEqual(invalid.details, {
      status: "unavailable",
      message: "Messages rejected the arguments.",
      messagesReadFailure: "invalid-arguments",
      messagesWindowFailureCode: code,
      messagesWindowFailureCount: 1,
    });
    const content = invalid.content[0];
    assert.ok(content?.type === "text");
    assert.deepEqual(JSON.parse(content.text), {
      status: "unavailable",
      message: "Messages rejected the arguments.",
    });
  }
  rejectMessagesWindow = false;
  const search = await messages.execute("fixture-search", { query: "door code", day: "today" });
  assert.deepEqual(lastReadArgs, { query: "door code", day: "today" });
  assert.equal(projectHostToolResult(messages.name, search.details), "truncated");
  const page = search.content[0];
  assert.ok(page?.type === "text");
  assert.partialDeepStrictEqual(JSON.parse(page.text), {
    status: "ok",
    notice: "Search unfinished; continue with next_cursor. 2 messages could not be read.",
  });
  const noMatches = await messages.execute("fixture-no-matches", { query: "no match" });
  assert.equal(projectHostToolResult(messages.name, noMatches.details), "empty");
  const hostFault = await messages.execute("fixture-host-fault", { query: "fixture-host-fault" });
  assert.partialDeepStrictEqual(hostFault.details, { hostFault: "async_work_scope_closed" });
  const hostFaultContent = hostFault.content[0];
  assert.ok(hostFaultContent?.type === "text");
  assert.deepEqual(JSON.parse(hostFaultContent.text), {
    status: "unavailable",
    message:
      "The Messages read failed unexpectedly. Try again. Report the unavailable connection, not zero or no matches.",
  });
  const manifest = loadPluginManifest(packageRoot);
  assert.ok(manifest.ok);
  assert.deepEqual(
    manifest.manifest.contracts?.tools?.toSorted(),
    tools.map(({ name }) => name).toSorted(),
  );
  await messages.execute("fixture-handle", { handle: " +15550100 " });
  assert.deepEqual(lastReadArgs, { handle: "+15550100" });

  const topicRead = { threadId: "fixture-thread", topicIds: ["fixture-topic"] };
  assert.deepEqual((await gmail.execute("ordinary-topic-read", topicRead)).details, {
    status: "unavailable",
    message:
      "Retry without topicIds. Only Personal Connections automation runs can bind an exact read.",
    gmailReadFailure: "gmail-invalid-request",
  });
  const managedTools = factory.create({
    assertInvocationCurrent() {},
    toolRuntimeBindings: { "alcove-main-connectors": { ...binding, bindTopicReads: true } },
  });
  assert.ok(Array.isArray(managedTools));
  const managedGmail = managedTools.find(({ name }) => name === "gmail_read_thread");
  assert.ok(managedGmail);
  assert.deepEqual(managedGmail.parameters, gmail.parameters);
  assert.equal(managedGmail.description, gmail.description);
  const unlinked = await managedGmail.execute("managed-without-topic", {
    threadId: "fixture-thread",
  });
  const unlinkedBody = unlinked.content[0];
  assert.ok(unlinkedBody?.type === "text");
  assert.equal(JSON.parse(unlinkedBody.text).status, "ok");
  assert.match(unlinkedBody.text, /Synthetic thread body\./u);
  assert.deepEqual(lastReadArgs, { threadId: "fixture-thread" });
  assert.match(
    gmail.description,
    /Personal Connections: pass topicIds only to link a source for Main/u,
  );
  await managedGmail.execute("managed-topic-read", topicRead);
  assert.deepEqual(lastReadArgs, topicRead);
  const invalidTopicRead = await managedGmail.execute("invalid-topic-read", {
    threadId: "other-thread",
    topicIds: [],
  });
  assert.deepEqual(invalidTopicRead.details, {
    status: "unavailable",
    message: "Set topicIds to an array with one current topic ID.",
    gmailReadFailure: "gmail-invalid-request",
  });
  assert.deepEqual(lastReadArgs, topicRead);
  const legacyRead = { threadId: "other-thread", topicDeliveryContextId: "old-handle" };
  const legacy = await managedGmail.execute("legacy-topic-read", legacyRead);
  assert.deepEqual(legacy.details, {
    status: "unavailable",
    message: "Use topicIds with one current topic ID instead of topicDeliveryContextId.",
    gmailReadFailure: "gmail-invalid-request",
  });
  assert.deepEqual(lastReadArgs, topicRead);
});

void test("a late topic lookup cannot replace the citation from a newer exact read", async () => {
  const topic = { id: "fixture-topic", createdAtMs: 42 };
  const firstLookup = createDeferredCore<typeof topic>();
  let lookupCount = 0;
  const sources = bindPersonalConnectionsSources(Buffer.alloc(32), "fixture-run");
  const prepare = () =>
    sources.prepare(topic.id, "search_messages", async () =>
      lookupCount++ === 0 ? firstLookup.promise : topic,
    );
  const first = prepare();
  const second = await prepare();
  second(JSON.stringify({ messages: [{ message_id: 2, ts: Date.UTC(2026, 8, 2) / 1000 }] }));
  firstLookup.resolve(topic);
  const bindFirst = await first;
  bindFirst(JSON.stringify({ messages: [{ message_id: 1, ts: Date.UTC(2026, 8, 1) / 1000 }] }));
  assert.equal(sources.get(topic), "Source: 2026-09-02");
});

void test("Messages windows the reader would reject explain the exact fix", () => {
  const now = Date.UTC(2026, 11, 22, 11);
  for (const [args, problem] of [
    [{ day: "today", until: "2026-12-22" }, /^Use day or since\/until, not both\./u],
    [
      { since: "2026-12-22T10:00:00Z", until: "2026-12-22T09:00:00Z" },
      /^since must be before until: .*It is now \d{4}-\d{2}-\d{2}T/u,
    ],
    [{ since: "2026-12-22T12:00:00Z" }, /is in the future; without until the window ends now,/u],
    [{ since: "2026-12-22T12:00:00+0100" }, /is in the future/u],
    [{ since: "2026-12-22T10:00:00+01" }, undefined],
    [{ since: "2026-12-21", until: "2026-12-21" }, undefined],
    [{ since: "2026-12-22T09:30:00.25-01:30", until: "2026-12-22T11:01Z" }, undefined],
    [{ since: "last Tuesday" }, /Use YYYY-MM-DD or an ISO 8601 date-time for since/u],
    [{ day: "yesterday" }, undefined],
    [{ since: "2026-12-32" }, undefined],
    [{ since: "2026-02-30", until: "2026-03-01" }, undefined],
    [{ since: "2026-02-29T25:00Z" }, undefined],
  ] as const) {
    const found = messagesWindowProblem(args, now);
    if (problem) {
      assert.match(found?.message ?? "", problem, JSON.stringify(args));
    } else {
      assert.equal(found, undefined, JSON.stringify(args));
    }
  }
});

void test("a rejected future Messages window suggests a since that passes", () => {
  const now = Date.UTC(2026, 11, 22, 11, 50);
  const tomorrowNine = "2026-12-23T09:00:00Z";
  for (const args of [{ since: tomorrowNine }, { since: tomorrowNine, until: "2026-12-21" }]) {
    const problem = messagesWindowProblem(args, now)?.message ?? "";
    const suggested = /since "([^"]+)"/u.exec(problem)?.[1];
    assert.ok(suggested, problem);
    assert.equal(messagesWindowProblem({ since: suggested }, now), undefined, suggested);
  }
  assert.match(messagesWindowProblem({ since: tomorrowNine }, now)?.message ?? "", /day "today"/u);
  assert.equal(messagesWindowProblem({ day: "today" }, now), undefined);
});
