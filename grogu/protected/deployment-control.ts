import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { memberWorkerAcceptanceControlMs } from "./member-worker-acceptance.js";

const acceptanceAction = "member-worker-acceptance";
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
  return action === acceptanceAction ? memberWorkerAcceptanceControlMs : 130_000;
}

export async function createProtectedDeploymentControl(
  socketPath: string,
  handle: (action: string, signal: AbortSignal) => Promise<unknown>,
  target: DeploymentControlTarget = "runtime",
) {
  const actions = controlActions(target);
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
    if (
      closing ||
      request.method !== "POST" ||
      !actions.includes(action) ||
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
      .then(() => handle(action, controller.signal))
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
  return new Promise<unknown>((resolve, reject) => {
    const request = httpRequest(
      { socketPath, path: `/${action}`, method: "POST", timeout: operationTimeout(action) },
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
