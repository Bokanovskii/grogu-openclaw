import { randomUUID } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import {
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
  stripPrivateDisclosureHeaders,
  targetDisclosureHeader,
  type ProtectedChatTarget,
  type ProtectedEntryDisclosureStatus,
} from "./chat-disclosures.js";
import { memberWorkerAcceptanceControlMs } from "./member-worker-acceptance.js";

const acceptanceAction = "member-worker-acceptance";
const disclosureHoldAction = "hold-disclosure";
const disclosureStatusAction = "disclosure-status";
const disclosureTimeoutMs = 5_000;
const disclosureIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
type EntryDisclosures = {
  hold(id: string, runtimeRequest: string, target: ProtectedChatTarget): void;
  status(target: ProtectedChatTarget): ProtectedEntryDisclosureStatus;
};
const actionsByTarget = {
  runtime: ["drain", acceptanceAction],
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
  if (action === disclosureHoldAction || action === disclosureStatusAction) {
    return disclosureTimeoutMs;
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
  handle: (action: string, signal: AbortSignal) => Promise<unknown>,
  target: DeploymentControlTarget = "runtime",
  entryDisclosures?: EntryDisclosures,
) {
  const actions = controlActions(target);
  if (entryDisclosures && target !== "entry") {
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
    const disclosures =
      action === disclosureHoldAction || action === disclosureStatusAction
        ? entryDisclosures
        : undefined;
    if (
      closing ||
      request.method !== "POST" ||
      (!actions.includes(action) && !disclosures) ||
      request.headers["transfer-encoding"] !== undefined ||
      (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0")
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
    const operation = Promise.resolve()
      .then(() => {
        if (!disclosures) {
          return handle(action, controller.signal);
        }
        controller.signal.throwIfAborted();
        const disclosureTarget = readDisclosureTarget(request.headers);
        if (action === disclosureStatusAction) {
          return { status: disclosures.status(disclosureTarget) };
        }
        disclosures.hold(
          disclosureId(request.headers[proxyDisclosureHeader]),
          disclosureId(request.headers[runtimeDisclosureHeader]),
          disclosureTarget,
        );
        return { held: true };
      })
      .then((result) => {
        controller.signal.throwIfAborted();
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
        process.stderr.write("Protected deployment control failed. Inspect the service logs.\n");
        if (!response.destroyed) {
          response.writeHead(503).end();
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
              throw new Error(
                "Deployment control refused the operation. Inspect the service logs.",
              );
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
    return async (target: ProtectedChatTarget) => {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(disclosureTimeoutMs)]);
      const result = await callControl(
        socketPath,
        disclosureHoldAction,
        {
          [proxyDisclosureHeader]: disclosureId(id),
          [runtimeDisclosureHeader]: runtimeRequest,
          [targetDisclosureHeader]: encodeDisclosureTarget(target),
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
