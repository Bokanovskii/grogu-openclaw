import { randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { createServer } from "node:http";

const path = "/mcp";
const bodyLimit = 16 * 1024;
const concurrentLimit = 8;
const waitingLimit = 56;

export async function openNativeSeatsEndpoint({ getTurn, publish, signal }) {
  const key = randomUUID();
  const pending = new Map();
  const waiting = new Set();
  const wake = () => {
    for (const waiter of waiting) {
      waiter.resolve();
    }
    waiting.clear();
  };
  const release = (requestId) => {
    if (pending.delete(requestId)) {
      wake();
    }
  };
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
      // Models fan out parallel searches; hold the extras until a relay slot frees up.
      while (pending.size >= concurrentLimit && !response.destroyed) {
        if (waiting.size >= waitingLimit) {
          response.writeHead(429).end();
          return;
        }
        const waiter = Promise.withResolvers();
        waiting.add(waiter);
        response.once("close", waiter.resolve);
        await waiter.promise;
        waiting.delete(waiter);
        response.off("close", waiter.resolve);
        signal.throwIfAborted();
      }
      if (getTurn() !== turn || !turn.acceptingTools || response.destroyed) {
        if (!response.destroyed) {
          response.writeHead(403).end();
        }
        return;
      }
      signal.throwIfAborted();
      const closed = new AbortController();
      response.once("close", () => closed.abort());
      // Drain the bound frames even if the SDK cancels its HTTP request.
      pending.set(requestId, {
        turnId: turn.id,
        response,
        lifetime: AbortSignal.any([signal, closed.signal]),
        finished: Promise.withResolvers(),
        started: false,
      });
      await publish({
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
      pending.get(requestId)?.finished.resolve();
      release(requestId);
      if (!response.destroyed) {
        response.writeHead(502).end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal });
  const settlePending = () => {
    for (const { finished } of pending.values()) {
      finished.resolve();
    }
  };
  const cancellation = addAbortListener(signal, () => {
    settlePending();
    wake();
  });
  return {
    config: {
      type: "http",
      url: `http://127.0.0.1:${server.address().port}${path}`,
      headers: { authorization: `Bearer ${key}` },
    },
    waitForEnd(turnId) {
      return Promise.all(
        [...pending.values()]
          .filter((entry) => entry.turnId === turnId)
          .map((entry) => entry.finished.promise),
      );
    },
    async accept(frame) {
      const entry = pending.get(frame.requestId);
      if (!entry || entry.turnId !== frame.turnId) {
        throw new Error("Unbound native Seats.aero response.");
      }
      const { response, lifetime, finished, turnId } = entry;
      if (getTurn()?.id !== turnId) {
        response.destroy();
      }
      // Old gateways send one unphased frame during a worker-first rollout.
      if (!entry.started && (frame.phase === "status" || frame.phase === undefined)) {
        entry.started = true;
        if (!response.destroyed) {
          response.writeHead(frame.status, {
            ...(frame.contentType && { "content-type": frame.contentType }),
            ...(frame.sessionId && { "mcp-session-id": frame.sessionId }),
            ...(frame.protocolVersion && { "mcp-protocol-version": frame.protocolVersion }),
          });
        }
        if (frame.phase === "status") {
          return;
        }
      } else if (entry.started && frame.phase === "data") {
        if (!response.destroyed && !response.write(Buffer.from(frame.data, "base64"))) {
          try {
            await once(response, "drain", { signal: lifetime });
          } catch (error) {
            if (!response.destroyed || signal.aborted) {
              throw error;
            }
          }
        }
        return;
      } else if (!entry.started || (frame.phase !== "end" && frame.phase !== "error")) {
        throw new Error("Invalid native Seats.aero response sequence.");
      }
      release(frame.requestId);
      if (!response.destroyed) {
        if (frame.phase === "error") {
          // A truncated MCP reply must not look like a complete HTTP response.
          response.destroy();
        } else {
          response.end(frame.data ? Buffer.from(frame.data, "base64") : undefined);
        }
      }
      finished.resolve();
    },
    async close() {
      cancellation[Symbol.dispose]();
      settlePending();
      pending.clear();
      wake();
      const closed = new Promise((resolve) => {
        server.close(resolve);
      });
      server.closeAllConnections();
      await closed;
    },
  };
}
