// Guards for the Send latency path: a new chat must claim the warm worker. Worker-level guards
// for reasoning/context changes, eager base tools and claimed-turn spans live in
// grogu/member-runtime/send-path-invariants.test.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createProtectedScriptBroker, type ScriptInvocation } from "./member-scripts.js";
import { MemberWorkerFailure, type MemberWorkerControl } from "./member-worker-contract.js";
import { withThinking } from "./models.js";
import { createNativeProtectedTurns } from "./native-turn-runner.js";

const SPARKY = "qwen-synthetic";
const LUNA = "gpt-luna-synthetic";
const HAIKU = "claude-haiku-synthetic";
const delegated = { kind: "delegated-copilot", token: "github_pat_synthetic_only" } as const;

type Op = string;
function warmWorker(
  t: TestContext,
  options: {
    refuseWarmOpen?: () => boolean;
    holdOpen?: Promise<void>;
    clock?: { now: number; cost: Partial<Record<Op, number>> };
  } = {},
) {
  const ops: Op[] = [];
  const bootGeneration = randomUUID();
  const opens: { model: string; sparky: unknown }[] = [];
  const control: MemberWorkerControl = {
    async exchange(request, assertCurrent, _signal, onDispatch) {
      assertCurrent();
      onDispatch?.();
      const op =
        request.op === "native.exchange" ? `native.${request.frame?.type ?? "poll"}` : request.op;
      ops.push(op);
      if (options.clock) {
        options.clock.now += options.clock.cost[op] ?? 0;
      }
      let result: object;
      switch (request.op) {
        case "readiness.native":
          result = { ready: true, bootGeneration, warmAdmission: true, memoryAdmission: true };
          break;
        case "readiness.nativeJournal":
          result = { ready: true, bootGeneration, journalRouting: true };
          break;
        case "workspace.open":
          if (request.priority === "warm" && options.refuseWarmOpen?.()) {
            throw new MemberWorkerFailure("capacity", request.op);
          }
          result = {
            opened: true,
            ...(request.journalBytes !== undefined && {
              scratchBytes: 256 * 1024 ** 2,
              journalLimitBytes: 210 * 1024 ** 2,
            }),
          };
          break;
        case "native.start":
          result = { accepted: true };
          break;
        case "native.claim":
          result = { claimed: true };
          break;
        case "native.exchange":
          if (request.frame?.type === "open") {
            opens.push({ model: request.frame.model, sparky: request.frame.sparky });
            await options.holdOpen;
          }
          result = {
            admitted: true,
            frame:
              request.frame?.type === "open"
                ? { type: "ready", prepareSdk: true, retainedState: true }
                : null,
          };
          break;
        case "workspace.status":
          result = {
            state: "running",
            settled: false,
            executionSettled: false,
            workspaceClosed: false,
            exitCode: null,
            textBytes: 0,
            textTruncated: false,
          };
          break;
        case "workspace.close":
          result = { closing: true, settled: true };
          break;
        default:
          assert.fail(`Unexpected worker operation: ${request.op}`);
      }
      return {
        version: request.version,
        requestId: request.requestId,
        op: request.op,
        ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
        ...("jobId" in request ? { jobId: request.jobId } : {}),
        ...result,
      };
    },
  };
  const broker = createProtectedScriptBroker({ enabled: true, control, onCleanupError: () => {} });
  const turns = createNativeProtectedTurns({
    config: {
      models: { providers: { sparky: { baseUrl: "https://sparky.invalid/v1", models: [] } } },
    },
    workspaceDir: "/nonexistent",
    agentDir: "/nonexistent",
    models: [
      withThinking({ provider: "github-copilot", id: LUNA, label: "Luna" }),
      withThinking({ provider: "github-copilot", id: HAIKU, label: "Haiku" }),
      withThinking({ provider: "sparky", id: SPARKY, label: "Sparky" }),
    ],
    resolveSparkyKey: async () => "synthetic-sparky-key",
    scripts: broker,
  });
  t.after(() => broker.shutdown());
  return { broker, turns, ops, opens };
}

function member(memberId = "member-a") {
  return {
    memberId,
    sessionId: randomUUID(),
    runId: randomUUID(),
    signal: new AbortController().signal,
    assertCurrent: () => {},
    revalidate: async () => {},
  } satisfies ScriptInvocation;
}

const settle = async () => {
  for (let index = 0; index < 20; index++) {
    await setImmediate();
  }
};

// Mirrors http.ts chatWarmBinding: [sessionHash, accountId, grantId].
const bindingFor = (accountId: string | null, grantId?: string) =>
  JSON.stringify(["session-hash", accountId, grantId]);
const sharedCopilotPrime = bindingFor("owner-copilot-delegation:owner", "owner-shared-chat");
const sendBinding = (provider: "sparky" | "github-copilot") =>
  provider === "sparky"
    ? bindingFor(null)
    : bindingFor("owner-copilot-delegation:owner", "owner-shared-chat");
const sendModel = (provider: "sparky" | "github-copilot", id: string) =>
  provider === "sparky" ? `sparky/${id}` : id;

for (const prime of [
  {
    name: "shared Copilot default",
    binding: sharedCopilotPrime,
    provider: "github-copilot",
    id: LUNA,
  },
  { name: "Sparky default", binding: bindingFor(null), provider: "sparky", id: SPARKY },
] as const) {
  test(`a new chat claims the warm worker for Luna, Haiku and Sparky after a ${prime.name} prime`, async (t) => {
    const { broker, turns, opens } = warmWorker(t);
    const scope = member();
    turns.requestNativeChatWarm(
      scope,
      prime.binding,
      prime.id,
      delegated,
      undefined,
      prime.provider,
    );
    await settle();
    // The warm worker opens on a Copilot model and always carries the Sparky route.
    assert.deepEqual(opens[0], { model: LUNA, sparky: { model: SPARKY } });
    for (const [provider, id] of [
      ["github-copilot", LUNA],
      ["github-copilot", HAIKU],
      ["sparky", SPARKY],
    ] as const) {
      const claim = await broker.takeReadyHot(
        scope,
        sendBinding(provider),
        sendModel(provider, id),
        delegated,
      );
      assert.equal(claim.outcome, "ready", `${provider}/${id}: ${JSON.stringify(claim)}`);
      assert.equal(await claim.session.claim(scope), true);
      await claim.session.close();
      await settle();
    }
  });
}

test("a claimed warm worker refills at once, and a capacity-refused refill retries", async (t) => {
  let refuse = false;
  const { broker, turns, ops } = warmWorker(t, { refuseWarmOpen: () => refuse });
  const scope = member();
  turns.requestNativeChatWarm(
    { ...scope, warmOrigin: "startup" },
    bindingFor(null),
    SPARKY,
    delegated,
    undefined,
    "sparky",
  );
  await settle();
  const starts = () => ops.filter((op) => op === "native.start").length;
  const origins: string[] = [];
  const take = (model: string) =>
    broker.takeReadyHot(
      scope,
      bindingFor(null),
      model,
      delegated,
      undefined,
      undefined,
      undefined,
      undefined,
      (origin) => origins.push(origin),
    );
  assert.equal(starts(), 1);

  const first = await take(`sparky/${SPARKY}`);
  assert.equal(first.outcome, "ready");
  assert.equal(await first.session.claim(scope), true);
  await settle();
  assert.equal(starts(), 2, "the refill starts as soon as the worker is claimed");

  const second = await take(LUNA);
  assert.equal(second.outcome, "ready");
  refuse = true;
  assert.equal(await second.session.claim(scope), true);
  await settle();
  assert.partialDeepStrictEqual(await take(LUNA), {
    outcome: "no-lease",
    reason: "capacity",
  });
  // Closing a claimed worker frees capacity, and the deferred refill retries without a hint.
  refuse = false;
  await second.session.close();
  await settle();
  const retried = await take(HAIKU);
  assert.equal(retried.outcome, "ready", JSON.stringify(retried));
  assert.deepEqual(origins, ["startup", "after-claim", "after-claim", "after-claim"]);
  await first.session.close();
});

test("a Send during warm-up joins that worker and never starts a second cold one", async (t) => {
  const holdOpen = Promise.withResolvers<void>();
  const { broker, turns, ops } = warmWorker(t, { holdOpen: holdOpen.promise });
  const scope = member();
  turns.requestNativeChatWarm(
    { ...scope, warmOrigin: "startup" },
    sharedCopilotPrime,
    LUNA,
    delegated,
    undefined,
    "github-copilot",
  );
  await settle();
  assert.equal(ops.filter((op) => op === "native.open").length, 1);
  let observedHintAt: number | undefined;
  const pending = broker.takeReadyHot(
    scope,
    bindingFor(null),
    `sparky/${SPARKY}`,
    delegated,
    undefined,
    undefined,
    undefined,
    undefined,
    (_, hintAt) => {
      observedHintAt = hintAt;
    },
  );
  await settle();
  const warmHintAt = performance.now();
  turns.requestNativeChatWarm(
    { ...scope, warmOrigin: "app-hint", warmHintAt },
    sharedCopilotPrime,
    LUNA,
    delegated,
    undefined,
    "github-copilot",
  );
  holdOpen.resolve();
  const claim = await pending;
  assert.equal(claim.outcome, "ready", JSON.stringify(claim));
  assert.equal(observedHintAt, warmHintAt);
  assert.equal(ops.filter((op) => op === "native.start").length, 1);
  assert.equal(ops.filter((op) => op === "native.open").length, 1);
  await claim.session.close();
});

test("warm-up does not depend on the Send's model or provider", async (t) => {
  for (const [provider, id] of [
    ["github-copilot", HAIKU],
    ["sparky", SPARKY],
    ["github-copilot", LUNA],
  ] as const) {
    const { broker, turns } = warmWorker(t);
    const scope = member();
    turns.requestNativeChatWarm(
      scope,
      bindingFor("member-oauth:a"),
      LUNA,
      delegated,
      undefined,
      "github-copilot",
    );
    await settle();
    const claim = await broker.takeReadyHot(
      scope,
      sendBinding(provider),
      sendModel(provider, id),
      delegated,
    );
    assert.equal(claim.outcome, "ready", `${provider}/${id}`);
    await claim.session.close();
  }
});

test("a warm worker is claimable for any model the member can use", async (t) => {
  const own = { kind: "member-oauth", token: "gho_member_synthetic" } as const;
  const { broker, turns } = warmWorker(t);
  const scope = member();
  // Warm on Sparky with the member's own GitHub connection, as Alcove's Main guess does.
  turns.requestNativeChatWarm(
    scope,
    bindingFor("github-copilot:member"),
    SPARKY,
    own,
    undefined,
    "sparky",
  );
  await settle();
  // Send Haiku through the shared Copilot grant: another binding and another credential.
  // The turn frame installs the Send's credential in the claimed worker.
  const claim = await broker.takeReadyHot(scope, sharedCopilotPrime, HAIKU, delegated);
  assert.equal(claim.outcome, "ready", JSON.stringify(claim));
  assert.equal(await claim.session.claim(scope), true);
  await claim.session.close();
  await settle();

  // A Sparky Send claims a worker warmed on Copilot through the shared grant, then sends with the
  // member's own GitHub connection: inference uses the Sparky key, not the warm credential.
  const sparkyMember = member("member-sparky");
  turns.requestNativeChatWarm(
    sparkyMember,
    sharedCopilotPrime,
    HAIKU,
    delegated,
    undefined,
    "github-copilot",
  );
  await settle();
  const sparkyClaim = await broker.takeReadyHot(
    sparkyMember,
    bindingFor(null),
    `sparky/${SPARKY}`,
    own,
  );
  assert.equal(sparkyClaim.outcome, "ready", JSON.stringify(sparkyClaim));
  assert.equal(await sparkyClaim.session.claim(sparkyMember), true);
  await sparkyClaim.session.close();
});

test("a second warm-up for another model keeps the warm worker it could claim", async (t) => {
  const own = { kind: "member-oauth", token: "gho_member_synthetic" } as const;
  const { broker, turns, ops } = warmWorker(t);
  const scope = member();
  // Reopened Main warms on open, then again once the chat read settles the composer's model.
  turns.requestNativeChatWarm(scope, bindingFor(null), SPARKY, own, undefined, "sparky");
  await settle();
  turns.requestNativeChatWarm(
    scope,
    sharedCopilotPrime,
    HAIKU,
    delegated,
    undefined,
    "github-copilot",
  );
  await settle();
  assert.equal(ops.filter((op) => op === "workspace.open").length, 1);
  assert.equal(ops.filter((op) => op === "workspace.close").length, 0);
  const claim = await broker.takeReadyHot(scope, sharedCopilotPrime, HAIKU, delegated);
  assert.equal(claim.outcome, "ready", JSON.stringify(claim));
  assert.equal(await claim.session.claim(scope), true);
  await claim.session.close();
});

test("every cold path names its reason, never a bare no-lease", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let refuse = false;
  const { broker, turns } = warmWorker(t, { refuseWarmOpen: () => refuse });
  const take = (scope: ScriptInvocation) =>
    broker.takeReadyHot(scope, bindingFor(null), `sparky/${SPARKY}`, delegated);
  const warm = (scope: ScriptInvocation) =>
    turns.requestNativeChatWarm(scope, bindingFor(null), SPARKY, delegated, undefined, "sparky");

  const notRequested = member("member-not-requested");
  assert.deepEqual(await take(notRequested), { outcome: "no-lease", reason: "not-requested" });

  const capacity = member("member-capacity");
  refuse = true;
  warm(capacity);
  await settle();
  assert.partialDeepStrictEqual(await take(capacity), { outcome: "no-lease", reason: "capacity" });
  refuse = false;

  const expired = member("member-expired");
  warm(expired);
  await settle();
  t.mock.timers.tick(11 * 60_000);
  await settle();
  assert.deepEqual(await take(expired), { outcome: "no-lease", reason: "expired" });
});

test("the claimed path reaches the provider request within its budget", async (t) => {
  // Each worker exchange costs its measured production p50; the claim must skip all startup.
  const clock = {
    now: 0,
    cost: { "workspace.open": 900, "native.start": 400, "native.open": 2_500, "native.claim": 15 },
  };
  t.mock.method(performance, "now", () => clock.now);
  const { broker, turns, ops } = warmWorker(t, { clock });
  const scope = member();
  turns.requestNativeChatWarm(
    scope,
    sharedCopilotPrime,
    LUNA,
    delegated,
    undefined,
    "github-copilot",
  );
  await settle();
  const before = ops.length;
  const sendAt = clock.now;
  const claim = await broker.takeReadyHot(scope, bindingFor(null), `sparky/${SPARKY}`, delegated);
  assert.equal(claim.outcome, "ready");
  assert.equal(await claim.session.claim(scope), true);
  const claimedOps = ops.slice(before, ops.indexOf("native.claim", before) + 1);
  assert.deepEqual(claimedOps, ["native.claim"]);
  assert.ok(clock.now - sendAt <= 50, `Send→provider-request ${clock.now - sendAt} ms`);
  await claim.session.close();
});
