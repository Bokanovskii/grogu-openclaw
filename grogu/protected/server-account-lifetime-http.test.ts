import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Check } from "typebox/value";
import { ToolInputError } from "../../src/agents/tool-input-error.js";
import { withHostSessionAccess } from "../../src/agents/tools/scoped-session-access.js";
import { createSessionsHistoryTool } from "../../src/agents/tools/sessions-history-tool.js";
import { replaceSessionEntrySync } from "../../src/config/sessions/session-accessor.js";
import { AsyncWorkScope } from "../../src/shared/async-work-scope.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import {
  describeInvalidRequest,
  memberToolSchema,
  parseRequest,
  requireShortResearchTitle,
  researchReadResult,
} from "../plugins/research-topics/schema.js";
import { ProtectedError } from "./errors.js";
import {
  MEMBER_WORKER_TOOL_RESULT_BYTES,
  MemberWorkerFailure,
  MemberWorkerRetirementError,
} from "./member-worker-contract.js";
import {
  describeHostToolValidation,
  nativeHostToolFailureReason,
  nativeSendErrorDiagnostic,
  projectNativeToolDefinitions,
  recoveredPostRefusalFailure,
} from "./native-protected-turn.js";
import { journalPublishFailure, JournalProjectionMismatch } from "./turn-diagnostics.js";

test("native send diagnostics retain useful metadata without copying input or stack paths", () => {
  const message = "Private prompt text.\n    at spoof (/tmp/dist/http.js:17:42)";
  const failure = Object.assign(new TypeError(message), {
    statusCode: 502,
    stack: [
      `TypeError: ${message}`,
      "    at privateTool (/Users/private/grogu/protected/native-protected-turn.ts:380:12)",
      "    at privateFile (/Users/private/private-file.js:1:2)",
    ].join("\n"),
  });
  assert.equal(
    nativeSendErrorDiagnostic(failure, "tool", "travel_awards"),
    "Native send: TypeError: HTTP 502: event=tool: tool=travel_awards: " +
      "stack=native-protected-turn.ts:380:12: Exception message withheld.",
  );
  Object.defineProperty(failure, "stack", {
    get: () => {
      throw new Error("Stack unavailable.");
    },
  });
  assert.equal(
    nativeSendErrorDiagnostic(failure, "tool", "travel_awards"),
    "Native send: TypeError: HTTP 502: event=tool: tool=travel_awards: Exception message withheld.",
  );
});

test("native send diagnostics include only fixed trusted sessions_send input errors", () => {
  const known = new ToolInputError("Use sessionKey, message, and optional topicIds to post.");
  assert.equal(
    nativeSendErrorDiagnostic(known, "tool", "sessions_send"),
    "Native send: ToolInputError: HTTP 400: event=tool: tool=sessions_send: " + known.message,
  );
  assert.match(
    nativeSendErrorDiagnostic(new ToolInputError("Private argument"), "tool", "sessions_send"),
    /: Exception message withheld\.$/u,
  );
  assert.match(
    nativeSendErrorDiagnostic(
      Object.assign(new Error(known.message), { status: 400 }),
      "tool",
      "sessions_send",
    ),
    /: Exception message withheld\.$/u,
  );
});

test("native sessions_send diagnostics retain the Main post refusal without its body", () => {
  for (const [code, detail] of [
    ["notification_not_requested", /: This run is set to stay quiet\./u],
    ["notification_not_useful", /: The report has only routine or internal run status\./u],
  ] as const) {
    const failure = new ProtectedError(409, code, "synthetic-private-post");
    const diagnostic = nativeSendErrorDiagnostic(failure, "tool", "sessions_send");
    assert.match(diagnostic, detail);
    assert.doesNotMatch(diagnostic, /synthetic-private-post/u);
  }
});

test("native history fits the reply budget and pages older messages from the first read", async (t) => {
  const sessionKey = "agent:main:history-target";
  const sessionId = "synthetic-transcript";
  const temp = await mkdtemp(path.join(os.tmpdir(), "native-history-"));
  t.after(async () => {
    await closeOpenClawAgentDatabasesAsync(temp);
    await rm(temp, { recursive: true, force: true });
  });
  const storePath = path.join(temp, "sessions.sqlite");
  replaceSessionEntrySync({ storePath, sessionKey }, { sessionId, updatedAt: 1 });
  const escapedText = "\u0001".repeat(5_000);
  const messages = Array.from({ length: 9 }, (_, index) => ({
    id: `message-${index}`,
    role: "user" as const,
    text: index === 0 ? escapedText : `${index} ${'🦊"\n'.repeat(750)}`,
  }));
  const tool = createSessionsHistoryTool({
    config: { session: { store: storePath } },
    agentSessionKey: sessionKey,
    callGateway: async () => assert.fail("Use the host transcript"),
  });
  await withHostSessionAccess(
    {
      assertCurrent() {},
      async revalidate() {},
      creatorProfileId: "synthetic-member",
      historyReplyMaxBytes: MEMBER_WORKER_TOOL_RESULT_BYTES,
      async resolve() {
        return { sessionKey, sessionId, agentId: "main" };
      },
      async readTranscript() {
        return messages;
      },
    },
    async () => {
      let offset: number | undefined;
      const ids: string[] = [];
      const read = async (args: { offset?: number; messageId?: string; textCursor?: string }) => {
        const reply = await tool.execute("history", { sessionKey, ...args });
        const part = reply.content[0];
        assert.ok(part?.type === "text");
        assert.ok(Buffer.byteLength(part.text) <= MEMBER_WORKER_TOOL_RESULT_BYTES);
        return JSON.parse(part.text);
      };
      do {
        const page = await read({ offset });
        assert.ok(page.messages.length > 0);
        if (offset === undefined) {
          assert.equal(page.hasMore, true);
        }
        if (page.hasMore) {
          assert.ok(page.nextOffset > (offset ?? 0));
        }
        ids.unshift(
          ...page.messages.map(
            (message: { __openclaw: { id: string } }) => message["__openclaw"].id,
          ),
        );
        offset = page.nextOffset;
      } while (offset !== undefined);
      assert.deepEqual(
        ids,
        messages.map(({ id }) => id),
      );

      const anchored = await read({ messageId: "message-4" });
      assert.ok(
        anchored.messages.some(
          (message: { __openclaw: { id: string } }) => message["__openclaw"].id === "message-4",
        ),
      );
      const first = await read({ messageId: "message-0", textCursor: "start" });
      assert.ok(first.textPage.nextCursor);
      const second = await read({ messageId: "message-0", textCursor: first.textPage.nextCursor });
      assert.equal(first.textPage.text + second.textPage.text, escapedText);
      assert.equal(second.hasMore, false);
    },
  );
});

test("native history diagnostics explain a rejected cursor without retaining its value", async () => {
  const history = createSessionsHistoryTool();
  await assert.rejects(
    history.execute("history", {
      sessionKey: "synthetic-private-session",
      textCursor: "synthetic-private-cursor",
    }),
    (error: unknown) => {
      const diagnostic = nativeSendErrorDiagnostic(error, "tool", history.name);
      assert.match(diagnostic, /ToolInputError: HTTP 400:.*textCursor requires messageId$/u);
      assert.doesNotMatch(diagnostic, /synthetic-private-/u);
      return true;
    },
  );
  assert.match(
    nativeSendErrorDiagnostic(new ToolInputError("synthetic-private-cursor"), "tool", history.name),
    /Exception message withheld\.$/u,
  );
});

test("native Research diagnostics preserve the worker refusal without the topic id", () => {
  const failure = Object.assign(new Error("updates.1 (synthetic-private-topic): private detail"), {
    code: "research-check:revision",
  });
  const diagnostic = nativeSendErrorDiagnostic(failure, "tool", "research_topics");
  assert.match(
    diagnostic,
    /Research ledger revision changed\. Reread and reconcile before editing\./u,
  );
  assert.doesNotMatch(diagnostic, /synthetic-private-topic|private detail/u);
});

test("native Research refusals the model can correct are recorded as argument failures", () => {
  const refusal = (code: string) => Object.assign(new Error("synthetic-private"), { code });
  for (const code of ["research-check:revision", "research-check:monitoringState"]) {
    assert.equal(
      nativeHostToolFailureReason("research_topics", refusal(code)),
      "invalid_arguments",
    );
  }
  const storage = new Error("synthetic-private", {
    cause: Object.assign(new Error("synthetic-private"), { code: "ERR_SQLITE_ERROR" }),
  });
  assert.equal(nativeHostToolFailureReason("research_topics", storage), "unknown");
  assert.equal(
    nativeHostToolFailureReason("sessions_send", refusal("research-check:revision")),
    "unknown",
  );
});

test("host tools report a closed work scope as interrupted", async () => {
  const scope = new AsyncWorkScope();
  await scope.drain();
  await assert.rejects(
    scope.track(() => assert.fail("Closed scope admitted a tool")),
    (error: unknown) => nativeHostToolFailureReason("automation_state", error) === "interrupted",
  );
});

test("classified result-post refusals keep a specific coarse reason", () => {
  const refused = new Error("synthetic-private");
  assert.equal(
    nativeHostToolFailureReason("sessions_send", refused, "notification_not_requested"),
    "invalid_arguments",
  );
  assert.equal(
    nativeHostToolFailureReason("sessions_send", refused, "member_inactive"),
    "permission_denied",
  );
  assert.equal(
    nativeHostToolFailureReason("sessions_send", refused, "storage_full"),
    "unavailable",
  );
  assert.equal(
    nativeHostToolFailureReason("sessions_send", refused, "post_outcome_unconfirmed"),
    "unknown",
  );
});

test("recovered result-post refusals keep a specific coarse reason", () => {
  assert.equal(recoveredPostRefusalFailure("post_not_due").reason, "invalid_arguments");
  assert.equal(
    recoveredPostRefusalFailure("notification_not_requested").reason,
    "invalid_arguments",
  );
  assert.equal(recoveredPostRefusalFailure("post_outcome_unconfirmed").reason, "unknown");
});

test("native Research diagnostics keep the nested SQLite class without its SQL or path", () => {
  const failure = new Error("synthetic-private-topic", {
    cause: Object.assign(new Error("synthetic-private-sql-and-path"), { code: "ERR_SQLITE_ERROR" }),
  });
  const diagnostic = nativeSendErrorDiagnostic(failure, "tool", "research_topics");
  assert.match(diagnostic, /The Research ledger reported a SQLite error\.$/u);
  assert.doesNotMatch(diagnostic, /synthetic-private/u);
});

test("native Research diagnostics explain duplicate update inputs without the topic id", () => {
  const update = {
    id: "synthetic-private-topic",
    expectedRevision: 1,
    changes: { priority: "low" },
  };
  assert.throws(
    () => parseRequest({ action: "update", updates: [update, update] }),
    (error: unknown) => {
      const diagnostic = nativeSendErrorDiagnostic(error, "tool", "research_topics");
      assert.match(diagnostic, /Each topic id may appear once in updates\./u);
      assert.doesNotMatch(diagnostic, /synthetic-private/u);
      return true;
    },
  );
});

test("native Research diagnostics explain invalid titles and missing topics without input values", () => {
  const privateInput = "synthetic-private";
  const cases = [
    {
      call: () =>
        requireShortResearchTitle({ action: "add", id: privateInput, title: privateInput }),
      reason: /Use a plain Research title of 2–5 words/u,
    },
    {
      call: () => researchReadResult({ action: "lookup", id: privateInput }, []),
      reason: /Unknown research topic\. Use lookup to find its id\./u,
    },
  ];
  for (const { call, reason } of cases) {
    assert.throws(call, (error: unknown) => {
      const diagnostic = nativeSendErrorDiagnostic(error, "tool", "research_topics");
      assert.match(diagnostic, reason);
      assert.doesNotMatch(diagnostic, /synthetic-private/u);
      return true;
    });
  }
});

test("native send diagnostics distinguish worker refusal from failed retirement", () => {
  const primary = new MemberWorkerFailure("not-ready", "native.exchange");
  const settlement = new MemberWorkerFailure("not-found", "workspace.close");
  const diagnostic = nativeSendErrorDiagnostic(
    new MemberWorkerRetirementError(primary, settlement),
  );
  assert.match(diagnostic, /primary=Script worker: not-ready \(native\.exchange\)/u);
  assert.match(diagnostic, /retirement=Script worker: not-found \(workspace\.close\)/u);
});

test("native session diagnostics do not log model-facing Research handle guidance", () => {
  const error = new ToolInputError(
    "Replace contextId with topicIds containing one current topic ID.",
  );
  assert.match(
    nativeSendErrorDiagnostic(error, "tool", "sessions_send"),
    /: Exception message withheld\.$/u,
  );
});

test("native send diagnostics name a terminal journal mismatch without copying its cause", () => {
  const mismatch = new JournalProjectionMismatch("terminal_text");
  const wrapper = new Error("Synthetic private reply text", { cause: mismatch });
  const diagnostic = nativeSendErrorDiagnostic(
    wrapper,
    "complete",
    undefined,
    journalPublishFailure(mismatch),
  );
  assert.match(diagnostic, /The SDK final reply did not match the sealed journal\.$/u);
  assert.doesNotMatch(diagnostic, /Synthetic private reply text|Exception message withheld/u);
});

test("the native SDK projection separates Research edits, checks, and monitoring", () => {
  const definitions = [
    {
      name: "research_topics",
      description: "Maintain Research topics",
      parameters: memberToolSchema,
    },
  ];
  const [tool] = projectNativeToolDefinitions(definitions);
  const [producerTool] = projectNativeToolDefinitions(definitions, true);
  assert.ok(tool);
  assert.ok(producerTool);
  assert.equal(Check(tool.parameters, { action: "due" }), true);
  assert.equal(Check(producerTool.parameters, { action: "due" }), false);
  assert.equal(Check(producerTool.parameters, { action: "list" }), true);
  const id = "museum-hours";
  const edit = { id, changes: { notes: "Revised hours." } };
  for (const input of [
    { action: "add", title: "Museum hours", completionRule: "New hours are published." },
    { action: "lookup", id },
    { action: "complete", completions: [{ id, reason: "The museum published its new hours." }] },
    { action: "update", updates: [edit] },
    { action: "record_check", checks: [{ id, observation: "No new hours." }] },
    {
      action: "record_check",
      checks: [{ id, nextCheck: { atMs: 2_000, reason: "The bulletin is due." } }],
    },
    { action: "merge", merges: [{ ...edit, sourceId: "duplicate-hours" }] },
  ]) {
    assert.equal(Check(tool.parameters, input), true, input.action);
  }
  for (const fields of [
    { changes: { observation: "No new hours." } },
    { expiresAtMs: 2_000 },
    { nextCheck: { atMs: 2_000 } },
    { nextCheck: { reason: "The bulletin is due." } },
    { workState: "ready", monitoringReason: "Conflicting state." },
    { notes: "An edit, not a check." },
    { revision: 1 },
  ]) {
    assert.equal(
      Check(tool.parameters, { action: "record_check", checks: [{ id, ...fields }] }),
      false,
      Object.keys(fields).join(", "),
    );
  }
  assert.equal(
    Check(tool.parameters, {
      action: "update",
      updates: [{ id, changes: { notes: "x".repeat(2_001) } }],
    }),
    false,
  );
});

void test("full Research batch lookup names the supported one-topic and summary forms", () => {
  assert.throws(
    () => parseRequest({ action: "lookup", ids: ["topic-1", "topic-2"], full: true }, true),
    /Invalid: full .*For full:true, send one ID as id\. For several summaries, send ids and omit full/u,
  );
});

test("invalid research arguments name the failing field of the requested action", () => {
  const singleton = { action: "lookup", ids: ["topic-1"], full: true };
  assert.equal(Check(memberToolSchema, singleton), true);
  assert.deepEqual(parseRequest(singleton, true), { action: "lookup", id: "topic-1", full: true });
  const batch = { ...singleton, ids: ["topic-1", "topic-2"] };
  assert.equal(Check(memberToolSchema, batch), false);
  assert.throws(() => parseRequest(batch, true), /Invalid: full .*For full:true, send one ID/u);
  assert.deepEqual(
    describeHostToolValidation(
      memberToolSchema,
      batch,
      (facts) => assert.equal(facts.argument_field, "full"),
      undefined,
      undefined,
      true,
    ),
    { field: "full", validationIssue: { rule: "const" } },
  );
  const empty = { action: "lookup", ids: [] };
  assert.equal(
    describeHostToolValidation(memberToolSchema, empty, undefined, undefined, undefined, true)
      .field,
    "ids",
  );
  const update = {
    action: "update",
    updates: [{ id: "topic-1", expectedRevision: 1, changes: { observation: "x".repeat(2_001) } }],
    reason: "Synthetic rejected value.",
    syntheticPrivateField: true,
  };
  assert.deepEqual(describeHostToolValidation(memberToolSchema, update), {
    field: "updates",
    validationIssue: {
      rule: "maxLength",
      fieldPath: "updates.changes.observation",
      size: 2001,
      limit: 2000,
    },
  });
  assert.deepEqual(
    describeHostToolValidation(memberToolSchema, {
      action: "update",
      updates: [{ id: "topic-1", changes: { observation: "ok" } }],
    }),
    {
      field: "updates",
      validationIssue: { rule: "required", fieldPath: "updates.expectedRevision" },
    },
  );
  const detail = describeInvalidRequest(update, "telemetry");
  assert.match(detail, /updates\.0\.changes\.observation.{0,55}2000/u);
  assert.match(detail, /Unknown: reason, 1 unexpected field\./u);
  assert.doesNotMatch(detail, /syntheticPrivateField|Synthetic rejected value|topic-1|x{100}/u);
  assert.match(
    describeInvalidRequest(update, "member-reply"),
    /updates\.0\.changes\.observation was 2001 UTF-8 bytes; shorten it to at most 1200 UTF-8 bytes/u,
  );
  assert.deepEqual(
    describeHostToolValidation(memberToolSchema, { action: "lookup", queries: [] }),
    {
      field: "queries",
      validationIssue: { rule: "minItems", size: 0, limit: 1 },
    },
  );
  describeHostToolValidation(
    memberToolSchema,
    {
      action: "update",
      updates: [
        { id: "topic-1", expectedRevision: 1, changes: { privateSubmittedKey: "private value" } },
      ],
    },
    (facts) =>
      assert.deepEqual(facts, {
        argument_code: "additionalProperties",
        argument_field: "unknown_field",
        argument_location: "updates.changes",
      }),
  );
});

test("Research refusals name known fields and tell models how to close a topic", () => {
  const recordCheck = (key: string) => ({
    action: "record_check",
    id: "topic",
    expectedRevision: 1,
    operationId: "fixture",
    [key]: "private",
  });
  const update = (key: string) => ({
    action: "update",
    updates: [{ id: "topic", expectedRevision: 1, changes: { [key]: "private" } }],
  });
  assert.match(
    describeInvalidRequest(update("status"), "member-reply"),
    /updates\.0\.changes\.status.*\{action:"complete", completions:\[\{id, expectedRevision, reason\}\]\}.*look up the topic/u,
  );
  for (const [input, field, location] of [
    [{ action: "lookup", queries: ["Topic"], id: "topic" }, "id", "id"],
    [{ action: "lookup", privateSubmittedKey: "private" }, "unknown_field", "root"],
    [recordCheck("reason"), "reason", "reason"],
    [recordCheck("privateSubmittedKey"), "unknown_field", "root"],
    [update("reason"), "reason", "updates.changes"],
    [update("status"), "status", "updates.changes"],
    [update("nextCheck"), "nextCheck", "updates.changes"],
    [update("privateSubmittedKey"), "unknown_field", "updates.changes"],
  ] as const) {
    assert.throws(() => parseRequest(input));
    let recorded: unknown;
    describeHostToolValidation(
      memberToolSchema,
      input,
      (facts) => (recorded = facts),
      undefined,
      undefined,
      true,
    );
    assert.deepEqual(recorded, {
      argument_code: "additionalProperties",
      argument_field: field,
      argument_location: location,
    });
  }
});
