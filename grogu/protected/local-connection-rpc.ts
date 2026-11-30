import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request as httpsRequest } from "node:https";
import { createSecureContext, type ConnectionOptions, type TLSSocket } from "node:tls";

const HOST = "127.0.0.1";
const PATH = "/rpc/v1";
const CLIENT_IDENTITY = "protected-runtime.localhost";
const SERVER_IDENTITY = "connection-service.localhost";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_CONNECTIONS = 32;
const MAX_DEADLINE_MS = 30_000;
const RECEIVE_TIMEOUT_MS = 5_000;
const JSON_TYPE = "application/json";
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

type OperatorConfig = {
  port: number;
  ca: string | Buffer;
  cert: string | Buffer;
  key: string | Buffer;
};

type RequestContext = {
  requestId: string;
  deadlineMs: number;
  signal: AbortSignal;
  guardRelease: (check: () => void) => void;
};
type Handler = (payload: unknown, context: RequestContext) => unknown | Promise<unknown>;

function tlsOptions({ port, ca, cert, key }: OperatorConfig) {
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    !ca.length ||
    !cert.length ||
    !key.length
  ) {
    throw new Error("Local connection RPC requires a fixed port and explicit TLS credentials");
  }
  return { ca, cert, key, minVersion: "TLSv1.3" as const, rejectUnauthorized: true };
}

function bodySize(message: IncomingMessage): number {
  const headers = message.headersDistinct;
  const length = headers["content-length"];
  const firstLength = length?.[0];
  if (
    headers["content-type"]?.length !== 1 ||
    headers["content-type"][0] !== JSON_TYPE ||
    headers["content-encoding"] ||
    headers["transfer-encoding"] ||
    length?.length !== 1 ||
    firstLength === undefined ||
    !/^[1-9]\d*$/.test(firstLength)
  ) {
    return 0;
  }
  return Number(firstLength);
}

async function readEnvelope(message: IncomingMessage, size: number): Promise<unknown> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  for await (const chunk of message) {
    if (!Buffer.isBuffer(chunk) || offset + chunk.length > size) {
      throw new Error("Invalid local connection RPC body length");
    }
    offset += chunk.copy(bytes, offset);
  }
  if (!message.complete || offset !== size) {
    throw new Error("Incomplete local connection RPC body");
  }
  return JSON.parse(UTF8.decode(bytes));
}

function encodeEnvelope(fields: object, key: "payload" | "result", value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new Error("Local connection RPC body must be a JSON value");
  }
  const body = `${JSON.stringify(fields).slice(0, -1)},"${key}":${json}}`;
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
    throw new Error("Local connection RPC body exceeds the byte limit");
  }
  return body;
}

function isEnvelope<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function jsonHeaders(body: string) {
  return {
    "content-type": JSON_TYPE,
    "content-length": Buffer.byteLength(body),
    connection: "close",
    "cache-control": "no-store",
  };
}

export function createLocalConnectionRpcClient(config: OperatorConfig) {
  const { port } = config;
  const tls = {
    secureContext: createSecureContext(tlsOptions(config)),
    rejectUnauthorized: true,
    servername: SERVER_IDENTITY,
    checkServerIdentity: (_hostname, certificate) =>
      certificate.subjectaltname === `DNS:${SERVER_IDENTITY}`
        ? undefined
        : new Error("Unexpected local connection RPC server identity"),
  } satisfies ConnectionOptions;
  return async (
    payload: unknown,
    { deadlineMs, signal }: { deadlineMs: number; signal?: AbortSignal },
  ): Promise<unknown> => {
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const body = encodeEnvelope({ requestId, deadlineMs }, "payload", payload);
    const remaining = deadlineMs - Date.now();
    if (!Number.isSafeInteger(deadlineMs) || remaining <= 0 || remaining > MAX_DEADLINE_MS) {
      throw new Error("Invalid local connection RPC deadline");
    }
    const timeout = AbortSignal.timeout(remaining);
    const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return await new Promise((resolve, reject) => {
      let receivedResponse = false;
      const req = httpsRequest(
        {
          host: HOST,
          port,
          path: PATH,
          method: "POST",
          agent: false,
          ...tls,
          maxHeaderSize: MAX_HEADER_BYTES,
          signal: cancellation,
          headers: jsonHeaders(body),
        },
        (response) => {
          receivedResponse = true;
          const size = bodySize(response);
          if (response.statusCode !== 200 || size === 0 || size > MAX_BODY_BYTES) {
            reject(
              new Error(`Invalid local connection RPC response (HTTP ${response.statusCode})`),
            );
            response.destroy();
            return;
          }
          void readEnvelope(response, size)
            .then(
              (value) => {
                if (!isEnvelope(value, "requestId", "result") || value.requestId !== requestId) {
                  throw new Error("Invalid local connection RPC response envelope");
                }
                cancellation.throwIfAborted();
                if (Date.now() >= deadlineMs) {
                  throw new Error("Local connection RPC deadline exceeded");
                }
                resolve(value.result);
              },
              () => {
                throw new Error("Invalid local connection RPC response body");
              },
            )
            .catch(reject);
        },
      );
      req.once("error", reject);
      req.once("close", () => {
        if (!receivedResponse) {
          reject(new Error("Local connection RPC closed without a response"));
        }
      });
      req.end(body);
    });
  };
}

function rejectRequest(response: ServerResponse, status: number) {
  if (!response.destroyed && !response.writableEnded) {
    response.writeHead(status, { connection: "close", "cache-control": "no-store" }).end();
  }
}

async function handleRequest(request: IncomingMessage, response: ServerResponse, handler: Handler) {
  if (
    request.httpVersion !== "1.1" ||
    request.method !== "POST" ||
    request.url !== PATH ||
    request.headers.expect !== undefined
  ) {
    rejectRequest(response, 400);
    return;
  }
  const size = bodySize(request);
  if (size === 0 || size > MAX_BODY_BYTES) {
    rejectRequest(response, size === 0 ? 400 : 413);
    return;
  }

  let value: unknown;
  try {
    value = await readEnvelope(request, size);
  } catch {
    rejectRequest(response, 400);
    return;
  }
  if (
    !isEnvelope(value, "requestId", "deadlineMs", "payload") ||
    typeof value.requestId !== "string" ||
    !REQUEST_ID.test(value.requestId) ||
    typeof value.deadlineMs !== "number" ||
    !Number.isSafeInteger(value.deadlineMs)
  ) {
    rejectRequest(response, 400);
    return;
  }
  const { requestId, deadlineMs, payload } = value;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0 || remaining > MAX_DEADLINE_MS) {
    rejectRequest(response, 400);
    return;
  }
  if (response.destroyed || response.writableEnded) {
    return;
  }

  const disconnect = new AbortController();
  const deadline = AbortSignal.timeout(remaining);
  const signal = AbortSignal.any([disconnect.signal, deadline]);
  const onClose = () => disconnect.abort();
  const onDeadline = () => rejectRequest(response, 504);
  let releaseCheck: (() => void) | undefined;
  response.once("close", onClose);
  deadline.addEventListener("abort", onDeadline, { once: true });
  try {
    const result = await handler(payload, {
      requestId,
      deadlineMs,
      signal,
      guardRelease: (check) => {
        releaseCheck = check;
      },
    });
    if (!signal.aborted) {
      const body = encodeEnvelope({ requestId }, "result", result);
      if (Date.now() >= deadlineMs) {
        onDeadline();
      } else {
        releaseCheck?.();
        response.writeHead(200, jsonHeaders(body)).end(body);
      }
    }
  } catch {
    rejectRequest(response, Date.now() >= deadlineMs ? 504 : 500);
  } finally {
    response.off("close", onClose);
    deadline.removeEventListener("abort", onDeadline);
  }
}

export async function listenLocalConnectionRpc(config: OperatorConfig, handler: Handler) {
  const authenticated = new WeakSet<IncomingMessage["socket"]>();
  const server = createServer({
    ...tlsOptions(config),
    requestCert: true,
    handshakeTimeout: RECEIVE_TIMEOUT_MS,
    headersTimeout: RECEIVE_TIMEOUT_MS,
    requestTimeout: RECEIVE_TIMEOUT_MS,
    connectionsCheckingInterval: 1000,
    maxHeaderSize: MAX_HEADER_BYTES,
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.prependListener("secureConnection", (socket: TLSSocket) => {
    if (
      !socket.authorized ||
      socket.getPeerX509Certificate()?.subjectAltName !== `DNS:${CLIENT_IDENTITY}`
    ) {
      socket.destroy();
      return;
    }
    authenticated.add(socket);
  });
  function receive(request: IncomingMessage, response: ServerResponse) {
    // Consume admission before reading the body, even if requests are pipelined.
    if (!authenticated.delete(request.socket)) {
      request.destroy();
      return;
    }
    void handleRequest(request, response, handler);
  }
  server.on("request", receive);
  server.on("checkContinue", receive);
  server.on("checkExpectation", receive);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}
