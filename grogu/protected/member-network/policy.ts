import { EventEmitter, once } from "node:events";
import type net from "node:net";
import {
  approvedEndpointRecipes,
  networkLimits,
  networkDataBytes,
  parseGuestNetworkEvent,
  NetworkProtocolError,
  type EndpointRecipe,
  type GuestNetworkEvent,
  type HostNetworkEvent,
  type MemberNetworkAuthority,
  type MemberNetworkTransport,
  type NetworkOutcome,
  type NetworkReason,
  type NetworkRevocation,
} from "./contract.js";
import { browserConnection, NetworkFailure, parseRecipeUrl, recipeFetch } from "./io.js";

type Stream = {
  id: string;
  kind: "fetch" | "browser";
  abort: AbortController;
  signal: AbortSignal;
  timer: NodeJS.Timeout;
  credit: number;
  uploadCredit: number;
  uploadQueued: number;
  uploadEnded: boolean;
  wake?: () => void;
  socket?: net.Socket;
  bytes: number;
};

export type MemberNetworkJob = {
  readonly signal: AbortSignal;
  receive: (
    packet: unknown,
  ) => Promise<{ accepted: true } | { accepted: false; reason: NetworkReason }>;
  grantBrowser: () => void;
  revoke: (reason: NetworkRevocation) => Promise<void>;
  settled: () => Promise<void>;
};

export type MemberNetworkPolicy = {
  openJob: (
    authority: MemberNetworkAuthority,
    transport: MemberNetworkTransport,
  ) => MemberNetworkJob;
  restart: () => Promise<void>;
};

function failureOutcome(id: string, reason: NetworkReason): NetworkOutcome {
  const status =
    reason === "budget_exceeded" || reason === "deadline"
      ? "limit"
      : reason === "upstream_failed" || reason === "transport_failed"
        ? "network_error"
        : reason === "grant_inactive"
          ? "revoked"
          : "policy_denied";
  return { type: "outcome", streamId: id, status, reason };
}

/** Only the protected script-job owner constructs this policy and admits jobs. */
export function createMemberNetworkPolicy(
  recipes: readonly EndpointRecipe[] = approvedEndpointRecipes,
): MemberNetworkPolicy {
  const registry = new Map<string, URL>();
  for (const recipe of recipes) {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(recipe.id) || registry.has(recipe.id)) {
      throw new Error("Invalid or duplicate member endpoint recipe.");
    }
    registry.set(recipe.id, parseRecipeUrl(recipe.url));
  }
  const jobs = new Set<MemberNetworkJob>();
  let globalFetches = 0;
  let restarted = false;
  return {
    openJob(authorityInput, transport) {
      if (
        restarted ||
        !authorityInput ||
        !transport ||
        typeof authorityInput.isCurrent !== "function" ||
        typeof transport.send !== "function" ||
        typeof transport.pendingDataBytes !== "function" ||
        !authorityInput.signal ||
        !transport.signal ||
        !Number.isFinite(authorityInput.expiresAt) ||
        authorityInput.expiresAt <= Date.now() ||
        authorityInput.signal.aborted ||
        transport.signal.aborted ||
        !authorityInput.isCurrent()
      ) {
        throw new NetworkFailure("grant_inactive");
      }
      const authority = Object.freeze({ ...authorityInput });
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, authority.signal, transport.signal]);
      const streams = new Map<string, Stream>();
      const used = new Map<string, number>();
      const pending = new Set<Promise<void>>();
      let browserGranted = false;
      let revoked: NetworkRevocation | undefined;
      let fetchAttempts = 0;
      let jobFetches = 0;
      let fetchBytes = 0;
      let connections = 0;
      let browserBytes = 0;
      let sendingBytes = 0;
      let sendingPackets = 0;
      let pendingAdmission = 0;
      let responseCredit = 0;
      const capacity = new EventEmitter();
      capacity.setMaxListeners(64);
      let revocation: Promise<void> | undefined;
      let transportFailure: unknown;
      const stop = (reason: NetworkRevocation) => {
        void job.revoke(reason).catch((error: unknown) => {
          transportFailure = error;
        });
      };
      const assertCurrent = () => {
        if (
          signal.aborted ||
          revoked ||
          Date.now() >= authority.expiresAt ||
          !authority.isCurrent()
        ) {
          stop(Date.now() >= authority.expiresAt ? "expired" : "stop");
          throw new NetworkFailure("grant_inactive");
        }
      };
      const send = async (
        event: HostNetworkEvent,
        operationSignal = signal,
        onAdmission?: () => void,
      ) => {
        assertCurrent();
        operationSignal.throwIfAborted();
        const size = networkDataBytes(event);
        pendingAdmission += size;
        let admitted = false;
        let sending = false;
        try {
          while (true) {
            if (size + sendingBytes <= networkLimits.creditBytes && sendingPackets < 8) {
              break;
            }
            await once(capacity, "available", { signal: operationSignal });
            assertCurrent();
            operationSignal.throwIfAborted();
          }
          sendingBytes += size;
          sendingPackets++;
          sending = true;
          await transport.send(event, operationSignal, () => {
            if (admitted) {
              throw new NetworkFailure("stream_protocol");
            }
            admitted = true;
            pendingAdmission -= size;
            onAdmission?.();
          });
          if (!admitted) {
            throw new NetworkFailure("transport_failed");
          }
          operationSignal.throwIfAborted();
          assertCurrent();
        } catch (error) {
          if (!operationSignal.aborted) {
            transportFailure = error;
            stop("transport_lost");
          }
          throw error;
        } finally {
          if (!admitted) {
            pendingAdmission -= size;
          }
          if (sending) {
            sendingBytes -= size;
            sendingPackets--;
            capacity.emit("available");
          }
        }
      };
      const checkStream = (stream: Stream) => {
        assertCurrent();
        stream.signal.throwIfAborted();
      };
      const retire = (stream: Stream) => {
        if (streams.get(stream.id) !== stream) {
          return;
        }
        streams.delete(stream.id);
        // Already-in-flight uploads may consume only previously issued credit.
        used.set(stream.id, stream.uploadCredit);
        responseCredit -= stream.credit;
        stream.credit = 0;
      };
      const countBytes = (stream: Stream, bytes: number) => {
        checkStream(stream);
        if (stream.kind === "browser") {
          if (browserBytes + bytes > networkLimits.browserBytes) {
            browserGranted = false;
            for (const current of streams.values()) {
              if (current.kind === "browser") {
                retire(current);
                current.abort.abort(new NetworkFailure("budget_exceeded"));
                current.socket?.destroy();
              }
            }
            return false;
          }
          browserBytes += bytes;
        } else {
          if (
            fetchBytes + bytes > networkLimits.jobFetchBytes ||
            stream.bytes + bytes > networkLimits.responseBytes
          ) {
            return false;
          }
          fetchBytes += bytes;
        }
        stream.bytes += bytes;
        return true;
      };
      const downstream = async (stream: Stream, source: Buffer) => {
        if (!countBytes(stream, source.length)) {
          throw new NetworkFailure("budget_exceeded");
        }
        let offset = 0;
        while (offset < source.length) {
          checkStream(stream);
          if (stream.credit === 0) {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => {
                stream.wake = undefined;
                reject(stream.signal.reason);
              };
              stream.wake = () => {
                stream.signal.removeEventListener("abort", onAbort);
                stream.wake = undefined;
                resolve();
              };
              stream.signal.addEventListener("abort", onAbort, { once: true });
              if (stream.signal.aborted) {
                onAbort();
              }
            });
            continue;
          }
          const bytes = Math.min(source.length - offset, stream.credit, networkLimits.chunkBytes);
          stream.credit -= bytes;
          responseCredit -= bytes;
          await send(
            {
              type: "data",
              streamId: stream.id,
              base64: source.subarray(offset, offset + bytes).toString("base64"),
            },
            stream.signal,
          );
          offset += bytes;
        }
      };
      const terminal = async (stream: Stream, outcome: NetworkOutcome) => {
        clearTimeout(stream.timer);
        stream.socket?.destroy();
        retire(stream);
        stream.abort.abort(new NetworkFailure(outcome.reason));
        if (!revoked && !signal.aborted) {
          await send(outcome);
        }
      };
      const run = async (
        stream: Stream,
        event: Extract<
          GuestNetworkEvent,
          {
            type: "open.fetch" | "open.browser";
          }
        >,
      ) => {
        let outcome: NetworkOutcome = {
          type: "outcome",
          streamId: stream.id,
          status: "complete",
          reason: "complete",
        };
        try {
          const operation = { signal: stream.signal, assertCurrent: () => checkStream(stream) };
          if (event.type === "open.fetch") {
            const url = registry.get(event.recipeId);
            if (!url) {
              throw new NetworkFailure("recipe_unknown");
            }
            const status = await recipeFetch({
              url,
              method: event.method,
              operation,
              opened: async (httpStatus, contentType) => {
                await send(
                  {
                    type: "opened",
                    streamId: stream.id,
                    kind: "fetch",
                    httpStatus,
                    headers: contentType ? { contentType } : {},
                  },
                  stream.signal,
                );
              },
              consume: async (chunk) => await downstream(stream, chunk),
            });
            if (status >= 400) {
              outcome = { ...outcome, status: "http_error", reason: "status_error" };
            }
          } else {
            stream.socket = await browserConnection({
              hostname: event.hostname,
              port: event.port,
              operation,
            });
            clearTimeout(stream.timer);
            await send({ type: "opened", streamId: stream.id, kind: "browser" }, stream.signal);
            const credit = networkLimits.creditBytes / networkLimits.browserConnections;
            await send(
              {
                type: "credit",
                streamId: stream.id,
                bytes: credit,
              },
              stream.signal,
              () => {
                stream.uploadCredit += credit;
              },
            );
            for await (const chunk of stream.socket) {
              await downstream(stream, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
          }
          checkStream(stream);
        } catch (error) {
          const reason =
            error instanceof NetworkFailure
              ? error.reason
              : stream.abort.signal.reason instanceof NetworkFailure
                ? stream.abort.signal.reason.reason
                : signal.aborted
                  ? "grant_inactive"
                  : "upstream_failed";
          outcome = failureOutcome(stream.id, reason);
          if (stream.abort.signal.reason === "cancelled") {
            outcome = {
              type: "outcome",
              streamId: stream.id,
              status: "cancelled",
              reason: "complete",
            };
          }
        } finally {
          if (stream.kind === "fetch") {
            jobFetches--;
            globalFetches--;
          }
          await terminal(stream, outcome);
        }
      };
      const track = (work: Promise<void>, cancellationSignal = signal) => {
        const owned = work.then(
          () => {},
          (error: unknown) => {
            if (!cancellationSignal.aborted) {
              transportFailure = error;
              stop("transport_lost");
            }
          },
        );
        pending.add(owned);
        void owned.then(() => pending.delete(owned));
      };
      const open = (event: Extract<GuestNetworkEvent, { type: "open.fetch" | "open.browser" }>) => {
        if (
          used.has(event.streamId) ||
          used.size >= networkLimits.fetchAttempts + networkLimits.browserConnections
        ) {
          throw new NetworkFailure("stream_protocol");
        }
        used.set(event.streamId, 0);
        if (event.type === "open.fetch") {
          if (
            ++fetchAttempts > networkLimits.fetchAttempts ||
            jobFetches >= networkLimits.jobFetches ||
            globalFetches >= networkLimits.globalFetches
          ) {
            track(send(failureOutcome(event.streamId, "budget_exceeded")));
            return;
          }
          jobFetches++;
          globalFetches++;
        } else if (!browserGranted || ++connections > networkLimits.browserConnections) {
          track(
            send(
              failureOutcome(event.streamId, browserGranted ? "budget_exceeded" : "grant_inactive"),
            ),
          );
          return;
        }
        const controller = new AbortController();
        const operationSignal = AbortSignal.any([signal, controller.signal]);
        const stream: Stream = {
          id: event.streamId,
          kind: event.type === "open.fetch" ? "fetch" : "browser",
          abort: controller,
          signal: operationSignal,
          credit: 0,
          uploadCredit: 0,
          uploadQueued: 0,
          uploadEnded: false,
          bytes: 0,
          timer: setTimeout(
            () => controller.abort(new NetworkFailure("deadline")),
            networkLimits.requestMs,
          ),
        };
        stream.timer.unref();
        streams.set(stream.id, stream);
        track(run(stream, event));
      };
      const handle = (event: GuestNetworkEvent) => {
        assertCurrent();
        if (event.type === "open.fetch" || event.type === "open.browser") {
          open(event);
          return;
        }
        const stream = streams.get(event.streamId);
        if (!stream) {
          const remaining = used.get(event.streamId);
          if (remaining !== undefined) {
            if (event.type !== "data") {
              return;
            }
            const bytes = Buffer.from(event.base64, "base64").length;
            if (bytes <= remaining) {
              used.set(event.streamId, remaining - bytes);
              return;
            }
          }
          throw new NetworkFailure("stream_protocol");
        }
        checkStream(stream);
        if (event.type === "credit") {
          const queued = transport.pendingDataBytes();
          if (
            !Number.isInteger(queued) ||
            queued < 0 ||
            responseCredit + event.bytes + queued + pendingAdmission > networkLimits.creditBytes
          ) {
            throw new NetworkFailure("stream_protocol");
          }
          stream.credit += event.bytes;
          responseCredit += event.bytes;
          stream.wake?.();
        } else if (event.type === "cancel") {
          retire(stream);
          stream.abort.abort("cancelled");
        } else if (event.type === "end") {
          if (!stream.socket || stream.uploadEnded) {
            throw new NetworkFailure("stream_protocol");
          }
          stream.uploadEnded = true;
          stream.socket.end();
        } else {
          if (!stream.socket || stream.uploadEnded || stream.kind !== "browser") {
            throw new NetworkFailure("stream_protocol");
          }
          const bytes = Buffer.from(event.base64, "base64");
          if (
            bytes.length > stream.uploadCredit ||
            stream.uploadQueued + bytes.length > networkLimits.creditBytes
          ) {
            throw new NetworkFailure("stream_protocol");
          }
          stream.uploadCredit -= bytes.length;
          if (!countBytes(stream, bytes.length)) {
            return;
          }
          stream.uploadQueued += bytes.length;
          checkStream(stream);
          stream.socket.write(bytes, (error) => {
            stream.uploadQueued -= bytes.length;
            if (error) {
              stream.abort.abort(new NetworkFailure("upstream_failed"));
            } else if (!stream.signal.aborted && !stream.uploadEnded) {
              track(
                send(
                  { type: "credit", streamId: stream.id, bytes: bytes.length },
                  stream.signal,
                  () => {
                    stream.uploadCredit += bytes.length;
                  },
                ),
                stream.signal,
              );
            }
          });
        }
      };
      const expiry = setTimeout(
        () => stop("expired"),
        Math.min(authority.expiresAt - Date.now(), 2_147_483_647),
      );
      expiry.unref();
      const onAbort = () => stop(transport.signal.aborted ? "transport_lost" : "stop");
      const job: MemberNetworkJob = {
        signal,
        async receive(packet) {
          try {
            handle(parseGuestNetworkEvent(packet));
            return { accepted: true };
          } catch (error) {
            // Invalid guest traffic invalidates the channel, rather than
            // preserving a partial stream or silently dropping an abuse frame.
            const unexpected =
              !(error instanceof NetworkFailure) && !(error instanceof NetworkProtocolError);
            if (unexpected) {
              transportFailure = error;
            }
            await job.revoke("transport_lost");
            if (unexpected) {
              throw error;
            }
            return {
              accepted: false,
              reason: error instanceof NetworkFailure ? error.reason : "invalid_request",
            };
          }
        },
        grantBrowser() {
          assertCurrent();
          browserGranted = true;
        },
        revoke(reason) {
          if (revocation) {
            return revocation;
          }
          revoked = reason;
          browserGranted = false;
          clearTimeout(expiry);
          signal.removeEventListener("abort", onAbort);
          abort.abort(new NetworkFailure("grant_inactive"));
          for (const stream of streams.values()) {
            stream.abort.abort(new NetworkFailure("grant_inactive"));
            stream.socket?.destroy();
          }
          jobs.delete(job);
          revocation = (async () => {
            await Promise.allSettled(pending);
            if (!transport.signal.aborted) {
              let admitted = false;
              await transport.send({ type: "revoked", reason }, transport.signal, () => {
                admitted = true;
              });
              if (!admitted) {
                throw new NetworkFailure("transport_failed");
              }
            }
          })();
          return revocation;
        },
        async settled() {
          await Promise.all(pending);
          await revocation;
          if (transportFailure !== undefined) {
            throw transportFailure;
          }
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      jobs.add(job);
      return job;
    },
    async restart() {
      restarted = true;
      await Promise.all([...jobs].map((job) => job.revoke("broker_restart")));
    },
  };
}
