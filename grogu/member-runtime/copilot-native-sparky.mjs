import { randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { createServer } from "node:http";

export const sparkyMaxOutputTokens = 8192;
// Bound the SDK's full JSON body, including base64 image data and the prompt.
export const sparkyMaxRequestBytes = 14 * 1024 * 1024;

const chunkBytes = 48 * 1024;
const maxWaiting = 8;

export async function openNativeSparkyEndpoint({ publish, getTurn, signal }) {
  const key = randomUUID();
  let active;
  let waiting = 0;
  const idle = new Set();
  const settle = () => {
    if (!active && !waiting) {
      for (const resolve of idle) {
        resolve();
      }
      idle.clear();
    }
  };
  const server = createServer((request, response) => {
    const turn = getTurn();
    if (
      !turn ||
      request.method !== "POST" ||
      request.url !== "/v1/chat/completions" ||
      request.headers.authorization !== `Bearer ${key}`
    ) {
      response.writeHead(403).end();
      return;
    }
    void (async () => {
      // The SDK may overlap requests, e.g. background compaction during a slow
      // turn request. The host relays one exchange at a time, so wait in FIFO
      // order instead of refusing: a refusal reads as a provider auth failure.
      if (active) {
        if (waiting >= maxWaiting) {
          response.writeHead(503, { "retry-after": "1" }).end();
          return;
        }
        waiting += 1;
        try {
          for (let current = active; current; current = active) {
            if (signal.aborted || response.destroyed) {
              break;
            }
            await current.finished.promise;
          }
        } finally {
          waiting -= 1;
        }
        if (signal.aborted || response.destroyed || getTurn() !== turn) {
          response.writeHead(403).end();
          settle();
          return;
        }
      }
      const close = new AbortController();
      const lifetime = AbortSignal.any([signal, close.signal]);
      const exchange = {
        id: randomUUID(),
        turnId: turn.id,
        response,
        lifetime,
        published: false,
        finished: Promise.withResolvers(),
      };
      active = exchange;
      response.once("close", () => close.abort());
      try {
        let bytes = 0;
        const chunks = [];
        for await (const chunk of request) {
          bytes += chunk.byteLength;
          if (bytes > sparkyMaxRequestBytes) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
        if (!bytes || getTurn() !== turn) {
          response.writeHead(400).end();
          return;
        }
        lifetime.throwIfAborted();
        const body = Buffer.concat(chunks, bytes);
        exchange.published = true;
        for (let at = 0; at < bytes; at += chunkBytes) {
          signal.throwIfAborted();
          const end = Math.min(at + chunkBytes, bytes);
          await publish(
            {
              type: "sparkyRequest",
              turnId: turn.id,
              requestId: exchange.id,
              data: body.subarray(at, end).toString("base64"),
              last: end === bytes,
            },
            signal,
          );
        }
      } finally {
        if (active === exchange && !exchange.published) {
          active = undefined;
          exchange.finished.resolve();
          settle();
        }
      }
    })().catch((error) => response.destroy(error));
  });
  const cancellation = addAbortListener(signal, () => {
    active?.finished.resolve();
    for (const resolve of idle) {
      resolve();
    }
    idle.clear();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal });
  return {
    key,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    // A queued exchange (e.g. compaction) must finish before the turn completes:
    // the host refuses completion while a Sparky exchange is in flight.
    async waitForEnd(turnId) {
      while (!signal.aborted && (active ? active.turnId === turnId : waiting)) {
        await (active?.finished.promise ??
          new Promise((resolve) => {
            idle.add(resolve);
          }));
      }
    },
    async accept(frame) {
      if (!active?.published || active.id !== frame.requestId || active.turnId !== frame.turnId) {
        throw new Error("Unbound native Sparky response.");
      }
      const { response, lifetime, finished } = active;
      if (frame.phase === "status" && !response.headersSent) {
        response.writeHead(frame.status, {
          "content-type": frame.contentType,
          ...(frame.retryAfter !== undefined && { "retry-after": frame.retryAfter }),
        });
      } else if (frame.phase === "data" && response.headersSent) {
        if (!response.destroyed && !response.write(Buffer.from(frame.data, "base64"))) {
          try {
            await once(response, "drain", { signal: lifetime });
          } catch (error) {
            if (!response.destroyed || signal.aborted) {
              throw error;
            }
          }
        }
      } else if (frame.phase === "end" && response.headersSent) {
        active = undefined;
        if (!response.destroyed) {
          response.end();
        }
        finished.resolve();
        settle();
      } else {
        throw new Error("Invalid native Sparky response sequence.");
      }
    },
    async close() {
      cancellation[Symbol.dispose]();
      active?.finished.resolve();
      const closed = new Promise((resolve) => {
        server.close(resolve);
      });
      server.closeAllConnections();
      await closed;
    },
  };
}
