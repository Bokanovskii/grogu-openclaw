import { PROTECTED_OWNER_GMAIL_CALLBACK_PATH } from "@openclaw/gateway-protocol/protected";
import type { ProtectedServiceStatus } from "../../packages/gateway-protocol/src/protected.js";
import { protectedApiReasonHeader } from "./api-response-outcomes.js";

export const protectedMaintenanceRetrySeconds = 3;
export const protectedUserDrainMs = 120_000;
// The stable entry uses listener readiness for release control, not public health.
export const protectedListenerReadyHeader = "x-grogu-listener-ready";
export const protectedSeatsAeroCallbackPath =
  "/api/protected/v1/personal-connections/seats-aero/callback";

export const publishesShareCardTitle = (request: Request) =>
  request.method === "GET" && request.headers.get("x-alcove-share-card-title") === "1";

export function recordProtectedReadinessRefusal(source: "entry" | "runtime", reason: string) {
  process.stderr.write(
    `${JSON.stringify({
      event: "protected-readiness-503",
      at: new Date().toISOString(),
      source,
      reason,
    })}\n`,
  );
}

export function isProtectedUserMutation(request: Request, pathname: string) {
  return (
    !["GET", "HEAD"].includes(request.method) ||
    (request.method === "GET" &&
      (pathname === PROTECTED_OWNER_GMAIL_CALLBACK_PATH ||
        pathname === protectedSeatsAeroCallbackPath ||
        (publishesShareCardTitle(request) &&
          /^\/api\/protected\/v1\/(?:chats|artifacts)\/[^/]+\/share$/u.test(pathname))))
  );
}

export function protectedMaintenanceResponse() {
  return Response.json(
    {
      error: {
        code: "service_maintenance",
        message: "The service is updating. Try again shortly.",
      },
    },
    {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "retry-after": String(protectedMaintenanceRetrySeconds),
        [protectedApiReasonHeader]: "service_maintenance",
      },
    },
  );
}

export function isProtectedMaintenanceControl(request: Request) {
  const path = new URL(request.url).pathname;
  return (
    request.method === "POST" &&
    (path === "/api/protected/v1/logout" ||
      /^\/api\/protected\/v1\/chats\/[^/]+\/runs\/[^/]+\/stop$/u.test(path))
  );
}

export function isProtectedMemberApi(pathname: string) {
  return pathname.startsWith("/api/protected/v1/");
}

export function refusesProtectedMaintenanceRequest(request: Request, pathname: string) {
  return (
    (isProtectedMemberApi(pathname) || isProtectedUserMutation(request, pathname)) &&
    !isProtectedMaintenanceControl(request)
  );
}

export async function normalizeProtectedMaintenanceFailure(pathname: string, response: Response) {
  const { status } = response;
  if (
    !isProtectedMemberApi(pathname) ||
    (status !== 401 && status !== 403 && status < 500) ||
    response.headers.get(protectedApiReasonHeader) === "service_maintenance"
  ) {
    return response;
  }
  await response.body?.cancel();
  return protectedMaintenanceResponse();
}

/** Counts user work through settlement, not transport lifetime or automation activity. */
export function createProtectedMaintenance() {
  let maintenance = false;
  let users = 0;
  const idle = new Set<() => void>();
  return {
    get active() {
      return maintenance;
    },
    status(ready: boolean): ProtectedServiceStatus {
      return { status: maintenance ? "maintenance" : ready ? "ready" : "unavailable" };
    },
    begin() {
      maintenance = true;
    },
    trackUser() {
      users++;
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        users--;
        if (users === 0) {
          for (const notify of idle) {
            notify();
          }
        }
      };
    },
    async drain(signal: AbortSignal = AbortSignal.timeout(protectedUserDrainMs)) {
      if (!maintenance) {
        throw new Error("Close maintenance admission before draining user requests.");
      }
      if (users > 0 && !signal.aborted) {
        await new Promise<void>((resolve) => {
          const settled = () => {
            idle.delete(settled);
            signal.removeEventListener("abort", settled);
            resolve();
          };
          idle.add(settled);
          signal.addEventListener("abort", settled, { once: true });
        });
      }
      return { drained: users === 0, remainingUserRequests: users };
    },
  };
}
