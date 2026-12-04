import { randomUUID } from "node:crypto";
import {
  createProtectedChatDisclosures,
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
  stripPrivateDisclosureHeaders,
  targetDisclosureHeader,
  type ProtectedChatTarget,
  type ProtectedEntryDisclosureStatus,
} from "./chat-disclosures.js";
import {
  isProtectedMaintenanceControl,
  isProtectedUserMutation,
  protectedMaintenanceResponse,
} from "./maintenance.js";
import type { OnProtectedResponseSettled } from "./server.js";

export function createProtectedEntryDisclosures() {
  const requests = new Map<string, { runtimeRequest?: string; releases: Array<() => void> }>();
  const disclosures = createProtectedChatDisclosures();
  let unconfirmed = 0;
  return {
    begin(onSettled: OnProtectedResponseSettled) {
      const id = randomUUID();
      const request: { runtimeRequest?: string; releases: Array<() => void> } = { releases: [] };
      requests.set(id, request);
      unconfirmed++;
      onSettled(() => {
        requests.delete(id);
        if (!request.runtimeRequest) {
          unconfirmed--;
        }
        for (const release of request.releases) {
          release();
        }
      });
      return id;
    },
    hold(id: string, runtimeRequest: string, target: ProtectedChatTarget) {
      const request = requests.get(id);
      if (!request || (request.runtimeRequest && request.runtimeRequest !== runtimeRequest)) {
        throw new Error("The public disclosure request is no longer available.");
      }
      if (!disclosures.tryHold(target, (release) => request.releases.push(release))) {
        throw new Error("The public disclosure target is closed.");
      }
      if (!request.runtimeRequest) {
        request.runtimeRequest = runtimeRequest;
        unconfirmed--;
      }
    },
    status(target: ProtectedChatTarget): ProtectedEntryDisclosureStatus {
      if (disclosures.hasActive(target)) {
        return "active";
      }
      // An older runtime can still be sending a response without an exact hold.
      return unconfirmed ? "unconfirmed" : "idle";
    },
  };
}

/** Keeps the origin and maintenance response alive without opening member state. */
export function createProtectedReleaseEntry(options: {
  origin: string;
  runtimeUrl: string;
  fetch: typeof fetch;
  initialMaintenance?: boolean;
  disclosures?: ReturnType<typeof createProtectedEntryDisclosures>;
}) {
  let maintenance = options.initialMaintenance ?? false;
  let stopped = false;
  let reportedUnavailable = false;
  const runtimeReady = async () => {
    try {
      const response = await options.fetch(`${options.runtimeUrl}/healthz`, {
        signal: AbortSignal.timeout(5_000),
        redirect: "manual",
      });
      const body: unknown = await response.json();
      const ready =
        response.status === 200 &&
        typeof body === "object" &&
        body !== null &&
        "ready" in body &&
        body.ready === true;
      if (ready) {
        reportedUnavailable = false;
      }
      return ready;
    } catch {
      if (!reportedUnavailable) {
        reportedUnavailable = true;
        process.stderr.write("Protected runtime is unavailable at the release entry point.\n");
      }
      return false;
    }
  };
  const status = async () => ({
    status: maintenance ? "maintenance" : (await runtimeReady()) ? "ready" : "unavailable",
  });
  return {
    async control(action: string) {
      if (action === "begin") {
        if (maintenance) {
          throw new Error(
            "A release already owns maintenance. Reconcile it before another release.",
          );
        }
        maintenance = true;
        return { status: "maintenance" };
      }
      if (action === "ready") {
        if (!(await runtimeReady())) {
          throw new Error("The runtime is not ready. Maintenance remains active.");
        }
        maintenance = false;
        return { status: "ready" };
      }
      if (action === "status") {
        return status();
      }
      if (action === "probe") {
        // Reports runtime readiness without clearing maintenance, so a release can settle first.
        return { maintenance, runtime: (await runtimeReady()) ? "ready" : "unavailable" };
      }
      throw new Error("Unknown release entry operation.");
    },
    async fetch(request: Request, onSettled?: OnProtectedResponseSettled): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path === "/api/protected/v1/service-status" && request.method === "GET") {
        return Response.json(await status(), {
          headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        });
      }
      if (path === "/healthz" && request.method === "GET") {
        const ready = !maintenance && (await runtimeReady());
        return Response.json(
          { ready },
          {
            status: ready ? 200 : 503,
            headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
          },
        );
      }
      if (
        stopped ||
        (maintenance &&
          isProtectedUserMutation(request, path) &&
          !isProtectedMaintenanceControl(request))
      ) {
        return protectedMaintenanceResponse();
      }
      try {
        const hasBody = !["GET", "HEAD"].includes(request.method);
        const headers = new Headers(request.headers);
        stripPrivateDisclosureHeaders(headers);
        if (options.disclosures) {
          if (!onSettled) {
            throw new Error("The public disclosure proxy requires response settlement.");
          }
          headers.set(proxyDisclosureHeader, options.disclosures.begin(onSettled));
        }
        const response = await options.fetch(
          `${options.runtimeUrl}${path}${new URL(request.url).search}`,
          {
            method: request.method,
            headers,
            signal: request.signal,
            redirect: "manual",
            ...(hasBody ? { body: request.body, duplex: "half" } : {}),
          },
        );
        if (
          !response.headers.has(proxyDisclosureHeader) &&
          !response.headers.has(runtimeDisclosureHeader) &&
          !response.headers.has(targetDisclosureHeader)
        ) {
          return response;
        }
        const publicHeaders = new Headers(response.headers);
        stripPrivateDisclosureHeaders(publicHeaders);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: publicHeaders,
        });
      } catch (error) {
        if (request.signal.aborted) {
          throw error;
        }
        if (maintenance) {
          return protectedMaintenanceResponse();
        }
        process.stderr.write("Protected runtime proxy failed. Inspect the service logs.\n");
        return Response.json(
          {
            error: {
              code: "unavailable",
              message: "The service is unavailable. Try again shortly.",
            },
          },
          {
            status: 503,
            headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
          },
        );
      }
    },
    stop() {
      stopped = true;
    },
  };
}
