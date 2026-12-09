import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldControl, setTimeout as pause } from "node:timers/promises";
import { ProtectedFileMutationResponseSchema } from "@openclaw/gateway-protocol/protected";
import { Type, type Static, type TObject, type TProperties } from "typebox";
import { Value } from "typebox/value";
import type { ProtectedWorkerStartFailure } from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { racePromiseWithAbortSignal } from "../../src/infra/abort-signal.js";
import { LruCache } from "../../src/infra/lru-cache.js";
import { wrapExternalContent } from "../../src/security/external-content.js";
import { ProtectedError } from "./errors.js";
import type { AlcoveFileBindings } from "./files/contract.js";
import { createMemberNetworkChannel } from "./member-network/channel.js";
import type { NetworkRevocation } from "./member-network/contract.js";
import { NetworkFailure } from "./member-network/io.js";
import { createMemberNetworkPolicy } from "./member-network/policy.js";
import { createScriptBufferBudget, type ScriptBufferReservation } from "./member-script-buffers.js";
import {
  MEMBER_WORKER_VERSION as version,
  MEMBER_WORKER_CHUNK_BYTES as chunkBytes,
  MEMBER_WORKER_ORCHESTRATION_PROOF_MS,
  MEMBER_WORKER_TEXT_BYTES as maxTextBytes,
  OWNER_MEMBER_CONTEXT_TOOL,
  OWNER_RESEARCH_TOOL,
  OWNER_WEB_FETCH_TOOL,
  isOwnerPublicWebTool,
  OWNER_WORKER_EXTENDED_PROMPT,
  MemberWorkerConnectionLost,
  MemberWorkerFailure,
  MemberWorkerAdmissionFailure,
  nativeWorkerStartFailure,
  decodeMemberWorkerChunk,
  parseMemberWorkerResponse,
  readFields,
  statusFields,
  type MemberWorkerControl,
  type MemberWorkerRequest,
  type WorkspaceRequest,
} from "./member-worker-contract.js";
import {
  NativeSdkCacheMiss,
  openMemberWorkerNativeSession,
  retryNativeWorkerCapacity,
  type NativeSession,
} from "./member-worker-native-session.js";
import {
  createOwnerWorkerInference,
  type OwnerAutomationTool,
} from "./member-worker-owner-inference.js";
import { exchangeOwnerWorkerTurn } from "./member-worker-owner-turn.js";
import { ownerSdkConnectorDefinitions } from "./owner-sdk-connectors.js";
import {
  isScriptExecute,
  isScriptInput,
  isScriptOutput,
  isScriptPublish,
  isTemporaryEdit,
  isTemporaryRead,
  isTemporaryWrite,
  ownerScriptTools,
  SCRIPT_WORKSPACE_BUSY,
  type OwnerScriptToolName,
  type ScriptBindings,
  type ScriptStatus,
  type ScriptText,
  type ScriptPublish,
} from "./script-tools/contract.js";
import type { ProtectedTurnTimer } from "./turn-timing.js";

const maxInputsBytes = 2 * 1024 * 1024;
export type ScriptInvocation = {
  memberId: string;
  sessionId: string;
  runId: string;
  networkless?: true;
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
  /** Exact server-admitted current input bytes, not a metadata or library grant. */
  inputs: readonly { id: string; bytes: Uint8Array }[];
  files?: AlcoveFileBindings;
};
export type OwnerScriptEvent = {
  name: OwnerScriptToolName;
  callId: string;
} & ({ phase: "start" } | { phase: "result"; status?: ScriptStatus; failed: boolean });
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
type Scope = {
  invocation: ScriptInvocation;
  workspaceId: string;
  memberKey: string;
  parent?: Scope;
  native?: true;
  bootGeneration?: string;
  retiredBoot?: true;
  memoryAdmission?: true;
  warm?: string;
  warmPrepared?: true;
  nativeResidentIdle?: true;
  inputs: Map<string, Buffer>;
  inputReservation: ScriptBufferReservation;
  opened: boolean;
  opening?: Promise<void>;
  warmOpenNotReady?: true;
  ownerReplySettled?: boolean;
  closed: boolean;
  closing?: Promise<void>;
  warmCleanup?: ReturnType<typeof setTimeout>;
  busy: boolean;
  lifetime: AbortController;
  operations: Set<Promise<unknown>>;
  job?: Job;
  removeAbort: () => void;
};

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
>;
type NativeOpening = Parameters<typeof openMemberWorkerNativeSession>[0]["opening"];
type NativeJournalOptions = NonNullable<
  Parameters<typeof openMemberWorkerNativeSession>[0]["journal"]
>;
type NativeJournalFence = { bootGeneration: string; workspaceId: string; jobId: string };
type PrepareNativeJournal = (
  worker: NativeJournalFence,
  readWorkerFence: () => NativeJournalFence,
  reservedLeaseId?: string,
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
type WarmSelection = {
  model: string;
  journal: WarmNativeJournal;
  authority: Pick<NativeInvocation, "assertCurrent" | "revalidate">;
};
type HotMissReason =
  | "host-busy"
  | "unavailable"
  | "capacity"
  | "not-ready"
  | "start-failed"
  | "after-claim";
type WarmSetupNote = Parameters<ProtectedTurnTimer["note"]>;
const HOT_MISS_MS = 30_000;
// Bound host custody to the guest's native idle lifecycle, not a separate warm window.
const HOT_LEASE_MS = 600_000;
const HOT_MISS_LIMIT = 64;
type HotLease = {
  key: string;
  bind?: (key: string, selection: WarmSelection) => void;
  unboundAccountKey?: string;
  waitingClaims: number;
  startedAt: number;
  renewAtExpiry?: true;
  prime?: true;
  journalGeneration?: string;
  accountCurrent(): boolean;
  refill(): void;
  refillEmpty(): void;
  retire(cancelPreparation?: boolean): void;
  disarm(): void;
  session?: NativeSession;
  setupNotes?: WarmSetupNote[];
};

function hotLeaseKey(
  binding: string,
  model: string,
  github: NativeOpening["github"],
  traceSdk?: true,
  journalGeneration?: string,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        binding,
        model.startsWith("sparky/") ? model : "copilot",
        github,
        traceSdk,
        journalGeneration,
      ]),
    )
    .digest("hex");
}

function matchesStartupHotLease(
  lease: HotLease,
  startupBinding: string | undefined,
  model: string,
  github: NativeOpening["github"],
  traceSdk?: true,
  journalGeneration?: string,
) {
  return (
    startupBinding !== undefined &&
    !traceSdk &&
    journalGeneration === undefined &&
    lease.key === hotLeaseKey(startupBinding, model, github)
  );
}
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

export function createProtectedScriptBroker(options: {
  control?: MemberWorkerControl;
  enabled?: boolean;
  ownerCopilotEnabled?: boolean;
  /** Cleanup failures stay visible and retain custody. The listener records these failures. */
  onCleanupError: (error: unknown) => void;
}) {
  const scopes = new Set<Scope>();
  const pendingNativeOpens: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const memberKeySecret = randomBytes(32);
  const hotLeases = new Map<string, HotLease>();
  const hotMisses = new LruCache<{
    reason: HotMissReason;
    expires: number;
    workerFailure?: ProtectedWorkerStartFailure;
  }>(HOT_MISS_LIMIT);
  const lastHotClaim = new LruCache<number>(HOT_MISS_LIMIT);
  const deferredHot = new Map<
    string,
    {
      key: string;
      start(): void;
      expires?: number;
      waiting?: { reason: "capacity" | "not-ready"; epoch: number };
    }
  >();
  const warming = new Map<string, Promise<void>>();
  let capacityRelease: { epoch: number; failedWarmMember?: string } = { epoch: 0 };
  let previousDistinctReleaseEpoch = 0;
  let lastUsableReleaseEpoch = 0;
  const capacityEpochFor = (memberId: string, reason: "capacity" | "not-ready") =>
    reason === "not-ready"
      ? lastUsableReleaseEpoch
      : capacityRelease.failedWarmMember === memberId
        ? previousDistinctReleaseEpoch
        : capacityRelease.epoch;
  let warmReadinessFailure: MemberWorkerConnectionLost | MemberWorkerFailure | undefined;
  let foregroundNativeOpens = 0;
  function hasWarmScope(memberId: string) {
    return [...scopes].some((scope) => scope.warm && scope.invocation.memberId === memberId);
  }
  function drainDeferredHot() {
    if (foregroundNativeOpens || testAdmission) {
      return;
    }
    const now = performance.now();
    for (const memberId of deferredHot.keys()) {
      const hint = deferredHot.get(memberId);
      if (!hint || (hint.expires !== undefined && now >= hint.expires)) {
        deferredHot.delete(memberId);
      } else if (
        (!hint.waiting || hint.waiting.epoch < capacityEpochFor(memberId, hint.waiting.reason)) &&
        !warming.has(memberId) &&
        !hasWarmScope(memberId)
      ) {
        deferredHot.delete(memberId);
        hint.start();
      }
    }
  }
  const pending: Job[] = [];
  const active = new Set<Job>();
  const revokedTurns = new Set<string>();
  const buffers = createScriptBufferBudget();
  const networkPolicy = createMemberNetworkPolicy();
  let closed = false;
  let ready = false;
  let scriptsReady = false;
  let dispatching = false;
  let failure: unknown;
  let testAdmission: object | undefined;
  let networklessReady = false;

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
    const reply = await options.control.exchange(
      operation,
      assertCurrent,
      signal,
      undefined,
      healthProbe ? { healthProbe: true } : undefined,
    );
    assertCurrent();
    signal.throwIfAborted();
    parseMemberWorkerResponse(operation, { ready: Type.Literal(true) }, reply);
  }

  async function waitForNativeReadiness(
    assertCurrent: () => void,
    signal?: AbortSignal,
    recoveringWarmConnection = false,
  ) {
    const boot = new AbortController();
    const deadline = setTimeout(() => boot.abort(new MemberWorkerFailure("not-ready")), 120_000);
    const readinessSignal = signal ? AbortSignal.any([signal, boot.signal]) : boot.signal;
    try {
      // Only this read-only probe retries a disconnected worker during warm recovery.
      // An uncertain workspace or Job request is never replayed.
      for (;;) {
        readinessSignal.throwIfAborted();
        try {
          await probeGuestReadiness(assertCurrent, readinessSignal);
          return;
        } catch (error) {
          if (
            !(error instanceof MemberWorkerFailure && error.reason === "not-ready") &&
            !(recoveringWarmConnection && error instanceof MemberWorkerConnectionLost)
          ) {
            throw error;
          }
          await pause(250, undefined, { signal: readinessSignal });
          assertCurrent();
        }
      }
    } finally {
      clearTimeout(deadline);
    }
  }

  async function exchange(
    operation: MemberWorkerRequest,
    assertCurrent: () => void,
    signal?: AbortSignal,
    onDispatch?: () => void,
    warmLease?: { id: string; background: boolean },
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
      );
    } catch (error) {
      if (warmLease?.background && error instanceof MemberWorkerConnectionLost) {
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
        await waitForNativeReadiness(assertCurrent, preparation?.signal);
        ready = true;
      }
      assertCurrent();
      scriptsReady = true;
    } catch (error) {
      failure = error;
      throw error;
    }
  }

  async function request<T extends TProperties>(
    operation: MemberWorkerRequest,
    fields: T,
    assertCurrent: () => void,
    signal?: AbortSignal,
    onDispatch?: () => void,
    warm?: string,
  ): Promise<Static<TObject<T>>> {
    assertCurrent();
    const value = await exchange(
      operation,
      assertCurrent,
      signal,
      onDispatch,
      warm ? { id: warm, background: true } : undefined,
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
    if (scope.parent) {
      owned(scope.parent);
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
    assertReleaseCurrent?: () => void,
    onDispatch?: () => void,
  ) {
    const settleNativeOpen =
      operation.op === "workspace.open" && scope.native && (scope.memoryAdmission || scope.warm);
    const beforeDispatch = settleNativeOpen ? new AbortController() : undefined;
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
        assertReleaseCurrent?.();
      },
      // A dispatched open can still allocate a workspace. Keep its receipt for cleanup
      // even if the turn or spare is cancelled. open() rechecks custody before using it.
      cleanup ? undefined : (beforeDispatch?.signal ?? scope.lifetime.signal),
      settleNativeOpen
        ? () => {
            onDispatch?.();
            sent = true;
            abortBeforeDispatch?.[Symbol.dispose]();
          }
        : onDispatch,
      scope.warm,
    );
    return track(
      scope,
      abortBeforeDispatch
        ? operationPromise.finally(() => abortBeforeDispatch[Symbol.dispose]())
        : operationPromise,
    );
  }

  function workspaceCapacity(error: unknown): error is MemberWorkerFailure {
    return (
      error instanceof MemberWorkerFailure &&
      error.operation === "workspace.open" &&
      error.reason === "capacity"
    );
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
          if (scope.native && scope.memoryAdmission && item.closing) {
            // The guest still charges the old workspace until its close settles.
            continue;
          }
          await close(item);
          await check(scope);
        }
      }
      const pendingCleanup = [...scopes]
        .filter((item) => item.closed && item.opened && item.ownerReplySettled)
        .map((item) => close(item).catch(options.onCleanupError));
      if (useHostLimit && [...scopes].filter((item) => item.opened || item.opening).length >= 2) {
        if (pendingCleanup.length) {
          await Promise.all(pendingCleanup);
          await check(scope);
        }
        while ([...scopes].filter((item) => item.opened || item.opening).length >= 2) {
          const resident = [...scopes].find((item) => item.nativeResidentIdle && item.opened);
          if (!resident) {
            break;
          }
          await close(resident);
          await check(scope);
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
            throw new MemberWorkerFailure("capacity");
          }
          conflict("Two temporary workspaces are already resident. Close a turn before retrying.");
        }
        scope.opening = (async () => {
          let dispatched = false;
          try {
            timing?.beforeExchange();
            await command(
              scope,
              {
                op: "workspace.open",
                memberKey: scope.memberKey,
                ...(scope.warm
                  ? { priority: "warm" as const }
                  : scope.parent && { parentWorkspaceId: scope.parent.workspaceId }),
              },
              {
                opened: Type.Literal(true),
              },
              false,
              undefined,
              () => {
                scriptDeadline?.throwIfAborted();
                dispatched = true;
                timing?.dispatched();
              },
            );
            scope.opened = true;
          } catch (error) {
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
              workspaceCapacity(error) ||
              (!dispatched && scriptDeadline?.aborted && error === scriptDeadline.reason);
            scope.opened = !notAllocated && (!scope.native || dispatched);
            if (!notAllocated && !scope.native && (!scope.parent || !scope.closed)) {
              failure = error;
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
  }

  async function openNativeWorkspace(scope: Scope, markSetup?: ProtectedTurnTimer["at"]) {
    const turn = Promise.withResolvers<void>();
    const deadline = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([scope.lifetime.signal, deadline]);
    if (pendingNativeOpens.length === 0) {
      turn.resolve();
    }
    markSetup?.("nativeWorkspaceQueued");
    pendingNativeOpens.push(turn);
    try {
      await racePromiseWithAbortSignal(turn.promise, signal);
      markSetup?.("nativeWorkspaceDequeued");
      let refused = false;
      await retryNativeWorkerCapacity(async () => {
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
          if (!refused && error instanceof MemberWorkerFailure && error.reason === "capacity") {
            refused = true;
            markSetup?.("nativeWorkspaceCapacityRefused");
          }
          throw error;
        }
        if (exchangeAt !== undefined && dispatchedAt !== undefined) {
          markSetup?.("nativeWorkspaceOpenExchangeStarted", exchangeAt);
          markSetup?.("nativeWorkspaceOpenDispatched", dispatchedAt);
        }
      }, signal);
    } catch (error) {
      scope.lifetime.signal.throwIfAborted();
      if (
        deadline.aborted &&
        (error === deadline.reason || (error instanceof Error && error.cause === deadline.reason))
      ) {
        throw new ProtectedError(503, "worker_busy", "The worker is still busy. Try again.");
      }
      throw error;
    } finally {
      const index = pendingNativeOpens.indexOf(turn);
      pendingNativeOpens.splice(index, 1);
      if (index === 0) {
        pendingNativeOpens[0]?.resolve();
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
        workspaceCapacity,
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

  async function publish(scope: Scope, input: ScriptPublish) {
    const files = scope.invocation.files;
    if (!files) {
      unavailable();
    }
    return fileOperation(scope, async () => {
      const metadata = await command(
        scope,
        { op: "workspace.read", path: input.path, offset: 0, limit: 1 },
        readFields,
      );
      const preview = decodeMemberWorkerChunk(metadata.data, 1);
      if (
        preview.length !== Math.min(metadata.totalBytes, 1) ||
        metadata.eof !== metadata.totalBytes <= 1
      ) {
        throw new Error("The script worker returned inconsistent file metadata.");
      }
      const reservation = await buffers.reservePublication(metadata.totalBytes, {
        memberKey: scope.memberKey,
        signal: scope.lifetime.signal,
        assertCurrent: () => owned(scope),
        revalidate: () => check(scope),
      });
      try {
        const bytes = Buffer.alloc(metadata.totalBytes);
        let offset = 0;
        do {
          await check(scope);
          const limit = Math.max(1, Math.min(chunkBytes, bytes.length - offset));
          const result = await command(
            scope,
            { op: "workspace.read", path: input.path, offset, limit },
            readFields,
          );
          const chunk = decodeMemberWorkerChunk(result.data, limit);
          if (
            result.totalBytes !== bytes.length ||
            chunk.length !== Math.min(limit, bytes.length - offset) ||
            result.eof !== (offset + chunk.length === bytes.length)
          ) {
            throw new Error("The script worker returned inconsistent publication bytes.");
          }
          chunk.copy(bytes, offset);
          offset += chunk.length;
        } while (offset < bytes.length);
        await check(scope);
        const result = await files.execute({
          action: "create",
          filename: input.filename,
          encoding: "base64",
          content: bytes.toString("base64"),
          ...(input.attachToChat !== undefined ? { attachToChat: input.attachToChat } : {}),
        });
        await check(scope);
        if (
          !Value.Check(ProtectedFileMutationResponseSchema, result) ||
          result.artifact.kind !== "file" ||
          result.artifact.name !== input.filename ||
          result.artifact.size !== bytes.length
        ) {
          throw new Error("The file owner returned an invalid committed publication.");
        }
        return result;
      } finally {
        reservation.release();
      }
    });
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
      failure = error;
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
        const job = pending[0];
        if (!job) {
          break;
        }
        if ([...active].some((item) => item.scope.memberKey === job.scope.memberKey)) {
          break;
        }
        pending.shift();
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
              failure = error;
              options.onCleanupError(error);
              void close(job.scope).catch(options.onCleanupError);
            });
          }
        } catch (error) {
          if (job.scope.parent && job.scope.closed) {
            await close(job.scope);
            continue;
          }
          job.status = emptyStatus("unknown");
          failure = error;
          options.onCleanupError(error);
          break;
        }
      }
    } finally {
      dispatching = false;
    }
  }

  async function close(scope: Scope, cancel = false, retainJobStatus = false) {
    if (scope.closing) {
      return scope.closing;
    }
    clearTimeout(scope.warmCleanup);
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
      scope.inputs.clear();
      scope.inputReservation.release();
      if (scope.opened) {
        if (cancel && scope.job?.startedAt !== undefined) {
          try {
            await command(
              scope,
              { op: "workspace.cancel", jobId: scope.job.request.jobId },
              { cancelRequested: Type.Literal(true), settled: Type.Boolean() },
              true,
            );
          } catch (error) {
            errors.push(error);
          }
        }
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
            if (
              scope.bootGeneration &&
              error instanceof MemberWorkerFailure &&
              error.operation === "workspace.close" &&
              error.reason === "not-ready"
            ) {
              const current = await nativeReadiness(() => {
                if (!scopes.has(scope)) {
                  unavailable();
                }
              }, AbortSignal.timeout(5_000));
              // A replacement VM cannot own a workspace from the retired boot.
              if (current.bootGeneration && current.bootGeneration !== scope.bootGeneration) {
                scope.retiredBoot = true;
                settled = true;
                capacityReleased = true;
                break;
              }
            }
            if (
              scope.warmOpenNotReady &&
              error instanceof MemberWorkerFailure &&
              error.operation === "workspace.close" &&
              error.reason === "not-found"
            ) {
              settled = true;
              break;
            }
            // The guest acknowledges repeated closes for the same workspace.
            const residentCloseDisconnected =
              scope.nativeResidentIdle && error instanceof MemberWorkerConnectionLost;
            if (
              attempt === 2 ||
              (!(error instanceof MemberWorkerFailure) && !residentCloseDisconnected)
            ) {
              throw error;
            }
            options.onCleanupError(error);
            continue;
          }
          await pause(250);
        }
        if (!settled) {
          throw new ProtectedError(
            503,
            "script_cleanup_pending",
            "Script cleanup is pending. The workspace remains owned and execution stays unavailable.",
          );
        }
        scope.opened = false;
        if (
          retainJobStatus &&
          scope.job?.startedAt !== undefined &&
          !scope.job.receipt?.executionSettled
        ) {
          try {
            const status = await command(
              scope,
              { op: "workspace.status", jobId: scope.job.request.jobId },
              statusFields,
              true,
            );
            if (
              !status.settled ||
              !status.executionSettled ||
              !status.workspaceClosed ||
              status.state === "running"
            ) {
              throw new Error("The script worker did not confirm the final job state.");
            }
            scope.job.receipt = status;
            scope.job.status = status;
          } catch (error) {
            // A missing exit receipt cannot undo confirmed workspace cleanup.
            options.onCleanupError(error);
          }
        }
      }
      if (errors.length) {
        throw new AggregateError(errors, "Script cleanup encountered an unconfirmed operation.");
      }
      if (scope.job) {
        active.delete(scope.job);
        scope.job.status = scope.job.status.executionSettled
          ? { ...scope.job.status, settled: true, workspaceClosed: true }
          : { ...emptyStatus("cancelled", true), workspaceClosed: true };
      }
      scopes.delete(scope);
      if (capacityReleased) {
        // A failed preparation can release capacity for others, but must not wake itself.
        const failedWarmMember =
          scope.warm && !scope.warmPrepared ? scope.invocation.memberId : undefined;
        if (capacityRelease.failedWarmMember !== failedWarmMember) {
          previousDistinctReleaseEpoch = capacityRelease.epoch;
        }
        capacityRelease = { epoch: capacityRelease.epoch + 1, failedWarmMember };
        if (!failedWarmMember) {
          lastUsableReleaseEpoch = capacityRelease.epoch;
        }
      }
      await dispatch();
      if (scope.warm || capacityReleased) {
        drainDeferredHot();
      }
    })().catch((error: unknown) => {
      if (!scope.native && !scope.ownerReplySettled) {
        failure = error;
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
        if (scope.warm && !closed && scopes.has(scope)) {
          scope.warmCleanup = setTimeout(() => {
            void close(scope).catch(options.onCleanupError);
          }, 1_000);
          scope.warmCleanup.unref();
        }
      },
    );
    return closing;
  }

  const broker = {
    probeGuestReadiness: (signal: AbortSignal) =>
      probeGuestReadiness(() => signal.throwIfAborted(), signal, true),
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
        inputs: Object.freeze([]),
      });
      testAdmission = token;
      try {
        // The native service can restart independently while this listener stays up.
        await prepare(assertCurrent, { signal, refreshReadiness: true });
      } catch (error) {
        lifetime.abort();
        testAdmission = undefined;
        if (error === failure) {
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
    canPrimeHot(memberId: string, journalGeneration?: string) {
      const queued = deferredHot.get(memberId);
      const lease = hotLeases.get(memberId);
      return (
        !closed &&
        !failure &&
        !testAdmission &&
        Boolean(options.control) &&
        (lease
          ? journalGeneration !== undefined &&
            lease.prime === true &&
            lease.waitingClaims === 0 &&
            lease.journalGeneration !== journalGeneration
          : !warming.has(memberId)) &&
        (!queued || (queued.expires !== undefined && queued.expires <= performance.now()))
      );
    },
    observeHotActivity(memberId: string) {
      const lease = hotLeases.get(memberId);
      if (lease?.unboundAccountKey) {
        lease.renewAtExpiry = true;
      }
    },
    requestHot(
      invocation: Omit<NativeInvocation, "signal"> & { shutdownSignal?: AbortSignal },
      binding: string,
      model: string,
      github: NativeOpening["github"],
      traceSdk?: true,
      sparky?: Parameters<typeof openMemberWorkerNativeSession>[0]["sparky"],
      journal?: WarmNativeJournal,
      prime?: true,
      startupBinding?: string,
    ): void {
      const target = invocation.memberId;
      if (!prime) {
        broker.observeHotActivity(target);
      }
      const journalGeneration = journal?.generation ?? undefined;
      if (prime && !broker.canPrimeHot(target, journalGeneration)) {
        return;
      }
      const key = hotLeaseKey(binding, model, github, traceSdk, journalGeneration);
      const missKey = JSON.stringify([target, key]);
      const noteMiss = (reason: HotMissReason, workerFailure?: ProtectedWorkerStartFailure) => {
        if (!closed) {
          hotMisses.set(missKey, {
            reason,
            expires: performance.now() + HOT_MISS_MS,
            ...(workerFailure && { workerFailure }),
          });
        }
      };
      hotMisses.delete(missKey);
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
      const unboundAccountKey =
        startupBinding && github && !sparky && !traceSdk
          ? hotLeaseKey(startupBinding, model, github)
          : undefined;
      if (
        existing?.bind &&
        journal &&
        (!prime || journalGeneration !== undefined) &&
        unboundAccountKey === existing.unboundAccountKey &&
        existing.accountCurrent()
      ) {
        existing.bind(key, { model, journal, authority: invocation });
        if (!prime) {
          existing.prime = undefined;
        }
        deferredHot.delete(target);
        return;
      }
      const sameKey = existing?.key === key;
      const compatible =
        existing &&
        (sameKey ||
          matchesStartupHotLease(
            existing,
            startupBinding,
            model,
            github,
            traceSdk,
            journalGeneration,
          ));
      if (compatible) {
        if (existing.accountCurrent()) {
          if (!prime) {
            existing.prime = undefined;
          }
          if (sameKey) {
            deferredHot.delete(target);
          }
          return;
        }
        existing.retire();
      }
      if (!compatible && existing?.waitingClaims) {
        noteMiss("host-busy");
        return;
      }
      const refill = (queuedPrime?: true, queuedJournal = journal) =>
        broker.requestHot(
          invocation,
          binding,
          model,
          github,
          traceSdk,
          sparky,
          queuedJournal,
          queuedPrime,
          startupBinding,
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
        if (existing?.prime) {
          existing.retire(journalGeneration !== undefined);
        }
        defer();
        return;
      }
      if (warming.has(target)) {
        if (
          compatible ||
          journalGeneration !== undefined ||
          existing?.journalGeneration !== undefined ||
          existing?.prime
        ) {
          existing?.retire(journalGeneration !== undefined);
          defer();
        } else {
          noteMiss("host-busy");
        }
        return;
      }
      deferredHot.delete(target);
      existing?.retire();
      if (hasWarmScope(target)) {
        defer();
        return;
      }
      const lifetime = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const lease: HotLease = {
        key,
        waitingClaims: 0,
        startedAt: performance.now(),
        prime,
        ...(journalGeneration !== undefined && { journalGeneration }),
        accountCurrent() {
          if (invocation.shutdownSignal?.aborted) {
            return false;
          }
          try {
            invocation.assertCurrent();
            return true;
          } catch (error) {
            if (
              error instanceof ProtectedError &&
              error.code === "model_account_reconnect_required"
            ) {
              return false;
            }
            throw error;
          }
        },
        refill: () => refill(lease.prime),
        refillEmpty: () => refill(true, journal && { generation: null }),
        disarm: () => clearTimeout(timer),
        retire(cancelPreparation) {
          lease.disarm();
          if (hotLeases.get(target) === lease) {
            hotLeases.delete(target);
          }
          // An exact journal takes priority over an unclaimed spare. Its replacement
          // can start only after the old workspace's close confirms settlement.
          if (lease.session || lease.unboundAccountKey || cancelPreparation) {
            lifetime.abort();
          }
        },
      };
      const expire = () => {
        if (hotLeases.get(target) !== lease) {
          return;
        }
        if (lease.renewAtExpiry && !deferredHot.has(target)) {
          deferredHot.set(target, {
            key,
            start: lease.refillEmpty,
            expires: performance.now() + HOT_MISS_MS,
          });
        }
        lease.retire();
        drainDeferredHot();
      };
      hotLeases.set(target, lease);
      lastHotClaim.delete(target);
      const started = lease.startedAt;
      const setupNotes: WarmSetupNote[] = [];
      let idleBeforeSelectionMs = 0;
      let selectChat: ((signal: AbortSignal) => Promise<WarmSelection>) | undefined;
      if (unboundAccountKey && journal) {
        const selection = Promise.withResolvers<WarmSelection>();
        lease.unboundAccountKey = unboundAccountKey;
        lease.bind = (boundKey, selected) => {
          lease.bind = undefined;
          lease.key = boundKey;
          lease.journalGeneration = selected.journal.generation ?? undefined;
          selection.resolve(selected);
        };
        if (!prime || journal.generation !== null) {
          lease.bind(key, { model, journal, authority: invocation });
        }
        selectChat = async (signal) => {
          const preparedAt = performance.now();
          const selected = await racePromiseWithAbortSignal(
            selection.promise,
            signal,
            (aborted) => aborted.reason,
          );
          idleBeforeSelectionMs = performance.now() - preparedAt;
          return selected;
        };
        timer = setTimeout(expire, HOT_LEASE_MS);
        timer.unref();
      }
      const openSpare = (prepareJournal?: PrepareNativeJournal) =>
        broker.openNativeCopilot(
          { ...invocation, signal: lifetime.signal },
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
          (step) => {
            if (step === "nativeWorkspaceReady") {
              setupNotes.push(["nativeWarmStartToWorkspaceMs", performance.now() - started]);
            } else if (step === "nativeStartAccepted") {
              setupNotes.push(["nativeWarmStartToNativeStartMs", performance.now() - started]);
            } else if (step === "nativeWorkerReady") {
              setupNotes.push(["nativeWarmStartToWorkerReadyMs", performance.now() - started]);
            } else if (step === "nativeWarmAccountPrepared") {
              setupNotes.push(["nativeWarmStartToAccountPreparedMs", performance.now() - started]);
            } else if (step === "nativeWarmJournalBound") {
              setupNotes.push(["nativeWarmStartToBindMs", performance.now() - started]);
            }
          },
          randomUUID(),
          (...note) => setupNotes.push(note),
          prepareJournal,
          selectChat,
        );
      const prepareSpare = () =>
        !journal || selectChat
          ? openSpare()
          : journal.generation === null
            ? openSpare(async () => ({ leaseId: randomUUID() }))
            : journal.withRestore(openSpare, lifetime.signal);
      const capacityBeforeAttempt = capacityEpochFor(target, "capacity");
      const usableBeforeAttempt = capacityEpochFor(target, "not-ready");
      const preparation = prepareSpare()
        .then(async (session) => {
          if (hotLeases.get(target) === lease) {
            const readyMs = performance.now() - started;
            setupNotes.push(["nativeWarmStartToReadyMs", readyMs]);
            setupNotes.push(["nativeWarmPreparationMs", readyMs - idleBeforeSelectionMs]);
            lease.setupNotes = setupNotes;
            lease.session = session;
            lease.disarm();
            timer = setTimeout(expire, HOT_LEASE_MS);
            timer.unref();
          } else {
            await session.close();
          }
        })
        .catch((error) => {
          const shutdownSignal = invocation.shutdownSignal;
          if (
            (shutdownSignal?.aborted && error === shutdownSignal.reason) ||
            (lifetime.signal.aborted && error === lifetime.signal.reason)
          ) {
            lease.retire();
            return;
          }
          if (hotLeases.get(target) === lease) {
            if (
              error instanceof MemberWorkerFailure &&
              (error.reason === "not-ready" || error.reason === "capacity")
            ) {
              if (error.reason === "not-ready" && error.operation === "readiness.native") {
                warmReadinessFailure = error;
              }
              noteMiss(error.reason, nativeWorkerStartFailure(error));
              deferredHot.set(target, {
                key,
                start: lease.refill,
                waiting: {
                  reason: error.reason,
                  epoch: error.reason === "capacity" ? capacityBeforeAttempt : usableBeforeAttempt,
                },
              });
            } else {
              noteMiss("start-failed", nativeWorkerStartFailure(error));
              options.onCleanupError(error);
            }
          } else if (!(error instanceof MemberWorkerFailure && error.reason === "capacity")) {
            options.onCleanupError(error);
          }
          lease.retire();
        })
        .finally(() => {
          warming.delete(target);
          drainDeferredHot();
        });
      warming.set(target, preparation);
    },
    async takeReadyHot(
      invocation: NativeInvocation,
      binding: string,
      model: string,
      github: NativeOpening["github"],
      traceSdk?: true,
      journalGeneration?: string,
      startupBinding?: string,
      noteSetup?: ProtectedTurnTimer["note"],
      markLookup?: ProtectedTurnTimer["at"],
    ): Promise<
      | { outcome: "no-lease"; reason?: HotMissReason; workerFailure?: ProtectedWorkerStartFailure }
      | { outcome: "binding-mismatch" }
      | { outcome: "ready"; session: NativeSession }
    > {
      const target = invocation.memberId;
      const key = hotLeaseKey(binding, model, github, traceSdk, journalGeneration);
      const lease = hotLeases.get(target);
      const noLease = () => {
        const missKey = JSON.stringify([target, key]);
        const miss = hotMisses.peek(missKey);
        hotMisses.delete(missKey);
        if (miss && performance.now() < miss.expires) {
          return {
            outcome: "no-lease",
            reason: miss.reason,
            ...(miss.workerFailure && { workerFailure: miss.workerFailure }),
          } as const;
        }
        const claimedAt = lastHotClaim.peek(target);
        if (claimedAt !== undefined && performance.now() - claimedAt < HOT_LEASE_MS) {
          return { outcome: "no-lease", reason: "after-claim" } as const;
        }
        return { outcome: "no-lease" } as const;
      };
      if (!lease) {
        return noLease();
      }
      if (
        lease.bind &&
        journalGeneration === undefined &&
        startupBinding !== undefined &&
        !traceSdk &&
        lease.unboundAccountKey === hotLeaseKey(startupBinding, model, github) &&
        lease.accountCurrent()
      ) {
        lease.bind(key, { model, journal: { generation: null }, authority: invocation });
      }
      if (
        lease.key !== key &&
        !matchesStartupHotLease(lease, startupBinding, model, github, traceSdk, journalGeneration)
      ) {
        if (
          lease.waitingClaims === 0 &&
          journalGeneration !== undefined &&
          lease.journalGeneration !== undefined &&
          lease.journalGeneration !== journalGeneration
        ) {
          lease.retire();
        }
        return { outcome: "binding-mismatch" };
      }
      if (!lease.accountCurrent()) {
        lease.retire();
        return noLease();
      }
      const preparation = warming.get(target);
      noteSetup?.("nativeWarmStartToLookupMs", performance.now() - lease.startedAt);
      if (!lease.session && preparation) {
        markLookup?.("nativeHotLookupPending");
        // Join the existing open rather than racing it with a second workspace.
        lease.waitingClaims++;
        try {
          await racePromiseWithAbortSignal(
            preparation,
            invocation.signal,
            (aborted) => aborted.reason,
          );
        } finally {
          lease.waitingClaims--;
        }
        invocation.signal.throwIfAborted();
        invocation.assertCurrent();
        if (hotLeases.get(target) !== lease) {
          return noLease();
        }
        if (!lease.accountCurrent()) {
          lease.retire();
          return noLease();
        }
      }
      if (!lease.session) {
        return noLease();
      }
      hotLeases.delete(target);
      lease.disarm();
      const session = lease.session;
      if (noteSetup) {
        for (const entry of lease.setupNotes ?? []) {
          noteSetup(...entry);
        }
      }
      const refillEmptyIfIdle = () => {
        if (!hotLeases.has(target) && !deferredHot.get(target)) {
          lease.refillEmpty();
        }
      };
      let refillAtClose = false;
      return {
        outcome: "ready",
        session: {
          ...session,
          async claim(current, resolveSparkyCredential) {
            const claimed = await session.claim(current, resolveSparkyCredential);
            if (claimed && !hotLeases.has(target)) {
              lastHotClaim.set(target, performance.now());
            }
            if (journalGeneration === undefined || lease.unboundAccountKey) {
              if (claimed) {
                drainDeferredHot();
              }
              refillEmptyIfIdle();
            } else {
              refillAtClose = claimed;
            }
            return claimed;
          },
          async close() {
            await session.close();
            if (refillAtClose) {
              refillAtClose = false;
              refillEmptyIfIdle();
            }
          },
        },
      };
    },
    async openNativeCopilot(
      invocation: NativeInvocation,
      opening: NativeOpening,
      sparky?: Parameters<typeof openMemberWorkerNativeSession>[0]["sparky"],
      markSetup?: Parameters<typeof openMemberWorkerNativeSession>[0]["markSetup"],
      warm?: string,
      noteSetup?: Parameters<typeof openMemberWorkerNativeSession>[0]["noteSetup"],
      prepareJournal?: PrepareNativeJournal,
      selectChat?: (signal: AbortSignal) => Promise<WarmSelection>,
    ): Promise<NativeSession> {
      const control = options.control;
      if (!control || closed || failure || testAdmission) {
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
        if (!warm) {
          markSetup?.("nativeReadinessStarted");
          const readinessFailure = warmReadinessFailure;
          if (!ready || readinessFailure) {
            await waitForNativeReadiness(
              assertCurrent,
              signal,
              readinessFailure instanceof MemberWorkerConnectionLost,
            );
            if (closed || failure || testAdmission) {
              unavailable();
            }
            ready = true;
            if (warmReadinessFailure === readinessFailure) {
              warmReadinessFailure = undefined;
            }
          }
        }
        const pendingWarmFailure = warm && warmReadinessFailure;
        const native = await nativeReadiness(
          assertCurrent,
          AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          warm,
        );
        if (testAdmission) {
          unavailable();
        }
        const { sdkCache, ...frame } = opening;
        if (prepareJournal || selectChat) {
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
        if (!warm) {
          markSetup?.("nativeReadinessReady");
        }
        const scope = openScope(
          { ...invocation, runId: randomUUID(), inputs: [] },
          {
            native: true,
            bootGeneration: native.bootGeneration,
            memoryAdmission: native.memoryAdmission,
            warm,
          },
        );
        try {
          await (warm ? open(scope) : openNativeWorkspace(scope, markSetup));
          markSetup?.("nativeWorkspaceReady");
        } catch (error) {
          try {
            await close(scope);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "Native workspace did not settle.", {
              cause: cleanupError,
            });
          }
          throw error;
        }
        let journal: (NativeJournalOptions & { sdkSessionId?: string }) | undefined;
        let restoredJournal: NativeSession["restoredJournal"];
        let freshJournal: NativeSession["freshJournal"];
        const unboundJournal =
          selectChat && native.bootGeneration
            ? (() => {
                const bootGeneration = native.bootGeneration;
                const jobId = randomUUID();
                const leaseId = randomUUID();
                const fence = () => {
                  owned(scope);
                  return { bootGeneration, workspaceId: scope.workspaceId, jobId };
                };
                const journalAdmission: NonNullable<
                  Parameters<typeof openMemberWorkerNativeSession>[0]["unboundJournal"]
                > = {
                  jobId,
                  leaseId,
                  async bind(bindingSignal, install) {
                    const {
                      model,
                      journal: selectedJournal,
                      authority: selectionAuthority,
                    } = await selectChat(bindingSignal);
                    await selectionAuthority.revalidate();
                    bindingSignal.throwIfAborted();
                    const worker = fence();
                    if (selectedJournal.generation === null) {
                      freshJournal = { worker, readWorkerFence: fence, preparedLeaseId: leaseId };
                      await install({
                        jobId,
                        leaseId,
                        model,
                        sessionId: frame.sessionId,
                        selectionAuthority,
                      });
                      return;
                    }
                    await selectedJournal.withRestore(async (prepareRestore) => {
                      const restored = await prepareRestore(worker, fence, leaseId);
                      if (!restored.restore || !restored.sdkSessionId || !restored.lease) {
                        throw new MemberWorkerFailure("not-ready", "readiness.nativeJournal");
                      }
                      restoredJournal = {
                        worker,
                        readWorkerFence: fence,
                        restoredLease: restored.lease,
                      };
                      await install({
                        jobId,
                        leaseId: restored.leaseId,
                        model,
                        sessionId: restored.sdkSessionId,
                        restore: restored.restore,
                        selectionAuthority,
                      });
                    }, bindingSignal);
                  },
                };
                return journalAdmission;
              })()
            : undefined;
        if (prepareJournal && native.bootGeneration) {
          const bootGeneration = native.bootGeneration;
          const jobId = randomUUID();
          const fence = () => {
            owned(scope);
            return { bootGeneration, workspaceId: scope.workspaceId, jobId };
          };
          try {
            const worker = fence();
            const { lease, ...journalOptions } = await prepareJournal(worker, fence);
            journal = { ...journalOptions, jobId };
            if (warm) {
              if (journal.restore && journal.sdkSessionId && lease) {
                restoredJournal = { worker, readWorkerFence: fence, restoredLease: lease };
              } else if (!journal.restore && !journal.sdkSessionId && !lease) {
                freshJournal = { worker, readWorkerFence: fence, preparedLeaseId: journal.leaseId };
              } else {
                throw new MemberWorkerFailure("not-ready", "readiness.nativeJournal");
              }
            }
          } catch (error) {
            try {
              await close(scope);
            } catch (cleanupError) {
              throw new AggregateError([error, cleanupError], "Native workspace did not settle.", {
                cause: cleanupError,
              });
            }
            throw error;
          }
        }
        const session = await openMemberWorkerNativeSession({
          opening: {
            ...frame,
            ...(native.sdkCache && { sdkCache }),
            ...(journal?.sdkSessionId && { sessionId: journal.sdkSessionId }),
          },
          relayContextTiers: native.contextTiers === true,
          warm: warm ? true : undefined,
          residentAdmission: journal || unboundJournal ? undefined : native.residentAdmission,
          journal,
          unboundJournal,
          sparky,
          markSetup,
          onStartAccepted:
            awaitingForegroundAdmission && native.memoryAdmission && native.warmAdmission
              ? releaseForegroundAdmission
              : undefined,
          noteSetup,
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
                    ? { id: scope.warm, background: operation.op !== "native.claim" }
                    : undefined,
                ),
              );
            },
          },
        });
        if (warm) {
          scope.warmPrepared = true;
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
                  inputs: [],
                  // An idle workspace holds custody but no current turn authority.
                  assertCurrent: unavailable,
                  revalidate: async () => unavailable(),
                  signal: scope.lifetime.signal,
                };
              }
              return held;
            },
          }),
          async claim(current, resolveSparkyCredential) {
            if (scope.nativeResidentIdle) {
              if (scope.closed) {
                await close(scope);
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
              claimed = await session.claim(current, resolveSparkyCredential);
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
    async supportsOwnerScheduled(
      assertCurrent: () => void,
      signal: AbortSignal,
      research = false,
      memberContext = false,
    ) {
      if (!options.ownerCopilotEnabled || closed || failure || testAdmission) {
        return false;
      }
      const control = options.control;
      const readySignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const researchReady =
        !research || (await control?.supportsOwnerResearch?.(assertCurrent, readySignal)) === true;
      const supported =
        researchReady &&
        (memberContext
          ? await control?.supportsOwnerMemberContext?.(assertCurrent, readySignal)
          : research || (await control?.supportsOwnerScheduled?.(assertCurrent, readySignal)));
      assertCurrent();
      signal.throwIfAborted();
      return supported === true && !closed && !failure && !testAdmission;
    },
    async supportsOwnerDocuments(assertCurrent: () => void, signal: AbortSignal) {
      if (!options.ownerCopilotEnabled || closed || failure || testAdmission) {
        return false;
      }
      const readySignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const supported = await options.control?.supportsOwnerDocuments?.(assertCurrent, readySignal);
      assertCurrent();
      signal.throwIfAborted();
      return supported === true && !closed && !failure && !testAdmission;
    },
    async supportsOwnerWeb(assertCurrent: () => void, signal: AbortSignal, fetch = false) {
      if (!options.ownerCopilotEnabled || closed || failure || testAdmission) {
        return false;
      }
      const readySignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const supported = fetch
        ? await options.control?.supportsOwnerFetch?.(assertCurrent, readySignal)
        : await options.control?.supportsOwnerWeb?.(assertCurrent, readySignal);
      assertCurrent();
      signal.throwIfAborted();
      return supported === true && !closed && !failure && !testAdmission;
    },
    async runOwnerCopilotTurn(
      invocation: ScriptInvocation,
      input: Pick<Parameters<typeof exchangeOwnerWorkerTurn>[0], "model" | "prompt" | "onEvent"> &
        Pick<
          Parameters<typeof createOwnerWorkerInference>[0],
          | "provider"
          | "baseUrl"
          | "reasoningEffort"
          | "onReasoningSummary"
          | "onProviderUsage"
          | "onProviderFailure"
          | "resolveCredential"
          | "webSearch"
          | "skills"
          | "images"
          | "imageHistory"
          | "automationTools"
          | "mainConnectors"
        > & {
          scripts?: { observe: (event: OwnerScriptEvent) => Promise<void> };
          documentTool?: OwnerAutomationTool;
          publicWebTools?: readonly OwnerAutomationTool[];
          extendedContext?: { size: number; maxOutputTokens: number };
        },
    ) {
      if (!options.ownerCopilotEnabled || testAdmission) {
        unavailable();
      }
      const { signal, assertCurrent } = invocation;
      const {
        webSearch,
        skills,
        scripts,
        documentTool,
        publicWebTools,
        images,
        imageHistory,
        extendedContext,
        automationTools,
        mainConnectors,
        ...turnInput
      } = input;
      if (
        ((webSearch ||
          skills ||
          documentTool ||
          publicWebTools?.length ||
          images?.length ||
          imageHistory ||
          extendedContext ||
          automationTools ||
          mainConnectors) &&
          input.provider !== "github-copilot") ||
        (documentTool && automationTools) ||
        publicWebTools?.some(({ name }) => !isOwnerPublicWebTool(name))
      ) {
        invalid();
      }
      if (closed || failure) {
        unavailable();
      }
      if (!ready) {
        await waitForNativeReadiness(assertCurrent, signal);
        if (closed || failure) {
          unavailable();
        }
        ready = true;
      }
      signal.throwIfAborted();
      const admitted = await options.control?.supportsOwnerCopilot?.(
        assertCurrent,
        AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      );
      assertCurrent();
      signal.throwIfAborted();
      if (!admitted || testAdmission) {
        unavailable();
      }
      if (automationTools?.length) {
        const supported = await broker.supportsOwnerScheduled(
          assertCurrent,
          signal,
          automationTools.some(({ name }) => name === OWNER_RESEARCH_TOOL),
          automationTools.some(({ name }) => name === OWNER_MEMBER_CONTEXT_TOOL),
        );
        if (!supported) {
          unavailable();
        }
      }
      if (documentTool && !(await broker.supportsOwnerDocuments(assertCurrent, signal))) {
        unavailable();
      }
      const hostTools = [
        ...(documentTool ? [documentTool] : (automationTools ?? [])),
        ...(publicWebTools ?? []),
      ];
      if (
        publicWebTools?.length &&
        !(await broker.supportsOwnerWeb(
          assertCurrent,
          signal,
          publicWebTools.some(({ name }) => name === OWNER_WEB_FETCH_TOOL),
        ))
      ) {
        unavailable();
      }
      const scope = openScope({ ...invocation, signal, inputs: [] });
      let paired: ProtectedScriptSession | undefined;
      try {
        await open(scope);
        const admittedSkills =
          skills?.catalog.length &&
          (await options.control?.supportsOwnerSkills?.(() => owned(scope), scope.lifetime.signal))
            ? skills
            : undefined;
        const scriptTool =
          scripts &&
          input.provider === "github-copilot" &&
          broker.availability(true).available &&
          (await options.control?.supportsOwnerScripts?.(() => owned(scope), scope.lifetime.signal))
            ? async (
                name: OwnerScriptToolName,
                callId: string,
                args: unknown,
                toolSignal: AbortSignal,
              ) => {
                await check(scope);
                toolSignal.throwIfAborted();
                await scripts.observe({ phase: "start", name, callId });
                let status: ScriptStatus | undefined;
                let failed = true;
                try {
                  toolSignal.throwIfAborted();
                  paired ??= openSession(
                    {
                      ...scope.invocation,
                      networkless: true,
                      signal: toolSignal,
                      files: undefined,
                    },
                    scope,
                  );
                  const bindings = paired.bindings;
                  if (name === "temporary_file_write" && isTemporaryWrite(args)) {
                    const written = await bindings.write(args);
                    failed = false;
                    return JSON.stringify(written);
                  }
                  if (name !== "script_execute" || !isScriptExecute(args)) {
                    invalid();
                  }
                  status = await bindings.execute(args);
                  if (!status.settled) {
                    status = await bindings.status();
                  }
                  while (!status.settled) {
                    if (status.state === "unknown") {
                      unavailable();
                    }
                    await pause(250, undefined, { signal: toolSignal });
                    status = await bindings.status();
                  }
                  if (!status.executionSettled) {
                    unavailable();
                  }
                  const output = await bindings.output({ limit: 4096 });
                  failed = status.state !== "exited" || status.exitCode !== 0;
                  return `${JSON.stringify({
                    ...status,
                    outputTruncated: status.textTruncated || output.nextOffset !== undefined,
                  })}\n${wrapExternalContent(output.text, { source: "api" })}`;
                } finally {
                  await scripts.observe({ phase: "result", name, callId, status, failed });
                }
              }
            : undefined;
        const infer = createOwnerWorkerInference({
          authority: {
            signal: scope.lifetime.signal,
            assertCurrent: () => owned(scope),
            revalidate: () => check(scope),
          },
          model: input.model,
          provider: input.provider,
          baseUrl: input.baseUrl,
          reasoningEffort: input.reasoningEffort,
          onReasoningSummary: input.onReasoningSummary,
          onProviderUsage: input.onProviderUsage,
          onProviderFailure: input.onProviderFailure,
          resolveCredential: input.resolveCredential,
          webSearch,
          skills: admittedSkills,
          scriptTool,
          images,
          imageHistory,
          ...(extendedContext && { extendedContext: { ...extendedContext, prompt: input.prompt } }),
          automationTools: hostTools,
          mainConnectors,
        });
        const toolDefinitions = [
          ...hostTools.map(({ name, description, parameters }) => ({
            name,
            description,
            parameters,
          })),
          ...ownerSdkConnectorDefinitions(mainConnectors),
        ];
        const reply = await exchangeOwnerWorkerTurn({
          ...turnInput,
          ...(extendedContext && { prompt: OWNER_WORKER_EXTENDED_PROMPT }),
          ...(webSearch && { webSearch: true }),
          ...(admittedSkills && { skillsRead: true }),
          ...(scriptTool && { scriptTools: ownerScriptTools }),
          ...(toolDefinitions.length && { automationTools: toolDefinitions }),
          infer,
          jobId: randomUUID(),
          signal: scope.lifetime.signal,
          command: (operation, fields, assertReleaseCurrent) =>
            command(scope, operation, fields, false, assertReleaseCurrent),
        });
        scope.ownerReplySettled = !paired;
        return reply;
      } finally {
        try {
          await paired?.close();
        } finally {
          if (scope.ownerReplySettled) {
            // The validated reply is independent of deletion; the broker still owns the workspace.
            await close(scope).catch(options.onCleanupError);
          } else {
            await close(scope);
          }
        }
      }
    },
    closeTurn,
    releaseTurn,
    shutdown,
  };

  function openScope(
    invocation: ScriptInvocation,
    {
      parent,
      native,
      bootGeneration,
      memoryAdmission,
      warm,
    }: Pick<Scope, "parent" | "native" | "bootGeneration" | "memoryAdmission" | "warm"> = {},
  ) {
    if (!ready || closed || failure || (invocation.networkless && !networklessReady)) {
      unavailable();
    }
    invocation.assertCurrent();
    invocation.signal.throwIfAborted();
    if (revokedTurns.has(turnKey(invocation))) {
      unavailable();
    }
    if (
      !warm &&
      [...scopes].filter((scope) => !scope.warm && !scope.nativeResidentIdle).length >= 16
    ) {
      conflict("The script queue is full. Try again after a turn finishes.");
    }
    let totalBytes = 0;
    const inputIds = new Set<string>();
    if (!invocation.memberId || !invocation.sessionId || !invocation.runId) {
      invalid();
    }
    if (invocation.inputs.length > 10) {
      invalid();
    }
    for (const input of invocation.inputs) {
      totalBytes += input.bytes.byteLength;
      if (!input.id || inputIds.has(input.id) || totalBytes > maxInputsBytes) {
        invalid();
      }
      inputIds.add(input.id);
    }
    // A parked receipt must keep its opaque member binding after the last workspace closes.
    const key = createHmac("sha256", memberKeySecret).update(invocation.memberId).digest("hex");
    const memberKey = `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
    const workspaceId = randomUUID();
    const inputReservation = buffers.reserveInputs(totalBytes);
    const inputs = new Map<string, Buffer>();
    try {
      for (const input of invocation.inputs) {
        inputs.set(input.id, Buffer.from(input.bytes));
      }
      invocation.signal.throwIfAborted();
      invocation.assertCurrent();
    } catch (error) {
      inputs.clear();
      inputReservation.release();
      throw error;
    }
    const scope: Scope = {
      invocation: Object.freeze({ ...invocation, inputs: [] }),
      workspaceId,
      memberKey,
      parent,
      native,
      bootGeneration,
      memoryAdmission,
      warm,
      inputs,
      inputReservation,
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

  function openSession(invocation: ScriptInvocation, parent?: Scope) {
    const scope = openScope(invocation, { parent });
    let executions = 0;
    const bindings: ScriptBindings = {
      version: 1,
      ...(!scope.invocation.networkless && scope.invocation.files
        ? {
            async publish(input: ScriptPublish) {
              if (!isScriptPublish(input)) {
                invalid();
              }
              return publish(scope, input);
            },
          }
        : {}),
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
            "Temporary file text exceeds 48 KiB in UTF-8. Write a smaller file or append in chunks with temporary_file_edit.",
          );
        }
        return fileOperation(scope, () => write(scope, input.path, bytes));
      },
      async edit(input) {
        if (!isTemporaryEdit(input) || input.start > input.end) {
          invalid();
        }
        const bytes = Buffer.from(input.text, "utf8");
        if (bytes.length > chunkBytes) {
          invalid();
        }
        return fileOperation(scope, () =>
          command(
            scope,
            {
              op: "workspace.edit",
              path: input.path,
              start: input.start,
              end: input.end,
              data: bytes.toString("base64"),
            },
            { writtenBytes: Type.Integer({ minimum: 0, maximum: maxInputsBytes + chunkBytes }) },
          ),
        );
      },
      async input(input) {
        if (!isScriptInput(input)) {
          invalid();
        }
        await check(scope);
        const bytes = scope.inputs.get(input.attachmentId);
        if (!bytes) {
          throw new ProtectedError(
            404,
            "script_input_unavailable",
            "This attachment is not an admitted current script input.",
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
      async stop() {
        await check(scope);
        if (!scope.job) {
          conflict("This run has no script execution.");
        }
        const job = scope.job;
        await close(scope, true);
        await scope.invocation.revalidate();
        currentInvocation(scope);
        return { ...job.status };
      },
    };
    return {
      bindings,
      close: () => close(scope),
      async settleForTranscript() {
        await close(scope, false, true);
        return scope.job?.receipt?.executionSettled ? scope.job.status : undefined;
      },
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
    lastHotClaim.clear();
    deferredHot.clear();
    for (const lease of hotLeases.values()) {
      lease.retire();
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
