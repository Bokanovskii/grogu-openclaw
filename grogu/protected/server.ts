import { createServer, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import {
  protectedApiFieldHeader,
  protectedApiReconnectHeader,
  protectedApiReasonHeader,
  protectedApiRequestIdHeader,
  protectedApiTestHeader,
  protectedApiTraceHeader,
  protectedApiFailure,
  protectedAppFailure,
  protectedClientFailureHeader,
} from "./api-response-outcomes.js";
import { isFilePage } from "./file-pages.js";
import { isLoopbackPeer, protectedLoopbackPeerHeader } from "./loopback-owner.js";
import { createFailureHandoff } from "./telemetry-failure-handoff.js";

export type OnProtectedResponseSettled = (release: () => void) => void;

export const protectedStreamProbeHeader = "x-alcove-stream-probe";
const probeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const maxProbeLine = 64 * 1024;

function observeFirstVisibleWrite(outgoing: ServerResponse, flushed: () => void) {
  const write = outgoing.write.bind(outgoing);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let skipping = false;
  const visible = (chunk: string | Uint8Array) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    const lines = text.split("\n");
    const last = lines.pop() ?? "";
    for (const line of lines) {
      if (!skipping && carry.length + line.length <= maxProbeLine) {
        const record = carry + line;
        if (/^\{"type":"(?:delta|reasoning)","text":"/u.test(record)) {
          try {
            const event: { text?: unknown } = JSON.parse(record);
            if (typeof event.text === "string" && event.text.trim()) {
              return true;
            }
          } catch (error) {
            if (!(error instanceof SyntaxError)) {
              throw error;
            }
          }
        }
      }
      carry = "";
      skipping = false;
    }
    if (carry.length + last.length > maxProbeLine) {
      carry = "";
      skipping = true;
    } else if (!skipping) {
      carry += last;
    }
    return false;
  };
  outgoing.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error: Error | null | undefined) => void),
    callback?: (error: Error | null | undefined) => void,
  ) => {
    const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    if (!visible(chunk)) {
      return encoding ? write(chunk, encoding, done) : write(chunk, done);
    }
    outgoing.write = write;
    const onWritten = (error: Error | null | undefined) => {
      if (!error) {
        flushed();
      }
      done?.(error);
    };
    return encoding ? write(chunk, encoding, onWritten) : write(chunk, onWritten);
  };
}

/** Transport only: the origin is configured, never selected by forwarded headers. */
export function createProtectedServer(
  origin: string,
  handle: (request: Request, onSettled: OnProtectedResponseSettled) => Promise<Response>,
  staticClient?: (request: Request) => Promise<Response | undefined>,
  streamProbeHop: "entry" | "runtime-proxy" | "direct" = "direct",
  stateDir?: string,
  filesOrigin?: string,
) {
  const filesHost = filesOrigin && new URL(filesOrigin).host;
  const handoff =
    stateDir && streamProbeHop !== "runtime-proxy" ? createFailureHandoff(stateDir) : undefined;
  // Large attachment uploads can spend minutes on a mobile uplink; headers keep the short deadline.
  const limits = { requestTimeout: 300_000, headersTimeout: 10_000 };
  const server = createServer(limits, (incoming, outgoing) => {
    const started = performance.now();
    const ingress = incoming.headers[protectedStreamProbeHeader] === "1" ? started : undefined;
    const record = (
      status: number,
      reason?: string,
      field?: string,
      traceId?: string,
      requestId?: string,
      testTraffic?: boolean,
      reconnectReason?: string,
    ) => {
      // The public entry owns forwarded failures, including refusals produced by the entry itself.
      if (handoff && (status < 200 || status >= 300)) {
        const pathname = URL.parse(`${origin}${incoming.url}`)?.pathname;
        if (!pathname) {
          return;
        }
        const failure = protectedApiFailure(
          pathname,
          incoming.method,
          status,
          reason,
          performance.now() - started,
          field,
          traceId,
          requestId,
          testTraffic,
          reconnectReason,
        );
        if (failure) {
          handoff.enqueue(failure);
        }
      }
    };
    const lifetime = new AbortController();
    const releases: (() => void)[] = [];
    const transportSettled = new Promise<void>((resolve) => {
      outgoing.once("finish", resolve);
      outgoing.once("close", () => {
        lifetime.abort();
        resolve();
      });
    });
    void (async () => {
      if (!incoming.url?.startsWith("/") || incoming.url.startsWith("//")) {
        outgoing.writeHead(400, { "cache-control": "no-store" }).end();
        return;
      }
      const host = incoming.headers.host?.toLowerCase();
      const fileHost = filesHost !== undefined && host === filesHost;
      if (fileHost && !isFilePage(new URL(`${origin}${incoming.url}`).pathname)) {
        outgoing.writeHead(404, { "cache-control": "no-store" }).end();
        return;
      }

      const method = incoming.method ?? "GET";
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (
          typeof value === "string" &&
          name !== protectedLoopbackPeerHeader &&
          name !== protectedApiReconnectHeader &&
          name !== protectedApiRequestIdHeader &&
          name !== protectedApiTestHeader
        ) {
          headers.set(name, value);
        }
      }
      if (isLoopbackPeer(incoming.socket.remoteAddress)) {
        headers.set(protectedLoopbackPeerHeader, "1");
      }
      const hasBody = method !== "GET" && method !== "HEAD";
      const request = new Request(`${origin}${incoming.url}`, {
        method,
        headers,
        signal: lifetime.signal,
        ...(hasBody
          ? { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>, duplex: "half" }
          : {}),
      });
      const response =
        (fileHost ? undefined : await staticClient?.(request)) ??
        (await handle(request, (release) => releases.push(release)));
      // Before pipeline takes ownership, cancel any body that cannot reach the socket.
      let piping = false;
      try {
        if (outgoing.destroyed) {
          return;
        }
        const responseHeaders = Object.fromEntries(response.headers);
        const requestId = responseHeaders[protectedStreamProbeHeader];
        const reason = responseHeaders[protectedApiReasonHeader];
        const field = responseHeaders[protectedApiFieldHeader];
        const traceId = responseHeaders[protectedApiTraceHeader];
        const failureRequestId = responseHeaders[protectedApiRequestIdHeader];
        const testTraffic = responseHeaders[protectedApiTestHeader] === "1";
        const reconnectReason = responseHeaders[protectedApiReconnectHeader];
        const clientFailure = responseHeaders[protectedClientFailureHeader];
        if (streamProbeHop !== "runtime-proxy") {
          delete responseHeaders[protectedStreamProbeHeader];
          delete responseHeaders[protectedApiReasonHeader];
          delete responseHeaders[protectedApiFieldHeader];
          delete responseHeaders[protectedApiReconnectHeader];
          delete responseHeaders[protectedApiTraceHeader];
          delete responseHeaders[protectedApiRequestIdHeader];
          delete responseHeaders[protectedApiTestHeader];
          delete responseHeaders[protectedClientFailureHeader];
          if (handoff && clientFailure) {
            const failure = protectedAppFailure(clientFailure, testTraffic);
            if (failure) {
              handoff.enqueue(failure);
            } else {
              console.error("[protected-telemetry] invalid client failure metadata");
            }
          }
        }
        if (
          ingress !== undefined &&
          response.body &&
          requestId &&
          probeId.test(requestId) &&
          responseHeaders["content-type"]?.startsWith("application/x-ndjson")
        ) {
          observeFirstVisibleWrite(outgoing, () => {
            console.info(
              "[protected-stream-probe]",
              JSON.stringify({
                requestId,
                hop: streamProbeHop,
                ingressUnixMs: Math.round(performance.timeOrigin + ingress),
                flushUnixMs: Math.round(performance.timeOrigin + performance.now()),
              }),
            );
          });
        }
        outgoing.writeHead(response.status, responseHeaders);
        record(
          response.status,
          reason,
          field,
          traceId,
          failureRequestId,
          testTraffic,
          reconnectReason,
        );
        if (!response.body) {
          outgoing.end();
          return;
        }
        const body = Readable.from(response.body);
        piping = true;
        await pipeline(body, outgoing);
      } finally {
        if (!piping) {
          await response.body?.cancel();
        }
      }
    })()
      .catch(() => {
        if (outgoing.destroyed) {
          return;
        }
        if (outgoing.headersSent) {
          outgoing.destroy();
        } else {
          outgoing.writeHead(500, {
            "cache-control": "no-store",
            "content-type": "application/json",
            ...(streamProbeHop === "runtime-proxy" && {
              [protectedApiReasonHeader]: "operation_failed",
            }),
          });
          record(500, "operation_failed");
          outgoing.end('{"error":{"code":"operation_failed","message":"The operation failed."}}');
        }
      })
      .finally(async () => {
        await transportSettled;
        for (const release of releases) {
          release();
        }
      });
  });
  return Object.assign(server, {
    flushFailureHandoff: () => handoff?.flush() ?? Promise.resolve(),
  });
}
