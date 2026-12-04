import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type OnProtectedResponseSettled = (release: () => void) => void;

/** Transport only: the origin is configured, never selected by forwarded headers. */
export function createProtectedServer(
  origin: string,
  handle: (request: Request, onSettled: OnProtectedResponseSettled) => Promise<Response>,
  staticClient?: (request: Request) => Promise<Response | undefined>,
) {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (incoming, outgoing) => {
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

      const method = incoming.method ?? "GET";
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value === "string") {
          headers.set(name, value);
        }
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
        (await staticClient?.(request)) ??
        (await handle(request, (release) => releases.push(release)));
      // Before pipeline takes ownership, cancel any body that cannot reach the socket.
      let piping = false;
      try {
        if (outgoing.destroyed) {
          return;
        }
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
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
          });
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
}
