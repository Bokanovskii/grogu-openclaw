import type { Context, Model } from "@openclaw/llm-core";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { APIError } from "openai";
import { getAiTransportHost } from "../host.js";
import { parseRetryAfterErrorSeconds } from "../internal/retry-after.js";

const sparkyRefusalDescriptors = new Set([
  "concurrency_limit_exceeded",
  "insufficient_quota",
  "invalid_request_error",
  "overloaded_error",
  "rate_limit_error",
  "rate_limit_exceeded",
  "server_error",
  "upstream_error",
]);

function logProtectedSparkyRefusal(error: unknown, nowMs: number): void {
  if (!(error instanceof APIError) || error.status === undefined || error.status < 300) {
    return;
  }
  const retryAfter = parseRetryAfterErrorSeconds(error, nowMs);
  const shouldRetry = error.headers?.get("x-should-retry");
  const descriptor = (value: string | null | undefined) =>
    value == null ? null : sparkyRefusalDescriptors.has(value) ? value : "other";
  getAiTransportHost().logInfo(
    "sparky-refusal",
    JSON.stringify({
      status: error.status,
      retryAfterSeconds: retryAfter === Infinity ? "overflow" : (retryAfter ?? null),
      shouldRetry:
        shouldRetry === "true" || shouldRetry === "false" ? shouldRetry === "true" : null,
      errorCode: descriptor(error.code),
      errorType: descriptor(error.type),
    }),
  );
}

function admissionAbortReason(signal?: AbortSignal): Error {
  return signal?.reason == null
    ? new DOMException("Admission wait cancelled", "AbortError")
    : toErrorObject(signal.reason, "Admission wait cancelled");
}

function throwIfAdmissionAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw admissionAbortReason(signal);
  }
}

function waitForAdmission(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(admissionAbortReason(signal));
    }
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
    }
  });
}

function admissionRejected(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const status: unknown = Reflect.get(error, "status");
  const body: unknown = Reflect.get(error, "error");
  const message: unknown =
    body && typeof body === "object" ? Reflect.get(body, "message") : Reflect.get(error, "message");
  if (
    status !== 429 ||
    typeof message !== "string" ||
    !/concurrency limit|too many concurrent/i.test(message)
  ) {
    return false;
  }
  const headers: unknown = Reflect.get(error, "headers");
  if (headers instanceof Headers) {
    return headers.get("x-should-retry") !== "false";
  }
  return (
    !headers ||
    typeof headers !== "object" ||
    !Object.entries(headers).some(
      ([key, value]) => key.toLowerCase() === "x-should-retry" && value === "false",
    )
  );
}

/** Only a rejected admission may be replayed; accepted streams never enter this loop. */
export async function retrySparkyAdmission<T>(
  model: Pick<Model, "provider">,
  open: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<T> {
  const protectedRuntime = process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY === "1";
  if (model.provider !== "sparky" || (!protectedRuntime && !process.env.GROGU_PROFILE_FILE)) {
    return open();
  }
  const { signal, timeoutMs = 300_000, now = Date.now, sleep = waitForAdmission } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError("Invalid admission retry budget");
  }
  const retryDeadline = now() + (protectedRuntime ? Math.min(timeoutMs, 4_000) : timeoutMs);
  const maxRetries = protectedRuntime ? 2 : 19;
  const admissionWait = getAiTransportHost().withProviderAdmissionWait;
  for (let attempt = 0; ; attempt++) {
    throwIfAdmissionAborted(signal);
    try {
      return await open();
    } catch (error) {
      if (protectedRuntime) {
        logProtectedSparkyRefusal(error, now());
      }
      if (!admissionRejected(error) || attempt >= maxRetries) {
        throw error;
      }
      throwIfAdmissionAborted(signal);
      const retryAfterSeconds = parseRetryAfterErrorSeconds(error, now());
      const delayMs = protectedRuntime
        ? Math.max(
            (retryAfterSeconds ?? 0) * 1_000,
            500 * 2 ** attempt + Math.floor(Math.random() * 250),
          )
        : (retryAfterSeconds ?? 15) * 1_000;
      if (!Number.isFinite(delayMs) || delayMs >= retryDeadline - now()) {
        throw error;
      }
      await (admissionWait ? admissionWait(() => sleep(delayMs, signal)) : sleep(delayMs, signal));
      throwIfAdmissionAborted(signal);
      if (now() >= retryDeadline) {
        throw error;
      }
    }
  }
}

export class SparkyImageLimitError extends Error {
  readonly code = "invalid_request";
  constructor(count: number) {
    super(
      `Sparky accepts at most 2 images per request; this turn contains ${count}. Send at most two images together.`,
    );
    this.name = "SparkyImageLimitError";
  }
}

/** Project provider history without changing canonical transcript messages or parts. */
export function projectSparkyImageHistory(
  model: Pick<Model, "provider">,
  context: Context,
): Context {
  if (model.provider !== "sparky") {
    return context;
  }
  const imageCount = (message: Context["messages"][number]) =>
    Array.isArray(message.content)
      ? message.content.filter((part) => part.type === "image").length
      : 0;
  const total = context.messages.reduce((count, message) => count + imageCount(message), 0);
  if (total <= 2) {
    return context;
  }
  const currentStart = context.messages.findLastIndex((message) => message.role === "user");
  const currentUser = context.messages[currentStart];
  const currentCount = currentUser ? imageCount(currentUser) : 0;
  if (currentCount > 2) {
    throw new SparkyImageLimitError(currentCount);
  }
  let remaining = total - 2;
  const messages = context.messages.map((message, index) => {
    if (
      index === currentStart ||
      remaining === 0 ||
      message.role === "assistant" ||
      !Array.isArray(message.content)
    ) {
      return message;
    }
    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== "image" || remaining === 0) {
        return part;
      }
      remaining--;
      changed = true;
      return {
        type: "text" as const,
        text: "[earlier image omitted from this request: Sparky accepts at most 2 images; reattach it if its pixels are needed]",
      };
    });
    return changed ? { ...message, content } : message;
  });
  return { ...context, messages };
}
