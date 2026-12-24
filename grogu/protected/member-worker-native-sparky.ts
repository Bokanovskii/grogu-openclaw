import { randomUUID } from "node:crypto";
import type { ProtectedChatModelFallbackStatus } from "@openclaw/gateway-protocol/protected";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Dispatcher } from "undici";
import { sleepWithAbort } from "../../packages/retry/src/index.js";
import { readResponseWithLimit } from "../../src/infra/http-body.js";
import { loadUndiciGlobalDispatcherDeps } from "../../src/infra/net/undici-runtime.js";
import { sparkyMaxRequestBytes } from "../member-runtime/copilot-native-sparky.mjs";
import { ProtectedError, publicError } from "./errors.js";
import type { ProtectedScriptBroker } from "./member-scripts.js";
import {
  decodeMemberWorkerChunk,
  isNativeToolNames,
  MEMBER_WORKER_CHUNK_BYTES,
  MemberWorkerFailure,
  MemberWorkerRetirementError,
  type NativeSessionFrame,
} from "./member-worker-contract.js";
import {
  observeSparkyReply,
  readSparkyTransportErrorCode,
  sparkyStreamProviderError,
  type ReplyRepeatEvidence,
  type SparkyRequestOutcome,
} from "./reply-repeat-evidence.js";

const maxResponseBytes = 4 * 1024 * 1024;
const sparkyOutageBudgetMs = 60_000;
const sparkyOutageRetryMs = 10_000;
export const sparkySdkClosed = Symbol("Sparky SDK request closed");
type ProviderFrame = Extract<NativeSessionFrame, { type: "sparkyResponse" }>;
type ObserveTools = (names: string[] | null) => void;

function createInferenceDispatcher(onRequestSent?: () => void) {
  return {
    dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
      if (onRequestSent) {
        const upstreamOnSent = handler.onRequestSent;
        handler.onRequestSent = () => {
          onRequestSent();
          upstreamOnSent?.call(handler);
        };
      }
      // Keep the configured dispatcher (including proxy routing), but let the turn own cancellation.
      return loadUndiciGlobalDispatcherDeps()
        .getGlobalDispatcher()
        .dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler);
    },
  };
}
const inferenceDispatcher = createInferenceDispatcher();

function parseSparkyRequest(body: string, model: string) {
  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  if (!isRecord(input) || input.model !== model || !Array.isArray(input.messages)) {
    throw new ProtectedError(400, "invalid_request", "Invalid native Sparky request.");
  }
  const messages: unknown[] = input.messages;
  return { input, messages };
}

export type NativeSparkyRoute = {
  baseUrl: string;
  model: string;
  resolveCredential(): Promise<string>;
  heartbeat?: true;
};

type HeartbeatEvidence = {
  httpStatus: number | null;
  reason:
    | "completed"
    | "http_error"
    | "invalid_completion"
    | "transport_error"
    | "credential_required";
  requestMs: number;
  cacheReadTokens?: number;
};
class OversizedHeartbeatResponse extends Error {}

// The worker builds the real request, but never sees the heartbeat reply or runs its tools.
class NativeSparkyHeartbeatResult extends Error {
  constructor(readonly evidence: HeartbeatEvidence) {
    super(evidence.reason);
  }
}

export function prepareNativeSparkyHeartbeat(
  route: NativeSparkyRoute,
  scripts: Pick<ProtectedScriptBroker, "openNativeCopilot">,
  assertCurrent: () => void,
) {
  const model = `sparky/${route.model}`;
  return async (
    lifetime: AbortSignal,
  ): Promise<ProtectedChatModelFallbackStatus["sparkyHealth"] | null> => {
    const started = performance.now();
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
    const authority = {
      signal,
      assertCurrent,
      async revalidate() {
        assertCurrent();
        signal.throwIfAborted();
      },
    };
    const sessionId = randomUUID();
    let phase = "sdk_session";
    const report = (fields: object) =>
      process.stderr.write(
        `${JSON.stringify({
          event: "protected.sparky-heartbeat",
          at: Date.now(),
          elapsedMs: Math.round(performance.now() - started),
          ...fields,
        })}\n`,
      );
    try {
      // A synthetic workspace gives the ordinary new-chat SDK builder no member data.
      const session = await scripts.openNativeCopilot(
        { ...authority, memberId: "sparky-heartbeat", sessionId },
        {
          type: "open",
          sessionId,
          model,
          github: null,
          sparky: { model: route.model },
          prepareSdk: true,
        },
        { ...route, heartbeat: true },
        undefined,
        randomUUID(),
      );
      try {
        if (!(await session.claim(authority, route.resolveCredential))) {
          await session.close();
          report({
            phase,
            reason: "worker_preempted",
            httpStatus: null,
            error: null,
          });
          return null;
        }
        phase = "provider_request";
        await session.send({
          authority,
          turn: { model, prompt: "Reply with OK.", tools: [] },
          onEvent() {},
          async onTool() {
            return { type: "retire" };
          },
        });
        throw new Error("The SDK did not send a Sparky heartbeat request.");
      } catch (error) {
        try {
          await session.close();
        } catch (settlementError) {
          if (!(error instanceof MemberWorkerRetirementError)) {
            throw new MemberWorkerRetirementError(error, settlementError);
          }
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof MemberWorkerRetirementError) {
        report({
          phase: "worker_cleanup",
          reason: "heartbeat_retirement_unconfirmed",
          httpStatus: null,
          error: publicError(error.cause).code,
        });
      }
      if (lifetime.aborted) {
        return null;
      }
      const result = error instanceof MemberWorkerRetirementError ? error.primary : error;
      if (result instanceof NativeSparkyHeartbeatResult) {
        const available = result.evidence.reason === "completed";
        report({
          phase,
          ...result.evidence,
          error: available ? null : result.evidence.reason,
        });
        if (available) {
          return "up";
        }
        const status = result.evidence.httpStatus;
        return result.evidence.reason === "credential_required" ||
          (status !== null && status >= 400 && status < 500 && status !== 429)
          ? "unknown"
          : "down";
      }
      const reason =
        error instanceof MemberWorkerFailure && error.reason === "capacity"
          ? "worker_capacity"
          : signal.aborted
            ? "timeout"
            : "heartbeat_unavailable";
      report({ phase, reason, httpStatus: null, error: publicError(error).code });
      return null;
    }
  };
}

type RequestAuthority = {
  assertCurrent(): void;
  revalidate(): Promise<void>;
};

function sparkyDestination(route: NativeSparkyRoute, path: string) {
  const destination = new URL(route.baseUrl);
  if (
    !/^[A-Za-z0-9._-]{1,128}$/u.test(route.model) ||
    destination.protocol !== "https:" ||
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash
  ) {
    throw new Error("Native Sparky inference requires a fixed model and HTTPS provider.");
  }
  destination.pathname = `${destination.pathname.replace(/\/$/u, "")}/${path}`;
  return destination;
}

async function readHeartbeatCompletion(response: Response, signal: AbortSignal) {
  if (!response.ok) {
    await response.body?.cancel();
    return { reason: "http_error" } as const;
  }
  try {
    const value: unknown = JSON.parse(
      (
        await readResponseWithLimit(response, 64 * 1024, {
          signal,
          onOverflow: () => new OversizedHeartbeatResponse(),
        })
      ).toString("utf8"),
    );
    const choice = isRecord(value) && Array.isArray(value.choices) ? value.choices[0] : null;
    const message = isRecord(choice) && isRecord(choice.message) ? choice.message : null;
    const usage = isRecord(value) && isRecord(value.usage) ? value.usage : null;
    const hasOutput =
      (typeof message?.content === "string" && message.content.trim().length > 0) ||
      (typeof usage?.completion_tokens === "number" && usage.completion_tokens > 0);
    if (
      !isRecord(choice) ||
      (choice.finish_reason !== "stop" && choice.finish_reason !== "length") ||
      message?.role !== "assistant" ||
      !hasOutput
    ) {
      return { reason: "invalid_completion" } as const;
    }
    const details = isRecord(usage?.prompt_tokens_details) ? usage.prompt_tokens_details : null;
    const cached = details?.cached_tokens;
    return {
      reason: "completed",
      ...(typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0
        ? { cacheReadTokens: cached }
        : {}),
    } as const;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof OversizedHeartbeatResponse)) {
      throw error;
    }
    return { reason: "invalid_completion" } as const;
  }
}

export function prepareNativeSparkyRelay(route: NativeSparkyRoute) {
  const { model, resolveCredential, heartbeat } = route;
  const destination = sparkyDestination(route, "chat/completions");

  return async function request(
    body: string,
    authority: RequestAuthority,
    signal: AbortSignal,
    observeTools?: ObserveTools,
    onDispatch?: (requestedOutputTokens: number | undefined) => void,
    onSent?: () => void,
  ) {
    const started = performance.now();
    const heartbeatResult = (evidence: Omit<HeartbeatEvidence, "requestMs">) =>
      new NativeSparkyHeartbeatResult({
        ...evidence,
        requestMs: Math.round(performance.now() - started),
      });
    const { input, messages } = parseSparkyRequest(body, model);
    signal.throwIfAborted();
    authority.assertCurrent();
    const credential = await resolveCredential();
    await authority.revalidate();
    signal.throwIfAborted();
    authority.assertCurrent();
    if (!credential) {
      if (heartbeat) {
        throw heartbeatResult({ reason: "credential_required", httpStatus: null });
      }
      throw new ProtectedError(401, "provider_credential_required", "Connect this provider first.");
    }
    const dispatcher = onSent ? createInferenceDispatcher(onSent) : inferenceDispatcher;
    const post = (payload: object, requestSignal: AbortSignal, accept: string) =>
      fetch(destination, {
        method: "POST",
        headers: {
          accept,
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
        },
        redirect: "error",
        body: JSON.stringify(payload),
        signal: requestSignal,
        ...(!heartbeat && { dispatcher }),
      });
    if (heartbeat) {
      if (
        !messages.some(
          (message) =>
            isRecord(message) && (message.role === "system" || message.role === "developer"),
        )
      ) {
        throw new ProtectedError(502, "invalid_request", "The SDK did not build a system prompt.");
      }
      // Preserve the SDK's messages and tools; only change generation controls.
      const heartbeatBody: Record<string, unknown> = {
        ...input,
        stream: false,
        tool_choice: "none",
        max_tokens: 64,
      };
      delete heartbeatBody.stream_options;
      delete heartbeatBody.max_completion_tokens;
      let httpStatus: number | null = null;
      let evidence: Awaited<ReturnType<typeof readHeartbeatCompletion>>;
      try {
        const response = await post(heartbeatBody, signal, "application/json");
        httpStatus = response.status;
        evidence = await readHeartbeatCompletion(response, signal);
      } catch (error) {
        if (!(error instanceof TypeError) && !signal.aborted) {
          throw error;
        }
        throw heartbeatResult({ reason: "transport_error", httpStatus });
      }
      throw heartbeatResult({ httpStatus, ...evidence });
    }
    try {
      if (observeTools) {
        const tools = "tools" in input ? input.tools : [];
        const names =
          Array.isArray(tools) && tools.length <= 96
            ? tools.map((tool: unknown) =>
                isRecord(tool) && tool.type === "function" && isRecord(tool.function)
                  ? tool.function.name
                  : undefined,
              )
            : null;
        observeTools(isNativeToolNames(names) ? names : null);
      }
      const budget = input.max_completion_tokens ?? input.max_tokens;
      onDispatch?.(
        typeof budget === "number" && Number.isSafeInteger(budget) && budget > 0
          ? budget
          : undefined,
      );
      const response = await post(
        input.stream === true
          ? {
              ...input,
              stream_options: {
                ...(isRecord(input.stream_options) ? input.stream_options : {}),
                include_usage: true,
              },
            }
          : input,
        signal,
        "text/event-stream, application/json",
      );
      return { response };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TypeError) {
        return {
          response: new Response(null, { status: 502 }),
          fetchFailure: error,
        };
      }
      throw error;
    }
  };
}

export async function* exchangeNativeSparkyResponse(
  relay: ReturnType<typeof prepareNativeSparkyRelay>,
  body: string,
  authority: RequestAuthority,
  signal: AbortSignal,
  turnId: string,
  requestId: string,
  observeTools?: ObserveTools,
  observeReply?: (facts: NonNullable<ReplyRepeatEvidence["provider"]>) => void,
  observeOutcome?: (
    outcome: SparkyRequestOutcome,
    openedAt: number,
    sentAt?: number,
    headersAt?: number,
  ) => void,
  retryOutage = false,
): AsyncGenerator<ProviderFrame & { ordinaryStreamData?: true; outageStatus?: number }> {
  const envelope = { type: "sparkyResponse", turnId, requestId } as const;
  let openedAt: number | undefined;
  let sentAt: number | undefined;
  let requestedOutputTokens: number | undefined;
  const cancelledBy = () =>
    signal.aborted
      ? signal.reason === sparkySdkClosed
        ? ("sdk_cancelled" as const)
        : ("host_cancelled" as const)
      : undefined;
  const outage = new AbortController();
  let outageTimer: ReturnType<typeof setTimeout> | undefined;
  let upstream: Awaited<ReturnType<typeof relay>>;
  const attempt = async () => {
    openedAt = sentAt = requestedOutputTokens = undefined;
    try {
      return await relay(
        body,
        authority,
        signal,
        observeTools,
        (budget) => {
          openedAt = performance.now();
          requestedOutputTokens = budget;
        },
        observeOutcome
          ? () => {
              sentAt ??= performance.now();
            }
          : undefined,
      );
    } catch (error) {
      if (openedAt !== undefined) {
        const termination = cancelledBy();
        observeOutcome?.(
          {
            ...(requestedOutputTokens !== undefined && { requestedOutputTokens }),
            ...(termination && { termination }),
          },
          openedAt,
          sentAt,
        );
      }
      throw error;
    }
  };
  try {
    upstream = await attempt();
    if (retryOutage) {
      const retrySignal = AbortSignal.any([signal, outage.signal]);
      while (upstream.response.status >= 500) {
        const { response, fetchFailure } = upstream;
        // Only known failures consume this budget. Do not time out an in-flight reply.
        outageTimer ??= setTimeout(() => outage.abort(), sparkyOutageBudgetMs);
        if (openedAt !== undefined) {
          const transportErrorCode = sparkyTransportErrorCode(fetchFailure);
          observeOutcome?.(
            {
              ...(requestedOutputTokens !== undefined && { requestedOutputTokens }),
              ...(fetchFailure
                ? { termination: "upstream_fetch_failed" as const }
                : { httpStatus: response.status }),
              ...(transportErrorCode && { transportErrorCode }),
            },
            openedAt,
            sentAt,
            fetchFailure ? undefined : performance.now(),
          );
        }
        await response.body?.cancel();
        // Probe 5xx recovery within the budget rather than giving the SDK a longer retry sleep.
        try {
          await sleepWithAbort(sparkyOutageRetryMs, retrySignal);
          retrySignal.throwIfAborted();
        } catch (error) {
          signal.throwIfAborted();
          if (!outage.signal.aborted) {
            throw error;
          }
          yield { ...envelope, phase: "disconnect", outageStatus: response.status };
          return;
        }
        upstream = await attempt();
      }
    }
  } finally {
    clearTimeout(outageTimer);
  }
  const { response, fetchFailure } = upstream;
  const headersAt = fetchFailure ? undefined : performance.now();
  const media = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
  const contentType = media === "text/event-stream" ? media : "application/json";
  const retryAfter = response.headers.get("retry-after");
  const usable = media === "text/event-stream" || media === "application/json";
  const reader =
    (response.ok && usable) || media === "application/json"
      ? response.body?.getReader()
      : undefined;
  const reply =
    reader && response.ok && (media === "text/event-stream" || observeReply || observeOutcome)
      ? observeSparkyReply(media === "text/event-stream")
      : undefined;
  let reachedEof = false;
  let disconnected = false;
  let readFailure: TypeError | undefined;
  let bytes = 0;
  try {
    let first: ReadableStreamReadResult<Uint8Array> | undefined;
    let status = response.ok && !usable ? 502 : response.status;
    if (reader && response.ok) {
      try {
        first = await reader.read();
        if (first.done) {
          status = 502;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof TypeError)) {
          throw error;
        }
        readFailure = error;
        status = 502;
      }
    }
    yield {
      ...envelope,
      phase: "status",
      status,
      contentType,
      ...(retryAfter !== null && /^[\x20-\x7e]{1,128}$/u.test(retryAfter) && { retryAfter }),
    };
    if (reader) {
      const readNext = async () => {
        try {
          return await reader.read();
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof TypeError) {
            // End the relayed response as a disconnect so the guest can continue the turn.
            disconnected = true;
            readFailure = error;
            return { done: true, value: undefined } as const;
          }
          throw error;
        }
      };
      for (let next = first ?? (await readNext()); !next.done; next = await readNext()) {
        const chunk = next.value;
        signal.throwIfAborted();
        bytes += chunk.byteLength;
        if (bytes > maxResponseBytes) {
          throw new MemberWorkerFailure("execution-failed");
        }
        const frames: { slice: Uint8Array; ordinary?: boolean }[] = [];
        for (let at = 0; at < chunk.byteLength; at += MEMBER_WORKER_CHUNK_BYTES) {
          const slice = chunk.subarray(at, at + MEMBER_WORKER_CHUNK_BYTES);
          frames.push({ slice, ordinary: reply?.push(slice) });
        }
        for (const { slice, ordinary } of frames) {
          yield {
            ...envelope,
            phase: "data",
            data: Buffer.from(slice).toString("base64"),
            ...(ordinary && { ordinaryStreamData: true }),
          };
        }
      }
      reachedEof = !disconnected && response.status === 200 && !signal.aborted;
    }
  } finally {
    const facts = reply?.finish();
    if (facts?.repeat) {
      observeReply?.(facts.repeat);
    }
    if (openedAt !== undefined) {
      const termination = fetchFailure
        ? "upstream_fetch_failed"
        : response.ok && contentType === "text/event-stream" && facts?.providerError
          ? sparkyStreamProviderError
          : readFailure
            ? "upstream_stream_disconnected"
            : reachedEof && contentType === "text/event-stream" && facts && !facts.finished
              ? "upstream_stream_closed_without_finish"
              : cancelledBy();
      const transportErrorCode = sparkyTransportErrorCode(fetchFailure ?? readFailure);
      observeOutcome?.(
        {
          ...facts?.outcome,
          ...(requestedOutputTokens !== undefined && { requestedOutputTokens }),
          ...(!fetchFailure &&
            (response.status >= 400 || termination === sparkyStreamProviderError) && {
              httpStatus: response.status,
            }),
          ...(termination && {
            termination,
            ...(headersAt !== undefined && { responseBytes: bytes }),
          }),
          ...(transportErrorCode && { transportErrorCode }),
        },
        openedAt,
        sentAt,
        headersAt,
      );
    }
    if (reader) {
      // An errored read already released the upstream transport.
      try {
        await reader.cancel().catch((error: unknown) => {
          if (!signal.aborted && !(error instanceof TypeError)) {
            throw error;
          }
        });
      } finally {
        reader.releaseLock();
      }
    } else if (!response.bodyUsed) {
      await response.body?.cancel().catch((error: unknown) => {
        if (
          !signal.aborted ||
          (error !== signal.reason &&
            !(error instanceof DOMException && error.name === "AbortError"))
        ) {
          throw error;
        }
      });
    }
  }
  yield { ...envelope, phase: disconnected ? "disconnect" : "end" };
}

function sparkyTransportErrorCode(error: unknown) {
  return collectNestedErrorCandidates(error)
    .map((candidate) => readSparkyTransportErrorCode(extractErrorCode(candidate)))
    .find((code) => code !== undefined);
}

export function appendNativeSparkyRequest(
  batch: { chunks: Uint8Array[]; bytes: number },
  data: string,
) {
  const chunk = decodeMemberWorkerChunk(data, MEMBER_WORKER_CHUNK_BYTES);
  if (!chunk.length || batch.bytes + chunk.length > sparkyMaxRequestBytes) {
    throw new MemberWorkerFailure("invalid-request");
  }
  batch.bytes += chunk.length;
  batch.chunks.push(chunk);
}
