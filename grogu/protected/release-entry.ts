import {
  isProtectedMaintenanceControl,
  isProtectedUserMutation,
  protectedMaintenanceResponse,
} from "./maintenance.js";

/** Keeps the origin and maintenance response alive without opening member state. */
export function createProtectedReleaseEntry(options: {
  origin: string;
  runtimeUrl: string;
  fetch: typeof fetch;
  initialMaintenance?: boolean;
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
    async fetch(request: Request): Promise<Response> {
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
        return await options.fetch(`${options.runtimeUrl}${path}${new URL(request.url).search}`, {
          method: request.method,
          headers: request.headers,
          signal: request.signal,
          redirect: "manual",
          ...(hasBody ? { body: request.body, duplex: "half" } : {}),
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
