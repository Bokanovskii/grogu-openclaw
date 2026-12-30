import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { automationReplyFinalization } from "./automation-run-tools.js";
import { ProtectedError, publicError } from "./errors.js";
import { fileToolRefusal } from "./files/contract.js";
import { createProtectedScriptBroker, type ScriptInvocation } from "./member-scripts.js";
import {
  MEMBER_WORKER_CHUNK_BYTES,
  MemberWorkerConnectionLost,
  MEMBER_WORKER_VERSION,
  MemberWorkerFailure,
  NATIVE_WORKSPACE_OPEN_TOOL,
  NATIVE_WORKSPACE_PUBLICATION_TOOL,
  nativeWorkerFailureCodes,
  type MemberWorkerControl,
  type MemberWorkerRequest,
} from "./member-worker-contract.js";
import {
  createMemberWorkerControlAdmission,
  memberWorkerControlLane,
  type MemberWorkerControlLane,
} from "./member-worker-control.js";
import {
  NativeSparePreparationFailure,
  NativeWorkspaceFileRefusal,
  type NativeSession,
} from "./member-worker-native-session.js";
import { nativeHostToolFailureReason } from "./native-protected-turn.js";
import { telemetryEvent } from "./telemetry-contract.js";
import { turnErrorIssue } from "./turn-diagnostics.js";
import { ProtectedTurnSteering } from "./turn-steering.js";
import { createProtectedTurnTiming } from "./turn-timing.js";

function fixture(
  reply?: (
    request: MemberWorkerRequest,
    warmLease?: Parameters<MemberWorkerControl["exchange"]>[4],
    signal?: AbortSignal,
  ) => Promise<object | undefined>,
  makeBroker = createProtectedScriptBroker,
  supportsNetworklessExecution?: MemberWorkerControl["supportsNetworklessExecution"],
  beforeDispatch?: (request: MemberWorkerRequest) => Promise<void>,
  admission?: ReturnType<typeof createMemberWorkerControlAdmission>,
) {
  const calls: MemberWorkerRequest[] = [];
  const statuses = new Map<string, "running" | "exited">();
  const errors: unknown[] = [];
  const control: MemberWorkerControl = {
    supportsNetworklessExecution,
    ...(admission && { reprioritize: admission.reprioritize }),
    async exchange(request, assertCurrent, signal, onDispatch, warmLease) {
      const release =
        admission && memberWorkerControlLane(request.op, warmLease)
          ? await admission.admit(
              () => memberWorkerControlLane(request.op, warmLease) ?? "foreground",
              signal,
            )
          : undefined;
      try {
        return await dispatch(request, assertCurrent, onDispatch, warmLease, signal);
      } finally {
        release?.();
      }
    },
  };
  async function dispatch(
    request: MemberWorkerRequest,
    assertCurrent: () => void,
    onDispatch: (() => void) | undefined,
    warmLease: Parameters<MemberWorkerControl["exchange"]>[4],
    signal: AbortSignal | undefined,
  ) {
    assertCurrent();
    if (beforeDispatch) {
      await beforeDispatch(request);
      assertCurrent();
    }
    onDispatch?.();
    calls.push(request);
    let result: object;
    const override = await reply?.(request, warmLease, signal);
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
    if (
      request.op === "workspace.open" &&
      request.journalBytes !== undefined &&
      "opened" in result &&
      !("scratchBytes" in result)
    ) {
      result = {
        ...result,
        scratchBytes: 256 * 1024 ** 2,
        journalLimitBytes: 210 * 1024 ** 2,
      };
    }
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
  }
  const broker = makeBroker({
    enabled: true,
    control,
    onCleanupError: (error) => errors.push(error),
  });
  return { broker, calls, statuses, errors, control };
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

test("guest health retries memory telemetry after a readiness fallback", async (t) => {
  const requested: boolean[] = [];
  const samples: unknown[] = [];
  const memoryTelemetry = [{ boot: true }];
  const broker = createProtectedScriptBroker({
    enabled: true,
    control: {
      async exchange(request, assertCurrent) {
        assertCurrent();
        assert.equal(request.op, "readiness");
        const include = request.includeMemoryTelemetry === true;
        requested.push(include);
        if (include && requested.length === 2) {
          return { version: MEMBER_WORKER_VERSION, error: "invalid-request" };
        }
        return {
          version: request.version,
          requestId: request.requestId,
          op: request.op,
          ready: true,
          ...(include && { memoryTelemetry }),
        };
      },
    },
    onCleanupError: assert.ifError,
    onWorkerMemoryTelemetry: (sample) => samples.push(sample),
  });
  t.after(() => broker.shutdown());
  await broker.start();
  await broker.probeGuestReadiness(t.signal);
  assert.deepEqual(samples, []);
  await broker.probeGuestReadiness(t.signal);
  assert.deepEqual(requested, [false, true, false, true]);
  assert.deepEqual(samples, [memoryTelemetry]);
});

test("native chat reports a disk fenced at host startup and readmits after recovery", async () => {
  let fenced = true;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness" && fenced) {
      return { error: "filesystem-unavailable" };
    }
    if (request.op === "readiness.native") {
      return { error: "capacity" };
    }
    return undefined;
  });
  const { scope } = invocation();
  const open = () =>
    broker.openNativeCopilot(scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "grogu-journal",
      github: null,
      sparky: null,
      historyOnly: true,
    });
  const isDiskOutage = (error: unknown) =>
    error instanceof MemberWorkerFailure && error.reason === "filesystem-unavailable";
  try {
    await assert.rejects(broker.start(), isDiskOutage);
    await assert.rejects(open(), isDiskOutage);
    fenced = false;
    await broker.probeGuestReadiness(new AbortController().signal);
    assert.equal(broker.availability().available, true);
    await assert.rejects(open(), { reason: "capacity" });
    assert.equal(calls.at(-1)?.op, "readiness.native");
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

test("native journal rejects failed preparation and a later Send when scratch is full", async (t) => {
  const bootGeneration = randomUUID();
  const { scope } = invocation();
  const journalBytes = 450 * 1024 ** 2 + 1;
  const scratchBytes = 615 * 1024 ** 2;
  const notes: Record<string, number> = {};
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true, bootGeneration };
    }
    if (request.op === "readiness.nativeJournal") {
      return { ready: true, bootGeneration, journalRouting: true };
    }
    if (request.op === "workspace.open") {
      assert.equal(request.journalBytes, journalBytes);
      return {
        error: "storage-full",
        scratchBytes,
        workspaceOpenDiagnostic: "admission:journal-limit",
      };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  const prepareFailure = new Error("Unable to prepare the journal.");
  const send = (failPreparation = false) =>
    broker.openNativeCopilot(
      scope,
      nativeOpenFrame(),
      undefined,
      undefined,
      undefined,
      (name, value) => {
        notes[name] = value;
      },
      async () => {
        if (failPreparation) {
          throw prepareFailure;
        }
        return {
          leaseId: randomUUID(),
          restore: {
            files: [{ name: "events.jsonl", bytes: journalBytes, sha256: "a".repeat(64) }],
            read: async () => assert.fail("Scratch must be available before journal transfer."),
          },
        };
      },
    );
  await assert.rejects(send(true), (error) => error === prepareFailure);
  assert.ok(calls.every(({ op }) => op.startsWith("readiness")));
  await assert.rejects(send(), {
    code: "storage_full",
    status: 507,
    message:
      "This chat is too large to continue. You can still read its history. Start a new chat to continue.",
  });
  assert.equal(calls.at(-1)?.op, "workspace.open");
  assert.deepEqual(notes, {
    journalBytes,
    journalScratchBytes: scratchBytes,
    journalLimitRefused: 1,
  });
});

test("fresh and reopened Sends claim separate workers and join only their own in-progress open", async (t) => {
  const bootGeneration = randomUUID();
  const sdkSessionId = randomUUID();
  const leaseId = randomUUID();
  const generation = randomUUID();
  const scope = invocation().scope;
  const github = { kind: "delegated-copilot", token: "github_pat_synthetic_only" } as const;
  const operations: string[] = [];
  const workspacePriorities: Array<"warm" | "chat-warm" | undefined> = [];
  const emptyJobs = new Set<string>();
  const emptyOpenStarted = Promise.withResolvers<void>();
  const finishEmptyOpen = Promise.withResolvers<void>();
  const finishRestoreOpen = Promise.withResolvers<void>();
  const manifestRequested = Promise.withResolvers<void>();
  const writerExited = Promise.withResolvers<void>();
  let firstEmptyJob: string | undefined;
  let restoredWorkspace: string | undefined;
  const timingNotes: string[] = [];
  const data = Buffer.from("abc");
  const digest = createHash("sha256").update(data).digest("hex");
  const fixtureFiles = [
    { name: "events.jsonl" as const, bytes: 3, sha256: digest },
    { name: "workspace.yaml" as const, bytes: 3, sha256: digest },
  ];
  const { broker, errors } = fixture(async (request, warmLease) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, bootGeneration, warmAdmission: true, memoryAdmission: true };
      case "readiness.nativeJournal":
        assert.ok(warmLease && "background" in warmLease && warmLease.background);
        return { ready: true, bootGeneration, journalRouting: true };
      case "workspace.open":
        workspacePriorities.push(request.priority);
        return { opened: true };
      case "native.start":
        assert.equal(request.expectedBootGeneration, bootGeneration);
        if (!request.journal || !("restore" in request.journal) || !request.journal.restore) {
          assert.ok(request.journal);
          emptyJobs.add(request.jobId);
          firstEmptyJob ??= request.jobId;
          return { accepted: true };
        }
        assert.deepEqual(request.journal, { sessionId: sdkSessionId, leaseId, restore: true });
        restoredWorkspace = request.workspaceId;
        return { accepted: true };
      case "native.journal.restore":
        assert.equal(request.leaseId, leaseId);
        operations.push(request.name);
        return { nextOffset: 3, complete: true };
      case "native.claim":
        operations.push(emptyJobs.has(request.jobId) ? "claimed fresh" : "claimed restored");
        return { claimed: true };
      case "native.exchange":
        if (emptyJobs.has(request.jobId)) {
          if (request.frame?.type === "open" && request.jobId === firstEmptyJob) {
            emptyOpenStarted.resolve();
            await finishEmptyOpen.promise;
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
        assert.equal(request.workspaceId, restoredWorkspace);
        manifestRequested.resolve();
        await writerExited.promise;
        operations.push("manifest");
        return { leaseId, sdkSessionId, files: fixtureFiles };
      case "workspace.close":
        if (request.workspaceId === restoredWorkspace) {
          operations.push("worker settled");
        }
        return { closing: true, settled: true };
      default:
        return undefined;
    }
  });
  t.after(async () => {
    finishEmptyOpen.resolve();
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
  broker.requestHot(
    { ...scope, sessionId: randomUUID() },
    "binding",
    "another-model",
    github,
    undefined,
    undefined,
    { generation: null },
  );
  await setImmediate();
  assert.equal(emptyJobs.size, 1, "A second draft hint must reuse this member's opening spare.");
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
  assert.ok(operations.includes("prepared"), "Opening history must not wait for the fresh worker.");
  const earlierClaim = broker.takeReadyHot(scope, "binding", "another-model", github);
  const otherMember = randomUUID();
  const otherChatId = broker.takeFirstChatId(otherMember);
  assert.ok(otherChatId);
  const firstChatId = broker.takeFirstChatId(scope.memberId);
  assert.ok(firstChatId);
  assert.notEqual(firstChatId, otherChatId, "A reservation is never shared between members.");
  broker.discardUnclaimedFirstChatId(otherMember, otherChatId);
  assert.equal(broker.takeFirstChatId(scope.memberId), undefined, "The spare ID is single-use.");
  assert.deepEqual(
    await broker.takeReadyHot(
      { ...scope, firstChatId: randomUUID() },
      "binding",
      "another-model",
      github,
    ),
    { outcome: "binding-mismatch", mismatch: "other-chat" },
  );
  const freshClaim = broker.takeReadyHot(
    { ...scope, sessionId: firstChatId, firstChatId },
    "binding",
    "another-model",
    github,
    undefined,
    undefined,
    (name) => timingNotes.push(name),
  );
  const joinedTiming = createProtectedTurnTiming(performance.now());
  joinedTiming.at("nativeHotLookupStarted");
  const firstClaim = broker.takeReadyHot(
    scope,
    "binding",
    "another-model",
    github,
    undefined,
    generation,
    (name) => timingNotes.push(name),
    joinedTiming.at,
    joinedTiming.warmOrigin,
    joinedTiming.joinedWarmPhases,
  );
  assert.deepEqual(
    await broker.takeReadyHot(scope, "binding", "fixture", github, undefined, randomUUID()),
    { outcome: "binding-mismatch", mismatch: "journal-generation" },
  );
  assert.equal(emptyJobs.size, 1);
  finishEmptyOpen.resolve();
  assert.deepEqual(await earlierClaim, { outcome: "binding-mismatch", mismatch: "other-chat" });
  const fresh = await freshClaim;
  assert.equal(fresh.outcome, "ready");
  assert.ok(fresh.session.freshJournal);
  assert.equal(fresh.session.restoredJournal, undefined);
  assert.equal(await fresh.session.claim(scope), true);
  await setImmediate();
  assert.equal(emptyJobs.size, 2, "Refill on claim, before closing the claimed worker.");
  await fresh.session.close();
  assert.ok(timingNotes.includes("new_worker_starting"));
  assert.ok(!timingNotes.includes("exact_worker_starting"));
  finishRestoreOpen.resolve();
  const hot = await firstClaim;
  assert.equal(
    hot.outcome,
    "ready",
    "A background refill must not displace the requested history.",
  );
  assert.ok(timingNotes.includes("exact_worker_starting"));
  assert.equal(
    timingNotes.filter((name) => name === "nativeWarmWaitSdkOpenMs").length,
    2,
    "Both Sends joined their own unfinished SDK open, not a second workspace.",
  );
  const { session } = hot;
  try {
    assert.ok(session.restoredJournal);
    assert.equal(session.restoredJournal.restoredLease.expected?.generation, generation);
    assert.deepEqual(session.restoredJournal.readWorkerFence(), session.restoredJournal.worker);
    assert.equal(await session.claim(scope), true);
    joinedTiming.at("nativeHotClaimed");
    const event = telemetryEvent.parse({
      type: "turn.timing",
      schema_version: 1,
      event_id: "joined-turn-timing",
      trace_id: "joined-turn",
      recorded_at_ms: 1000,
      at_ms: 1000,
      span_id: null,
      source: "protected-turn",
      phase: null,
      reason: null,
      http_status: null,
      facts: joinedTiming.turnTiming("complete", true),
    });
    assert.equal(event.type, "turn.timing");
    const { facts } = event;
    assert.equal(facts.warm_outcome, "join");
    const {
      native_warm_lookup_ms: lookupMs,
      native_warm_claim_ms: claimMs,
      native_workspace_open_ms: workspaceMs,
      native_journal_restore_ms: restoreMs,
      native_worker_admission_ms: admissionMs,
      native_sdk_open_ms: sdkMs,
    } = facts;
    assert.ok(lookupMs !== undefined && claimMs !== undefined);
    assert.equal(claimMs - lookupMs, facts.worker_queue_wait_ms);
    assert.ok(
      [workspaceMs, restoreMs, admissionMs, sdkMs].every((ms) => ms !== undefined && ms >= 0),
      JSON.stringify(facts),
    );
    const sending = session.send({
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
    await Promise.race([
      manifestRequested.promise,
      sending.then(() =>
        assert.fail("Send finished without requesting the writer-fenced manifest."),
      ),
    ]);
    assert.deepEqual(operations.slice(-2), ["model completed", "closed SDK"]);
    operations.push("writer exited");
    writerExited.resolve();
    const answer = await sending;
    assert.deepEqual(answer, { type: "complete", text: "Synthetic reply." });
    assert.equal(emptyJobs.size, 2, "Refill the fresh slot without waiting for the restored Send.");
    assert.deepEqual(operations, [
      "events.jsonl",
      "workspace.yaml",
      "prepared",
      "claimed fresh",
      "claimed restored",
      "model completed",
      "closed SDK",
      "writer exited",
      "manifest",
      "published",
    ]);
  } finally {
    writerExited.resolve();
    await session.close();
  }
  assert.deepEqual(operations.slice(-2), ["published", "worker settled"]);
  await setImmediate();
  const next = await broker.takeReadyHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    undefined,
    (name) => assert.notEqual(name, "new_worker_starting"),
  );
  assert.equal(next.outcome, "ready");
  try {
    assert.equal(emptyJobs.size, 2);
    assert.ok(next.session.freshJournal);
    assert.equal(next.session.restoredJournal, undefined);
    assert.deepEqual(errors, []);
  } finally {
    await next.session.close();
  }

  const otherChat = { ...scope, sessionId: randomUUID() };
  const otherGeneration = randomUUID();
  await broker.requestHot(scope, "binding", "fixture", github, undefined, undefined, journal);
  await broker.requestHot(otherChat, "binding", "fixture", github, undefined, undefined, {
    ...journal,
    generation: otherGeneration,
  });
  for (const [chat, chatGeneration] of [
    [scope, generation],
    [otherChat, otherGeneration],
  ] as const) {
    const reopened = await broker.takeReadyHot(
      chat,
      "binding",
      "fixture",
      github,
      undefined,
      chatGeneration,
    );
    assert.equal(reopened.outcome, "ready", "Warming B must not evict A.");
    await reopened.session.close();
  }
  assert.deepEqual(workspacePriorities, ["warm", "chat-warm", "warm", "chat-warm", "chat-warm"]);
});

test("first Send joins a spare registered after it reserves the chat ID", async (t) => {
  const bootGeneration = randomUUID();
  const opening = Promise.withResolvers<void>();
  const { scope } = invocation();
  let closed = false;
  const released: string[] = [];
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, bootGeneration, warmAdmission: true, memoryAdmission: true };
      case "readiness.nativeJournal":
        return { ready: true, bootGeneration, journalRouting: true };
      case "native.start":
        return { accepted: true };
      case "workspace.close":
        closed = true;
        return { closing: true, settled: true };
      case "native.exchange":
        if (request.frame?.type === "open") {
          await opening.promise;
          return {
            admitted: true,
            frame: { type: "ready", prepareSdk: true, retainedState: true },
          };
        }
        return { admitted: true, frame: null };
    }
    return undefined;
  });
  t.after(async () => {
    opening.resolve();
    await broker.shutdown();
  });

  const abandoned = broker.takeFirstChatId(scope.memberId);
  assert.ok(abandoned);
  broker.discardUnclaimedFirstChatId(scope.memberId, abandoned);
  const firstChatId = broker.takeFirstChatId(scope.memberId);
  assert.ok(firstChatId && firstChatId !== abandoned);
  assert.equal(broker.takeFirstChatId(scope.memberId), undefined);
  const workspace = { profileDirectory: "a".repeat(64), chatId: firstChatId };
  broker.requestHot(
    {
      ...scope,
      async prepareChatWorkspace(chatId) {
        assert.equal(chatId, firstChatId);
        return {
          workspace,
          async release() {
            assert.ok(closed, "The folder stays mounted until the worker confirms cleanup.");
            released.push(chatId);
          },
        };
      },
    },
    "binding",
    "fixture",
    null,
    undefined,
    undefined,
    { generation: null },
  );
  const lookup = broker.takeReadyHot(
    { ...scope, sessionId: firstChatId, firstChatId, chatWorkspace: workspace },
    "binding",
    "fixture",
    null,
  );
  opening.resolve();
  const result = await lookup;
  assert.equal(result.outcome, "ready");
  const starts = calls.filter(({ op }) => op === "native.start");
  assert.equal(starts.length, 1);
  const [start] = starts;
  assert.ok(start?.op === "native.start");
  assert.deepEqual(start.chatWorkspace, workspace);
  assert.deepEqual(released, []);
  await result.session.close();
  assert.deepEqual(released, [firstChatId]);
});

test("reopened Send joins an idle refresh queued behind a stale history open", async (t) => {
  const bootGeneration = randomUUID();
  const { scope } = invocation();
  const github = { kind: "delegated-copilot", token: "github_pat_synthetic_only" } as const;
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
  function savedJournal(generation: string): NonNullable<Parameters<typeof broker.requestHot>[6]> {
    const sdkSessionId = randomUUID();
    const leaseId = randomUUID();
    return {
      generation,
      withRestore: (open) =>
        open(async (worker) => ({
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
            files: [{ name: "events.jsonl", bytes: 1, sha256: "a".repeat(64) }],
            read: async () => assert.fail("Workspace refusal must precede journal transfer."),
          },
        })),
    };
  }
  broker.requestHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    undefined,
    savedJournal(randomUUID()),
  );
  await setImmediate();
  const staleId = supersededId;
  assert.ok(staleId, "The first worker must reach workspace admission.");
  const generation = randomUUID();
  broker.requestHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    undefined,
    savedJournal(generation),
    "idle",
  );
  const timingNotes: string[] = [];
  const lookup = broker.takeReadyHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    generation,
    (name) => timingNotes.push(name),
  );
  let lookupSettled = false;
  void lookup.then(() => (lookupSettled = true));
  await setImmediate();
  assert.equal(lookupSettled, false, "Send must not fall cold before the queued worker can start.");
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 1);
  refuse.resolve();
  assert.partialDeepStrictEqual(await lookup, { outcome: "no-lease", reason: "capacity" });
  assert.ok(timingNotes.includes("nativeWarmWaitRetirementMs"));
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

for (const scenario of ["recovers", "still unavailable", "authorization refused"] as const) {
  test(`journal refresh reports SDK open failures immediately and ${scenario}`, async (t) => {
    const { scope } = invocation();
    const bootGeneration = randomUUID();
    const sdkSessionId = randomUUID();
    const generation = randomUUID();
    const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
    const attempts: string[] = [];
    const observations: {
      phase: string;
      failure: unknown;
      origin: string | undefined;
      preparation: unknown;
    }[] = [];
    const permanent = scenario === "authorization refused";
    const { broker, calls } = fixture(
      async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true, bootGeneration, warmAdmission: true };
          case "readiness.nativeJournal":
            return { ready: true, bootGeneration, journalRouting: true };
          case "native.start":
            return { accepted: true };
          case "native.journal.restore":
            return { nextOffset: 1, complete: true };
          case "native.exchange":
            if (request.frame === null) {
              return { admitted: true, frame: null };
            }
            assert.equal(request.frame.type, "open");
            assert.equal(request.frame.sessionId, sdkSessionId);
            if (attempts.length) {
              assert.ok(
                calls.some(
                  (call) => call.op === "workspace.close" && call.workspaceId === attempts[0],
                ),
                "The first worker must settle before retry.",
              );
            }
            attempts.push(request.workspaceId);
            return {
              admitted: true,
              frame:
                scenario === "recovers" && attempts.length === 2
                  ? { type: "ready", prepareSdk: true, retainedState: true }
                  : {
                      type: "journalOpenFailed",
                      phase: "resume",
                      reason: "github_identity",
                      identityFailure: permanent
                        ? { endpoint: "copilot_user", kind: "http", httpStatus: 403, bodyBytes: 0 }
                        : { endpoint: "copilot_user", kind: "network" },
                    },
            };
          default:
            return undefined;
        }
      },
      (options) =>
        createProtectedScriptBroker({
          ...options,
          onNativeExchangeFailed: (phase, failure, origin, preparation) =>
            observations.push({ phase, failure, origin, preparation }),
        }),
    );
    t.after(() => broker.shutdown());
    await broker.requestHot(
      { ...scope, warmOrigin: "journal-refresh" },
      "binding",
      "fixture",
      github,
      undefined,
      undefined,
      {
        generation,
        withRestore: (open) =>
          open(async (worker) => {
            const leaseId = randomUUID();
            return {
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
                files: [
                  {
                    name: "events.jsonl",
                    bytes: 1,
                    sha256: createHash("sha256").update("x").digest("hex"),
                  },
                ],
                read: async () => ({ data: Buffer.from("x"), totalBytes: 1, eof: true }),
              },
            };
          }),
      },
      "idle",
    );
    const failure = {
      operation: "native.exchange",
      refusalReason: "github_identity",
      errorClass: "native_exchange_failed",
      identityKind: permanent ? "http" : "network",
      httpStatus: permanent ? 403 : undefined,
    };
    assert.equal(attempts.length, permanent ? 1 : 2);
    assert.equal(new Set(attempts).size, attempts.length);
    assert.deepEqual(
      observations.map((seen) => ({
        phase: seen.phase,
        failure: seen.failure,
        origin: seen.origin,
      })),
      Array.from({ length: scenario === "still unavailable" ? 2 : 1 }, () => ({
        phase: "sdk-open",
        failure,
        origin: "journal-refresh",
      })),
    );
    for (const { preparation } of observations) {
      assert.ok(preparation && typeof preparation === "object");
      for (const phase of [
        "native_workspace_open_ms",
        "native_journal_restore_ms",
        "native_worker_admission_ms",
        "native_sdk_open_ms",
      ]) {
        assert.equal(typeof Reflect.get(preparation, phase), "number", phase);
      }
    }
    const result = await broker.takeReadyHot(
      scope,
      "binding",
      "fixture",
      github,
      undefined,
      generation,
    );
    assert.ok(result.outcome !== "binding-mismatch");
    assert.equal(result.outcome, scenario === "recovers" ? "ready" : "no-lease");
    assert.deepEqual(result.workerFailure, failure);
    if (result.outcome === "ready") {
      await result.session.close();
    }
  });
}

test("warm renewal preserves ready workspace custody past the original idle deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const scenario of ["saved-chat", "active-draft", "refused", "inactive-draft"] as const) {
    const { scope } = invocation();
    const saved = scenario === "saved-chat" || scenario === "refused";
    const owner = { ...scope, ...(saved && { exactChat: true as const }) };
    const { broker, calls } = fixture(async (request) => {
      switch (request.op) {
        case "readiness.native":
          return { ready: true, warmAdmission: true };
        case "native.start":
          return { accepted: true };
        case "native.exchange":
          return {
            admitted: true,
            frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
          };
        case "workspace.keepalive":
          return scenario === "refused" ? { error: "workspace-missing" } : { retained: true };
      }
      return undefined;
    });
    try {
      await broker.requestHot(owner, "binding", "fixture", null);
      if (scenario === "active-draft") {
        broker.observeHotActivity(scope.memberId);
      }
      t.mock.timers.tick(480_000);
      if (saved) {
        await broker.requestHot(owner, "binding", "fixture", null);
      }
      await setImmediate();
      t.mock.timers.tick(110_000);
      const result = await broker.takeReadyHot(owner, "binding", "fixture", null);
      assert.equal(result.outcome, scenario === "inactive-draft" ? "no-lease" : "ready", scenario);
      if (result.outcome === "no-lease") {
        assert.equal(result.reason, "expired");
      }
      assert.equal(
        calls.filter(({ op }) => op === "native.start").length,
        scenario === "refused" ? 2 : 1,
        scenario,
      );
      assert.equal(
        calls.filter(({ op }) => op === "workspace.keepalive").length,
        scenario === "inactive-draft" ? 0 : 1,
        scenario,
      );
      if (result.outcome === "ready") {
        await result.session.close();
      }
    } finally {
      await broker.shutdown();
    }
  }
});

test("an evicted saved chat only rewarms on a new hint, and an archived chat retires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { scope } = invocation();
  let archived = false;
  const evicted = new Set<string>();
  const exact = {
    ...scope,
    exactChat: true as const,
    chatStillOpen: async () => !archived,
  };
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, warmAdmission: true };
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        return {
          admitted: true,
          frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
        };
      case "workspace.close":
      case "workspace.status":
        if (evicted.has(request.workspaceId)) {
          return { error: "not-found" };
        }
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  const warm = () => broker.requestHot(exact, "binding", "fixture", null);
  await warm();
  const first = calls.find((call) => call.op === "workspace.open");
  assert.ok(first);
  evicted.add(first.workspaceId);
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 1);
  await warm();
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 2);
  archived = true;
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 2);
  assert.equal((await broker.takeReadyHot(exact, "binding", "fixture", null)).outcome, "no-lease");
});

test("an existing empty chat joins its worker without taking the fresh chat spare", async (t) => {
  const bootGeneration = randomUUID();
  const { scope } = invocation();
  const exactOpen = Promise.withResolvers<void>();
  const finishExactOpen = Promise.withResolvers<void>();
  const workspace = { profileDirectory: "a".repeat(64), chatId: scope.sessionId };
  const exactJobs = new Set<string>();
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, bootGeneration, warmAdmission: true };
      case "readiness.nativeJournal":
        return { ready: true, bootGeneration, journalRouting: true };
      case "native.start":
        if (request.chatWorkspace?.chatId === workspace.chatId) {
          exactJobs.add(request.jobId);
        }
        return { accepted: true };
      case "native.exchange":
        if (request.frame?.type === "open") {
          if (exactJobs.has(request.jobId)) {
            exactOpen.resolve();
            await finishExactOpen.promise;
          }
          return {
            admitted: true,
            frame: { type: "ready", prepareSdk: true, retainedState: true },
          };
        }
        return { admitted: true, frame: null };
    }
    return undefined;
  });
  t.after(async () => {
    finishExactOpen.resolve();
    await broker.shutdown();
  });
  await broker.requestHot(scope, "binding", "fixture", null, undefined, undefined, {
    generation: null,
  });
  const freshChatId = broker.takeFirstChatId(scope.memberId);
  assert.ok(freshChatId && freshChatId !== workspace.chatId);
  const warm = broker.requestHot(
    {
      ...scope,
      exactChat: true,
      async prepareChatWorkspace(chatId, reserved) {
        assert.equal(chatId, workspace.chatId);
        assert.equal(reserved, false);
        return { workspace };
      },
    },
    "binding",
    "fixture",
    null,
    undefined,
    undefined,
    { generation: null },
  );
  assert.ok(warm, "The existing chat must get an open separate from the reserved spare.");
  await exactOpen.promise;
  const lookup = broker.takeReadyHot(
    { ...scope, exactChat: true, chatWorkspace: workspace },
    "binding",
    "fixture",
    null,
  );
  finishExactOpen.resolve();
  const exact = await lookup;
  assert.equal(exact.outcome, "ready");
  await exact.session.close();
  const fresh = await broker.takeReadyHot(
    { ...scope, sessionId: freshChatId, firstChatId: freshChatId },
    "binding",
    "fixture",
    null,
  );
  assert.equal(fresh.outcome, "ready");
  await fresh.session.close();
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 2);
});

async function checkWarmRetirement(t: TestContext, retirement: "superseded" | "chat_closed") {
  const invocationScope = { ...invocation().scope, exactChat: true as const };
  const reachedOpen = Promise.withResolvers<void>();
  const replacedOpen = Promise.withResolvers<void>();
  const exchanges: string[] = [];
  const retirements: unknown[] = [];
  let opens = 0;
  const { broker, errors } = fixture(
    async (request, _lease, signal) => {
      switch (request.op) {
        case "readiness.native":
          return { ready: true, warmAdmission: true };
        case "native.start":
          return { accepted: true };
        case "native.exchange":
          if (request.frame?.type !== "open") {
            return { admitted: true, frame: null };
          }
          if (++opens === 1) {
            assert.ok(signal);
            reachedOpen.resolve();
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  replacedOpen.resolve();
                  reject(
                    Object.assign(
                      new Error("The operation was aborted.", { cause: signal.reason }),
                      {
                        name: "AbortError",
                      },
                    ),
                  );
                },
                { once: true },
              );
            });
          }
          if (request.frame.model === "fixture-b") {
            return { admitted: true, frame: { type: "ready", prepareSdk: true, traceSdk: true } };
          }
          throw new DOMException("The exchange independently aborted.", "AbortError");
      }
      return undefined;
    },
    (options) =>
      createProtectedScriptBroker({
        ...options,
        onWarmRetired: (event) => retirements.push(event),
        onNativeExchangeFailed: (phase, failure) =>
          exchanges.push(`${phase}:${failure.refusalReason}`),
      }),
  );
  t.after(() => broker.shutdown());
  await broker.start();
  const first = broker.requestHot(
    { ...invocationScope, warmOrigin: "journal-refresh" },
    "binding",
    "fixture-a",
    null,
    true,
  );
  assert.ok(first);
  await Promise.race([
    reachedOpen.promise,
    first.then(() => assert.fail(`Initial SDK open did not start: ${exchanges.join(", ")}`)),
  ]);
  if (retirement === "chat_closed") {
    broker.retireChatHot(invocationScope.memberId, invocationScope.sessionId);
  } else {
    broker.requestHot(
      { ...invocationScope, warmOrigin: "chat-open" },
      "replacement-binding",
      "fixture-b",
      null,
      true,
    );
  }
  assert.deepEqual(retirements, [
    {
      reason: retirement,
      facts: {
        scope: "saved_chat",
        warm_origin: "journal-refresh",
        replacement_origin: retirement === "superseded" ? "chat-open" : undefined,
      },
    },
  ]);
  assert.equal(
    await Promise.race([replacedOpen.promise.then(() => true), setImmediate(false)]),
    true,
    "The pending exchange must receive the retirement abort.",
  );
  await first;
  if (retirement === "superseded") {
    const ready = await broker.takeReadyHot(
      invocationScope,
      "replacement-binding",
      "fixture-b",
      null,
      true,
    );
    assert.equal(ready.outcome, "ready");
    await ready.session.close();
  }
  assert.deepEqual(exchanges, []);
  await broker.requestHot(
    { ...invocationScope, sessionId: randomUUID(), warmOrigin: "journal-refresh" },
    "binding",
    "fixture-c",
    null,
  );
  assert.deepEqual(exchanges, ["sdk-open:operation-cancelled"]);
  assert.equal(errors.length, 1);
}
for (const retirement of ["superseded", "chat_closed"] as const) {
  test(`saved-chat warm retirement (${retirement}) does not hide an independent SDK abort`, (t) =>
    checkWarmRetirement(t, retirement));
}

for (const mode of ["draft", "claimed", "saved"] as const) {
  const claimDuringProbe = mode === "claimed";
  const saved = mode === "saved";
  test(`ready warm status records the retirement of a ${mode} worker`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const scope = {
      ...invocation().scope,
      warmOrigin: "app-hint" as const,
      ...(saved && { exactChat: true as const, chatStillOpen: async () => true }),
    };
    const probe = Promise.withResolvers<object>();
    const pressure = { error: "capacity", workspaceOpenDiagnostic: "admission:memory-pressure" };
    let statusChecks = 0;
    const retirements: unknown[] = [];
    let openings = 0;
    let missingWorkspace: string | undefined;
    const { broker, calls, errors } = fixture(
      async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true, warmAdmission: true, memoryAdmission: true };
          case "workspace.open":
            openings++;
            if (openings === 2 && mode === "draft") {
              return pressure;
            }
            return undefined;
          case "native.start":
            return { accepted: true };
          case "native.claim":
            return { claimed: true };
          case "native.exchange":
            return {
              admitted: true,
              frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
            };
          case "workspace.status":
            if (++statusChecks === 1) {
              return { error: "not-ready" };
            }
            if (!claimDuringProbe) {
              missingWorkspace = request.workspaceId;
            }
            return probe.promise;
          case "workspace.close":
            return request.workspaceId === missingWorkspace ? { error: "not-found" } : undefined;
          default:
            return undefined;
        }
      },
      (options) =>
        createProtectedScriptBroker({
          ...options,
          onWarmRetired(event) {
            retirements.push(event);
          },
        }),
    );
    t.after(() => {
      probe.resolve({ error: "not-found" });
      return broker.shutdown();
    });
    await broker.requestHot(scope, "binding", "fixture", null);
    const workspaces = () =>
      calls.flatMap((request) => (request.op === "workspace.open" ? [request.workspaceId] : []));
    t.mock.timers.tick(5_000);
    await setImmediate();
    assert.equal(statusChecks, 1, "The ready worker is checked without another Send.");
    assert.equal(workspaces().length, 1, "A temporary refusal is not evidence of removal.");
    assert.deepEqual(retirements, []);
    t.mock.timers.tick(5_000);
    await setImmediate();
    assert.equal(statusChecks, 2);

    if (claimDuringProbe) {
      const active = await broker.takeReadyHot(scope, "binding", "fixture", null);
      assert.equal(active.outcome, "ready");
      assert.equal(await active.session.claim(scope), true);
      await setImmediate();
      probe.resolve({ error: "not-found" });
      await setImmediate();
      assert.deepEqual(retirements, [
        {
          reason: "taken",
          facts: { scope: "draft", warm_origin: "app-hint", replacement_origin: undefined },
        },
      ]);
      assert.equal(
        calls.some((request) => request.op === "workspace.close"),
        false,
      );
      await active.session.close();
    } else {
      probe.resolve({ error: "not-found" });
      await setImmediate();
      assert.deepEqual(retirements, [
        {
          reason: "workspace_missing",
          facts: {
            scope: saved ? "saved_chat" : "draft",
            warm_origin: "app-hint",
            replacement_origin: undefined,
          },
        },
      ]);
      if (saved) {
        assert.equal(workspaces().length, 1, "A status check does not refill a saved chat.");
        const result = await broker.takeReadyHot(scope, "binding", "fixture", null);
        assert.deepEqual(result, { outcome: "no-lease", reason: "workspace-lost" });
      } else {
        assert.equal(workspaces().length, 2, "Refill does not wait for another hint or Send.");
        assert.notEqual(workspaces()[0], workspaces()[1]);
        t.mock.timers.tick(250);
        await setImmediate();
        assert.equal(workspaces().length, 3, "Refill retries after a brief capacity refusal.");
        const replacement = await broker.takeReadyHot(scope, "binding", "fixture", null);
        assert.equal(replacement.outcome, "ready");
        await replacement.session.close();
      }
    }
    assert.deepEqual(errors, []);
  });
}

test("shutdown during a ready warm status check ends the spare without a cleanup error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { scope } = invocation();
  const shutdown = new AbortController();
  const { broker, errors } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, warmAdmission: true, memoryAdmission: true };
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        return {
          admitted: true,
          frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
        };
      case "workspace.status":
        // The Gateway shut down while the check was in flight; its authority now throws.
        shutdown.abort();
        throw shutdown.signal.reason;
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  await broker.requestHot(
    { ...scope, shutdownSignal: shutdown.signal },
    "binding",
    "fixture",
    null,
  );
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.deepEqual(errors, []);
  assert.equal((await broker.takeReadyHot(scope, "binding", "fixture", null)).outcome, "no-lease");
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
        allowClose = true;
      }
      const next = await open();
      assert.equal(closeAttempts, failure === "workspace-open" ? 1 : 2);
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
      return { error: "capacity", workspaceOpenDiagnostic: "admission:workspace-custody" };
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
  assert.partialDeepStrictEqual(await broker.takeReadyHot(other, "binding", "fixture", github), {
    outcome: "no-lease",
    reason: "capacity",
    workerFailure: {
      operation: "workspace.open",
      refusalReason: "capacity",
      errorClass: "worker_refusal",
      workspaceOpenDiagnostic: "admission:workspace-custody",
    },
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

test("failed warm MCP preparation reports its phase and host open time", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const { broker, errors } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, warmAdmission: true };
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        if (request.frame === null) {
          return { admitted: true, frame: null };
        }
        assert.equal(request.frame?.type, "open");
        now += 37;
        return { admitted: true, frame: { type: "prepareFailed", phase: "github-tools" } };
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  broker.requestHot(invocation().scope, "binding", "fixture", {
    kind: "member-oauth",
    token: "gho_synthetic",
  });
  await setImmediate();
  const [failure] = errors;
  assert.ok(failure instanceof NativeSparePreparationFailure);
  assert.equal(failure.phase, "github-tools");
  assert.equal(failure.openElapsedMs, 37);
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

test("guest readiness restarts a refused startup spare without member activity", async (t) => {
  const { scope } = invocation();
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  let online = false;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness") {
      return online ? { ready: true } : { error: "not-ready" };
    }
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
  broker.requestHot(scope, "binding", "fixture", github, undefined, undefined, undefined, true);
  await setImmediate();
  assert.equal(
    calls.some(({ op }) => op === "native.start"),
    false,
  );

  online = true;
  await broker.probeGuestReadiness(scope.signal);
  await setImmediate();
  assert.equal(
    calls.filter(({ op }) => op === "native.start").length,
    1,
    "The recovered guest must start the spare before any member hint or Send.",
  );
  const result = await broker.takeReadyHot(scope, "binding", "fixture", github);
  assert.equal(result.outcome, "ready");
  await result.session.close();
});

test("a draft refused for memory retries without a workspace closing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const wake of ["health", "backoff"] as const) {
    const { scope } = invocation();
    const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
    let capacity = false;
    const { broker, calls } = fixture(async (request) => {
      if (request.op === "workspace.open" && !capacity) {
        return { error: "capacity", workspaceOpenDiagnostic: "admission:startup-memory" };
      }
      if (request.op === "readiness.native") {
        return { ready: true, warmAdmission: true };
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
    try {
      await broker.requestHot(scope, "binding", "fixture", github);
      assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 1);
      assert.equal(
        calls.some(({ op }) => op === "workspace.close"),
        false,
      );
      capacity = true;
      if (wake === "health") {
        await broker.probeGuestReadiness(scope.signal);
      } else {
        t.mock.timers.tick(60_000);
      }
      await setImmediate();
      assert.equal(calls.filter(({ op }) => op === "native.start").length, 1, wake);
      const result = await broker.takeReadyHot(scope, "binding", "fixture", github);
      assert.equal(result.outcome, "ready");
      await result.session.close();
    } finally {
      await broker.shutdown();
    }
  }
});

test("the first Send joins the startup spare after a transient capacity refusal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { scope } = invocation();
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  const workspaceRefused = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let workspaceCapacity = false;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true, warmAdmission: true, memoryAdmission: true };
    }
    if (request.op === "workspace.open" && !workspaceCapacity) {
      workspaceRefused.resolve();
      throw new MemberWorkerFailure("capacity", request.op);
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op === "native.claim") {
      return { claimed: true };
    }
    if (request.op === "native.exchange") {
      if (request.frame?.type === "open") {
        assert.equal(request.frame.prepareSdk, true);
        preparing.resolve();
        await finish.promise;
        return { admitted: true, frame: { type: "ready", prepareSdk: true } };
      }
      return { admitted: true, frame: null };
    }
    return undefined;
  });
  t.after(() => {
    finish.resolve();
    return broker.shutdown();
  });
  const startup = broker.requestHot(
    scope,
    "binding",
    "fixture",
    github,
    undefined,
    undefined,
    undefined,
    "startup",
  );
  await workspaceRefused.promise;
  await setImmediate();
  let settled = false;
  const joined = broker.takeReadyHot(scope, "binding", "fixture", github);
  void joined.then(() => (settled = true));
  await setImmediate();
  assert.equal(settled, false, "Send must not fall cold while the startup spare retries.");
  assert.ok(startup, "Public startup must be able to await the spare.");
  workspaceCapacity = true;
  t.mock.timers.tick(250);
  await preparing.promise;
  assert.equal(settled, false);
  finish.resolve();
  await startup;
  const available = await joined;
  assert.equal(available.outcome, "ready");
  assert.deepEqual(available.workerFailure, {
    operation: "workspace.open",
    refusalReason: "capacity",
    errorClass: "worker_refusal",
  });
  assert.deepEqual(
    calls.flatMap((request) => (request.op === "workspace.open" ? [request.priority] : [])),
    ["warm", "warm"],
  );
  await available.session.close();
});

test("user Sends never wait behind warm-ups for a control slot", async () => {
  const admission = createMemberWorkerControlAdmission();
  const joined = new Set<string>();
  const warm = (id: string) => (): MemberWorkerControlLane =>
    joined.has(id) ? "foreground" : "warm";
  const held = [await admission.admit(warm("a")), await admission.admit(warm("b"))];
  let thirdWarm = false;
  const queuedWarm = admission.admit(warm("c")).then((release) => {
    thirdWarm = true;
    return release;
  });
  await setImmediate();
  assert.equal(thirdWarm, false, "Warm-ups never take the slot kept for user work.");
  const coldSend = await admission.admit(() => "foreground");
  coldSend();
  // A Send for chat c joins its warm-up, which then takes the user slot at once.
  joined.add("c");
  admission.reprioritize(3);
  const promoted = await queuedWarm;
  for (const release of [...held, promoted]) {
    release();
  }
});

// "queued": app launch into Main, Send within 1 s while the warm-up still waits for a slot.
for (const sendDuring of ["queued", "warm-up", "ready"] as const) {
  test(`opening Main while four automation runs hold control still claims a warm worker: Send ${sendDuring}`, async (t) => {
    const { scope } = invocation();
    const preparing = Promise.withResolvers<void>();
    const finishPreparation = Promise.withResolvers<void>();
    if (sendDuring !== "warm-up") {
      finishPreparation.resolve();
    }
    const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
    const admission = createMemberWorkerControlAdmission();
    // A guest long poll keeps its control socket until the run's next frame (at most 5 s).
    const polls = new Map<string, PromiseWithResolvers<void>>();
    const runPolls: Promise<void>[] = [];
    const { broker, calls, control } = fixture(
      async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true, warmAdmission: true, memoryAdmission: true };
          case "native.start":
            return { accepted: true };
          case "native.claim":
            return { claimed: true };
          case "native.exchange":
            if (request.jobId.startsWith("automation-")) {
              await polls.get(request.jobId)?.promise;
            } else if (request.frame?.type === "open") {
              preparing.resolve();
              await finishPreparation.promise;
            }
            return {
              admitted: true,
              frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
            };
          default:
            return undefined;
        }
      },
      undefined,
      undefined,
      undefined,
      admission,
    );
    t.after(() => {
      for (const poll of polls.values()) {
        poll.resolve();
      }
      finishPreparation.resolve();
      return broker.shutdown();
    });
    const pollsSent = () =>
      calls.filter(
        (request) => request.op === "native.exchange" && request.jobId.startsWith("automation-"),
      ).length;
    const poll = (jobId: string) => {
      polls.set(jobId, Promise.withResolvers<void>());
      runPolls.push(
        control
          .exchange(
            {
              version: MEMBER_WORKER_VERSION,
              requestId: randomUUID(),
              workspaceId: randomUUID(),
              op: "native.exchange",
              jobId,
              frame: null,
            },
            () => {},
            undefined,
            undefined,
            { backgroundRun: true },
          )
          .then(() => {}),
      );
    };
    for (let run = 0; run < 4; run++) {
      poll(`automation-${run}`);
    }
    await setImmediate();
    assert.equal(pollsSent(), 2, "Automation runs may hold at most two of the three work slots.");

    // App launch into Main warms a worker. Warm-ups and runs never take the user slot.
    const warming = broker.requestHot(scope, "binding", "claude-haiku-5.5", github);
    await setImmediate();
    assert.equal(calls.filter(({ op }) => op === "readiness.native").length, 0);
    if (sendDuring !== "queued") {
      // One run's long poll ends and it polls again; the warm-up takes the slot it left.
      polls.get("automation-0")?.resolve();
      poll("automation-0-next");
      await (sendDuring === "ready" ? warming : preparing.promise);
      if (sendDuring === "warm-up") {
        assert.equal(pollsSent(), 2, "Runs leave the freed slot to the warm-up in flight.");
      }
    }
    let settled = false;
    const send = broker.takeReadyHot(scope, "binding", "claude-haiku-5.5", github);
    void send.then(() => (settled = true));
    await setImmediate();
    if (sendDuring === "warm-up") {
      assert.equal(settled, false, "The Send must join the running warm-up.");
      finishPreparation.resolve();
    }
    // A joined warm-up runs in the user lane, so it never waits on the runs' long polls.
    const lease = await send;
    assert.equal(lease.outcome, "ready", "The Send must claim the Main warm-up, not fall cold.");
    assert.equal(lease.workerFailure, undefined);
    await warming;
    assert.equal(await lease.session.claim(scope), true);
    assert.deepEqual(
      calls.flatMap((request) => (request.op === "workspace.open" ? [request.priority] : [])),
      ["warm"],
      "No second cold worker may open for the Send.",
    );
    await lease.session.close();
    for (const held of polls.values()) {
      held.resolve();
    }
    await Promise.all(runPolls);
  });
}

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
        return claimResult === "claimed"
          ? { claimed: true }
          : { claimed: false, refusal: "workspace-retired" };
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
  const otherGithub = { kind: "member-oauth", token: "gho_other_fixture" } as const;
  // A traced replacement cannot claim the warm worker, so it must wait for capacity.
  broker.requestHot(scope, "binding", opening.model, otherGithub, true);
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
  assert.deepEqual(await broker.takeReadyHot(scope, "binding", opening.model, otherGithub, true), {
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
      ...(reason === "capacity" && {
        workerFailure: {
          operation: "workspace.open",
          refusalReason: "capacity",
          errorClass: "worker_refusal",
        },
      }),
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
  assert.deepEqual(await broker.takeReadyHot(scope, "binding", opening.model, otherGithub), {
    outcome: "no-lease",
    reason: "replaced",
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
    const refusals: string[] = [];
    const settlement = lease.claim(scope, undefined, (refusal) => refusals.push(refusal));
    if (result === "unready") {
      assert.equal(await settlement, false);
      assert.deepEqual(refusals, ["workspace-retired"]);
    } else {
      await assert.rejects(settlement, /transport lost/u);
      assert.deepEqual(refusals, []);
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

test("every cold Send names the last outcome of its warm slot, however old", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const advance = (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  const { scope } = invocation();
  const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
  let refuseWarmOpen = false;
  const { broker } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, warmAdmission: true, memoryAdmission: true };
      case "workspace.open":
        if (request.priority === "warm" && refuseWarmOpen) {
          throw new MemberWorkerFailure("capacity", request.op);
        }
        return { opened: true };
      case "native.start":
        return { accepted: true };
      case "native.claim":
        return { claimed: true };
      case "native.exchange":
        return {
          admitted: true,
          frame:
            request.frame?.type === "open"
              ? { type: "ready", ...(request.frame.prepareSdk && { prepareSdk: true }) }
              : null,
        };
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  const otherGithub = { kind: "member-oauth", token: "gho_other_synthetic" } as const;
  const take = (credential: typeof github | typeof otherGithub = github) =>
    broker.takeReadyHot(scope, "binding", "fixture", credential);
  const settle = async () => {
    for (let index = 0; index < 10; index++) {
      await setImmediate();
    }
  };

  assert.deepEqual(await take(), { outcome: "no-lease", reason: "not-requested" });
  broker.requestHot(scope, "binding", "fixture", github);
  await settle();
  const first = await take();
  assert.equal(first.outcome, "ready");
  // The handoff refill is refused for capacity; the next Send arrives long after.
  refuseWarmOpen = true;
  assert.equal(await first.session.claim(scope), true);
  await settle();
  await first.session.close();
  await settle();
  now += 5 * 60_000;
  assert.deepEqual(await take(), {
    outcome: "no-lease",
    reason: "capacity",
    workerFailure: {
      operation: "workspace.open",
      refusalReason: "capacity",
      errorClass: "worker_refusal",
    },
  });
  assert.deepEqual(await take(otherGithub), { outcome: "no-lease", reason: "replaced" });

  refuseWarmOpen = false;
  broker.requestHot(scope, "binding", "fixture", github);
  await settle();
  advance(10 * 60_000);
  await settle();
  assert.deepEqual(await take(), { outcome: "no-lease", reason: "expired" });

  broker.requestHot(scope, "binding", "fixture", github);
  await settle();
  assert.deepEqual(await broker.takeReadyHot(scope, "binding", "sparky/other", github), {
    outcome: "binding-mismatch",
    mismatch: "model",
  });
  // Any Send installs its own credential or, on Sparky, does not infer with the warm one.
  assert.deepEqual(await broker.takeReadyHot(scope, "binding", "sparky/other", otherGithub), {
    outcome: "binding-mismatch",
    mismatch: "model",
  });
});

test("a revoked warm browser does not block a current browser or admit a revoked Send", async (t) => {
  const { scope } = invocation();
  const github = { kind: "member-oauth", token: "gho_fixture" } as const;
  const rejected = new ProtectedError(401, "unauthorized", "Sign in again.");
  for (const currentRevoked of [false, true]) {
    await t.test(currentRevoked ? "revoked Send" : "current Send", async (subtest) => {
      let stale = false;
      const { broker, calls } = fixture(async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true, warmAdmission: true };
          case "native.start":
            return { accepted: true };
          case "native.exchange":
            return {
              admitted: true,
              frame: request.frame?.type === "open" ? { type: "ready", prepareSdk: true } : null,
            };
          default:
            return undefined;
        }
      });
      subtest.after(() => broker.shutdown());
      broker.requestHot(
        {
          ...scope,
          async revalidate() {
            if (stale) {
              throw rejected;
            }
          },
        },
        "old-browser",
        "fixture",
        github,
        undefined,
        undefined,
        undefined,
        undefined,
      );
      const hot = await broker.takeReadyHot(
        scope,
        "new-browser",
        "fixture",
        github,
        undefined,
        undefined,
      );
      assert.equal(hot.outcome, "ready");
      stale = true;
      const currentError = new ProtectedError(401, "unauthorized", "New browser revoked.");
      const refusals: string[] = [];
      const claim = hot.session.claim(
        {
          ...scope,
          async revalidate() {
            if (currentRevoked) {
              throw currentError;
            }
          },
        },
        undefined,
        (refusal) => refusals.push(refusal),
      );
      if (currentRevoked) {
        await assert.rejects(claim, (error) => error === currentError);
        assert.deepEqual(refusals, []);
      } else {
        assert.equal(await claim, false, "A valid Send can take the foreground path.");
        assert.deepEqual(refusals, ["warm-authority-revoked"]);
      }
      assert.ok(!calls.some(({ op }) => op === "native.claim"));
    });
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

test("a native turn installs its Copilot credential only when it differs from the session's", async (t) => {
  const { scope } = invocation();
  const frames: unknown[] = [];
  const { broker } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, sdkCache: true, memoryAdmission: true };
      case "native.start":
        return { accepted: true };
      case "native.exchange": {
        const { frame } = request;
        if (frame?.type === "open") {
          return { admitted: true, frame: { type: "ready" } };
        }
        if (frame?.type === "turn") {
          frames.push(frame.github);
          return { admitted: true, frame: { type: "complete", turnId: frame.turnId, text: "ok" } };
        }
        return { admitted: true, frame: null };
      }
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  await broker.start();
  const own = { kind: "member-oauth", token: "gho_member_synthetic" } as const;
  const delegated = { kind: "delegated-copilot", token: "github_pat_synthetic_only" } as const;
  const session = await broker.openNativeCopilot(scope, {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github: own,
    sparky: null,
  });
  for (const github of [own, delegated, delegated, own]) {
    await session.send({
      authority: scope,
      turn: { model: "fixture", prompt: "Synthetic request.", tools: [], github },
      onEvent() {},
      onTool: async () => assert.fail("No tool was requested."),
    });
  }
  assert.deepEqual(frames, [undefined, delegated, undefined, own]);
  await session.close();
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
  const refusals: string[] = [];
  assert.equal(
    await resident.claim(invocation().scope, undefined, (refusal) => refusals.push(refusal)),
    false,
  );
  assert.deepEqual(refusals, ["workspace-retired"]);
  assert.equal(calls.filter(({ op }) => op === "native.claim").length, 1);
});

test("native chat waits for readiness and capacity without replaying the model", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deniedReadiness = Promise.withResolvers<void>();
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
  let nativeReady = false;
  let workspaceAvailable = false;
  let startAvailable = false;
  const { broker, calls } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        if (!nativeReady) {
          deniedReadiness.resolve();
          return { error: "not-ready" };
        }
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
  assert.equal(await Promise.race([deniedReadiness.promise, result]), undefined);
  await setImmediate();
  assert.deepEqual(setupStages, ["nativeReadinessStarted"]);
  nativeReady = true;
  t.mock.timers.tick(250);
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

function nativeOpenFrame() {
  return {
    type: "open" as const,
    sessionId: randomUUID(),
    model: "fixture",
    github: { kind: "member-oauth" as const, token: "gho_synthetic" },
    sparky: null,
  };
}

function nativeCapacityFixture(
  t: TestContext,
  workspaceOpen: (
    request: MemberWorkerRequest,
    lane: Parameters<MemberWorkerControl["exchange"]>[4],
  ) => object | Promise<object>,
) {
  const refusalLines: Record<string, unknown>[] = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = String(chunk);
    if (text.startsWith("[protected-worker-refusal] ")) {
      refusalLines.push(JSON.parse(text.slice("[protected-worker-refusal] ".length)));
      return true;
    }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  });
  const f = fixture(async (request, lane) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true };
      case "workspace.open":
        return await workspaceOpen(request, lane);
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        return { admitted: true, frame: request.frame ? { type: "ready" } : null };
      default:
        return undefined;
    }
  });
  const quietExchanges: boolean[] = [];
  const exchange = f.control.exchange.bind(f.control);
  t.mock.method(f.control, "exchange", (...args: Parameters<MemberWorkerControl["exchange"]>) => {
    if (args[0].op === "workspace.open") {
      quietExchanges.push(args[5]?.quietWorkspaceRefusals === true);
    }
    return exchange(...args);
  });
  t.after(() => f.broker.shutdown());
  return { ...f, refusalLines, quietExchanges };
}

async function tickUntil(t: TestContext, condition: () => boolean, milliseconds = 250) {
  for (let ticks = 0; !condition(); ticks++) {
    assert.ok(ticks < 1_000, "condition not reached");
    await setImmediate();
    t.mock.timers.tick(milliseconds);
    await setImmediate();
  }
}

test("native workspace capacity waits past fifteen seconds and records one summary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let available = false;
  const f = nativeCapacityFixture(t, () =>
    available
      ? { opened: true }
      : { error: "capacity", workspaceOpenDiagnostic: "admission:memory-pressure" },
  );
  const setupStages: string[] = [];
  let settled = false;
  const opening = f.broker
    .openNativeCopilot(invocation().scope, nativeOpenFrame(), undefined, (stage) =>
      setupStages.push(stage),
    )
    .finally(() => (settled = true));
  await tickUntil(t, () => Date.now() >= 1_000_000 + 20_000);
  assert.equal(settled, false);
  available = true;
  await tickUntil(t, () => settled);
  const session = await opening;
  try {
    const opens = f.calls.filter(({ op }) => op === "workspace.open").length;
    assert.ok(opens > 60);
    assert.equal(
      setupStages.filter((stage) => stage === "nativeWorkspaceCapacityRefused").length,
      1,
    );
    assert.ok(setupStages.includes("nativeWorkspaceReady"));
    assert.deepEqual(f.quietExchanges, [false, ...Array(opens - 1).fill(true)]);
    assert.equal(f.refusalLines.length, 1);
    const [summary] = f.refusalLines;
    assert.deepEqual(
      { ...summary, waitedMs: undefined },
      {
        op: "workspace.open",
        owner: "foreground",
        reason: "capacity",
        workspaceOpenDiagnostic: "admission:memory-pressure",
        outcome: "opened",
        refusals: opens - 1,
        waitedMs: undefined,
      },
    );
    assert.ok(Number(summary?.waitedMs) >= 20_000);
  } finally {
    await session.close();
  }
});

test("Stop ends a native workspace capacity wait with its own reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const f = nativeCapacityFixture(t, () => ({
    error: "capacity",
    workspaceOpenDiagnostic: "admission:scratch-reserve",
  }));
  const current = invocation();
  const opening = f.broker.openNativeCopilot(
    { ...current.scope, backgroundRun: true },
    nativeOpenFrame(),
  );
  const stopped = assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, "AbortError");
    assert.ok(!(error instanceof ProtectedError));
    return true;
  });
  await tickUntil(t, () => Date.now() >= 1_000_000 + 30_000);
  current.controller.abort();
  await stopped;
  assert.deepEqual(
    f.refusalLines.map(({ owner, reason, workspaceOpenDiagnostic, outcome }) => ({
      owner,
      reason,
      workspaceOpenDiagnostic,
      outcome,
    })),
    [
      {
        owner: "run",
        reason: "capacity",
        workspaceOpenDiagnostic: "admission:scratch-reserve",
        outcome: "stopped",
      },
    ],
  );
});

test("a member Send opens its workspace before a background run that waits for capacity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let free = 0;
  const opened: string[] = [];
  const runRefused = Promise.withResolvers<void>();
  const f = nativeCapacityFixture(t, (_request, lane) => {
    const owner = lane && "backgroundRun" in lane ? "run" : "send";
    if (free === 0) {
      if (owner === "run") {
        runRefused.resolve();
      }
      return { error: "capacity" };
    }
    free--;
    opened.push(owner);
    return { opened: true };
  });
  const run = invocation();
  const background = f.broker.openNativeCopilot(
    { ...run.scope, backgroundRun: true },
    nativeOpenFrame(),
  );
  const stopped = assert.rejects(background, { name: "AbortError" });
  await runRefused.promise;
  await setImmediate();
  let sent = false;
  const sendQueued = Promise.withResolvers<void>();
  const send = f.broker
    .openNativeCopilot(invocation().scope, nativeOpenFrame(), undefined, (stage) => {
      if (stage === "nativeWorkspaceQueued") {
        sendQueued.resolve();
      }
    })
    .finally(() => (sent = true));
  await sendQueued.promise;
  free = 1;
  await tickUntil(t, () => sent);
  const session = await send;
  try {
    assert.deepEqual(opened, ["send"]);
  } finally {
    run.controller.abort();
    await stopped;
    await session.close();
  }
});

test("a native workspace-open failure still settles after its retry window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const window = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) =>
    milliseconds === 15_000 ? window.signal : originalTimeout(milliseconds),
  );
  let refusals = 0;
  const f = nativeCapacityFixture(t, () => {
    refusals++;
    return refusals === 1
      ? { error: "capacity" }
      : { error: "workspace-open-failed", workspaceOpenDiagnostic: "mount:refused" };
  });
  const opening = f.broker.openNativeCopilot(invocation().scope, nativeOpenFrame());
  const failed = assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof MemberWorkerFailure);
    assert.equal(error.reason, "workspace-open-failed");
    return true;
  });
  await tickUntil(t, () => refusals >= 4);
  window.abort(new DOMException("Workspace deadline", "TimeoutError"));
  await failed;
  assert.deepEqual(
    f.refusalLines.map(({ reason, outcome }) => [reason, outcome]),
    [
      ["workspace-open-failed", "waiting"],
      ["workspace-open-failed", "failed"],
    ],
  );
});

test("a native workspace open fails at once on a non-capacity refusal", async (t) => {
  const f = nativeCapacityFixture(t, () => ({ error: "internal-error" }));
  await assert.rejects(
    f.broker.openNativeCopilot(invocation().scope, nativeOpenFrame()),
    (error: unknown) => error instanceof MemberWorkerFailure && error.reason !== "capacity",
  );
  assert.equal(f.calls.filter(({ op }) => op === "workspace.open").length, 1);
  assert.deepEqual(f.refusalLines, []);
});

test("the seventeenth native turn waits for guest custody instead of failing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const held = new Set<string>();
  let refusals = 0;
  const f = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, memoryAdmission: true };
      case "workspace.open":
        if (held.size >= 16) {
          refusals++;
          return { error: "capacity", workspaceOpenDiagnostic: "admission:workspace-custody" };
        }
        held.add(request.workspaceId);
        return { opened: true };
      case "workspace.close":
        held.delete(request.workspaceId);
        return undefined;
      case "native.start":
        return { accepted: true };
      case "native.exchange":
        return { admitted: true, frame: request.frame ? { type: "ready" } : null };
      default:
        return undefined;
    }
  });
  t.after(() => f.broker.shutdown());
  const sessions = [];
  for (let index = 0; index < 16; index++) {
    sessions.push(await f.broker.openNativeCopilot(invocation().scope, nativeOpenFrame()));
  }
  const stopped = invocation();
  const abandoned = assert.rejects(f.broker.openNativeCopilot(stopped.scope, nativeOpenFrame()), {
    name: "AbortError",
  });
  let opened = false;
  const waiting = f.broker
    .openNativeCopilot(invocation().scope, nativeOpenFrame())
    .finally(() => (opened = true));
  await tickUntil(t, () => refusals >= 4);
  stopped.controller.abort();
  await abandoned;
  assert.equal(opened, false);
  await sessions.shift()?.close();
  await tickUntil(t, () => opened);
  sessions.push(await waiting);
  assert.equal(held.size, 16);
  await Promise.all(sessions.map((session) => session.close()));
});

test("native readiness exhaustion retains the worker refusal in turn diagnostics", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const refused = Promise.withResolvers<void>();
  const { broker, calls } = fixture(async ({ op }) => {
    if (op === "readiness.native") {
      refused.resolve();
      return { error: "not-ready" };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  const opening = broker.openNativeCopilot(invocation().scope, {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github: { kind: "member-oauth", token: "gho_synthetic" },
    sparky: null,
  });
  const rejected = assert.rejects(opening, (error: unknown) => {
    assert.deepEqual(turnErrorIssue(publicError(error), "worker", error), {
      phase: "worker",
      reason: "worker_unavailable",
      summary: "The private worker did not report native readiness (not-ready).",
    });
    return true;
  });
  await refused.promise;
  await setImmediate();
  t.mock.timers.tick(120_000);
  await rejected;
  assert.ok(calls.every(({ op }) => op === "readiness" || op === "readiness.native"));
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

for (const afterStatus of [false, true]) {
  test(
    `native Sparky aborts an abandoned upstream request ${afterStatus ? "after" : "before"} status`,
    { timeout: 4_000 },
    async (t) => {
      const { scope } = invocation();
      const requestId = randomUUID();
      let upstream: AbortSignal | undefined;
      let cancelled = false;
      const outcomes: unknown[] = [];
      let turnId: string;
      t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const signal = init.signal;
        assert.ok(signal);
        upstream = signal;
        if (afterStatus) {
          return new Response(
            new ReadableStream({
              start(controller) {
                signal.addEventListener("abort", () => controller.error(signal.reason), {
                  once: true,
                });
              },
            }),
            { status: 400 },
          );
        }
        await new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
          } else {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }
        });
        assert.fail("Abandoned inference must not finish normally.");
      });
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
            turnId = frame.turnId;
            const data = Buffer.from(JSON.stringify({ model: "fixture", messages: [] })).toString(
              "base64",
            );
            return {
              admitted: true,
              frame: { type: "sparkyRequest", turnId, requestId, data, last: true },
            };
          }
          if (
            !cancelled &&
            (afterStatus
              ? frame?.type === "sparkyResponse" && frame.phase === "status"
              : frame === null && upstream)
          ) {
            cancelled = true;
            return { admitted: true, frame: { type: "sparkyCancel", turnId, requestId } };
          }
          if (frame?.type === "sparkyResponse") {
            assert.deepEqual(frame, { type: "sparkyResponse", phase: "end", turnId, requestId });
            assert.equal(upstream?.aborted, true);
            return { admitted: true, frame: { type: "complete", turnId, text: "Continued" } };
          }
          return { admitted: true, frame: null };
        }
        return undefined;
      });
      t.after(() => broker.shutdown());
      const session = await broker.openNativeCopilot(
        scope,
        {
          type: "open",
          sessionId: "sparky-cancel",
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
      assert.deepEqual(
        await session.send({
          authority: scope,
          turn: { model: "sparky/fixture", prompt: "Continue.", tools: [] },
          onSparkyRequestOutcome(outcome, openedAt, _sentAt, headersAt) {
            assert.equal(headersAt !== undefined, afterStatus);
            assert.ok(headersAt === undefined || openedAt <= headersAt);
            outcomes.push(outcome.termination);
          },
          onEvent() {},
          onTool: async () => assert.fail("Unexpected tool call."),
        }),
        { type: "complete", text: "Continued" },
      );
      assert.deepEqual(outcomes, ["sdk_cancelled"]);
    },
  );
}

test("native Sparky keeps authorization on the host and refuses a different upstream model", async (t) => {
  const { scope } = invocation();
  const requestId = randomUUID();
  const secret = "synthetic-host-credential";
  let requestedModel = "fixture";
  let upstreamDisconnect = false;
  const toolLists: (string[] | null)[] = [];
  const replyEvidence: unknown[] = [];
  const requestOutcomes: unknown[] = [];
  const guestCloses: unknown[] = [];
  const guestClose = {
    stage: "queued",
    closer: "sdk_peer",
    closedAtMs: 1_798_000_030_500,
    waitMs: 30_500,
    bodyBytes: 0,
    declaredBytes: 480_000,
    connectionRequest: 2,
    activeCount: 1,
    queuedCount: 0,
  };
  let guestCloseTurn: string | undefined;
  let firstTurnId: string | undefined;
  let malformedCloseSent = false;
  const statuses: number[] = [];
  const firstDelta = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Try four useful local resources " } }] })}\n\n`;
  const nextDelta = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "four useful local resources nearby." } }] })}\n\n`;
  const usageTail =
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":1234,"completion_tokens":35,"total_tokens":1269}}\n\n' +
    "data: [DONE]\n\n";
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
      const submitted = JSON.parse(String(init?.body));
      assert.equal(submitted.model, "fixture");
      assert.equal(submitted.stream_options.include_usage, true);
      const body = upstreamDisconnect
        ? new ReadableStream({
            start(controller) {
              controller.error(new TypeError("Synthetic upstream disconnect after headers."));
            },
          })
        : new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from(firstDelta.slice(0, 12)));
              controller.enqueue(Buffer.from(firstDelta.slice(12) + nextDelta + usageTail));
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
      if (frame?.type === "turn" && requestedModel === "fixture") {
        firstTurnId ??= frame.turnId;
        guestCloseTurn = frame.turnId;
        return {
          admitted: true,
          frame: { type: "sparkyGuestClose", turnId: firstTurnId, receipt: guestClose },
        };
      }
      if (frame === null && guestCloseTurn && !malformedCloseSent) {
        malformedCloseSent = true;
        return {
          admitted: true,
          frame: {
            type: "sparkyGuestClose",
            turnId: guestCloseTurn,
            receipt: { ...guestClose, bodyBytes: -1 },
          },
        };
      }
      if (frame?.type === "turn" || (frame === null && guestCloseTurn)) {
        const turnId = frame?.type === "turn" ? frame.turnId : guestCloseTurn;
        guestCloseTurn = undefined;
        return {
          admitted: true,
          frame: {
            type: "sparkyRequest",
            turnId,
            requestId,
            data: Buffer.from(
              JSON.stringify({
                model: requestedModel,
                stream: true,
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
        } else if (frame.phase === "disconnect") {
          assert.ok(upstreamDisconnect);
          return {
            admitted: true,
            frame: { type: "complete", turnId: frame.turnId, text: "Relayed." },
          };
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
    onSparkyRequestOutcome: (outcome) => requestOutcomes.push(outcome),
    onSparkyGuestClose: (receipt) => {
      guestCloses.push(receipt);
      return true;
    },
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
  assert.deepEqual(guestCloses, [guestClose]);
  assert.deepEqual(reasoning, ["Checking the result."]);
  assert.equal(usageEvents, 1);
  assert.equal(response, firstDelta + nextDelta + usageTail);
  assert.deepEqual(replyEvidence, [{ repeatSeam: true, repeatedWords: 4 }]);
  assert.deepEqual(requestOutcomes, [
    { finishReason: "stop", promptTokens: 1234, completionTokens: 35 },
  ]);
  upstreamDisconnect = true;
  assert.deepEqual(await session.send(input), { type: "complete", text: "Relayed." });
  assert.deepEqual(guestCloses, [guestClose]);
  assert.deepEqual(statuses, [200, 502]);
  assert.equal(response, firstDelta + nextDelta + usageTail);
  assert.equal(replyEvidence.length, 1);
  assert.deepEqual(requestOutcomes, [
    { finishReason: "stop", promptTokens: 1234, completionTokens: 35 },
    { termination: "upstream_stream_disconnected", responseBytes: 0 },
  ]);
  requestedModel = "not-authorized";
  await assert.rejects(session.send(input), /Invalid native Sparky request/u);
  assert.equal(provider.mock.callCount(), 2);
  assert.deepEqual(toolLists, [["web_search"], []]);
});

test("native Sparky keeps grant reads flat only for ordinary data", async (suite) => {
  const counts: number[] = [];
  for (const mode of ["one", "many", "terminal", "tool", "local", "admission"] as const) {
    await suite.test(mode, async (t) => {
      const denied = new Error("Synthetic revoked grant");
      const delta =
        'data: {"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n';
      const prefix = 'data: {"choices":[{"index":0,"delta":{},"finish_rea';
      const suffix = 'son":"tool_calls"}]}\n\n';
      const requestId = randomUUID();
      const expected = mode === "many" ? 256 : mode === "admission" ? 0 : 1;
      let reads = 0;
      let delivered = 0;
      let published = 0;
      let durable = true;
      let local = true;
      let staleValidation: PromiseWithResolvers<void> | undefined;
      const finishStaleRead = () => {
        const stale = staleValidation;
        if (stale) {
          staleValidation = undefined;
          durable = false;
          stale.resolve();
        }
        return stale?.promise;
      };
      let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
      const send = (payload: string) => {
        assert.ok(upstream);
        upstream.enqueue(Buffer.from(payload));
      };
      const authority = {
        ...invocation().scope,
        streamAuthority: { pendingValidation: finishStaleRead },
        assertCurrent() {
          if (!local) {
            throw denied;
          }
        },
        async revalidate() {
          const stale = finishStaleRead();
          if (stale) {
            return await stale;
          }
          reads++;
          if (!durable) {
            throw denied;
          }
        },
      };
      const fetch = t.mock.method(
        globalThis,
        "fetch",
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                upstream = controller;
                send(delta);
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      const { broker } = fixture(async (request) => {
        if (request.op === "readiness.native") {
          return { ready: true };
        }
        if (request.op === "native.start") {
          return { accepted: true };
        }
        if (request.op === "workspace.close") {
          return { closing: true, settled: true };
        }
        if (request.op !== "native.exchange") {
          return undefined;
        }
        const { frame } = request;
        if (frame?.type === "open") {
          return { admitted: true, frame: { type: "ready" } };
        }
        if (frame?.type === "turn") {
          if (mode === "admission") {
            staleValidation = Promise.withResolvers<void>();
          }
          return {
            admitted: true,
            frame: {
              type: "sparkyRequest",
              turnId: frame.turnId,
              requestId,
              data: Buffer.from('{"model":"fixture","stream":true,"messages":[]}').toString(
                "base64",
              ),
              last: true,
            },
          };
        }
        if (frame?.type === "sparkyResponse" && frame.phase === "data") {
          const text = Buffer.from(frame.data, "base64").toString();
          if (text === prefix) {
            durable = false;
            send(suffix); // The provider stays open: EOF cannot catch this revocation.
            if (mode === "tool") {
              return {
                admitted: true,
                frame: {
                  type: "tool",
                  turnId: frame.turnId,
                  callId: "tool-1",
                  name: "test_tool",
                  arguments: {},
                },
              };
            }
          } else {
            assert.equal(text, delta, "Completion bytes crossed the grant fence.");
            assert.ok(local, "Data crossed the local fence.");
            delivered++;
            return { admitted: true, frame: { type: "delta", turnId: frame.turnId, text: "x" } };
          }
        }
        if (frame?.type === "sparkyResponse" && frame.phase === "end") {
          return {
            admitted: true,
            frame: { type: "complete", turnId: frame.turnId, text: "Done." },
          };
        }
        return { admitted: true, frame: null };
      });
      t.after(() => broker.shutdown());
      const session = await broker.openNativeCopilot(
        authority,
        {
          type: "open",
          sessionId: randomUUID(),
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
      reads = 0;
      const turn = session.send({
        authority,
        turn: {
          model: "sparky/fixture",
          prompt: "Relay this.",
          tools: [
            { name: "test_tool", description: "Synthetic tool", parameters: { type: "object" } },
          ],
        },
        onEvent(event) {
          if (event.type !== "delta") {
            return;
          }
          published++;
          if (published < expected) {
            send(delta);
          } else if (mode === "terminal" || mode === "tool") {
            send(prefix);
          } else if (mode === "local") {
            local = false;
            send(delta);
          } else {
            assert.ok(upstream);
            upstream.close();
          }
        },
        onTool: () => assert.fail("A tool ran after durable revocation."),
      });
      if (mode === "one" || mode === "many") {
        assert.deepEqual(await turn, { type: "complete", text: "Done." });
        counts.push(reads);
      } else {
        await assert.rejects(turn, denied);
      }
      assert.equal(delivered, expected);
      assert.equal(published, expected);
      assert.equal(fetch.mock.callCount(), mode === "admission" ? 0 : 1);
    });
  }
  assert.equal(counts[0], counts[1], "More ordinary deltas must not require more grant reads.");
});

test("native Sparky preserves a completed answer when a late summary is still waiting for headers", (t) =>
  checkNativeSparkyLateSummary(t, false));

test("a stale Sparky frame fails without replacing the prior journal", (t) =>
  checkNativeSparkyLateSummary(t, true));

async function checkNativeSparkyLateSummary(t: TestContext, staleFrame: boolean) {
  const { scope } = invocation();
  const bootGeneration = randomUUID();
  const sdkSessionId = randomUUID();
  const leaseId = randomUUID();
  const originalHistory = Buffer.from(
    '{"type":"user.message","data":{"content":"Keep the full fixture history."}}\n' +
      '{"type":"assistant.message","data":{"content":"Finished answer."}}\n',
  );
  const journalFiles = {
    "events.jsonl": originalHistory,
    "workspace.yaml": Buffer.from("version: 1\n"),
  };
  const priorHistory = Buffer.from(
    '{"type":"assistant.message","data":{"content":"Prior answer."}}\n',
  );
  let retainedHistory = priorHistory;
  const files = (["events.jsonl", "workspace.yaml"] as const).map((name) => {
    const data = staleFrame && name === "events.jsonl" ? priorHistory : journalFiles[name];
    return { name, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  });
  const summaryStarted = Promise.withResolvers<void>();
  const terminations: unknown[] = [];
  let summarySignal: AbortSignal | undefined;
  let turnId: string | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.max_tokens !== 3072) {
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"Finished answer."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    }
    summarySignal = init.signal ?? undefined;
    assert.ok(summarySignal);
    if (staleFrame) {
      summaryStarted.resolve();
      return new Response('data: {"choices":[]}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const pending = Promise.withResolvers<Response>();
    const signal = summarySignal;
    signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
    summaryStarted.resolve();
    return await pending.promise;
  });
  const request = (id: string, maxTokens: number) => ({
    admitted: true,
    frame: {
      type: "sparkyRequest",
      turnId: id,
      requestId: randomUUID(),
      data: Buffer.from(
        JSON.stringify({
          model: "fixture",
          stream: true,
          messages: [
            {
              role: "user",
              content: maxTokens === 3072 ? "Summarize fixture history." : "Finish the run.",
            },
          ],
          max_tokens: maxTokens,
        }),
      ).toString("base64"),
      last: true,
    },
  });
  let reported = false;
  let staleRefusal = false;
  let closed = false;
  let committed = false;
  let restoreReceived = false;
  const { broker } = fixture(async (operation) => {
    if (operation.op === "readiness.native") {
      return { ready: true, bootGeneration };
    }
    if (operation.op === "readiness.nativeJournal") {
      return { ready: true, bootGeneration, journalRouting: true };
    }
    if (operation.op === "native.start") {
      return { accepted: true };
    }
    if (operation.op === "native.journal.restore") {
      const restored = Buffer.from(operation.chunk.data, "base64");
      if (operation.name === "events.jsonl") {
        assert.deepEqual(restored, priorHistory);
        restoreReceived = true;
      }
      return { nextOffset: restored.length, complete: true };
    }
    if (operation.op === "workspace.close") {
      return { closing: true, settled: true };
    }
    if (operation.op === "workspace.status") {
      assert.equal(closed, true);
      return {
        state: "exited",
        settled: true,
        executionSettled: true,
        workspaceClosed: false,
        exitCode: 0,
        textBytes: 0,
        textTruncated: false,
      };
    }
    if (operation.op === "native.journal.manifest") {
      assert.equal(staleFrame, false, "A failed turn must not seal a replacement journal.");
      assert.equal(closed, true);
      return { leaseId, sdkSessionId, files };
    }
    if (operation.op === "native.journal.read") {
      assert.ok(operation.name === "events.jsonl" || operation.name === "workspace.yaml");
      const data = journalFiles[operation.name];
      return { data: data.toString("base64"), totalBytes: data.length, eof: true };
    }
    if (operation.op === "native.exchange") {
      const { frame } = operation;
      if (frame?.type === "open") {
        if (staleRefusal) {
          assert.equal(restoreReceived, true);
        }
        return { admitted: true, frame: { type: "ready", retainedState: true } };
      }
      if (frame?.type === "close") {
        assert.equal(summarySignal?.aborted, true, "Close must not race an upstream read.");
        closed = true;
        return { admitted: true, frame: null };
      }
      if (frame?.type === "turn") {
        turnId = frame.turnId;
        return request(turnId, 8192);
      }
      if (frame?.type === "sparkyResponse" && frame.phase === "end" && !reported) {
        assert.ok(turnId);
        reported = true;
        return request(turnId, 3072);
      }
      if (staleFrame && reported && frame?.type === "sparkyResponse") {
        // The old guest cleared its turn before the relay tried to deliver these headers.
        assert.equal(frame.phase, "status");
        staleRefusal = true;
        return { error: "execution-failed" };
      }
      if (frame === null && reported && turnId) {
        await summaryStarted.promise;
        if (staleFrame) {
          return { admitted: true, frame: null };
        }
        return { admitted: true, frame: { type: "complete", turnId, text: "Finished answer." } };
      }
      return { admitted: true, frame: null };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  const open = (restore: boolean) =>
    broker.openNativeCopilot(
      scope,
      {
        type: "open",
        sessionId: sdkSessionId,
        model: "sparky/fixture",
        github: null,
        sparky: { model: "fixture" },
      },
      {
        baseUrl: "https://provider.test/v1",
        model: "fixture",
        resolveCredential: async () => "synthetic",
      },
      undefined,
      undefined,
      undefined,
      async () => ({
        sdkSessionId,
        leaseId,
        ...(restore && {
          restore: {
            files,
            async read(name) {
              assert.ok(name === "events.jsonl" || name === "workspace.yaml");
              const data = name === "events.jsonl" ? retainedHistory : journalFiles[name];
              return { data, totalBytes: data.length, eof: true };
            },
          },
        }),
      }),
    );
  const session = await open(false);
  try {
    const reply = session.send({
      authority: scope,
      turn: {
        model: "sparky/fixture",
        prompt: "Finish the run.",
        tools: [],
        compactAutomation: true,
      },
      onEvent() {},
      onTool: async () => assert.fail("Unexpected tool call."),
      onSparkyRequestOutcome: (outcome) => terminations.push(outcome.termination),
      async commitJournal({ manifest, source }, answer) {
        assert.equal(staleFrame, false, "The failed turn must not commit.");
        assert.equal(manifest.sdkSessionId, sdkSessionId);
        assert.equal(answer, "Finished answer.");
        retainedHistory = (await source.read("events.jsonl", 0, MEMBER_WORKER_CHUNK_BYTES)).data;
        assert.deepEqual(retainedHistory, originalHistory);
        committed = true;
      },
    });
    if (staleFrame) {
      await assert.rejects(reply, { code: "script_worker_failed", reason: "execution-failed" });
      assert.equal(staleRefusal, true);
      assert.equal(committed, false);
    } else {
      assert.deepEqual(await reply, { type: "complete", text: "Finished answer." });
      assert.equal(summarySignal?.aborted, true);
      assert.equal(committed, true);
      assert.deepEqual(terminations, [undefined, "host_cancelled"]);
    }
  } finally {
    await session.close();
  }
  if (staleFrame) {
    const reopened = await open(true);
    await reopened.close();
    assert.equal(restoreReceived, true);
  }
}

test("the next native Send can finish while the previous sealed worker retires", async (t) => {
  const { scope } = invocation();
  const bootGeneration = randomUUID();
  const sdkSessionId = randomUUID();
  const leaseId = randomUUID();
  const closeStarted = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  const files = ["events.jsonl", "workspace.yaml"].map((name) => ({
    name,
    bytes: 1,
    sha256: createHash("sha256").update("x").digest("hex"),
  }));
  let firstWorkspace: string | undefined;
  let completed = 0;
  const { broker, errors } = fixture(async (operation) => {
    if (operation.op === "readiness.native") {
      return { ready: true, bootGeneration, memoryAdmission: true, warmAdmission: true };
    }
    if (operation.op === "readiness.nativeJournal") {
      return { ready: true, bootGeneration, journalRouting: true };
    }
    if (operation.op === "native.start") {
      firstWorkspace ??= operation.workspaceId;
      return { accepted: true };
    }
    if (operation.op === "native.exchange") {
      const { frame } = operation;
      return {
        admitted: true,
        frame:
          frame?.type === "open"
            ? { type: "ready", retainedState: true }
            : frame?.type === "turn"
              ? { type: "complete", turnId: frame.turnId, text: "Finished." }
              : null,
      };
    }
    if (operation.op === "native.journal.manifest") {
      return { leaseId, sdkSessionId, files };
    }
    if (operation.op === "workspace.status") {
      assert.fail("A final manifest already proves the journal writer has exited.");
    }
    if (operation.op === "workspace.close" && operation.workspaceId === firstWorkspace) {
      closeStarted.resolve();
      await releaseClose.promise;
      return { error: "workspace-scratch-retained" };
    }
    return undefined;
  });
  t.after(() => broker.shutdown());
  const send = async (authority: ScriptInvocation) => {
    const model = "gpt-6-luna";
    const session = await broker.openNativeCopilot(
      authority,
      {
        type: "open",
        sessionId: sdkSessionId,
        model,
        github: { kind: "member-oauth", token: "ghu_fixture" },
        sparky: null,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      async () => ({ sdkSessionId, leaseId }),
    );
    assert.deepEqual(
      await session.send({
        authority,
        turn: { model, prompt: "Reply.", tools: [] },
        onEvent() {},
        onTool: async () => assert.fail("Unexpected tool call."),
        async commitJournal({ manifest }) {
          assert.equal(manifest.sdkSessionId, sdkSessionId);
          completed++;
        },
      }),
      { type: "complete", text: "Finished." },
    );
    return session;
  };
  const first = await send(scope);
  const retiring = first.close();
  try {
    await closeStarted.promise;
    const next = await send({ ...scope, runId: randomUUID() });
    await next.close();
    assert.equal(completed, 2);
    assert.equal(errors.length, 0);
  } finally {
    releaseClose.resolve();
    await retiring;
  }
  assert.ok(errors.some((error) => error instanceof Error));
});

test("native Sparky detects worker loss while its provider is quiet", async (t) => {
  const { scope } = invocation();
  const providerWaiting = Promise.withResolvers<void>();
  const workerLost = new MemberWorkerConnectionLost("native.exchange");
  let providerSignal: AbortSignal | undefined;
  let polledWhileWaiting = false;
  let turnStarted = false;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const pending = Promise.withResolvers<Response>();
    const signal = init.signal;
    assert.ok(signal);
    providerSignal = signal;
    signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
    providerWaiting.resolve();
    return await pending.promise;
  });
  const { broker } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op === "workspace.close") {
      return { closing: true, settled: true };
    }
    if (request.op !== "native.exchange") {
      return undefined;
    }
    if (request.frame?.type === "open") {
      return { admitted: true, frame: { type: "ready" } };
    }
    if (request.frame?.type === "turn") {
      turnStarted = true;
      return {
        admitted: true,
        frame: {
          type: "sparkyRequest",
          turnId: request.frame.turnId,
          requestId: randomUUID(),
          data: Buffer.from('{"model":"fixture","stream":true,"messages":[]}').toString("base64"),
          last: true,
        },
      };
    }
    assert.equal(request.frame, null);
    if (!turnStarted) {
      return { admitted: true, frame: null };
    }
    polledWhileWaiting = true;
    await providerWaiting.promise;
    throw workerLost;
  });
  t.after(() => broker.shutdown());
  const session = await broker.openNativeCopilot(
    scope,
    {
      type: "open",
      sessionId: "sparky-worker-loss",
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
  const sending = session
    .send({
      turn: { model: "sparky/fixture", prompt: "Synthetic request.", tools: [] },
      authority: scope,
      onEvent: () => assert.fail("Unexpected event."),
      onTool: () => assert.fail("Unexpected tool call."),
    })
    .catch((error: unknown) => error);
  try {
    await Promise.race([
      providerWaiting.promise,
      sending.then((error) => {
        throw error;
      }),
    ]);
    assert.equal(polledWhileWaiting, true, "A quiet provider must not hide a failed worker.");
    assert.equal(await sending, workerLost);
    assert.equal(providerSignal?.aborted, true);
  } finally {
    await session.close();
    await sending;
  }
});

test("native workspace publication binds exact binary chunks to the active tool call", async (t) => {
  const { scope } = invocation();
  const data = Buffer.alloc(MEMBER_WORKER_CHUNK_BYTES + 3, 0x89);
  data.set([0, 255, 127], data.length - 3);
  let pending: object | undefined;
  const chunks: number[] = [];
  let missing = false;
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
        if (missing) {
          return {
            admitted: true,
            frame: {
              type: "workspaceFileChunk",
              turnId: frame.turnId,
              callId: frame.callId,
              offset: frame.offset,
              refusal: true,
              reason: "file_missing",
            },
          };
        }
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
        assert.match(
          frame.text,
          missing
            ? /workspace file was not found.*path "\." to list the workspace/u
            : /^Published\.$/u,
        );
        return {
          admitted: true,
          frame: {
            type: "complete",
            turnId: frame.turnId,
            text: missing ? "Not published." : "Attached.",
          },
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
  missing = true;
  assert.deepEqual(
    await session.send({
      turn: {
        model: "fixture",
        prompt: "Publish the missing fixture.",
        tools: [
          { name: NATIVE_WORKSPACE_PUBLICATION_TOOL, description: "Publish", parameters: {} },
        ],
      },
      authority: scope,
      onEvent: () => assert.fail("Unexpected event."),
      async onTool(_event, _signal, _custody, read) {
        assert.ok(read);
        let refusal: string | undefined;
        await assert.rejects(read(0), (error) => {
          assert.ok(error instanceof NativeWorkspaceFileRefusal);
          assert.equal(error.workspaceReason, "file_missing");
          assert.equal(nativeHostToolFailureReason("file", error), "path_not_found");
          refusal = fileToolRefusal(error);
          return true;
        });
        assert.ok(refusal);
        return { type: "reply", text: refusal };
      },
    }),
    { type: "complete", text: "Not published." },
  );
  assert.ok(!calls.some(({ op }) => op === "workspace.read"));
});

test("native Stop drains an outstanding workspace chunk and the next open works", async (t) => {
  const { scope } = invocation();
  const steering = new ProtectedTurnSteering();
  const steered = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  assert.ok(
    steering.add({
      id: randomUUID(),
      text: "Synthetic follow-up.",
      requestedAt: 0,
      assertCurrent() {},
    }),
  );
  let turnNumber = 0;
  let stoppedTurn: string | undefined;
  let sentStop = false;
  let lateChunk = false;
  const { broker } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op !== "native.exchange") {
      return;
    }
    const { frame } = request;
    switch (frame?.type) {
      case "open":
        return {
          admitted: true,
          frame: {
            type: "ready",
            steering: true,
            workspacePublication: true,
            workspaceFileOpen: true,
          },
        };
      case "turn": {
        turnNumber += 1;
        const name =
          turnNumber === 1 ? NATIVE_WORKSPACE_PUBLICATION_TOOL : NATIVE_WORKSPACE_OPEN_TOOL;
        return {
          admitted: true,
          frame: { type: "tool", turnId: frame.turnId, callId: name, name, arguments: {} },
        };
      }
      case "steer":
        steered.resolve();
        return { admitted: true, frame: null };
      case "stopSteeringTurn":
        stoppedTurn = frame.turnId;
        return { admitted: true, frame: null };
      case "workspaceFileRead":
        if (frame.offset === 0) {
          return {
            admitted: true,
            frame: {
              type: "workspaceFileChunk",
              turnId: frame.turnId,
              callId: frame.callId,
              offset: 0,
              totalBytes: MEMBER_WORKER_CHUNK_BYTES + 1,
              data: Buffer.alloc(MEMBER_WORKER_CHUNK_BYTES).toString("base64"),
            },
          };
        }
        assert.equal(frame.offset, MEMBER_WORKER_CHUNK_BYTES);
        reading.resolve();
        return { admitted: true, frame: null };
      case "workspaceFileWrite":
        return {
          admitted: true,
          frame: {
            type: "workspaceFileWritten",
            turnId: frame.turnId,
            callId: frame.callId,
            written: true,
          },
        };
      case "toolResult":
        assert.equal(turnNumber, 2);
        return {
          admitted: true,
          frame: { type: "complete", turnId: frame.turnId, text: "Opened." },
        };
      default:
        if (stoppedTurn && !sentStop) {
          sentStop = true;
          return {
            admitted: true,
            frame: { type: "steeringStop", turnId: stoppedTurn, accepted: true },
          };
        }
        if (stoppedTurn && !lateChunk) {
          await aborted.promise;
          lateChunk = true;
          return {
            admitted: true,
            frame: {
              type: "workspaceFileChunk",
              turnId: stoppedTurn,
              callId: NATIVE_WORKSPACE_PUBLICATION_TOOL,
              offset: MEMBER_WORKER_CHUNK_BYTES,
              totalBytes: MEMBER_WORKER_CHUNK_BYTES + 1,
              data: "AA==",
            },
          };
        }
        if (stoppedTurn) {
          const turnId = stoppedTurn;
          stoppedTurn = undefined;
          return {
            admitted: true,
            frame: { type: "complete", turnId, text: "Stopped.", stopped: true },
          };
        }
        return { admitted: true, frame: null };
    }
  });
  t.after(() => broker.shutdown());
  const session = await broker.openNativeCopilot(scope, {
    type: "open",
    sessionId: "workspace-stop",
    model: "fixture",
    github: null,
    sparky: null,
  });
  const stop = Promise.all([steered.promise, reading.promise]).then(() => steering.stop(() => {}));
  assert.deepEqual(
    await session.send({
      turn: {
        model: "fixture",
        prompt: "Publish the page.",
        tools: [
          { name: NATIVE_WORKSPACE_PUBLICATION_TOOL, description: "Publish", parameters: {} },
        ],
      },
      authority: scope,
      steering,
      onEvent: () => assert.fail("Unexpected event."),
      async onTool(_event, toolSignal, _custody, read) {
        assert.ok(read);
        toolSignal.addEventListener("abort", () => aborted.resolve(), { once: true });
        const first = await read(0);
        await read(first.bytes.length);
        assert.fail("Stop must not complete the publication.");
      },
    }),
    { type: "complete", text: "Stopped." },
  );
  assert.equal(await stop, true);
  assert.equal(lateChunk, true);
  assert.deepEqual(
    await session.send({
      turn: {
        model: "fixture",
        prompt: "Open the saved page.",
        tools: [{ name: NATIVE_WORKSPACE_OPEN_TOOL, description: "Open", parameters: {} }],
      },
      authority: scope,
      onEvent: () => assert.fail("Unexpected event."),
      async onTool(_event, _signal, _custody, _read, write) {
        assert.ok(write);
        await write(`saved-${randomUUID()}-page.html`, Buffer.from("saved page"));
        return { type: "reply", text: "Opened." };
      },
    }),
    { type: "complete", text: "Opened." },
  );
});

test("native workspace open routes its write receipt during a steering withdrawal", async (t) => {
  const { scope } = invocation();
  const path = `saved-${randomUUID()}-page.html`;
  const bytes = Buffer.alloc(MEMBER_WORKER_CHUNK_BYTES + 2, 0x89);
  bytes.set([0, 255], bytes.length - 2);
  const chunks: Buffer[] = [];
  let written = false;
  const steering = new ProtectedTurnSteering();
  const steeringId = randomUUID();
  const steerSent = Promise.withResolvers<void>();
  const finalChunk = Promise.withResolvers<void>();
  const releaseWrite = Promise.withResolvers<void>();
  let withdrawalTurn: string | undefined;
  let withdrawalAcknowledged = false;
  assert.ok(
    steering.add({
      id: steeringId,
      text: "Synthetic follow-up.",
      requestedAt: 0,
      assertCurrent() {},
    }),
  );
  const { broker } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      return { ready: true };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op !== "native.exchange") {
      return undefined;
    }
    const { frame } = request;
    switch (frame?.type) {
      case "open":
        return {
          admitted: true,
          frame: { type: "ready", workspaceFileOpen: true, steering: true },
        };
      case "steer":
        steerSent.resolve();
        return { admitted: true, frame: null };
      case "withdrawSteer":
        withdrawalTurn = frame.turnId;
        return { admitted: true, frame: null };
      case "turn":
        assert.ok(frame.tools.some(({ name }) => name === NATIVE_WORKSPACE_OPEN_TOOL));
        return {
          admitted: true,
          frame: {
            type: "tool",
            turnId: frame.turnId,
            callId: "open-file",
            name: NATIVE_WORKSPACE_OPEN_TOOL,
            arguments: {},
          },
        };
      case "workspaceFileWrite": {
        assert.equal(frame.callId, "open-file");
        assert.equal(frame.path, path);
        assert.equal(frame.totalBytes, bytes.length);
        assert.equal(frame.offset, chunks.length * MEMBER_WORKER_CHUNK_BYTES);
        chunks.push(Buffer.from(frame.data, "base64"));
        if (frame.offset === 0) {
          return { admitted: true, frame: null };
        }
        finalChunk.resolve();
        await releaseWrite.promise;
        return { admitted: true, frame: null };
      }
      case "toolResult":
        assert.equal(written, true);
        assert.equal(frame.text, path);
        return {
          admitted: true,
          frame: { type: "complete", turnId: frame.turnId, text: "Opened." },
        };
      default:
        if (withdrawalTurn && !written) {
          written = true;
          return {
            admitted: true,
            frame: {
              type: "workspaceFileWritten",
              turnId: withdrawalTurn,
              callId: "open-file",
              written,
            },
          };
        }
        if (withdrawalTurn && !withdrawalAcknowledged) {
          withdrawalAcknowledged = true;
          releaseWrite.resolve();
          return {
            admitted: true,
            frame: { type: "steeringWithdrawn", turnId: withdrawalTurn, steeringId, removed: true },
          };
        }
        return { admitted: true, frame: null };
    }
  });
  t.after(() => broker.shutdown());
  const session = await broker.openNativeCopilot(scope, {
    type: "open",
    sessionId: "workspace-open-file",
    model: "fixture",
    github: null,
    sparky: null,
  });
  assert.deepEqual(
    await session.send({
      turn: {
        model: "fixture",
        prompt: "Open the saved page.",
        tools: [{ name: NATIVE_WORKSPACE_OPEN_TOOL, description: "Open", parameters: {} }],
      },
      authority: scope,
      steering,
      onEvent: () => assert.fail("Unexpected event."),
      async onTool(_event, _signal, _custody, read, write) {
        assert.equal(read, undefined);
        assert.ok(write);
        const withdrawal = Promise.all([steerSent.promise, finalChunk.promise]).then(() =>
          steering.withdraw(steeringId, () => {}),
        );
        await write(path, bytes);
        assert.equal(await withdrawal, true);
        return { type: "reply", text: path };
      },
    }),
    { type: "complete", text: "Opened." },
  );
  assert.deepEqual(Buffer.concat(chunks), bytes);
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

test("native admission keeps an unsettled close separate from a new workspace", async (t) => {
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
  const unrelated = await open();
  assert.deepEqual(errors, [cleanupError, cleanupError]);
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 2);
  await unrelated.close();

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
      4,
      "The capacity-admitting guest gets the request while the old workspace is still owned.",
    );
  } finally {
    releaseCloseRetry.resolve();
    await retiring;
    await (await next).close();
  }
});

test("native workspace close waits for the same boot to recover readiness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bootGeneration = randomUUID();
  const refusedReadiness = Promise.withResolvers<void>();
  let ready = true;
  const { broker, calls } = fixture(async (request) => {
    if (request.op === "readiness.native") {
      if (!ready) {
        refusedReadiness.resolve();
        return { error: "not-ready" };
      }
      return { ready: true, bootGeneration };
    }
    if (request.op === "native.start") {
      return { accepted: true };
    }
    if (request.op === "native.exchange") {
      return {
        admitted: true,
        frame: request.frame?.type === "open" ? { type: "ready" } : null,
      };
    }
    if (request.op === "workspace.close") {
      assert.equal(request.expectedBootGeneration, bootGeneration);
      return ready ? { closing: true, settled: true } : { error: "not-ready" };
    }
    return undefined;
  });
  t.after(async () => {
    ready = true;
    await broker.shutdown();
  });
  const session = await broker.openNativeCopilot(invocation().scope, {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github: null,
    sparky: null,
  });
  ready = false;
  const retirement = session.close().then(
    () => ({ closed: true }),
    (error: unknown) => ({ error }),
  );
  assert.equal(await Promise.race([refusedReadiness.promise, retirement]), undefined);
  await setImmediate();
  assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 1);
  ready = true;
  t.mock.timers.tick(250);
  assert.deepEqual(await retirement, { closed: true });
  assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 2);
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
  await assert.rejects(open(), /Worker stopped before dispatch/);
  const originalWorkspaces = new Set(
    calls.flatMap((request) => (request.op === "workspace.open" ? [request.workspaceId] : [])),
  );
  assert.equal(originalWorkspaces.size, 2);
  bootGeneration = randomUUID();
  await (await open()).close();
  assert.equal(calls.filter(({ op }) => op === "workspace.open").length, 3);
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 3);
  for (const request of calls) {
    if ("workspaceId" in request && request.op !== "network.exchange") {
      assert.equal(
        request.expectedBootGeneration,
        originalWorkspaces.has(request.workspaceId) ? originalBoot : bootGeneration,
      );
    }
  }
  const { scope } = invocation();
  broker.requestHot(scope, "binding", "fixture", null);
  await setImmediate();
  const warm = await broker.takeReadyHot(scope, "binding", "fixture", null);
  assert.equal(warm.outcome, "ready");
  bootGeneration = randomUUID();
  const refusals: string[] = [];
  assert.equal(
    await warm.session.claim(scope, undefined, (refusal) => refusals.push(refusal)),
    false,
  );
  assert.deepEqual(refusals, ["worker-boot-replaced"]);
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
    "declined-continuation",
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
    const declinedContinuation = mode === "declined-continuation";
    const noResponse = mode === "no-response" || declinedContinuation;
    const unsettled = mode === "sparky-unsettled-checkpoint";
    const copilotCheckpoint = mode === "copilot-after-checkpoint";
    const sparkyCheckpoint =
      mode === "sparky-after-checkpoint" || mode === "sparky-after-output" || unsettled;
    const checkpointed = copilotCheckpoint || sparkyCheckpoint || declinedContinuation;
    const lateRefusal = mode === "sparky-after-output";
    const sparkyStatus = sparkyCheckpoint
      ? 503
      : mode === "sparky-rate-limit"
        ? 429
        : mode === "sparky-down"
          ? 530
          : declinedContinuation
            ? 200
            : null;
    const primaryModel = sparkyStatus ? "sparky/fixture" : "primary";
    await t.test(
      {
        recover: "opens the admitted fallback after an empty primary delta",
        "no-response": "opens the admitted fallback when the primary returns no output",
        "declined-continuation":
          "opens the replay-safe fallback after declining journal continuation",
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
                new Response(declinedContinuation ? "data: [DONE]\n\n" : null, {
                  status: sparkyStatus,
                  headers: { "retry-after": "60", "content-type": "text/event-stream" },
                }),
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
        let sparkyRequested = false;
        const sparkyRequest = (turnId: string) => {
          sparkyRequested = true;
          return {
            admitted: true,
            frame: {
              type: "sparkyRequest",
              turnId,
              requestId: randomUUID(),
              data: Buffer.from('{"model":"fixture","messages":[]}').toString("base64"),
              last: true,
            },
          };
        };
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
                if (mode === "recover") {
                  return {
                    admitted: true,
                    frame: { type: "delta", turnId: primaryTurnId, text: "" },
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
              if (lateRefusal && !sparkyRequested && frame === null && primaryTurnId) {
                return sparkyRequest(primaryTurnId);
              }
              if (declinedContinuation && frame?.type === "sparkyResponse") {
                return {
                  admitted: true,
                  frame:
                    frame.phase === "end"
                      ? { type: "continuationReady", turnId: frame.turnId }
                      : null,
                };
              }
              if (sparkyRequested && frame === null) {
                return { admitted: true, frame: null };
              }
              if (declinedContinuation) {
                assert.equal(frame?.type, "continueSettledTurn");
                assert.equal(frame.selection, null);
              } else if (sparkyStatus) {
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
        let retireFallback: (() => Promise<void>) | undefined;
        const callbacks = {
          authority: scope,
          onEvent(event: { type: string }) {
            if (mode === "recover") {
              assert.notEqual(event.type, "delta", "An empty frame is not model output.");
            }
          },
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
            ...(mode === "recover" && {
              deferCompletedRetirement(session: NativeSession) {
                retireFallback = () => session.close();
              },
            }),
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
          if (mode === "recover") {
            assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 1);
            assert.ok(retireFallback, "The successful fallback must defer its own retirement.");
            await retireFallback();
            assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 2);
          }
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

test("native reply recovery settles stale notification calls without repeating writes", async (t) => {
  for (const scenario of [
    "quiet",
    "post",
    "unconfirmed",
    "other-chat",
    "duplicate-id",
    "resume-objective",
  ] as const) {
    await t.test(scenario, async (subtest) => {
      const { scope } = invocation();
      const sessionId = randomUUID();
      const leaseId = randomUUID();
      const bootGeneration = randomUUID();
      const replyEventId = randomUUID();
      const github = { kind: "member-oauth", token: "gho_synthetic" } as const;
      const decision = (callId: string, notify: boolean) => ({
        callId,
        name: "notification_decision",
        arguments: { notify },
      });
      const quiet = scenario === "quiet";
      const resumeAutomation = scenario === "resume-objective";
      const post = {
        callId: "main-post",
        name: "sessions_send",
        arguments: {
          sessionKey: scenario === "other-chat" ? "side" : "main",
          message: "Synthetic finding.",
          ...(resumeAutomation && { topicIds: ["fixture-topic"] }),
        },
      };
      const calls = [
        ...(resumeAutomation
          ? [{ callId: "topic-update", name: "research_topics", arguments: { action: "update" } }]
          : []),
        decision("decision", !quiet),
        decision(scenario === "duplicate-id" ? "decision" : "repeat-decision", quiet),
        post,
        { ...post, callId: "repeat-post" },
        ...(resumeAutomation
          ? [
              {
                callId: "padded-main-post",
                name: "sessions_send",
                arguments: { ...post.arguments, sessionKey: " main ", topicIds: ["fixture-topic"] },
              },
              {
                callId: "linked-post",
                name: "sessions_send",
                arguments: {
                  ...post.arguments,
                  sessionKey: "linked-chat",
                  topicIds: ["fixture-topic"],
                },
              },
            ]
          : []),
      ];
      let step = 0;
      let phase: "decide" | "post" | "post_unconfirmed" | undefined = "decide";
      const effects: string[] = [];
      const replies: string[] = [];
      const committed: string[] = [];
      const postRefusals: string[] = [];
      const loaded: string[] = [];
      let pluginTurnId: string | undefined;
      let closing = false;
      const { broker } = fixture(async (request) => {
        switch (request.op) {
          case "readiness.native":
            return { ready: true, bootGeneration };
          case "readiness.nativeJournal":
            return { ready: true, bootGeneration, journalRouting: true };
          case "native.start":
            return { accepted: true };
          case "workspace.status":
            assert.ok(closing);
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
            return {
              leaseId,
              sdkSessionId: sessionId,
              files: ["events.jsonl", "workspace.yaml"].map((name) => ({
                name,
                bytes: 1,
                sha256: createHash("sha256").update("x").digest("hex"),
              })),
            };
          case "native.exchange": {
            const { frame } = request;
            if (frame?.type === "close") {
              closing = true;
            }
            if (frame?.type === "open") {
              return { admitted: true, frame: { type: "ready", retainedState: true } };
            }
            if (frame?.type === "turn") {
              return {
                admitted: true,
                frame: { type: "continuationReady", turnId: frame.turnId },
              };
            }
            if (
              frame?.type === "continueSettledTurn" ||
              frame?.type === "toolResult" ||
              (!frame && pluginTurnId)
            ) {
              if (frame?.type === "continueSettledTurn") {
                if (resumeAutomation) {
                  assert.equal(frame.selection?.resumeAutomation, true);
                  assert.equal(frame.selection?.automationReply, undefined);
                  pluginTurnId = frame.turnId;
                  return {
                    admitted: true,
                    frame: {
                      type: "pluginLoad",
                      turnId: frame.turnId,
                      plugin: "research",
                      skill: "topics",
                      phase: "requested",
                    },
                  };
                }
                assert.equal(frame.selection?.automationReply, "decide");
              } else if (frame?.type === "toolResult") {
                replies.push(frame.text);
              }
              const turnId = frame?.turnId ?? pluginTurnId;
              pluginTurnId = undefined;
              assert.ok(turnId);
              const call = calls[step++];
              return {
                admitted: true,
                frame: call
                  ? { type: "tool", turnId, ...call }
                  : {
                      type: "complete",
                      turnId,
                      text: "Recovered.",
                      continuationReplyEventId: replyEventId,
                    },
              };
            }
            return { admitted: true, frame: null };
          }
          default:
            return undefined;
        }
      });
      subtest.after(() => broker.shutdown());
      const session = await broker.openNativeCopilot(
        scope,
        { type: "open", sessionId, model: "fixture", github, sparky: null },
        undefined,
        undefined,
        undefined,
        undefined,
        async () => ({ sdkSessionId: sessionId, leaseId }),
      );
      const result = session.send({
        authority: scope,
        turn: {
          model: "fixture",
          clientTurnId: randomUUID(),
          prompt: "Check for a useful update.",
          tools: ["notification_decision", "sessions_send", "research_topics"].map((name) => ({
            name,
            description: name,
            parameters: { type: "object" },
          })),
        },
        prepareContinuation(authority) {
          const { automationReply, ...finalization } = automationReplyFinalization(
            (replyScope) => (!resumeAutomation || replyScope === "recovery" ? phase : undefined),
            (event, code) => postRefusals.push(`${event.callId}:${code}`),
            resumeAutomation,
          );
          return {
            ...finalization,
            selection: {
              model: "fixture",
              github,
              automationReply,
              ...(resumeAutomation && { resumeAutomation: true }),
            },
            authority,
            onStart() {},
          };
        },
        onEvent() {},
        onPluginLoad(event) {
          loaded.push(event.plugin);
        },
        async onTool(event) {
          effects.push(event.callId);
          if (event.name === "notification_decision") {
            phase = quiet ? undefined : "post";
          } else if (event.name === "sessions_send") {
            phase = scenario === "unconfirmed" ? "post_unconfirmed" : undefined;
          }
          return { type: "reply", text: "Recorded." };
        },
        async commitJournal(_sealed, _text, continuation) {
          assert.ok(continuation);
          committed.push(continuation.replyEventId);
        },
      });
      if (scenario === "duplicate-id") {
        await assert.rejects(result, { code: "native_tool_duplicate" });
      } else if (scenario === "other-chat") {
        await assert.rejects(result, { reason: "invalid-request" });
      } else if (scenario === "unconfirmed") {
        await assert.rejects(result, (error: unknown) => {
          assert.deepEqual(nativeWorkerFailureCodes(error), {
            operation: "native.exchange",
            refusalReason: "invalid-request",
            source: "host-frame-validation",
            eventType: "complete",
            completeGuard: "notification-incomplete",
          });
          const issue = publicError(error);
          assert.equal(issue.code, "automation_notification_incomplete");
          assert.deepEqual(turnErrorIssue(issue, "stream", error), {
            phase: "tool",
            reason: "delivery_failed",
            toolName: "sessions_send",
            summary: "The Main post was not confirmed. Do not retry it.",
          });
          return true;
        });
        assert.match(replies[3] ?? "", /unconfirmed/i);
      } else {
        assert.deepEqual(await result, { type: "complete", text: "Recovered." });
      }
      assert.deepEqual(
        effects,
        resumeAutomation
          ? ["topic-update", "decision", "main-post", "linked-post"]
          : scenario === "post" || scenario === "unconfirmed"
            ? ["decision", "main-post"]
            : ["decision"],
      );
      if (scenario !== "duplicate-id") {
        assert.match(replies[resumeAutomation ? 2 : 1] ?? "", /already recorded/i);
      }
      if (resumeAutomation) {
        assert.deepEqual(loaded, ["research"]);
        assert.match(replies[4] ?? "", /No Main post remains due/u);
      }
      assert.deepEqual(
        committed,
        scenario === "post" || quiet || resumeAutomation ? [replyEventId] : [],
      );
      assert.deepEqual(
        postRefusals,
        quiet
          ? ["main-post:post_not_due", "repeat-post:post_not_due"]
          : resumeAutomation
            ? ["repeat-post:post_not_due", "padded-main-post:post_not_due"]
            : scenario === "post"
              ? ["repeat-post:post_not_due"]
              : scenario === "unconfirmed"
                ? ["repeat-post:post_outcome_unconfirmed"]
                : [],
      );
    });
  }
});

function invocation(memberId = "member-a") {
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
      signal: controller.signal,
      assertCurrent,
      revalidate: async () => assertCurrent(),
    } satisfies ScriptInvocation,
  };
}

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
  await assert.rejects(session.close(), /unconfirmed operation/u);
  assert.equal((await session.bindings.status()).settled, false);
  assert.ok(f.calls.some((call) => call.op === "workspace.close"));
});

test("uncertain network transport stays fenced until workspace settlement and healthy readiness", async (t) => {
  const f = fixture(async (request) => {
    if (request.op === "network.exchange") {
      throw new Error("Native transport EOF.");
    }
    if (request.op === "readiness.native") {
      return { error: "capacity" };
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  const openNative = () =>
    f.broker.openNativeCopilot(invocation().scope, {
      type: "open",
      sessionId: randomUUID(),
      model: "grogu-journal",
      github: null,
      sparky: null,
      historyOnly: true,
    });
  await assert.rejects(
    session.bindings.execute({ language: "node", path: "script.js" }),
    /unavailable/u,
  );
  assert.equal(f.calls.filter((call) => call.op === "workspace.status").length, 0);
  assert.equal(f.broker.availability().available, false);
  assert.equal(f.errors.length, 1);
  await f.broker.probeGuestReadiness(new AbortController().signal);
  await assert.rejects(openNative(), { code: "script_unavailable" });
  await session.close();
  await assert.rejects(openNative(), { code: "script_unavailable" });
  await f.broker.probeGuestReadiness(new AbortController().signal);
  await assert.rejects(openNative(), { reason: "capacity" });
  assert.equal(f.calls.at(-1)?.op, "readiness.native");
  assert.equal(f.broker.availability().available, true);
  assert.equal(f.calls.filter((call) => call.op === "workspace.execute").length, 1);
  assert.equal(f.calls.filter((call) => call.op === "network.exchange").length, 1);
});

test("owned jobs bind the network and revoke it before workspace close", async (t) => {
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
  await session.close();
  const revocation = f.calls.findIndex(
    (call) =>
      call.op === "network.exchange" && call.messages.some((message) => message.type === "revoked"),
  );
  const cancellation = f.calls.findIndex((call) => call.op === "workspace.close");
  assert.ok(revocation > binding && cancellation > revocation);
  assert.deepEqual(f.errors, []);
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

test("script staging retries an open after the guest settles its failed allocation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let opened = false;
  const f = fixture(async (request) => {
    if (request.op === "workspace.open" && !opened) {
      opened = true;
      return { error: "workspace-open-failed", workspaceOpenDiagnostic: "mount:refused" };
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

test("quiet script turns renew their scratch and report a lost workspace without replaying a write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let lost = false;
  const f = fixture(async (request) => {
    if (request.op === "workspace.open") {
      return { opened: true, scratchKeepalive: true };
    }
    if (request.op === "workspace.keepalive") {
      return { retained: true };
    }
    if (request.op === "workspace.write" && lost) {
      return { error: "workspace-missing" };
    }
    if (request.op === "workspace.close" && lost) {
      return { error: "not-found" };
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const session = f.broker.openSession(invocation().scope);
  await session.bindings.write({ path: "script.js", text: "1" });

  t.mock.timers.tick(60_000);
  await setImmediate();
  const open = f.calls.find((call) => call.op === "workspace.open");
  const keepalive = f.calls.find((call) => call.op === "workspace.keepalive");
  assert.ok(open && keepalive);
  assert.equal(keepalive.workspaceId, open.workspaceId);

  lost = true;
  await assert.rejects(
    session.bindings.write({ path: "script.js", text: "2" }),
    /This run's scratch workspace is gone/u,
  );
  await session.close();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.deepEqual(
    f.calls.map((call) => call.op),
    [
      "readiness",
      "workspace.open",
      "workspace.write",
      "workspace.keepalive",
      "workspace.write",
      "workspace.close",
    ],
  );
  lost = false;
  const next = f.broker.openSession(invocation().scope);
  assert.deepEqual(await next.bindings.write({ path: "script.js", text: "3" }), {
    writtenBytes: 1,
  });
  await next.close();
});

test("script admission does not send an open when the deadline elapses before dispatch", async (t) => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === 6_000 ? deadline.signal : timeout(ms),
  );
  const f = fixture(undefined, undefined, undefined, async (request) => {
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
  await f.broker.probeGuestReadiness(new AbortController().signal);
  assert.equal(f.broker.availability().available, false);
  await assert.rejects(f.broker.shutdown(), /did not settle/u);
});

test("retained resident scratch does not fail a new run or bypass capacity", async (t) => {
  let capacity = true;
  const { broker, calls, errors } = fixture(async (request) => {
    switch (request.op) {
      case "readiness.native":
        return { ready: true, residentAdmission: true };
      case "workspace.open":
        return capacity ? undefined : { error: "capacity" };
      case "workspace.close":
        return request.workspaceId ===
          calls.find((call) => call.op === "workspace.open")?.workspaceId
          ? { error: "workspace-scratch-retained" }
          : undefined;
      case "native.start":
        return { accepted: true };
      case "native.exchange": {
        const frame = request.frame;
        if (frame?.type === "open") {
          return { admitted: true, frame: { type: "ready" } };
        }
        if (frame?.type === "turn") {
          return { admitted: true, frame: { type: "complete", turnId: frame.turnId, text: "ok" } };
        }
        if (frame?.type === "park") {
          return { admitted: true, frame: { type: "parked", turnId: frame.turnId } };
        }
        return { admitted: true, frame: null };
      }
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  await broker.start();
  const authority = invocation().scope;
  const opening = {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github: { kind: "member-oauth", token: "gho_synthetic" },
    sparky: null,
  } as const;
  const resident = await broker.openNativeCopilot(authority, opening);
  await resident.send({
    authority,
    turn: { model: "fixture", prompt: "Synthetic request.", tools: [] },
    onEvent() {},
    onTool: async () => assert.fail("No tool was requested."),
  });
  assert.equal(await resident.holdResident?.(), true);
  const active = await broker.openNativeCopilot(invocation("member-b").scope, opening);
  assert.equal(calls.filter(({ op }) => op === "workspace.close").length, 0);
  const next = (scope: ScriptInvocation, mark?: Parameters<typeof broker.openNativeCopilot>[3]) =>
    broker.openNativeCopilot({ ...scope, backgroundRun: true }, opening, undefined, mark);
  const run = await next(invocation("member-c").scope);
  const opened = calls.flatMap((request) =>
    request.op === "workspace.open" ? [request.workspaceId] : [],
  );
  assert.equal(opened.length, 3);
  assert.equal(new Set(opened).size, 3);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof MemberWorkerFailure);
  assert.equal(errors[0].operation, "workspace.close");
  assert.equal(errors[0].reason, "workspace-scratch-retained");
  await run.close();

  capacity = false;
  const refused = Promise.withResolvers<void>();
  const waiting = invocation("member-d");
  const pending = next(waiting.scope, (mark) => {
    if (mark === "nativeWorkspaceCapacityRefused") {
      refused.resolve();
    }
  });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await refused.promise;
  waiting.controller.abort();
  await rejected;
  assert.equal(calls.filter(({ op }) => op === "native.start").length, 3);
  assert.equal(
    calls.filter((call) => call.op === "workspace.close" && call.workspaceId === opened[0]).length,
    1,
  );
  await active.close();
});

test("retained scratch fails its close without fencing another script workspace", async (t) => {
  const retained = new Set<string>();
  const f = fixture(async (request) => {
    if (request.op === "workspace.close" && retained.has(request.workspaceId)) {
      return { error: "workspace-scratch-retained" };
    }
    return undefined;
  });
  t.after(() => f.broker.shutdown());
  await f.broker.start();
  const first = f.broker.openSession(invocation().scope);
  await first.bindings.execute({ language: "bash", path: "prepared.sh" });
  const execution = f.calls.find((request) => request.op === "workspace.execute");
  assert.ok(execution?.op === "workspace.execute");
  retained.add(execution.workspaceId);

  await assert.rejects(first.close(), { reason: "workspace-scratch-retained" });
  const status = await first.bindings.status();
  assert.equal(status.executionSettled, true);
  assert.equal(status.settled, false);
  assert.equal(status.workspaceClosed, false);

  const second = f.broker.openSession(invocation().scope);
  await second.bindings.execute({ language: "bash", path: "prepared.sh" });
  assert.equal(f.calls.filter((request) => request.op === "workspace.execute").length, 2);
  await second.close();
});

test("an unconfirmed close retains the workspace without fencing another run", async (t) => {
  let stalled: string | undefined;
  const f = fixture(async (request) => {
    if (request.op === "workspace.close" && request.workspaceId === stalled) {
      return { error: "workspace-close-unconfirmed" };
    }
    return undefined;
  });
  t.after(() => {
    stalled = undefined;
    return f.broker.shutdown();
  });
  await f.broker.start();
  const first = f.broker.openSession(invocation().scope);
  await first.bindings.execute({ language: "bash", path: "prepared.sh" });
  const execution = f.calls.find((request) => request.op === "workspace.execute");
  assert.ok(execution?.op === "workspace.execute");
  stalled = execution.workspaceId;

  await assert.rejects(first.close(), { reason: "workspace-close-unconfirmed" });
  assert.equal((await first.bindings.status()).workspaceClosed, false);
  await assert.rejects(first.bindings.execute({ language: "bash", path: "prepared.sh" }));

  const second = f.broker.openSession(invocation("member-b").scope);
  await second.bindings.execute({ language: "bash", path: "prepared.sh" });
  assert.equal(f.calls.filter((request) => request.op === "workspace.execute").length, 2);
  await second.close();
  stalled = undefined;
  await first.close();
  assert.equal((await first.bindings.status()).workspaceClosed, true);
});

test("dispatch keeps serving other members while a refused job's workspace is still closing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stalled: string | undefined;
  const pendingReplies = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  let attempts = 0;
  const f = fixture(async (request) => {
    if (request.op === "workspace.execute" && !stalled) {
      stalled = request.workspaceId;
      return { error: "capacity" };
    }
    if (request.op === "workspace.close" && request.workspaceId === stalled) {
      const attempt = attempts++;
      pendingReplies[attempt]?.resolve();
      return attempt === 0
        ? { error: "workspace-close-unconfirmed" }
        : { closing: true, settled: false };
    }
    return undefined;
  });
  t.after(() => {
    stalled = undefined;
    return f.broker.shutdown();
  });
  await f.broker.start();
  const first = f.broker.openSession(invocation().scope);
  const refused = assert.rejects(first.bindings.execute({ language: "bash", path: "prepared.sh" }));
  for (const reply of pendingReplies) {
    await reply.promise;
    await setImmediate();
    t.mock.timers.tick(250);
  }
  await refused;
  assert.equal((await first.bindings.status()).workspaceClosed, false);
  const second = f.broker.openSession(invocation("member-b").scope);
  await second.bindings.execute({ language: "bash", path: "prepared.sh" });
  await second.close();
  stalled = undefined;
  await first.close();
  assert.equal((await first.bindings.status()).workspaceClosed, true);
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

test("an admitted turn waits out a brief worker not-ready and fails only a sustained one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { scope } = invocation();
  let refusals = 0;
  let lastTurnId = "";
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
          lastTurnId = request.frame.turnId;
          return { admitted: true, frame: null };
        }
        if (request.frame === null && lastTurnId && refusals > 0) {
          refusals--;
          throw new MemberWorkerFailure("not-ready", request.op);
        }
        return {
          admitted: true,
          frame:
            request.frame === null && lastTurnId
              ? { type: "complete", turnId: lastTurnId, text: "Done." }
              : null,
        };
      default:
        return undefined;
    }
  });
  t.after(() => broker.shutdown());
  const session = await broker.openNativeCopilot(scope, {
    type: "open",
    sessionId: randomUUID(),
    model: "fixture",
    github: null,
    sparky: null,
  });
  t.after(() => session.close());
  const settle = async <T>(pending: Promise<T>) => {
    const state = { done: false };
    const watched = pending.finally(() => {
      state.done = true;
    });
    watched.catch(() => {});
    while (!state.done) {
      await setImmediate();
      now += 250;
      t.mock.timers.tick(250);
    }
    return watched;
  };
  const send = () =>
    session.send({
      authority: scope,
      turn: { model: "fixture", prompt: "Answer briefly.", tools: [] },
      onEvent() {},
      onTool: async () => assert.fail("No tool was requested."),
    });

  refusals = 2;
  assert.deepEqual(await settle(send()), { type: "complete", text: "Done." });
  assert.equal(refusals, 0);

  refusals = Number.POSITIVE_INFINITY;
  const started = now;
  await assert.rejects(settle(send()), (error) => {
    assert.ok(error instanceof MemberWorkerFailure);
    assert.equal(error.reason, "not-ready");
    return true;
  });
  assert.ok(now - started >= 55_000, "Only a sustained outage fails the admitted turn.");
});
