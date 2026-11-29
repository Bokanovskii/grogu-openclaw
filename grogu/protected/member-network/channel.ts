import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  parseGuestNetworkExchange,
  memberNetworkVersion,
  parseNetworkExchangeBinding,
  networkDataBytes,
  networkLimits,
  type HostNetworkEvent,
  type HostNetworkExchange,
  type MemberNetworkAuthority,
  type NetworkRevocation,
} from "./contract.js";
import { NetworkFailure } from "./io.js";
import type { MemberNetworkPolicy } from "./policy.js";

type Binding = { workspaceId: string; jobId: string; channelId: string };
type Packet = { event: HostNetworkEvent; signal: AbortSignal };

function deliverable(signal: AbortSignal) {
  return (
    !signal.aborted ||
    (signal.reason instanceof NetworkFailure &&
      (signal.reason.reason === "complete" || signal.reason.reason === "status_error"))
  );
}
export type MemberNetworkControl = {
  signal: AbortSignal;
  /** The authenticated private native control, bound by the protected Job owner. */
  exchange: (request: HostNetworkExchange, signal: AbortSignal) => Promise<unknown>;
};

/** Adapts one authenticated, owned Job to the native request/reply transport. */
export function createMemberNetworkChannel(
  policy: MemberNetworkPolicy,
  authorityInput: MemberNetworkAuthority,
  binding: Binding,
  control: MemberNetworkControl,
) {
  const parsedBinding = parseNetworkExchangeBinding({
    ...binding,
    version: "member-worker-private-v1",
    requestId: randomUUID(),
    op: "network.exchange",
    networkVersion: memberNetworkVersion,
  });
  const ownedBinding = {
    workspaceId: parsedBinding.workspaceId,
    jobId: parsedBinding.jobId,
    channelId: parsedBinding.channelId,
  };
  const authority = Object.freeze({ ...authorityInput });
  if (!control || typeof control.exchange !== "function" || !control.signal) {
    throw new NetworkFailure("transport_failed");
  }
  const connection = new AbortController();
  const signal = AbortSignal.any([connection.signal, control.signal]);
  let queue: Packet[] = [];
  let queuedBytes = 0;
  let exchanging = false;
  let inFlight: Promise<void> | undefined;
  let revoked = false;
  const capacity = new EventEmitter();
  capacity.setMaxListeners(64);
  const job = policy.openJob(authority, {
    signal,
    pendingDataBytes: () => queuedBytes,
    async send(event, operationSignal, admitted) {
      operationSignal.throwIfAborted();
      if (event.type === "revoked") {
        queue = [];
        queuedBytes = 0;
        revoked = true;
      } else if (
        revoked ||
        !authority.isCurrent() ||
        authority.signal.aborted ||
        Date.now() >= authority.expiresAt
      ) {
        throw new NetworkFailure("grant_inactive");
      }
      if (
        event.type === "outcome" &&
        event.status !== "complete" &&
        event.status !== "http_error"
      ) {
        queue = queue.filter(
          (packet) => !("streamId" in packet.event) || packet.event.streamId !== event.streamId,
        );
        queuedBytes = queue.reduce((total, packet) => total + networkDataBytes(packet.event), 0);
        capacity.emit("available");
      }
      const size = networkDataBytes(event);
      while (queue.length >= 8 || queuedBytes + size > networkLimits.creditBytes) {
        await once(capacity, "available", { signal: operationSignal });
        operationSignal.throwIfAborted();
        if (revoked || !authority.isCurrent()) {
          throw new NetworkFailure("grant_inactive");
        }
      }
      queue.push({ event, signal: operationSignal });
      queuedBytes += size;
      admitted();
      capacity.emit("outgoing");
    },
  });
  const exchange = async () => {
    if (exchanging) {
      throw new NetworkFailure("stream_protocol");
    }
    if (signal.aborted) {
      throw new NetworkFailure("transport_failed");
    }
    if (
      !revoked &&
      (!authority.isCurrent() || authority.signal.aborted || Date.now() >= authority.expiresAt)
    ) {
      await job.revoke("stop");
    }
    queue = queue.filter((packet) => deliverable(packet.signal));
    queuedBytes = queue.reduce((total, packet) => total + networkDataBytes(packet.event), 0);
    const packets = queue.slice();
    const messages = packets.map((packet) => packet.event);
    const request: HostNetworkExchange = {
      version: "member-worker-private-v1",
      requestId: randomUUID(),
      op: "network.exchange",
      ...ownedBinding,
      networkVersion: memberNetworkVersion,
      messages,
      maxMessages: 8,
    };
    if (Buffer.byteLength(JSON.stringify(request)) > networkLimits.frameBytes) {
      throw new NetworkFailure("budget_exceeded");
    }
    exchanging = true;
    const closingExchange = revoked;
    const phase = new AbortController();
    const cancellations = packets.map((packet) => {
      const cancel = () => {
        if (!deliverable(packet.signal)) {
          phase.abort(new NetworkFailure("grant_inactive"));
        }
      };
      packet.signal.addEventListener("abort", cancel, { once: true });
      cancel();
      return () => packet.signal.removeEventListener("abort", cancel);
    });
    try {
      signal.throwIfAborted();
      const operationSignal = closingExchange
        ? signal
        : AbortSignal.any([signal, job.signal, phase.signal]);
      const raw = await control.exchange(request, operationSignal);
      operationSignal.throwIfAborted();
      const response = parseGuestNetworkExchange(raw);
      signal.throwIfAborted();
      for (const key of [
        "version",
        "requestId",
        "op",
        "workspaceId",
        "jobId",
        "channelId",
        "networkVersion",
      ] as const) {
        if (response[key] !== request[key]) {
          throw new NetworkFailure("stream_protocol");
        }
      }
      if (
        response.messages.length > request.maxMessages ||
        Buffer.byteLength(JSON.stringify(response)) > networkLimits.frameBytes
      ) {
        throw new NetworkFailure("budget_exceeded");
      }
      // Only remove acknowledged packets. A failed exchange is never retried
      // because the private peer's admission outcome can be uncertain.
      const acknowledged = new Set(packets);
      queue = queue.filter((packet) => !acknowledged.has(packet));
      queuedBytes = queue.reduce((total, packet) => total + networkDataBytes(packet.event), 0);
      capacity.emit("available");
      if (
        revoked ||
        !authority.isCurrent() ||
        authority.signal.aborted ||
        Date.now() >= authority.expiresAt
      ) {
        if (!revoked) {
          await job.revoke("stop");
        }
        return;
      }
      for (const packet of response.messages) {
        const result = await job.receive(packet);
        if (!result.accepted) {
          throw new NetworkFailure(result.reason);
        }
      }
    } catch (error) {
      if (!closingExchange && job.signal.aborted && !signal.aborted) {
        await job.revoke("stop");
        throw new NetworkFailure("grant_inactive");
      }
      queue = [];
      queuedBytes = 0;
      connection.abort(new NetworkFailure("transport_failed"));
      await job.revoke("transport_lost");
      throw error instanceof NetworkFailure ? error : new NetworkFailure("transport_failed");
    } finally {
      for (const detach of cancellations) {
        detach();
      }
      exchanging = false;
    }
  };
  return {
    job,
    async waitForOutgoing(waitSignal = job.signal) {
      const waiting = AbortSignal.any([signal, waitSignal]);
      waiting.throwIfAborted();
      if (!queue.some((packet) => deliverable(packet.signal))) {
        await once(capacity, "outgoing", { signal: waiting });
      }
    },
    exchange() {
      if (inFlight) {
        return Promise.reject(new NetworkFailure("stream_protocol"));
      }
      const work = exchange();
      inFlight = work;
      void work.then(
        () => {
          inFlight = undefined;
        },
        () => {
          inFlight = undefined;
        },
      );
      return work;
    },
    async close(reason: NetworkRevocation) {
      try {
        await job.revoke(reason);
        try {
          await inFlight;
        } catch (error) {
          if (!(error instanceof NetworkFailure) || error.reason !== "grant_inactive") {
            throw error;
          }
        }
        if (!signal.aborted) {
          await exchange();
        }
      } finally {
        queue = [];
        queuedBytes = 0;
        connection.abort();
        await job.settled();
      }
    },
  };
}
