import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { racePromiseWithAbortSignal, waitForAbortSignal } from "../../src/infra/abort-signal.js";
import { createDeferredCore, type Deferred } from "../../src/shared/deferred.js";
import { protectedApiReasonHeader } from "./api-response-outcomes.js";
import {
  createProtectedChatDisclosures,
  kindDisclosureHeader,
  personalConnectionsSettingsPath,
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
  entryFenceReadyKind,
  stripPrivateDisclosureHeaders,
  targetDisclosureHeader,
  type ProtectedChatDisclosureKind,
  type ProtectedChatTarget,
  type ProtectedEntryDisclosureStatus,
} from "./chat-disclosures.js";
import {
  normalizeProtectedMaintenanceFailure,
  protectedListenerReadyHeader,
  protectedMaintenanceResponse,
  recordProtectedReadinessRefusal,
  refusesProtectedMaintenanceRequest,
} from "./maintenance.js";
import type { OnProtectedResponseSettled } from "./server.js";

export function createProtectedTunnelObserver(
  probe: typeof fetch,
  record: (reason: "tunnel_not_ready" | "tunnel_probe_unreachable") => Promise<void>,
) {
  let ready = false;
  let checking = false;
  return async () => {
    if (checking) {
      return;
    }
    checking = true;
    try {
      let failure: "tunnel_not_ready" | "tunnel_probe_unreachable" | undefined;
      try {
        const response = await probe("http://127.0.0.1:19790/ready", {
          redirect: "error",
          signal: AbortSignal.timeout(2_000),
        });
        if (!response.ok) {
          failure = "tunnel_not_ready";
        }
        await response.body?.cancel();
      } catch {
        failure = "tunnel_probe_unreachable";
      }
      const dropped = ready && failure;
      ready = failure === undefined;
      if (dropped) {
        await record(dropped);
      }
    } finally {
      checking = false;
    }
  };
}

type PublicDisclosureRequest = {
  runtimeRequest?: string;
  releases: (() => void)[];
  identified: Deferred<string | null>;
  settled: Deferred;
};

export function inspectProtectedReleaseCustody(
  releases: string,
  releaseLock: string,
  entryUpgrade: string,
) {
  try {
    if (lstatSync(releaseLock, { throwIfNoEntry: false })) {
      return "locked";
    }
    // Initial adoption does not create releases/ until the first release.
    const releaseDirectory = lstatSync(releases, { throwIfNoEntry: false });
    if (releaseDirectory && !releaseDirectory.isDirectory()) {
      return "unknown";
    }
    if (
      lstatSync(entryUpgrade, { throwIfNoEntry: false }) ||
      readdirSync(dirname(entryUpgrade)).some((name) =>
        name.startsWith(".grogu-release-adoption."),
      ) ||
      (releaseDirectory &&
        readdirSync(releases).some((name) =>
          ["candidate", "candidate.tar", "preflight-home", "generation.json"].includes(name),
        ))
    ) {
      return "unsettled";
    }
    return "clear";
  } catch {
    return "unknown";
  }
}

const unownedMaintenanceAlertMs = 5 * 60_000;

export function createProtectedEntryDisclosures() {
  const requests = new Map<string, PublicDisclosureRequest>();
  const disclosures = createProtectedChatDisclosures();
  let pinned: { generation: string; leases: number } | undefined;
  let unconfirmed = 0;
  return {
    generation: () => pinned?.generation,
    begin(onSettled: OnProtectedResponseSettled, mayDiscloseChat = true) {
      const id = randomUUID();
      const request: PublicDisclosureRequest | undefined = mayDiscloseChat
        ? {
            releases: [],
            identified: createDeferredCore<string | null>(),
            settled: createDeferredCore(),
          }
        : undefined;
      if (request) {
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
          request.identified.resolve(null);
          request.settled.resolve();
        });
      }
      return {
        id,
        accept(generation: string | null) {
          if (pinned && pinned.generation !== generation) {
            return false;
          }
          request?.identified.resolve(generation);
          return true;
        },
      };
    },
    hold(
      id: string,
      runtimeRequest: string,
      target: ProtectedChatTarget,
      kind?: ProtectedChatDisclosureKind,
    ) {
      const request = requests.get(id);
      if (!request || (request.runtimeRequest && request.runtimeRequest !== runtimeRequest)) {
        throw new Error("The public disclosure request is no longer available.");
      }
      if (!disclosures.tryHold(target, (release) => request.releases.push(release), kind)) {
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
    async closeAdmission(
      target: ProtectedChatTarget,
      generation: string,
      signal: AbortSignal,
      bracket: (drain: () => Promise<void>) => Promise<void>,
    ) {
      signal.throwIfAborted();
      if (pinned && pinned.generation !== generation) {
        throw new Error("Another runtime generation owns public disclosure admission.");
      }
      const admission = disclosures.beginCloseTrackedAdmission(target);
      if (admission.status === "exporting") {
        return "exporting" as const;
      }
      if (admission.status !== "closing") {
        throw new Error(`Public disclosure admission refused: ${admission.status}.`);
      }
      const pin = (pinned ??= { generation, leases: 0 });
      pin.leases++;
      try {
        // A registered target does not identify a multi-chat response's remaining targets.
        // Only a response from this runtime can rely on the caller's local fence.
        const ambiguous = Array.from(requests.values(), async (request) => {
          if ((await request.identified.promise) !== generation) {
            await request.settled.promise;
          }
        });
        return await bracket(async () => {
          await Promise.all([admission.drain(signal), ...ambiguous]);
        });
      } finally {
        admission.reopen();
        if (--pin.leases === 0) {
          pinned = undefined;
        }
      }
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
  releaseCustody?: () => ReturnType<typeof inspectProtectedReleaseCustody>;
}) {
  let maintenance = options.initialMaintenance ?? false;
  let startupMaintenance = maintenance;
  let unownedSince: number | undefined;
  let unownedAlerted = false;
  let stopped = false;
  let admissionLifetime = new AbortController();
  let reportedUnavailable = false;
  const runtimeUnavailableReason = async (
    scope: "public" | "listener",
    generation?: string,
    leaseSignal?: AbortSignal,
  ) => {
    let responseReceived = false;
    try {
      const timeout = AbortSignal.timeout(5_000);
      const response = await options.fetch(`${options.runtimeUrl}/healthz`, {
        signal: leaseSignal ? AbortSignal.any([leaseSignal, timeout]) : timeout,
        redirect: "manual",
      });
      responseReceived = true;
      const body: unknown = await response.json();
      const listener = response.headers.get(protectedListenerReadyHeader);
      const ready =
        (generation === undefined ||
          response.headers.get(runtimeDisclosureHeader) === generation) &&
        (scope === "listener" && listener !== null
          ? (response.status === 200 || response.status === 503) && listener === "true"
          : response.status === 200 &&
            typeof body === "object" &&
            body !== null &&
            "ready" in body &&
            body.ready === true);
      if (ready) {
        reportedUnavailable = false;
        return undefined;
      }
      if (
        generation !== undefined &&
        response.headers.get(runtimeDisclosureHeader) !== generation
      ) {
        return "runtime-generation-mismatch";
      }
      if (response.status === 503) {
        return listener === "true" ? "worker-unavailable" : "runtime-not-ready";
      }
      return response.status === 200 ? "runtime-invalid-response" : "runtime-http-error";
    } catch {
      if (!reportedUnavailable) {
        reportedUnavailable = true;
        process.stderr.write("Protected runtime is unavailable at the release entry point.\n");
      }
      return responseReceived ? "runtime-invalid-response" : "runtime-unreachable";
    }
  };
  const status = async (scope: "public" | "listener") => ({
    status: maintenance
      ? "maintenance"
      : (await runtimeUnavailableReason(scope))
        ? "unavailable"
        : "ready",
  });
  const reopen = () => {
    admissionLifetime = new AbortController();
    maintenance = false;
    startupMaintenance = false;
    unownedSince = undefined;
    unownedAlerted = false;
  };
  return {
    async reconcileMaintenance(now: number) {
      const inspect = options.releaseCustody;
      if (!inspect || stopped || !maintenance) {
        return;
      }
      let custody = inspect();
      if (startupMaintenance && custody === "clear") {
        const unavailable = await runtimeUnavailableReason("public");
        if (stopped || !maintenance) {
          return;
        }
        // A release can claim custody while the runtime probe is in flight.
        custody = inspect();
        if (startupMaintenance && custody === "clear" && !unavailable) {
          reopen();
          return;
        }
      }
      if (custody === "locked") {
        unownedSince = undefined;
        return;
      }
      unownedSince ??= now;
      if (!unownedAlerted && now - unownedSince >= unownedMaintenanceAlertMs) {
        unownedAlerted = true;
        process.stderr.write(
          `${JSON.stringify({
            event: "protected-maintenance-unowned",
            at: new Date().toISOString(),
            source: "entry",
            reason: custody === "clear" ? "no-release-lock" : custody,
            elapsedMs: Math.round(now - unownedSince),
          })}\n`,
        );
      }
    },
    async control(action: string) {
      if (action === "begin") {
        if (maintenance) {
          throw new Error(
            "A release already owns maintenance. Reconcile it before another release.",
          );
        }
        maintenance = true;
        startupMaintenance = false;
        admissionLifetime.abort();
        return { status: "maintenance" };
      }
      if (action === "ready") {
        if (await runtimeUnavailableReason("listener")) {
          throw new Error("The runtime is not ready. Maintenance remains active.");
        }
        if (maintenance) {
          reopen();
        }
        return { status: "ready" };
      }
      if (action === "status") {
        return status("listener");
      }
      if (action === "probe") {
        // Reports runtime readiness without clearing maintenance, so a release can settle first.
        return {
          maintenance,
          runtime: (await runtimeUnavailableReason("listener")) ? "unavailable" : "ready",
        };
      }
      throw new Error("Unknown release entry operation.");
    },
    async closeDisclosureAdmission(
      target: ProtectedChatTarget,
      generation: string,
      connection: AbortSignal,
      localClosed: Promise<void>,
      publish: (phase: "closing" | "drained") => void,
    ) {
      if (stopped || maintenance || !options.disclosures) {
        throw new Error("Public disclosure admission is unavailable during maintenance.");
      }
      const signal = AbortSignal.any([connection, admissionLifetime.signal]);
      const assertRuntimeGeneration = async () => {
        signal.throwIfAborted();
        if (await runtimeUnavailableReason("listener", generation, signal)) {
          throw new Error("The runtime generation could not confirm public disclosure admission.");
        }
        signal.throwIfAborted();
      };
      await assertRuntimeGeneration();
      return options.disclosures.closeAdmission(target, generation, signal, async (drain) => {
        publish("closing");
        await racePromiseWithAbortSignal(Promise.all([localClosed, drain()]), signal);
        await assertRuntimeGeneration();
        publish("drained");
        await waitForAbortSignal(signal);
      });
    },
    async fetch(request: Request, onSettled?: OnProtectedResponseSettled): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path === "/api/protected/v1/service-status" && request.method === "GET") {
        return Response.json(await status("public"), {
          headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        });
      }
      if (path === "/healthz" && request.method === "GET") {
        const reason = maintenance ? "maintenance" : await runtimeUnavailableReason("public");
        if (reason) {
          recordProtectedReadinessRefusal("entry", reason);
        }
        return Response.json(
          { ready: !reason },
          {
            status: reason ? 503 : 200,
            headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
          },
        );
      }
      if (stopped || (maintenance && refusesProtectedMaintenanceRequest(request, path))) {
        return protectedMaintenanceResponse();
      }
      try {
        const hasBody = !["GET", "HEAD"].includes(request.method);
        const headers = new Headers(request.headers);
        stripPrivateDisclosureHeaders(headers);
        const disclosures = options.disclosures;
        if (disclosures && !onSettled) {
          throw new Error("The public disclosure proxy requires response settlement.");
        }
        // These responses contain no chat content and must not wait on their own settlement.
        const settingsUpdate =
          request.method === "PUT" &&
          path === `/api/protected/v1${personalConnectionsSettingsPath}`;
        const settingsDiscovery = request.method === "GET" && path === "/api/protected/v1/me";
        const publicRequest = onSettled && disclosures?.begin(onSettled, !settingsUpdate);
        if (publicRequest && disclosures) {
          headers.set(proxyDisclosureHeader, publicRequest.id);
          if (settingsUpdate || settingsDiscovery) {
            headers.set(kindDisclosureHeader, entryFenceReadyKind);
          }
          const generation = disclosures.generation();
          if (generation) {
            headers.set(runtimeDisclosureHeader, generation);
          }
        }
        let response = await options.fetch(
          `${options.runtimeUrl}${path}${new URL(request.url).search}`,
          {
            method: request.method,
            headers,
            signal: request.signal,
            redirect: "manual",
            ...(hasBody ? { body: request.body, duplex: "half" } : {}),
          },
        );
        if (publicRequest && !publicRequest.accept(response.headers.get(runtimeDisclosureHeader))) {
          await response.body?.cancel();
          throw new Error("The runtime response did not match the live disclosure fence.");
        }
        if (maintenance || stopped) {
          response = await normalizeProtectedMaintenanceFailure(path, response);
        }
        if (
          !response.headers.has(proxyDisclosureHeader) &&
          !response.headers.has(runtimeDisclosureHeader) &&
          !response.headers.has(targetDisclosureHeader) &&
          !response.headers.has(kindDisclosureHeader)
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
        if (maintenance || stopped) {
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
            headers: {
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              [protectedApiReasonHeader]: "unavailable",
            },
          },
        );
      }
    },
    stop() {
      stopped = true;
      admissionLifetime.abort();
    },
  };
}
