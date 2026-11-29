import { randomUUID } from "node:crypto";
import net, { type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  networkLimits,
  parseJobNetworkRequest,
  parseJobNetworkResponse,
  type GuestNetworkEvent,
  type HostNetworkEvent,
} from "../member-network/contract.js";

const socketPath = "/run/member-network.sock";
const frameMaxBytes = networkLimits.frameBytes;
const decodedQueueBytes = networkLimits.creditBytes;
const dataBytes = networkLimits.chunkBytes;
// An idle subscription cannot reserve the entire job's response window.
const streamWindowBytes = decodedQueueBytes / networkLimits.browserConnections;

/** The relay binds this socket to the real Job. There are no address or Job selectors. */
async function exchange(
  messages: GuestNetworkEvent[],
  signal: AbortSignal,
  maxMessages = 8,
  timeoutMs = 5_000,
) {
  const request = parseJobNetworkRequest({
    version: "member-network-job-v1",
    requestId: randomUUID(),
    messages,
    maxMessages,
  });
  const json = Buffer.from(JSON.stringify(request), "utf8");
  if (json.length > frameMaxBytes) {
    throw new Error("The job network request exceeds its frame limit.");
  }
  const frame = Buffer.alloc(4 + json.length);
  frame.writeUInt32BE(json.length);
  json.copy(frame, 4);
  return new Promise<HostNetworkEvent[]>((resolve, reject) => {
    const connection = net.createConnection({ path: socketPath });
    let bytes = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error("The job network reply exceeded its deadline.")),
      timeoutMs,
    );
    const finish = (error?: Error, result?: HostNetworkEvent[]) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      connection.destroy();
      if (error) {
        reject(error);
      } else {
        resolve(result!);
      }
    };
    const abort = () => finish(new Error("The job network request was cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    connection.once("connect", () => connection.write(frame));
    connection.once("error", () =>
      finish(new Error("The job-bound network relay is unavailable.")),
    );
    connection.once("end", () =>
      finish(new Error("The job network relay closed an incomplete reply.")),
    );
    connection.on("data", (chunk: Buffer) => {
      if (bytes.length + chunk.length > frameMaxBytes + 4) {
        finish(new Error("The job network reply exceeds its frame limit."));
        return;
      }
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 4) {
        return;
      }
      const size = bytes.readUInt32BE();
      if (size === 0 || size > frameMaxBytes || bytes.length > size + 4) {
        finish(new Error("The job network reply has invalid framing."));
        return;
      }
      if (bytes.length !== size + 4) {
        return;
      }
      try {
        const response = parseJobNetworkResponse(JSON.parse(bytes.subarray(4).toString("utf8")));
        if (response.requestId !== request.requestId) {
          throw new Error("The job network reply does not match its request.");
        }
        if ("error" in response) {
          finish(new Error(`The job network relay refused this episode (${response.error.code}).`));
        } else {
          if (response.messages.length > request.maxMessages) {
            throw new Error("The job network reply exceeds its requested message count.");
          }
          finish(undefined, response.messages);
        }
      } catch {
        finish(new Error("The job network relay returned an invalid reply."));
      }
    });
  });
}

type Stream = {
  socket: Socket;
  id: string;
  tunnel: boolean;
  opened: boolean;
  sentEnd: boolean;
  ended: boolean;
  outboundCredit: number;
  inboundCredit: number;
  pending: Buffer;
};

/** HTTP/CONNECT translation only. Public DNS, destination pinning and grants stay with the host owner. */
export async function startGuestBrowserProxy(input: { signal: AbortSignal; deadline: number }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  input.signal.addEventListener("abort", abort, { once: true });
  if (input.signal.aborted || Date.now() >= input.deadline) {
    input.signal.removeEventListener("abort", abort);
    throw new Error("The browser network episode has ended.");
  }
  const streams = new Map<string, Stream>();
  const localSockets = new Set<Socket>();
  const queued: GuestNetworkEvent[] = [];
  let queuedBytes = 0;
  let pendingBytes = 0;
  let uploadCredit = 0;
  // Received bytes remain reserved until the local consumer's write callback.
  let downloadReserved = 0;
  let downloadCursor = 0;
  let failure: Error | undefined;
  let connections = 0;
  const outcomes: Array<{ status: string; reason: string }> = [];
  const enqueue = (message: GuestNetworkEvent) => {
    const size = message.type === "data" ? Buffer.from(message.base64, "base64").length : 0;
    if (queued.length >= 128 || queuedBytes + size > decodedQueueBytes) {
      throw new Error("The job network adapter exceeds its bounded queue.");
    }
    queued.push(message);
    queuedBytes += size;
  };
  const fail = (error: Error) => {
    failure ??= error;
    controller.abort();
    for (const socket of localSockets) {
      socket.destroy();
    }
  };
  const pump = (stream: Stream) => {
    if (stream.socket.destroyed) {
      return;
    }
    while (stream.opened && stream.outboundCredit > 0 && stream.pending.length) {
      const size = Math.min(
        stream.pending.length,
        stream.outboundCredit,
        dataBytes,
        decodedQueueBytes - queuedBytes,
      );
      if (size === 0) {
        break;
      }
      const bytes = stream.pending.subarray(0, size);
      enqueue({ type: "data", streamId: stream.id, base64: bytes.toString("base64") });
      stream.outboundCredit -= size;
      uploadCredit -= size;
      pendingBytes -= size;
      stream.pending = Buffer.from(stream.pending.subarray(size));
    }
    if (stream.opened && stream.ended && !stream.pending.length && !stream.sentEnd) {
      stream.sentEnd = true;
      enqueue({ type: "end", streamId: stream.id });
    } else if (
      stream.opened &&
      !stream.ended &&
      !stream.pending.length &&
      stream.outboundCredit > 0
    ) {
      stream.socket.resume();
    }
  };
  const server = net.createServer({ allowHalfOpen: true, highWaterMark: dataBytes }, (socket) => {
    if (localSockets.size >= networkLimits.browserConnections) {
      socket.destroy();
      return;
    }
    localSockets.add(socket);
    socket.once("close", () => localSockets.delete(socket));
    if (controller.signal.aborted) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        () => socket.destroy(),
      );
      return;
    }
    socket.setTimeout(Math.max(1, input.deadline - Date.now()), () => socket.destroy());
    let headers = Buffer.alloc(0);
    let stream: Stream | undefined;
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      socket.pause();
      try {
        if (stream) {
          if (pendingBytes + chunk.length > decodedQueueBytes) {
            throw new Error("The local browser exceeds its stream input bound.");
          }
          stream.pending = Buffer.concat([stream.pending, chunk]);
          pendingBytes += chunk.length;
          pump(stream);
          return;
        }
        headers = Buffer.concat([headers, chunk]);
        const end = headers.indexOf("\r\n\r\n");
        if (end < 0) {
          if (headers.length > 16 * 1024) {
            throw new Error("The browser proxy request headers exceed 16 KiB.");
          }
          socket.resume();
          return;
        }
        if (end > 16 * 1024 || connections >= networkLimits.browserConnections) {
          throw new Error("The browser proxy request exceeds its header or connection limit.");
        }
        const lines = headers.subarray(0, end).toString("latin1").split("\r\n");
        const match = /^([A-Z]+) ([^ ]+) HTTP\/1\.[01]$/.exec(lines[0] ?? "");
        const method = match?.[1];
        const target = match?.[2];
        if (!method || !target) {
          throw new Error("The browser proxy request line is invalid.");
        }
        const tunnel = method === "CONNECT";
        const destination = new URL(tunnel ? `http://${target}` : target);
        if (
          destination.username ||
          destination.password ||
          destination.protocol !== "http:" ||
          (tunnel && (destination.pathname !== "/" || destination.search || destination.hash))
        ) {
          throw new Error("The browser proxy request target is invalid.");
        }
        const port = destination.port ? Number(destination.port) : 80;
        if (port !== 80 && port !== 443) {
          throw new Error("The browser proxy supports only web ports 80 and 443.");
        }
        const forwarded = tunnel
          ? Buffer.alloc(0)
          : Buffer.from(
              [
                `${method} ${destination.pathname}${destination.search} HTTP/1.1`,
                ...lines
                  .slice(1)
                  .filter(
                    (line) =>
                      !/^(?:host|connection|proxy-connection|proxy-authorization):/i.test(line),
                  ),
                `Host: ${destination.host}`,
                "Connection: close",
                "",
                "",
              ].join("\r\n"),
              "latin1",
            );
        stream = {
          socket,
          id: randomUUID(),
          tunnel,
          opened: false,
          sentEnd: false,
          ended: false,
          outboundCredit: 0,
          inboundCredit: 0,
          pending: Buffer.concat([forwarded, headers.subarray(end + 4)]),
        };
        if (pendingBytes + stream.pending.length > decodedQueueBytes) {
          throw new Error("The local browser exceeds its stream input bound.");
        }
        headers = Buffer.alloc(0);
        streams.set(stream.id, stream);
        pendingBytes += stream.pending.length;
        connections += 1;
        enqueue({
          type: "open.browser",
          streamId: stream.id,
          hostname: destination.hostname.replace(/^\[|\]$/g, ""),
          port,
        });
      } catch (error) {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        fail(error instanceof Error ? error : new Error("The browser proxy request failed."));
      }
    });
    socket.once("end", () => {
      if (stream) {
        stream.ended = true;
        try {
          pump(stream);
        } catch (error) {
          fail(error instanceof Error ? error : new Error("The browser stream failed."));
        }
      }
    });
    socket.once("close", () => {
      if (stream && streams.has(stream.id) && !controller.signal.aborted) {
        try {
          enqueue({ type: "cancel", streamId: stream.id });
        } catch (error) {
          fail(
            error instanceof Error ? error : new Error("The browser stream cancellation failed."),
          );
        }
      }
    });
  });
  const grantDownloads = () => {
    if (controller.signal.aborted) {
      return;
    }
    const available = Array.from(streams.values()).filter(
      (stream) => stream.opened && !stream.socket.destroyed,
    );
    const ordered = available.slice(downloadCursor).concat(available.slice(0, downloadCursor));
    for (const stream of ordered) {
      if (downloadReserved >= decodedQueueBytes) {
        break;
      }
      const bytes = Math.min(
        streamWindowBytes - stream.inboundCredit,
        decodedQueueBytes - downloadReserved,
      );
      if (bytes > 0) {
        stream.inboundCredit += bytes;
        downloadReserved += bytes;
        enqueue({ type: "credit", streamId: stream.id, bytes });
      }
    }
    if (available.length) {
      downloadCursor = (downloadCursor + 1) % available.length;
    }
  };
  const apply = (message: HostNetworkEvent) => {
    if (message.type === "revoked") {
      throw new Error(`The browser network grant was revoked (${message.reason}).`);
    }
    const stream = streams.get(message.streamId);
    if (!stream) {
      throw new Error("The job network relay returned an unknown stream.");
    }
    if (message.type === "opened") {
      if (stream.opened || message.kind !== "browser") {
        throw new Error("The job network relay returned invalid browser admission.");
      }
      stream.opened = true;
      if (stream.socket.destroyed) {
        return;
      }
      if (stream.tunnel) {
        stream.socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      }
      grantDownloads();
    } else if (message.type === "credit") {
      if (!stream.opened || uploadCredit + queuedBytes + message.bytes > decodedQueueBytes) {
        throw new Error("The job network relay exceeded its upload credit.");
      }
      stream.outboundCredit += message.bytes;
      uploadCredit += message.bytes;
      pump(stream);
    } else if (message.type === "data") {
      const bytes = Buffer.from(message.base64, "base64");
      if (!stream.opened || bytes.length > stream.inboundCredit) {
        throw new Error("The job network relay exceeded its download credit.");
      }
      stream.inboundCredit -= bytes.length;
      if (stream.socket.destroyed) {
        downloadReserved -= bytes.length;
        grantDownloads();
        return;
      }
      stream.socket.write(bytes, () => {
        downloadReserved -= bytes.length;
        if (!controller.signal.aborted) {
          try {
            grantDownloads();
          } catch (error) {
            fail(error instanceof Error ? error : new Error("The browser download failed."));
          }
        }
      });
    } else if (message.type === "outcome") {
      if (outcomes.length >= networkLimits.browserConnections) {
        throw new Error("The browser network outcome limit was exceeded.");
      }
      outcomes.push({ status: message.status, reason: message.reason });
      uploadCredit -= stream.outboundCredit;
      downloadReserved -= stream.inboundCredit;
      pendingBytes -= stream.pending.length;
      for (const current of queued.splice(0)) {
        if ("streamId" in current && current.streamId === stream.id) {
          if (current.type === "data") {
            queuedBytes -= Buffer.from(current.base64, "base64").length;
          }
        } else {
          queued.push(current);
        }
      }
      streams.delete(stream.id);
      grantDownloads();
      if (!stream.opened) {
        // A relay refusal is not an origin HTTP response.
        stream.socket.destroy();
      } else {
        stream.socket.end();
      }
    }
  };
  // Readiness requires a real reply from the Job owner. Empty success is not an egress grant.
  try {
    for (const message of await exchange([], controller.signal, 1, 3_000)) {
      apply(message);
    }
    await new Promise<void>((resolve, reject) => {
      const error = (listenError: Error) => reject(listenError);
      server.once("error", error);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", error);
        server.on("error", fail);
        resolve();
      });
    });
  } catch (error) {
    input.signal.removeEventListener("abort", abort);
    server.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The private browser proxy did not bind.");
  }
  const running = (async () => {
    try {
      while (!controller.signal.aborted && Date.now() < input.deadline) {
        const batch = queued.splice(0, 8);
        queuedBytes -= batch.reduce(
          (total, message) =>
            total + (message.type === "data" ? Buffer.from(message.base64, "base64").length : 0),
          0,
        );
        for (const stream of streams.values()) {
          pump(stream);
        }
        for (const message of await exchange(batch, controller.signal)) {
          apply(message);
        }
        if (!batch.length && !queued.length) {
          await delay(20, undefined, { signal: controller.signal });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        fail(error instanceof Error ? error : new Error("The job network transport failed."));
      }
    }
  })();
  return {
    server: `http://127.0.0.1:${address.port}`,
    outcomes,
    async close() {
      controller.abort();
      input.signal.removeEventListener("abort", abort);
      for (const socket of localSockets) {
        socket.destroy();
      }
      await running;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      if (failure) {
        throw failure;
      }
    },
  };
}
