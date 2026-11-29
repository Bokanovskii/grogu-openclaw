export const memberNetworkVersion = "member-network-private-v1";
export const networkLimits = Object.freeze({
  frameBytes: 96 * 1024,
  chunkBytes: 32 * 1024,
  creditBytes: 64 * 1024,
  fetchAttempts: 20,
  jobFetches: 2,
  globalFetches: 4,
  requestMs: 10_000,
  responseBytes: 2 * 1024 * 1024,
  jobFetchBytes: 10 * 1024 * 1024,
  urlBytes: 2048,
  headerBytes: 8192,
  browserConnections: 32,
  browserBytes: 32 * 1024 * 1024,
});

const revocations = [
  "stop",
  "member_removed",
  "job_complete",
  "expired",
  "turn_closed",
  "broker_restart",
  "transport_lost",
] as const;
const reasons = [
  "complete",
  "recipe_unknown",
  "invalid_request",
  "destination_blocked",
  "redirect_blocked",
  "grant_inactive",
  "budget_exceeded",
  "deadline",
  "upstream_failed",
  "stream_protocol",
  "transport_failed",
  "status_error",
] as const;
const statuses = [
  "complete",
  "policy_denied",
  "network_error",
  "http_error",
  "limit",
  "cancelled",
  "revoked",
] as const;
export type NetworkRevocation = (typeof revocations)[number];
export type NetworkReason = (typeof reasons)[number];
type Credit = { type: "credit"; streamId: string; bytes: number };
type Data = { type: "data"; streamId: string; base64: string };
export type GuestNetworkEvent =
  | { type: "open.fetch"; streamId: string; recipeId: string; method: "GET" | "HEAD" }
  | { type: "open.browser"; streamId: string; hostname: string; port: 80 | 443 }
  | Credit
  | Data
  | { type: "end"; streamId: string }
  | { type: "cancel"; streamId: string };
export type NetworkOutcome = {
  type: "outcome";
  streamId: string;
  status: (typeof statuses)[number];
  reason: NetworkReason;
};
export type HostNetworkEvent =
  | {
      type: "opened";
      streamId: string;
      kind: "fetch" | "browser";
      httpStatus?: number;
      headers?: { contentType?: string };
    }
  | Credit
  | Data
  | NetworkOutcome
  | { type: "revoked"; reason: NetworkRevocation };
export type NetworkExchangeBinding = {
  version: "member-worker-private-v1";
  requestId: string;
  op: "network.exchange";
  workspaceId: string;
  jobId: string;
  channelId: string;
  networkVersion: typeof memberNetworkVersion;
};
export type HostNetworkExchange = NetworkExchangeBinding & {
  messages: HostNetworkEvent[];
  maxMessages: number;
};
export type GuestNetworkExchange = NetworkExchangeBinding & { messages: GuestNetworkEvent[] };
export type JobNetworkRequest = {
  version: "member-network-job-v1";
  requestId: string;
  messages: GuestNetworkEvent[];
  maxMessages: number;
};
export type JobNetworkResponse =
  | { version: "member-network-job-v1"; requestId: string; messages: HostNetworkEvent[] }
  | {
      version: "member-network-job-v1";
      requestId: string;
      error: { code: "not-ready" | "invalid-request" | "revoked" | "pending" };
    };

export class NetworkProtocolError extends Error {
  constructor() {
    super("Invalid member network packet.");
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new NetworkProtocolError();
  }
  return value as Record<string, unknown>;
}

function fields(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  ) {
    throw new NetworkProtocolError();
  }
}

function text(value: unknown, max: number, empty = false): string {
  if (
    typeof value !== "string" ||
    (!empty && !value) ||
    Buffer.byteLength(value) > max ||
    value.includes("\0") ||
    /\p{Surrogate}/u.test(value)
  ) {
    throw new NetworkProtocolError();
  }
  return value;
}

function uuid(value: unknown): string {
  const parsed = text(value, 36);
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(parsed) ||
    parsed === "00000000-0000-0000-0000-000000000000"
  ) {
    throw new NetworkProtocolError();
  }
  return parsed;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new NetworkProtocolError();
  }
  return value;
}

function choice<const T extends string>(value: unknown, options: readonly T[]): T {
  const parsed = text(value, 64);
  const selected = options.find((option) => option === parsed);
  if (selected === undefined) {
    throw new NetworkProtocolError();
  }
  return selected;
}

function dataEvent(value: Record<string, unknown>): Data {
  fields(value, ["type", "streamId", "base64"]);
  const base64 = text(value.base64, 4 * Math.ceil(networkLimits.chunkBytes / 3));
  const decoded = Buffer.from(base64, "base64");
  if (
    !decoded.length ||
    decoded.length > networkLimits.chunkBytes ||
    decoded.toString("base64") !== base64
  ) {
    throw new NetworkProtocolError();
  }
  return { type: "data", streamId: uuid(value.streamId), base64 };
}

function creditEvent(value: Record<string, unknown>): Credit {
  fields(value, ["type", "streamId", "bytes"]);
  return {
    type: "credit",
    streamId: uuid(value.streamId),
    bytes: integer(value.bytes, 1, networkLimits.creditBytes),
  };
}

export function parseGuestNetworkEvent(input: unknown): GuestNetworkEvent {
  const value = record(input);
  switch (value.type) {
    case "open.fetch": {
      fields(value, ["type", "streamId", "recipeId", "method"]);
      const recipeId = text(value.recipeId, 64);
      if (!/^[a-zA-Z0-9._-]+$/.test(recipeId)) {
        throw new NetworkProtocolError();
      }
      return {
        type: "open.fetch",
        streamId: uuid(value.streamId),
        recipeId,
        method: choice(value.method, ["GET", "HEAD"]),
      };
    }
    case "open.browser":
      fields(value, ["type", "streamId", "hostname", "port"]);
      if (value.port !== 80 && value.port !== 443) {
        throw new NetworkProtocolError();
      }
      return {
        type: "open.browser",
        streamId: uuid(value.streamId),
        hostname: text(value.hostname, 253),
        port: value.port,
      };
    case "credit":
      return creditEvent(value);
    case "data":
      return dataEvent(value);
    case "end":
    case "cancel":
      fields(value, ["type", "streamId"]);
      return { type: value.type, streamId: uuid(value.streamId) };
    default:
      throw new NetworkProtocolError();
  }
}

export function parseHostNetworkEvent(input: unknown): HostNetworkEvent {
  const value = record(input);
  switch (value.type) {
    case "opened": {
      fields(value, ["type", "streamId", "kind"], ["httpStatus", "headers"]);
      const event: Extract<HostNetworkEvent, { type: "opened" }> = {
        type: "opened",
        streamId: uuid(value.streamId),
        kind: choice(value.kind, ["fetch", "browser"]),
      };
      if (Object.hasOwn(value, "httpStatus")) {
        event.httpStatus = integer(value.httpStatus, 100, 599);
      }
      if (Object.hasOwn(value, "headers")) {
        const headers = record(value.headers);
        fields(headers, [], ["contentType"]);
        event.headers = Object.hasOwn(headers, "contentType")
          ? { contentType: text(headers.contentType, 1024, true) }
          : {};
      }
      return event;
    }
    case "credit":
      return creditEvent(value);
    case "data":
      return dataEvent(value);
    case "outcome":
      fields(value, ["type", "streamId", "status", "reason"]);
      return {
        type: "outcome",
        streamId: uuid(value.streamId),
        status: choice(value.status, statuses),
        reason: choice(value.reason, reasons),
      };
    case "revoked":
      fields(value, ["type", "reason"]);
      return { type: "revoked", reason: choice(value.reason, revocations) };
    default:
      throw new NetworkProtocolError();
  }
}

export function networkDataBytes(event: HostNetworkEvent | GuestNetworkEvent): number {
  return event.type === "data" ? Buffer.from(event.base64, "base64").length : 0;
}

function batch<T extends HostNetworkEvent | GuestNetworkEvent>(
  input: unknown,
  parse: (value: unknown) => T,
): T[] {
  if (!Array.isArray(input) || input.length > 8) {
    throw new NetworkProtocolError();
  }
  const events = input.map(parse);
  if (
    events.reduce((bytes, event) => bytes + networkDataBytes(event), 0) > networkLimits.creditBytes
  ) {
    throw new NetworkProtocolError();
  }
  return events;
}

const bindingFields = [
  "version",
  "requestId",
  "op",
  "workspaceId",
  "jobId",
  "channelId",
  "networkVersion",
];
function binding(value: Record<string, unknown>): NetworkExchangeBinding {
  return {
    version: choice(value.version, ["member-worker-private-v1"]),
    requestId: uuid(value.requestId),
    op: choice(value.op, ["network.exchange"]),
    workspaceId: uuid(value.workspaceId),
    jobId: uuid(value.jobId),
    channelId: uuid(value.channelId),
    networkVersion: choice(value.networkVersion, [memberNetworkVersion]),
  };
}

export function parseNetworkExchangeBinding(input: unknown): NetworkExchangeBinding {
  const value = record(input);
  fields(value, bindingFields);
  return binding(value);
}

function frame<T extends object>(value: T): T {
  if (Buffer.byteLength(JSON.stringify(value)) > networkLimits.frameBytes) {
    throw new NetworkProtocolError();
  }
  return value;
}

export function parseHostNetworkExchange(input: unknown): HostNetworkExchange {
  const value = record(input);
  fields(value, [...bindingFields, "messages", "maxMessages"]);
  return frame({
    ...binding(value),
    messages: batch(value.messages, parseHostNetworkEvent),
    maxMessages: integer(value.maxMessages, 1, 8),
  });
}

export function parseGuestNetworkExchange(input: unknown): GuestNetworkExchange {
  const value = record(input);
  fields(value, [...bindingFields, "messages"]);
  return frame({ ...binding(value), messages: batch(value.messages, parseGuestNetworkEvent) });
}

export function parseJobNetworkRequest(input: unknown): JobNetworkRequest {
  const value = record(input);
  fields(value, ["version", "requestId", "messages", "maxMessages"]);
  return frame({
    version: choice(value.version, ["member-network-job-v1"]),
    requestId: uuid(value.requestId),
    messages: batch(value.messages, parseGuestNetworkEvent),
    maxMessages: integer(value.maxMessages, 1, 8),
  });
}

export function parseJobNetworkResponse(input: unknown): JobNetworkResponse {
  const value = record(input);
  const identity = {
    version: choice(value.version, ["member-network-job-v1"]),
    requestId: uuid(value.requestId),
  };
  if (Object.hasOwn(value, "error")) {
    fields(value, ["version", "requestId", "error"]);
    const error = record(value.error);
    fields(error, ["code"]);
    return frame({
      ...identity,
      error: { code: choice(error.code, ["not-ready", "invalid-request", "revoked", "pending"]) },
    });
  }
  fields(value, ["version", "requestId", "messages"]);
  return frame({ ...identity, messages: batch(value.messages, parseHostNetworkEvent) });
}

export type MemberNetworkTransport = {
  signal: AbortSignal;
  /** Projection of this channel's owned outbound queue, never guest input. */
  pendingDataBytes: () => number;
  /** Resolves after bounded admission, never into an unbounded queue. */
  send: (event: HostNetworkEvent, signal: AbortSignal, admitted: () => void) => Promise<void>;
};
export type MemberNetworkAuthority = Readonly<{
  /** Captures the protected invocation and actual script Job, not wire IDs. */
  isCurrent: () => boolean;
  signal: AbortSignal;
  expiresAt: number;
}>;
export type EndpointRecipe = Readonly<{ id: string; url: string }>;
// New recipes require source review. Guest/model input cannot populate this list.
export const approvedEndpointRecipes: readonly EndpointRecipe[] = Object.freeze([]);
