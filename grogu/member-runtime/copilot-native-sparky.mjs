import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

const maxRequestBytes = 4 * 1024 * 1024;
const chunkBytes = 48 * 1024;

export async function openNativeSparkyEndpoint({ publish, getTurn, signal }) {
  const key = randomUUID();
  let active;
  const server = createServer((request, response) => {
    const turn = getTurn();
    if (
      !turn ||
      active ||
      request.method !== "POST" ||
      request.url !== "/v1/chat/completions" ||
      request.headers.authorization !== `Bearer ${key}`
    ) {
      response.writeHead(403).end();
      return;
    }
    const close = new AbortController();
    const lifetime = AbortSignal.any([signal, close.signal]);
    const exchange = { id: randomUUID(), turnId: turn.id, response, lifetime };
    active = exchange;
    response.once("close", () => {
      close.abort();
      if (active === exchange) {
        active = undefined;
      }
    });
    void (async () => {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of request) {
        bytes += chunk.byteLength;
        if (bytes > maxRequestBytes) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      if (!bytes || getTurn() !== turn) {
        response.writeHead(400).end();
        return;
      }
      const body = Buffer.concat(chunks, bytes);
      for (let at = 0; at < bytes; at += chunkBytes) {
        lifetime.throwIfAborted();
        const end = Math.min(at + chunkBytes, bytes);
        await publish(
          {
            type: "sparkyRequest",
            turnId: turn.id,
            requestId: exchange.id,
            data: body.subarray(at, end).toString("base64"),
            last: end === bytes,
          },
          lifetime,
        );
      }
    })().catch((error) => response.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal });
  return {
    key,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    async accept(frame) {
      if (!active || active.id !== frame.requestId || active.turnId !== frame.turnId) {
        throw new Error("Unbound native Sparky response.");
      }
      const { response, lifetime } = active;
      if (frame.phase === "status" && !response.headersSent) {
        response.writeHead(frame.status, {
          "content-type": frame.contentType,
          ...(frame.retryAfter !== undefined && { "retry-after": frame.retryAfter }),
        });
      } else if (frame.phase === "data" && response.headersSent) {
        if (!response.write(Buffer.from(frame.data, "base64"))) {
          await once(response, "drain", { signal: lifetime });
        }
      } else if (frame.phase === "end" && response.headersSent) {
        active = undefined;
        response.end();
      } else {
        throw new Error("Invalid native Sparky response sequence.");
      }
    },
    async close() {
      const closed = new Promise((resolve) => {
        server.close(resolve);
      });
      server.closeAllConnections();
      await closed;
    },
  };
}
