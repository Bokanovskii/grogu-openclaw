import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import process from "node:process";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import { hasErrnoCode } from "../../src/infra/errno.js";
import {
  MEMBER_WORKER_FRAME_BYTES,
  MEMBER_WORKER_VERSION,
  NATIVE_JOURNAL_RESTORE_CHUNK_BYTES,
  NATIVE_TURN_FRAME_BYTES,
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerTransportFailure,
  memberWorkerAdmissionCode,
  memberWorkerErrorKind,
  nativeWorkerStartFailure,
  parseMemberWorkerResponse,
  type MemberWorkerControl,
  type MemberWorkerRequest,
} from "./member-worker-contract.js";

// launchd creates the socket only where the worker account (498) may create files.
// That directory is root-owned, worker-group writable, and traversable by the client.
const endpointDirectory = "/private/var/db/ai.grogu.member-worker-socket";
const launchdEndpoint = `${endpointDirectory}/control.sock`;
const workerGroup = 498;
// WorkerControls admits four sockets; keep one available for the serialized health sampler.
const workControlSlots = 3;
// Warm-ups and runs (which long-poll native frames for up to 5 s) share the other slots, so a
// user Send never waits behind background work for a control socket.
const backgroundControlSlots = workControlSlots - 1;
export type MemberWorkerControlLane = "foreground" | "warm" | "run";
const controlLanePriority: Record<MemberWorkerControlLane, number> = {
  foreground: 0,
  warm: 1,
  run: 2,
};
const phaseMilliseconds = 5000;
const ordinaryResponseMilliseconds = 3 * phaseMilliseconds;
// Includes VZ connect, boot proof, workspace setup/rollback, and the host reply.
const workspaceOpenResponseMilliseconds = 30_000;

// Restore is the only binary request: NUL, bounded JSON, NUL, then exact journal bytes.
export function encodeMemberWorkerRequest(request: MemberWorkerRequest): Buffer | undefined {
  const restore = request.op === "native.journal.restore" ? request : undefined;
  const data = restore?.chunk.data;
  const metadata = restore
    ? { ...restore, chunk: { totalBytes: restore.chunk.totalBytes, eof: restore.chunk.eof } }
    : request;
  const json = Buffer.from(JSON.stringify(metadata), "utf8");
  const limit =
    request.op === "native.exchange" && request.frame?.type === "turn"
      ? NATIVE_TURN_FRAME_BYTES
      : MEMBER_WORKER_FRAME_BYTES;
  if (
    !json.length ||
    json.length > limit ||
    (data && data.length > NATIVE_JOURNAL_RESTORE_CHUNK_BYTES)
  ) {
    return undefined;
  }
  const size = json.length + (data ? 2 + data.length : 0);
  const frame = Buffer.allocUnsafe(4 + size);
  frame.writeUInt32BE(size);
  if (data) {
    frame[4] = 0;
    frame[5 + json.length] = 0;
    frame.set(data, 6 + json.length);
  }
  frame.set(json, data ? 5 : 4);
  return frame;
}

const legacyControlRefusal = Type.Object(
  { version: Type.Literal(MEMBER_WORKER_VERSION), error: Type.Literal("invalid-request") },
  { additionalProperties: false },
);
const controlDepthRefusal = Type.Object(
  {
    version: Type.Literal(MEMBER_WORKER_VERSION),
    error: Type.Literal("request-too-deep"),
    path: Type.String({ pattern: "^\\$(?:(?:\\.field)?\\[[0-9]{1,5}\\]){16}$" }),
  },
  { additionalProperties: false },
);

class ControlDepthRefusal extends Error {
  constructor(readonly path: string) {
    super(`Request too deeply nested at ${path}.`);
  }
}

export function isLegacyMemberWorkerControlRefusal(reply: unknown) {
  return Value.Check(legacyControlRefusal, reply);
}

export async function readMemberWorkerDiskPressure(
  signal: AbortSignal,
  control = createMemberWorkerControl(),
) {
  const request = {
    version: MEMBER_WORKER_VERSION,
    requestId: randomUUID(),
    op: "readiness.disk",
  } as const;
  const reply = await control.exchange(request, () => signal.throwIfAborted(), signal);
  if (isLegacyMemberWorkerControlRefusal(reply)) {
    return "unavailable";
  }
  try {
    return parseMemberWorkerResponse(
      request,
      {
        pressure: Type.Union([
          Type.Literal("normal"),
          Type.Literal("warning"),
          Type.Literal("critical"),
        ]),
      },
      reply,
    ).pressure;
  } catch (error) {
    if (error instanceof MemberWorkerFailure && error.reason === "not-ready") {
      return "unavailable";
    }
    throw error;
  }
}

type TransportRefusal = (
  reason: MemberWorkerTransportFailure["transportReason"],
  message: string,
) => MemberWorkerTransportFailure;

async function inspectPrivateEndpoint(
  path: string,
  uid: number,
  assertCurrent: () => void,
  refuse: TransportRefusal,
) {
  const directory = await lstat(dirname(path));
  assertCurrent();
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw refuse(
      "endpoint-directory-custody",
      "The script worker endpoint has unconfirmed directory custody.",
    );
  }
  const stat = await lstat(path);
  assertCurrent();
  if (!stat.isSocket() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw refuse(
      "endpoint-socket-custody",
      "The script worker endpoint has unconfirmed protected-service custody.",
    );
  }
  return stat;
}

async function inspectEndpoint(
  uid: number,
  gid: number,
  assertCurrent: () => void,
  privateEndpoint: string | undefined,
  refuse: TransportRefusal,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        if (privateEndpoint) {
          return await inspectPrivateEndpoint(privateEndpoint, uid, assertCurrent, refuse);
        }
        for (const path of ["/", "/private", "/private/var", "/private/var/db"]) {
          const directory = await lstat(path);
          assertCurrent();
          if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022) !== 0) {
            throw refuse(
              "endpoint-directory-custody",
              "The script worker endpoint has unconfirmed directory custody.",
            );
          }
        }
        const socketDirectory = await lstat(endpointDirectory);
        assertCurrent();
        if (
          !socketDirectory.isDirectory() ||
          socketDirectory.uid !== 0 ||
          socketDirectory.gid !== workerGroup ||
          (socketDirectory.mode & 0o7777) !== 0o731
        ) {
          throw refuse(
            "endpoint-directory-custody",
            "The script worker endpoint has unconfirmed directory custody.",
          );
        }
        const stat = await lstat(launchdEndpoint);
        assertCurrent();
        if (
          !stat.isSocket() ||
          stat.uid !== uid ||
          stat.gid !== gid ||
          (stat.mode & 0o777) !== 0o600
        ) {
          throw refuse(
            "endpoint-socket-custody",
            "The script worker endpoint has unconfirmed protected-service custody.",
          );
        }
        return stat;
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(refuse("endpoint-custody-timeout", "Script worker endpoint custody timed out.")),
          phaseMilliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function parseFrame(bytes: Buffer): unknown {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  const objects: (Set<string> | null)[] = [];
  let key = false;
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\],:]|[^{}[\],:\s"]+/gu;
  for (const token of text.matchAll(tokens)) {
    const part = token[0];
    if (part === "{" || part === "[") {
      if (objects.length >= 16) {
        throw new Error("The script worker response is too deeply nested.");
      }
      objects.push(part === "{" ? new Set() : null);
      key = part === "{";
    } else if (part === "}" || part === "]") {
      objects.pop();
      key = false;
    } else if (part === ",") {
      key = objects.at(-1) instanceof Set;
    } else if (part === ":") {
      key = false;
    } else if (key) {
      const name: unknown = JSON.parse(part);
      if (typeof name !== "string") {
        throw new Error("The script worker returned an invalid key.");
      }
      const names = objects.at(-1);
      if (!names || names.has(name)) {
        throw new Error("The script worker returned duplicate keys.");
      }
      names.add(name);
      key = false;
    }
  }
  return value;
}

/**
 * Fixed launchd endpoint custody is separate from native getpeereid authentication. A candidate
 * proof lane passes its disposable guest's socket, which must sit in a private directory owned by
 * this service user.
 */
/** Cleanup and user turns, then user warm-ups, then automation and Research runs. */
export function memberWorkerControlLane(
  op: MemberWorkerRequest["op"],
  context: Parameters<MemberWorkerControl["exchange"]>[4],
): MemberWorkerControlLane | undefined {
  if (context && "healthProbe" in context) {
    return undefined;
  }
  if (op === "workspace.close") {
    return "foreground";
  }
  if (context && "id" in context && context.background) {
    return "warm";
  }
  return context && "backgroundRun" in context ? "run" : "foreground";
}

/**
 * Strict-priority admission for control sockets. Nothing is refused; warm-ups and runs together
 * hold at most backgroundControlSlots, so the last slot is always open to user work, and runs
 * leave one of those to warm-ups while any is in flight. A lane is read again on each wake: a
 * warm-up that a user Send joined is foreground from then on.
 */
export function createMemberWorkerControlAdmission() {
  let active = 0;
  let backgroundActive = 0;
  let runActive = 0;
  let warmups = 0;
  // Arrival order; admission picks the highest-priority admissible lane first.
  const waiters: { lane: () => MemberWorkerControlLane }[] = [];
  let released = Promise.withResolvers<void>();
  const wakeQueue = () => {
    released.resolve();
    released = Promise.withResolvers<void>();
  };
  const admissible = (lane: MemberWorkerControlLane) =>
    active < workControlSlots &&
    (lane === "foreground" ||
      (backgroundActive < backgroundControlSlots &&
        (lane === "warm" || runActive < backgroundControlSlots - Math.min(warmups, 1))));
  const nextWaiter = () => {
    let next: (typeof waiters)[number] | undefined;
    let nextPriority = Infinity;
    for (const waiter of waiters) {
      const lane = waiter.lane();
      if (admissible(lane) && controlLanePriority[lane] < nextPriority) {
        next = waiter;
        nextPriority = controlLanePriority[lane];
      }
    }
    return next;
  };
  return {
    /** Resolves with a one-shot release once the lane holds a slot. */
    async admit(
      lane: () => MemberWorkerControlLane,
      signal?: AbortSignal,
      afterWake?: () => void,
      noteWait?: (milliseconds: number) => void,
    ) {
      if (waiters.length || !admissible(lane())) {
        const waiter = { lane };
        waiters.push(waiter);
        const waitStarted = noteWait ? performance.now() : undefined;
        try {
          while (nextWaiter() !== waiter) {
            const availability = released.promise;
            await (signal
              ? racePromiseWithAbortSignal(availability, signal, (aborted) => aborted.reason)
              : availability);
            afterWake?.();
          }
        } finally {
          waiters.splice(waiters.indexOf(waiter), 1);
          wakeQueue();
        }
        if (waitStarted !== undefined) {
          noteWait?.(performance.now() - waitStarted);
        }
      }
      const admittedLane = lane();
      const background = admittedLane !== "foreground";
      const run = admittedLane === "run";
      active++;
      if (background) {
        backgroundActive++;
      }
      if (run) {
        runActive++;
      }
      let held = true;
      return () => {
        if (!held) {
          return;
        }
        held = false;
        active--;
        if (background) {
          backgroundActive--;
        }
        if (run) {
          runActive--;
        }
        wakeQueue();
      };
    },
    /** Warm-ups in flight changed or a Send joined one: admit by the new lanes now. */
    reprioritize(inFlightWarmups: number) {
      warmups = inFlightWarmups;
      wakeQueue();
    },
  };
}

export function createMemberWorkerControl(privateEndpoint?: string): MemberWorkerControl {
  const endpoint = privateEndpoint ?? launchdEndpoint;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const admission = createMemberWorkerControlAdmission();
  async function supports(
    op: "readiness.networkless" | "readiness.orchestration",
    assertCurrent: () => void,
    signal: AbortSignal,
  ) {
    const request = { version: MEMBER_WORKER_VERSION, requestId: randomUUID(), op } as const;
    const reply = await control.exchange(request, assertCurrent, signal);
    if (isLegacyMemberWorkerControlRefusal(reply)) {
      return false;
    }
    try {
      return parseMemberWorkerResponse(request, { ready: Type.Literal(true) }, reply).ready;
    } catch (error) {
      if (error instanceof MemberWorkerFailure && error.reason === "not-ready") {
        return false;
      }
      throw error;
    }
  }
  const control: MemberWorkerControl = {
    supportsNetworklessExecution: (assertCurrent, signal) =>
      supports("readiness.networkless", assertCurrent, signal),
    supportsOrchestrationProof: (assertCurrent, signal) =>
      supports("readiness.orchestration", assertCurrent, signal),
    reprioritize: admission.reprioritize,
    async exchange(request, assertCurrent, signal, onDispatch, context, reporting) {
      const responseMilliseconds =
        request.op === "workspace.open"
          ? workspaceOpenResponseMilliseconds
          : ordinaryResponseMilliseconds;
      const warmLease = context && "id" in context ? context : undefined;
      const lane = memberWorkerControlLane(request.op, context);
      const healthProbe = lane === undefined;
      const currentLane = () => memberWorkerControlLane(request.op, context) ?? "foreground";
      const refuse: TransportRefusal = (reason, message) =>
        new MemberWorkerTransportFailure(request.op, reason, message);
      const reportFailure = (error: unknown) => {
        if (
          error instanceof MemberWorkerConnectionLost ||
          error instanceof MemberWorkerControlTimeout
        ) {
          error.operation = request.op;
        }
        if (healthProbe) {
          return; // The sampled health check reports only sustained outages.
        }
        const failure = nativeWorkerStartFailure(error, {});
        const reason =
          error instanceof ControlDepthRefusal
            ? "request-too-deep"
            : error instanceof MemberWorkerTransportFailure
              ? error.transportReason
              : (failure?.refusalReason ?? memberWorkerAdmissionCode(error));
        if (request.op === "readiness" && reason === "not-ready") {
          return;
        }
        if (
          reporting?.quietWorkspaceRefusals &&
          request.op === "workspace.open" &&
          (reason === "capacity" || reason === "workspace-open-failed")
        ) {
          return;
        }
        process.stderr.write(
          `[protected-worker-refusal] ${JSON.stringify({
            op: request.op,
            requestId: request.requestId,
            owner: lane,
            leaseId: warmLease?.id,
            reason,
            ...(error instanceof ControlDepthRefusal && { path: error.path }),
            ...(failure && { errorClass: failure.errorClass }),
            ...(failure &&
              "workspaceOpenDiagnostic" in failure && {
                workspaceOpenDiagnostic: failure.workspaceOpenDiagnostic,
              }),
            ...(reason === "unknown" && { errorKind: memberWorkerErrorKind(error) }),
            ...(failure && "exitCode" in failure && { exitCode: failure.exitCode }),
          })}\n`,
        );
      };
      const admitted = () => {
        signal?.throwIfAborted();
        assertCurrent();
      };
      admitted();
      if (
        uid === undefined ||
        gid === undefined ||
        uid === 0 ||
        process.geteuid?.() !== uid ||
        process.getegid?.() !== gid
      ) {
        throw refuse(
          "service-identity",
          "The script worker requires the existing protected service identity.",
        );
      }
      // The serialized health sampler checks the endpoint, not work admission.
      const releaseWorkSlot =
        lane === undefined
          ? () => {}
          : await admission.admit(currentLane, signal, admitted, warmLease?.noteControlWait);
      let socketOwnsSlot = false;
      try {
        const before = await inspectEndpoint(uid, gid, admitted, privateEndpoint, refuse);
        admitted();
        const frame = encodeMemberWorkerRequest(request);
        if (!frame) {
          throw refuse("request-size", "The script request is too large.");
        }
        const reply = await new Promise<unknown>((resolve, reject) => {
          const socket = createConnection({ path: endpoint });
          if (!healthProbe) {
            socketOwnsSlot = true;
            socket.once("close", releaseWorkSlot);
          }
          let timer = setTimeout(
            () => fail(new MemberWorkerControlTimeout("connect")),
            phaseMilliseconds,
          );
          const header = Buffer.alloc(4);
          let headerBytes = 0;
          let response: Buffer | undefined;
          let responseBytes = 0;
          let dispatched = false;
          let finished = false;
          function fail(error: unknown) {
            if (finished) {
              return;
            }
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (!healthProbe && dispatched && !socket.destroyed && !socket.readableEnded) {
              // Cancellation cannot free a native slot until the guest settles the request.
              response = undefined;
              timer = setTimeout(() => socket.destroy(), responseMilliseconds).unref();
              socket.once("close", () => clearTimeout(timer));
              reject(error);
              return;
            }
            if (socket.closed) {
              reject(error);
            } else {
              socket.once("close", () => reject(error));
            }
            socket.destroy();
          }
          function onAbort() {
            try {
              signal?.throwIfAborted();
            } catch (error) {
              fail(error);
            }
          }
          socket.once("error", (error) => {
            fail(
              hasErrnoCode(error, "ECONNRESET") || hasErrnoCode(error, "ECONNREFUSED")
                ? new MemberWorkerConnectionLost(error.message, { cause: error })
                : error,
            );
          });
          signal?.addEventListener("abort", onAbort, { once: true });
          onAbort();
          socket.once("connect", () => {
            void (async () => {
              const after = await lstat(endpoint);
              admitted();
              if (
                after.dev !== before.dev ||
                after.ino !== before.ino ||
                after.uid !== before.uid ||
                after.gid !== before.gid ||
                after.mode !== before.mode
              ) {
                throw refuse(
                  "endpoint-changed",
                  "The script worker endpoint changed during connection.",
                );
              }
              if (finished) {
                return;
              }
              clearTimeout(timer);
              timer = setTimeout(
                () => fail(new MemberWorkerControlTimeout("write")),
                phaseMilliseconds,
              );
              admitted();
              onDispatch?.();
              dispatched = true;
              socket.write(frame, (error) => {
                try {
                  if (error) {
                    throw error;
                  }
                  admitted();
                  if (finished) {
                    return;
                  }
                  clearTimeout(timer);
                  timer = setTimeout(
                    () => fail(new MemberWorkerControlTimeout("reply")),
                    responseMilliseconds,
                  );
                } catch (failure) {
                  fail(failure);
                }
              });
            })().catch(fail);
          });
          socket.on("data", (chunk: Buffer) => {
            if (finished) {
              return;
            }
            try {
              admitted();
              let offset = 0;
              if (headerBytes < 4) {
                const length = Math.min(4 - headerBytes, chunk.length);
                chunk.copy(header, headerBytes, 0, length);
                headerBytes += length;
                offset += length;
                if (headerBytes === 4) {
                  const size = header.readUInt32BE();
                  if (!size || size > MEMBER_WORKER_FRAME_BYTES) {
                    const message = "The script worker returned an invalid frame size.";
                    throw request.op === "native.exchange"
                      ? refuse("invalid-frame-size", message)
                      : new Error(message);
                  }
                  response = Buffer.alloc(size);
                }
              }
              if (response) {
                const length = chunk.length - offset;
                if (length > response.length - responseBytes) {
                  const message = "The script worker returned trailing frame bytes.";
                  throw request.op === "native.exchange"
                    ? refuse("trailing-frame-bytes", message)
                    : new Error(message);
                }
                chunk.copy(response, responseBytes, offset);
                responseBytes += length;
              }
            } catch (error) {
              fail(error);
            }
          });
          socket.once("end", () => {
            if (finished) {
              socket.destroy();
              return;
            }
            try {
              admitted();
              if (!response || responseBytes !== response.length) {
                throw new MemberWorkerConnectionLost(
                  "The script worker closed before confirming the operation.",
                );
              }
              let result: unknown;
              try {
                result = parseFrame(response);
              } catch (error) {
                if (request.op !== "native.exchange") {
                  throw error;
                }
                throw refuse(
                  "invalid-frame-encoding",
                  "The script worker returned an invalid response frame.",
                );
              }
              // This socket can report admission failure, but never acknowledge an unbound operation.
              if (Value.Check(controlDepthRefusal, result)) {
                if (request.op === "native.exchange") {
                  throw refuse("request-too-deep", "The script request is too deeply nested.");
                }
                throw new ControlDepthRefusal(result.path);
              }
              if (
                request.op === "workspace.executeLocal" &&
                Value.Check(legacyControlRefusal, result)
              ) {
                throw new MemberWorkerFailure("not-ready");
              }
              admitted();
              if (finished) {
                return;
              }
              finished = true;
              clearTimeout(timer);
              signal?.removeEventListener("abort", onAbort);
              socket.once("close", () => {
                try {
                  admitted();
                  resolve(result);
                } catch (error) {
                  reject(error);
                }
              });
              socket.destroy();
            } catch (error) {
              fail(error);
            }
          });
          socket.once("close", () => {
            if (!finished) {
              fail(
                new MemberWorkerConnectionLost(
                  "The script worker connection closed without a confirmed result.",
                ),
              );
            }
          });
        });
        if (typeof reply === "object" && reply !== null && Object.hasOwn(reply, "error")) {
          try {
            parseMemberWorkerResponse(request, {}, reply);
          } catch (error) {
            reportFailure(error);
          }
        }
        return reply;
      } catch (error) {
        reportFailure(error);
        throw error;
      } finally {
        if (!healthProbe && !socketOwnsSlot) {
          releaseWorkSlot();
        }
      }
    },
  };
  return control;
}
