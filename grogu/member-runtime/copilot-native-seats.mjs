import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

const path = "/mcp";
const bodyLimit = 16 * 1024;

export async function openNativeSeatsEndpoint({ getTurn, publish, signal }) {
  const key = randomUUID();
  const pending = new Map();
  const server = createServer((request, response) => {
    const turn = getTurn();
    if (
      !turn?.seatsAero ||
      !turn.acceptingTools ||
      request.url !== path ||
      request.headers.authorization !== `Bearer ${key}`
    ) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "POST" && request.method !== "DELETE") {
      response.writeHead(405, { allow: "POST, DELETE" }).end();
      return;
    }
    const requestId = randomUUID();
    void (async () => {
      const parts = [];
      let bytes = 0;
      for await (const part of request) {
        bytes += part.length;
        if (bytes > bodyLimit) {
          response.writeHead(413).end();
          return;
        }
        parts.push(part);
      }
      if (getTurn() !== turn || !turn.acceptingTools || response.destroyed) {
        response.writeHead(403).end();
        return;
      }
      if (pending.size >= 8) {
        response.writeHead(429).end();
        return;
      }
      signal.throwIfAborted();
      pending.set(requestId, { turnId: turn.id, response });
      // Keep the entry until the host reply arrives, even if the SDK cancels its request.
      publish({
        type: "seatsRequest",
        turnId: turn.id,
        requestId,
        method: request.method,
        sessionId: request.headers["mcp-session-id"],
        protocolVersion: request.headers["mcp-protocol-version"],
        body: bytes
          ? new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))
          : undefined,
      });
    })().catch(() => {
      pending.delete(requestId);
      if (!response.destroyed) {
        response.writeHead(502).end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal });
  return {
    config: {
      type: "http",
      url: `http://127.0.0.1:${server.address().port}${path}`,
      headers: { authorization: `Bearer ${key}` },
    },
    accept(frame) {
      const entry = pending.get(frame.requestId);
      if (!entry || entry.turnId !== frame.turnId) {
        throw new Error("Unbound native Seats.aero response.");
      }
      pending.delete(frame.requestId);
      if (!entry.response.destroyed && getTurn()?.id === entry.turnId) {
        entry.response.writeHead(frame.status, {
          ...(frame.contentType && { "content-type": frame.contentType }),
          ...(frame.sessionId && { "mcp-session-id": frame.sessionId }),
          ...(frame.protocolVersion && { "mcp-protocol-version": frame.protocolVersion }),
        });
        entry.response.end(frame.data ? Buffer.from(frame.data, "base64") : undefined);
      } else if (!entry.response.destroyed) {
        entry.response.destroy();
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
