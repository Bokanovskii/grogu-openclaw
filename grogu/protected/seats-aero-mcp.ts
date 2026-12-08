import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  cancelUnreadResponseBody,
  readResponseWithLimit,
} from "../../src/infra/http-response-body.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { resolveTravelOAuthIdentity, seatsAeroEndpoint } from "./travel-oauth.js";

const maxHeaderLength = 256;
const requestHeaders = ["mcp-session-id", "mcp-protocol-version"] as const;
const responseHeaders = ["content-type", "mcp-session-id", "mcp-protocol-version"] as const;
const toolNamePattern = /^[A-Za-z0-9_.:-]{1,128}$/u;
const supportedMethods = new Set([
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "ping",
  "tools/list",
  "tools/call",
]);

export type SeatsAeroMcpRequest = {
  method: "POST" | "DELETE";
  sessionId?: string;
  protocolVersion?: string;
  body?: string;
};

type SeatsAeroAuthority = {
  revalidate(): Promise<void>;
  assertCurrent(): void;
};

export type SeatsAeroMcpResponse = {
  status: number;
  contentType?: string;
  sessionId?: string;
  protocolVersion?: string;
  data?: string;
};

export type SeatsAeroCall = {
  tool: string;
  phase: "call";
  latencyMs: number;
  credentialMs: number | null;
  responseHeadersMs: number | null;
  httpStatus: number | null;
  relayStatus?: number;
  reason?: SeatsAeroRelayFailure;
};

type SeatsAeroRelayFailure =
  | "authorization_required"
  | "credential_unavailable"
  | "http_error"
  | "response_too_large"
  | "unsafe_response"
  | "transport_error"
  | "timeout";

export type SeatsAeroDiscovery = Omit<SeatsAeroCall, "tool" | "phase"> & {
  phase: "connect" | "list";
};

class SeatsAeroResponseOverflow extends Error {}

function boundedHeader(value: string | undefined) {
  return value !== undefined && /^[\x21-\x7e]+$/u.test(value) && value.length <= maxHeaderLength;
}

function readOperation(
  body: string,
): { phase: "call"; tool: string } | { phase: "connect" | "list" } | undefined {
  const value: unknown = JSON.parse(body);
  if (
    !isRecord(value) ||
    value.jsonrpc !== "2.0" ||
    typeof value.method !== "string" ||
    !supportedMethods.has(value.method)
  ) {
    throw new SyntaxError("Not an admitted Seats.aero MCP request.");
  }
  if (value.method === "tools/call") {
    const name = isRecord(value.params) ? value.params.name : undefined;
    if (typeof name !== "string" || !toolNamePattern.test(name)) {
      throw new SyntaxError("Invalid Seats.aero tool name.");
    }
    return { phase: "call", tool: name };
  }
  if (value.method === "initialize") {
    return { phase: "connect" };
  }
  if (value.method === "tools/list") {
    return { phase: "list" };
  }
  return undefined;
}

export async function relaySeatsAeroMcp(
  request: SeatsAeroMcpRequest,
  authority: SeatsAeroAuthority,
  turnSignal: AbortSignal,
  onCall: (call: SeatsAeroCall) => void,
  onDiscovery?: (discovery: SeatsAeroDiscovery) => void,
): Promise<SeatsAeroMcpResponse> {
  const headers = new Headers({ accept: "application/json, text/event-stream" });
  for (const [index, value] of [request.sessionId, request.protocolVersion].entries()) {
    if (value !== undefined) {
      if (!boundedHeader(value)) {
        return { status: 400 };
      }
      headers.set(requestHeaders[index]!, value);
    }
  }
  let operation: ReturnType<typeof readOperation>;
  if (request.method === "POST" && request.body) {
    try {
      operation = readOperation(request.body);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      return { status: 400 };
    }
    headers.set("content-type", "application/json");
  } else if (request.method !== "DELETE" || request.body) {
    return { status: 400 };
  }
  const deadline = AbortSignal.timeout(12_000);
  const signal = AbortSignal.any([turnSignal, deadline]);
  async function assertAdmitted() {
    await authority.revalidate();
    turnSignal.throwIfAborted();
    authority.assertCurrent();
  }
  const { resolveMcpOAuthAccessToken, recordMcpOAuthAuthorizationRequired } =
    await import("../../src/agents/mcp-oauth.js");
  const identity = resolveTravelOAuthIdentity();
  const started = performance.now();
  let credentialMs: number | null = null;
  let responseHeadersMs: number | null = null;
  let response: Response | undefined;
  function finish(result: SeatsAeroMcpResponse, reason?: SeatsAeroRelayFailure) {
    const details = {
      latencyMs: Math.round(performance.now() - started),
      credentialMs,
      responseHeadersMs,
      httpStatus: response?.status ?? null,
      ...(response?.status !== result.status && { relayStatus: result.status }),
      ...(reason && { reason }),
    };
    if (operation?.phase === "call") {
      onCall({ ...details, ...operation });
    } else if (operation) {
      onDiscovery?.({ ...details, ...operation });
    }
    return result;
  }
  await assertAdmitted();
  try {
    const credentialStarted = performance.now();
    const credential = await resolveMcpOAuthAccessToken({ identity, signal });
    credentialMs = Math.round(performance.now() - credentialStarted);
    await assertAdmitted();
    signal.throwIfAborted();
    if (!credential) {
      return finish({ status: 401 }, "authorization_required");
    }
    headers.set("authorization", `Bearer ${credential}`);
    const fetchStarted = performance.now();
    response = await fetch(seatsAeroEndpoint, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "error",
      credentials: "omit",
      signal,
    });
    responseHeadersMs = Math.round(performance.now() - fetchStarted);
    await assertAdmitted();
    signal.throwIfAborted();
    const authorizationRequired =
      response.status === 401 ||
      (response.status === 403 &&
        /\binsufficient_scope\b/u.test(response.headers.get("www-authenticate") ?? ""));
    if (authorizationRequired) {
      await recordMcpOAuthAuthorizationRequired({
        identity,
        rejectedAccessToken: credential,
        signal,
      });
      await assertAdmitted();
      signal.throwIfAborted();
    }
    if (!response.ok || !response.body) {
      return finish(
        { status: response.status },
        response.ok ? undefined : authorizationRequired ? "authorization_required" : "http_error",
      );
    }
    const upstream = response;
    const forwarded = responseHeaders.map((name) => {
      const value = upstream.headers.get(name);
      return value !== null && value.length <= maxHeaderLength && !value.includes(credential)
        ? value
        : undefined;
    });
    const [contentType, sessionId, protocolVersion] = forwarded;
    const body = await readResponseWithLimit(response, MEMBER_WORKER_CHUNK_BYTES, {
      signal,
      onOverflow: () => new SeatsAeroResponseOverflow(),
    });
    await assertAdmitted();
    signal.throwIfAborted();
    if (body.includes(credential)) {
      return finish({ status: 502 }, "unsafe_response");
    }
    return finish({
      status: response.status,
      contentType,
      sessionId,
      protocolVersion,
      ...(body.length > 0 && { data: body.toString("base64") }),
    });
  } catch (error) {
    await assertAdmitted();
    if (!(error instanceof Error)) {
      throw error;
    }
    return finish(
      { status: deadline.aborted ? 504 : 502 },
      deadline.aborted
        ? "timeout"
        : error instanceof SeatsAeroResponseOverflow
          ? "response_too_large"
          : credentialMs === null
            ? "credential_unavailable"
            : "transport_error",
    );
  } finally {
    await cancelUnreadResponseBody(response);
  }
}
