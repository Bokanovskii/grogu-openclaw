import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { PassThrough, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checkServerIdentity } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { resolvePinnedHostnameWithPolicy, SsrFBlockedError } from "../../../src/infra/net/ssrf.js";
import { networkLimits, type NetworkReason } from "./contract.js";

export class NetworkFailure extends Error {
  readonly reason: NetworkReason;
  constructor(reason: NetworkReason) {
    super(reason);
    this.reason = reason;
  }
}

type NetworkOperation = {
  signal: AbortSignal;
  assertCurrent: () => void;
};

async function pinDestination(hostname: string, operation: NetworkOperation) {
  operation.assertCurrent();
  const resolver = new Resolver({ timeout: networkLimits.requestMs, tries: 1 });
  const cancel = () => resolver.cancel();
  operation.signal.addEventListener("abort", cancel, { once: true });
  try {
    const pinned = await resolvePinnedHostnameWithPolicy(hostname, {
      signal: operation.signal,
      lookupFn: async (host) => {
        const family = net.isIP(host);
        if (family) {
          return [{ address: host, family }];
        }
        const records = async (query: Promise<string[]>, version: number) => {
          try {
            return (await query).map((address) => ({ address, family: version }));
          } catch (error) {
            if (
              error instanceof Error &&
              "code" in error &&
              (error.code === "ENODATA" || error.code === "ENOTFOUND")
            ) {
              return [];
            }
            throw error;
          }
        };
        const [ipv4, ipv6] = await Promise.all([
          records(resolver.resolve4(host), 4),
          records(resolver.resolve6(host), 6),
        ]);
        return [...ipv4, ...ipv6];
      },
    });
    operation.assertCurrent();
    const address = pinned.addresses[0];
    if (!address || net.isIP(address) === 0) {
      throw new NetworkFailure("destination_blocked");
    }
    return address;
  } catch (error) {
    if (error instanceof SsrFBlockedError) {
      throw new NetworkFailure("destination_blocked");
    }
    throw error;
  } finally {
    operation.signal.removeEventListener("abort", cancel);
    resolver.cancel();
  }
}

export function parseRecipeUrl(raw: string): URL {
  if (Buffer.byteLength(raw) > networkLimits.urlBytes) {
    throw new NetworkFailure("invalid_request");
  }
  const url = new URL(raw);
  if (
    Buffer.byteLength(url.href) > networkLimits.urlBytes ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    (url.port && !["80", "443"].includes(url.port))
  ) {
    throw new NetworkFailure("invalid_request");
  }
  return url;
}

function parseBrowserHostname(raw: string): string {
  const hostname = raw.replace(/^\[|\]$/g, "");
  if (
    !hostname ||
    /[/\\@?#%\s]/.test(hostname) ||
    (net.isIP(hostname) === 0 && !/^[a-zA-Z0-9.-]+$/.test(hostname))
  ) {
    throw new NetworkFailure("invalid_request");
  }
  return hostname;
}

function byteGate(maximum: number, operation: NetworkOperation) {
  let bytes = 0;
  return new Transform({
    highWaterMark: networkLimits.chunkBytes,
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      try {
        operation.assertCurrent();
        bytes += chunk.length;
        if (bytes > maximum) {
          throw new NetworkFailure("budget_exceeded");
        }
        callback(null, chunk);
      } catch (error) {
        callback(error instanceof Error ? error : new Error("Network byte gate failed."));
      }
    },
  });
}

function responseHeadersExceeded(headers: readonly string[]) {
  return (
    headers.length > 128 || Buffer.byteLength(headers.join("\r\n")) > networkLimits.headerBytes
  );
}

export async function recipeFetch(input: {
  url: URL;
  method: "GET" | "HEAD";
  operation: NetworkOperation;
  opened: (status: number, contentType?: string) => Promise<void>;
  consume: (chunk: Buffer) => Promise<void>;
}): Promise<number> {
  const { operation, url } = input;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const address = await pinDestination(hostname, operation);
  operation.assertCurrent();
  const options: https.RequestOptions = {
    host: address,
    port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
    servername: net.isIP(hostname) ? "" : hostname,
    rejectUnauthorized: true,
    checkServerIdentity: (_host, certificate) => checkServerIdentity(hostname, certificate),
    method: input.method,
    path: `${url.pathname}${url.search}`,
    headers: { host: url.host, accept: "*/*", "accept-encoding": "gzip, deflate, br" },
    agent: false,
    maxHeaderSize: networkLimits.headerBytes,
    signal: operation.signal,
  };
  const request = (url.protocol === "https:" ? https : http).request(options);
  // Preserve one over-limit field instead of silently truncating to the allowance.
  request.maxHeadersCount = 65;
  let informational = 0;
  let informationalFailure: NetworkFailure | undefined;
  request.on("information", (information) => {
    if (++informational > 4 || responseHeadersExceeded(information.rawHeaders)) {
      informationalFailure = new NetworkFailure("budget_exceeded");
      request.destroy(informationalFailure);
    }
  });
  request.once("upgrade", (_reply, socket) => {
    socket.destroy();
    request.destroy(new NetworkFailure("invalid_request"));
  });
  try {
    let responseFailure: Error | undefined;
    const reply = await new Promise<http.IncomingMessage>((resolve, reject) => {
      request.once("response", (response) => {
        response.on("error", (error: Error) => {
          responseFailure = error;
        });
        resolve(response);
      });
      request.once("error", (error: NodeJS.ErrnoException) =>
        reject(
          error.code === "HPE_HEADER_OVERFLOW" ? new NetworkFailure("budget_exceeded") : error,
        ),
      );
      request.once("upgrade", () => reject(new NetworkFailure("invalid_request")));
      request.end();
    });
    operation.assertCurrent();
    if (informationalFailure) {
      throw informationalFailure;
    }
    const status = reply.statusCode;
    if (!status || status < 200 || status > 599) {
      throw new NetworkFailure("upstream_failed");
    }
    if (responseHeadersExceeded(reply.rawHeaders)) {
      throw new NetworkFailure("budget_exceeded");
    }
    if (status >= 300 && status < 400) {
      throw new NetworkFailure("redirect_blocked");
    }
    const contentType = reply.headers["content-type"];
    const encoding = reply.headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
    if (contentType && Buffer.byteLength(contentType) > 1024) {
      throw new NetworkFailure("budget_exceeded");
    }
    const decoder =
      input.method === "HEAD" || status === 204
        ? new PassThrough()
        : encoding === "gzip"
          ? createGunzip({ chunkSize: 16 * 1024 })
          : encoding === "deflate"
            ? createInflate({ chunkSize: 16 * 1024 })
            : encoding === "br"
              ? createBrotliDecompress({ chunkSize: 16 * 1024 })
              : encoding === "identity"
                ? new PassThrough()
                : null;
    if (decoder === null) {
      throw new NetworkFailure("invalid_request");
    }
    await input.opened(status, contentType);
    operation.assertCurrent();
    if (responseFailure) {
      throw responseFailure;
    }
    const wireGate = byteGate(networkLimits.responseBytes, operation);
    const decodedGate = byteGate(networkLimits.responseBytes, operation);
    await pipeline(
      reply,
      wireGate,
      decoder,
      decodedGate,
      async (source: AsyncIterable<Buffer>) => {
        for await (const chunk of source) {
          operation.assertCurrent();
          await input.consume(chunk);
          operation.assertCurrent();
        }
      },
      { signal: operation.signal },
    );
    return status;
  } finally {
    request.destroy();
  }
}

export async function browserConnection(input: {
  hostname: string;
  port: 80 | 443;
  operation: NetworkOperation;
}): Promise<net.Socket> {
  const address = await pinDestination(parseBrowserHostname(input.hostname), input.operation);
  input.operation.assertCurrent();
  const options = {
    host: address,
    port: input.port,
    signal: input.operation.signal,
    readableHighWaterMark: networkLimits.chunkBytes,
    writableHighWaterMark: networkLimits.chunkBytes,
    allowHalfOpen: true,
  };
  const socket = net.connect(options);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    input.operation.assertCurrent();
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
