import { randomUUID } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { isProtectedPersonalConnectionsStatusV2 } from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { racePromiseWithAbortSignal, waitForAbortSignal } from "../../src/infra/abort-signal.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import {
  sdkErrorDiagnosticPrefix,
  uuidPattern,
} from "../../src/state/protected-feedback-contract.js";
import { isProtectedToolEvidence } from "../../src/state/protected-tool-telemetry.js";
import {
  kindDisclosureHeader,
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
  stripPrivateDisclosureHeaders,
  targetDisclosureHeader,
  type ProtectedChatAdmissionCloseMode,
  type createProtectedChatDisclosures,
  type ProtectedChatDisclosureKind,
  type ProtectedChatTarget,
  type ProtectedEntryDisclosureStatus,
} from "./chat-disclosures.js";
import { ProtectedError } from "./errors.js";
import { memberWorkerAcceptanceControlMs } from "./member-worker-acceptance.js";
import type { createProtectedReleaseEntry } from "./release-entry.js";
import type { OnProtectedResponseSettled } from "./server.js";

const acceptanceAction = "member-worker-acceptance";
export const ownerCopilotQualificationAction = "qualify-owner-copilot";
export const seatsAeroLoginAction = "seats-aero-login";
export const ownerGmailDelegationAction = "owner-gmail-delegation";
export const ownerConnectionsStatusAction = "owner-connections-status";
const turnToolEvidencePrefix = "turn-tool-evidence/";

export function getTurnToolEvidenceRunId(action: string): string | undefined {
  if (!action.startsWith(turnToolEvidencePrefix)) {
    return;
  }
  const runId = action.slice(turnToolEvidencePrefix.length);
  return uuidPattern.test(runId) ? runId : undefined;
}

const storageAlertActions = {
  "host-storage-alert-20": { thresholdGiB: 20 },
  "host-storage-alert-30": { thresholdGiB: 30 },
  "host-storage-alert-20-quarantined": { thresholdGiB: 20, quarantined: true },
  "host-storage-alert-30-quarantined": { thresholdGiB: 30, quarantined: true },
  "worker-storage-alert-warning": { pressure: "warning" },
  "worker-storage-alert-critical": { pressure: "critical" },
} as const;

export function getStorageAlertAction(action: string) {
  return Object.entries(storageAlertActions).find(([name]) => name === action)?.[1];
}
const disclosureHoldAction = "hold-disclosure";
const disclosureStatusAction = "disclosure-status";
const disclosureFenceAction = "fence-disclosure";
const disclosureTimeoutMs = 5_000;
const disclosureFenceTimeoutMs = 30_000;
const disclosureIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
type EntryDisclosures = {
  hold(
    id: string,
    runtimeRequest: string,
    target: ProtectedChatTarget,
    kind?: ProtectedChatDisclosureKind,
  ): void;
  status(target: ProtectedChatTarget): ProtectedEntryDisclosureStatus;
};
type CloseEntryDisclosure = ReturnType<
  typeof createProtectedReleaseEntry
>["closeDisclosureAdmission"];
type CloseLocalDisclosure = ReturnType<
  typeof createProtectedChatDisclosures
>["closeTrackedAdmission"];
export type ExistingChatPrivacyAuthority = ProtectedAdmissionIdentity & {
  assertCurrent(): void;
  revalidate(): Promise<void>;
};
export type WithClosedProtectedChatAdmission = <T>(
  target: ProtectedChatTarget,
  lifetime: AbortSignal,
  use: (fence: {
    target: Readonly<ProtectedChatTarget>;
    signal: AbortSignal;
    assertCurrent: (target: ProtectedChatTarget) => void;
  }) => Promise<T>,
  mode?: ProtectedChatAdmissionCloseMode,
) => Promise<
  { status: "completed"; value: T } | { status: "exporting" | "already_closed" | "busy" }
>;
type DisclosureRuntime = {
  fetch: (
    request: Request,
    onSettled: OnProtectedResponseSettled,
    withClosedAdmission?: WithClosedProtectedChatAdmission,
  ) => Promise<Response>;
  chatDisclosures: { closeTrackedAdmission: CloseLocalDisclosure };
};
const actionsByTarget = {
  runtime: [
    "drain",
    acceptanceAction,
    ownerCopilotQualificationAction,
    seatsAeroLoginAction,
    ownerGmailDelegationAction,
    ownerConnectionsStatusAction,
    ...Object.keys(storageAlertActions),
  ],
  entry: ["begin", "ready", "status", "probe"],
};
type DeploymentControlTarget = keyof typeof actionsByTarget;

function controlActions(target: DeploymentControlTarget) {
  const actions = actionsByTarget[target];
  if (!actions) {
    throw new Error("Unknown private deployment control target.");
  }
  return actions;
}

function operationTimeout(action: string) {
  if (action === seatsAeroLoginAction) {
    return 12 * 60_000;
  }
  if (getStorageAlertAction(action)) {
    return 35_000;
  }
  if (action === disclosureHoldAction || action === disclosureStatusAction) {
    return disclosureTimeoutMs;
  }
  if (action === disclosureFenceAction) {
    return disclosureFenceTimeoutMs;
  }
  return action === acceptanceAction ? memberWorkerAcceptanceControlMs : 130_000;
}

function disclosureId(value: string | string[] | null | undefined) {
  if (typeof value !== "string" || !disclosureIdPattern.test(value)) {
    throw new Error("Invalid private disclosure request identity.");
  }
  return value;
}

function readDisclosureTarget(headers: IncomingHttpHeaders): ProtectedChatTarget {
  const raw = headers[targetDisclosureHeader];
  if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{1,2048}$/u.test(raw)) {
    throw new Error("Invalid private disclosure target.");
  }
  const target: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  if (
    !Array.isArray(target) ||
    target.length !== 2 ||
    typeof target[0] !== "string" ||
    target[0].length === 0 ||
    target[0].length > 200 ||
    typeof target[1] !== "string" ||
    target[1].length === 0 ||
    target[1].length > 200
  ) {
    throw new Error("Invalid private disclosure target.");
  }
  return { ownerProfileId: target[0], chatId: target[1] };
}

export async function createProtectedDeploymentControl(
  socketPath: string,
  handle: (action: string, signal: AbortSignal, publish: (url: string) => void) => Promise<unknown>,
  target: DeploymentControlTarget = "runtime",
  entryDisclosures?: EntryDisclosures,
  closeEntryDisclosure?: CloseEntryDisclosure,
) {
  const actions = controlActions(target);
  if ((entryDisclosures || closeEntryDisclosure) && target !== "entry") {
    throw new Error("Only the private entry control owns public disclosures.");
  }
  const directory = await lstat(path.dirname(socketPath));
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o077) !== 0
  ) {
    throw new Error("Deployment control requires a private service-owned directory.");
  }
  try {
    const existing = await lstat(socketPath);
    if (!existing.isSocket() || existing.uid !== process.getuid?.()) {
      throw new Error("Deployment control path is not a service-owned socket.");
    }
    await new Promise<void>((resolve, reject) => {
      const probe = connect(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        reject(new Error("Another process owns deployment control."));
      });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED") {
          resolve();
        } else {
          reject(error);
        }
      });
    });
    await unlink(socketPath);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  let closing = false;
  const operations = new Map<AbortController, Promise<void>>();
  const server = createServer({ requestTimeout: 130_000 }, (request, response) => {
    response.once("finish", () => {
      if (closing) {
        server.closeIdleConnections();
      }
    });
    const action = request.url?.slice(1) ?? "";
    const isTurnToolEvidence = target === "runtime" && getTurnToolEvidenceRunId(action);
    const fence = action === disclosureFenceAction ? closeEntryDisclosure : undefined;
    const disclosures =
      action === disclosureHoldAction || action === disclosureStatusAction
        ? entryDisclosures
        : undefined;
    if (
      closing ||
      request.method !== "POST" ||
      (!actions.includes(action) && !disclosures && !fence && !isTurnToolEvidence) ||
      (fence
        ? request.headers["transfer-encoding"] !== "chunked" ||
          request.headers["content-length"] !== undefined
        : request.headers["transfer-encoding"] !== undefined ||
          (request.headers["content-length"] !== undefined &&
            request.headers["content-length"] !== "0"))
    ) {
      response.writeHead(404).end();
      return;
    }
    const controller = new AbortController();
    const disconnected = () => {
      if (!response.writableFinished) {
        controller.abort();
      }
    };
    response.once("close", disconnected);
    request.once("aborted", disconnected);
    response.setTimeout(operationTimeout(action), () => {
      controller.abort();
      response.destroy();
    });
    if (fence) {
      const localClosed = createDeferredCore();
      let phase = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        if (phase !== "closing" || chunk !== "L") {
          controller.abort(new Error("Invalid private disclosure fence acknowledgement."));
          return;
        }
        phase = "local";
        localClosed.resolve();
      });
      request.once("end", () => controller.abort());
      const operation = Promise.resolve()
        .then(() =>
          fence(
            readDisclosureTarget(request.headers),
            disclosureId(request.headers[runtimeDisclosureHeader]),
            AbortSignal.any([controller.signal, AbortSignal.timeout(disclosureFenceTimeoutMs)]),
            localClosed.promise,
            (next) => {
              phase = next;
              response.write(next === "closing" ? "C" : "D");
            },
          ),
        )
        .then((result) => {
          if (result === "exporting") {
            controller.signal.throwIfAborted();
            response
              .writeHead(409, {
                connection: "close",
                "content-length": "0",
                [kindDisclosureHeader]: "export",
              })
              .end();
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            process.stderr.write(
              "Protected disclosure fence was refused. Inspect the service logs.\n",
            );
          }
          if (!response.headersSent && !response.destroyed) {
            response.writeHead(503, { connection: "close" }).end();
          }
        })
        .finally(() => {
          operations.delete(controller);
          if (!response.writableEnded) {
            response.destroy();
          }
        });
      operations.set(controller, operation);
      return;
    }
    const login = action === seatsAeroLoginAction;
    const writeLoginFrame = (frame: unknown) => {
      controller.signal.throwIfAborted();
      if (!login) {
        throw new Error("This control action does not stream sign-in results.");
      }
      const line = JSON.stringify(frame);
      if (typeof line !== "string" || Buffer.byteLength(line) > 16_000) {
        throw new Error("Private sign-in response exceeded its bound.");
      }
      if (!response.headersSent) {
        response.writeHead(200, {
          "content-type": "application/x-ndjson",
          "cache-control": "no-store",
        });
      }
      response.write(`${line}\n`);
    };
    const operation = Promise.resolve()
      .then(() => {
        if (!disclosures) {
          return handle(action, controller.signal, (url) => writeLoginFrame({ url }));
        }
        controller.signal.throwIfAborted();
        const disclosureTarget = readDisclosureTarget(request.headers);
        if (action === disclosureStatusAction) {
          return { status: disclosures.status(disclosureTarget) };
        }
        const kind = request.headers[kindDisclosureHeader];
        if (kind !== undefined && kind !== "export") {
          throw new Error("Invalid private disclosure kind.");
        }
        disclosures.hold(
          disclosureId(request.headers[proxyDisclosureHeader]),
          disclosureId(request.headers[runtimeDisclosureHeader]),
          disclosureTarget,
          kind,
        );
        return { held: true };
      })
      .then((result) => {
        controller.signal.throwIfAborted();
        if (login) {
          writeLoginFrame({ result });
          response.end();
          return;
        }
        const bytes = JSON.stringify(result);
        if (typeof bytes !== "string" || Buffer.byteLength(bytes) > 64_000) {
          throw new Error("Private deployment result exceeded its bound or was invalid.");
        }
        if (!response.destroyed) {
          response.writeHead(200, {
            "content-type": "application/json",
            "cache-control": "no-store",
          });
          response.end(bytes);
        }
      })
      .catch(() => {
        if (!login || !controller.signal.aborted) {
          process.stderr.write("Protected deployment control failed. Inspect the service logs.\n");
        }
        if (!response.destroyed) {
          if (response.headersSent) {
            response.destroy();
          } else {
            response.writeHead(503).end();
          }
        }
      })
      .finally(() => {
        operations.delete(controller);
        response.removeListener("close", disconnected);
        request.removeListener("aborted", disconnected);
      });
    operations.set(controller, operation);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  return {
    async close() {
      closing = true;
      for (const controller of operations.keys()) {
        controller.abort();
      }
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
        ...operations.values(),
      ]);
    },
  };
}

export function callProtectedDeploymentControl(
  socketPath: string,
  action: string,
  target: DeploymentControlTarget = "runtime",
) {
  if (!controlActions(target).includes(action)) {
    throw new Error("Unknown private deployment operation.");
  }
  return callControl(socketPath, action);
}

export async function callProtectedTurnToolEvidence(socketPath: string, runId: string) {
  const action = `${turnToolEvidencePrefix}${runId}`;
  if (!getTurnToolEvidenceRunId(action)) {
    throw new Error("Invalid retained tool evidence run UUID.");
  }

  const result = await callControl(socketPath, action);
  if (result === null) {
    return null;
  }
  if (!isRecord(result)) {
    throw new Error("Invalid retained turn evidence response.");
  }
  const { toolEvidence, sdkErrorDiagnostic } = result;
  if (
    (toolEvidence !== undefined && !isProtectedToolEvidence(toolEvidence)) ||
    (sdkErrorDiagnostic !== undefined &&
      (typeof sdkErrorDiagnostic !== "string" ||
        !sdkErrorDiagnostic.startsWith(sdkErrorDiagnosticPrefix) ||
        Buffer.byteLength(sdkErrorDiagnostic) > 1024)) ||
    (toolEvidence === undefined && sdkErrorDiagnostic === undefined)
  ) {
    throw new Error("Invalid retained turn evidence response.");
  }
  return { toolEvidence, sdkErrorDiagnostic };
}

export async function readProtectedInstalledOwnerConnectionsStatus(socketPath: string) {
  const status = await callControl(
    socketPath,
    ownerConnectionsStatusAction,
    undefined,
    AbortSignal.timeout(30_000),
  );
  if (!isProtectedPersonalConnectionsStatusV2(status)) {
    throw new Error("Installed owner connection status was invalid.");
  }
  return status;
}

export class DeploymentControlHttpError extends Error {
  constructor(readonly statusCode: number | undefined) {
    super("Deployment control refused the operation. Inspect the service logs.");
  }
}

export function callProtectedSeatsAeroLogin(
  socketPath: string,
  signal: AbortSignal,
  publishUrl: (url: string) => void,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: `/${seatsAeroLoginAction}`,
        method: "POST",
        timeout: operationTimeout(seatsAeroLoginAction),
        signal,
      },
      async (response) => {
        try {
          if (response.statusCode !== 200) {
            throw new DeploymentControlHttpError(response.statusCode);
          }
          let bytes = 0;
          let pending = "";
          let published = false;
          let result: unknown;
          response.setEncoding("utf8");
          for await (const chunk of response) {
            bytes += Buffer.byteLength(chunk);
            if (bytes > 32_002) {
              throw new Error("Private sign-in response exceeded its bound.");
            }
            const lines = (pending + chunk).split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
              const frame: unknown = JSON.parse(line);
              if (frame && typeof frame === "object" && result === undefined) {
                if ("url" in frame && typeof frame.url === "string" && !published) {
                  published = true;
                  publishUrl(frame.url);
                  continue;
                }
                if ("result" in frame && frame.result !== undefined) {
                  result = frame.result;
                  continue;
                }
              }
              throw new Error("Invalid private sign-in response.");
            }
          }
          if (pending || result === undefined) {
            throw new Error("Private sign-in response ended before completion.");
          }
          resolve(result);
        } catch (error) {
          response.destroy();
          reject(error);
        }
      },
    );
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("Seats.aero sign-in timed out.")));
    request.end();
  });
}

function callControl(
  socketPath: string,
  action: string,
  headers?: Record<string, string>,
  signal?: AbortSignal,
) {
  return new Promise<unknown>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: `/${action}`,
        method: "POST",
        timeout: operationTimeout(action),
        headers,
        signal,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 64_000) {
            response.destroy(new Error("Deployment response exceeded its bound."));
          } else {
            chunks.push(chunk);
          }
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            if (response.statusCode !== 200) {
              throw new DeploymentControlHttpError(response.statusCode);
            }
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("Deployment control timed out.")));
    request.end();
  });
}

function encodeDisclosureTarget({ ownerProfileId, chatId }: ProtectedChatTarget) {
  return Buffer.from(JSON.stringify([ownerProfileId, chatId])).toString("base64url");
}

export function createProtectedProxyDisclosureRegistrar(socketPath: string) {
  return (request: Request) => {
    const id = request.headers.get(proxyDisclosureHeader);
    stripPrivateDisclosureHeaders(request.headers);
    if (id === null) {
      return;
    }
    const runtimeRequest = randomUUID();
    return async (target: ProtectedChatTarget, kind?: ProtectedChatDisclosureKind) => {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(disclosureTimeoutMs)]);
      const result = await callControl(
        socketPath,
        disclosureHoldAction,
        {
          [proxyDisclosureHeader]: disclosureId(id),
          [runtimeDisclosureHeader]: runtimeRequest,
          [targetDisclosureHeader]: encodeDisclosureTarget(target),
          ...(kind === "export" ? { [kindDisclosureHeader]: kind } : {}),
        },
        signal,
      );
      if (!result || typeof result !== "object" || !("held" in result) || result.held !== true) {
        throw new Error("The entry did not confirm the public disclosure hold.");
      }
      signal.throwIfAborted();
    };
  };
}

export function createProtectedRuntimeDisclosureTransport(socketPath: string) {
  const register = createProtectedProxyDisclosureRegistrar(socketPath);
  return {
    register,
    bind: (app: DisclosureRuntime, lifetime: AbortSignal) =>
      bindRuntimeDisclosureFence(socketPath, app, lifetime),
  };
}

function bindRuntimeDisclosureFence(
  socketPath: string,
  app: DisclosureRuntime,
  runtimeLifetime: AbortSignal,
) {
  const generation = randomUUID();
  const bound = {
    async fetch(request: Request, onSettled: OnProtectedResponseSettled) {
      const proxied = request.headers.has(proxyDisclosureHeader);
      const expected = proxied ? request.headers.get(runtimeDisclosureHeader) : null;
      if (expected !== null && expected !== generation) {
        return new Response(null, { status: 503 });
      }
      const response = await app.fetch(
        request,
        onSettled,
        proxied ? bound.withClosedAdmission : undefined,
      );
      if (!proxied && new URL(request.url).pathname !== "/healthz") {
        return response;
      }
      const headers = new Headers(response.headers);
      headers.set(runtimeDisclosureHeader, generation);
      return new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      });
    },
    async withClosedAdmission(target, lifetime, use, mode) {
      lifetime.throwIfAborted();
      runtimeLifetime.throwIfAborted();
      const exactTarget = Object.freeze({ ...target });
      const disconnected = new AbortController();
      const signal = AbortSignal.any([
        lifetime,
        runtimeLifetime,
        disconnected.signal,
        AbortSignal.timeout(disclosureFenceTimeoutMs),
      ]);
      const closing = createDeferredCore<"closing" | "exporting">();
      const drained = createDeferredCore();
      const fail =
        mode === "refuse_active_writes"
          ? new ProtectedError(
              503,
              "unavailable",
              "The chat disclosure fence could not be confirmed. Try again.",
            )
          : new Error("The live public disclosure fence was lost or refused.");
      const refuse = () => disconnected.abort(fail);
      let phase = "";
      const lost = () => {
        if (phase !== "exporting") {
          refuse();
        }
      };
      const request = httpRequest(
        {
          socketPath,
          agent: false,
          path: `/${disclosureFenceAction}`,
          method: "POST",
          headers: {
            "transfer-encoding": "chunked",
            [runtimeDisclosureHeader]: generation,
            [targetDisclosureHeader]: encodeDisclosureTarget(exactTarget),
          },
        },
        (response) => {
          response.once("close", lost);
          response.once("error", refuse);
          if (
            response.statusCode === 409 &&
            response.headers[kindDisclosureHeader] === "export" &&
            response.headers["content-length"] === "0" &&
            response.headers["transfer-encoding"] === undefined
          ) {
            response.once("end", () => {
              if (!response.complete) {
                refuse();
                return;
              }
              phase = "exporting";
              closing.resolve("exporting");
            });
            response.resume();
            return;
          }
          if (response.statusCode !== 200) {
            refuse();
            response.resume();
            return;
          }
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            for (const byte of chunk) {
              if (!phase && byte === "C") {
                phase = "closing";
                closing.resolve("closing");
              } else if (phase === "local" && byte === "D") {
                phase = "drained";
                drained.resolve();
              } else {
                refuse();
              }
            }
          });
        },
      );
      request.once("error", refuse);
      const disconnectedFromEntry = createDeferredCore();
      request.once("close", () => {
        lost();
        disconnectedFromEntry.resolve();
      });
      const assertCurrent = (current: ProtectedChatTarget) => {
        signal.throwIfAborted();
        if (
          current.ownerProfileId !== exactTarget.ownerProfileId ||
          current.chatId !== exactTarget.chatId
        ) {
          throw new Error("The public disclosure fence does not own this target.");
        }
        if (
          phase !== "drained" ||
          request.destroyed ||
          !request.socket ||
          request.socket.destroyed
        ) {
          throw new Error("The exact public disclosure fence is no longer live.");
        }
      };
      try {
        request.flushHeaders();
        const opening = await racePromiseWithAbortSignal(closing.promise, signal);
        signal.throwIfAborted();
        if (opening === "exporting") {
          return { status: "exporting" } as const;
        }
        const local = await app.chatDisclosures.closeTrackedAdmission(exactTarget, signal, mode);
        if (local.status !== "closed") {
          return local;
        }
        try {
          signal.throwIfAborted();
          phase = "local";
          request.write("L");
          await racePromiseWithAbortSignal(drained.promise, signal);
          assertCurrent(exactTarget);
          const value = await use({ target: exactTarget, signal, assertCurrent });
          assertCurrent(exactTarget);
          return { status: "completed", value } as const;
        } finally {
          local.reopen();
        }
      } finally {
        refuse();
        if (!request.destroyed) {
          // Reopen locally before releasing the entry lease. The entry closes the response
          // after cleanup; a broken connection cannot provide a cleanup acknowledgement.
          request.end();
          await Promise.race([
            disconnectedFromEntry.promise,
            waitForAbortSignal(AbortSignal.timeout(disclosureTimeoutMs)),
          ]);
          request.destroy();
        }
      }
    },
  } satisfies {
    fetch: DisclosureRuntime["fetch"];
    withClosedAdmission: WithClosedProtectedChatAdmission;
  };
  return bound;
}

/** Diagnostic only. An idle observation cannot replace closing admission at both owners. */
export async function readProtectedEntryDisclosure(
  socketPath: string,
  target: ProtectedChatTarget,
): Promise<ProtectedEntryDisclosureStatus> {
  const result = await callControl(
    socketPath,
    disclosureStatusAction,
    { [targetDisclosureHeader]: encodeDisclosureTarget(target) },
    AbortSignal.timeout(disclosureTimeoutMs),
  );
  const status =
    result && typeof result === "object" && "status" in result ? result.status : undefined;
  if (status !== "active" && status !== "unconfirmed" && status !== "idle") {
    throw new Error("The entry did not confirm its public disclosure status.");
  }
  return status;
}
