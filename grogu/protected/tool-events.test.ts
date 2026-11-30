import assert from "node:assert/strict";
import { test } from "node:test";
import { wrapWebContent } from "../../src/security/external-content.js";
import {
  applyActivityDurations,
  createToolTimer,
  projectScriptActivity,
  projectToolResult,
} from "./tool-events.js";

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
