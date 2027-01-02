import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  assertLiveLane,
  laneIdentity,
  loadPackagedLaneClient,
  RELEASE_STOP_SUMMARY,
  rerunFailures,
  toolCoverage,
} from "./candidate-tool-rerun-proof.mjs";

const call = (tool, status = "done", atMs = 1) => ({
  type: "tool.call",
  atMs,
  facts: { tool, status, duration_ms: 1 },
});
const timing = (atMs, ending, interruption_reason) => ({
  type: "turn.timing",
  atMs,
  facts: { ending, ...(interruption_reason && { interruption_reason }) },
});
const fullTools = ["web_search", "web_fetch", "create", "view", "bash", "research_topics"];
const trace = (events, outcome = "completed") => ({ run: { outcome }, events });

test("rerun proof loads the client from the admitted host in either release layout", async (t) => {
  const host = mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "alcove-rerun-client-"));
  t.after(() => rmSync(host, { recursive: true, force: true }));
  const deploy = path.join(host, "grogu/deploy");
  mkdirSync(path.join(deploy, "proof"), { recursive: true });
  writeFileSync(
    path.join(deploy, "candidate-proof-lane-client.mjs"),
    "export const layout = 'predecessor';",
  );
  assert.equal((await loadPackagedLaneClient(host)).layout, "predecessor");
  writeFileSync(
    path.join(deploy, "proof/candidate-proof-lane-client.mjs"),
    "export const layout = 'current';",
  );
  assert.equal((await loadPackagedLaneClient(host)).layout, "current");
});

test("tool coverage passes only with a completed call for every capability", () => {
  assert.deepEqual(toolCoverage(trace(fullTools.map((tool) => call(tool)))).failures, []);
  assert.deepEqual(
    toolCoverage(trace(fullTools.filter((tool) => tool !== "view").map((tool) => call(tool))))
      .failures,
    ["no completed file_read call (view|read_file)"],
  );
  const failedFetch = fullTools.map((tool) => call(tool, tool === "web_fetch" ? "failed" : "done"));
  assert.deepEqual(toolCoverage(trace(failedFetch)).failures, [
    "no completed web_fetch call (web_fetch)",
  ]);
  assert.deepEqual(toolCoverage({ telemetry: "unavailable" }).failures, ["trace unavailable"]);
  assert.deepEqual(
    toolCoverage(
      trace(
        fullTools.map((tool) => call(tool)),
        "failed",
      ),
    ).failures,
    ["trace outcome failed"],
  );
});

const firstRunId = "11111111-2222-3333-4444-555555555555";
const rerunId = "66666666-7777-8888-9999-000000000000";
const automationId = "automation-1";
const good = () => ({
  firstRunId,
  automationId,
  marker: "RERUN-x",
  enabled: true,
  enabledAfter: true,
  topicBefore: { id: "fixture-topic", revision: "1" },
  topicObservedAtMs: 3,
  topicsAfter: [{ id: "fixture-topic", revision: "1" }],
  history: [
    {
      id: rerunId,
      trigger: "scheduled",
      status: "succeeded",
      errorCode: null,
      runChatId: "chat-2",
      queuedAtMs: 20,
      finishedAtMs: 30,
    },
    {
      id: firstRunId,
      trigger: "manual",
      status: "failed",
      errorCode: "interrupted",
      runChatId: "chat-1",
      queuedAtMs: 1,
      finishedAtMs: 10,
      diagnostics: { issue: { reason: "interrupted", summary: RELEASE_STOP_SUMMARY } },
    },
  ],
  inbox: [
    {
      runId: rerunId,
      automationId,
      resultId: "r",
      main: { chatId: "c", messageId: "m" },
      text: "RERUN-x",
    },
  ],
  mainPosts: [{ id: "m", automationId, runId: rerunId, resultId: "r", text: "RERUN-x" }],
  usageRunIds: [firstRunId, rerunId],
  feedback: {
    [firstRunId]: { status: "stopped", errorCode: "release" },
    [rerunId]: { status: "complete", errorCode: null },
  },
  firstTrace: trace(
    [
      call("research_topics"),
      call("research_topics", "done", 2),
      call("read_bash", "interrupted", 4),
      timing(1, "stopped", "release_interrupted"),
    ],
    "interrupted",
  ),
  rerunTrace: trace([call("research_topics"), call("bash"), timing(2, "complete")]),
});
const withRun = (id, change) => {
  const { history } = good();
  const run = history.find((entry) => entry.id === id);
  assert.ok(run);
  Object.assign(run, change);
  return history;
};

test("a clean rerun passes", () => {
  assert.deepEqual(rerunFailures(good()), []);
  assert.deepEqual(
    rerunFailures({
      ...good(),
      enabled: false,
      enabledAfter: false,
      history: withRun(rerunId, { trigger: "manual" }),
    }),
    [],
  );
});

test("rerun proof rejects each broken invariant", () => {
  const cases = [
    [{ history: withRun(firstRunId, { status: "succeeded" }) }, /first run/u],
    [{ history: withRun(firstRunId, { errorCode: "turn_failed" }) }, /first run/u],
    [
      { history: withRun(firstRunId, { diagnostics: { issue: { reason: "interrupted" } } }) },
      /first run/u,
    ],
    [{ history: good().history.filter(({ id }) => id !== rerunId) }, /exactly one rerun, found 0/u],
    [
      { history: [{ ...good().history[0], id: "third" }, ...good().history] },
      /exactly one rerun, found 2/u,
    ],
    [{ history: withRun(rerunId, { id: firstRunId }) }, /exactly one rerun, found 0/u],
    [{ history: withRun(rerunId, { status: "failed" }) }, /rerun \{/u],
    [{ history: withRun(rerunId, { runChatId: "chat-1" }) }, /rerun \{/u],
    [{ history: withRun(rerunId, { queuedAtMs: 5 }) }, /rerun \{/u],
    [{ history: withRun(rerunId, { trigger: "manual" }) }, /rerun \{/u],
    [{ enabledAfter: false }, /enabled=true/u],
    [{ topicBefore: { revision: "2" } }, /revision 1/u],
    [{ topicsAfter: [{ id: "fixture-topic", revision: "2" }] }, /one matching topic, unchanged/u],
    [
      { topicsAfter: [...good().topicsAfter, ...good().topicsAfter] },
      /one matching topic, unchanged/u,
    ],
    [{ usageRunIds: [firstRunId] }, /usage rows/u],
    [{ usageRunIds: [firstRunId, rerunId, `${firstRunId}:1`] }, /usage rows/u],
    [{ inbox: [...good().inbox, { ...good().inbox[0], resultId: "r2" }] }, /found 2/u],
    [{ inbox: [{ ...good().inbox[0], runId: firstRunId }] }, /from the rerun/u],
    [{ inbox: [{ ...good().inbox[0], text: "Not the marker" }] }, /from the rerun/u],
    [{ inbox: [] }, /found 0/u],
    [
      { mainPosts: [...good().mainPosts, { ...good().mainPosts[0], id: "second" }] },
      /exactly one matching message in Main history, found 2/u,
    ],
    [
      { mainPosts: [{ ...good().mainPosts[0], runId: firstRunId }] },
      /exactly one matching message in Main history/u,
    ],
    [
      { mainPosts: [{ ...good().mainPosts[0], id: "not-the-linked-message" }] },
      /exactly one matching message in Main history/u,
    ],
    [
      { feedback: { ...good().feedback, [firstRunId]: { status: "stopped", errorCode: null } } },
      /first feedback run/u,
    ],
    [{ feedback: { ...good().feedback, [rerunId]: { status: "failed" } } }, /rerun feedback run/u],
    [{ firstTrace: { telemetry: "unavailable" } }, /first run trace unavailable/u],
    [
      { firstTrace: trace([call("research_topics"), call("bash", "interrupted")]) },
      /first run turn timings/u,
    ],
    [
      {
        firstTrace: trace([...good().firstTrace.events, call("research_topics", "failed")]),
      },
      /first run research_topics calls/u,
    ],
    [
      {
        firstTrace: trace(
          good().firstTrace.events.filter(({ facts }) => facts.tool !== "read_bash"),
        ),
      },
      /no interrupted Bash work/u,
    ],
    [
      {
        firstTrace: trace(
          good().firstTrace.events.map((event) =>
            event.facts.tool === "read_bash" ? call("read_bash", "interrupted", 1) : event,
          ),
        ),
      },
      /no interrupted Bash work/u,
    ],
    [{ rerunTrace: { telemetry: "unavailable" } }, /rerun trace unavailable/u],
    [{ rerunTrace: trace(good().rerunTrace.events, "failed") }, /rerun trace outcome failed/u],
    [
      {
        rerunTrace: trace([...good().rerunTrace.events, call("research_topics", "failed")]),
      },
      /Research tool did not complete successfully/u,
    ],
    [
      {
        rerunTrace: trace([
          timing(1, "stopped", "release_interrupted"),
          ...good().rerunTrace.events,
        ]),
      },
      /rerun turn timings/u,
    ],
    [
      {
        rerunTrace: trace(
          good().rerunTrace.events.filter(({ facts }) => facts.tool !== "research_topics"),
        ),
      },
      /from the beginning/u,
    ],
    [
      {
        rerunTrace: trace(
          good().rerunTrace.events.map((event) =>
            event.facts.tool === "bash" ? call("bash", "interrupted") : event,
          ),
        ),
      },
      /no completed bash call/u,
    ],
  ];
  for (const [change, expected] of cases) {
    const failures = rerunFailures({ ...good(), ...change });
    assert.ok(
      failures.some((failure) => expected.test(failure)),
      `${JSON.stringify(change)} -> ${JSON.stringify(failures)}`,
    );
  }
});

test("lane identity requires the exact packaged host commit and pinned inputs", (t) => {
  const root = mkdtempSync(path.join(import.meta.dirname, ".candidate-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = path.join(root, "host");
  const inputs = path.join(root, "inputs");
  const hostCommit = "a".repeat(40);
  mkdirSync(path.join(host, "dist"), { recursive: true });
  mkdirSync(inputs);
  writeFileSync(
    path.join(host, "grogu-release.json"),
    JSON.stringify({ kind: "backend", sourceCommit: hostCommit }),
  );
  writeFileSync(path.join(host, "dist/build-info.json"), JSON.stringify({ commit: hostCommit }));
  const pins = JSON.stringify({ worker: "a".repeat(64), next: { kernel: "b".repeat(64) } });
  writeFileSync(path.join(inputs, "pins.json"), pins);
  const pin = createHash("sha256").update(pins).digest("hex");
  const token = "synthetic-warm-lane-token";
  const launched = {
    host,
    inputs,
    pin,
    loopbackOwnerDigest: createHash("sha256")
      .update(`alcove-loopback-owner-v1\0${token}`)
      .digest("hex"),
  };
  assert.doesNotThrow(() => assertLiveLane({ host, inputs, pin, token, launched }));
  for (const change of [
    { host: inputs },
    { inputs: host },
    { pin: "c".repeat(64) },
    { token: "other" },
  ]) {
    assert.throws(
      () => assertLiveLane({ host, inputs, pin, token, launched, ...change }),
      /running warm lane did not launch/u,
    );
  }

  assert.deepEqual(laneIdentity({ host, hostCommit, inputs, pin }), {
    hostCommit,
    pinsSha256: pin,
    worker: "a".repeat(64),
    guest: { kernel: "b".repeat(64) },
  });
  assert.throws(
    () => laneIdentity({ host, hostCommit: "0".repeat(40), inputs, pin }),
    /does not match the candidate/u,
  );
  assert.throws(() => laneIdentity({ host, hostCommit, inputs, pin: "0".repeat(64) }), /--pin/u);
  writeFileSync(
    path.join(host, "dist/build-info.json"),
    JSON.stringify({ commit: "c".repeat(40) }),
  );
  assert.throws(() => laneIdentity({ host, hostCommit, inputs, pin }), /does not match/u);
});
