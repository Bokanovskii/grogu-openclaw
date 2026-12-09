import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { INLINE_PNG_BASE64 } from "../../src/gateway/server-methods/chat-message.test-fixtures.js";
import { createTestPluginApi } from "../../src/plugin-sdk/plugin-test-api.js";
import type { OpenClawPluginToolFactory } from "../../src/plugins/tool-types.js";
import { ATTACHMENT_TOOL_NAME, AttachmentReadSchema } from "./attachment-tools/contract.js";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./automations-chat/contract.js";
import { createNotificationDecisionTool } from "./automations-chat/notification-decision.js";
import { createProtectedScriptBroker, type ScriptInvocation } from "./member-scripts.js";
import {
  MEMBER_WORKER_CHUNK_BYTES,
  MemberWorkerConnectionLost,
  MemberWorkerFailure,
  NATIVE_WORKSPACE_PUBLICATION_TOOL,
  OWNER_WORKER_EXTENDED_PROMPT,
  type MemberWorkerControl,
  type MemberWorkerRequest,
} from "./member-worker-contract.js";
import { SCRIPT_PLUGIN_ID } from "./script-tools/contract.js";
import scriptPlugin from "./script-tools/index.js";
import { projectToolResult } from "./tool-events.js";

function fixture(
  reply?: (
    request: MemberWorkerRequest,
    warmLease?: Parameters<MemberWorkerControl["exchange"]>[4],
  ) => Promise<object | undefined>,
  makeBroker = createProtectedScriptBroker,
  supportsNetworklessExecution?: MemberWorkerControl["supportsNetworklessExecution"],
  ownerCopilot?: {
    ready: boolean;
    scriptsReady?: boolean;
    scheduledReady?: boolean;
    researchReady?: boolean;
    memberContextReady?: boolean;
    documentsReady?: boolean;
  },
  beforeDispatch?: (request: MemberWorkerRequest) => Promise<void>,
) {
  const calls: MemberWorkerRequest[] = [];
  const statuses = new Map<string, "running" | "exited">();
  const errors: unknown[] = [];
  const control: MemberWorkerControl = {
    supportsNetworklessExecution,
    supportsOwnerCopilot: ownerCopilot ? async () => ownerCopilot.ready : undefined,
    supportsOwnerScripts: ownerCopilot ? async () => ownerCopilot.scriptsReady === true : undefined,
    supportsOwnerScheduled: ownerCopilot?.scheduledReady ? async () => true : undefined,
    supportsOwnerResearch: ownerCopilot?.researchReady ? async () => true : undefined,
    supportsOwnerMemberContext: ownerCopilot?.memberContextReady ? async () => true : undefined,
    supportsOwnerDocuments: ownerCopilot?.documentsReady ? async () => true : undefined,
    async exchange(request, assertCurrent, _signal, onDispatch, warmLease) {
      assertCurrent();
      if (beforeDispatch) {
        await beforeDispatch(request);
        assertCurrent();
      }
      onDispatch?.();
      calls.push(request);
      let result: object;
      const override = await reply?.(request, warmLease);
      if (override !== undefined) {
        result = override;
      } else {
        switch (request.op) {
          case "readiness":
          case "readiness.networkless":
            result = { ready: true };
            break;
          case "workspace.open":
            result = { opened: true };
            break;
          case "workspace.write":
            result = {
              nextOffset: request.offset + Buffer.from(request.data, "base64").length,
              complete:
                request.offset + Buffer.from(request.data, "base64").length === request.totalBytes,
            };
            break;
          case "workspace.read":
          case "workspace.output": {
            const bytes = Buffer.from('<script>alert("inert")</script>\n', "utf8");
            result = { data: bytes.toString("base64"), eof: true, totalBytes: bytes.length };
            break;
          }
          case "workspace.edit":
            result = { writtenBytes: 3 };
            break;
          case "workspace.execute":
          case "workspace.executeLocal":
            result = { accepted: true };
            break;
          case "workspace.status":
            result = {
              state: statuses.get(request.jobId) ?? "running",
              settled: statuses.get(request.jobId) === "exited",
              executionSettled: statuses.get(request.jobId) === "exited",
              workspaceClosed: false,
              exitCode: statuses.get(request.jobId) === "exited" ? 0 : null,
              textBytes: 32,
              textTruncated: false,
            };
            break;
          case "workspace.cancel":
            result = { cancelRequested: true, settled: true };
            break;
          case "workspace.close":
            result = { closing: true, settled: true };
            break;
          case "network.exchange":
            result = { messages: [] };
            break;
          default:
            assert.fail(`Unexpected worker operation: ${request.op}`);
        }
      }
      assertCurrent();
      return {
        version: request.version,
        requestId: request.requestId,
        op: request.op,
        ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
        ...("jobId" in request ? { jobId: request.jobId } : {}),
        ...(request.op === "network.exchange"
          ? { channelId: request.channelId, networkVersion: request.networkVersion }
          : {}),
        ...result,
      };
    },
  };
  const broker = makeBroker({
    enabled: true,
    ownerCopilotEnabled: ownerCopilot !== undefined,
    control,
    onCleanupError: (error) => errors.push(error),
  });
  return { broker, calls, statuses, errors };
}

test("guest health performs a new readiness exchange after script startup without changing admission", async () => {
  let refuse = false;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness" && refuse) {
      return { error: "not-ready" };
    }
    return undefined;
  });
  try {
    await broker.start();
    refuse = true;
    await assert.rejects(broker.probeGuestReadiness(new AbortController().signal));
    assert.equal(broker.availability().available, true);
    refuse = false;
    await broker.probeGuestReadiness(new AbortController().signal);
    assert.deepEqual(
      calls.map(({ op }) => op),
      ["readiness", "readiness", "readiness"],
    );
  } finally {
    await broker.shutdown();
  }
});

test("native journal routing refuses unsupported, older or replaced media before opening a workspace", async () => {
  const bootGeneration = randomUUID();
  for (const journalReadiness of [
    { error: "not-ready" },
    { ready: true, bootGeneration },
    { ready: true, bootGeneration: randomUUID(), journalRouting: true },
  ]) {
    const { broker, calls } = fixture(async (request) => {
      if (request.op === "readiness.native") {
        return { ready: true, bootGeneration };
      }
      if (request.op === "readiness.nativeJournal") {
        assert.equal(request.journalRouting, true);
        return journalReadiness;
      }
      return undefined;
    });
    const { scope } = invocation();
    await assert.rejects(
      broker.openNativeCopilot(
        scope,
        {
          type: "open",
          sessionId: randomUUID(),
          model: "grogu-journal",
          github: null,
          sparky: null,
          historyOnly: true,
        },
        undefined,
        undefined,
        undefined,
        undefined,
        async () => assert.fail("A journal lease was prepared without current guest support."),
      ),
    );
    assert.equal(calls.at(-1)?.op, "readiness.nativeJournal");
    assert.ok(calls.every(({ op }) => op.startsWith("readiness")));
  }
});

test("native Main Send uses a restored spare and refills the empty slot after settlement", async (t) => {
  const bootGeneration = randomUUID();
  const sdkSessionId = randomUUID();
  const leaseId = randomUUID();
  const generation = randomUUID();
  const scope = invocation().scope;
  const github = { kind: "delegated-copilot", token: "github_pat_synthetic_only" } as const;
  const operations: string[] = [];
  const emptyJobs = new Set<string>();
  const emptyOpenStarted = Promise.withResolvers<void>();
  const settleSuperseded = Promise.withResolvers<void>();
  const finishRestoreOpen = Promise.withResolvers<void>();
  let supersededWorkspace: string | undefined;
  let supersededClosing = false;
  let supersededSettled = false;
  const data = Buffer.from("abc");
  const digest = createHash("sha256").update(data).digest("hex");
  const fixtureFiles = [
    { name: "events.jsonl" as const, bytes: 3, sha256: digest },
    { name: "workspace.yaml" as const, bytes: 3, sha256: digest },
  ];
  const { broker, errors } = fixture(async (request, warmLease) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, bootGeneration, warmAdmission: true };
      case "readiness.nativeJournal":
        assert.ok(warmLease && "background" in warmLease && warmLease.background);
        return { ready: true, bootGeneration, journalRouting: true };
      case "native.start":
        assert.equal(request.expectedBootGeneration, bootGeneration);
        if (!request.journal || !("restore" in request.journal) || !request.journal.restore) {
          assert.ok(request.journal);
          emptyJobs.add(request.jobId);
          supersededWorkspace ??= request.workspaceId;
          return { accepted: true };
        }
        assert.equal(
          supersededSettled,
          true,
          "Settle the empty spare before starting its replacement.",
        );
        assert.deepEqual(request.journal, { sessionId: sdkSessionId, leaseId, restore: true });
        return { accepted: true };
      case "native.journal.restore":
        assert.equal(request.leaseId, leaseId);
        operations.push(request.name);
        return { nextOffset: 3, complete: true };
      case "native.claim":
        operations.push("claimed");
        return { claimed: true };
      case "native.exchange":
        if (emptyJobs.has(request.jobId)) {
          if (request.workspaceId === supersededWorkspace) {
            emptyOpenStarted.resolve();
            return { admitted: true, frame: null };
          }
          return {
            admitted: true,
            frame:
              request.frame?.type === "open"
                ? { type: "ready", prepareSdk: true, retainedState: true }
                : null,
          };
        }
        if (request.frame?.type === "open") {
          assert.equal(request.frame.sessionId, sdkSessionId);
          assert.equal(request.frame.prepareSdk, true);
          operations.push("prepared");
          await finishRestoreOpen.promise;
          return {
            admitted: true,
            frame: { type: "ready", retainedState: true, prepareSdk: true },
          };
        }
        if (request.frame?.type === "turn") {
          operations.push("model completed");
          return {
            admitted: true,
            frame: { type: "complete", turnId: request.frame.turnId, text: "Synthetic reply." },
          };
        }
        if (request.frame?.type === "close") {
          operations.push("closed SDK");
        }
        return { admitted: true, frame: null };
      case "workspace.status":
        if (!emptyJobs.has(request.jobId)) {
          operations.push("worker settled");
        }
        return {
          state: "exited",
          settled: true,
          executionSettled: true,
          workspaceClosed: false,
          exitCode: 0,
          textBytes: 0,
          textTruncated: false,
        };
      case "native.journal.manifest":
        assert.equal(request.leaseId, leaseId);
        assert.equal(request.expectedBootGeneration, bootGeneration);
        operations.push("manifest");
        return { leaseId, sdkSessionId, files: fixtureFiles };
      case "workspace.close":
        if (request.workspaceId === supersededWorkspace) {
          supersededClosing = true;
          await settleSuperseded.promise;
          supersededSettled = true;
        }
        return { closing: true, settled: true };
      default:
        return undefined;
    }
  });
  t.after(async () => {
    settleSuperseded.resolve();
    finishRestoreOpen.resolve();
    await broker.shutdown();
  });

  await t.test(
    "the admitted Main history editor dispatches native import and truncate on the same job",
    async () => {
      const editorBoot = randomUUID();
      const editorSession = randomUUID();
      const editorLease = randomUUID();
      const { scope: editorScope } = invocation();
      const frames: string[] = [];
      let startedJob: string | undefined;
      const { broker: editor } = fixture(async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true, bootGeneration: editorBoot };
          case "readiness.nativeJournal":
            return { ready: true, bootGeneration: editorBoot, journalRouting: true };
          case "native.start":
            assert.deepEqual(request.journal, {
              sessionId: editorSession,
              leaseId: editorLease,
              restore: false,
            });
            assert.deepEqual(Object.keys(request.journal ?? {}).toSorted(), [
              "leaseId",
              "restore",
              "sessionId",
            ]);
            startedJob = request.jobId;
            return { accepted: true };
          case "native.exchange":
            assert.equal(request.jobId, startedJob);
            if (request.frame?.type === "open") {
              return { admitted: true, frame: { type: "ready", retainedState: true } };
            }
            if (request.frame?.type === "historyImport") {
              frames.push("historyImport");
              return {
                admitted: true,
                frame: { type: "historyImported", turnId: request.frame.turnId },
              };
            }
            if (request.frame?.type === "historyTruncate") {
              frames.push("historyTruncate");
              return {
                admitted: true,
                frame: { type: "historyTruncated", turnId: request.frame.turnId, eventsRemoved: 2 },
              };
            }
            return { admitted: true, frame: null };
          default:
            return undefined;
        }
      });
      const session = await editor.openNativeCopilot(
        editorScope,
        {
          type: "open",
          historyOnly: true,
          sessionId: editorSession,
          model: "grogu-journal",
          github: null,
          sparky: null,
        },
        undefined,
        undefined,
        undefined,
        undefined,
        async () => ({ sdkSessionId: editorSession, leaseId: editorLease }),
      );
      try {
        assert.ok(session.importHistoryMessage && session.truncateHistory);
        await session.importHistoryMessage({
          role: "assistant",
          messageId: randomUUID(),
          text: "Synthetic result.",
        });
        await session.truncateHistory(randomUUID());
        assert.deepEqual(frames, ["historyImport", "historyTruncate"]);
      } finally {
        await session.close();
      }
    },
  );
  broker.requestHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    undefined,
    { generation: null },
    true,
  );
  await emptyOpenStarted.promise;
  assert.equal(emptyJobs.size, 1);
  assert.deepEqual(errors, []);
  const journal = {
    generation,
    withRestore(open) {
      return open(async (worker) => ({
        sdkSessionId,
        leaseId,
        lease: {
          ...worker,
          leaseId,
          profileId: scope.memberId,
          chatId: scope.sessionId,
          lifecycleRevision: randomUUID(),
          expected: { generation, sdkSessionId },
        },
        restore: {
          files: fixtureFiles,
          async read() {
            return { data, totalBytes: data.length, eof: true };
          },
        },
      }));
    },
  } satisfies NonNullable<Parameters<typeof broker.requestHot>[6]>;
  broker.requestHot(scope, "binding", "fixture", github, undefined, undefined, journal, true);
  await setImmediate();
  assert.equal(supersededClosing, true, "Do not wait for the stale SDK open to become ready.");
  assert.equal(operations.length, 0, "Do not start a second spare before close settles.");
  settleSuperseded.resolve();
  await setImmediate();
  const firstClaim = broker.takeReadyHot(
    scope,
    "binding",
    "another-model",
    github,
    undefined,
    generation,
  );
  assert.deepEqual(
    await broker.takeReadyHot(scope, "binding", "fixture", github, undefined, randomUUID()),
    { outcome: "binding-mismatch" },
  );
  finishRestoreOpen.resolve();
  const hot = await firstClaim;
  assert.equal(hot.outcome, "ready", "A different journal must not displace the waiting Send.");
  const { session } = hot;
  try {
    assert.ok(session.restoredJournal);
    assert.equal(session.restoredJournal.restoredLease.expected?.generation, generation);
    assert.deepEqual(session.restoredJournal.readWorkerFence(), session.restoredJournal.worker);
    assert.equal(await session.claim(scope), true);
    const answer = await session.send({
      turn: {
        model: "fixture",
        prompt: "Synthetic request.",
        tools: [],
        clientTurnId: randomUUID(),
      },
      authority: scope,
      onEvent: () => assert.fail("The fixture has no intermediate output."),
      onTool: () => assert.fail("The fixture has no tools."),
      async commitJournal(sealed, text) {
        assert.deepEqual(sealed.manifest, { leaseId, sdkSessionId, files: fixtureFiles });
        assert.equal(text, "Synthetic reply.");
        operations.push("published");
      },
    });
    assert.deepEqual(answer, { type: "complete", text: "Synthetic reply." });
    assert.equal(emptyJobs.size, 1, "The replacement must not compete with the restored Send.");
    assert.deepEqual(operations, [
      "events.jsonl",
      "workspace.yaml",
      "prepared",
      "claimed",
      "model completed",
      "closed SDK",
      "worker settled",
      "manifest",
      "published",
    ]);
  } finally {
    await session.close();
  }
  await setImmediate();
  const next = await broker.takeReadyHot(scope, "binding", "fixture", github);
  assert.equal(next.outcome, "ready");
  try {
    assert.equal(emptyJobs.size, 2);
    assert.ok(next.session.freshJournal);
    assert.equal(next.session.restoredJournal, undefined);
    assert.deepEqual(errors, []);
  } finally {
    await next.session.close();
  }
});

test("an exact restore can replace a cancelled warm open that allocated no workspace", async (t) => {
  const bootGeneration = randomUUID();
  const { scope } = invocation();
  const github = { kind: "delegated-copilot", token: "github_pat_synthetic_only" } as const;
  const dispatched = Promise.withResolvers<string>();
  const refuse = Promise.withResolvers<void>();
  let supersededId: string | undefined;
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, bootGeneration, warmAdmission: true };
      case "readiness.nativeJournal":
        return { ready: true, bootGeneration, journalRouting: true };
      case "workspace.open":
        if (!supersededId) {
          supersededId = request.workspaceId;
          dispatched.resolve(supersededId);
          await refuse.promise;
          return { error: "not-ready" };
        }
        return { error: "capacity" };
      case "workspace.close":
        if (request.workspaceId === supersededId) {
          return { error: "not-found" };
        }
    }
    return undefined;
  });
  t.after(async () => {
    refuse.resolve();
    await broker.shutdown();
  });
  broker.requestHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    undefined,
    { generation: null },
    true,
  );
  const staleId = await dispatched.promise;
  broker.requestHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    undefined,
    {
      generation: randomUUID(),
      withRestore: (open) =>
        open(async () => assert.fail("The worker refused replacement capacity.")),
    },
    true,
  );
  refuse.resolve();
  await setImmediate();
  const openedIds = calls.flatMap((request) =>
    request.op === "workspace.open" ? [request.workspaceId] : [],
  );
  assert.equal(
    openedIds.length,
    2,
    "A terminal refusal and missing workspace must release the warm slot.",
  );
  assert.notEqual(openedIds[1], staleId);
  assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 1);
});

test("a prepared account spare binds the selected journal in its existing workspace", async (t) => {
  for (const revoked of [false, true]) {
    await t.test(
      revoked ? "revoked browser cannot bind" : "current browser restores once",
      async (subtest) => {
        subtest.mock.timers.enable({ apis: ["setTimeout"] });
        const bootGeneration = randomUUID();
        const sdkSessionId = randomUUID();
        const generation = randomUUID();
        const scope = invocation().scope;
        const github = { kind: "member-oauth" as const, token: "gho_fixture" };
        const accountPrepared = Promise.withResolvers<void>();
        let unboundPolls = 0;
        let revalidations = 0;
        let startRevalidations = -1;
        let polledRevalidations = -1;
        const data = Buffer.from("synthetic journal");
        const manifest = {
          bytes: data.length,
          sha256: createHash("sha256").update(data).digest("hex"),
        };
        const { broker, calls, errors } = fixture(async (request) => {
          switch (request.op) {
            case "readiness.native":
              return { ready: true, bootGeneration, warmAdmission: true };
            case "readiness.nativeJournal":
              return {
                ready: true,
                bootGeneration,
                journalRouting: true,
              };
            case "native.start":
              if (startRevalidations === -1) {
                startRevalidations = revalidations;
              }
              return { accepted: true };
            case "native.journal.bind":
              return { bound: true };
            case "native.journal.restore":
              return { nextOffset: request.chunk.totalBytes, complete: true };
            case "native.exchange":
              if (request.frame === null && unboundPolls++ === 0) {
                polledRevalidations = revalidations;
              }
              if (request.frame?.type === "prepareAccount") {
                accountPrepared.resolve();
                return { admitted: true, frame: { type: "accountPrepared" } };
              }
              return {
                admitted: true,
                frame:
                  request.frame?.type === "open"
                    ? { type: "ready", prepareSdk: true, retainedState: true }
                    : null,
              };
            case "native.claim":
              return { claimed: true };
            default:
              return undefined;
          }
        });
        subtest.after(() => broker.shutdown());
        broker.requestHot(
          {
            ...scope,
            async revalidate() {
              revalidations++;
              await scope.revalidate();
            },
          },
          "account",
          "fixture",
          github,
          undefined,
          undefined,
          { generation: null },
          true,
          "account",
        );
        await accountPrepared.promise;
        assert.equal(
          polledRevalidations,
          startRevalidations,
          "The empty startup poll must not repeat the start check.",
        );
        assert.ok(!calls.some(({ op }) => op === "native.journal.bind" || op === "native.claim"));
        const revokedError = new Error("Browser authority was revoked.");
        broker.requestHot(
          {
            ...scope,
            async revalidate() {
              if (revoked) {
                throw revokedError;
              }
            },
          },
          "browser",
          "fixture",
          github,
          undefined,
          undefined,
          {
            generation,
            withRestore: (open) =>
              open(async (worker, _, reservedLeaseId) => {
                assert.ok(reservedLeaseId);
                return {
                  leaseId: reservedLeaseId,
                  sdkSessionId,
                  lease: {
                    ...worker,
                    leaseId: reservedLeaseId,
                    profileId: scope.memberId,
                    chatId: scope.sessionId,
                    lifecycleRevision: randomUUID(),
                    expected: { generation, sdkSessionId },
                  },
                  restore: {
                    files: [
                      { name: "events.jsonl", ...manifest },
                      { name: "workspace.yaml", ...manifest },
                    ],
                    async read() {
                      return { data, totalBytes: data.length, eof: true };
                    },
                  },
                };
              }),
          },
          true,
          "account",
        );
        const notes = new Map<string, number>();
        const marks: string[] = [];
        const hot = await broker.takeReadyHot(
          scope,
          "browser",
          "another-model",
          github,
          undefined,
          generation,
          "account",
          (name, value) => notes.set(name, value),
          (step) => marks.push(step),
        );
        assert.deepEqual(marks, ["nativeHotLookupPending"]);
        if (revoked) {
          assert.equal(hot.outcome, "no-lease");
          assert.deepEqual(errors, [revokedError]);
          assert.ok(!calls.some(({ op }) => op === "native.journal.bind" || op === "native.claim"));
          assert.ok(calls.some(({ op }) => op === "workspace.close"));
          return;
        }
        assert.equal(hot.outcome, "ready", errors.map((error) => String(error)).join("\n"));
        const workspace = notes.get("nativeWarmStartToWorkspaceMs");
        const nativeStart = notes.get("nativeWarmStartToNativeStartMs");
        const worker = notes.get("nativeWarmStartToWorkerReadyMs");
        const prepared = notes.get("nativeWarmStartToAccountPreparedMs");
        const lookup = notes.get("nativeWarmStartToLookupMs");
        const bound = notes.get("nativeWarmStartToBindMs");
        const ready = notes.get("nativeWarmStartToReadyMs");
        assert.ok(prepared !== undefined && lookup !== undefined);
        assert.ok(bound !== undefined && ready !== undefined);
        assert.ok(workspace !== undefined && nativeStart !== undefined && worker !== undefined);
        assert.ok(workspace <= nativeStart && nativeStart <= worker && worker <= prepared);
        assert.ok(prepared <= bound && bound <= ready && lookup <= ready);
        try {
          assert.equal(await hot.session.claim(scope), true);
          assert.deepEqual(errors, []);
          const start = calls.find((call) => call.op === "native.start");
          const bind = calls.find((call) => call.op === "native.journal.bind");
          assert.ok(start?.journal && bind);
          assert.deepEqual(start.journal, { leaseId: bind.leaseId });
          assert.equal(start.workspaceId, bind.workspaceId);
          assert.equal(start.jobId, bind.jobId);
          assert.equal(bind.sessionId, sdkSessionId);
          assert.equal(hot.session.restoredJournal?.restoredLease.leaseId, bind.leaseId);
          assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 1);
          const phases = calls.flatMap((call) => {
            if (call.op === "native.exchange" && call.frame) {
              return [call.frame.type];
            }
            return call.op.startsWith("native.journal.") || call.op === "native.claim"
              ? [call.op]
              : [];
          });
          assert.deepEqual(phases, [
            "prepareAccount",
            "native.journal.bind",
            "native.journal.restore",
            "native.journal.restore",
            "open",
            "native.claim",
          ]);
          for (let index = 0; index < 2; index++) {
            await setImmediate();
            const beforeHint = calls.filter(({ op }) => op === "native.start").length;
            assert.equal(beforeHint, index + 2, "Refill before the previous turn closes.");
            const draft = { ...scope, sessionId: randomUUID() };
            broker.requestHot(
              draft,
              "browser",
              "fixture",
              github,
              undefined,
              undefined,
              { generation: null },
              undefined,
              "account",
            );
            await setImmediate();
            const lookupMarks: string[] = [];
            const next = await broker.takeReadyHot(
              draft,
              "browser",
              "fixture",
              github,
              undefined,
              undefined,
              "account",
              undefined,
              (step) => lookupMarks.push(step),
            );
            assert.equal(next.outcome, "ready");
            assert.deepEqual(lookupMarks, [], "The fresh Send must not join worker preparation.");
            assert.equal(calls.filter(({ op }) => op === "native.start").length, beforeHint);
            if (index === 0) {
              await hot.session.close();
            }
            assert.equal(await next.session.claim(draft), true);
            await next.session.close();
          }
          await setImmediate();
          const beforeExpiry = calls.filter(({ op }) => op === "native.start").length;
          broker.observeHotActivity(scope.memberId);
          subtest.mock.timers.tick(600_000);
          await setImmediate();
          assert.equal(calls.filter(({ op }) => op === "native.start").length, beforeExpiry + 1);
          subtest.mock.timers.tick(600_000);
          await setImmediate();
          assert.equal(
            calls.filter(({ op }) => op === "native.start").length,
            beforeExpiry + 1,
            "Without more activity, the next expiry must not renew the spare.",
          );
        } finally {
          await hot.session.close();
        }
      },
    );
  }
});

test("Main journal resume refusal names the SDK reopen failure and retires the workspace", async () => {
  const bootGeneration = randomUUID();
  const sdkSessionId = randomUUID();
  const leaseId = randomUUID();
  const scope = invocation().scope;
  const fixtures = {
    "events.jsonl": Buffer.from('{"type":"session.start"}\n'),
    "workspace.yaml": Buffer.from("fixture: true\n"),
  };
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, bootGeneration };
      case "readiness.nativeJournal":
        return { ready: true, bootGeneration, journalRouting: true };
      case "native.start":
        return { accepted: true };
      case "native.journal.restore":
        return { nextOffset: request.chunk.totalBytes, complete: true };
      case "native.exchange":
        return {
          admitted: true,
          frame: request.frame
            ? {
                type: "journalOpenFailed",
                phase: "resume",
                reason: "provider_registry",
                sdkCode: "authentication",
                rpcCode: -32603,
                httpStatus: 401,
              }
            : null,
        };
      default:
        return undefined;
    }
  });
  await assert.rejects(
    broker.openNativeCopilot(
      scope,
      { type: "open", sessionId: sdkSessionId, model: "gpt-6-luna", github: null, sparky: null },
      undefined,
      undefined,
      undefined,
      undefined,
      async () => ({
        sdkSessionId,
        leaseId,
        restore: {
          files: (["events.jsonl", "workspace.yaml"] as const).map((name) => ({
            name,
            bytes: fixtures[name].length,
            sha256: createHash("sha256").update(fixtures[name]).digest("hex"),
          })),
          async read(name) {
            return { data: fixtures[name], totalBytes: fixtures[name].length, eof: true };
          },
        },
      }),
    ),
    {
      code: "main_journal_resume_failed",
      message: /requested provider was not registered/u,
      sdkFailure: {
        type: "journalOpenFailed",
        phase: "resume",
        reason: "provider_registry",
        sdkCode: "authentication",
        rpcCode: -32603,
        httpStatus: 401,
      },
    },
  );
  assert.equal(calls.at(-1)?.op, "workspace.close");
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 1);
});

test("the broker declines member Research when either worker capability is missing", async () => {
  const { signal, assertCurrent } = invocation().scope;
  for (const [researchReady, memberContextReady] of [
    [false, true],
    [true, false],
    [true, true],
  ] as const) {
    const { broker, calls } = fixture(undefined, undefined, undefined, {
      ready: true,
      scheduledReady: true,
      researchReady,
      memberContextReady,
    });
    assert.equal(await broker.supportsOwnerScheduled(assertCurrent, signal), true);
    assert.equal(await broker.supportsOwnerScheduled(assertCurrent, signal, true), researchReady);
    assert.equal(
      await broker.supportsOwnerScheduled(assertCurrent, signal, true, true),
      researchReady && memberContextReady,
    );
    assert.deepEqual(calls, []);
  }
});

test("a failed native start does not disable later turns after workspace settlement", async (t) => {
  for (const failure of ["workspace-open", "unconfirmed-close"] as const) {
    await t.test(failure, async (subtest) => {
      const { scope } = invocation();
      let workspace: string | undefined;
      let settled = false;
      let allowClose = false;
      let closeAttempts = 0;
      const { broker } = fixture(async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true };
          case "workspace.open":
            if (workspace === undefined) {
              workspace = request.workspaceId;
              if (failure === "workspace-open") {
                throw new Error("Open reply lost.");
              }
            } else {
              assert.equal(settled, true, "Previous workspace must settle before opening another.");
            }
            return { opened: true };
          case "workspace.close":
            if (request.workspaceId === workspace) {
              closeAttempts++;
              if (!allowClose) {
                throw new Error("Close reply lost.");
              }
              settled = true;
            }
            return { closing: true, settled: true };
          case "native.start":
            return request.workspaceId === workspace ? { error: "not-ready" } : { accepted: true };
          case "native.exchange":
            if (request.frame?.type === "turn") {
              return {
                admitted: true,
                frame: { type: "complete", turnId: request.frame.turnId, text: "Recovered." },
              };
            }
            return { admitted: true, frame: request.frame ? { type: "ready" } : null };
          default:
            return undefined;
        }
      });
      subtest.after(async () => {
        allowClose = true;
        await broker.shutdown();
      });
      const open = () =>
        broker.openNativeCopilot(scope, {
          type: "open",
          sessionId: randomUUID(),
          model: "fixture",
          github: { kind: "member-oauth", token: "gho_synthetic" },
          sparky: null,
        });
      if (failure === "workspace-open") {
        allowClose = true;
        await assert.rejects(open(), /Open reply lost/);
      } else {
        await assert.rejects(open(), /retirement was not confirmed/);
        await assert.rejects(open(), /Close reply lost/);
        allowClose = true;
      }
      const next = await open();
      assert.equal(closeAttempts, failure === "workspace-open" ? 1 : 3);
      assert.deepEqual(
        await next.send({
          authority: scope,
          turn: { model: "fixture", prompt: "Try again.", tools: [] },
          onEvent() {},
          onTool: async () => assert.fail("Unexpected tool call."),
        }),
        { type: "complete", text: "Recovered." },
      );
      await next.close();
    });
  }
});

test("a foreground start keeps admission priority without blocking warm SDK preparation", async (t) => {
  const { scope } = invocation();
  const binding = "fixture-binding";
  const model = "fixture";
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  const starting = Promise.withResolvers<void>();
  const admit = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  let foregroundId: string | undefined;
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, memoryAdmission: true, warmAdmission: true };
      case "workspace.open":
        if (request.priority !== "warm") {
          foregroundId = request.workspaceId;
        }
        return { opened: true };
      case "native.start":
        if (request.workspaceId === foregroundId) {
          starting.resolve();
          await admit.promise;
        }
        return { accepted: true };
      case "native.exchange":
        if (request.workspaceId === foregroundId) {
          await ready.promise;
        }
        return {
          admitted: true,
          frame:
            request.frame?.type === "open"
              ? { type: "ready", ...(request.workspaceId !== foregroundId && { prepareSdk: true }) }
              : null,
        };
      default:
        return undefined;
    }
  });
  const foreground = broker.openNativeCopilot(scope, {
    type: "open",
    sessionId: randomUUID(),
    model,
    github,
    sparky: null,
  });
  t.after(async () => {
    admit.resolve();
    ready.resolve();
    await (await foreground).close();
    await broker.shutdown();
  });
  await starting.promise;
  broker.requestHot(scope, binding, model, github);
  await setImmediate();
  const warmOpened = () => calls.some((r) => r.op === "workspace.open" && r.priority === "warm");
  assert.equal(warmOpened(), false, "Do not overtake foreground worker admission.");
  admit.resolve();
  await setImmediate();
  const spare = await broker.takeReadyHot(scope, binding, model, github);
  assert.equal(
    spare.outcome,
    "ready",
    "An admitted foreground job no longer blocks warm preparation.",
  );
  await spare.session.close();
});

test("a new focus hint prepares a lease after the worker recovers without a foreground open", async (t) => {
  const { scope } = invocation();
  const binding = "fixture-binding";
  const model = "fixture";
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  let workerAvailable = false;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true, warmAdmission: true };
    }
    if (request.op === "native.start") {
      if (!workerAvailable) {
        throw new MemberWorkerConnectionLost("Worker disconnected during warm start.");
      }
      return { accepted: true };
    }
    if (request.op === "native.exchange") {
      return {
        admitted: true,
        frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
      };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  broker.requestHot(scope, binding, model, github);
  await setImmediate();
  assert.deepEqual(await broker.takeReadyHot(scope, binding, model, github), {
    outcome: "no-lease",
    reason: "start-failed",
    workerFailure: {
      operation: "native.start",
      refusalReason: "connection-lost",
      errorClass: "control_disconnected",
    },
  });

  workerAvailable = true;
  broker.requestHot(scope, binding, model, github);
  await setImmediate();
  const replacement = await broker.takeReadyHot(scope, binding, model, github);
  assert.equal(replacement.outcome, "ready");
  await replacement.session.close();
  const starts = calls.flatMap((call) => (call.op === "native.start" ? [call.workspaceId] : []));
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0], starts[1]);
});

test("a refused warm SDK exchange replaces its closed worker without another hint", async (t) => {
  const { scope } = invocation();
  const other = invocation("member-b").scope;
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  const failedOpenStarted = Promise.withResolvers<void>();
  const failOpen = Promise.withResolvers<void>();
  let capacityHeld = false;
  let refuse = true;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true, warmAdmission: true, memoryAdmission: true };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op === "workspace.open" && request.priority === "warm" && capacityHeld) {
      return { error: "capacity" };
    }
    if (request.op === "workspace.close" && capacityHeld) {
      capacityHeld = false;
      return { closing: true, settled: true };
    }
    if (request.op === "native.exchange") {
      if (request.frame?.type === "open") {
        if (request.frame.prepareSdk && refuse) {
          refuse = false;
          capacityHeld = true;
          failedOpenStarted.resolve();
          await failOpen.promise;
          return { error: "not-ready" };
        }
        return {
          admitted: true,
          frame: { type: "ready", ...(request.frame.prepareSdk && { prepareSdk: true }) },
        };
      }
      assert.equal(request.frame, null, "Preparing a spare must not send a model turn.");
      return { admitted: true, frame: null };
    }
    return undefined;
  });
  t.after(() => {
    failOpen.resolve();
    return broker.shutdown();
  });
  const occupied = await broker.openNativeCopilot(invocation().scope, {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github,
    sparky: null,
  });
  broker.requestHot(scope, "binding", "fixture", github);
  await failedOpenStarted.promise;
  broker.requestHot(other, "binding", "fixture", github);
  await setImmediate();
  assert.deepEqual(await broker.takeReadyHot(other, "binding", "fixture", github), {
    outcome: "no-lease",
    reason: "capacity",
  });
  failOpen.resolve();
  await setImmediate();
  const awakened = await broker.takeReadyHot(other, "binding", "fixture", github);
  assert.equal(awakened.outcome, "ready", "A failed open releases capacity for another member.");
  await occupied.close();
  await setImmediate();
  const recovered = await broker.takeReadyHot(scope, "binding", "fixture", github);
  assert.equal(recovered.outcome, "ready");
  const starts = calls.filter((request) => request.op === "native.start").slice(1);
  assert.equal(starts.length, 3);
  const [first, , replacement] = starts;
  assert(first && replacement);
  assert.notEqual(first.workspaceId, replacement.workspaceId);
  assert(
    calls.some(
      (request, index) =>
        request.op === "workspace.close" &&
        request.workspaceId === first.workspaceId &&
        index < calls.indexOf(replacement),
    ),
  );
  await recovered.session.close();
  await awakened.session.close();
});

test("focus restarts a pending warm refill after readiness recovers", async (t) => {
  const { scope } = invocation();
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  let online = false;
  const { broker } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return online ? { ready: true, warmAdmission: true } : { error: "not-ready" };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op === "native.exchange") {
      return {
        admitted: true,
        frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
      };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  broker.requestHot(scope, "binding", "fixture", github);
  await setImmediate();
  assert.equal(
    (await broker.takeReadyHot(scope, "binding", "fixture", github)).outcome,
    "no-lease",
  );
  online = true;
  broker.requestHot(scope, "binding", "fixture", github);
  const result = await broker.takeReadyHot(scope, "binding", "fixture", github);
  assert.equal(result.outcome, "ready", JSON.stringify(result));
  await result.session.close();
});

test("interactive spare claims reuse dispatched preparation and refill after custody settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { scope } = invocation();
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  const warmStarted = Promise.withResolvers<void>();
  const finishWarmOpen = Promise.withResolvers<void>();
  let warmPreparing = Promise.withResolvers<void>();
  let finishWarmPreparation = Promise.withResolvers<void>();
  const warmStarting = Promise.withResolvers<void>();
  const finishWarmStart = Promise.withResolvers<void>();
  let foregroundReadiness = Promise.withResolvers<void>();
  let releaseForegroundReadiness = Promise.withResolvers<void>();
  let holdForegroundReadiness = false;
  let holdWarmOpen = true;
  let holdWarmPreparation = false;
  let holdWarmStart = false;
  let openFailure: "capacity" | "not-ready" | undefined;
  let failStart = false;
  let claimResult: "claimed" | "unready" | "disconnected" = "claimed";
  let heldClaim: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const claiming = Promise.withResolvers<void>();
  let closeUnavailable = false;
  const refusedWithoutWorkspace = new Set<string>();
  const { broker, calls, errors } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        if (holdForegroundReadiness) {
          foregroundReadiness.resolve();
          await releaseForegroundReadiness.promise;
        }
        return { ready: true, warmAdmission: true, memoryAdmission: true };
      case "workspace.open":
        if (request.priority === "warm" && openFailure) {
          if (openFailure === "not-ready") {
            refusedWithoutWorkspace.add(request.workspaceId);
          }
          throw new MemberWorkerFailure(openFailure, request.op);
        }
        if (request.priority === "warm" && holdWarmOpen) {
          warmStarted.resolve();
          await finishWarmOpen.promise;
        }
        return { opened: true };
      case "native.start":
        if (holdWarmStart) {
          warmStarting.resolve();
          await finishWarmStart.promise;
        }
        return { accepted: true };
      case "native.claim":
        if (heldClaim) {
          claiming.resolve();
          await heldClaim.promise;
        }
        if (claimResult === "disconnected") {
          throw new Error("Claim transport lost.");
        }
        return { claimed: claimResult === "claimed" };
      case "workspace.close":
        if (refusedWithoutWorkspace.has(request.workspaceId)) {
          return { error: "not-found" };
        }
        if (closeUnavailable) {
          throw new Error("Warm close reply unavailable.");
        }
        return { closing: true, settled: true };
      case "native.exchange":
        if (failStart && request.frame === null) {
          return {
            error: "execution-failed",
            admissionTermination: { stage: "bind" },
          };
        }
        if (request.frame?.type === "open") {
          if (request.frame.prepareSdk && holdWarmPreparation) {
            warmPreparing.resolve();
            await finishWarmPreparation.promise;
          }
          return {
            admitted: true,
            frame: {
              type: "ready",
              ...(request.frame.prepareSdk && {
                prepareSdk: true,
                openTiming: {
                  runtimeStartMs: 120,
                  runtimeWaitMs: 80,
                  sessionMs: 400,
                  guestOpenMs: 1_450,
                  modelCatalogMs: 45,
                  githubMcpMs: 900,
                  githubToolsMs: 25,
                },
              }),
            },
          };
        }
        if (request.frame?.type === "turn") {
          return {
            admitted: true,
            frame: { type: "complete", turnId: request.frame.turnId, text: "Ready." },
          };
        }
        return { admitted: true, frame: null };
      default:
        return undefined;
    }
  });
  t.after(async () => {
    finishWarmOpen.resolve();
    finishWarmPreparation.resolve();
    finishWarmStart.resolve();
    releaseForegroundReadiness.resolve();
    heldClaim?.resolve();
    await broker.shutdown();
  });
  const opening = {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github,
    sparky: null,
  } as const;
  const send = {
    authority: scope,
    turn: { model: "fixture", prompt: "Answer briefly.", tools: [] },
    onEvent() {},
    onTool: async () => assert.fail("No tool was requested."),
  };
  broker.requestHot(scope, "binding", opening.model, github);
  await warmStarted.promise;
  const secondScope = { ...scope, memberId: randomUUID(), sessionId: randomUUID() };
  broker.requestHot(secondScope, "binding", opening.model, github);
  for (let index = 0; index < 5; index++) {
    broker.requestHot({ ...scope, sessionId: randomUUID() }, "binding", opening.model, github);
  }
  broker.requestHot(scope, "other-binding", opening.model, github);
  await setImmediate();
  assert.equal(calls.filter(({ op }) => op === "readiness.native").length, 2);
  const workspaceClaim = broker.takeReadyHot(scope, "binding", opening.model, github);
  holdWarmOpen = false;
  finishWarmOpen.resolve();
  const workspaceSpare = await workspaceClaim;
  assert.equal(workspaceSpare.outcome, "ready", "Send waits for the in-flight workspace open.");
  assert.equal(
    calls.filter(({ op }) => op === "workspace.open").length,
    2,
    "The two members open one workspace each.",
  );
  await workspaceSpare.session.close();
  await setImmediate();
  assert.deepEqual(await broker.takeReadyHot(scope, "other-binding", opening.model, github), {
    outcome: "no-lease",
    reason: "host-busy",
  });
  t.mock.timers.tick(31_000);
  const otherMember = await broker.takeReadyHot(secondScope, "binding", opening.model, github);
  assert.equal(otherMember.outcome, "ready");
  await otherMember.session.close();

  holdForegroundReadiness = true;
  const openingCold = broker.openNativeCopilot(scope, opening);
  await foregroundReadiness.promise;
  const beforeHint = calls.length;
  let afterHint: number;
  try {
    broker.requestHot(secondScope, "binding", opening.model, github);
    afterHint = calls.length;
  } finally {
    holdForegroundReadiness = false;
    releaseForegroundReadiness.resolve();
  }
  const cold = await openingCold;
  assert.deepEqual(await cold.send(send), { type: "complete", text: "Ready." });
  await cold.close();
  assert.equal(afterHint, beforeHint, "Warm preparation must not compete with foreground open.");
  await setImmediate();
  const deferredSpare = await broker.takeReadyHot(secondScope, "binding", opening.model, github);
  assert.equal(deferredSpare.outcome, "ready", "The original hint resumes without a second focus.");
  await deferredSpare.session.close();

  for (const reason of ["capacity", "not-ready"] as const) {
    const resident = await broker.openNativeCopilot(scope, opening);
    openFailure = reason;
    broker.requestHot(secondScope, "binding", opening.model, github);
    await setImmediate();
    const refusedOpens = calls.filter(({ op }) => op === "workspace.open").length;
    t.mock.timers.tick(250);
    await setImmediate();
    assert.equal(
      calls.filter(({ op }) => op === "workspace.open").length,
      refusedOpens,
      "A refused refill must wait for capacity, not retry on a timer.",
    );
    assert.deepEqual(await broker.takeReadyHot(secondScope, "binding", opening.model, github), {
      outcome: "no-lease",
      reason,
    });
    openFailure = undefined;
    await resident.close();
    await setImmediate();
    const spare = await broker.takeReadyHot(secondScope, "binding", opening.model, github);
    assert.equal(
      spare.outcome,
      "ready",
      `Capacity released by a settled session must rearm ${reason} without a new hint.`,
    );
    await spare.session.close();
  }
  failStart = true;
  broker.requestHot(scope, "binding", opening.model, github);
  await setImmediate();
  assert.deepEqual(await broker.takeReadyHot(scope, "other-binding", opening.model, github), {
    outcome: "no-lease",
  });
  assert.deepEqual(await broker.takeReadyHot(scope, "binding", opening.model, github), {
    outcome: "no-lease",
    reason: "start-failed",
    workerFailure: {
      operation: "native.exchange",
      refusalReason: "execution-failed",
      errorClass: "worker_admission_failed",
      stage: "bind",
    },
  });
  assert.equal(errors.length, 1);
  failStart = false;

  holdWarmStart = true;
  broker.requestHot(scope, "binding", opening.model, github);
  await warmStarting.promise;
  const startingClaim = broker.takeReadyHot(scope, "binding", opening.model, github);
  holdWarmStart = false;
  finishWarmStart.resolve();
  const startedClaim = await startingClaim;
  assert.equal(startedClaim.outcome, "ready", "Reuse the allocated workspace during native start.");
  await startedClaim.session.close();
  await setImmediate();

  holdWarmPreparation = true;
  const beforePending = calls.length;
  broker.requestHot(scope, "binding", opening.model, github, undefined, undefined, undefined, true);
  await warmPreparing.promise;
  const cancelled = new AbortController();
  const cancelledClaim = broker.takeReadyHot(
    { ...scope, signal: cancelled.signal },
    "binding",
    opening.model,
    github,
  );
  cancelled.abort();
  await assert.rejects(cancelledClaim, { name: "AbortError" });
  const setup = new Map<string, number>();
  const pendingClaim = broker.takeReadyHot(
    scope,
    "binding",
    opening.model,
    github,
    undefined,
    undefined,
    undefined,
    (name, value) => setup.set(name, value),
  );
  broker.requestHot(scope, "new-hint", opening.model, github);
  assert.equal(setup.get("nativeSdkGuestOpenMs"), undefined, "SDK readiness is still pending.");
  holdWarmPreparation = false;
  finishWarmPreparation.resolve();
  const preparedClaim = await pendingClaim;
  assert.equal(preparedClaim.outcome, "ready", "A warm hint must not displace an awaiting Send.");
  assert.equal(setup.get("nativeSdkGuestOpenMs"), 1_450);
  assert.equal(setup.get("nativeSdkWarmGithubMcpMs"), 900);
  assert.equal(await preparedClaim.session.claim(scope), true);
  assert.equal(
    calls.slice(beforePending).filter(({ op }) => op === "workspace.open").length,
    1,
    "Use the existing workspace rather than opening a cold replacement.",
  );
  await preparedClaim.session.close();
  await setImmediate();

  broker.requestHot(scope, "binding", opening.model, github);
  await setImmediate();
  const returning = { ...scope, sessionId: randomUUID() };
  const claimed = await broker.takeReadyHot(returning, "binding", "another-copilot-model", github);
  assert.equal(claimed.outcome, "ready");
  const hot = claimed.session;
  assert.equal(
    (await broker.takeReadyHot(scope, "binding", opening.model, github)).outcome,
    "no-lease",
  );
  await assert.rejects(hot.send(send), /conflict/u);
  const beforeRefill = calls.filter(({ op }) => op === "readiness.native").length;
  heldClaim = Promise.withResolvers<void>();
  const custody = hot.claim(returning);
  await claiming.promise;
  broker.requestHot(returning, "binding", opening.model, github);
  heldClaim.resolve();
  heldClaim = undefined;
  assert.equal(await custody, true);
  await setImmediate();
  assert.equal(
    calls.filter(({ op }) => op === "readiness.native").length,
    beforeRefill + 1,
    "A hint queued during the claim starts refilling before the claimed turn is sent.",
  );
  assert.deepEqual(await hot.send(send), { type: "complete", text: "Ready." });
  await hot.close();
  await setImmediate();
  const refilled = await broker.takeReadyHot(scope, "binding", opening.model, github);
  assert.equal(refilled.outcome, "ready");
  assert.notEqual(refilled.session.sessionId, hot.sessionId);
  await refilled.session.close();
  const claim = calls.findLast((request) => request.op === "native.claim");
  assert.ok(claim);
  const frames = calls.filter(
    (request): request is Extract<MemberWorkerRequest, { op: "native.exchange" }> =>
      request.op === "native.exchange" && request.workspaceId === claim.workspaceId,
  );
  assert.deepEqual(
    frames.map((request) => request.frame?.type),
    [undefined, "open", "turn"],
  );

  holdWarmPreparation = true;
  warmPreparing = Promise.withResolvers<void>();
  finishWarmPreparation = Promise.withResolvers<void>();
  holdForegroundReadiness = true;
  foregroundReadiness = Promise.withResolvers<void>();
  releaseForegroundReadiness = Promise.withResolvers<void>();
  const foregroundOpen = broker.openNativeCopilot(scope, opening);
  await foregroundReadiness.promise;
  broker.requestHot(scope, "default", opening.model, github, undefined, undefined, undefined, true);
  holdForegroundReadiness = false;
  releaseForegroundReadiness.resolve();
  await (await foregroundOpen).close();
  await warmPreparing.promise;
  broker.requestHot(scope, "explicit", opening.model, github);
  holdWarmPreparation = false;
  finishWarmPreparation.resolve();
  await setImmediate();
  broker.requestHot(scope, "default", opening.model, github, undefined, undefined, undefined, true);
  const explicit = await broker.takeReadyHot(scope, "explicit", opening.model, github);
  assert.equal(
    explicit.outcome,
    "ready",
    "A background default must not displace an explicit hint.",
  );
  await explicit.session.close();

  broker.requestHot(scope, "default", opening.model, github, undefined, undefined, undefined, true);
  await setImmediate();
  const primed = await broker.takeReadyHot(scope, "default", opening.model, github);
  assert.equal(primed.outcome, "ready");
  holdWarmPreparation = true;
  warmPreparing = Promise.withResolvers<void>();
  finishWarmPreparation = Promise.withResolvers<void>();
  assert.equal(await primed.session.claim(scope), true);
  await warmPreparing.promise;
  broker.requestHot(
    scope,
    "explicit",
    opening.model,
    github,
    undefined,
    undefined,
    undefined,
    undefined,
    "default",
  );
  const refillOpen = calls.findLast(
    (request) => request.op === "native.exchange" && request.frame?.type === "open",
  );
  holdWarmPreparation = false;
  finishWarmPreparation.resolve();
  await primed.session.close();
  await setImmediate();
  const afterRefill = await broker.takeReadyHot(
    scope,
    "explicit",
    opening.model,
    github,
    undefined,
    undefined,
    "default",
  );
  assert.equal(afterRefill.outcome, "ready", "A compatible hint must preserve the refill.");
  assert.equal(refillOpen?.op, "native.exchange");
  assert.equal(refillOpen.frame?.type, "open");
  assert.equal(afterRefill.session.sessionId, refillOpen.frame.sessionId);
  await afterRefill.session.close();

  for (const result of ["unready", "disconnected"] as const) {
    claimResult = result;
    broker.requestHot(scope, "binding", opening.model, github);
    await setImmediate();
    const ready = await broker.takeReadyHot(scope, "binding", opening.model, github);
    assert.equal(ready.outcome, "ready");
    const lease = ready.session;
    closeUnavailable = result === "unready";
    const settlement = lease.claim(scope);
    if (result === "unready") {
      assert.equal(await settlement, false);
    } else {
      await assert.rejects(settlement, /transport lost/u);
    }
    await assert.rejects(lease.send(send), /abort|conflict/iu);
    await setImmediate();
    if (closeUnavailable) {
      assert.match(String(errors.at(-1)), /Warm close reply unavailable/u);
      assert.equal(
        (await broker.takeReadyHot(scope, "binding", opening.model, github)).outcome,
        "no-lease",
        "Do not replace a refused workspace before cleanup confirms settlement.",
      );
      const closeCount = calls.filter(({ op }) => op === "workspace.close").length;
      closeUnavailable = false;
      t.mock.timers.tick(1_000);
      await setImmediate();
      assert.equal(calls.filter(({ op }) => op === "workspace.close").length, closeCount + 1);
      const afterRefusal = await broker.takeReadyHot(scope, "binding", opening.model, github);
      assert.equal(afterRefusal.outcome, "ready", "Refill after refused custody settles.");
      await afterRefusal.session.close();
    }
  }
});

test("a foreground native chat preserves cache retention after the completed turn exits", async (t) => {
  const { scope } = invocation();
  const receipt = randomUUID();
  let completedTurn: string | undefined;
  let closed = false;
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, sdkCache: true, warmAdmission: true };
      case "native.start":
        assert.equal(request.sdkCache, "seed");
        return { accepted: true };
      case "native.claim":
        return { claimed: true };
      case "native.exchange": {
        const { frame } = request;
        switch (frame?.type) {
          case "open":
            return {
              admitted: true,
              frame: { type: "ready", retainedState: true },
            };
          case "turn":
            completedTurn = frame.turnId;
            return {
              admitted: true,
              frame: { type: "complete", turnId: frame.turnId, text: "Saved." },
            };
          case "park":
            assert.equal(frame.turnId, completedTurn);
            return { admitted: true, frame: { type: "parked", turnId: frame.turnId } };
          case "close":
            closed = true;
            return { admitted: true, frame: null };
          case undefined:
            return { admitted: true, frame: null };
          default:
            assert.fail(`Unexpected native frame: ${frame?.type}`);
        }
      }
      case "workspace.status":
        assert.equal(closed, true);
        return {
          state: "exited",
          settled: true,
          executionSettled: true,
          workspaceClosed: false,
          exitCode: 0,
          textBytes: 0,
          textTruncated: false,
          sdkCacheReceipt: receipt,
        };
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  const session = await broker.openNativeCopilot(scope, {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github,
    sparky: null,
    sdkCache: "seed",
  });
  assert.ok(session.park);
  await assert.rejects(session.park(), /invalid-request/u);
  assert.deepEqual(
    await session.send({
      authority: scope,
      turn: { model: "fixture", prompt: "Answer briefly.", tools: [] },
      onEvent: async () => {},
      onTool: async () => assert.fail("No tool was requested."),
    }),
    { type: "complete", text: "Saved." },
  );
  assert.equal(await session.park(), receipt);
  await session.close();
  assert.equal(calls.at(-1)?.op, "workspace.close");
});

test("native turns keep accepting sequential calls and reject unadmitted or repeated calls", async (t) => {
  for (const [scenario, tail, expectedCode] of [
    ["complete", 129, undefined],
    ["duplicate", 2, "native_tool_duplicate"],
    ["unknown", 1, "native_tool_not_admitted"],
  ] as const) {
    const { scope } = invocation();
    let dispatched = 0;
    let emitted = 0;
    let closed = false;
    const { broker } = fixture(async (request) => {
      switch (request.op) {
        case "readiness.native":
          return { ready: true };
        case "native.start":
          return { accepted: true };
        case "native.exchange": {
          const { frame } = request;
          if (frame?.type === "open") {
            return { admitted: true, frame: { type: "ready" } };
          }
          if (frame?.type === "turn" || frame?.type === "toolResult") {
            if (emitted === tail) {
              return {
                admitted: true,
                frame: { type: "complete", turnId: frame.turnId, text: "Checked." },
              };
            }
            emitted++;
            return {
              admitted: true,
              frame: {
                type: "tool",
                turnId: frame.turnId,
                callId: scenario === "duplicate" ? "call-1" : `call-${emitted}`,
                name: scenario === "unknown" ? "unavailable_tool" : "research_topics",
                arguments: {},
              },
            };
          }
          return { admitted: true, frame: null };
        }
        case "workspace.close":
          closed = true;
          return { closing: true, settled: true };
        default:
          return undefined;
      }
    });
    t.after(() => broker.shutdown());
    const session = await broker.openNativeCopilot(scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "fixture",
      github: { kind: "member-oauth", token: "gho_synthetic" },
      sparky: null,
    });
    const result = session.send({
      authority: scope,
      turn: {
        model: "fixture",
        prompt: "Check the synthetic topics.",
        tools: [
          { name: "research_topics", description: "Research", parameters: { type: "object" } },
        ],
      },
      onEvent: async () => {},
      onTool: async () => {
        dispatched++;
        return { type: "reply", text: "Checked." };
      },
    });
    if (expectedCode) {
      await assert.rejects(result, { code: expectedCode });
      assert.equal(dispatched, tail - 1, scenario);
      assert.equal(closed, true, scenario);
    } else {
      assert.deepEqual(await result, { type: "complete", text: "Checked." });
      assert.equal(dispatched, tail);
    }
    await session.close();
  }
});

test("an idle native chat can send only under the next turn's current authority", async (t) => {
  const { scope } = invocation();
  const oldTurn = new AbortController();
  const newTurn = new AbortController();
  const first = {
    ...scope,
    signal: oldTurn.signal,
    assertCurrent: () => oldTurn.signal.throwIfAborted(),
    revalidate: async () => oldTurn.signal.throwIfAborted(),
  };
  const next = {
    ...scope,
    signal: newTurn.signal,
    assertCurrent: () => newTurn.signal.throwIfAborted(),
    revalidate: async () => newTurn.signal.throwIfAborted(),
  };
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, sdkCache: true, memoryAdmission: true, residentAdmission: true };
      case "native.start":
        return { accepted: true };
      case "native.claim":
        return { claimed: true };
      case "native.exchange": {
        const { frame } = request;
        if (frame?.type === "open") {
          return { admitted: true, frame: { type: "ready" } };
        }
        if (frame?.type === "park") {
          assert.equal(frame.resident, true);
          return { admitted: true, frame: { type: "parked", turnId: frame.turnId } };
        }
        if (frame?.type === "turn") {
          return {
            admitted: true,
            frame: { type: "complete", turnId: frame.turnId, text: frame.prompt },
          };
        }
        return { admitted: true, frame: null };
      }
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  await broker.start();
  const opening = {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github: { kind: "member-oauth", token: "gho_synthetic" },
    sparky: null,
  } as const;
  const session = await broker.openNativeCopilot(first, opening);
  assert.equal(session.park, undefined);
  const send = (authority: typeof first, prompt: string) =>
    session.send({
      authority,
      turn: { model: "fixture", prompt, tools: [] },
      onEvent() {},
      onTool: async () => assert.fail("No tool was requested."),
    });
  assert.deepEqual(await send(first, "first"), { type: "complete", text: "first" });
  assert.equal(await session.holdResident?.(), true);
  oldTurn.abort();
  await assert.rejects(send(next, "not yet"), /conflict/u);
  await assert.rejects(session.claim(first), { name: "AbortError" });
  assert.equal(await session.claim(next), true);
  await assert.rejects(send(first, "old authority"), /conflict/u);
  assert.deepEqual(await send(next, "next"), { type: "complete", text: "next" });
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 1);
  assert.equal(calls.filter(({ op }) => op === "native.claim").length, 1);
  newTurn.abort();
  await session.close();
  assert.equal(calls.at(-1)?.op, "workspace.close");

  const residentAuthority = invocation().scope;
  const resident = await broker.openNativeCopilot(residentAuthority, {
    ...opening,
    sessionId: randomUUID(),
  });
  await resident.send({
    authority: residentAuthority,
    turn: { model: "fixture", prompt: "Park before a foreground script.", tools: [] },
    onEvent() {},
    onTool: async () => assert.fail("No tool was requested."),
  });
  assert.equal(await resident.holdResident?.(), true);
  const active = await broker.openNativeCopilot(invocation().scope, {
    ...opening,
    sessionId: randomUUID(),
  });
  const script = broker.openSession(invocation().scope);
  const closesBeforeScript = calls.filter(({ op }) => op === "workspace.close").length;
  await script.bindings.write({ path: "script.js", text: "1" });
  assert.equal(calls.filter(({ op }) => op === "workspace.close").length, closesBeforeScript);
  assert.deepEqual(
    calls.slice(-2).map(({ op }) => op),
    ["workspace.open", "workspace.write"],
  );
  await Promise.all([script.close(), active.close(), resident.close()]);
});

test("native chat waits for confirmed workspace and start capacity without replaying the model", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deniedWorkspace = Promise.withResolvers<void>();
  const deniedStart = Promise.withResolvers<void>();
  const setupStages: string[] = [];
  const workspaceStages = [
    "nativeReadinessStarted",
    "nativeReadinessReady",
    "nativeWorkspaceQueued",
    "nativeWorkspaceDequeued",
    "nativeWorkspaceCapacityRefused",
  ];
  let workspaceAvailable = false;
  let startAvailable = false;
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true };
      case "workspace.open":
        if (!workspaceAvailable) {
          deniedWorkspace.resolve();
          return { error: "capacity" };
        }
        return { opened: true };
      case "native.start":
        if (!startAvailable) {
          deniedStart.resolve();
          return { error: "capacity" };
        }
        return { accepted: true };
      case "native.exchange":
        assert.ok(setupStages.includes("nativeStartAccepted"));
        return { admitted: true, frame: request.frame ? { type: "ready" } : null };
      default:
        return undefined;
    }
  });

  t.after(() => broker.shutdown());
  const opening = broker.openNativeCopilot(
    invocation().scope,
    {
      type: "open",
      sessionId: randomUUID(),
      model: "fixture",
      github: { kind: "member-oauth", token: "gho_synthetic" },
      sparky: null,
    },
    undefined,
    (stage) => setupStages.push(stage),
  );
  // Observe the rejection during the pre-fix run without an unhandled promise.
  const result = opening.then(
    (session) => ({ session }),
    (error) => ({ error }),
  );
  assert.equal(await Promise.race([deniedWorkspace.promise, result]), undefined);
  await setImmediate();
  assert.deepEqual(setupStages, workspaceStages);
  workspaceAvailable = true;
  t.mock.timers.tick(250);
  assert.equal(await Promise.race([deniedStart.promise, result]), undefined);
  assert.deepEqual(setupStages, [
    ...workspaceStages,
    "nativeWorkspaceOpenExchangeStarted",
    "nativeWorkspaceOpenDispatched",
    "nativeWorkspaceReady",
  ]);
  await setImmediate();
  startAvailable = true;
  t.mock.timers.tick(250);
  const session = await opening;
  assert.deepEqual(setupStages, [
    ...workspaceStages,
    "nativeWorkspaceOpenExchangeStarted",
    "nativeWorkspaceOpenDispatched",
    "nativeWorkspaceReady",
    "nativeStartAccepted",
    "nativeWorkerReady",
    "nativeSdkOpenExchangeStarted",
    "nativeSdkOpenDispatched",
    "nativeSdkOpenAcknowledged",
    "nativeSdkOpenReceipt",
    "nativeSdkReady",
  ]);
  assert.deepEqual(
    calls.map(({ op }) => op),
    [
      "readiness",
      "readiness.native",
      "workspace.open",
      "workspace.open",
      "native.start",
      "native.start",
      "native.exchange",
      "native.exchange",
    ],
  );
  await session.close();
});

test("cancelled native open settles the exact dispatched workspace before another turn", async (t) => {
  for (const refusal of [true, false]) {
    await t.test(refusal ? "capacity refused" : "workspace allocated", async (child) => {
      const dispatched = Promise.withResolvers<string>();
      const terminalReply = Promise.withResolvers<void>();
      const cancel = new AbortController();
      let cancelledWorkspace: string | undefined;
      const { broker, calls } = fixture(async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true, memoryAdmission: true };
          case "workspace.open":
            if (!cancelledWorkspace) {
              cancelledWorkspace = request.workspaceId;
              dispatched.resolve(cancelledWorkspace);
              await terminalReply.promise;
              return refusal ? { error: "capacity" } : { opened: true };
            }
            return { opened: true };
          case "workspace.close":
            if (refusal && request.workspaceId === cancelledWorkspace) {
              return { error: "not-found" };
            }
            return { closing: true, settled: true };
          case "native.start":
            return { accepted: true };
          case "native.exchange":
            return { admitted: true, frame: request.frame ? { type: "ready" } : null };
          default:
            return undefined;
        }
      });
      child.after(() => broker.shutdown());
      const open = (signal: AbortSignal) =>
        broker.openNativeCopilot(
          { ...invocation().scope, signal },
          {
            type: "open",
            sessionId: randomUUID(),
            model: "fixture",
            github: { kind: "member-oauth", token: "gho_synthetic" },
            sparky: null,
          },
        );
      const failed = assert.rejects(open(cancel.signal), { name: "AbortError" });
      const id = await dispatched.promise;
      cancel.abort();
      terminalReply.resolve();
      await failed;
      const following = await open(child.signal);
      try {
        assert.deepEqual(
          calls
            .filter((request) => "workspaceId" in request && request.workspaceId === id)
            .map((request) => request.op),
          refusal ? ["workspace.open"] : ["workspace.open", "workspace.close"],
        );
      } finally {
        await following.close();
      }
    });
  }
});

test("advertised guest memory admission governs both native and script workspaces", async (t) => {
  let memoryAdmission = true;
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, ...(memoryAdmission && { memoryAdmission: true }) };
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        return { admitted: true, frame: request.frame ? { type: "ready" } : null };
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  await broker.start();
  const open = (scope = invocation().scope) =>
    broker.openNativeCopilot(scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "fixture",
      github: { kind: "member-oauth", token: "gho_synthetic" },
      sparky: null,
    });
  const sessions = [await open(), await open(), await open()];
  const script = broker.openSession(invocation().scope);
  await script.bindings.write({ path: "script.js", text: "1" });

  memoryAdmission = false;
  const cancel = new AbortController();
  const legacy = open({
    ...invocation().scope,
    signal: AbortSignal.any([t.signal, cancel.signal]),
  });
  const refused = assert.rejects(legacy, { name: "AbortError" });
  await setImmediate();
  assert.equal(calls.filter((request) => request.op === "readiness.native").length, 4);
  cancel.abort();
  await refused;
  assert.equal(calls.filter((request) => request.op === "workspace.open").length, 4);
  await Promise.all([...sessions.map((session) => session.close()), script.close()]);
});

test("native timing is bound to its foreground turn and the worker's timing mode", async (t) => {
  const report = {
    status: "recorded",
    sendMs: 20,
    spans: [{ phase: "session.timing.context_assembly", startMs: 30, durationMs: 10 }],
  };
  for (const mode of ["owner", "automatic", "invalid"] as const) {
    await t.test(mode, async (child) => {
      const traceSdk = mode === "owner" ? true : undefined;
      const timing = mode === "automatic" ? { ...report, sendMs: 0 } : report;
      let pendingCompletion: { type: "complete"; turnId: string; text: string } | undefined;
      let opened = false;
      const { broker } = fixture(async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true };
          case "workspace.open":
            return { opened: true };
          case "native.start":
            assert.equal(request.traceSdk, traceSdk);
            return { accepted: true };
          case "native.exchange":
            if (request.frame?.type === "open") {
              assert.ok(!("traceSdk" in request.frame));
              opened = true;
              return { admitted: true, frame: { type: "ready", traceSdk } };
            }
            if (request.frame?.type === "turn") {
              const { turnId } = request.frame;
              pendingCompletion = { type: "complete", turnId, text: "Done." };
              return { admitted: true, frame: { type: "sdkTiming", turnId, report: timing } };
            }
            return { admitted: true, frame: opened ? pendingCompletion : null };
          default:
            return undefined;
        }
      });
      child.after(() => broker.shutdown());
      const { scope } = invocation();
      const session = await broker.openNativeCopilot(scope, {
        type: "open",
        sessionId: randomUUID(),
        model: "fixture",
        github: { kind: "member-oauth", token: "gho_synthetic" },
        sparky: null,
        traceSdk,
      });
      const received: unknown[] = [];
      const turn = session.send({
        turn: { model: "fixture", prompt: "Hello.", tools: [] },
        authority: scope,
        onEvent(event) {
          if (event.type === "sdkTiming") {
            received.push(event.report);
          }
        },
        onTool() {
          assert.fail("No tool was requested.");
        },
      });
      if (mode !== "invalid") {
        assert.deepEqual(await turn, { type: "complete", text: "Done." });
        assert.deepEqual(received, [timing]);
        await session.close();
      } else {
        await assert.rejects(turn, { reason: "invalid-request" });
        assert.deepEqual(received, []);
      }
    });
  }
});

test("empty native polls skip grant reads, but a received delta requires current authority", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const emptyPoll = Promise.withResolvers<void>();
  const denied = new Error("Grant revoked in storage");
  let current = true;
  let grantReads = 0;
  let sendGrantReads = 0;
  let polls = 0;
  let turnId: string | undefined;
  const { broker } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true };
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        if (request.frame?.type === "open") {
          return { admitted: true, frame: { type: "ready" } };
        }
        if (request.frame?.type === "turn") {
          turnId = request.frame.turnId;
          sendGrantReads = grantReads;
          return { admitted: true, frame: null };
        }
        assert.equal(request.frame, null);
        if (!turnId) {
          return { admitted: true, frame: null };
        }
        if (++polls === 1) {
          emptyPoll.resolve();
          return { admitted: true, frame: null };
        }
        current = false;
        return { admitted: true, frame: { type: "delta", turnId, text: "Private answer" } };
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  const authority = {
    ...invocation().scope,
    async revalidate() {
      grantReads++;
      if (!current) {
        throw denied;
      }
    },
  };
  const session = await broker.openNativeCopilot(authority, {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github: { kind: "member-oauth", token: "gho_synthetic" },
    sparky: null,
  });
  const failed = assert.rejects(
    session.send({
      authority,
      turn: { model: "fixture", prompt: "Hello.", tools: [] },
      onEvent: () => assert.fail("The worker delta crossed a revoked grant."),
      onTool: () => assert.fail("No tool was requested."),
    }),
    denied,
  );
  await setImmediate();
  t.mock.timers.tick(25);
  await emptyPoll.promise;
  const emptyPollReads = grantReads;
  await setImmediate();
  t.mock.timers.tick(25);
  await failed;
  assert.equal(polls, 2);
  assert.equal(emptyPollReads, sendGrantReads);
  assert.equal(grantReads, sendGrantReads + 1);
});

test("cancelling the first native workspace waiter releases the next waiter", async (t) => {
  for (const phase of ["backoff", "before dispatch"] as const) {
    await t.test(phase, (child) => testCanceledWorkspaceWaiter(child, phase));
  }
});

async function testCanceledWorkspaceWaiter(t: TestContext, phase: "backoff" | "before dispatch") {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const denied = Promise.withResolvers<void>();
  const connecting = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  const cancel = new AbortController();
  let available = false;
  let deniedWorkspace: string | undefined;
  const { broker, calls } = fixture(
    async (request) => {
      switch (request.op) {
        case "readiness.native":
          return { ready: true };
        case "workspace.open":
          if (!available) {
            deniedWorkspace = request.workspaceId;
            denied.resolve();
            return { error: "capacity" };
          }
          return { opened: true };
        case "workspace.close":
          return request.workspaceId === deniedWorkspace ? { error: "not-found" } : undefined;
        case "native.start":
          return { accepted: true };
        case "native.exchange":
          return { admitted: true, frame: request.frame ? { type: "ready" } : null };
        default:
          return undefined;
      }
    },
    undefined,
    undefined,
    undefined,
    async (request) => {
      if (request.op === "workspace.open" && request.workspaceId === deniedWorkspace) {
        connecting.resolve();
        await connected.promise;
      }
    },
  );
  t.after(() => broker.shutdown());
  const open = (scope: ScriptInvocation) =>
    broker.openNativeCopilot(scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "fixture",
      github: { kind: "member-oauth", token: "gho_synthetic" },
      sparky: null,
    });
  const first = assert.rejects(open({ ...invocation().scope, signal: cancel.signal }), {
    name: "AbortError",
  });
  await denied.promise;
  const second = open(invocation().scope);
  await setImmediate();
  if (phase === "before dispatch") {
    t.mock.timers.tick(250);
    await connecting.promise;
  }
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 1);
  available = true;
  cancel.abort();
  connected.resolve();
  await first;
  await (await second).close();
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 2);
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 1);
}

test("native Sparky keeps authorization on the host and refuses a different upstream model", async (t) => {
  const { scope } = invocation();
  const requestId = randomUUID();
  const secret = "synthetic-host-credential";
  let requestedModel = "fixture";
  let upstreamDisconnect = false;
  const toolLists: (string[] | null)[] = [];
  const replyEvidence: unknown[] = [];
  const statuses: number[] = [];
  const firstDelta = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Try four useful local resources " } }] })}\n\n`;
  const nextDelta = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "four useful local resources nearby." } }] })}\n\n`;
  let response = "";
  let finishResponse: (() => void) | undefined;
  let reasoningTurnId: string | undefined;
  let usageTurnId: string | undefined;
  const provider = t.mock.method(
    globalThis,
    "fetch",
    async (...[url, init]: Parameters<typeof fetch>) => {
      assert.equal(String(url), "https://provider.test/v1/chat/completions");
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${secret}`);
      assert.equal(JSON.parse(String(init?.body)).model, "fixture");
      const body = upstreamDisconnect
        ? new ReadableStream({
            start(controller) {
              controller.error(new TypeError("Synthetic upstream disconnect after headers."));
            },
          })
        : new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from(firstDelta.slice(0, 12)));
              controller.enqueue(Buffer.from(firstDelta.slice(12) + nextDelta));
              finishResponse = () => controller.close();
            },
          });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  );
  const { broker } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op === "native.exchange") {
      const frame = request.frame;
      if (frame?.type === "open") {
        assert.deepEqual(frame.sparky, { model: "fixture" });
        return { admitted: true, frame: { type: "ready", streamReasoning: true } };
      }
      if (frame?.type === "turn") {
        return {
          admitted: true,
          frame: {
            type: "sparkyRequest",
            turnId: frame.turnId,
            requestId,
            data: Buffer.from(
              JSON.stringify({
                model: requestedModel,
                messages: [],
                ...(upstreamDisconnect
                  ? {}
                  : {
                      tools: [
                        {
                          type: "function",
                          function: {
                            name: "web_search",
                            description: "Synthetic private description.",
                            parameters: { type: "object" },
                          },
                        },
                      ],
                    }),
              }),
            ).toString("base64"),
            last: true,
          },
        };
      }
      if (frame?.type === "sparkyResponse") {
        assert.equal(frame.requestId, requestId);
        if (frame.phase === "status") {
          statuses.push(frame.status);
        } else if (frame.phase === "data") {
          if (!response) {
            reasoningTurnId = frame.turnId;
          }
          response += Buffer.from(frame.data, "base64").toString();
        } else if (frame.phase === "end") {
          usageTurnId = frame.turnId;
          return {
            admitted: true,
            frame: {
              type: "usage",
              turnId: frame.turnId,
              outputTtftMs: 72,
              requestBodyBytes: 109_201,
              futureCounter: 4,
            },
          };
        }
      }
      if (frame === null && reasoningTurnId) {
        const turnId = reasoningTurnId;
        reasoningTurnId = undefined;
        return {
          admitted: true,
          frame: { type: "reasoning", turnId, text: "Checking the result." },
        };
      }
      if (frame === null && usageTurnId) {
        const turnId = usageTurnId;
        usageTurnId = undefined;
        return { admitted: true, frame: { type: "complete", turnId, text: "Relayed." } };
      }
      return { admitted: true, frame: null };
    }
    if (request.op === "workspace.close") {
      return { closing: true, settled: true };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  const session = await broker.openNativeCopilot(
    scope,
    {
      type: "open",
      sessionId: "sparky-relay",
      model: "sparky/fixture",
      github: null,
      sparky: { model: "fixture" },
    },
    {
      baseUrl: "https://provider.test/v1",
      model: "fixture",
      resolveCredential: async () => secret,
    },
  );
  let usageEvents = 0;
  const reasoning: string[] = [];
  const input: Parameters<typeof session.send>[0] = {
    authority: scope,
    turn: { model: "sparky/fixture", prompt: "Relay this.", streamReasoning: true, tools: [] },
    onSparkyRequestTools: (names) => toolLists.push(names),
    onSparkyReply: (facts) => replyEvidence.push(facts),
    onEvent(event) {
      if (event.type === "reasoning") {
        reasoning.push(event.text);
        assert.ok(finishResponse);
        finishResponse();
      } else if (event.type === "usage") {
        usageEvents++;
        assert.equal(event.outputTtftMs, 72);
        assert.equal(event.requestBodyBytes, 109_201);
      }
    },
    onTool: async () => assert.fail("Unexpected tool call."),
  };
  assert.deepEqual(await session.send(input), { type: "complete", text: "Relayed." });
  assert.deepEqual(reasoning, ["Checking the result."]);
  assert.equal(usageEvents, 1);
  assert.equal(response, firstDelta + nextDelta);
  assert.deepEqual(replyEvidence, [{ repeatSeam: true, repeatedWords: 4 }]);
  upstreamDisconnect = true;
  await session.send(input);
  assert.deepEqual(statuses, [200, 502]);
  assert.equal(response, firstDelta + nextDelta);
  assert.equal(replyEvidence.length, 1);
  requestedModel = "not-authorized";
  await assert.rejects(session.send(input), /Invalid native Sparky request/u);
  assert.equal(provider.mock.callCount(), 2);
  assert.deepEqual(toolLists, [["web_search"], []]);
});

test("native workspace publication binds exact binary chunks to the active tool call", async (t) => {
  const { scope } = invocation();
  const data = Buffer.alloc(MEMBER_WORKER_CHUNK_BYTES + 3, 0x89);
  data.set([0, 255, 127], data.length - 3);
  let pending: object | undefined;
  const chunks: number[] = [];
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "native.exchange") {
      const { frame } = request;
      if (frame?.type === "open") {
        return { admitted: true, frame: { type: "ready", workspacePublication: true } };
      }
      if (frame?.type === "turn") {
        assert.ok(frame.tools.some((tool) => tool.name === NATIVE_WORKSPACE_PUBLICATION_TOOL));
        return {
          admitted: true,
          frame: {
            type: "tool",
            turnId: frame.turnId,
            callId: "publish-1",
            name: NATIVE_WORKSPACE_PUBLICATION_TOOL,
            arguments: { path: "result.bin" },
          },
        };
      }
      if (frame?.type === "workspaceFileRead") {
        assert.equal(frame.callId, "publish-1");
        chunks.push(frame.offset);
        const reply = {
          type: "workspaceFileChunk",
          turnId: frame.turnId,
          callId: frame.callId,
          offset: frame.offset,
          totalBytes: data.length,
          data: data
            .subarray(frame.offset, frame.offset + MEMBER_WORKER_CHUNK_BYTES)
            .toString("base64"),
        };
        if (frame.offset === 0) {
          pending = reply;
          return {
            admitted: true,
            frame: { type: "delta", turnId: frame.turnId, text: "Preparing deliverable." },
          };
        }
        return { admitted: true, frame: reply };
      }
      if (frame?.type === "toolResult") {
        assert.equal(frame.text, "Published.");
        return {
          admitted: true,
          frame: { type: "complete", turnId: frame.turnId, text: "Attached." },
        };
      }
      const next = pending;
      pending = undefined;
      return { admitted: true, frame: next ?? null };
    }
    if (request.op === "readiness.native") {
      return { ready: true };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  const session = await broker.openNativeCopilot(scope, {
    type: "open",
    sessionId: "workspace-publication",
    model: "fixture",
    github: null,
    sparky: null,
  });
  const received: string[] = [];
  assert.deepEqual(
    await session.send({
      turn: {
        model: "fixture",
        prompt: "Publish the fixture.",
        tools: [
          { name: NATIVE_WORKSPACE_PUBLICATION_TOOL, description: "Publish", parameters: {} },
        ],
      },
      authority: scope,
      onEvent(event) {
        assert.equal(event.type, "delta");
        received.push(event.text);
      },
      async onTool(event, _signal, _custody, read) {
        assert.deepEqual(event.arguments, { path: "result.bin" });
        assert.ok(read);
        const first = await read(0);
        const last = await read(first.bytes.length);
        assert.deepEqual(Buffer.concat([first.bytes, last.bytes]), data);
        return { type: "reply", text: "Published." };
      },
    }),
    { type: "complete", text: "Attached." },
  );
  assert.deepEqual(received, ["Preparing deliverable."]);
  assert.deepEqual(chunks, [0, MEMBER_WORKER_CHUNK_BYTES]);
  assert.ok(!calls.some(({ op }) => op === "workspace.read"));
});

test("native Seats discovery preserves model fallback and requires turn admission", async (t) => {
  const { scope } = invocation();
  const requestId = randomUUID();
  const relaySeatsAeroMcp = t.mock.fn(async function* () {
    yield { phase: "status", status: 200 };
    yield { phase: "end" };
  });
  t.mock.module("./seats-aero-mcp.js", { namedExports: { relaySeatsAeroMcp } });
  const { broker } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op === "native.exchange") {
      const frame = request.frame;
      if (frame?.type === "open") {
        return { admitted: true, frame: { type: "ready" } };
      }
      if (frame?.type === "turn") {
        return {
          admitted: true,
          frame: {
            type: "seatsRequest",
            turnId: frame.turnId,
            requestId,
            method: "POST",
            body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
          },
        };
      }
      if (frame?.type === "seatsResponse") {
        assert.equal(frame.requestId, requestId);
        if (frame.phase === "status") {
          assert.equal(frame.status, 200);
          return { admitted: true, frame: null };
        }
        assert.equal(frame.phase, "end");
        return {
          admitted: true,
          frame: {
            type: "requestFailed",
            turnId: frame.turnId,
            reason: "overloaded",
            status: 503,
            replaySafe: true,
          },
        };
      }
      return { admitted: true, frame: null };
    }
    if (request.op === "workspace.close") {
      return { closing: true, settled: true };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  for (const admitted of [true, false]) {
    const session = await broker.openNativeCopilot(scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "fixture",
      github: null,
      sparky: null,
    });
    await assert.rejects(
      session.send({
        authority: scope,
        turn: {
          model: "fixture",
          prompt: "Hello.",
          tools: [],
          ...(admitted && { seatsAero: true }),
        },
        onSeatsAeroCall() {
          assert.fail("Discovery is not a Seats.aero tool call.");
        },
        onEvent() {},
        onTool: async () => assert.fail("Unexpected tool call."),
      }),
      (error) =>
        admitted
          ? typeof error === "object" &&
            error !== null &&
            "replaySafe" in error &&
            error.replaySafe === true
          : error instanceof MemberWorkerFailure,
    );
    await session.close();
  }
  assert.equal(relaySeatsAeroMcp.mock.callCount(), 1);
});

test("native foreground open waits for old cleanup only under legacy host admission", async (t) => {
  const { scope } = invocation();
  const cleanupError = new Error("Synthetic worker close receipt lost.");
  const closeRetryStarted = Promise.withResolvers<void>();
  const releaseCloseRetry = Promise.withResolvers<void>();
  let workspaceId: string | undefined;
  let allowClose = false;
  let memoryAdmission = false;
  const { broker, calls, errors } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true, ...(memoryAdmission && { memoryAdmission: true }) };
    }
    if (request.op === "native.start") {
      workspaceId ??= request.workspaceId;
      return { accepted: true };
    }
    if (request.op === "native.exchange") {
      if (request.frame?.type === "open") {
        return { admitted: true, frame: { type: "ready" } };
      }
      if (request.frame?.type === "turn") {
        return {
          admitted: true,
          frame: { type: "complete", turnId: request.frame.turnId, text: "Native answer." },
        };
      }
      return { admitted: true, frame: null };
    }
    if (request.op === "workspace.close" && request.workspaceId === workspaceId && !allowClose) {
      if (memoryAdmission) {
        closeRetryStarted.resolve();
        await releaseCloseRetry.promise;
        return { closing: true, settled: true };
      }
      throw cleanupError;
    }
    return undefined;
  });
  t.after(async () => {
    allowClose = true;
    releaseCloseRetry.resolve();
    await broker.shutdown();
  });
  const open = () =>
    broker.openNativeCopilot(scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "fixture",
      github: null,
      sparky: null,
    });
  const session = await open();
  const reply = await session.send({
    authority: scope,
    turn: { model: "fixture", prompt: "Reply.", tools: [] },
    onEvent() {},
    onTool: async () => assert.fail("Unexpected tool call."),
  });
  await session.close();
  assert.deepEqual(reply, { type: "complete", text: "Native answer." });
  assert.deepEqual(errors, [cleanupError]);
  await assert.rejects(open(), cleanupError);
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 1);

  allowClose = true;
  const previous = await open();
  const previousWorkspace = calls.findLast((request) => request.op === "workspace.open");
  assert.ok(previousWorkspace);
  workspaceId = previousWorkspace.workspaceId;
  allowClose = false;
  memoryAdmission = true;
  const retiring = previous.close();
  await closeRetryStarted.promise;
  const next = open();
  try {
    await setImmediate();
    assert.equal(
      calls.filter(({ op }) => op === "workspace.open").length,
      3,
      "The capacity-admitting guest gets the request while the old workspace is still owned.",
    );
  } finally {
    releaseCloseRetry.resolve();
    await retiring;
    await (await next).close();
  }
});

test("a stopped native worker cannot strand foreground admissions on its old workspace", async (t) => {
  const originalBoot = randomUUID();
  let bootGeneration = originalBoot;
  let oldWorkspace: string | undefined;
  let allowOldClose = false;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return {
        ready: true,
        warmAdmission: true,
        ...(request.includeBootGeneration && { bootGeneration }),
      };
    }
    if (request.op === "workspace.open") {
      oldWorkspace ??= request.workspaceId;
      return { opened: true };
    }
    if (request.op === "native.start") {
      if (bootGeneration === originalBoot) {
        throw new MemberWorkerConnectionLost("Worker stopped before dispatch.");
      }
      return { accepted: true };
    }
    if (
      (request.op === "workspace.close" || request.op === "native.claim") &&
      request.expectedBootGeneration &&
      request.expectedBootGeneration !== bootGeneration
    ) {
      return { error: "not-ready" };
    }
    if (
      request.op === "workspace.close" &&
      request.workspaceId === oldWorkspace &&
      !allowOldClose
    ) {
      return { error: "not-found" };
    }
    if (request.op === "native.exchange") {
      return {
        admitted: true,
        frame:
          request.frame?.type === "open"
            ? { type: "ready", ...(request.frame.prepareSdk && { prepareSdk: true }) }
            : null,
      };
    }
    return undefined;
  });
  t.after(async () => {
    allowOldClose = true;
    await broker.shutdown();
  });
  const open = () =>
    broker.openNativeCopilot(invocation().scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "fixture",
      github: null,
      sparky: null,
    });
  await assert.rejects(open(), { message: "Native session retirement was not confirmed." });
  await assert.rejects(open(), { reason: "not-found" });
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 1);
  bootGeneration = randomUUID();
  await (await open()).close();
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 2);
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 2);
  for (const request of calls) {
    if ("workspaceId" in request && request.op !== "network.exchange") {
      assert.equal(
        request.expectedBootGeneration,
        request.workspaceId === oldWorkspace ? originalBoot : bootGeneration,
      );
    }
  }
  const { scope } = invocation();
  broker.requestHot(scope, "binding", "fixture", null);
  await setImmediate();
  const warm = await broker.takeReadyHot(scope, "binding", "fixture", null);
  assert.equal(warm.outcome, "ready");
  bootGeneration = randomUUID();
  assert.equal(await warm.session.claim(scope), false);
  await (await open()).close();
});

test("native turns relay named activity and retire before handing off a private read", async () => {
  const { scope } = invocation();
  const closing = Promise.withResolvers<void>();
  const reachedClose = Promise.withResolvers<void>();
  let turnId: string | undefined;
  let turns = 0;
  let activityPending = false;
  const image = Buffer.alloc(64 * 1024, 0xab);
  const imageChunks: Buffer[] = [];
  let imageTurnId: string | undefined;
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true };
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        if (request.frame?.type === "open") {
          return { admitted: true, frame: { type: "ready" } };
        }
        if (request.frame?.type === "imageChunk") {
          imageTurnId ??= request.frame.turnId;
          assert.equal(request.frame.turnId, imageTurnId);
          assert.equal(request.frame.mimeType, "image/png");
          const data = Buffer.from(request.frame.data, "base64");
          assert.ok(data.length <= 48 * 1024);
          imageChunks.push(data);
          assert.equal(request.frame.last, imageChunks.length === 2);
          return { admitted: true, frame: null };
        }
        if (request.frame?.type === "turn") {
          turnId = request.frame.turnId;
          if (++turns === 1) {
            assert.equal(request.frame.imageCount, 1);
            assert.equal(turnId, imageTurnId);
            assert.deepEqual(Buffer.concat(imageChunks), image);
            activityPending = true;
            return {
              admitted: true,
              frame: {
                type: "activity",
                turnId,
                callId: "search_1",
                name: "web_search",
                status: "running",
              },
            };
          }
          assert.equal(request.frame.imageCount, undefined);
          return {
            admitted: true,
            frame: {
              type: "tool",
              turnId,
              callId: "private_1",
              name: "recent_messages",
              arguments: {},
            },
          };
        }
        assert.equal(request.frame, null, "No private tool result may go back to the worker.");
        if (activityPending) {
          activityPending = false;
          return { admitted: true, frame: { type: "complete", turnId, text: "Public reply." } };
        }
        return { admitted: true, frame: null };
      case "workspace.close":
        reachedClose.resolve();
        await closing.promise;
        return { closing: true, settled: true };
      default:
        return undefined;
    }
  });
  const session = await broker.openNativeCopilot(
    scope,
    {
      type: "open",
      sessionId: "fixture",
      model: "sparky/fixture",
      github: null,
      sparky: { model: "fixture" },
    },
    {
      baseUrl: "https://provider.test/v1",
      model: "fixture",
      resolveCredential: async () => "synthetic",
    },
  );
  const activity: string[] = [];
  const argumentsForTurn = {
    authority: scope,
    onEvent(event: { type: string; name?: string }) {
      if (event.type === "activity" && event.name) {
        activity.push(event.name);
      }
    },
  };
  assert.deepEqual(
    await session.send({
      ...argumentsForTurn,
      turn: { model: "sparky/fixture", prompt: "Read a public page.", tools: [] },
      images: [{ mimeType: "image/png", bytes: image }],
      onTool: async () => assert.fail("Unexpected bridge call."),
    }),
    { type: "complete", text: "Public reply." },
  );
  assert.deepEqual(activity, ["web_search"]);
  let retired = false;
  let custody: { jobId: string; workspaceId: string } | undefined;
  const pending = session
    .send({
      ...argumentsForTurn,
      turn: {
        model: "sparky/fixture",
        prompt: "Read private context.",
        tools: [{ name: "recent_messages", description: "Read", parameters: {} }],
      },
      async onTool(event, _signal, expected) {
        assert.equal(event.name, "recent_messages");
        custody = expected;
        return { type: "retire" };
      },
    })
    .then((result) => {
      retired = true;
      return result;
    });
  await Promise.race([
    reachedClose.promise,
    pending.then(() => assert.fail("The native window returned without closing.")),
  ]);
  assert.equal(retired, false);
  closing.resolve();
  const result = await pending;
  assert.ok(custody);
  assert.deepEqual(result, {
    type: "retired",
    turnId,
    callId: "private_1",
    ...custody,
  });
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 1);
  assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 1);
  await broker.shutdown();
});

test("native backpressure retries on an independently prepared fallback only before output", async (t) => {
  for (const mode of [
    "recover",
    "no-response",
    "streamed",
    "unclassified",
    "revoked",
    "copilot-after-checkpoint",
    "sparky-rate-limit",
    "sparky-after-checkpoint",
    "sparky-after-output",
    "sparky-unsettled-checkpoint",
    "sparky-down",
  ] as const) {
    const streamed = mode === "streamed";
    const unclassified = mode === "unclassified";
    const noResponse = mode === "no-response";
    const unsettled = mode === "sparky-unsettled-checkpoint";
    const copilotCheckpoint = mode === "copilot-after-checkpoint";
    const sparkyCheckpoint =
      mode === "sparky-after-checkpoint" || mode === "sparky-after-output" || unsettled;
    const checkpointed = copilotCheckpoint || sparkyCheckpoint;
    const lateRefusal = mode === "sparky-after-output";
    const sparkyStatus = sparkyCheckpoint
      ? 503
      : mode === "sparky-rate-limit"
        ? 429
        : mode === "sparky-down"
          ? 530
          : null;
    const primaryModel = sparkyStatus ? "sparky/fixture" : "primary";
    await t.test(
      {
        recover: "opens the admitted fallback",
        "no-response": "opens the admitted fallback when the primary returns no output",
        streamed: "does not replay a streamed turn",
        unclassified: "retains an unclassified refusal without replaying it",
        revoked: "holds original turn authority during separate fallback admission",
        "copilot-after-checkpoint": "permits a Copilot refusal after acknowledging the first input",
        "sparky-rate-limit": "switches after the first Sparky 429 without asking the SDK to retry",
        "sparky-after-checkpoint":
          "permits a refusal before inference even when the first input is saved",
        "sparky-after-output": "blocks fallback after output even when the first input is saved",
        "sparky-unsettled-checkpoint": "blocks fallback when the checkpoint worker fails to retire",
        "sparky-down": "switches after the first Sparky outage without asking the SDK to retry",
      }[mode],
      async (subtest) => {
        const { scope, revoke } = invocation();
        const fallbackScope = invocation().scope;
        const provider = sparkyStatus
          ? subtest.mock.method(
              globalThis,
              "fetch",
              async () =>
                new Response(null, { status: sparkyStatus, headers: { "retry-after": "60" } }),
            )
          : undefined;
        let primaryTurnId: string | undefined;
        let primarySettled = false;
        const bootGeneration = randomUUID();
        const sdkSessionId = randomUUID();
        const leaseId = randomUUID();
        const requestId = randomUUID();
        const messageId = randomUUID();
        let firstMessageCommitted = false;
        let retirementUnavailable = unsettled;
        const sparkyRequest = (turnId: string) => ({
          admitted: true,
          frame: {
            type: "sparkyRequest",
            turnId,
            requestId: randomUUID(),
            data: Buffer.from('{"model":"fixture","messages":[]}').toString("base64"),
            last: true,
          },
        });
        const { broker, calls } = fixture(async (request) => {
          switch (request.op) {
            case "readiness.native":
              return { ready: true, bootGeneration };
            case "readiness.nativeJournal":
              return { ready: true, bootGeneration, journalRouting: true };
            case "native.start":
              return { accepted: true };
            case "native.journal.manifest":
              return {
                leaseId,
                sdkSessionId,
                files: (["events.jsonl", "workspace.yaml"] as const).map((name) => ({
                  name,
                  bytes: 1,
                  sha256: createHash("sha256").update("x").digest("hex"),
                })),
              };
            case "workspace.close":
              if (retirementUnavailable) {
                throw new MemberWorkerFailure("not-ready", "workspace.close");
              }
              primarySettled = true;
              primaryTurnId = undefined;
              return { closing: true, settled: true };
            case "native.exchange": {
              const frame = request.frame;
              if (frame === null && !primaryTurnId) {
                return { admitted: true, frame: null };
              }
              if (frame?.type === "open") {
                return {
                  admitted: true,
                  frame: {
                    type: "ready",
                    ...(frame.sessionId === sdkSessionId && { retainedState: true }),
                  },
                };
              }
              if (frame?.type === "turn" && frame.model === "fallback") {
                assert.equal(primarySettled, true);
                assert.equal(frame.reasoningEffort, "low");
                assert.equal(frame.contextSize, 32_768);
                assert.equal(frame.prompt, "Fallback-sized prompt.");
                return {
                  admitted: true,
                  frame: { type: "complete", turnId: frame.turnId, text: "Recovered." },
                };
              }
              if (frame?.type === "turn") {
                primaryTurnId = frame.turnId;
                if (checkpointed) {
                  assert.equal(frame.commitFirstMessage, true);
                  assert.equal(frame.clientTurnId, requestId);
                  return {
                    admitted: true,
                    frame: { type: "firstMessageSaved", turnId: frame.turnId, messageId },
                  };
                }
                if (sparkyStatus) {
                  return sparkyRequest(frame.turnId);
                }
                if (streamed) {
                  return {
                    admitted: true,
                    frame: { type: "delta", turnId: primaryTurnId, text: "Partial" },
                  };
                }
              }
              if (frame?.type === "firstMessageCommitted") {
                assert.ok(firstMessageCommitted);
                assert.equal(frame.messageId, messageId);
                if (!copilotCheckpoint) {
                  return lateRefusal
                    ? {
                        admitted: true,
                        frame: { type: "delta", turnId: frame.turnId, text: "Partial" },
                      }
                    : sparkyRequest(frame.turnId);
                }
              }
              if (lateRefusal && !frame && primaryTurnId) {
                return sparkyRequest(primaryTurnId);
              }
              if (sparkyStatus) {
                assert.fail("The SDK should not receive a retryable refusal.");
              }
              const turnId = primaryTurnId;
              primaryTurnId = undefined;
              return {
                admitted: true,
                frame: {
                  type: "requestFailed",
                  turnId,
                  reason: unclassified ? "unclassified" : noResponse ? "no_response" : "overloaded",
                  status: unclassified ? 400 : noResponse ? null : 503,
                  replaySafe: true,
                  ...(unclassified && {
                    diagnostic: {
                      name: "TypeError",
                      message: "Provider refused.",
                      code: "unknown",
                    },
                  }),
                },
              };
            }
            default:
              return undefined;
          }
        });
        subtest.after(() => {
          retirementUnavailable = false;
          return broker.shutdown();
        });
        const open = (model: string, authority: ScriptInvocation = scope) =>
          broker.openNativeCopilot(authority, {
            type: "open",
            sessionId: checkpointed ? sdkSessionId : randomUUID(),
            model,
            github: { kind: "member-oauth", token: "gho_synthetic" },
            sparky: null,
          });
        const primary = sparkyStatus
          ? await broker.openNativeCopilot(
              scope,
              {
                type: "open",
                sessionId: randomUUID(),
                model: primaryModel,
                github: null,
                sparky: { model: "fixture" },
              },
              {
                baseUrl: "https://provider.test/v1",
                model: "fixture",
                resolveCredential: async () => "synthetic-host-credential",
              },
              undefined,
              undefined,
              undefined,
              checkpointed ? async () => ({ sdkSessionId, leaseId }) : undefined,
            )
          : copilotCheckpoint
            ? await broker.openNativeCopilot(
                scope,
                {
                  type: "open",
                  sessionId: sdkSessionId,
                  model: primaryModel,
                  github: { kind: "member-oauth", token: "gho_synthetic" },
                  sparky: null,
                },
                undefined,
                undefined,
                undefined,
                undefined,
                async () => ({ sdkSessionId, leaseId }),
              )
            : await open(primaryModel);
        const observed: unknown[] = [];
        const callbacks = {
          authority: scope,
          onEvent() {},
          onTool: async () => assert.fail("Unexpected tool call."),
        };
        const result = primary.send(
          {
            ...callbacks,
            turn: {
              model: primaryModel,
              prompt: "Primary prompt.",
              tools: [],
              ...(checkpointed && { clientTurnId: requestId }),
            },
            ...(checkpointed && {
              async commitFirstMessage(_sealed, id) {
                assert.equal(id, messageId);
                firstMessageCommitted = true;
              },
              commitJournal: () => assert.fail("The rejected primary must not publish a reply."),
            }),
          },
          {
            async prepare() {
              return {
                session: await open("fallback", fallbackScope),
                input: {
                  ...callbacks,
                  authority: {
                    ...fallbackScope,
                    async revalidate() {
                      await fallbackScope.revalidate();
                      if (mode === "revoked") {
                        revoke();
                      }
                    },
                  },
                  turn: {
                    model: "fallback",
                    prompt: "Fallback-sized prompt.",
                    reasoningEffort: "low",
                    contextSize: 32_768,
                    tools: [],
                  },
                },
              };
            },
            onAttempt: (event) => observed.push(event),
          },
        );
        if (unclassified) {
          await assert.rejects(result, {
            replaySafe: false,
            failure: {
              reason: "unclassified",
              status: 400,
              diagnostic: { name: "TypeError", message: "Provider refused.", code: "unknown" },
            },
          });
          assert.deepEqual(observed, []);
        } else if (unsettled) {
          await assert.rejects(result, /Native session retirement was not confirmed/u);
          assert.deepEqual(observed, []);
        } else if (streamed || lateRefusal) {
          await assert.rejects(result, { replaySafe: false });
          assert.deepEqual(observed, []);
        } else if (mode === "revoked") {
          await assert.rejects(result, /Current invocation revoked/u);
          assert.equal(
            calls.some(
              (request) =>
                request.op === "native.exchange" &&
                request.frame?.type === "turn" &&
                request.frame.model === "fallback",
            ),
            false,
          );
        } else {
          assert.deepEqual(await result, { type: "complete", text: "Recovered." });
          assert.deepEqual(observed, [
            {
              reason:
                sparkyStatus === 429
                  ? "rate_limit"
                  : sparkyStatus === 530
                    ? "server_error"
                    : noResponse
                      ? "no_response"
                      : "overloaded",
              status: noResponse ? null : (sparkyStatus ?? 503),
              primaryModel,
              fallbackModel: "fallback",
            },
          ]);
        }
        if (provider) {
          assert.equal(provider.mock.callCount(), 1);
        }
        assert.equal(
          calls.filter(({ op }) => op === "native.start").length,
          streamed || lateRefusal || unsettled || unclassified ? 1 : 2,
        );
      },
    );
  }
});

function invocation(memberId = "member-a", inputs: ScriptInvocation["inputs"] = []) {
  const controller = new AbortController();
  let current = true;
  const assertCurrent = () => {
    if (!current) {
      throw new Error("Current invocation revoked.");
    }
  };
  return {
    controller,
    revoke: () => {
      current = false;
    },
    scope: {
      memberId,
      sessionId: randomUUID(),
      runId: randomUUID(),
      inputs,
      signal: controller.signal,
      assertCurrent,
      revalidate: async () => assertCurrent(),
    } satisfies ScriptInvocation,
  };
}

test("owner Copilot refuses old worker media before sending input or resolving credentials", async () => {
  const { broker, calls } = fixture(undefined, undefined, undefined, { ready: false });
  const { scope } = invocation();
  await assert.rejects(
    broker.runOwnerCopilotTurn(scope, {
      model: "sparky/example",
      prompt: "Owner turn",
      baseUrl: "https://provider.test/v1",
      resolveCredential: async () => assert.fail("Unadmitted worker requested a credential"),
      onEvent: () => assert.fail("Unadmitted worker emitted output"),
    }),
    { code: "script_unavailable" },
  );
  assert.deepEqual(
    calls.map(({ op }) => op),
    ["readiness"],
  );
});

test("owner automation decisions require matching media before opening a workspace", async () => {
  const { broker, calls } = fixture(undefined, undefined, undefined, { ready: true });
  const { scope } = invocation();
  const tool = createNotificationDecisionTool({
    assertInvocationCurrent: scope.assertCurrent,
    toolRuntimeBindings: {
      [AUTOMATIONS_CHAT_PLUGIN_ID]: {
        decideNotification: () => assert.fail("Unexpected decision"),
      },
    },
  });
  assert.ok(tool);
  await assert.rejects(
    broker.runOwnerCopilotTurn(scope, {
      provider: "github-copilot",
      model: "fixture-model",
      prompt: "Record an automation decision.",
      baseUrl: "https://api.individual.githubcopilot.com",
      resolveCredential: async () => assert.fail("Unexpected credential request"),
      onEvent: () => assert.fail("Unexpected worker event"),
      automationTools: [tool],
    }),
    { code: "script_unavailable" },
  );
  assert.deepEqual(
    calls.map(({ op }) => op),
    ["readiness"],
  );
});

test("owner document reads dispatch only with matching media", async () => {
  for (const documentsReady of [false, true]) {
    const stop = new Error("Stopped at owner.start.");
    const { broker, calls } = fixture(
      async (request) => {
        if (request.op === "owner.start") {
          assert.deepEqual(
            request.automationTools?.map(({ name }) => name),
            [ATTACHMENT_TOOL_NAME],
          );
          throw stop;
        }
        return undefined;
      },
      undefined,
      undefined,
      { ready: true, documentsReady },
    );
    const { scope } = invocation();
    const run = broker.runOwnerCopilotTurn(scope, {
      provider: "github-copilot",
      model: "fixture-model",
      prompt: "Read the attached document.",
      baseUrl: "https://api.individual.githubcopilot.com",
      resolveCredential: async () => assert.fail("Unexpected credential request"),
      onEvent: () => assert.fail("Unexpected worker event"),
      documentTool: {
        name: ATTACHMENT_TOOL_NAME,
        description: "Read an admitted document.",
        parameters: AttachmentReadSchema,
        execute: async () => assert.fail("Unexpected document read"),
      },
    });
    if (documentsReady) {
      await assert.rejects(run, (error) => error === stop);
    } else {
      await assert.rejects(run, { code: "script_unavailable" });
    }
    assert.deepEqual(
      calls.map(({ op }) => op),
      documentsReady
        ? ["readiness", "workspace.open", "owner.start", "workspace.close"]
        : ["readiness"],
    );
  }
});

test("owner Copilot keeps provider backpressure authoritative and closes the worker workspace", async (t) => {
  const model = "sparky/example";
  const body = Buffer.from(
    JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "Owner turn" }] }),
  );
  const provider = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 429, headers: { "retry-after": "120" } }),
  );
  const { broker, calls } = fixture(
    async (call) => {
      switch (call.op) {
        case "owner.start":
          return { accepted: true };
        case "owner.inference":
          assert.equal(call.action.phase, "poll");
          return { data: body.toString("base64"), offset: 0, totalBytes: body.length };
        case "workspace.output":
          return { data: "", eof: false, totalBytes: 0 };
        default:
          return undefined;
      }
    },
    createProtectedScriptBroker,
    undefined,
    { ready: true },
  );
  const { scope } = invocation();
  await assert.rejects(
    broker.runOwnerCopilotTurn(scope, {
      model,
      prompt: "Owner turn",
      baseUrl: "https://provider.test/v1",
      resolveCredential: async () => "synthetic-credential",
      onEvent: () => assert.fail("Rejected turn emitted output"),
    }),
    { code: "provider_busy" },
  );
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(calls.at(-1)?.op, "workspace.close");
});

test("settled owner replies survive cleanup refusal without releasing the workspace", async (t) => {
  const model = "sparky/example";
  const request = Buffer.from(
    JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "Owner turn" }] }),
  );
  const response = "data: [DONE]\n\n";
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(response, { headers: { "content-type": "text/event-stream" } }),
  );
  const text = "Caf\u00e9";
  const output = Buffer.from(
    JSON.stringify({ type: "delta", text }) +
      "\n" +
      JSON.stringify({ type: "usage", outputTokens: 2 }) +
      "\n" +
      JSON.stringify({ type: "complete", text }) +
      "\n",
  );
  const split = output.indexOf(0xc3) + 1;
  let finished = false;
  let recoverCleanup = false;
  const { broker, calls, errors } = fixture(
    async (call) => {
      switch (call.op) {
        case "owner.start":
          finished = false;
          return { accepted: true };
        case "workspace.close":
          return recoverCleanup ? undefined : { error: "internal-error" };
        case "owner.inference":
          switch (call.action.phase) {
            case "poll":
              return { offset: 0, totalBytes: request.length, data: request.toString("base64") };
            case "data":
              assert.equal(Buffer.from(call.action.data, "base64").toString(), response);
              break;
            case "finish":
              finished = true;
              break;
          }
          return { accepted: true };
        case "workspace.output": {
          const end = call.offset === 0 ? split : output.length;
          return {
            data: finished ? output.subarray(call.offset, end).toString("base64") : "",
            totalBytes: finished ? output.length : 0,
            eof: finished && end === output.length,
          };
        }
        case "workspace.status":
          return {
            state: "exited",
            settled: true,
            executionSettled: true,
            workspaceClosed: false,
            exitCode: 0,
            textBytes: output.length,
            textTruncated: false,
          };
        default:
          return undefined;
      }
    },
    undefined,
    undefined,
    { ready: true },
  );
  const { scope } = invocation();
  const events: unknown[] = [];
  const run = (actor: typeof scope) =>
    broker.runOwnerCopilotTurn(actor, {
      model,
      prompt: "Owner turn",
      baseUrl: "https://provider.test/v1",
      resolveCredential: async () => "synthetic-credential",
      onEvent: (event) => {
        events.push(event);
      },
    });
  assert.equal(await run(scope), text);
  assert.deepEqual(events, [
    { type: "delta", text },
    { type: "usage", outputTokens: 2 },
  ]);
  assert.deepEqual(
    calls.slice(-4).map(({ op }) => op),
    ["workspace.status", "workspace.close", "workspace.close", "workspace.close"],
  );
  assert.ok(
    errors.some((error) => error instanceof Error && /internal-error/u.test(error.message)),
  );
  assert.equal(await run(invocation().scope), text);
  recoverCleanup = true;
  assert.equal(await run(invocation().scope), text);
  await broker.shutdown();
});

async function provePairedSdkScript(
  t: TestContext,
  stopAt?: "workspace.open" | "workspace.executeLocal",
  extended = false,
) {
  const model = "fixture-model";
  const path = "proof.py";
  const prompt = "Run the fixture.";
  const fullPrompt = `Extended history: ${"Earlier turn. ".repeat(24_000)}\n${prompt}`;
  const sdkPrefix = "<current_datetime>2026-01-01T00:00:00Z</current_datetime>\n\n";
  const tool = (id: string, name: string, args: object) => ({
    type: "function_call",
    status: "completed",
    call_id: id,
    name,
    arguments: JSON.stringify(args),
  });
  const write = tool("call_write", "temporary_file_write", { path, text: "print(42)" });
  const execute = tool("call_run", "script_execute", { path, language: "python" });
  const input = {
    model,
    stream: true,
    messages: [
      { role: "user", content: extended ? sdkPrefix + OWNER_WORKER_EXTENDED_PROMPT : prompt },
    ],
  };
  const runTool = (call: typeof write) => ({
    type: "alcove.tool",
    id: call.call_id,
    name: call.name,
    arguments: JSON.parse(call.arguments),
  });
  const follow = (call: typeof write) => ({
    ...input,
    messages: [...input.messages, { role: "tool", tool_call_id: call.call_id, content: "forged" }],
  });
  const requests = [input, runTool(write), follow(write), runTool(execute), follow(execute)];
  let round = 0;
  let nativeFinished = false;
  let ownerId: string | undefined;
  const reply = Buffer.from('{"type":"complete","text":"Done."}\n');
  const scriptOutput = Buffer.from("42\n");
  const { scope, controller } = invocation();
  const { broker, calls, errors } = fixture(
    async (call) => {
      if (
        (stopAt === "workspace.open" && call.op === stopAt && call.parentWorkspaceId) ||
        (stopAt === "workspace.executeLocal" && call.op === stopAt)
      ) {
        controller.abort();
      }
      switch (call.op) {
        case "owner.start":
          ownerId = call.workspaceId;
          return { accepted: true };
        case "owner.inference":
          if (call.action.phase === "poll") {
            const bytes = Buffer.from(JSON.stringify(requests[round]));
            return { offset: 0, totalBytes: bytes.length, data: bytes.toString("base64") };
          }
          if (call.action.phase === "continue") {
            round++;
          } else if (call.action.phase === "finish") {
            nativeFinished = true;
          }
          return { accepted: true };
        case "workspace.output": {
          const bytes =
            call.workspaceId !== ownerId ? scriptOutput : nativeFinished ? reply : Buffer.alloc(0);
          return {
            data: bytes.toString("base64"),
            totalBytes: bytes.length,
            eof: call.workspaceId !== ownerId || nativeFinished,
          };
        }
        case "workspace.status":
          return {
            state: "exited",
            settled: true,
            executionSettled: true,
            workspaceClosed: false,
            exitCode: 0,
            textBytes: call.workspaceId === ownerId ? reply.length : scriptOutput.length,
            textTruncated: false,
          };
        default:
          return undefined;
      }
    },
    undefined,
    async () => true,
    { ready: true, scriptsReady: true },
  );
  await broker.start();
  const payloads: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    payloads.push(JSON.parse(String(init.body)));
    if (!stopAt && !extended) {
      assert.equal(new Headers(init.headers).get("Copilot-Vision-Request"), "true");
    }
    const call = round === 0 ? write : round === 2 ? execute : undefined;
    const response = {
      type: "response.completed",
      response: { status: "completed", output: call ? [call] : [] },
    };
    return new Response(`data: ${JSON.stringify(response)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const result = broker.runOwnerCopilotTurn(scope, {
    model,
    prompt: extended ? fullPrompt : prompt,
    provider: "github-copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    resolveCredential: async () => "synthetic",
    scripts: { observe: async () => {} },
    ...(extended && { extendedContext: { size: 872_000, maxOutputTokens: 1024 } }),
    ...(!stopAt &&
      !extended && {
        images: [{ type: "image", mimeType: "image/png", data: INLINE_PNG_BASE64 }],
        imageHistory: [
          {
            role: "user",
            text: "Earlier user image.",
            images: [{ type: "image", mimeType: "image/png", data: INLINE_PNG_BASE64 }],
          },
          { role: "assistant", text: "Earlier assistant answer." },
        ],
      }),
    onEvent() {},
  });
  if (stopAt) {
    await assert.rejects(result, { name: "AbortError" });
    await broker.closeTurn(scope);
    const [owner, pair] = calls.filter((call) => call.op === "workspace.open");
    assert.ok(owner && pair);
    assert.deepEqual(
      new Set(
        calls.filter((call) => call.op === "workspace.close").map((call) => call.workspaceId),
      ),
      new Set([owner.workspaceId, pair.workspaceId]),
    );
    const next = broker.openSession(invocation("member-b").scope);
    await next.bindings.write({ path, text: "print(43)" });
    await next.close();
    assert.deepEqual(errors, []);
    return;
  }
  assert.equal(await result, "Done.");
  assert.equal(payloads.length, 3);
  for (const { input: providerInput } of payloads) {
    assert.ok(Array.isArray(providerInput));
    const conversation = providerInput.filter(
      ({ role }) => role === "user" || role === "assistant",
    );
    const visionPart = {
      type: "input_image",
      image_url: `data:image/png;base64,${INLINE_PNG_BASE64}`,
      detail: "auto",
    };
    assert.deepEqual(
      conversation,
      extended
        ? [{ role: "user", content: sdkPrefix + fullPrompt }]
        : [
            {
              role: "user",
              content: [{ type: "input_text", text: "Earlier user image." }, visionPart],
            },
            { role: "assistant", content: "Earlier assistant answer." },
            {
              role: "user",
              content: [{ type: "input_text", text: "Run the fixture." }, visionPart],
            },
          ],
    );
  }
  assert.ok(calls.some(({ op }) => op === "owner.start"));
  assert.ok(!JSON.stringify(calls).includes(INLINE_PNG_BASE64));
  assert.ok(!JSON.stringify(calls).includes("Earlier user image."));
  if (extended) {
    assert.ok(
      calls.some(
        (call) => call.op === "owner.start" && call.prompt === OWNER_WORKER_EXTENDED_PROMPT,
      ),
    );
    assert.ok(!JSON.stringify(calls).includes("Extended history:"));
    assert.ok(payloads.every((payload) => payload.max_output_tokens === 1024));
  }
  const continued = JSON.stringify(payloads[2]?.input);
  assert.match(continued, /"exitCode\\":0/u);
  assert.match(continued, /42/u);
  assert.doesNotMatch(continued, /forged/u);
  const [owner, pair] = calls.filter((call) => call.op === "workspace.open");
  assert.ok(owner && pair);
  assert.equal(pair.parentWorkspaceId, owner.workspaceId);
  assert.equal(pair.memberKey, owner.memberKey);
  const staged = calls.find((call) => call.op === "workspace.write");
  assert.ok(staged);
  assert.equal(staged.workspaceId, pair.workspaceId);
  assert.equal(Buffer.from(staged.data, "base64").toString(), "print(42)");
  const runs = calls.filter((call) => call.op === "workspace.executeLocal");
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.workspaceId, pair.workspaceId);
  assert.equal(
    calls.some((call) => call.op === "workspace.execute" || call.op === "network.exchange"),
    false,
  );
  assert.deepEqual(
    calls.filter((call) => call.op === "workspace.close").map((call) => call.workspaceId),
    [pair.workspaceId, owner.workspaceId],
  );
  assert.deepEqual(errors, []);
}

test("owner SDK stages and executes a script in one paired networkless workspace", (t) =>
  provePairedSdkScript(t));

test("owner SDK keeps extended context on the host through tool continuations", (t) =>
  provePairedSdkScript(t, undefined, true));

for (const stopAt of ["workspace.open", "workspace.executeLocal"] as const) {
  test(`stopping a paired SDK script during ${stopAt} leaves the broker ready`, (t) =>
    provePairedSdkScript(t, stopAt));
}

function tools(bindings: unknown, assertInvocationCurrent = () => {}) {
  let factory: OpenClawPluginToolFactory<2> | undefined;
  scriptPlugin.register(
    createTestPluginApi({
      registerTool(tool) {
        if (typeof tool === "object" && "create" in tool) {
          factory = tool;
        }
      },
    }),
  );
  assert.ok(factory);
  return factory.create({
    assertInvocationCurrent,
    toolRuntimeBindings: { [SCRIPT_PLUGIN_ID]: bindings },
  });
}

test("the script tool refuses browser execution before opening a worker workspace", async (t) => {
  const f = fixture();
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  const registered = tools(session.bindings);
  assert.ok(Array.isArray(registered));
  const execute = registered.find((tool) => tool.name === "script_execute");
  assert.ok(execute);
  await assert.rejects(
    execute.execute("retired-browser", { language: "browser", path: "browse.js" }),
    /Invalid/u,
  );
  assert.ok(!f.calls.some(({ op }) => op.startsWith("workspace.")));
});

test("a bound not-ready peer closes only after its actual terminal job receipt", async (t) => {
  const f = fixture(async (request) => {
    if (request.op === "network.exchange") {
      f.statuses.set(request.jobId, "exited");
      return { error: "not-ready" };
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  const result = await session.bindings.execute({ language: "node", path: "script.js" });
  assert.equal(result.state, "exited");
  assert.equal(result.settled, true);
  const exchanges = f.calls.filter((call) => call.op === "network.exchange");
  assert.equal(exchanges.length, 1, "The closed peer must not receive a fabricated ack or retry.");
  assert.equal(f.calls.filter((call) => call.op === "workspace.status").length, 1);
  assert.deepEqual(f.errors, []);
});

test("an early bound peer refusal waits for the existing native watcher without network retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const observed = Promise.withResolvers<void>();
  const f = fixture(async (request) => {
    if (request.op === "network.exchange") {
      return { error: "not-ready" };
    }
    if (request.op === "workspace.status") {
      observed.resolve();
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  const execution = session.bindings.execute({ language: "node", path: "script.js" });
  await observed.promise;
  await setImmediate();
  const accepted = f.calls.find((call) => call.op === "workspace.execute");
  assert.ok(accepted?.op === "workspace.execute");
  assert.equal((await session.bindings.status()).settled, false);
  f.statuses.set(accepted.jobId, "exited");
  t.mock.timers.tick(250);
  const result = await execution;
  assert.equal(result.state, "exited");
  assert.equal(result.settled, true);
  assert.equal(f.calls.filter((call) => call.op === "network.exchange").length, 1);
  assert.deepEqual(f.errors, []);
});

test("a bound refused peer with unavailable native status stays unavailable", async (t) => {
  const f = fixture(async (request) => {
    if (request.op === "network.exchange") {
      return { error: "not-ready" };
    }
    if (request.op === "workspace.status") {
      return { error: "not-found" };
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await assert.rejects(
    session.bindings.execute({ language: "node", path: "script.js" }),
    /unavailable/u,
  );
  assert.equal(f.broker.availability().available, false);
  assert.equal(f.calls.filter((call) => call.op === "workspace.status").length, 1);
  assert.equal(f.calls.filter((call) => call.op === "network.exchange").length, 1);
  assert.equal(f.errors.length, 1);
  await session.close();
});

test("a refused peer cannot turn its existing observation timeout into successful settlement", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const observed = Promise.withResolvers<void>();
  const f = fixture(async (request) => {
    if (request.op === "network.exchange") {
      return { error: "not-ready" };
    }
    if (request.op === "workspace.status") {
      observed.resolve();
    }
    return undefined;
  });
  t.after(async () => {
    await assert.rejects(f.broker.shutdown(), /cleanup did not settle/u);
  });
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  const execution = session.bindings.execute({ language: "node", path: "script.js" });
  const rejected = assert.rejects(execution, /unavailable/u);
  await observed.promise;
  await setImmediate();
  t.mock.timers.tick(65_000);
  await rejected;
  assert.equal(f.broker.availability().available, false);
  assert.equal((await session.bindings.status()).settled, false);
  assert.ok(
    f.errors.some(
      (error) => error instanceof Error && error.message.includes("existing observation deadline"),
    ),
  );
  assert.equal(f.calls.filter((call) => call.op === "network.exchange").length, 1);
});

test("a genuine closing network write failure remains reported despite a whole-workspace receipt", async (t) => {
  const f = fixture(async (request) => {
    if (
      request.op === "network.exchange" &&
      request.messages.some((message) => message.type === "revoked")
    ) {
      throw new Error("Genuine closing network write failure.");
    }
    return undefined;
  });
  t.after(async () => {
    await assert.rejects(f.broker.shutdown(), /cleanup did not settle/u);
  });
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await session.bindings.execute({ language: "node", path: "script.js" });
  await assert.rejects(session.bindings.stop(), /unconfirmed operation/u);
  assert.equal((await session.bindings.status()).settled, false);
  assert.ok(f.calls.some((call) => call.op === "workspace.close"));
});

test("uncertain network transport is not reclassified by probing a terminal status", async (t) => {
  const f = fixture(async (request) => {
    if (request.op === "network.exchange") {
      throw new Error("Native transport EOF.");
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await assert.rejects(
    session.bindings.execute({ language: "node", path: "script.js" }),
    /unavailable/u,
  );
  assert.equal(f.calls.filter((call) => call.op === "workspace.status").length, 0);
  assert.equal(f.broker.availability().available, false);
  assert.equal(f.errors.length, 1);
  await session.close();
  assert.equal(f.calls.filter((call) => call.op === "workspace.execute").length, 1);
  assert.equal(f.calls.filter((call) => call.op === "network.exchange").length, 1);
});

test("requested binary publication uses the held file owner and canonical file projection", async (t) => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 13, 10]);
  let totalBytes = bytes.length;
  const f = fixture(async (request) => {
    if (request.op === "workspace.read") {
      const end = Math.min(bytes.length, request.offset + request.limit);
      return {
        data: bytes.subarray(request.offset, end).toString("base64"),
        totalBytes,
        eof: end === totalBytes,
      };
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  let committed = 0;
  const artifact = {
    id: `artifact-${randomUUID()}`,
    version: "committed-version",
    name: "requested.bin",
    kind: "file",
    size: bytes.length,
    updatedAt: 1,
    chatIds: [],
  } as const;
  const session = f.broker.openSession({
    ...invocation().scope,
    files: {
      async execute(input) {
        assert.equal(input.action, "create");
        assert.ok(input.action === "create" && input.encoding === "base64");
        assert.equal(input.filename, artifact.name);
        assert.deepEqual(Buffer.from(input.content, "base64"), bytes);
        committed++;
        return { artifact, writeApplied: true };
      },
    },
  });
  const registered = tools(session.bindings);
  assert.ok(Array.isArray(registered));
  const publish = registered.find((tool) => tool.name === "script_publish");
  assert.ok(publish, "Only a held current file owner can expose publication.");
  const result = await publish.execute("publish", {
    path: "requested.bin",
    filename: "requested.bin",
  });
  assert.equal(committed, 1);
  assert.deepEqual(projectToolResult("script_publish", result.details).files, [
    {
      id: artifact.id,
      version: artifact.version,
      name: artifact.name,
      size: artifact.size,
    },
  ]);
  const reads = f.calls.filter((call) => call.op === "workspace.read");
  assert.ok(reads[0]?.op === "workspace.read" && reads[0].limit === 1);
  totalBytes = 9 * 1024 * 1024;
  await assert.rejects(
    publish.execute("oversize", { path: "requested.bin", filename: "requested.bin" }),
    /8MiB/u,
  );
  assert.equal(f.calls.filter((call) => call.op === "workspace.read").length, reads.length + 1);
  assert.equal(committed, 1);
});

test("owned jobs bind the network and revoke it before native cancellation", async (t) => {
  const f = fixture();
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await session.bindings.execute({ language: "node", path: "script.js" });
  const execution = f.calls.findIndex((call) => call.op === "workspace.execute");
  const binding = f.calls.findIndex((call) => call.op === "network.exchange");
  assert.ok(binding > execution, "The accepted Job must bind before execution is exposed.");
  const first = f.calls[binding];
  assert.ok(first?.op === "network.exchange");
  assert.deepEqual(first.messages, []);
  await session.bindings.stop();
  const revocation = f.calls.findIndex(
    (call) =>
      call.op === "network.exchange" && call.messages.some((message) => message.type === "revoked"),
  );
  const cancellation = f.calls.findIndex((call) => call.op === "workspace.cancel");
  assert.ok(revocation > binding && cancellation > revocation);
  assert.deepEqual(f.errors, []);
});

test("private script jobs stage only admitted bytes, execute locally, and revoke their own workspace", async (t) => {
  const f = fixture(undefined, createProtectedScriptBroker, async () => true);
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const source = Buffer.from('console.log("local fixture")');
  const actor = invocation("private-member", [{ id: "current-script", bytes: source }]);
  const session = f.broker.openSession({ ...actor.scope, networkless: true });
  const registered = tools(session.bindings);
  assert.ok(Array.isArray(registered));
  assert.ok(!registered.some((tool) => tool.name === "script_publish"));
  const execute = registered.find((tool) => tool.name === "script_execute");
  assert.ok(execute);
  await assert.rejects(
    execute.execute("foreign-policy", { language: "node", path: "script.js", networkless: false }),
    /Invalid/u,
  );
  await assert.rejects(
    session.bindings.input({ attachmentId: "foreign-script", path: "script.js" }),
    /not an admitted current/u,
  );
  await session.bindings.input({ attachmentId: "current-script", path: "script.js" });
  const staged = f.calls.find((call) => call.op === "workspace.write");
  assert.ok(staged);
  assert.deepEqual(Buffer.from(staged.data, "base64"), source);
  assert.equal(
    (await session.bindings.execute({ language: "node", path: "script.js" })).state,
    "running",
  );
  const execution = f.calls.find((call) => call.op === "workspace.executeLocal");
  assert.ok(execution);
  assert.equal(execution.workspaceId, staged.workspaceId);
  assert.equal(execution.path, staged.path);
  f.statuses.set(execution.jobId, "exited");
  assert.equal((await session.bindings.status()).settled, true);
  assert.match((await session.bindings.output({})).text, /alert\("inert"\)/u);

  await session.bindings.execute({ language: "node", path: "script.js" });
  assert.equal((await session.bindings.stop()).workspaceClosed, true);
  await f.broker.closeTurn(actor.scope);
  assert.throws(() => f.broker.openSession({ ...actor.scope, networkless: true }), /unavailable/u);
  actor.revoke();
  await assert.rejects(
    session.bindings.execute({ language: "node", path: "script.js" }),
    /revoked/u,
  );
  const executions = f.calls.filter((call) => call.op === "workspace.executeLocal");
  assert.equal(executions.length, 2);
  assert.ok(
    f.calls.some((call) => call.op === "workspace.cancel" && call.jobId === executions[1]?.jobId),
  );
  assert.ok(
    f.calls.some(
      (call) => call.op === "workspace.close" && call.workspaceId === execution.workspaceId,
    ),
  );
  assert.ok(
    !f.calls.some((call) => call.op === "network.exchange" || call.op === "workspace.execute"),
  );
  assert.deepEqual(f.errors, []);
});

test("script transcript settlement reads the closed worker's exact exit status", async (t) => {
  const terminal = {
    state: "exited",
    settled: true,
    executionSettled: true,
    workspaceClosed: true,
    exitCode: 7,
    textBytes: 12,
    textTruncated: false,
  };
  let job: { workspaceId: string; jobId: string } | undefined;
  let closed = false;
  let missing = false;
  const { broker, errors } = fixture(
    async (request) => {
      if (request.op === "workspace.executeLocal") {
        job = { workspaceId: request.workspaceId, jobId: request.jobId };
      } else if (request.op === "workspace.close") {
        closed = true;
      } else if (request.op === "workspace.status") {
        assert.ok(closed && job);
        assert.equal(request.workspaceId, job.workspaceId);
        assert.equal(request.jobId, job.jobId);
        return missing ? { error: "not-found" } : terminal;
      }
      return undefined;
    },
    createProtectedScriptBroker,
    async () => true,
  );
  t.after(() => broker.shutdown());
  await broker.start();
  const session = broker.openSession({ ...invocation().scope, networkless: true });
  assert.equal(
    (await session.bindings.execute({ language: "node", path: "script.js" })).state,
    "running",
  );
  assert.deepEqual(await session.settleForTranscript(), terminal);
  missing = true;
  closed = false;
  const next = broker.openSession({ ...invocation().scope, networkless: true });
  await next.bindings.execute({ language: "node", path: "script.js" });
  assert.equal(await next.settleForTranscript(), undefined);
  assert.equal(broker.availability(true).available, true);
  assert.equal(errors.length, 1);
});

test("an older worker refuses private execution without disabling ordinary scripts", async (t) => {
  const f = fixture(undefined, createProtectedScriptBroker, async () => false);
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  assert.equal(f.broker.availability().available, true);
  const actor = invocation();
  assert.throws(() => f.broker.openSession({ ...actor.scope, networkless: true }), /unavailable/u);
  const ordinary = f.broker.openSession(actor.scope);
  await ordinary.bindings.execute({ language: "node", path: "script.js" });
  assert.ok(f.calls.some((call) => call.op === "network.exchange"));
});

test("a native downgrade refuses a previously admitted private script without falling back", async (t) => {
  const f = fixture(
    async (request) =>
      request.op === "workspace.executeLocal" ? { error: "not-ready" } : undefined,
    createProtectedScriptBroker,
    async () => true,
  );
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession({ ...invocation().scope, networkless: true });
  await assert.rejects(
    session.bindings.execute({ language: "bash", path: "script.sh" }),
    /unavailable/u,
  );
  assert.equal(f.broker.availability(true).available, false);
  assert.deepEqual(
    f.calls.map((call) => call.op),
    ["readiness", "workspace.open", "workspace.executeLocal", "workspace.close"],
  );
  const ordinary = f.broker.openSession(invocation().scope);
  await ordinary.bindings.execute({ language: "bash", path: "script.sh" });
  assert.ok(f.calls.some((call) => call.op === "network.exchange"));
  assert.deepEqual(f.errors, []);
});

test("script staging recovers from a confirmed workspace capacity refusal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let opened = false;
  const f = fixture(async (request) => {
    if (request.op === "workspace.open" && !opened) {
      opened = true;
      return { error: "capacity" };
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  const staging = session.bindings.write({ path: "script.js", text: "1" });
  await setImmediate();
  assert.equal(f.broker.availability().available, true);
  assert.deepEqual(
    f.calls.map((call) => call.op),
    ["readiness", "workspace.open"],
  );
  t.mock.timers.tick(250);
  assert.deepEqual(await staging, { writtenBytes: 1 });
  await session.close();
  assert.deepEqual(
    f.calls.map((call) => call.op),
    ["readiness", "workspace.open", "workspace.open", "workspace.write", "workspace.close"],
  );
});

test("a script tool stops waiting at the admission deadline without cleaning up an unallocated workspace", async (t) => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === 6_000 ? deadline.signal : timeout(ms),
  );
  const f = fixture(async (request) =>
    request.op === "workspace.open" ? { error: "capacity" } : undefined,
  );
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  const registered = tools(session.bindings);
  assert.ok(Array.isArray(registered));
  const write = registered.find((tool) => tool.name === "temporary_file_write");
  assert.ok(write);
  const staging = write.execute("stage", { path: "script.js", text: "1" });
  await setImmediate();
  deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
  assert.deepEqual((await staging).details, { error: "script_workspace_busy" });
  await session.close();
  assert.equal(f.broker.availability().available, true);
  assert.deepEqual(
    f.calls.map((call) => call.op),
    ["readiness", "workspace.open"],
  );
  assert.deepEqual(f.errors, []);
});

test("script admission does not send an open when the deadline elapses before dispatch", async (t) => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === 6_000 ? deadline.signal : timeout(ms),
  );
  const f = fixture(undefined, undefined, undefined, undefined, async (request) => {
    if (request.op === "workspace.open") {
      deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await assert.rejects(session.bindings.write({ path: "script.js", text: "1" }), {
    code: "script_workspace_busy",
  });
  await session.close();
  assert.deepEqual(
    f.calls.map((call) => call.op),
    ["readiness"],
  );
  assert.equal(f.broker.availability().available, true);
});

test("a worker execution capacity refusal fails one script without disabling the broker", async (t) => {
  let refused: string | undefined;
  const f = fixture(async (request) => {
    if (request.op === "workspace.execute" && !refused) {
      refused = request.jobId;
      return { error: "capacity" };
    }
    // The relay has no job for a refused execution.
    return request.op === "network.exchange" && request.jobId === refused
      ? { error: "not-found" }
      : undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const first = f.broker.openSession(invocation().scope);
  await assert.rejects(first.bindings.execute({ language: "python", path: "script.py" }));
  assert.equal(f.broker.availability().available, true);
  assert.deepEqual(
    f.calls.map((call) => call.op),
    ["readiness", "workspace.open", "workspace.execute", "workspace.close"],
  );
  const next = f.broker.openSession(invocation().scope);
  await next.bindings.execute({ language: "python", path: "script.py" });
  assert.ok(f.calls.some((call) => call.op === "network.exchange"));
  assert.deepEqual(f.errors, []);
});

test("disabled or missing native runtime exposes no script tools or fallback", async () => {
  let calls = 0;
  const disabled = createProtectedScriptBroker({
    enabled: false,
    control: {
      exchange: async () => {
        calls++;
        throw new Error("Must not contact worker.");
      },
    },
    onCleanupError: (error) => assert.fail(String(error)),
  });
  await disabled.start();
  assert.equal(calls, 0);
  assert.deepEqual(disabled.availability(), { available: false, reason: "disabled" });
  assert.throws(() => disabled.openSession(invocation().scope), /unavailable/u);
  const missing = createProtectedScriptBroker({
    enabled: true,
    onCleanupError: (error) => assert.fail(String(error)),
  });
  await assert.rejects(missing.start(), /unavailable/u);
  assert.deepEqual(missing.availability(), { available: false, reason: "unavailable" });
  assert.throws(() => missing.openSession(invocation().scope), /unavailable/u);
  assert.equal(tools(undefined), null);
  let handshakes = 0;
  const failed = fixture(async (request) => {
    assert.equal(request.op, "readiness");
    if (++handshakes === 1) {
      throw new Error("Readiness transport EOF.");
    }
    return { ready: true };
  });
  await assert.rejects(failed.broker.start(), /EOF/u);
  await assert.rejects(failed.broker.start(), /unavailable/u);
  assert.equal(handshakes, 1);
  assert.deepEqual(failed.broker.availability(), { available: false, reason: "unavailable" });
  const malformed = fixture(async () => ({ ready: true, constructor: "unexpected-field" }));
  try {
    await assert.rejects(malformed.broker.start(), /invalid operation result/u);
    assert.deepEqual(malformed.broker.availability(), { available: false, reason: "unavailable" });
  } finally {
    await malformed.broker.shutdown();
  }
  await Promise.all([disabled.shutdown(), missing.shutdown(), failed.broker.shutdown()]);
});

test("tool entrypoint rejects actor selectors and stages only exact current input bytes", async (t) => {
  const f = fixture();
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 13, 10]);
  const expected = Buffer.from(bytes);
  const a = f.broker.openSession(invocation("member-a", [{ id: "current-image", bytes }]).scope);
  bytes.fill(0);
  const registered = tools(a.bindings);
  assert.ok(Array.isArray(registered));
  const inputTool = registered.find((tool) => tool.name === "script_input");
  assert.ok(inputTool);
  await assert.rejects(
    inputTool.execute("forged", {
      attachmentId: "current-image",
      path: "input.png",
      memberId: "member-b",
    }),
    /Invalid/u,
  );
  await assert.rejects(
    inputTool.execute("foreign", {
      attachmentId: "old-or-foreign-image",
      path: "input.png",
    }),
    /not an admitted current/u,
  );
  await inputTool.execute("owned", { attachmentId: "current-image", path: "input.png" });
  const writes = f.calls.filter((request) => request.op === "workspace.write");
  assert.equal(writes.length, 1);
  const staged = writes[0];
  assert.ok(staged?.op === "workspace.write");
  assert.deepEqual(Buffer.from(staged.data, "base64"), expected);
  const b = f.broker.openSession(invocation("member-b").scope);
  await assert.rejects(
    b.bindings.input({ attachmentId: "current-image", path: "input.png" }),
    /not an admitted/u,
  );
  await assert.rejects(a.bindings.write({ path: "../host.txt", text: "bad" }), /Invalid/u);
  await assert.rejects(
    a.bindings.write({ path: "large.txt", text: "😀".repeat(16000) }),
    /exceeds 48 KiB/u,
  );
  assert.equal(f.calls.filter((request) => request.op === "workspace.write").length, 1);
  await Promise.all([a.close(), b.close()]);
});

test("input staging admission releases copied-byte reservations after cancellation", async (t) => {
  const f = fixture();
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const bytes = new Uint8Array(2 * 1024 * 1024);
  const opened: {
    controller: AbortController;
    session: ReturnType<typeof f.broker.openSession>;
  }[] = [];
  let refused = false;
  for (let index = 0; index < 16; index++) {
    const current = invocation("member-a", [{ id: "current-input", bytes }]);
    try {
      opened.push({
        controller: current.controller,
        session: f.broker.openSession({ ...current.scope, runId: randomUUID() }),
      });
    } catch (error) {
      assert.match(String(error), /input staging budget/u);
      refused = true;
      break;
    }
  }
  assert.ok(refused, "Copied input admission must preserve transfer headroom.");
  assert.equal(f.calls.length, 1);
  const first = opened.shift();
  assert.ok(first);
  first.controller.abort();
  await first.session.close();
  const next = invocation("member-a", [{ id: "current-input", bytes }]);
  const replacement = f.broker.openSession({ ...next.scope, runId: randomUUID() });
  await replacement.close();
});

test("two turns keep separate scratch and share one member execution slot", async (t) => {
  const f = fixture();
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const firstInvocation = invocation().scope;
  const firstTurn = f.broker.openSession(firstInvocation);
  const secondInvocation = invocation().scope;
  const secondTurn = f.broker.openSession(secondInvocation);
  await firstTurn.bindings.write({ path: "main.py", text: "print(1)" });
  await secondTurn.bindings.write({ path: "main.py", text: "print(2)" });
  const opened = f.calls.filter((request) => request.op === "workspace.open");
  assert.equal(opened.length, 2);
  assert.ok(opened[0]?.op === "workspace.open" && opened[1]?.op === "workspace.open");
  assert.equal(opened[0].memberKey, opened[1].memberKey);
  assert.notEqual(opened[0].workspaceId, opened[1].workspaceId);
  assert.equal(
    (await firstTurn.bindings.execute({ language: "python", path: "main.py" })).state,
    "running",
  );
  assert.equal(
    (await secondTurn.bindings.execute({ language: "python", path: "main.py" })).state,
    "queued",
  );
  const executions = () => f.calls.filter((request) => request.op === "workspace.execute");
  assert.equal(executions().length, 1);
  const first = executions()[0];
  assert.ok(first?.op === "workspace.execute");
  f.statuses.set(first.jobId, "exited");
  const status = await firstTurn.bindings.status();
  assert.equal(status.settled, true);
  assert.equal(status.workspaceClosed, false);
  assert.equal(executions().length, 2);
  assert.notEqual(executions()[0]?.workspaceId, executions()[1]?.workspaceId);
  await f.broker.closeTurn(firstInvocation);
  assert.equal((await firstTurn.bindings.status()).workspaceClosed, true);
  assert.equal((await secondTurn.bindings.status()).workspaceClosed, false);
  await f.broker.closeTurn(secondInvocation);
  assert.equal((await secondTurn.bindings.status()).workspaceClosed, true);
  assert.equal(f.calls.filter((request) => request.op === "workspace.close").length, 2);
});

test("script workspace admission leaves the count to the worker", async (t) => {
  const f = fixture();
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const a = f.broker.openSession(invocation("member-a").scope);
  const b = f.broker.openSession(invocation("member-b").scope);
  const c = f.broker.openSession(invocation("member-a").scope);
  await a.bindings.write({ path: "a.js", text: "console.log(1)" });
  await b.bindings.write({ path: "b.js", text: "console.log(2)" });
  await c.bindings.write({ path: "c.js", text: "console.log(3)" });
  await a.bindings.execute({ language: "node", path: "a.js" });
  await b.bindings.execute({ language: "node", path: "b.js" });
  assert.equal(f.calls.filter((request) => request.op === "workspace.execute").length, 2);
  const opened = f.calls.filter((request) => request.op === "workspace.open");
  assert.ok(opened[0] && opened[1] && opened[2]);
  assert.notEqual(opened[0].memberKey, opened[1].memberKey);
  assert.equal(opened[0].memberKey, opened[2].memberKey);
  await Promise.all([a.close(), b.close(), c.close()]);
});

test("concurrent status readers join the same native poll", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(async (request) => {
    if (request.op === "workspace.status") {
      await gate;
    }
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await session.bindings.execute({ language: "node", path: "main.js" });
  const polling = Promise.all([session.bindings.status(), session.bindings.status()]);
  try {
    await setImmediate();
    assert.equal(f.calls.filter((request) => request.op === "workspace.status").length, 1);
  } finally {
    release();
    await polling;
  }
});

test("a sleeping monitor never queries a retired job after its terminal receipt", async (t) => {
  const wakes: (() => void)[] = [];
  t.mock.module("node:timers/promises", {
    namedExports: {
      setImmediate,
      setTimeout: (_delay: number, _value: unknown, options: { signal: AbortSignal }) =>
        new Promise<void>((resolve, reject) => {
          const abort = () => reject(options.signal.reason);
          options.signal.addEventListener("abort", abort, { once: true });
          wakes.push(() => {
            options.signal.removeEventListener("abort", abort);
            resolve();
          });
        }),
    },
  });
  const moduleUrl = new URL("./member-scripts.ts", import.meta.url);
  moduleUrl.search = "retired-monitor";
  const monitored: typeof import("./member-scripts.js") = await import(moduleUrl.href);
  const f = fixture(undefined, monitored.createProtectedScriptBroker);
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await session.bindings.execute({ language: "node", path: "first.js" });
  const first = f.calls.find((request) => request.op === "workspace.execute");
  assert.ok(first?.op === "workspace.execute");
  f.statuses.set(first.jobId, "exited");
  const receipt = await session.bindings.status();
  assert.equal(receipt.executionSettled, true);
  await session.bindings.execute({ language: "node", path: "second.js" });
  const pollsBeforeWake = f.calls.filter(
    (request) => request.op === "workspace.status" && request.jobId === first.jobId,
  ).length;
  const wakeFirst = wakes[0];
  assert.ok(wakeFirst);
  wakeFirst();
  await setImmediate();
  assert.equal(
    f.calls.filter((request) => request.op === "workspace.status" && request.jobId === first.jobId)
      .length,
    pollsBeforeWake,
  );
  assert.deepEqual(f.errors, []);
  assert.equal((await session.bindings.status()).state, "running");
});

test("revocation during awaited native I/O denies later writes and retains cleanup authority", async () => {
  const actor = invocation();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = fixture(async (request) => {
    if (request.op === "readiness") {
      return { ready: true };
    }
    if (request.op === "workspace.open") {
      entered();
      await gate;
      return { opened: true };
    }
    if (request.op === "workspace.close") {
      return { closing: true, settled: true };
    }
    assert.fail("A stale invocation reached file or execution I/O.");
  });
  await f.broker.start();
  const session = f.broker.openSession(actor.scope);
  const writing = session.bindings.write({ path: "a.sh", text: "echo 1" });
  await opened;
  actor.revoke();
  release();
  await assert.rejects(writing, /revoked/u);
  await session.close();
  assert.equal(f.calls.filter((request) => request.op === "workspace.write").length, 0);
  await f.broker.shutdown();
});

test("an uncertain execute is not replayed and unconfirmed cleanup never becomes settled", async () => {
  const f = fixture(async (request) => {
    if (request.op === "readiness") {
      return { ready: true };
    }
    if (request.op === "workspace.open") {
      return { opened: true };
    }
    if (request.op === "workspace.execute") {
      throw new Error("Transport EOF after sending.");
    }
    if (request.op === "workspace.close") {
      throw new Error("Cleanup outcome unknown.");
    }
    assert.fail("Unexpected I/O.");
  });
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await assert.rejects(
    session.bindings.execute({ language: "bash", path: "prepared.sh" }),
    /unavailable/u,
  );
  const status = await session.bindings.status();
  assert.equal(status.state, "unknown");
  assert.equal(status.settled, false);
  await assert.rejects(
    session.bindings.execute({ language: "bash", path: "prepared.sh" }),
    /settle/u,
  );
  assert.equal(f.calls.filter((request) => request.op === "workspace.execute").length, 1);
  await assert.rejects(session.close(), /unknown/u);
  assert.equal((await session.bindings.status()).settled, false);
  await assert.rejects(f.broker.shutdown(), /did not settle/u);
});

test("script output stays inert and is never projected as an artifact", async (t) => {
  const f = fixture();
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await session.bindings.execute({ language: "node", path: "prepared.js" });
  const execution = f.calls.find((request) => request.op === "workspace.execute");
  assert.ok(execution?.op === "workspace.execute");
  f.statuses.set(execution.jobId, "exited");
  await session.bindings.status();
  const registered = tools(session.bindings);
  assert.ok(Array.isArray(registered));
  const output = registered.find((tool) => tool.name === "script_output");
  assert.ok(output);
  const result = await output.execute("output", {});
  assert.deepEqual(projectToolResult("script_output", result.details), {
    sources: [],
    widgets: [],
  });
  assert.ok(
    result.content.some(
      (part) => part.type === "text" && part.text.includes("EXTERNAL_UNTRUSTED_CONTENT"),
    ),
  );
  assert.ok(result.content.every((part) => part.type === "text"));
  await session.close();
});

test("UTF-8 output paging preserves exact bytes at chunk and retention boundaries", async () => {
  for (const source of [
    Buffer.from(`${"a".repeat(49151)}€tail`),
    Buffer.from(`${"a".repeat(65533)}€`),
    Buffer.concat([Buffer.from("a".repeat(65535)), Buffer.from([0xe2])]),
  ]) {
    const f = fixture(async (request) => {
      switch (request.op) {
        case "readiness":
          return { ready: true };
        case "workspace.open":
          return { opened: true };
        case "workspace.execute":
          return { accepted: true };
        case "workspace.status":
          return {
            state: "exited",
            settled: true,
            executionSettled: true,
            workspaceClosed: false,
            exitCode: 0,
            textBytes: source.length,
            textTruncated: source.at(-1) === 0xe2,
          };
        case "workspace.output": {
          const end = Math.min(source.length, request.offset + request.limit);
          return {
            data: source.subarray(request.offset, end).toString("base64"),
            eof: end === source.length,
            totalBytes: source.length,
          };
        }
        case "workspace.close":
          return { closing: true, settled: true };
        case "network.exchange":
          return { messages: [] };
        default:
          assert.fail("Unexpected I/O.");
      }
    });
    await f.broker.start();
    const session = f.broker.openSession(invocation().scope);
    await session.bindings.execute({ language: "node", path: "prepared.js" });
    await session.bindings.status();
    const first = await session.bindings.output({});
    assert.equal(first.nextOffset, source.length === 49158 ? 49151 : 49152);
    if (source.at(-1) === 0xe2) {
      await assert.rejects(
        session.bindings.output({ offset: first.nextOffset }),
        /not UTF-8 text/u,
      );
    } else {
      const second = await session.bindings.output({ offset: first.nextOffset });
      assert.equal(second.nextOffset, undefined);
      assert.deepEqual(Buffer.from(first.text + second.text, "utf8"), source);
      assert.equal(second.offset + Buffer.byteLength(second.text), source.length);
    }
    await session.close();
    await f.broker.shutdown();
  }
});
