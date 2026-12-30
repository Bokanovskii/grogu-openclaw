import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { cancelUnreadResponseBody } from "../../src/infra/http-response-body.js";
import travel from "../member-runtime/travel/.plugin/plugin.json" with { type: "json" };
import { createMcpDiscoveryCache, type McpDiscoveryRequest } from "./mcp-discovery-cache.js";
import { MEMBER_WORKER_CHUNK_BYTES, type SeatsResponsePhase } from "./member-worker-contract.js";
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

export type SeatsAeroBudget = { stateDir: string; automation: boolean };

type SeatsAeroAuthority = {
  revalidate(): Promise<void>;
  assertCurrent(): void;
};

const seatsDiscovery = createMcpDiscoveryCache();

export function openSeatsAeroDiscovery(memberId: string) {
  const identity = resolveTravelOAuthIdentity();
  return seatsDiscovery.open(
    JSON.stringify([memberId, identity.storeKey, seatsAeroEndpoint, travel.version]),
  );
}

export async function refreshSeatsAeroDiscovery(
  discovery: ReturnType<typeof openSeatsAeroDiscovery>,
  authority: SeatsAeroAuthority,
  signal: AbortSignal,
) {
  if (!discovery.needsRefresh) {
    return;
  }
  const { resolveMcpOAuthAccessToken } = await import("../../src/agents/mcp-oauth.js");
  await authority.revalidate();
  signal.throwIfAborted();
  authority.assertCurrent();
  const credential = await resolveMcpOAuthAccessToken({
    identity: resolveTravelOAuthIdentity(),
    signal,
  });
  if (credential) {
    await discovery.refresh(`Bearer ${credential}`, async (body, headers, method = "POST") => {
      await authority.revalidate();
      signal.throwIfAborted();
      authority.assertCurrent();
      return await fetch(seatsAeroEndpoint, {
        ...(method === "POST" ? { method: "POST", body } : { method: "DELETE" }),
        headers,
        redirect: "error",
        credentials: "omit",
        signal,
      });
    });
  }
}

export type SeatsAeroCall = {
  tool: string;
  phase: "call";
  latencyMs: number;
  credentialMs: number | null;
  responseHeadersMs: number | null;
  responseBytes: number;
  inlineBytes?: number;
  httpStatus: number | null;
  relayStatus?: number;
  reason?: SeatsAeroRelayFailure;
  upstreamError?: { code?: number; summary: string };
  findDealsUsesSample?: boolean;
  rateLimitWaitMs?: number;
  rateLimitRetries?: number;
  quotaRemaining?: number;
  quotaUsed?: number;
  quotaCounterUnavailable?: true;
  quotaResetAt?: string;
};

type SeatsAeroRelayFailure =
  | "authorization_required"
  | "insufficient_scope"
  | "credential_unavailable"
  | "http_error"
  | "daily_quota_exhausted"
  | "daily_quota_reserved"
  | "quota_counter_unavailable"
  | "mcp_tool_error"
  | "unsafe_response"
  | "transport_error"
  | "timeout";

export type SeatsAeroDiscovery = Omit<SeatsAeroCall, "tool" | "phase"> & {
  phase: "connect" | "list";
};

export type SeatsAeroFlightProof = { body: string; contentType?: string };

class UnsafeSeatsAeroResponse extends Error {}

function quotaRemaining(response: Response) {
  const value = response.headers.get("x-ratelimit-remaining")?.trim();
  return value && /^\d+$/u.test(value) ? Number(value) : undefined;
}

// Seats.aero's real limit is a daily allowance that resets at midnight UTC.
function nextUtcMidnight(now: number) {
  const reset = new Date(now);
  reset.setUTCHours(24, 0, 0, 0);
  return reset;
}

function retryAfterMs(response: Response, now: number) {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) {
    return 1_000;
  }
  if (/^\d+$/u.test(value)) {
    return Number(value) * 1_000;
  }
  const at = Date.parse(value);
  return Number.isNaN(at) ? 1_000 : Math.max(0, at - now);
}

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

function* seatsRpcMessages(body: Buffer, contentType: string | undefined) {
  const text = body.toString("utf8");
  const payloads = contentType?.startsWith("text/event-stream")
    ? text
        .split(/\r?\n\r?\n/u)
        .map((event) =>
          event
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n"),
        )
        .filter(Boolean)
    : [text];
  for (const payload of payloads) {
    let message: unknown;
    try {
      message = JSON.parse(payload);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      continue;
    }
    if (isRecord(message)) {
      yield message;
    }
  }
}

function summarizeFareError(messages: Record<string, unknown>[]) {
  for (const message of messages) {
    if (message.jsonrpc !== "2.0" || !("id" in message)) {
      continue;
    }

    if (isRecord(message.error)) {
      const { code } = message.error;
      return {
        ...(typeof code === "number" &&
          Number.isInteger(code) &&
          code >= -32768 &&
          code <= -32000 && { code }),
        summary:
          code === -32602
            ? "MCP invalid parameters"
            : code === -32603
              ? "MCP internal error"
              : "MCP JSON-RPC error",
      };
    }
    if (isRecord(message.result) && message.result.isError === true) {
      return { summary: "MCP tool reported an error" };
    }
  }
  return undefined;
}

function reportsDailyQuotaExhaustion(messages: Record<string, unknown>[]) {
  return messages.some(
    ({ jsonrpc, id, result }) =>
      jsonrpc === "2.0" &&
      id !== undefined &&
      isRecord(result) &&
      result.isError === true &&
      Array.isArray(result.content) &&
      result.content.some((entry: unknown) => {
        if (!isRecord(entry) || entry.type !== "text" || typeof entry.text !== "string") {
          return false;
        }
        const text = entry.text.slice(0, 512);
        return (
          /\bdaily (?:(?:request|api|rate|usage|call) )?(?:quota|limit|allowance)\b/iu.test(text) &&
          /\b(?:exceed(?:ed)?|reached|exhausted|used up|no remaining|limit hit)\b/iu.test(text)
        );
      }),
  );
}

function findDealsUsesSample(body: Buffer, contentType: string | undefined, list: boolean) {
  for (const message of seatsRpcMessages(body, contentType)) {
    if (!isRecord(message.result)) {
      continue;
    }
    if (!list) {
      return /\bsample\b/iu.test(JSON.stringify(message.result));
    }
    const tool =
      Array.isArray(message.result.tools) &&
      message.result.tools.find((entry) => isRecord(entry) && entry.name === "find_deals");
    if (isRecord(tool) && typeof tool.description === "string") {
      return /\bsample\b/iu.test(tool.description);
    }
  }
  return undefined;
}

// The pinned SDK spills results at 20 KiB. Leave headroom for its tool framing.
const maxInlineFareBytes = 18 * 1024;

function discardFareDetails() {
  let quoted = false;
  let escaped = false;
  let token = "";
  let previous = "";
  let property = "";
  let omittedDepth = 0;
  return (chunk: string) => {
    let output = "";
    for (const character of chunk) {
      if (omittedDepth > 0) {
        if (quoted) {
          if (escaped) {
            escaped = false;
          } else if (character === "\\") {
            escaped = true;
          } else if (character === '"') {
            quoted = false;
          }
        } else if (character === '"') {
          quoted = true;
        } else if (character === "[" || character === "{") {
          omittedDepth++;
        } else if (character === "]" || character === "}") {
          omittedDepth--;
        }
        continue;
      }
      if (quoted) {
        output += character;
        if (escaped) {
          escaped = false;
          token = "!";
        } else if (character === "\\") {
          escaped = true;
          token = "!";
        } else if (character === '"') {
          quoted = false;
          previous = token;
        } else if (token.length < 24) {
          token += character;
        }
        continue;
      }
      if (/\s/u.test(character)) {
        output += character;
        continue;
      }
      if (
        (property === "amenities" && character === "[") ||
        (property === "operating_carriers" && character === "{")
      ) {
        output += character === "[" ? "[]" : "{}";
        omittedDepth = 1;
      } else {
        output += character;
      }
      property = character === ":" ? previous : "";
      previous = "";
      if (character === '"') {
        quoted = true;
        token = "";
      }
    }
    return output;
  };
}

function readFarePage(value: unknown) {
  const page = Array.isArray(value) ? { results: value } : value;
  if (!isRecord(page)) {
    return undefined;
  }
  for (const key of ["flights", "deals", "results", "data"]) {
    const rows: unknown = page[key];
    if (Array.isArray(rows)) {
      return { page, key, rows };
    }
  }
  return undefined;
}

function inlineFareResponse(
  body: Buffer<ArrayBuffer>,
  contentType: string | undefined,
  upstreamBytes: number,
  messages: Record<string, unknown>[],
) {
  const fitsInline = upstreamBytes <= maxInlineFareBytes;
  const message = messages.find((entry) => "id" in entry && isRecord(entry.result));
  if (!message || !isRecord(message.result)) {
    if (fitsInline) {
      return body;
    }
    throw new UnsafeSeatsAeroResponse();
  }
  const { result } = message;
  let farePage = readFarePage(result.structuredContent);
  if (!farePage && Array.isArray(result.content)) {
    for (const entry of result.content) {
      if (!isRecord(entry) || entry.type !== "text" || typeof entry.text !== "string") {
        continue;
      }
      try {
        farePage = readFarePage(JSON.parse(entry.text));
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
      }
      if (farePage) {
        break;
      }
    }
  }
  const encode = (text: string, isError: boolean, guidance?: string) => {
    const value = JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text }, ...(guidance ? [{ type: "text", text: guidance }] : [])],
        ...(isError && { isError: true }),
      },
    });
    return Buffer.from(contentType?.startsWith("text/event-stream") ? `data: ${value}\n\n` : value);
  };
  if (!farePage || result.isError === true) {
    if (fitsInline) {
      return body;
    }
  } else {
    const { page: data, key: rowsKey, rows } = farePage;
    // Keep the provider's ranking and exact fare fields. Omit detailed aircraft amenities.
    const compactRows = rows.map((row: unknown) => {
      if (!isRecord(row)) {
        return row;
      }
      const { amenities: _amenities, ...fare } = row;
      return fare;
    });
    const { operating_carriers: _carrierNames, ...page } = data;
    let lower = Math.min(compactRows.length, 1);
    let upper = compactRows.length;
    let best: Buffer<ArrayBuffer> | undefined;
    while (lower <= upper) {
      const count = Math.floor((lower + upper) / 2);
      const compact = encode(
        JSON.stringify({
          ...page,
          [rowsKey]: compactRows.slice(0, count),
          ...(count < rows.length && { inline_omitted: rows.length - count }),
        }),
        false,
        "Fares are in provider order; missing seat counts are unpublished.",
      );
      if (compact.length <= maxInlineFareBytes) {
        best = compact;
        lower = count + 1;
      } else {
        upper = count - 1;
      }
    }
    if (best) {
      return best;
    }
  }
  return encode(
    "Seats.aero returned a result too large to show inline. Narrow the search and retry.",
    true,
  );
}

export async function* relaySeatsAeroMcp(
  request: SeatsAeroMcpRequest,
  authority: SeatsAeroAuthority,
  turnSignal: AbortSignal,
  onCall: (call: SeatsAeroCall) => void,
  onDiscovery?: (discovery: SeatsAeroDiscovery) => void,
  onFlightProof?: (result: SeatsAeroFlightProof) => void,
  budget?: SeatsAeroBudget,
  discovery?: ReturnType<typeof openSeatsAeroDiscovery>,
): AsyncGenerator<SeatsResponsePhase, void> {
  const headers = new Headers({ accept: "application/json, text/event-stream" });
  for (const [index, value] of [request.sessionId, request.protocolVersion].entries()) {
    if (value !== undefined) {
      if (!boundedHeader(value)) {
        yield { phase: "status", status: 400 };
        yield { phase: "end" };
        return;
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
      yield { phase: "status", status: 400 };
      yield { phase: "end" };
      return;
    }
    headers.set("content-type", "application/json");
  } else if (request.method !== "DELETE" || request.body) {
    yield { phase: "status", status: 400 };
    yield { phase: "end" };
    return;
  }
  let deadline = AbortSignal.timeout(12_000);
  let signal = AbortSignal.any([turnSignal, deadline]);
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
  let responseBytes = 0;
  let inlineBytes: number | undefined;
  let upstreamError: SeatsAeroCall["upstreamError"];
  let response: Response | undefined;
  let sentStatus: number | undefined;
  let rateLimitWaitMs = 0;
  let rateLimitRetries = 0;
  let remaining: number | undefined;
  let quotaUsed: number | undefined;
  let quotaCounterUnavailable: true | undefined;
  let quotaResetAt: string | undefined;
  let reported = false;
  function finish(reason?: SeatsAeroRelayFailure, usesSample?: boolean) {
    reported = true;
    const details = {
      latencyMs: Math.round(performance.now() - started),
      credentialMs,
      responseHeadersMs,
      responseBytes,
      ...(inlineBytes !== undefined && { inlineBytes }),
      httpStatus: response?.status ?? null,
      ...(sentStatus !== undefined &&
        response?.status !== sentStatus && { relayStatus: sentStatus }),
      ...(reason && { reason }),
      ...(upstreamError && { upstreamError }),
      ...(usesSample !== undefined && { findDealsUsesSample: usesSample }),
      ...(rateLimitRetries > 0 && { rateLimitWaitMs, rateLimitRetries }),
      ...(remaining !== undefined && { quotaRemaining: remaining }),
      ...(quotaUsed !== undefined && { quotaUsed }),
      ...(quotaCounterUnavailable && { quotaCounterUnavailable }),
      ...(quotaResetAt && { quotaResetAt }),
    };
    if (operation?.phase === "call") {
      onCall({ ...details, ...operation });
    } else if (operation) {
      onDiscovery?.({ ...details, ...operation });
    }
  }
  const fareCall =
    operation?.phase === "call" &&
    (operation.tool === "get_flights" || operation.tool === "find_deals");
  async function recordQuota(now: number, exhausted?: true) {
    if (!budget || operation?.phase !== "call") {
      return undefined;
    }
    try {
      const { admitSeatsAeroUsage } = await import("./seats-aero-usage.js");
      const decision = await admitSeatsAeroUsage(
        budget.stateDir,
        { now, automation: budget.automation, exhausted },
        { signal, assertCurrent: () => authority.assertCurrent() },
      );
      quotaUsed = decision.used;
      return decision.reason;
    } catch {
      await assertAdmitted();
      signal.throwIfAborted();
      quotaCounterUnavailable = true;
      return budget.automation ? ("quota_counter_unavailable" as const) : undefined;
    }
  }
  function* quotaReply(
    reason: "daily_quota_exhausted" | "daily_quota_reserved" | "quota_counter_unavailable",
    now: number,
  ): Generator<SeatsResponsePhase> {
    quotaResetAt = nextUtcMidnight(now).toISOString();
    sentStatus = reason === "quota_counter_unavailable" ? 503 : 429;
    const explanation =
      reason === "daily_quota_reserved"
        ? `The remaining Seats.aero requests are reserved for chats. The allowance resets at ${quotaResetAt}.`
        : reason === "daily_quota_exhausted"
          ? `Seats.aero's daily request allowance is used up until ${quotaResetAt}.`
          : "The Seats.aero allowance could not be checked. No search was sent.";
    finish(reason);
    yield { phase: "status", status: sentStatus, contentType: "text/plain; charset=utf-8" };
    yield {
      phase: "data",
      data: Buffer.from(`${explanation} Answer with the results already found.`).toString("base64"),
    };
    yield { phase: "end" };
  }
  await assertAdmitted();
  try {
    if (operation?.phase === "call" && operation.tool === "list_booked_trips") {
      sentStatus = 403;
      finish("insufficient_scope");
      yield { phase: "status", status: sentStatus, contentType: "text/plain; charset=utf-8" };
      yield {
        phase: "data",
        data: Buffer.from(
          "Alcove's shared Seats.aero connection does not grant access to booked trips.",
        ).toString("base64"),
      };
      yield { phase: "end" };
      return;
    }
    const credentialStarted = performance.now();
    let credential = await resolveMcpOAuthAccessToken({ identity, signal });
    credentialMs = Math.round(performance.now() - credentialStarted);
    await assertAdmitted();
    signal.throwIfAborted();
    if (!credential) {
      discovery?.invalidate();
      sentStatus = 401;
      finish("authorization_required");
      yield { phase: "status", status: sentStatus };
      yield { phase: "end" };
      return;
    }
    headers.set("authorization", `Bearer ${credential}`);
    let quotaDayAt = 0;
    for (;;) {
      quotaDayAt = Date.now();
      const refusal = await recordQuota(quotaDayAt);
      await assertAdmitted();
      signal.throwIfAborted();
      if (refusal) {
        yield* quotaReply(refusal, quotaDayAt);
        return;
      }
      if (Date.now() >= nextUtcMidnight(quotaDayAt).getTime()) {
        continue;
      }
      const fetchStarted = performance.now();
      const send: McpDiscoveryRequest = async (body, upstreamHeaders, method = "POST") => {
        await assertAdmitted();
        signal.throwIfAborted();
        return await fetch(seatsAeroEndpoint, {
          ...(method === "POST" ? { method: "POST", body } : { method: "DELETE" }),
          headers: upstreamHeaders,
          redirect: "error",
          credentials: "omit",
          signal,
        });
      };
      response = discovery
        ? await discovery.request(request.body, headers, send)
        : await send(request.body, headers, request.method);
      responseHeadersMs = Math.round(performance.now() - fetchStarted);
      await assertAdmitted();
      signal.throwIfAborted();
      remaining = quotaRemaining(response);
      if (response.status !== 429) {
        break;
      }
      const now = Date.now();
      const reset = nextUtcMidnight(now);
      const waitMs = retryAfterMs(response, now);
      if (remaining === 0 || now + waitMs >= reset.getTime()) {
        if (remaining === 0) {
          await recordQuota(quotaDayAt, true);
        }
        await assertAdmitted();
        signal.throwIfAborted();
        yield* quotaReply("daily_quota_exhausted", quotaDayAt);
        return;
      }
      // A short upstream throttle is pacing, not a failure: wait it out and ask again.
      await cancelUnreadResponseBody(response);
      response = undefined;
      const waitStarted = performance.now();
      await delay(waitMs, undefined, { signal: turnSignal });
      rateLimitWaitMs += Math.round(performance.now() - waitStarted);
      rateLimitRetries += 1;
      await assertAdmitted();
      deadline = AbortSignal.timeout(12_000);
      signal = AbortSignal.any([turnSignal, deadline]);
      // The wait can outlive the token's expiry margin; refresh before asking again.
      const refreshed = await resolveMcpOAuthAccessToken({ identity, signal });
      await assertAdmitted();
      signal.throwIfAborted();
      if (!refreshed) {
        sentStatus = 401;
        finish("authorization_required");
        yield { phase: "status", status: sentStatus };
        yield { phase: "end" };
        return;
      }
      credential = refreshed;
      headers.set("authorization", `Bearer ${credential}`);
    }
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
      sentStatus = response.status;
      finish(
        response.ok ? undefined : authorizationRequired ? "authorization_required" : "http_error",
      );
      yield { phase: "status", status: sentStatus };
      yield { phase: "end" };
      return;
    }
    const upstream = response;
    const forwarded = responseHeaders.map((name) => {
      const value = upstream.headers.get(name);
      return value !== null &&
        Buffer.byteLength(value) <= maxHeaderLength &&
        !value.includes(credential)
        ? value
        : undefined;
    });
    const [contentType, sessionId, protocolVersion] = forwarded;
    const statusFrame = {
      phase: "status",
      status: response.status,
      contentType,
      sessionId,
      protocolVersion,
    } as const;
    const secret = Buffer.from(credential);
    const flightProof = operation?.phase === "call" && operation.tool === "get_flights";
    const inlineFare = response.status === 200 && fareCall;
    const listingTools = operation?.phase === "list";
    const vocabularyProof =
      listingTools || (operation?.phase === "call" && operation.tool === "find_deals");
    let proofParts: Buffer[] | undefined =
      response.status === 200 && onFlightProof && (flightProof || vocabularyProof) ? [] : undefined;
    const fareEnvelope = inlineFare
      ? { decoder: new TextDecoder(), discard: discardFareDetails(), parts: [] as string[] }
      : undefined;
    let tail = Buffer.alloc(0);
    const reader = response.body.getReader();
    const cancellation = addAbortListener(signal, () => {
      void reader.cancel().catch(() => undefined);
    });
    try {
      for (;;) {
        signal.throwIfAborted();
        const next = await reader.read();
        signal.throwIfAborted();
        if (next.done) {
          break;
        }
        const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
        responseBytes += chunk.length;
        if (fareEnvelope) {
          fareEnvelope.parts.push(
            fareEnvelope.discard(fareEnvelope.decoder.decode(chunk, { stream: true })),
          );
        }
        if (proofParts) {
          if (responseBytes <= 256 * 1024) {
            proofParts.push(Buffer.from(chunk));
          } else {
            proofParts = undefined;
          }
        }
        for (let at = 0; at < chunk.length; at += MEMBER_WORKER_CHUNK_BYTES) {
          const part = chunk.subarray(at, at + MEMBER_WORKER_CHUNK_BYTES);
          const candidate = tail.length ? Buffer.concat([tail, part]) : part;
          if (candidate.includes(secret)) {
            throw new UnsafeSeatsAeroResponse();
          }
          // Retain only the bytes that could start a credential spanning the next slice.
          const safeBytes = Math.max(0, candidate.length - secret.length + 1);
          tail = Buffer.from(candidate.subarray(safeBytes));
          if (safeBytes > 0 && !inlineFare) {
            if (sentStatus === undefined) {
              await assertAdmitted();
              signal.throwIfAborted();
              sentStatus = response.status;
              yield statusFrame;
            }
            signal.throwIfAborted();
            yield { phase: "data", data: candidate.subarray(0, safeBytes).toString("base64") };
          }
          signal.throwIfAborted();
        }
      }
      await assertAdmitted();
      signal.throwIfAborted();
      if (fareEnvelope) {
        fareEnvelope.parts.push(fareEnvelope.discard(fareEnvelope.decoder.decode()));
        const body = Buffer.from(fareEnvelope.parts.join(""));
        const messages = [...seatsRpcMessages(body, contentType)];
        upstreamError = summarizeFareError(messages);
        if (reportsDailyQuotaExhaustion(messages)) {
          await recordQuota(quotaDayAt, true);
          await assertAdmitted();
          signal.throwIfAborted();
          yield* quotaReply("daily_quota_exhausted", quotaDayAt);
          return;
        }
        tail = inlineFareResponse(body, contentType, responseBytes, messages);
        if (tail.includes(secret)) {
          throw new UnsafeSeatsAeroResponse();
        }
      }
      if (sentStatus === undefined) {
        sentStatus = response.status;
        yield statusFrame;
      }
      for (let at = 0; at < tail.length; at += MEMBER_WORKER_CHUNK_BYTES) {
        signal.throwIfAborted();
        yield {
          phase: "data",
          data: tail.subarray(at, at + MEMBER_WORKER_CHUNK_BYTES).toString("base64"),
        };
      }
      signal.throwIfAborted();
    } finally {
      cancellation[Symbol.dispose]();
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    if (fareEnvelope) {
      inlineBytes = tail.length;
    }
    const proof = proofParts && responseBytes > 0 && Buffer.concat(proofParts, responseBytes);
    finish(
      upstreamError?.summary === "MCP tool reported an error" ? "mcp_tool_error" : undefined,
      proof && onFlightProof && vocabularyProof
        ? findDealsUsesSample(proof, contentType, listingTools)
        : undefined,
    );
    if (proof && proof.length <= 256 * 1024 && flightProof) {
      onFlightProof?.({
        body: proof.toString("base64"),
        contentType,
      });
    }
  } catch (error) {
    await assertAdmitted();
    if (reported || !(error instanceof Error)) {
      throw error;
    }
    const reason = deadline.aborted
      ? "timeout"
      : error instanceof UnsafeSeatsAeroResponse
        ? "unsafe_response"
        : credentialMs === null
          ? "credential_unavailable"
          : "transport_error";
    if (sentStatus !== undefined) {
      finish(reason);
      yield { phase: "error" };
      return;
    }
    sentStatus = deadline.aborted ? 504 : 502;
    finish(reason);
    yield { phase: "status", status: sentStatus };
  } finally {
    await cancelUnreadResponseBody(response);
    if (!reported) {
      finish(deadline.aborted ? "timeout" : "transport_error");
    }
  }
  yield { phase: "end" };
}
