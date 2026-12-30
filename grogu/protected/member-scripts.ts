import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { performance } from "node:perf_hooks";
import timers, { setImmediate as yieldControl, setTimeout as pause } from "node:timers/promises";
import { Type, type Static, type TObject, type TProperties } from "typebox";
import type { ProtectedWorkerStartFailure } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { sleepWithAbort } from "../../packages/retry/src/index.js";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { LruCache } from "../../src/infra/lru-cache.js";
import { ProtectedError } from "./errors.js";
import { createMemberNetworkChannel } from "./member-network/channel.js";
import type { NetworkRevocation } from "./member-network/contract.js";
import { NetworkFailure } from "./member-network/io.js";
import { createMemberNetworkPolicy } from "./member-network/policy.js";
import {
  isScriptExecute,
  isScriptOutput,
  isTemporaryRead,
  isTemporaryWrite,
  SCRIPT_WORKSPACE_BUSY,
  type ScriptBindings,
  type ScriptStatus,
  type ScriptText,
} from "./member-worker-acceptance-scratch.js";
import {
  MEMBER_WORKER_VERSION as version,
  MEMBER_WORKER_CHUNK_BYTES as chunkBytes,
  MEMBER_WORKER_ORCHESTRATION_PROOF_MS,
  NATIVE_FRESH_WARM_BUDGET_MS,
  MEMBER_WORKER_TEXT_BYTES as maxTextBytes,
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerAdmissionFailure,
  MemberWorkerRetirementError,
  nativeWorkerStartFailure,
  workerStartupOperation,
  decodeMemberWorkerChunk,
  memberWorkerScratchBytes,
  parseMemberWorkerResponse,
  readFields,
  statusFields,
  type MemberWorkerControl,
  type MemberWorkerExchangeReporting,
  type MemberWorkerWarmControl,
  type MemberWorkerRequest,
  type NativeChatWorkspace,
  type WorkspaceRequest,
} from "./member-worker-contract.js";
import { isLegacyMemberWorkerControlRefusal } from "./member-worker-control.js";
import {
  isNativeWarmPreparationSuperseded,
  isRevokedNativeWarmAuthority,
  NativeJournalOpenFailure,
  NativeSdkCacheMiss,
  NativeWarmPreparationSuperseded,
  openMemberWorkerNativeSession,
  retryNativeWorkerCapacity,
  type NativeExchangeFailureObserver,
  type NativeSession,
} from "./member-worker-native-session.js";
import type { NativeWarmOrigin, NativeWarmRetirement } from "./native-warm-marks.js";
import type { NativeWorkerTiming } from "./telemetry-contract.js";
import {
  nativeWorkerPhaseTimings,
  type ProtectedTurnMark,
  type ProtectedTurnTimer,
} from "./turn-timing.js";

export type ScriptInvocation = {
  memberId: string;
  sessionId: string;
  runId: string;
  networkless?: true;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};
type Job = {
  request: Extract<WorkspaceRequest, { op: "workspace.execute" | "workspace.executeLocal" }>;
  scope: Scope;
  status: ScriptStatus;
  startedAt?: number;
  refreshing?: Promise<ScriptStatus>;
  receipt?: ScriptStatus;
  nativeSettlement?: ReturnType<typeof Promise.withResolvers<ScriptStatus>>;
  network?: ReturnType<typeof createMemberNetworkChannel>;
  networkControl?: AbortController;
  pump?: Promise<void>;
  networkClosing?: Promise<void>;
};

class UnconfirmedWorkspaceClosePending extends ProtectedError {}

function isUnconfirmedWorkspaceClose(error: unknown): boolean {
  return (
    error instanceof MemberWorkerFailure &&
    error.operation === "workspace.close" &&
    error.reason === "workspace-close-unconfirmed"
  );
}

function isScopedCloseFailure(error: unknown): boolean {
  return error instanceof UnconfirmedWorkspaceClosePending || isUnconfirmedWorkspaceClose(error);
}

type Scope = {
  invocation: ScriptInvocation;
  workspaceId: string;
  memberKey: string;
  native?: true;
  bootGeneration?: string;
  retiredBoot?: true;
  memoryAdmission?: true;
  warm?: string;
  exactWarm?: true;
  journalScratch?: {
    bytes: number;
    fork?: true;
    note?: ProtectedTurnTimer["note"];
  };
  backgroundRun?: true;
  /** Set while openNativeWorkspace waits; it reports the wait instead of each refusal. */
  quietWorkspaceRefusals?: true;
  warmPrepared?: true;
  nativeResidentIdle?: true;
  opened: boolean;
  opening?: Promise<void>;
  warmOpenNotReady?: true;
  closed: boolean;
  closing?: Promise<void>;
  closeUnconfirmed?: true;
  closeRetry?: ReturnType<typeof setTimeout>;
  scratchRenewal?: ReturnType<typeof setTimeout>;
  scratchKeepalive?: true;
  busy: boolean;
  lifetime: AbortController;
  operations: Set<Promise<unknown>>;
  releaseChatWorkspace?: () => Promise<void>;
  job?: Job;
  removeAbort: () => void;
};

type NativeOpenTurn = { turn: ReturnType<typeof Promise.withResolvers<void>>; background: boolean };

const nativeWorkspaceOpenFailedRetryMs = 15_000;

const emptyStatus = (state: ScriptStatus["state"], settled = false): ScriptStatus => ({
  state,
  settled,
  executionSettled: settled,
  workspaceClosed: false,
  exitCode: null,
  textBytes: 0,
  textTruncated: false,
});
type NativeInvocation = Pick<
  ScriptInvocation,
  "memberId" | "sessionId" | "signal" | "assertCurrent" | "revalidate"
> & {
  streamAuthority?: Parameters<
    typeof openMemberWorkerNativeSession
  >[0]["authority"]["streamAuthority"];
  firstChatId?: string;
  exactChat?: true;
  warmOrigin?: NativeWarmOrigin;
  journalFork?: true;
  warmAlternate?: Parameters<typeof openMemberWorkerNativeSession>[0]["warmAlternate"];
  chatWorkspace?: NativeChatWorkspace;
  prepareChatWorkspace?: (signal: AbortSignal) => Promise<{
    workspace: NativeChatWorkspace;
    release?: () => Promise<void>;
  }>;
  // Automation and Research turns yield worker control to user turns and warm-ups.
  backgroundRun?: true;
};
type NativeOpening = Parameters<typeof openMemberWorkerNativeSession>[0]["opening"];
type NativeJournalOptions = NonNullable<
  Parameters<typeof openMemberWorkerNativeSession>[0]["journal"]
>;
type NativeJournalFence = { bootGeneration: string; workspaceId: string; jobId: string };
type PrepareNativeJournal = (
  worker: NativeJournalFence,
  readWorkerFence: () => NativeJournalFence,
) => Promise<
  Omit<NativeJournalOptions, "jobId"> & {
    sdkSessionId?: string;
    lease?: import("./sdk-journal-snapshot.js").SdkJournalLease;
  }
>;
type WarmNativeJournal =
  | { generation: null }
  | {
      generation: string;
      withRestore<T>(
        open: (prepareJournal: PrepareNativeJournal) => Promise<T>,
        signal: AbortSignal,
      ): Promise<T>;
    };
type HotMissReason =
  | "host-busy"
  | "unavailable"
  | "capacity"
  | "not-ready"
  | "start-failed"
  | "after-claim"
  | "expired"
  | "revoked"
  | "replaced"
  | "workspace-lost"
  | "not-requested";
type HotMismatch = "other-chat" | "journal-generation" | "binding" | "github" | "trace" | "model";
type HotKeyParts = {
  binding?: string;
  github: NativeOpening["github"];
  traceSdk?: true;
  journalGeneration?: string;
};
type WarmSetupNote = Parameters<ProtectedTurnTimer["note"]>;
// Queued replacements expire; recorded lease outcomes do not, so every cold Send has a reason.
const HOT_MISS_MS = 30_000;
const HOT_STATUS_MS = 5_000;
// Keep two probe intervals between host expiry and the relay's native idle limit.
const NATIVE_WORKSPACE_IDLE_MS = 600_000;
const HOT_LEASE_MS = NATIVE_WORKSPACE_IDLE_MS - 2 * HOT_STATUS_MS;
const DRAFT_RENEW_MS = NATIVE_WORKSPACE_IDLE_MS - 120_000;
const DRAFT_RETRY_BACKOFF_MS = 60_000;
const HOT_MISS_LIMIT = 64;
type HotLease = {
  key: string;
  origin?: NativeWarmOrigin;
  hintAt?: number;
  keyParts: HotKeyParts;
  sparkyModel?: string;
  sparkyOnly: boolean;
  waitingClaims: number;
  startedAt: number;
  sdkOpenStartedAt?: number;
  sdkOpenEndedAt?: number;
  prime?: true | "idle" | "startup";
  journalGeneration?: string;
  firstChat?: { id: string; taken?: true };
  chatWorkspaceId?: string;
  accountCurrent(): boolean;
  observeActivity(): void;
  renew(): Promise<void> | undefined;
  refill(origin?: NativeWarmOrigin): void;
  retire(
    reason: NativeWarmRetirement["reason"],
    cancelPreparation?: boolean,
    replacementOrigin?: NativeWarmOrigin,
  ): void;
  session?: NativeSession;
  setupNotes?: WarmSetupNote[];
  setupPhases?: NativeWorkerTiming;
  workerFailure?: ProtectedWorkerStartFailure;
};

function hotKeyParts(
  binding: string,
  github: NativeOpening["github"],
  traceSdk?: true,
  journalGeneration?: string,
): HotKeyParts {
  // An untraced worker serves any model, provider or grant of its member; the Send's own admission
  // checks the grant. See "a warm worker is claimable for any model".
  return { binding: traceSdk ? binding : undefined, github, traceSdk, journalGeneration };
}
// A Copilot turn installs its own credential. Sparky inference uses the Sparky key and its Luna
// fallback installs its own credential, so the warm credential only backs GitHub search.
function hotClaimParts(lease: HotKeyParts, send: HotKeyParts): HotKeyParts {
  return lease.github !== null && send.github !== null ? { ...send, github: lease.github } : send;
}
function hotLeaseKey({ binding, github, traceSdk, journalGeneration }: HotKeyParts) {
  return createHash("sha256")
    .update(JSON.stringify([binding, github, traceSdk, journalGeneration]))
    .digest("hex");
}
function hotMismatch(lease: HotKeyParts, send: HotKeyParts): HotMismatch {
  if (lease.journalGeneration !== send.journalGeneration) {
    return "journal-generation";
  }
  if (lease.binding !== send.binding) {
    return "binding";
  }
  if (lease.traceSdk !== send.traceSdk) {
    return "trace";
  }
  return JSON.stringify(lease.github) === JSON.stringify(send.github) ? "model" : "github";
}

// The draft spare has no chat yet. An existing chat owns its slot across journal commits.
const hotSlot = (memberId: string, chatId?: string) =>
  createHash("sha256")
    .update(JSON.stringify([memberId, chatId]))
    .digest("hex");
function invalid(): never {
  throw new ProtectedError(422, "script_invalid", "Invalid temporary script request.");
}
function unavailable(): never {
  throw new ProtectedError(
    503,
    "script_unavailable",
    "The isolated script worker is unavailable. No script ran on the host.",
  );
}
function conflict(message: string): never {
  throw new ProtectedError(409, "script_busy", message);
}

type FencePhase =
  | "prepare"
  | "workspace-open"
  | "job-watch"
  | "network-pump"
  | "job-dispatch"
  | "workspace-close";

export function createProtectedScriptBroker(options: {
  control?: MemberWorkerControl;
  enabled?: boolean;
  /** Cleanup failures stay visible and retain custody. The listener records these failures. */
  onCleanupError: (error: unknown) => void;
  onWarmRetired?: (event: NativeWarmRetirement) => void;
  onNativeExchangeFailed?: (
    ...args: [
      ...Parameters<NativeExchangeFailureObserver>,
      origin?: NativeWarmOrigin,
      preparation?: NativeWorkerTiming,
    ]
  ) => void;
  onWorkerMemoryTelemetry?: (samples: unknown) => void;
  onFence?: (phase: FencePhase, error: unknown) => void;
}) {
  const scopes = new Set<Scope>();
  const pendingNativeOpens: NativeOpenTurn[] = [];
  const memberKeySecret = randomBytes(32);
  const hotLeases = new Map<string, HotLease>();
  const pendingFirstChatIds = new Map<string, string>();
  // Last lease outcome per slot; a Send for another binding sees the slot as replaced.
  const hotMisses = new LruCache<{
    key: string;
    reason: HotMissReason;
    origin?: NativeWarmOrigin;
    hintAt?: number;
    workerFailure?: ProtectedWorkerStartFailure;
  }>(HOT_MISS_LIMIT);
  const deferredHot = new Map<
    string,
    {
      key: string;
      start(): void;
      expires?: number;
      waiting?: {
        reason: "capacity" | "not-ready";
        epoch: number;
        draftRetryEpoch?: number;
      };
    }
  >();
  const warming = new Map<string, Promise<void>>();
  let capacityRelease: { epoch: number; failedWarmSlot?: string } = { epoch: 0 };
  let previousDistinctReleaseEpoch = 0;
  let lastUsableReleaseEpoch = 0;
  let draftRetryEpoch = 0;
  let draftRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const capacityEpochFor = (slot: string, reason: "capacity" | "not-ready") =>
    reason !== "capacity"
      ? lastUsableReleaseEpoch
      : capacityRelease.failedWarmSlot === slot
        ? previousDistinctReleaseEpoch
        : capacityRelease.epoch;
  let warmReadinessFailure: MemberWorkerConnectionLost | MemberWorkerFailure | undefined;
  let foregroundNativeOpens = 0;
  // User Sends waiting on a warm-up, by warm slot. That warm-up's control exchanges then run
  // in the foreground lane, so the Send never waits behind other background work.
  const joinedWarmups = new Map<string, number>();
  function warmControl(
    id: string,
    warmup: boolean,
    noteControlWait?: (milliseconds: number) => void,
  ): MemberWorkerWarmControl {
    return {
      id,
      get background() {
        return warmup && !joinedWarmups.has(id);
      },
      ...(noteControlWait && { noteControlWait }),
    };
  }
  const reprioritizeControl = () => options.control?.reprioritize?.(warming.size);
  function joinWarmup(slot: string) {
    joinedWarmups.set(slot, (joinedWarmups.get(slot) ?? 0) + 1);
    reprioritizeControl();
    return () => {
      const remaining = (joinedWarmups.get(slot) ?? 1) - 1;
      if (remaining) {
        joinedWarmups.set(slot, remaining);
      } else {
        joinedWarmups.delete(slot);
      }
    };
  }
  function hasWarmScope(slot: string) {
    return [...scopes].some((scope) => scope.warm === slot);
  }
  function scheduleDraftRetry() {
    if (
      draftRetryTimer ||
      closed ||
      ![...deferredHot.values()].some((hint) => hint.waiting?.draftRetryEpoch !== undefined)
    ) {
      return;
    }
    draftRetryTimer = setTimeout(() => {
      draftRetryTimer = undefined;
      draftRetryEpoch++;
      drainDeferredHot();
      scheduleDraftRetry();
    }, DRAFT_RETRY_BACKOFF_MS).unref();
  }
  function drainDeferredHot() {
    if (closed || failure || foregroundNativeOpens || testAdmission) {
      return;
    }
    const now = performance.now();
    for (const slot of deferredHot.keys()) {
      const hint = deferredHot.get(slot);
      if (!hint || (hint.expires !== undefined && now >= hint.expires)) {
        deferredHot.delete(slot);
      } else if (
        (!hint.waiting ||
          hint.waiting.epoch < capacityEpochFor(slot, hint.waiting.reason) ||
          (hint.waiting.draftRetryEpoch !== undefined &&
            hint.waiting.draftRetryEpoch < draftRetryEpoch)) &&
        !warming.has(slot) &&
        !hasWarmScope(slot)
      ) {
        deferredHot.delete(slot);
        hint.start();
      }
    }
  }
  const pending: Job[] = [];
  const active = new Set<Job>();
  const revokedTurns = new Set<string>();
  const networkPolicy = createMemberNetworkPolicy();
  let closed = false;
  let ready = false;
  let scriptsReady = false;
  let dispatching = false;
  let failure: { error: unknown; workspace: boolean } | undefined;
  let testAdmission: object | undefined;
  let networklessReady = false;

  function fenceBroker(phase: FencePhase, error: unknown) {
    failure = { error, workspace: phase !== "prepare" };
    options.onFence?.(phase, error);
  }

  async function probeGuestReadiness(
    assertCurrent: () => void,
    signal: AbortSignal,
    healthProbe = false,
  ) {
    const operation = { version, requestId: randomUUID(), op: "readiness" } as const;
    if (!options.control || closed) {
      unavailable();
    }
    assertCurrent();
    const includeMemoryTelemetry = healthProbe && options.onWorkerMemoryTelemetry;
    let reply = await options.control.exchange(
      includeMemoryTelemetry ? { ...operation, includeMemoryTelemetry: true } : operation,
      assertCurrent,
      signal,
      undefined,
      healthProbe ? { healthProbe: true } : undefined,
    );
    if (includeMemoryTelemetry && isLegacyMemberWorkerControlRefusal(reply)) {
      reply = await options.control.exchange(operation, assertCurrent, signal, undefined, {
        healthProbe: true,
      });
    }
    assertCurrent();
    signal.throwIfAborted();
    const { memoryTelemetry } = parseMemberWorkerResponse(
      operation,
      includeMemoryTelemetry
        ? { ready: Type.Literal(true), memoryTelemetry: Type.Optional(Type.Unknown()) }
        : { ready: Type.Literal(true), memoryTelemetry: Type.Optional(Type.Never()) },
      reply,
    );
    if (memoryTelemetry !== undefined) {
      options.onWorkerMemoryTelemetry?.(memoryTelemetry);
    }
  }

  async function waitForWorkerReadiness<T>(
    probe: (signal: AbortSignal) => Promise<T>,
    assertCurrent: () => void,
    signal?: AbortSignal,
    recoveringWarmConnection = false,
  ) {
    const boot = new AbortController();
    let lastRefusal: MemberWorkerFailure | undefined;
    const deadline = setTimeout(
      () => boot.abort(lastRefusal ?? new MemberWorkerFailure("not-ready")),
      120_000,
    );
    const readinessSignal = signal ? AbortSignal.any([signal, boot.signal]) : boot.signal;
    try {
      // Only this read-only probe retries a disconnected worker during warm recovery.
      // An uncertain workspace or Job request is never replayed.
      for (;;) {
        readinessSignal.throwIfAborted();
        try {
          return await probe(readinessSignal);
        } catch (error) {
          if (
            !(error instanceof MemberWorkerFailure && error.reason === "not-ready") &&
            !(recoveringWarmConnection && error instanceof MemberWorkerConnectionLost)
          ) {
            throw error;
          }
          if (error instanceof MemberWorkerFailure) {
            lastRefusal = error;
          }
          await timers.setTimeout(250, undefined, { signal: readinessSignal });
          assertCurrent();
        }
      }
    } catch (error) {
      readinessSignal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  async function exchange(
    operation: MemberWorkerRequest,
    assertCurrent: () => void,
    signal?: AbortSignal,
    onDispatch?: () => void,
    warmLease?: MemberWorkerWarmControl | { backgroundRun: true },
    reporting?: MemberWorkerExchangeReporting,
  ) {
    if (!options.control) {
      unavailable();
    }
    try {
      return await options.control.exchange(
        operation,
        assertCurrent,
        signal,
        onDispatch,
        warmLease,
        reporting,
      );
    } catch (error) {
      if (
        warmLease &&
        "id" in warmLease &&
        operation.op !== "native.claim" &&
        operation.op !== "workspace.status" &&
        error instanceof MemberWorkerConnectionLost
      ) {
        warmReadinessFailure = error;
      }
      throw error;
    }
  }

  async function prepare(
    assertCurrent: () => void,
    preparation?: { signal: AbortSignal; refreshReadiness: true },
  ) {
    assertCurrent();
    if (closed || !options.control || failure) {
      unavailable();
    }
    if (scriptsReady && !preparation?.refreshReadiness) {
      return;
    }
    try {
      if (!ready || preparation?.refreshReadiness) {
        await waitForWorkerReadiness(
          (signal) => probeGuestReadiness(assertCurrent, signal),
          assertCurrent,
          preparation?.signal,
        );
        ready = true;
      }
      assertCurrent();
      scriptsReady = true;
    } catch (error) {
      fenceBroker("prepare", error);
      throw error;
    }
  }

  async function request<T extends TProperties>(
    operation: MemberWorkerRequest,
    fields: T,
    assertCurrent: () => void,
    signal?: AbortSignal,
    onDispatch?: () => void,
    lane?: string | { backgroundRun: true },
    reporting?: MemberWorkerExchangeReporting,
  ): Promise<Static<TObject<T>>> {
    assertCurrent();
    const value = await exchange(
      operation,
      assertCurrent,
      signal,
      onDispatch,
      typeof lane === "string" ? warmControl(lane, true) : lane,
      reporting,
    );
    assertCurrent();
    return parseMemberWorkerResponse(operation, fields, value);
  }

  function nativeReadiness(assertCurrent: () => void, signal: AbortSignal, warm?: string) {
    return request(
      {
        version,
        requestId: randomUUID(),
        op: "readiness.native",
        includeBootGeneration: true,
      },
      {
        ready: Type.Literal(true),
        sdkCache: Type.Optional(Type.Literal(true)),
        memoryAdmission: Type.Optional(Type.Literal(true)),
        warmAdmission: Type.Optional(Type.Literal(true)),
        residentAdmission: Type.Optional(Type.Literal(true)),
        contextTiers: Type.Optional(Type.Literal(true)),
        bootGeneration: Type.Optional(
          Type.String({ pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$" }),
        ),
      },
      assertCurrent,
      signal,
      undefined,
      warm,
    );
  }

  const currentInvocation = (scope: Scope) => {
    if (closed) {
      unavailable();
    }
    scope.invocation.signal.throwIfAborted();
    scope.invocation.assertCurrent();
  };
  const owned = (scope: Scope) => {
    currentInvocation(scope);
    if (scope.closed || !scopes.has(scope) || revokedTurns.has(turnKey(scope.invocation))) {
      unavailable();
    }
  };
  const turnKey = (invocation: Pick<ScriptInvocation, "memberId" | "runId">) =>
    JSON.stringify([invocation.memberId, invocation.runId]);
  async function check(scope: Scope) {
    owned(scope);
    await scope.invocation.revalidate();
    owned(scope);
  }
  function track<T>(scope: Scope, operation: Promise<T>) {
    scope.operations.add(operation);
    void operation.then(
      () => scope.operations.delete(operation),
      () => scope.operations.delete(operation),
    );
    return operation;
  }
  function command<T extends TProperties>(
    scope: Scope,
    operation: WorkspaceRequest,
    fields: T,
    cleanup = false,
    onDispatch?: () => void,
  ) {
    const settleWorkspaceOpen = operation.op === "workspace.open";
    const beforeDispatch = settleWorkspaceOpen ? new AbortController() : undefined;
    const abortBeforeDispatch = beforeDispatch
      ? addAbortListener(scope.lifetime.signal, () =>
          beforeDispatch.abort(scope.lifetime.signal.reason),
        )
      : undefined;
    let sent = false;
    const operationPromise = request(
      {
        version,
        requestId: randomUUID(),
        workspaceId: scope.workspaceId,
        ...(scope.bootGeneration && { expectedBootGeneration: scope.bootGeneration }),
        ...operation,
      },
      fields,
      () => {
        if (cleanup || sent) {
          if (!scopes.has(scope)) {
            unavailable();
          }
          return;
        }
        owned(scope);
      },
      // A dispatched open can still allocate a workspace. Keep its receipt for cleanup
      // even if the turn or spare is cancelled. open() rechecks custody before using it.
      cleanup ? undefined : (beforeDispatch?.signal ?? scope.lifetime.signal),
      settleWorkspaceOpen
        ? () => {
            onDispatch?.();
            sent = true;
            abortBeforeDispatch?.[Symbol.dispose]();
          }
        : onDispatch,
      scope.warm ?? (scope.backgroundRun && { backgroundRun: true }),
      scope.quietWorkspaceRefusals && { quietWorkspaceRefusals: true },
    );
    return track(
      scope,
      abortBeforeDispatch
        ? operationPromise.finally(() => abortBeforeDispatch[Symbol.dispose]())
        : operationPromise,
    );
  }

  function workspaceOpenRefused(error: unknown): error is MemberWorkerFailure {
    return (
      error instanceof MemberWorkerFailure &&
      error.operation === "workspace.open" &&
      (error.reason === "capacity" ||
        error.reason === "workspace-open-failed" ||
        error.reason === "storage-full")
    );
  }

  function scheduleScratchRenewal(scope: Scope) {
    scope.scratchRenewal = setTimeout(async () => {
      try {
        await check(scope);
        await command(scope, { op: "workspace.keepalive" }, { retained: Type.Literal(true) });
      } catch (error) {
        if (scope.closed || scope.invocation.signal.aborted) {
          return;
        }
        options.onCleanupError(error);
        if (error instanceof MemberWorkerFailure && error.reason === "workspace-missing") {
          return;
        }
      }
      if (!scope.closed && !scope.invocation.signal.aborted) {
        scheduleScratchRenewal(scope);
      }
    }, 60_000);
    scope.scratchRenewal.unref();
  }

  async function open(
    scope: Scope,
    timing?: { beforeExchange(): void; dispatched(): void },
    scriptDeadline?: AbortSignal,
  ) {
    await check(scope);
    // Script tools defer admission to the worker, including its legacy limits.
    const useHostLimit = !scriptDeadline && !scope.memoryAdmission;
    if (!scope.warm && !scope.opened && !scope.opening) {
      // Retry the bound close, not the uncertain open or native start.
      for (const item of scopes) {
        if (item.native && !item.warm && item.closed && (item.opened || item.opening)) {
          if (item.closeUnconfirmed || (scope.native && scope.memoryAdmission && item.closing)) {
            // The guest still charges the old workspace until its close settles.
            continue;
          }
          await retireEarlierWorkspace(item);
        }
      }
      if (useHostLimit && [...scopes].filter((item) => item.opened || item.opening).length >= 2) {
        while ([...scopes].filter((item) => item.opened || item.opening).length >= 2) {
          const resident = [...scopes].find(
            (item) => item.nativeResidentIdle && item.opened && !item.closed,
          );
          if (!resident) {
            break;
          }
          await retireEarlierWorkspace(resident);
        }
      }
    }
    if (!ready || failure) {
      unavailable();
    }
    if (!scope.opened) {
      if (!scope.opening) {
        if (useHostLimit && [...scopes].filter((item) => item.opened || item.opening).length >= 2) {
          if (scope.native) {
            throw new MemberWorkerFailure("capacity", "workspace.open");
          }
          conflict("Two temporary workspaces are already resident. Close a turn before retrying.");
        }
        scope.opening = (async () => {
          let dispatched = false;
          try {
            timing?.beforeExchange();
            const receipt = await command(
              scope,
              {
                op: "workspace.open",
                memberKey: scope.memberKey,
                ...(scope.warm && {
                  priority: scope.exactWarm ? ("chat-warm" as const) : ("warm" as const),
                }),
                ...(scope.journalScratch && {
                  journalBytes: scope.journalScratch.bytes,
                  ...(scope.journalScratch.fork && { journalFork: true as const }),
                }),
              },
              {
                opened: Type.Literal(true),
                scratchKeepalive: Type.Optional(Type.Literal(true)),
                ...(scope.journalScratch && {
                  scratchBytes: memberWorkerScratchBytes,
                  journalLimitBytes: memberWorkerScratchBytes,
                }),
              },
              false,
              () => {
                scriptDeadline?.throwIfAborted();
                dispatched = true;
                timing?.dispatched();
              },
            );
            scope.opened = true;
            if (scope.journalScratch && typeof receipt.scratchBytes === "number") {
              scope.journalScratch.note?.("journalScratchBytes", receipt.scratchBytes);
            }
            if (scope.journalScratch && typeof receipt.journalLimitBytes === "number") {
              scope.journalScratch.note?.("journalLimitBytes", receipt.journalLimitBytes);
            }
            if (scriptDeadline && receipt.scratchKeepalive) {
              scope.scratchKeepalive = true;
            }
            if (scope.scratchKeepalive && !scope.closed) {
              scheduleScratchRenewal(scope);
            }
          } catch (error) {
            if (
              scope.journalScratch &&
              error instanceof MemberWorkerFailure &&
              error.reason === "storage-full"
            ) {
              if (error.scratchBytes !== undefined) {
                scope.journalScratch.note?.("journalScratchBytes", error.scratchBytes);
              }
              scope.journalScratch.note?.(
                error.workspaceOpenDiagnostic === "admission:journal-limit"
                  ? "journalLimitRefused"
                  : "journalScratchRefused",
                1,
              );
            }
            if (
              scope.warm &&
              dispatched &&
              error instanceof MemberWorkerFailure &&
              error.operation === "workspace.open" &&
              error.reason === "not-ready"
            ) {
              scope.warmOpenNotReady = true;
            }
            // A dispatched open may own a workspace unless allocation was explicitly refused.
            const notAllocated =
              workspaceOpenRefused(error) ||
              (!dispatched && scriptDeadline?.aborted && error === scriptDeadline.reason);
            scope.opened = !notAllocated && (!scope.native || dispatched);
            if (!notAllocated && !scope.native) {
              fenceBroker("workspace-open", error);
            }
            throw error;
          } finally {
            scope.opening = undefined;
          }
        })();
      }
      await scope.opening;
    }
    await check(scope);

    async function retireEarlierWorkspace(earlier: Scope) {
      if (scope.native) {
        // Cleanup belongs to the old scope. An unsettled close retains its custody;
        // host and guest capacity checks still decide whether a distinct open is safe.
        await racePromiseWithAbortSignal(
          close(earlier).catch(options.onCleanupError),
          scope.lifetime.signal,
        );
      } else {
        await close(earlier);
      }
      await check(scope);
    }
  }

  function enqueueNativeOpen(entry: NativeOpenTurn) {
    // Member Sends go ahead of queued background runs; the head keeps its place.
    const index = entry.background
      ? -1
      : pendingNativeOpens.findIndex((item, position) => position > 0 && item.background);
    if (index === -1) {
      pendingNativeOpens.push(entry);
    } else {
      pendingNativeOpens.splice(index, 0, entry);
    }
    if (pendingNativeOpens[0] === entry) {
      entry.turn.resolve();
    }
  }

  function dequeueNativeOpen(entry: NativeOpenTurn) {
    const index = pendingNativeOpens.indexOf(entry);
    if (index === -1) {
      return;
    }
    pendingNativeOpens.splice(index, 1);
    if (index === 0) {
      pendingNativeOpens[0]?.turn.resolve();
    }
  }

  /**
   * Capacity refusals wait without a time limit: the turn ends only through its lifetime signal
   * (Stop, access loss, release or shutdown). Retry guest workspace-open failures for
   * nativeWorkspaceOpenFailedRetryMs, except disk I/O errors that fence the guest.
   */
  async function openNativeWorkspace(scope: Scope, markSetup?: ProtectedTurnTimer["at"]) {
    const signal = scope.lifetime.signal;
    let entry: NativeOpenTurn = {
      turn: Promise.withResolvers<void>(),
      background: scope.backgroundRun === true,
    };
    markSetup?.("nativeWorkspaceQueued");
    enqueueNativeOpen(entry);
    const startedAt = Date.now();
    let refusals = 0;
    let openFailedWindow: AbortSignal | undefined;
    let capacityMarked = false;
    let last: { reason: string; workspaceOpenDiagnostic?: string } | undefined;
    let outcome = "opened";
    const report = (fields: Record<string, unknown>) =>
      process.stderr.write(
        `[protected-worker-refusal] ${JSON.stringify({
          op: "workspace.open",
          owner: scope.backgroundRun ? "run" : "foreground",
          ...fields,
        })}\n`,
      );
    try {
      await racePromiseWithAbortSignal(entry.turn.promise, signal);
      markSetup?.("nativeWorkspaceDequeued");
      for (;;) {
        signal.throwIfAborted();
        let exchangeAt: number | undefined;
        let dispatchedAt: number | undefined;
        try {
          await open(
            scope,
            markSetup && {
              beforeExchange: () => (exchangeAt = performance.now()),
              dispatched: () => (dispatchedAt = performance.now()),
            },
          );
        } catch (error) {
          if (!workspaceOpenRefused(error) || error.reason === "storage-full") {
            throw error;
          }
          const now = Date.now();
          const openFailed = error.reason === "workspace-open-failed";
          if (!openFailed && !capacityMarked) {
            capacityMarked = true;
            markSetup?.("nativeWorkspaceCapacityRefused");
          }
          const current = {
            reason: error.reason,
            ...(error.workspaceOpenDiagnostic !== undefined && {
              workspaceOpenDiagnostic: error.workspaceOpenDiagnostic,
            }),
          };
          // The control line records the first refusal; later ones log only a changed cause.
          if (
            refusals > 0 &&
            (current.reason !== last?.reason ||
              current.workspaceOpenDiagnostic !== last?.workspaceOpenDiagnostic)
          ) {
            report({
              ...current,
              outcome: "waiting",
              refusals: refusals + 1,
              waitedMs: now - startedAt,
            });
          }
          refusals++;
          last = current;
          scope.quietWorkspaceRefusals = true;
          if (openFailed) {
            if (error.workspaceOpenDiagnostic?.endsWith(":errno-5")) {
              throw error;
            }
            openFailedWindow ??= AbortSignal.timeout(nativeWorkspaceOpenFailedRetryMs);
            if (openFailedWindow.aborted) {
              throw error;
            }
          }
          if (!(await yieldToSend())) {
            await pauseBeforeRetry(error);
            await yieldToSend();
          }
          continue;
        }
        if (exchangeAt !== undefined && dispatchedAt !== undefined) {
          markSetup?.("nativeWorkspaceOpenExchangeStarted", exchangeAt);
          markSetup?.("nativeWorkspaceOpenDispatched", dispatchedAt);
        }
        return;
      }
    } catch (error) {
      outcome = signal.aborted ? "stopped" : "failed";
      signal.throwIfAborted();
      throw error;
    } finally {
      scope.quietWorkspaceRefusals = undefined;
      dequeueNativeOpen(entry);
      if (refusals > 0) {
        report({ ...last, outcome, refusals, waitedMs: Date.now() - startedAt });
      }
    }

    // A refused background run gives the open slot to a waiting member Send.
    async function yieldToSend() {
      if (!entry.background || !pendingNativeOpens.some((item) => !item.background)) {
        return false;
      }
      dequeueNativeOpen(entry);
      entry = { turn: Promise.withResolvers<void>(), background: true };
      enqueueNativeOpen(entry);
      await racePromiseWithAbortSignal(entry.turn.promise, signal);
      return true;
    }

    async function pauseBeforeRetry(refusal: MemberWorkerFailure) {
      if (refusal.reason === "workspace-open-failed" && openFailedWindow) {
        try {
          await sleepWithAbort(250, AbortSignal.any([signal, openFailedWindow]));
        } catch (sleepError) {
          signal.throwIfAborted();
          if (openFailedWindow.aborted) {
            throw refusal;
          }
          throw sleepError;
        }
      } else {
        await sleepWithAbort(250, signal);
      }
    }
  }

  async function openScriptWorkspace(scope: Scope) {
    const deadline = AbortSignal.timeout(6_000);
    const signal = AbortSignal.any([scope.lifetime.signal, deadline]);
    try {
      await retryNativeWorkerCapacity(
        () => open(scope, undefined, deadline),
        signal,
        workspaceOpenRefused,
      );
      deadline.throwIfAborted();
    } catch (error) {
      scope.lifetime.signal.throwIfAborted();
      if (
        deadline.aborted &&
        (error === deadline.reason || (error instanceof Error && error.cause === deadline.reason))
      ) {
        await check(scope);
        throw new ProtectedError(503, SCRIPT_WORKSPACE_BUSY, "The script workspace is busy.");
      }
      throw error;
    }
  }

  function fileOperation<T>(scope: Scope, run: () => Promise<T>) {
    return track(
      scope,
      (async () => {
        await check(scope);
        if (scope.busy || (scope.job && !scope.job.status.settled)) {
          conflict("Wait for the current file operation or script to settle.");
        }
        scope.busy = true;
        try {
          await openScriptWorkspace(scope);
          await check(scope);
          const result = await run();
          await check(scope);
          return result;
        } finally {
          scope.busy = false;
        }
      })(),
    );
  }

  async function write(scope: Scope, path: string, bytes: Buffer) {
    const transferId = randomUUID();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let offset = 0;
    do {
      await check(scope);
      const end = Math.min(bytes.length, offset + chunkBytes);
      const result = await command(
        scope,
        {
          op: "workspace.write",
          path,
          transferId,
          offset,
          totalBytes: bytes.length,
          sha256,
          data: bytes.subarray(offset, end).toString("base64"),
        },
        {
          nextOffset: Type.Integer({ minimum: 0, maximum: bytes.length }),
          complete: Type.Boolean(),
        },
      );
      if (result.nextOffset !== end || result.complete !== (end === bytes.length)) {
        throw new Error("The script worker did not confirm the exact staged bytes.");
      }
      offset = end;
    } while (offset < bytes.length);
    return { writtenBytes: bytes.length };
  }

  async function readText(
    scope: Scope,
    operation: Extract<WorkspaceRequest, { op: "workspace.read" | "workspace.output" }>,
  ): Promise<ScriptText> {
    const result = await command(scope, operation, readFields);
    const bytes = decodeMemberWorkerChunk(result.data, operation.limit);
    const end = operation.offset + bytes.length;
    if (
      end > result.totalBytes ||
      result.eof !== (end === result.totalBytes) ||
      (!result.eof && !bytes.length) ||
      (operation.op === "workspace.output" &&
        (result.totalBytes > maxTextBytes || result.totalBytes !== scope.job?.status.textBytes))
    ) {
      throw new Error("The script worker returned an invalid read range.");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, {
        stream: !result.eof,
      });
    } catch {
      throw new ProtectedError(
        422,
        "script_binary_content",
        "This byte range is not UTF-8 text. Use a script for binary data or adjust byte boundaries.",
      );
    }
    const consumed = Buffer.byteLength(text, "utf8");
    if (!result.eof && !consumed) {
      throw new ProtectedError(
        422,
        "script_text_range",
        "This byte range ends inside a UTF-8 character. Read at least four bytes.",
      );
    }
    const nextOffset = operation.offset + consumed;
    return {
      text,
      offset: operation.offset,
      totalBytes: result.totalBytes,
      ...(!result.eof ? { nextOffset } : {}),
    };
  }

  async function poll(job: Job) {
    if (job.receipt?.settled || job.status.settled || job.scope.job !== job) {
      return { ...(job.receipt ?? job.status) };
    }
    if (job.refreshing) {
      return { ...(await job.refreshing) };
    }
    const refreshing = (async () => {
      const result = await command(
        job.scope,
        { op: "workspace.status", jobId: job.request.jobId },
        statusFields,
      );
      await check(job.scope);
      if (
        (result.state === "running" &&
          (result.settled || result.executionSettled || result.workspaceClosed)) ||
        (result.settled && !result.executionSettled) ||
        (result.workspaceClosed && !result.settled) ||
        (result.state === "cancelled" && result.settled && !result.workspaceClosed)
      ) {
        throw new Error("The script worker returned inconsistent settlement facts.");
      }
      job.receipt = result;
      job.status = { ...result, settled: result.settled && !job.network };
      if (result.executionSettled) {
        job.nativeSettlement?.resolve(result);
      }
      return { ...result };
    })();
    job.refreshing = refreshing;
    try {
      return { ...(await refreshing) };
    } finally {
      if (job.refreshing === refreshing) {
        job.refreshing = undefined;
      }
    }
  }

  async function finishNetwork(job: Job, reason: NetworkRevocation, terminal = false) {
    if (!job.network) {
      return;
    }
    if (job.networkClosing) {
      return job.networkClosing;
    }
    const channel = job.network;
    const controller = job.networkControl;
    const closing = (async () => {
      const errors: unknown[] = [];
      try {
        await channel.job.revoke(reason);
      } catch (error) {
        errors.push(error);
      }
      try {
        await job.pump;
      } catch (error) {
        errors.push(error);
      }
      // A terminal native receipt closes this Job's peer, not a fabricated revocation ack.
      if (terminal || errors.length) {
        controller?.abort(new NetworkFailure("grant_inactive"));
      }
      try {
        await channel.close(reason);
      } catch (error) {
        errors.push(error);
      } finally {
        controller?.abort(new NetworkFailure("grant_inactive"));
      }
      if (errors.length) {
        throw new AggregateError(errors, "The script network channel did not settle cleanly.");
      }
    })();
    job.networkClosing = closing;
    return closing;
  }

  async function refresh(job: Job) {
    if (job.status.settled || job.scope.job !== job) {
      return { ...job.status };
    }
    const result = await poll(job);
    if (result.executionSettled) {
      await finishNetwork(job, "job_complete", true);
    }
    job.status = { ...result };
    if (result.settled) {
      active.delete(job);
      await dispatch();
    }
    return { ...job.status };
  }

  function bindNetwork(job: Job) {
    const scope = job.scope;
    const controller = new AbortController();
    job.networkControl = controller;
    const authoritySignal = AbortSignal.any([scope.invocation.signal, scope.lifetime.signal]);
    const channel = createMemberNetworkChannel(
      networkPolicy,
      {
        signal: authoritySignal,
        expiresAt: Date.now() + 60_000,
        isCurrent: () => {
          if (
            closed ||
            scope.closed ||
            authoritySignal.aborted ||
            !scopes.has(scope) ||
            scope.job !== job ||
            revokedTurns.has(turnKey(scope.invocation))
          ) {
            return false;
          }
          scope.invocation.assertCurrent();
          return true;
        },
      },
      { workspaceId: scope.workspaceId, jobId: job.request.jobId, channelId: randomUUID() },
      {
        signal: controller.signal,
        async exchange(operation, signal) {
          if (!options.control) {
            unavailable();
          }
          const custody = () => {
            if (!scopes.has(scope) || scope.job !== job) {
              unavailable();
            }
            if (!channel.job.signal.aborted) {
              owned(scope);
            }
          };
          if (!channel.job.signal.aborted) {
            await check(scope);
          }
          const raw = await options.control.exchange(operation, custody, signal);
          custody();
          try {
            parseMemberWorkerResponse(
              operation,
              { messages: Type.Array(Type.Unknown(), { maxItems: 8 }) },
              raw,
            );
          } catch (error) {
            if (
              error instanceof MemberWorkerFailure &&
              error.reason === "not-ready" &&
              !job.networkClosing
            ) {
              const receipt = await poll(job);
              // A bound refusal retires this peer, not the execution. Stop its writes
              // and host grants, then let the existing watcher obtain whole-Job facts.
              controller.abort(new NetworkFailure("grant_inactive"));
              await channel.job.revoke("transport_lost");
              await check(scope);
              if (!receipt.executionSettled && !job.receipt?.executionSettled) {
                job.nativeSettlement = Promise.withResolvers<ScriptStatus>();
                await job.nativeSettlement.promise;
                await check(scope);
              }
              throw new NetworkFailure("grant_inactive");
            }
            throw error;
          }
          if (!channel.job.signal.aborted) {
            await check(scope);
          }
          return raw;
        },
      },
    );
    job.network = channel;
  }

  async function pump(job: Job) {
    try {
      while (
        job.network &&
        !job.networkClosing &&
        !job.scope.closed &&
        !job.receipt?.executionSettled
      ) {
        await job.network.exchange();
        if (!job.networkClosing && !job.scope.closed) {
          await yieldControl();
        }
      }
    } catch (error) {
      if (
        error instanceof NetworkFailure &&
        error.reason === "grant_inactive" &&
        (job.networkClosing || job.scope.closed || job.receipt?.executionSettled)
      ) {
        return;
      }
      throw error;
    }
  }

  async function watch(job: Job) {
    try {
      while (!job.status.settled && !job.scope.closed) {
        await pause(250, undefined, { signal: job.scope.lifetime.signal });
        await check(job.scope);
        if (job.status.settled || job.scope.job !== job) {
          return;
        }
        await refresh(job);
        if (
          !job.status.settled &&
          job.startedAt !== undefined &&
          Date.now() - job.startedAt >= 65_000
        ) {
          if (job.nativeSettlement && !job.receipt?.executionSettled) {
            throw new ProtectedError(
              503,
              "script_cleanup_pending",
              "The retired script peer's execution did not settle within its existing observation deadline.",
            );
          }
          await close(job.scope);
        }
      }
    } catch (error) {
      job.nativeSettlement?.reject(error);
      if (job.scope.closed) {
        return;
      }
      job.status = emptyStatus("unknown");
      fenceBroker("job-watch", error);
      options.onCleanupError(error);
      await close(job.scope).catch(options.onCleanupError);
    }
  }

  async function dispatch() {
    if (dispatching || closed || failure) {
      return;
    }
    dispatching = true;
    try {
      while (pending.length && active.size < 2) {
        const index = pending.findIndex(
          (job) =>
            ![...active].some(
              (item) => item.scope.closeUnconfirmed && item.scope.memberKey === job.scope.memberKey,
            ),
        );
        const job = pending[index];
        if (!job) {
          break;
        }
        if ([...active].some((item) => item.scope.memberKey === job.scope.memberKey)) {
          break;
        }
        pending.splice(index, 1);
        try {
          await check(job.scope);
          if (job.request.op === "workspace.executeLocal" && !networklessReady) {
            await close(job.scope);
            continue;
          }
          active.add(job);
          job.status = emptyStatus("running");
          job.startedAt = Date.now();
          if (job.request.op === "workspace.execute") {
            bindNetwork(job);
          }
          try {
            await command(job.scope, job.request, { accepted: Type.Literal(true) });
          } catch (error) {
            if (
              job.request.op === "workspace.executeLocal" &&
              error instanceof MemberWorkerFailure &&
              error.reason === "not-ready"
            ) {
              networklessReady = false;
              await close(job.scope);
              continue;
            }
            // A typed capacity refusal launched nothing; fail this job, not the broker.
            if (error instanceof MemberWorkerFailure && error.reason === "capacity") {
              job.networkControl?.abort(new NetworkFailure("grant_inactive"));
              await close(job.scope);
              continue;
            }
            throw error;
          }
          await check(job.scope);
          void watch(job);
          if (!job.network) {
            continue;
          }
          try {
            await job.network.exchange();
          } catch (error) {
            if (
              !(error instanceof NetworkFailure) ||
              error.reason !== "grant_inactive" ||
              !job.receipt?.executionSettled
            ) {
              throw error;
            }
          }
          if (job.receipt?.executionSettled) {
            await refresh(job);
          } else {
            job.pump = pump(job);
            void job.pump.catch((error: unknown) => {
              job.status = emptyStatus("unknown");
              fenceBroker("network-pump", error);
              options.onCleanupError(error);
              void close(job.scope).catch(options.onCleanupError);
            });
          }
        } catch (error) {
          if (isScopedCloseFailure(error)) {
            options.onCleanupError(error);
            continue;
          }
          job.status = emptyStatus("unknown");
          fenceBroker("job-dispatch", error);
          options.onCleanupError(error);
          break;
        }
      }
    } finally {
      dispatching = false;
    }
  }

  async function close(scope: Scope) {
    if (scope.closing) {
      return scope.closing;
    }
    clearTimeout(scope.closeRetry);
    clearTimeout(scope.scratchRenewal);
    scope.closed = true;
    scope.lifetime.abort(scope.warm ? scope.invocation.signal.reason : undefined);
    scope.job?.nativeSettlement?.reject(new NetworkFailure("grant_inactive"));
    scope.removeAbort();
    const queued = pending.findIndex((job) => job.scope === scope);
    if (queued >= 0) {
      const [job] = pending.splice(queued, 1);
      if (job) {
        job.status = emptyStatus("cancelled", true);
      }
    }
    const closing = (async () => {
      const errors: unknown[] = [];
      let capacityReleased = false;
      let retainedScratch: MemberWorkerFailure | undefined;
      if (scope.job) {
        try {
          await finishNetwork(
            scope.job,
            "turn_closed",
            Boolean(scope.job.receipt?.executionSettled),
          );
        } catch (error) {
          errors.push(error);
        }
      }
      await scope.opening?.catch(() => {});
      await Promise.allSettled(scope.operations);
      if (scope.opened) {
        let settled = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const result = await command(
              scope,
              { op: "workspace.close" },
              {
                closing: Type.Literal(true),
                settled: Type.Boolean(),
              },
              true,
            );
            if (result.settled) {
              settled = true;
              capacityReleased = true;
              break;
            }
          } catch (error) {
            if (isUnconfirmedWorkspaceClose(error) && !scope.closeUnconfirmed) {
              // Keep charging the closed scope without blocking another member behind it.
              scope.closeUnconfirmed = true;
              void dispatch();
            }
            if (
              error instanceof MemberWorkerFailure &&
              error.operation === "workspace.close" &&
              error.reason === "workspace-scratch-retained"
            ) {
              retainedScratch = error;
              break;
            }
            if (
              scope.bootGeneration &&
              error instanceof MemberWorkerFailure &&
              error.operation === "workspace.close" &&
              error.reason === "not-ready"
            ) {
              const assertCurrent = () => {
                if (!scopes.has(scope)) {
                  unavailable();
                }
              };
              if (!scope.closeUnconfirmed) {
                scope.closeUnconfirmed = true;
                void dispatch();
              }
              let current: Awaited<ReturnType<typeof nativeReadiness>>;
              try {
                current = await waitForWorkerReadiness(
                  (signal) => nativeReadiness(assertCurrent, signal),
                  assertCurrent,
                  AbortSignal.timeout(5_000),
                );
              } catch (readinessError) {
                options.onCleanupError(readinessError);
                throw error;
              }
              // A replacement VM cannot own a workspace from the retired boot.
              if (current.bootGeneration && current.bootGeneration !== scope.bootGeneration) {
                scope.retiredBoot = true;
                settled = true;
                capacityReleased = true;
                break;
              }
            }
            const readyWarmScope = scope.warmPrepared && scope.warm !== undefined;
            if (
              (scope.warmOpenNotReady || scope.scratchKeepalive || readyWarmScope) &&
              error instanceof MemberWorkerFailure &&
              error.operation === "workspace.close" &&
              error.reason === "not-found"
            ) {
              // An acknowledged scratch or ready warm open cannot still be racing this close.
              settled = true;
              capacityReleased = Boolean(scope.scratchKeepalive || readyWarmScope);
              break;
            }
            // The guest acknowledges repeated closes for the same workspace.
            const residentCloseDisconnected =
              scope.nativeResidentIdle && error instanceof MemberWorkerConnectionLost;
            if (
              attempt === 2 ||
              (!(error instanceof MemberWorkerFailure) && !residentCloseDisconnected)
            ) {
              if (errors.length && isUnconfirmedWorkspaceClose(error)) {
                throw new AggregateError(
                  [...errors, error],
                  "Script cleanup encountered an unconfirmed operation.",
                  { cause: error },
                );
              }
              throw error;
            }
            options.onCleanupError(error);
            continue;
          }
          await timers.setTimeout(250);
        }
        if (!settled && !retainedScratch) {
          const PendingError =
            scope.closeUnconfirmed && errors.length === 0
              ? UnconfirmedWorkspaceClosePending
              : ProtectedError;
          throw new PendingError(
            503,
            "script_cleanup_pending",
            "Script cleanup is pending. The workspace remains owned and execution stays unavailable.",
          );
        }
        if (settled) {
          scope.opened = false;
        }
      }
      if (errors.length) {
        throw new AggregateError(errors, "Script cleanup encountered an unconfirmed operation.");
      }
      if (scope.job) {
        active.delete(scope.job);
        scope.job.status = retainedScratch
          ? {
              ...scope.job.status,
              state: "failed",
              executionSettled: true,
              settled: false,
              workspaceClosed: false,
            }
          : scope.job.status.executionSettled
            ? { ...scope.job.status, settled: true, workspaceClosed: true }
            : { ...emptyStatus("cancelled", true), workspaceClosed: true };
      }
      scopes.delete(scope);
      if (!scope.opened && scope.releaseChatWorkspace) {
        await scope.releaseChatWorkspace().catch(options.onCleanupError);
      }
      if (capacityReleased) {
        // A failed preparation can release capacity for others, but must not wake itself.
        const failedWarmSlot = !scope.warmPrepared ? scope.warm : undefined;
        if (capacityRelease.failedWarmSlot !== failedWarmSlot) {
          previousDistinctReleaseEpoch = capacityRelease.epoch;
        }
        capacityRelease = { epoch: capacityRelease.epoch + 1, failedWarmSlot };
        if (!failedWarmSlot) {
          lastUsableReleaseEpoch = capacityRelease.epoch;
        }
      }
      await dispatch();
      if (scope.warm || capacityReleased) {
        drainDeferredHot();
      }
      if (retainedScratch) {
        throw retainedScratch;
      }
    })().catch((error: unknown) => {
      if (
        !scope.native &&
        !isScopedCloseFailure(error) &&
        !(
          !scopes.has(scope) &&
          error instanceof MemberWorkerFailure &&
          error.operation === "workspace.close" &&
          error.reason === "workspace-scratch-retained"
        )
      ) {
        fenceBroker("workspace-close", error);
      }
      throw error;
    });
    scope.closing = closing;
    void closing.then(
      () => {},
      () => {
        if (scope.closing === closing) {
          scope.closing = undefined;
        }
        if ((scope.warm || scope.closeUnconfirmed) && !closed && scopes.has(scope)) {
          scope.closeRetry = setTimeout(
            () => {
              void close(scope).catch(options.onCleanupError);
            },
            scope.closeUnconfirmed ? 5_000 : 1_000,
          );
          scope.closeRetry.unref();
        }
      },
    );
    return closing;
  }

  const broker = {
    async probeGuestReadiness(signal: AbortSignal): Promise<void> {
      const observedFailure = failure;
      // Guest health alone cannot settle a script workspace.
      const workspaceSettled =
        observedFailure?.workspace && ![...scopes].some((scope) => !scope.native);
      await probeGuestReadiness(() => signal.throwIfAborted(), signal, true);
      if (
        observedFailure &&
        failure === observedFailure &&
        (observedFailure.workspace
          ? workspaceSettled
          : observedFailure.error instanceof MemberWorkerFailure &&
            observedFailure.error.reason === "filesystem-unavailable")
      ) {
        failure = undefined;
        ready = true;
        await broker.start();
      }
      // Growth, shrink completion, and maintenance can restore admission without a close.
      // Recheck queued drafts on the existing guest health sample; it carries no memory event.
      draftRetryEpoch++;
      drainDeferredHot();
    },
    availability(networkless = false) {
      const reason: "disabled" | "unavailable" | "ready" = !options.enabled
        ? "disabled"
        : scriptsReady && !closed && !failure && (!networkless || networklessReady)
          ? "ready"
          : "unavailable";
      return { available: reason === "ready", reason };
    },
    async start() {
      if (!options.enabled) {
        return { available: false, reason: "disabled" as const };
      }
      const assertCurrent = () => {
        if (closed) {
          unavailable();
        }
      };
      await prepare(assertCurrent);
      if (options.control?.supportsNetworklessExecution) {
        networklessReady = false;
        networklessReady = await options.control.supportsNetworklessExecution(
          assertCurrent,
          AbortSignal.timeout(15_000),
        );
      }
      return { available: true, reason: "ready" as const };
    },
    async admitTest(owner: { signal: AbortSignal; assertCurrent: () => void }) {
      owner.assertCurrent();
      owner.signal.throwIfAborted();
      if (options.enabled || testAdmission || closed || scopes.size) {
        unavailable();
      }
      const token = {};
      const lifetime = new AbortController();
      const signal = AbortSignal.any([owner.signal, lifetime.signal]);
      let retiring = false;
      let orchestrationAttempted = false;
      const assertCurrent = () => {
        owner.assertCurrent();
        signal.throwIfAborted();
        if (testAdmission !== token || retiring || closed || options.enabled) {
          unavailable();
        }
      };
      const invocation: ScriptInvocation = Object.freeze({
        memberId: `operator-synthetic-${randomUUID()}`,
        sessionId: randomUUID(),
        runId: randomUUID(),
        signal,
        assertCurrent,
        revalidate: async () => assertCurrent(),
      });
      testAdmission = token;
      try {
        // The native service can restart independently while this listener stays up.
        await prepare(assertCurrent, { signal, refreshReadiness: true });
      } catch (error) {
        lifetime.abort();
        testAdmission = undefined;
        if (failure && error === failure.error) {
          throw new MemberWorkerAdmissionFailure("native-readiness", error);
        }
        throw error;
      }
      return Object.freeze({
        invocation,
        assertCurrent,
        openSession(abort: AbortSignal) {
          assertCurrent();
          if (!(abort instanceof AbortSignal)) {
            invalid();
          }
          return openSession({
            ...invocation,
            signal: AbortSignal.any([signal, abort]),
          });
        },
        async runOrchestrationProof(abort: AbortSignal) {
          assertCurrent();
          if (orchestrationAttempted) {
            unavailable();
          }
          orchestrationAttempted = true;
          const proofSignal = AbortSignal.any([
            signal,
            abort,
            AbortSignal.timeout(MEMBER_WORKER_ORCHESTRATION_PROOF_MS),
          ]);
          const admitted = await options.control?.supportsOrchestrationProof?.(
            assertCurrent,
            proofSignal,
          );
          assertCurrent();
          proofSignal.throwIfAborted();
          if (!admitted) {
            return { outcome: "unavailable" } as const;
          }
          const scope = openScope({ ...invocation, signal: proofSignal });
          let afterSequence = 0;
          try {
            await open(scope);
            const jobId = randomUUID();
            await command(
              scope,
              { op: "orchestration.start", jobId },
              { accepted: Type.Literal(true) },
            );
            let text = "";
            for (;;) {
              await check(scope);
              const { complete, event } = await command(
                scope,
                { op: "orchestration.exchange", jobId, afterSequence },
                {
                  complete: Type.Optional(Type.Boolean()),
                  event: Type.Optional(
                    Type.Object(
                      {
                        sequence: Type.Integer({ minimum: 1, maximum: 32 }),
                        text: Type.String({ minLength: 1, maxLength: 512 }),
                      },
                      { additionalProperties: false },
                    ),
                  ),
                },
              );
              if (event) {
                if (
                  complete !== undefined ||
                  event.sequence !== afterSequence + 1 ||
                  Buffer.byteLength(event.text) > 512
                ) {
                  throw new MemberWorkerFailure("invalid-request");
                }
                afterSequence = event.sequence;
                text += event.text;
              } else if (complete === true) {
                if (text !== "Worker complete.") {
                  throw new MemberWorkerFailure("execution-failed");
                }
                break;
              } else if (complete === false) {
                await pause(50, undefined, { signal: proofSignal });
              } else {
                throw new MemberWorkerFailure("invalid-request");
              }
            }
          } finally {
            await close(scope);
          }
          assertCurrent();
          proofSignal.throwIfAborted();
          return { outcome: "passed", events: afterSequence } as const;
        },
        async retire() {
          retiring = true;
          lifetime.abort();
          await broker.closeTurn(invocation);
          broker.releaseTurn(invocation);
          if (testAdmission === token) {
            testAdmission = undefined;
            drainDeferredHot();
          }
        },
      });
    },
    openSession(invocation: ScriptInvocation) {
      if (!options.enabled || !scriptsReady) {
        unavailable();
      }
      return openSession(invocation);
    },
    canPrimeHot(memberId: string, chatId?: string, journalGeneration?: string) {
      const target = hotSlot(memberId, chatId);
      const queued = deferredHot.get(target);
      const lease = hotLeases.get(target);
      return (
        !closed &&
        !failure &&
        !testAdmission &&
        Boolean(options.control) &&
        (lease
          ? lease.waitingClaims === 0 && lease.journalGeneration !== journalGeneration
          : !warming.has(target)) &&
        (!queued || (queued.expires !== undefined && queued.expires <= performance.now()))
      );
    },
    observeHotActivity(memberId: string) {
      hotLeases.get(hotSlot(memberId))?.observeActivity();
    },
    retireChatHot(memberId: string, chatId: string) {
      const target = hotSlot(memberId, chatId);
      deferredHot.delete(target);
      hotMisses.delete(target);
      hotLeases.get(target)?.retire("chat_closed", true);
    },
    retireRevokedHot() {
      for (const lease of hotLeases.values()) {
        if (!lease.accountCurrent()) {
          lease.retire("authority_ended", true);
        }
      }
    },
    takeFirstChatId(memberId: string): string | undefined {
      const lease = hotLeases.get(hotSlot(memberId));
      const reservation = lease?.firstChat;
      if (
        closed ||
        failure ||
        !options.control ||
        pendingFirstChatIds.has(memberId) ||
        (lease && (!reservation || reservation.taken || !lease.accountCurrent()))
      ) {
        return;
      }
      const id = reservation?.id ?? randomUUID();
      pendingFirstChatIds.set(memberId, id);
      if (reservation) {
        reservation.taken = true;
      }
      return id;
    },
    discardUnclaimedFirstChatId(memberId: string, chatId: string): void {
      if (pendingFirstChatIds.get(memberId) === chatId) {
        pendingFirstChatIds.delete(memberId);
      }
      const lease = hotLeases.get(hotSlot(memberId));
      if (lease?.firstChat?.taken && lease.firstChat.id === chatId) {
        lease.retire("reservation_discarded", true);
        lease.refill();
      }
    },
    requestHot(
      invocation: Omit<NativeInvocation, "signal" | "prepareChatWorkspace"> & {
        shutdownSignal?: AbortSignal;
        warmHintAt?: number;
        chatStillOpen?: (signal: AbortSignal) => Promise<boolean>;
        prepareChatWorkspace?: (
          chatId: string,
          reserved: boolean,
          signal: AbortSignal,
        ) => ReturnType<NonNullable<NativeInvocation["prepareChatWorkspace"]>>;
      },
      binding: string,
      model: string,
      github: NativeOpening["github"],
      traceSdk?: true,
      sparky?: Parameters<typeof openMemberWorkerNativeSession>[0]["sparky"],
      journal?: WarmNativeJournal,
      prime?: HotLease["prime"],
      refillMissing = false,
    ): Promise<void> | undefined {
      const origin = invocation.warmOrigin;
      const hintAt = origin === "app-hint" ? invocation.warmHintAt : undefined;
      const journalGeneration = journal?.generation ?? undefined;
      const chatId =
        journalGeneration !== undefined || invocation.exactChat ? invocation.sessionId : undefined;
      const target = hotSlot(invocation.memberId, chatId);
      if (!prime) {
        broker.observeHotActivity(invocation.memberId);
      }
      if (prime && !broker.canPrimeHot(invocation.memberId, chatId, journalGeneration)) {
        return warming.get(target);
      }
      const keyParts = hotKeyParts(binding, github, traceSdk, journalGeneration);
      const key = hotLeaseKey(keyParts);
      const noteMiss = (reason: HotMissReason, workerFailure?: ProtectedWorkerStartFailure) => {
        if (!closed) {
          hotMisses.set(target, {
            key,
            reason,
            origin,
            hintAt,
            ...(workerFailure && { workerFailure }),
          });
        }
      };
      if (
        closed ||
        failure ||
        testAdmission ||
        !options.control ||
        invocation.shutdownSignal?.aborted
      ) {
        noteMiss("unavailable");
        return;
      }
      const existing = hotLeases.get(target);
      // Keep a warm worker the Send could claim; see "a warm worker is claimable for any model".
      const compatible =
        existing?.key === hotLeaseKey(hotClaimParts(existing?.keyParts ?? keyParts, keyParts)) &&
        (sparky ? existing.sparkyModel === sparky.model : !existing.sparkyOnly)
          ? existing
          : undefined;
      if (compatible) {
        if (compatible.accountCurrent()) {
          if (hintAt !== undefined) {
            compatible.hintAt ??= hintAt;
          }
          if (!prime) {
            compatible.prime = undefined;
          }
          deferredHot.delete(target);
          return chatId && !prime ? compatible.renew() : undefined;
        }
        compatible.retire("authority_ended");
      }
      if (!compatible && existing?.waitingClaims) {
        noteMiss("host-busy");
        return;
      }
      const refill = (
        queuedPrime?: HotLease["prime"],
        missing = refillMissing,
        warmOrigin = origin,
      ) =>
        broker.requestHot(
          { ...invocation, warmOrigin },
          binding,
          model,
          github,
          traceSdk,
          sparky,
          journal,
          queuedPrime,
          missing,
        );
      const defer = () => {
        deferredHot.set(target, {
          key,
          start: () => refill(prime),
          expires: performance.now() + HOT_MISS_MS,
        });
        noteMiss("host-busy");
      };
      const queued = deferredHot.get(target);
      if (
        queued?.key === key &&
        queued.waiting?.reason === "capacity" &&
        queued.waiting.epoch === capacityEpochFor(target, "capacity") &&
        [...scopes].some((scope) => scope.opened || scope.opening)
      ) {
        queued.start = () => refill(prime);
        return;
      }
      if (foregroundNativeOpens) {
        if (chatId || existing?.prime) {
          existing?.retire("superseded", Boolean(chatId), origin);
        }
        defer();
        return;
      }
      if (warming.has(target)) {
        if (compatible || chatId || existing?.prime) {
          existing?.retire("superseded", Boolean(chatId), origin);
          defer();
        } else {
          noteMiss("host-busy");
        }
        return;
      }
      deferredHot.delete(target);
      existing?.retire("superseded", false, origin);
      if (hasWarmScope(target)) {
        defer();
        return;
      }
      const lifetime = new AbortController();
      const statusLifetime = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let statusTimer: ReturnType<typeof setTimeout> | undefined;
      let draftRenewTimer: ReturnType<typeof setTimeout> | undefined;
      let draftActive = false;
      let draftRenewDue = false;
      let renewing: Promise<void> | undefined;
      const pendingFirstChatId = pendingFirstChatIds.get(invocation.memberId);
      const lease: HotLease = {
        key,
        origin,
        hintAt,
        keyParts,
        sparkyModel: sparky?.model,
        sparkyOnly: model.startsWith("sparky/"),
        waitingClaims: 0,
        startedAt: performance.now(),
        prime,
        ...(journalGeneration !== undefined && { journalGeneration }),
        ...(journal?.generation === null &&
          !chatId && {
            firstChat: pendingFirstChatId
              ? { id: pendingFirstChatId, taken: true }
              : { id: randomUUID() },
          }),
        accountCurrent() {
          if (invocation.shutdownSignal?.aborted) {
            return false;
          }
          try {
            invocation.assertCurrent();
            return true;
          } catch (error) {
            if (isRevokedNativeWarmAuthority(error)) {
              return false;
            }
            throw error;
          }
        },
        observeActivity() {
          draftActive = true;
          if (draftRenewDue) {
            void lease.renew();
          }
        },
        renew() {
          const renew = lease.session?.renewWarmWorkspace;
          if (!renew || !lease.accountCurrent()) {
            return;
          }
          const signal = statusLifetime.signal;
          renewing ??= renew(signal)
            .then(() => {
              if (hotLeases.get(target) === lease) {
                draftActive = false;
                armExpiry();
              }
            })
            .catch((error: unknown) => {
              if (signal.aborted || hotLeases.get(target) !== lease) {
                return;
              }
              if (ownerEnded(error)) {
                endLease();
                return;
              }
              if (!(error instanceof MemberWorkerFailure)) {
                options.onCleanupError(error);
              }
              expire("renewal-failed");
            })
            .finally(() => {
              renewing = undefined;
            });
          return renewing;
        },
        refill: (nextOrigin) =>
          refill(lease.prime === "startup" ? true : lease.prime, false, nextOrigin),
        retire(reason, cancelPreparation, replacementOrigin) {
          clearTimeout(timer);
          clearTimeout(statusTimer);
          clearTimeout(draftRenewTimer);
          statusLifetime.abort();
          const replacedPreparation =
            reason === "superseded" && cancelPreparation && !lease.session;
          if (hotLeases.get(target) === lease) {
            hotLeases.delete(target);
            if ((lease.session || replacedPreparation) && !closed) {
              options.onWarmRetired?.({
                reason,
                facts: {
                  scope: chatId === undefined ? "draft" : "saved_chat",
                  warm_origin: lease.origin,
                  replacement_origin: replacementOrigin,
                },
              });
            }
          }
          // Replace a worker only after the old workspace confirms settlement.
          if (reason !== "taken" && (lease.session || cancelPreparation)) {
            lifetime.abort(replacedPreparation ? new NativeWarmPreparationSuperseded() : undefined);
          }
        },
      };
      const workspaceId = chatId ?? lease.firstChat?.id;
      if (workspaceId && invocation.prepareChatWorkspace) {
        lease.chatWorkspaceId = workspaceId;
      }
      // Shutdown or a revoked account ends the spare; that is not a cleanup fault.
      const ownerEnded = (error: unknown) => {
        const shutdownSignal = invocation.shutdownSignal;
        return (
          (shutdownSignal?.aborted && error === shutdownSignal.reason) ||
          (lifetime.signal.aborted && error === lifetime.signal.reason) ||
          isNativeWarmPreparationSuperseded(error) ||
          isRevokedNativeWarmAuthority(error)
        );
      };
      const endLease = (reason: "authority_ended" | "chat_closed" = "authority_ended") => {
        if (hotLeases.get(target) !== lease) {
          return;
        }
        noteMiss("revoked");
        lease.retire(reason);
      };
      const expire = (cause?: "workspace-lost" | "renewal-failed") => {
        if (hotLeases.get(target) !== lease) {
          return;
        }
        noteMiss(cause === "renewal-failed" ? "not-ready" : (cause ?? "expired"));
        if (
          (cause === "renewal-failed" ||
            (cause === "workspace-lost" ? !chatId && lease.accountCurrent() : draftActive)) &&
          !deferredHot.has(target)
        ) {
          deferredHot.set(target, {
            key,
            start:
              cause === undefined
                ? () => lease.refill("lease-expiry")
                : () =>
                    refill(
                      lease.prime === "startup" ? true : lease.prime,
                      true,
                      cause === "workspace-lost" ? "workspace-lost" : "lease-expiry",
                    ),
            expires: performance.now() + HOT_MISS_MS,
          });
        }
        lease.retire(
          cause === "workspace-lost"
            ? "workspace_missing"
            : cause === "renewal-failed"
              ? "renewal_failed"
              : "expired",
        );
        drainDeferredHot();
      };
      const armExpiry = () => {
        clearTimeout(timer);
        clearTimeout(draftRenewTimer);
        timer = setTimeout(expire, HOT_LEASE_MS).unref();
        draftRenewDue = false;
        if (!chatId) {
          draftRenewTimer = setTimeout(() => {
            draftRenewDue = true;
            if (draftActive) {
              void lease.renew();
            }
          }, DRAFT_RENEW_MS).unref();
        }
      };
      const monitor = (probe: NonNullable<NativeSession["probeWarmWorkspace"]>) => {
        statusTimer = setTimeout(() => {
          const signal = statusLifetime.signal;
          void (async () => {
            if (!lease.accountCurrent()) {
              endLease();
              return false;
            }
            if (invocation.chatStillOpen && !(await invocation.chatStillOpen(signal))) {
              endLease("chat_closed");
              return false;
            }
            return probe(signal);
          })()
            .catch((error: unknown) => {
              if (error instanceof MemberWorkerFailure && error.reason === "not-found") {
                return true;
              }
              if (!signal.aborted && ownerEnded(error)) {
                endLease();
                return false;
              }
              if (
                !signal.aborted &&
                !(error instanceof MemberWorkerFailure && error.reason === "not-ready") &&
                !(error instanceof MemberWorkerConnectionLost)
              ) {
                options.onCleanupError(error);
              }
              return false;
            })
            .then((settled) => {
              if (signal.aborted || hotLeases.get(target) !== lease) {
                return;
              }
              if (settled) {
                expire("workspace-lost");
              } else {
                monitor(probe);
              }
            })
            .catch(options.onCleanupError);
        }, HOT_STATUS_MS);
        statusTimer.unref();
      };
      hotLeases.set(target, lease);
      noteMiss(existing ? "replaced" : "not-ready");
      const started = lease.startedAt;
      const setupNotes: WarmSetupNote[] = [];
      let openingMarks: Partial<Record<ProtectedTurnMark, number>> = {};
      const startupFailure = (error: unknown) => {
        const diagnostic = nativeWorkerStartFailure(error, {
          step: workerStartupOperation((mark) => openingMarks[mark] !== undefined),
        });
        // A readiness probe can ask a spare to wait without attempting an exchange.
        return diagnostic?.errorClass === "worker_refusal" &&
          diagnostic.refusalReason === "not-ready" &&
          diagnostic.operation !== "native.exchange"
          ? undefined
          : diagnostic;
      };
      const { prepareChatWorkspace: prepareWarmChatWorkspace, ...warmInvocation } = invocation;
      const openSpare = (prepareJournal?: PrepareNativeJournal) => {
        openingMarks = {};
        return broker.openNativeCopilot(
          {
            ...warmInvocation,
            sessionId: lease.firstChat?.id ?? invocation.sessionId,
            signal: lifetime.signal,
            ...(chatId && { exactChat: true as const }),
            ...(workspaceId &&
              prepareWarmChatWorkspace && {
                prepareChatWorkspace: (signal: AbortSignal) =>
                  prepareWarmChatWorkspace(workspaceId, chatId === undefined, signal),
              }),
          },
          {
            type: "open",
            sessionId: randomUUID(),
            model,
            github,
            sparky: sparky ? { model: sparky.model } : null,
            prepareSdk: true,
            traceSdk,
          },
          sparky,
          (step, at = performance.now()) => {
            openingMarks[step] ??= at;
            if (step === "nativeWorkspaceReady") {
              setupNotes.push(["nativeWarmStartToWorkspaceMs", performance.now() - started]);
            } else if (step === "nativeStartAccepted") {
              setupNotes.push(["nativeWarmStartToNativeStartMs", performance.now() - started]);
            } else if (step === "nativeWorkerReady") {
              setupNotes.push(["nativeWarmStartToWorkerReadyMs", performance.now() - started]);
            } else if (step === "nativeSdkOpenExchangeStarted") {
              lease.sdkOpenStartedAt = at;
            } else if (step === "nativeSdkOpenReceipt") {
              lease.sdkOpenEndedAt = at;
            }
          },
          target,
          (...note) => setupNotes.push(note),
          prepareJournal,
        );
      };
      const prepareSpare = () =>
        !journal
          ? openSpare()
          : journal.generation === null
            ? openSpare(async () => ({ leaseId: randomUUID() }))
            : journal.withRestore(openSpare, lifetime.signal);
      const prepareWithRetry = async () => {
        const budget = new AbortController();
        const deadline = setTimeout(
          () => budget.abort(new DOMException("Warm worker retry budget expired.", "TimeoutError")),
          NATIVE_FRESH_WARM_BUDGET_MS,
        );
        deadline.unref();
        const signal = AbortSignal.any([lifetime.signal, budget.signal]);
        let refusal: MemberWorkerFailure | undefined;
        const noteRefusal = (error: MemberWorkerFailure) => {
          refusal = error;
          lease.workerFailure = startupFailure(error) ?? lease.workerFailure;
        };
        try {
          return await retryNativeWorkerCapacity(prepareSpare, signal, (error) => {
            if (
              error instanceof MemberWorkerFailure &&
              ((error.operation === "workspace.open" &&
                error.reason === "capacity" &&
                (refillMissing || prime === "startup")) ||
                (prime === "startup" &&
                  error.operation === "readiness.native" &&
                  error.reason === "not-ready"))
            ) {
              noteRefusal(error);
              return true;
            }
            return false;
          });
        } catch (error) {
          if (
            refusal &&
            budget.signal.aborted &&
            (error === budget.signal.reason ||
              (error instanceof Error && error.cause === budget.signal.reason))
          ) {
            throw refusal;
          }
          throw error;
        } finally {
          clearTimeout(deadline);
        }
      };
      const capacityBeforeAttempt = capacityEpochFor(target, "capacity");
      const usableBeforeAttempt = capacityEpochFor(target, "not-ready");
      const draftRetryBeforeAttempt = draftRetryEpoch;
      let retried = false;
      const preparation = (
        chatId === undefined || refillMissing ? prepareWithRetry() : prepareSpare()
      )
        .catch((error: unknown) => {
          const identity =
            error instanceof NativeJournalOpenFailure
              ? error.sdkFailure.identityFailure
              : undefined;
          const temporary =
            error instanceof MemberWorkerConnectionLost ||
            error instanceof MemberWorkerControlTimeout ||
            (error instanceof MemberWorkerFailure &&
              error.operation === "native.exchange" &&
              error.reason === "not-ready") ||
            (identity && (identity.kind !== "http" || identity.httpStatus >= 500));
          if (
            origin !== "journal-refresh" ||
            !temporary ||
            hotLeases.get(target) !== lease ||
            lifetime.signal.aborted ||
            !lease.accountCurrent()
          ) {
            throw error;
          }
          // The failed open settled its workspace before rejecting. Keep the
          // same lease so a Send can join the one replacement attempt.
          retried = true;
          lease.workerFailure = startupFailure(error);
          setupNotes.length = 0;
          lease.sdkOpenStartedAt = undefined;
          lease.sdkOpenEndedAt = undefined;
          return prepareSpare();
        })
        .then(async (session) => {
          if (hotLeases.get(target) === lease) {
            const readyMs = performance.now() - started;
            setupNotes.push(["nativeWarmStartToReadyMs", readyMs]);
            setupNotes.push(["nativeWarmPreparationMs", readyMs]);
            lease.setupNotes = setupNotes;
            lease.setupPhases = nativeWorkerPhaseTimings(openingMarks);
            lease.session = session;
            armExpiry();
            if (session.probeWarmWorkspace) {
              monitor(session.probeWarmWorkspace);
            }
          } else {
            await session.close();
          }
        })
        .catch((error) => {
          if (ownerEnded(error)) {
            endLease();
            return;
          }
          if (hotLeases.get(target) === lease) {
            if (
              !retried &&
              error instanceof MemberWorkerFailure &&
              (error.reason === "not-ready" || error.reason === "capacity")
            ) {
              if (error.reason === "not-ready" && error.operation === "readiness.native") {
                warmReadinessFailure = error;
              }
              noteMiss(error.reason, startupFailure(error) ?? lease.workerFailure);
              deferredHot.set(target, {
                key,
                start: () => lease.refill(),
                waiting: {
                  reason: error.reason,
                  ...(chatId === undefined && { draftRetryEpoch: draftRetryBeforeAttempt }),
                  epoch: error.reason === "capacity" ? capacityBeforeAttempt : usableBeforeAttempt,
                },
              });
              if (chatId === undefined) {
                scheduleDraftRetry();
              }
            } else {
              noteMiss("start-failed", startupFailure(error) ?? lease.workerFailure);
              options.onCleanupError(error);
            }
          } else if (!(error instanceof MemberWorkerFailure && error.reason === "capacity")) {
            options.onCleanupError(error);
          }
          lease.retire("authority_ended");
        })
        .finally(() => {
          warming.delete(target);
          reprioritizeControl();
          drainDeferredHot();
        });
      warming.set(target, preparation);
      reprioritizeControl();
      return preparation;
    },
    async takeReadyHot(
      invocation: NativeInvocation,
      binding: string,
      model: string,
      github: NativeOpening["github"],
      traceSdk?: true,
      journalGeneration?: string,
      noteSetup?: ProtectedTurnTimer["note"],
      markLookup?: ProtectedTurnTimer["at"],
      noteOrigin?: ProtectedTurnTimer["warmOrigin"],
      noteJoinedWarmPhases?: ProtectedTurnTimer["joinedWarmPhases"],
    ): Promise<
      | { outcome: "no-lease"; reason: HotMissReason; workerFailure?: ProtectedWorkerStartFailure }
      | { outcome: "binding-mismatch"; mismatch: HotMismatch }
      | { outcome: "ready"; session: NativeSession; workerFailure?: ProtectedWorkerStartFailure }
    > {
      const chatId =
        journalGeneration !== undefined || invocation.exactChat ? invocation.sessionId : undefined;
      const target = hotSlot(invocation.memberId, chatId);
      const keyParts = hotKeyParts(binding, github, traceSdk, journalGeneration);
      const key = hotLeaseKey(keyParts);
      const noLease = (reason?: HotMissReason) => {
        const previous = hotMisses.peek(target);
        if (reason) {
          hotMisses.set(target, {
            key,
            reason,
            origin: previous?.key === key ? previous.origin : undefined,
            hintAt: previous?.key === key ? previous.hintAt : undefined,
          });
        }
        const miss = hotMisses.peek(target);
        if (miss?.key !== key) {
          return { outcome: "no-lease", reason: miss ? "replaced" : "not-requested" } as const;
        }
        if (miss.origin) {
          noteOrigin?.(miss.origin, miss.hintAt);
        }
        return {
          outcome: "no-lease",
          reason: miss.reason,
          ...(miss.workerFailure && { workerFailure: miss.workerFailure }),
        } as const;
      };
      let lease = hotLeases.get(target);
      let joined = false;
      const queued = deferredHot.get(target);
      if (
        !lease &&
        chatId &&
        queued?.key === key &&
        queued.expires !== undefined &&
        queued.expires > performance.now()
      ) {
        // Join the queued replacement, not arbitrary capacity retries. The old
        // open or close settles before the broker can dispatch the next lease.
        const retiring = [...scopes]
          .filter((scope) => scope.warm === target)
          .flatMap((scope) => (scope.closing ? [scope.closing] : []));
        const opening = warming.get(target);
        if (opening) {
          retiring.push(opening);
        }
        if (retiring.length) {
          joined = true;
          markLookup?.("nativeHotLookupPending");
          const waitStarted = performance.now();
          const leaveWarmup = joinWarmup(target);
          try {
            await racePromiseWithAbortSignal(
              Promise.allSettled(retiring),
              invocation.signal,
              (aborted) => aborted.reason,
            );
          } finally {
            leaveWarmup();
            noteSetup?.("nativeWarmWaitRetirementMs", performance.now() - waitStarted);
          }
          invocation.signal.throwIfAborted();
          invocation.assertCurrent();
          lease = hotLeases.get(target);
        }
      }
      if (!lease) {
        return noLease();
      }
      if (lease.origin) {
        noteOrigin?.(lease.origin, lease.hintAt);
      }
      const reservedForAnotherChat = (candidate: HotLease) =>
        Boolean(
          candidate.chatWorkspaceId !== invocation.chatWorkspace?.chatId ||
          ((invocation.firstChatId || candidate.firstChat?.taken) &&
            candidate.firstChat?.id !== invocation.firstChatId),
        );
      if (reservedForAnotherChat(lease)) {
        return { outcome: "binding-mismatch", mismatch: "other-chat" };
      }
      const claimParts = hotClaimParts(lease.keyParts, keyParts);
      if (
        lease.key !== hotLeaseKey(claimParts) ||
        (model.startsWith("sparky/")
          ? model !== `sparky/${lease.sparkyModel ?? ""}`
          : lease.sparkyOnly)
      ) {
        return { outcome: "binding-mismatch", mismatch: hotMismatch(lease.keyParts, claimParts) };
      }
      if (!lease.accountCurrent()) {
        lease.retire("authority_ended");
        return noLease("revoked");
      }
      const preparation = warming.get(target);
      noteSetup?.("nativeWarmStartToLookupMs", performance.now() - lease.startedAt);
      if (!lease.session && preparation) {
        joined = true;
        markLookup?.("nativeHotLookupPending");
        const waitStarted = performance.now();
        // Join the existing open; see "fresh and reopened Sends claim separate workers".
        lease.waitingClaims++;
        const leaveWarmup = joinWarmup(target);
        try {
          await racePromiseWithAbortSignal(
            preparation,
            invocation.signal,
            (aborted) => aborted.reason,
          );
        } finally {
          leaveWarmup();
          lease.waitingClaims--;
          const waitEnded = performance.now();
          const sdkStart = lease.sdkOpenStartedAt ?? waitEnded;
          const sdkEnd = lease.sdkOpenEndedAt ?? waitEnded;
          noteSetup?.(
            chatId === undefined ? "new_worker_starting" : "exact_worker_starting",
            waitEnded - waitStarted,
          );
          noteSetup?.(
            "nativeWarmWaitBeforeSdkMs",
            Math.max(0, Math.min(waitEnded, sdkStart) - waitStarted),
          );
          noteSetup?.(
            "nativeWarmWaitSdkOpenMs",
            Math.max(0, Math.min(waitEnded, sdkEnd) - Math.max(waitStarted, sdkStart)),
          );
        }
        invocation.signal.throwIfAborted();
        invocation.assertCurrent();
        if (hotLeases.get(target) !== lease) {
          return noLease();
        }
        if (reservedForAnotherChat(lease)) {
          return { outcome: "binding-mismatch", mismatch: "other-chat" };
        }
        if (!lease.accountCurrent()) {
          lease.retire("authority_ended");
          return noLease("revoked");
        }
        if (lease.origin && lease.hintAt !== undefined) {
          noteOrigin?.(lease.origin, lease.hintAt);
        }
      }
      if (!lease.session) {
        return noLease();
      }
      lease.retire("taken");
      if (
        invocation.firstChatId &&
        pendingFirstChatIds.get(invocation.memberId) === invocation.firstChatId
      ) {
        pendingFirstChatIds.delete(invocation.memberId);
      }
      const session = lease.session;
      if (noteSetup) {
        for (const entry of lease.setupNotes ?? []) {
          noteSetup(...entry);
        }
      }
      return {
        outcome: "ready",
        ...(lease.workerFailure && { workerFailure: lease.workerFailure }),
        session: {
          ...session,
          async claim(current, resolveSparkyCredential, noteRefusal) {
            const claimed = await session.claim(current, resolveSparkyCredential, noteRefusal);
            if (claimed && !hotLeases.has(target)) {
              hotMisses.set(target, { key, reason: "after-claim", origin: "after-claim" });
            }
            if (claimed) {
              if (joined && lease.setupPhases) {
                noteJoinedWarmPhases?.(lease.setupPhases);
              }
              drainDeferredHot();
            }
            // Refill at handoff; see "fresh and reopened Sends claim separate workers".
            if (chatId === undefined && !hotLeases.has(target) && !deferredHot.has(target)) {
              lease.refill("after-claim");
            }
            return claimed;
          },
        },
      };
    },
    async openNativeCopilot(
      { warmAlternate, ...invocation }: NativeInvocation,
      opening: NativeOpening,
      sparky?: Parameters<typeof openMemberWorkerNativeSession>[0]["sparky"],
      markSetup?: Parameters<typeof openMemberWorkerNativeSession>[0]["markSetup"],
      warm?: string,
      noteSetup?: Parameters<typeof openMemberWorkerNativeSession>[0]["noteSetup"],
      prepareJournal?: PrepareNativeJournal,
    ): Promise<NativeSession> {
      markSetup?.("nativeReadinessStarted");
      const control = options.control;
      if (!control || closed || testAdmission) {
        unavailable();
      }
      if (
        failure?.error instanceof MemberWorkerFailure &&
        failure.error.reason === "filesystem-unavailable"
      ) {
        throw failure.error;
      }
      if (failure) {
        unavailable();
      }
      let awaitingForegroundAdmission = !warm;
      if (awaitingForegroundAdmission) {
        foregroundNativeOpens++;
      }
      const releaseForegroundAdmission = () => {
        if (awaitingForegroundAdmission) {
          awaitingForegroundAdmission = false;
          if (--foregroundNativeOpens === 0) {
            drainDeferredHot();
          }
        }
      };
      try {
        const { assertCurrent, signal } = invocation;
        const probeNative = (probeSignal: AbortSignal) =>
          nativeReadiness(
            assertCurrent,
            AbortSignal.any([probeSignal, AbortSignal.timeout(15_000)]),
            warm,
          );
        const pendingWarmFailure = warm && warmReadinessFailure;
        const readinessFailure = warmReadinessFailure;
        let needsGuestReadiness = !ready || Boolean(readinessFailure);
        const native = warm
          ? await probeNative(signal)
          : await waitForWorkerReadiness(
              async (probeSignal) => {
                if (needsGuestReadiness) {
                  await probeGuestReadiness(assertCurrent, probeSignal);
                  if (closed || failure || testAdmission) {
                    unavailable();
                  }
                  ready = true;
                  needsGuestReadiness = false;
                  if (warmReadinessFailure === readinessFailure) {
                    warmReadinessFailure = undefined;
                  }
                }
                return await probeNative(probeSignal);
              },
              assertCurrent,
              signal,
              readinessFailure instanceof MemberWorkerConnectionLost,
            );
        if (testAdmission) {
          unavailable();
        }
        const { sdkCache, ...frame } = opening;
        if (prepareJournal) {
          if (sdkCache || frame.traceSdk || !native.bootGeneration) {
            throw new MemberWorkerFailure("not-ready", "readiness.nativeJournal");
          }
          await request(
            {
              version,
              requestId: randomUUID(),
              op: "readiness.nativeJournal",
              includeBootGeneration: true,
              journalRouting: true,
            },
            {
              ready: Type.Literal(true),
              bootGeneration: Type.Literal(native.bootGeneration),
              journalRouting: Type.Literal(true),
            },
            assertCurrent,
            AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
            undefined,
            warm,
          );
        }
        if (sdkCache && sdkCache !== "seed" && !native.sdkCache) {
          throw new NativeSdkCacheMiss();
        }
        if (warm && !native.warmAdmission) {
          throw new MemberWorkerFailure("not-ready");
        }
        if (pendingWarmFailure && warmReadinessFailure === pendingWarmFailure) {
          warmReadinessFailure = undefined;
        }
        ready = true;
        markSetup?.("nativeReadinessReady");
        const scope = openScope(
          { ...invocation, runId: randomUUID() },
          {
            native: true,
            bootGeneration: native.bootGeneration,
            memoryAdmission: native.memoryAdmission,
            warm,
            exactWarm: invocation.exactChat,
            backgroundRun: warm ? undefined : invocation.backgroundRun,
          },
        );
        let chatWorkspace = invocation.chatWorkspace;
        let journal: (NativeJournalOptions & { sdkSessionId?: string }) | undefined;
        let restoredJournal: NativeSession["restoredJournal"];
        let freshJournal: NativeSession["freshJournal"];
        const preparationMarks: Partial<Record<ProtectedTurnMark, number>> | undefined =
          warm && options.onNativeExchangeFailed ? {} : undefined;
        const mark = preparationMarks
          ? (step: ProtectedTurnMark, at = performance.now()) => {
              preparationMarks[step] ??= at;
              markSetup?.(step, at);
            }
          : markSetup;
        try {
          if (prepareJournal && native.bootGeneration) {
            const bootGeneration = native.bootGeneration;
            const jobId = randomUUID();
            const fence = () => {
              owned(scope);
              return { bootGeneration, workspaceId: scope.workspaceId, jobId };
            };
            const worker = fence();
            const { lease, ...journalOptions } = await prepareJournal(worker, fence);
            journal = { ...journalOptions, jobId };
            const bytes =
              journal.restore?.files.reduce((total, file) => total + file.bytes, 0) ?? 0;
            scope.journalScratch = { bytes, fork: invocation.journalFork, note: noteSetup };
            noteSetup?.("journalBytes", bytes);
            if (warm) {
              if (journal.restore && journal.sdkSessionId && lease) {
                restoredJournal = { worker, readWorkerFence: fence, restoredLease: lease };
              } else if (!journal.restore && !journal.sdkSessionId && !lease) {
                freshJournal = { worker, readWorkerFence: fence, preparedLeaseId: journal.leaseId };
              } else {
                throw new MemberWorkerFailure("not-ready", "readiness.nativeJournal");
              }
            }
          }
          await (warm
            ? open(
                scope,
                mark && {
                  beforeExchange: () => mark("nativeWorkspaceOpenExchangeStarted"),
                  dispatched: () => mark("nativeWorkspaceOpenDispatched"),
                },
              )
            : openNativeWorkspace(scope, mark));
          mark?.("nativeWorkspaceReady");
          if (invocation.prepareChatWorkspace) {
            const prepared = await track(
              scope,
              invocation.prepareChatWorkspace(scope.lifetime.signal).then((workspace) => {
                scope.releaseChatWorkspace = workspace.release;
                return workspace;
              }),
            );
            scope.lifetime.signal.throwIfAborted();
            assertCurrent();
            chatWorkspace = prepared.workspace;
          }
        } catch (error) {
          try {
            await close(scope);
          } catch (cleanupError) {
            throw new MemberWorkerRetirementError(error, cleanupError);
          }
          throw error;
        }
        let warmControlWaitMs: number | undefined;
        const session = await openMemberWorkerNativeSession({
          opening: {
            ...frame,
            ...(native.sdkCache && { sdkCache }),
            ...(journal?.sdkSessionId && { sessionId: journal.sdkSessionId }),
          },
          relayContextTiers: native.contextTiers === true,
          warm: warm ? true : undefined,
          warmAlternate,
          residentAdmission: journal ? undefined : native.residentAdmission,
          journal,
          chatWorkspace,
          sparky,
          markSetup: mark,
          onStartAccepted:
            awaitingForegroundAdmission && native.memoryAdmission && native.warmAdmission
              ? releaseForegroundAdmission
              : undefined,
          noteSetup,
          onExchangeFailure: options.onNativeExchangeFailed
            ? (phase, diagnostic) =>
                options.onNativeExchangeFailed?.(
                  phase,
                  diagnostic,
                  invocation.warmOrigin,
                  preparationMarks && phase !== "session"
                    ? nativeWorkerPhaseTimings(preparationMarks, { phase, at: performance.now() })
                    : undefined,
                )
            : undefined,
          workspaceId: scope.workspaceId,
          authority: { ...invocation, signal: scope.lifetime.signal },
          settleWorkspace: () => close(scope),
          onCleanupError: options.onCleanupError,
          control: {
            exchange(operation, assertOperationCurrent, operationSignal, onDispatch) {
              const assertOwned = () => {
                owned(scope);
                assertOperationCurrent();
              };
              assertOwned();
              return track(
                scope,
                exchange(
                  {
                    ...operation,
                    ...(scope.bootGeneration && { expectedBootGeneration: scope.bootGeneration }),
                  },
                  assertOwned,
                  operationSignal,
                  onDispatch,
                  scope.warm
                    ? warmControl(
                        scope.warm,
                        operation.op !== "native.claim",
                        noteSetup &&
                          ((milliseconds) => {
                            warmControlWaitMs = (warmControlWaitMs ?? 0) + milliseconds;
                          }),
                      )
                    : scope.backgroundRun
                      ? { backgroundRun: true }
                      : undefined,
                ),
              );
            },
          },
        });
        if (warm) {
          scope.warmPrepared = true;
          if (warmControlWaitMs !== undefined) {
            noteSetup?.("nativeWarmControlWaitMs", warmControlWaitMs);
          }
        }
        if (!warm && !session.holdResident) {
          return session;
        }
        const holdResident = session.holdResident;
        return {
          ...session,
          ...(restoredJournal && { restoredJournal }),
          ...(freshJournal && { freshJournal }),
          ...(holdResident && {
            async holdResident() {
              const held = await holdResident();
              if (held) {
                owned(scope);
                scope.removeAbort();
                scope.nativeResidentIdle = true;
                scope.invocation = {
                  memberId: scope.invocation.memberId,
                  sessionId: scope.invocation.sessionId,
                  runId: scope.invocation.runId,
                  // An idle workspace holds custody but no current turn authority.
                  assertCurrent: unavailable,
                  revalidate: async () => unavailable(),
                  signal: scope.lifetime.signal,
                };
              }
              return held;
            },
          }),
          async claim(current, resolveSparkyCredential, noteRefusal) {
            if (scope.nativeResidentIdle) {
              if (scope.closed) {
                await close(scope);
                noteRefusal?.("workspace-retired");
                return false;
              }
              current.signal.throwIfAborted();
              current.assertCurrent();
              scope.invocation = {
                ...scope.invocation,
                signal: current.signal,
                assertCurrent: current.assertCurrent,
                revalidate: current.revalidate,
              };
              const abort = () => void close(scope).catch(options.onCleanupError);
              current.signal.addEventListener("abort", abort, { once: true });
              scope.removeAbort = () => current.signal.removeEventListener("abort", abort);
              scope.nativeResidentIdle = undefined;
            }
            let claimed: boolean;
            try {
              claimed = await session.claim(current, resolveSparkyCredential, noteRefusal);
            } catch (error) {
              if (
                !scope.bootGeneration ||
                !(error instanceof MemberWorkerFailure) ||
                error.operation !== "native.claim" ||
                error.reason !== "not-ready"
              ) {
                throw error;
              }
              await close(scope);
              if (!scope.retiredBoot) {
                throw error;
              }
              current.signal.throwIfAborted();
              current.assertCurrent();
              noteRefusal?.("worker-boot-replaced");
              return false;
            }
            if (claimed) {
              if (scope.warm) {
                scope.warm = undefined;
                scope.removeAbort();
                scope.invocation = { ...scope.invocation, ...current };
                const abort = () => void close(scope).catch(options.onCleanupError);
                current.signal.addEventListener("abort", abort, { once: true });
                scope.removeAbort = () => current.signal.removeEventListener("abort", abort);
                if (current.signal.aborted) {
                  abort();
                }
              }
            }
            return claimed;
          },
        };
      } finally {
        releaseForegroundAdmission();
      }
    },
    closeTurn,
    releaseTurn,
    shutdown,
  };

  function openScope(
    invocation: ScriptInvocation,
    {
      native,
      bootGeneration,
      memoryAdmission,
      warm,
      exactWarm,
      backgroundRun,
    }: Pick<
      Scope,
      "native" | "bootGeneration" | "memoryAdmission" | "warm" | "exactWarm" | "backgroundRun"
    > = {},
  ) {
    if (!ready || closed || failure || (invocation.networkless && !networklessReady)) {
      unavailable();
    }
    invocation.assertCurrent();
    invocation.signal.throwIfAborted();
    if (revokedTurns.has(turnKey(invocation))) {
      unavailable();
    }
    if (!invocation.memberId || !invocation.sessionId || !invocation.runId) {
      invalid();
    }
    // A parked receipt must keep its opaque member binding after the last workspace closes.
    const key = createHmac("sha256", memberKeySecret).update(invocation.memberId).digest("hex");
    const memberKey = `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
    const workspaceId = randomUUID();
    invocation.signal.throwIfAborted();
    invocation.assertCurrent();
    const scope: Scope = {
      invocation: Object.freeze({ ...invocation }),
      workspaceId,
      memberKey,
      native,
      bootGeneration,
      memoryAdmission,
      warm,
      exactWarm,
      backgroundRun,
      opened: false,
      closed: false,
      busy: false,
      removeAbort: () => {},
      lifetime: new AbortController(),
      operations: new Set(),
    };
    scopes.add(scope);
    const abort = () => {
      void close(scope).catch(options.onCleanupError);
    };
    invocation.signal.addEventListener("abort", abort, { once: true });
    scope.removeAbort = () => invocation.signal.removeEventListener("abort", abort);
    return scope;
  }

  function openSession(invocation: ScriptInvocation) {
    const scope = openScope(invocation);
    let executions = 0;
    const bindings: ScriptBindings = {
      async read(input) {
        if (!isTemporaryRead(input)) {
          invalid();
        }
        return fileOperation(scope, () =>
          readText(scope, {
            op: "workspace.read",
            path: input.path,
            offset: input.offset ?? 0,
            limit: input.limit ?? chunkBytes,
          }),
        );
      },
      async write(input) {
        if (!isTemporaryWrite(input)) {
          invalid();
        }
        const bytes = Buffer.from(input.text, "utf8");
        if (bytes.length > chunkBytes) {
          throw new ProtectedError(
            422,
            "script_invalid",
            "Temporary file text exceeds 48 KiB in UTF-8. Write a smaller file.",
          );
        }
        return fileOperation(scope, () => write(scope, input.path, bytes));
      },
      async execute(input) {
        if (!isScriptExecute(input)) {
          invalid();
        }
        await check(scope);
        if (scope.busy || (scope.job && !scope.job.status.settled)) {
          conflict("Wait for this run's current script or file operation to settle.");
        }
        if (executions >= 256 || pending.length >= 16) {
          conflict("The script execution budget or queue is full.");
        }
        scope.busy = true;
        try {
          await openScriptWorkspace(scope);
          await check(scope);
          const jobId = randomUUID();
          const jobRequest: Job["request"] = {
            op: scope.invocation.networkless ? "workspace.executeLocal" : "workspace.execute",
            jobId,
            language: input.language,
            path: input.path,
          };
          await check(scope);
          executions++;
          const job: Job = {
            request: jobRequest,
            scope,
            status: emptyStatus("queued"),
          };
          scope.job = job;
          pending.push(job);
          await dispatch();
          await check(scope);
          if (failure) {
            unavailable();
          }
          return { ...job.status };
        } finally {
          scope.busy = false;
        }
      },
      async status() {
        currentInvocation(scope);
        await scope.invocation.revalidate();
        currentInvocation(scope);
        if (!scope.job) {
          conflict("This run has no script execution.");
        }
        if (active.has(scope.job) && !scope.closed && !failure) {
          await refresh(scope.job);
        }
        currentInvocation(scope);
        return { ...scope.job.status };
      },
      async output(input) {
        if (!isScriptOutput(input)) {
          invalid();
        }
        await check(scope);
        if (!scope.job?.status.settled) {
          conflict("Wait for this run's script to settle.");
        }
        const jobId = scope.job.request.jobId;
        return fileOperation(scope, () =>
          readText(scope, {
            op: "workspace.output",
            jobId,
            offset: input.offset ?? 0,
            limit: input.limit ?? chunkBytes,
          }),
        );
      },
    };
    return {
      bindings,
      close: () => close(scope),
    };
  }

  async function closeTurn(invocation: { memberId: string; runId: string }) {
    const key = turnKey(invocation);
    revokedTurns.add(key);
    const results = await Promise.allSettled(
      [...scopes].filter((scope) => turnKey(scope.invocation) === key).map((scope) => close(scope)),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) {
      for (const error of errors) {
        options.onCleanupError(error);
      }
      throw new ProtectedError(
        503,
        "script_cleanup_pending",
        "The script worker has not confirmed cleanup. Execution remains unavailable. Retry Stop or ask the operator to recover the worker.",
      );
    }
  }
  function releaseTurn(invocation: { memberId: string; runId: string }) {
    const key = turnKey(invocation);
    if (![...scopes].some((scope) => turnKey(scope.invocation) === key)) {
      revokedTurns.delete(key);
    }
  }
  async function shutdown() {
    closed = true;
    ready = false;
    scriptsReady = false;
    hotMisses.clear();
    deferredHot.clear();
    clearTimeout(draftRetryTimer);
    pendingFirstChatIds.clear();
    for (const lease of hotLeases.values()) {
      lease.retire("authority_ended");
    }
    const results = await Promise.allSettled([...scopes].map((scope) => close(scope)));
    const network = await Promise.allSettled([networkPolicy.restart()]);
    results.push(...network);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) {
      throw new AggregateError(errors, "Temporary script cleanup did not settle.");
    }
  }
  return broker;
}

export type ProtectedScriptBroker = ReturnType<typeof createProtectedScriptBroker>;
export type ProtectedScriptSession = ReturnType<ProtectedScriptBroker["openSession"]>;
export type ProtectedScriptTestAdmission = Awaited<ReturnType<ProtectedScriptBroker["admitTest"]>>;
