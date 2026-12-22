import assert from "node:assert/strict";
import { test } from "node:test";
import { wrapWebContent } from "../../src/security/external-content.js";
import { protectedAgentTools } from "./agents.js";
import { ALCOVE_BROWSER_TOOL_NAMES } from "./alcove-browser/contract.js";
import { ATTACHMENT_TOOL_NAME } from "./attachment-tools/contract.js";
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  AUTOMATIONS_CHAT_TOOL_NAMES,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
} from "./automations-chat/contract.js";
import { MAIN_CONNECTOR_TOOL_NAMES } from "./main-connector-tools/contract.js";
import { SCRIPT_TOOL_NAMES } from "./script-tools/contract.js";
import {
  activityFailureReason,
  activityForOwner,
  activityToolName,
  applyActivityDurations,
  createToolTimer,
  mergeActivityDetail,
  projectActivity,
  projectFileOutcome,
  projectNativeBrowserActivity,
  projectNativeToolActivity,
  projectScriptActivity,
  projectToolInput,
  projectToolOutcome,
  projectToolResult,
} from "./tool-events.js";

void test("native browser targets are redacted before retention and clipped for the row", () => {
  const secret = "synthetic-password-0123456789";
  const item = projectNativeBrowserActivity(
    "browser_click",
    "call",
    "running",
    `Authorization: Bearer ${secret} ${"long description ".repeat(5)}`,
  );
  assert.ok(item?.detail?.target);
  assert.ok(!item.detail.target.includes(secret));
  const row = activityForOwner(item);
  assert.equal(row.tool, row.label);
  assert.match(row.label, /^browser_click · .+…$/u);
  assert.ok(row.label.length <= 64);
  assert.equal(row.detail, undefined);
});

void test("native browser failures read as plain sentences that keep their reason", () => {
  const timedOut = projectNativeToolActivity(
    "browser_evaluate",
    "evaluate",
    "failed",
    undefined,
    {
      stage: "evaluate",
      error: "timeout",
      pageState: "navigated",
      origin: "https://www.snow-forecast.com",
    },
    180_008,
  );
  assert.equal(
    timedOut?.detail?.target,
    "Timed out after 3 minutes while running a script on the page · Last page: https://www.snow-forecast.com",
  );
  assert.equal(activityFailureReason(timedOut.tool, timedOut.detail), "timeout");
  const hung = projectNativeToolActivity(
    "browser_evaluate",
    "evaluate",
    "failed",
    undefined,
    {
      stage: "evaluate",
      error: "page-unresponsive",
      pageState: "closed",
      origin: "https://www.snow-forecast.com",
    },
    19_023,
  );
  assert.equal(
    hung?.detail?.target,
    "Page stopped responding while running a script on the page, so Alcove closed it · Last page: https://www.snow-forecast.com",
  );
  assert.equal(activityFailureReason(hung.tool, hung.detail), "page-unresponsive");
  const restarted = projectNativeToolActivity("browser_snapshot", "snapshot", "failed", undefined, {
    stage: "snapshot",
    error: "browser-restarted",
    pageState: "closed",
  });
  assert.equal(
    restarted?.detail?.target,
    "Browser stopped responding while reading the page, so Alcove restarted it",
  );
  assert.equal(activityFailureReason(restarted.tool, restarted.detail), "browser-restarted");
  const limited = projectNativeToolActivity("browser_click", "click", "failed", undefined, {
    stage: "click",
    error: "navigation-timeout",
    pageState: "navigated",
    timeoutMs: 5000,
    origin: "https://a.test",
  });
  assert.equal(
    limited?.detail?.target,
    "Navigation timed out after 5 seconds · Last page: https://a.test",
  );
  assert.equal(
    activityForOwner(limited).tool,
    "browser_click · Navigation timed out after 5 seconds",
  );
  assert.equal(activityFailureReason(limited.tool, limited.detail), "navigation-timeout");
  const crashed = projectNativeToolActivity("browser_navigate", "nav", "failed", undefined, {
    stage: "navigate",
    error: "page-crashed",
    pageState: "requested",
    timeoutMs: 60_000,
    origin: "https://www.stevenspass.com",
  });
  assert.equal(
    crashed?.detail?.target,
    "Browser page crashed · Opening: https://www.stevenspass.com",
  );
  const unclassified = projectNativeToolActivity("browser_navigate", "odd", "failed", undefined, {
    stage: "navigate",
    error: "unknown",
    errorClass: "Error",
    errorMessage: "Error: MCP error -32603: frame was detached",
    pageState: "requested",
    timeoutMs: 60_000,
    origin: "https://www.stevenspass.com",
  });
  assert.equal(
    unclassified?.detail?.target,
    "Browser step failed while loading the page · Opening: https://www.stevenspass.com",
  );
  assert.equal(activityFailureReason(unclassified.tool, unclassified.detail), "unknown");
  // Rows saved before the sentence wording still map to their reason.
  assert.equal(
    activityFailureReason("browser_navigate", {
      target: "Error not reported · 10s limit · Last nav: https://a.test",
    }),
    "unknown",
  );
  assert.equal(
    activityFailureReason("browser_click", {
      target: "Timed out · 5s limit · Last nav: https://a.test",
    }),
    "timeout",
  );
});

void test("a failed fetch row reports its classified cause, not the SDK exception", () => {
  assert.equal(
    activityFailureReason("web_fetch", { reason: "exception", fetchFailure: "connection" }),
    "connection",
  );
  assert.equal(
    activityFailureReason("web_fetch", {
      reason: "exception",
      fetchFailure: "dns",
      httpStatus: 502,
    }),
    "http-502",
  );
});

void test("allowed member tools have a specific activity label and category", () => {
  const allowed = [
    ...protectedAgentTools,
    ATTACHMENT_TOOL_NAME,
    "memory_search",
    "memory_get",
    "memory_store",
    "research_topics",
    ...ALCOVE_BROWSER_TOOL_NAMES,
    ...SCRIPT_TOOL_NAMES,
    ...AUTOMATIONS_CHAT_TOOL_NAMES,
    ...MAIN_CONNECTOR_TOOL_NAMES,
    NEXT_CHECK_TOOL_NAME,
    NOTIFICATION_DECISION_TOOL_NAME,
    AUTOMATION_COMPLETE_TOOL_NAME,
  ];
  assert.deepEqual(
    allowed.filter((name) => {
      const activity = projectActivity(name, "call", "running");
      return !activity?.label || activity.label === "Using a tool" || !activityToolName(name);
    }),
    [],
  );
});

void test("live connector activity uses fixed labels without copying inputs or results", () => {
  const input = { query: "private query", calendarId: "private calendar", path: "/private/path" };
  const result = { results: [{ id: "private result" }], error: "private provider error" };
  for (const [name, label, tool] of [
    ["recent_messages", "Reading Messages", "Messages"],
    ["count_messages", "Counting Messages", "Messages"],
    ["search_messages", "Searching Messages", "Messages"],
    ["gmail_search_threads", "Searching Gmail", "Gmail"],
    ["calendar_list_events", "Reading calendar events", "Calendar"],
    ["provider_recent_messages", "Using a tool", undefined],
  ] as const) {
    for (const status of ["running", "done", "failed"] as const) {
      assert.deepEqual(projectActivity(name, "call", status), {
        id: "call",
        kind: "tool",
        label,
        status,
      });
    }
    assert.equal(activityToolName(name), tool);
    assert.equal(projectToolInput(name, input), undefined);
    assert.equal(projectToolOutcome(name, result), undefined);
    assert.deepEqual(projectToolResult(name, result), { sources: [], widgets: [] });
  }
});

void test("web search sources show the framed title, not the model safety frame", () => {
  const { sources } = projectToolResult("web_search", {
    results: [
      { title: wrapWebContent("OpenClaw  docs", "web_search"), url: "https://docs.openclaw.ai/" },
      { title: wrapWebContent("", "web_search"), url: "https://example.com/empty" },
      { title: "Plain title", url: "https://example.com/plain" },
    ],
  });
  assert.deepEqual(sources, [
    { url: "https://docs.openclaw.ai/", title: "OpenClaw docs" },
    { url: "https://example.com/empty", title: "example.com" },
    { url: "https://example.com/plain", title: "Plain title" },
  ]);
});

void test("tool timer reports each finished call once, under its kind", () => {
  let clock = 0;
  const finished: Array<[string, number]> = [];
  const observe = createToolTimer(
    (kind, durationMs) => finished.push([kind, durationMs]),
    () => clock,
  );
  observe({ phase: "start", name: "web_search", toolCallId: "a" });
  clock = 40;
  observe({ phase: "start", name: "web_fetch", toolCallId: "b" });
  clock = 100;
  observe({ phase: "update", name: "web_search", toolCallId: "a" });
  assert.equal(observe({ phase: "result", name: "web_search", toolCallId: "a" }), 100);
  clock = 130.25;
  // A failed call still took time, but a repeated or unmatched result and a call without an id do not count.
  assert.equal(observe({ phase: "result", name: "web_fetch", toolCallId: "b", isError: true }), 90);
  for (const unmeasured of [
    { phase: "result", name: "web_fetch", toolCallId: "b" },
    { phase: "result", name: "web_fetch", toolCallId: "never-started" },
    { phase: "start", name: "web_fetch" },
    { phase: "result", name: "web_fetch" },
  ]) {
    assert.equal(observe(unmeasured), undefined);
  }
  assert.deepEqual(finished, [
    ["search", 100],
    ["fetch", 90.25],
  ]);
});

void test("saved durations attach only to finished steps with a valid measurement", () => {
  const activity = [
    { id: "a", kind: "search", label: "Searching the web", status: "done" },
    { id: "b", kind: "fetch", label: "Fetching a source", status: "running" },
    { id: "c", kind: "tool", label: "Reading a skill", status: "failed" },
    { id: "d", kind: "tool", label: "Saving a memory", status: "done" },
  ] as const;
  assert.deepEqual(
    applyActivityDurations(activity, { a: 120, b: 5, c: -1, toString: 3 }).map(
      (item) => item.durationMs,
    ),
    [120, undefined, undefined, undefined],
  );
  assert.deepEqual(applyActivityDurations(activity, undefined), activity);
});

void test("only committed generic file results publish durable references", () => {
  const artifact = {
    id: "artifact-00000000-0000-4000-8000-000000000001",
    version: "1",
    updatedAt: 1,
    chatIds: [],
    kind: "file",
    name: "report.txt",
    size: 0,
  };
  assert.deepEqual(projectToolResult("file", { artifact, writeApplied: true }).files, [
    { id: artifact.id, version: "1", name: "report.txt", size: 0 },
  ]);
  assert.equal(projectToolResult("file", { artifact, writeApplied: false }).files, undefined);
  assert.equal(
    projectToolResult("file", { artifact, writeApplied: true, temporary: true }).files,
    undefined,
  );
  assert.equal(projectToolResult("other", { artifact, writeApplied: true }).files, undefined);
});

void test("script activity exposes bounded inert output and exact byte positions", () => {
  const text = "€<script>alert(1)</script>";
  const totalBytes = Buffer.byteLength(text);
  assert.deepEqual(projectScriptActivity("script_output", { text, offset: 0, totalBytes }), {
    kind: "output",
    text,
    offset: 0,
    totalBytes,
  });
  assert.equal(
    projectScriptActivity("script_output", {
      text,
      offset: 0,
      totalBytes: text.length,
    }),
    undefined,
  );
  assert.equal(
    projectScriptActivity("script_output", {
      text,
      offset: 0,
      totalBytes: totalBytes + 1,
      nextOffset: text.length,
    }),
    undefined,
  );
  assert.equal(
    projectScriptActivity("script_output", {
      text: "😀".repeat(16000),
      offset: 0,
      totalBytes: 64000,
    }),
    undefined,
  );
  assert.equal(projectScriptActivity("web_fetch", { text, offset: 0, totalBytes }), undefined);
  assert.deepEqual(
    projectScriptActivity("script_execute", undefined, [
      { type: "text", text: "Worker cleanup is pending." },
      { type: "image", data: "not-an-error-message" },
    ]),
    { kind: "error", text: "Worker cleanup is pending." },
  );
  const failure = projectScriptActivity("script_execute", undefined, [
    { type: "text", text: "x".repeat(4000) },
  ]);
  assert.ok(failure?.kind === "error");
  assert.equal(failure.text.length, 2000);
});

void test("step details follow one reviewed rule per tool and never copy raw input", () => {
  const secret = "sk-proj-" + "a".repeat(40);
  assert.deepEqual(projectToolInput("web_search", { query: `  weather\n in   Seattle ` }), {
    query: "weather in Seattle",
  });
  assert.doesNotMatch(
    JSON.stringify(projectToolInput("memory_search", { query: `key ${secret}` })),
    /a{40}/u,
  );
  assert.equal(projectToolInput("web_search", { query: "q".repeat(500) })?.query?.length, 200);
  assert.deepEqual(
    projectToolInput("web_fetch", {
      url: `https://user:pass@docs.example.com:8443/private/${secret}?token=${secret}#frag`,
    }),
    { target: "docs.example.com:8443" },
  );
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "not a url", 42]) {
    assert.equal(projectToolInput("browser_open", { url }), undefined);
  }
  assert.deepEqual(projectToolInput("skills_read", { name: "travel-planning" }), {
    skill: "travel-planning",
  });
  assert.deepEqual(projectToolInput("file", { action: "rename", filename: "private.txt" }), {
    action: "rename",
  });
  assert.equal(projectToolInput("file", { action: "chmod" }), undefined);
  for (const [name, args] of [
    ["sessions_send", { sessionKey: "agent:main:secret", message: "private" }],
    ["memory_store", { text: "private note" }],
    ["show_widget", { title: "Private title" }],
    ["unknown_tool", { query: "q" }],
  ] as const) {
    assert.equal(projectToolInput(name, args), undefined);
  }
  assert.equal(activityToolName("web_search"), "Web search");
  assert.equal(activityToolName("unknown_tool"), undefined);
});

void test("step outcomes report exact result counts and HTTP status only", () => {
  assert.deepEqual(projectToolOutcome("web_search", { results: [{}, {}, {}] }), { count: 3 });
  assert.deepEqual(projectToolOutcome("memory_search", { results: [] }), { count: 0 });
  assert.equal(
    projectToolOutcome("sessions_search", { results: Array.from({ length: 1001 }, () => ({})) }),
    undefined,
  );
  assert.deepEqual(projectToolOutcome("web_fetch", { status: 404, title: "Private" }), {
    httpStatus: 404,
  });
  assert.equal(projectToolOutcome("web_fetch", { status: 42 }), undefined);
  assert.equal(projectToolOutcome("file", { artifact: { name: "private.txt" } }), undefined);
  assert.deepEqual(
    mergeActivityDetail({ query: "q" }, { count: 2 }, undefined, { failure: "interrupted" }),
    { query: "q", count: 2, failure: "interrupted" },
  );
});

void test("a file step names only the committed file's base name", () => {
  const artifact = {
    kind: "file",
    id: "art_synthetic",
    version: "1",
    name: "nested/dir\\report.pdf",
  };
  const outcome = (details: unknown) => projectFileOutcome("file", details);
  assert.equal(outcome({ deletedId: "art_synthetic", writeApplied: true }), undefined);
  assert.equal(projectFileOutcome("web_fetch", { artifact, writeApplied: true }), undefined);
  assert.equal(
    outcome({ artifact: { ...artifact, kind: "widget" }, writeApplied: true }),
    undefined,
  );
});
