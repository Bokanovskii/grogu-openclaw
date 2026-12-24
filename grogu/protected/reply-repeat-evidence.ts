import { isRecord } from "@openclaw/normalization-core/record-coerce";

const maxText = 64 * 1024;
const maxWords = 8;
export const maxReplyMessages = 128;

export function replyRepeatWords(text: string) {
  const words = text.slice(0, maxText).match(/[\p{L}\p{N}\p{M}_]+/gu) ?? [];
  let longest = 0;
  for (let at = 3; at + 3 <= words.length && longest < maxWords; at++) {
    for (
      let size = Math.max(3, longest + 1);
      size <= maxWords && size <= at && at + size <= words.length;
      size++
    ) {
      let offset = 0;
      while (offset < size && words[at - size + offset] === words[at + offset]) {
        offset++;
      }
      if (offset === size) {
        longest = size;
      }
    }
  }
  return longest;
}

export const repeatSeam = (repeatedWords: number) => ({
  repeatSeam: repeatedWords >= 3,
  repeatedWords,
});
export type ReplyRepeatEvidence = {
  provider?: ReturnType<typeof repeatSeam>;
  sdkFinal?: ReturnType<typeof repeatSeam> & { messagesJoined: number };
  saved?: ReturnType<typeof repeatSeam>;
};

const sparkyFinishReasons = [
  "stop",
  "length",
  "tool_calls",
  "function_call",
  "content_filter",
  "other",
] as const;
export const sparkyStreamProviderError = "upstream_stream_provider_error";
const sparkyTerminations = [
  "sdk_cancelled",
  "host_cancelled",
  "upstream_fetch_failed",
  "upstream_stream_disconnected",
  "upstream_stream_closed_without_finish",
  sparkyStreamProviderError,
] as const;
export const sparkyProviderErrorCodePattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const recentSparkyRequests = 16;
export type SparkyRequestOutcome = {
  openedMs?: number;
  sentMs?: number;
  headersMs?: number;
  closedMs?: number;
  httpStatus?: number;
  finishReason?: (typeof sparkyFinishReasons)[number];
  termination?: (typeof sparkyTerminations)[number];
  transportErrorCode?: string;
  providerErrorCode?: string;
  responseBytes?: number;
  promptTokens?: number;
  completionTokens?: number;
  requestedOutputTokens?: number;
  reasoningTokens?: number;
};
export type SparkyRequestOutcomes = { requests: SparkyRequestOutcome[]; truncated: boolean };

function tokenCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function readSparkyTransportErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^(?:UND_ERR_[A-Z_]{1,32}|E[A-Z0-9_]{2,39})$/u.test(value)
    ? value
    : undefined;
}

export function appendSparkyRequestOutcome(
  evidence: SparkyRequestOutcomes,
  outcome: SparkyRequestOutcome,
) {
  evidence.requests.push(outcome);
  const index = evidence.requests.length - recentSparkyRequests - 1;
  const aged = evidence.requests[index];
  if (aged && !aged.termination && !aged.transportErrorCode && aged.httpStatus === undefined) {
    evidence.requests.splice(index, 1);
    evidence.truncated = true;
  }
}

export function readSparkyRequestOutcomes(value: unknown): SparkyRequestOutcomes | undefined {
  if (!isRecord(value) || typeof value.truncated !== "boolean" || !Array.isArray(value.requests)) {
    return undefined;
  }
  const requests: SparkyRequestOutcome[] = [];
  for (const request of value.requests) {
    if (!isRecord(request)) {
      return undefined;
    }
    const finishReason = sparkyFinishReasons.find((reason) => reason === request.finishReason);
    const termination = sparkyTerminations.find((reason) => reason === request.termination);
    const transportErrorCode = readSparkyTransportErrorCode(request.transportErrorCode);
    const providerErrorCode = request.providerErrorCode;
    const httpStatus = tokenCount(request.httpStatus);
    requests.push({
      openedMs: tokenCount(request.openedMs),
      ...(request.sentMs !== undefined && { sentMs: tokenCount(request.sentMs) }),
      ...(request.headersMs !== undefined && { headersMs: tokenCount(request.headersMs) }),
      closedMs: tokenCount(request.closedMs),
      ...(httpStatus !== undefined &&
        ((httpStatus >= 400 && httpStatus <= 599) ||
          (termination === sparkyStreamProviderError && httpStatus >= 200 && httpStatus < 300)) && {
          httpStatus,
        }),
      finishReason,
      ...(termination && { termination, responseBytes: tokenCount(request.responseBytes) }),
      ...(transportErrorCode && { transportErrorCode }),
      ...(typeof providerErrorCode === "string" &&
        sparkyProviderErrorCodePattern.test(providerErrorCode) && { providerErrorCode }),
      promptTokens: tokenCount(request.promptTokens),
      completionTokens: tokenCount(request.completionTokens),
      ...(request.requestedOutputTokens !== undefined && {
        requestedOutputTokens: tokenCount(request.requestedOutputTokens),
      }),
      reasoningTokens: tokenCount(request.reasoningTokens),
    });
  }
  return { requests, truncated: value.truncated };
}

export function collectSdkReplyRepeats() {
  let raw = "";
  let count = 0;
  return {
    append(text: string) {
      count = Math.min(maxReplyMessages, count + 1);
      if (raw.length < maxText) {
        raw += `\n${text.slice(0, maxText - raw.length - 1)}`;
      }
    },
    finish(saved: string): Pick<ReplyRepeatEvidence, "sdkFinal" | "saved"> {
      return {
        ...(count && { sdkFinal: { ...repeatSeam(replyRepeatWords(raw)), messagesJoined: count } }),
        saved: repeatSeam(replyRepeatWords(saved)),
      };
    },
  };
}

export function readReplyRepeatEvidence(value: unknown): ReplyRepeatEvidence | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const read = (part: unknown) => {
    if (
      !isRecord(part) ||
      typeof part.repeatedWords !== "number" ||
      !Number.isInteger(part.repeatedWords) ||
      part.repeatedWords < 0 ||
      part.repeatedWords > maxWords ||
      part.repeatSeam !== part.repeatedWords >= 3
    ) {
      return undefined;
    }
    return repeatSeam(part.repeatedWords);
  };
  const provider = read(value.provider);
  const saved = read(value.saved);
  const final = read(value.sdkFinal);
  const count = isRecord(value.sdkFinal) ? value.sdkFinal.messagesJoined : undefined;
  const sdkFinal =
    final &&
    typeof count === "number" &&
    Number.isInteger(count) &&
    count >= 1 &&
    count <= maxReplyMessages
      ? { ...final, messagesJoined: count }
      : undefined;
  return provider || sdkFinal || saved ? { provider, sdkFinal, saved } : undefined;
}

export function observeSparkyReply(streaming: boolean) {
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let observed = false;
  let done = false;
  let skipLine = false;
  let eventOrdinary = true;
  let eventHasData = false;
  let eventData: string | undefined = "";
  let eventDataLines = 0;
  let providerError = false;
  const outcome: SparkyRequestOutcome = {};
  function parse(payload: string): unknown {
    try {
      return JSON.parse(payload);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      return undefined;
    }
  }
  function recordProviderError(parsed: unknown) {
    if (!isRecord(parsed) || !isRecord(parsed.error)) {
      return false;
    }
    providerError = true;
    const code = parsed.error.code;
    if (typeof code === "string" && sparkyProviderErrorCodePattern.test(code)) {
      outcome.providerErrorCode ??= code;
    }
    return true;
  }
  function record(payload: string, key: "delta" | "message") {
    const parsed = parse(payload);
    if (!isRecord(parsed) || recordProviderError(parsed)) {
      return false;
    }
    if (isRecord(parsed.usage)) {
      outcome.promptTokens = tokenCount(parsed.usage.prompt_tokens) ?? outcome.promptTokens;
      outcome.completionTokens =
        tokenCount(parsed.usage.completion_tokens) ?? outcome.completionTokens;
      if (isRecord(parsed.usage.completion_tokens_details)) {
        outcome.reasoningTokens =
          tokenCount(parsed.usage.completion_tokens_details.reasoning_tokens) ??
          outcome.reasoningTokens;
      }
    }
    const choice = (Array.isArray(parsed.choices) ? parsed.choices : []).find(
      (candidate: unknown) =>
        isRecord(candidate) && (candidate.index === 0 || candidate.index === undefined),
    );
    if (isRecord(choice) && typeof choice.finish_reason === "string" && choice.finish_reason) {
      outcome.finishReason =
        sparkyFinishReasons.find((reason) => reason === choice.finish_reason) ?? "other";
    }
    const part = isRecord(choice) ? choice[key] : undefined;
    if (isRecord(part) && typeof part.content === "string" && part.content) {
      observed = true;
      text += part.content.slice(0, maxText - text.length);
    }
    return (
      Array.isArray(parsed.choices) &&
      parsed.choices.length === 1 &&
      isRecord(choice) &&
      choice.index === 0 &&
      Object.keys(parsed).every((name) =>
        ["id", "object", "created", "model", "system_fingerprint", "choices", "usage"].includes(
          name,
        ),
      ) &&
      Object.keys(choice).every((name) =>
        ["index", "delta", "finish_reason", "logprobs"].includes(name),
      ) &&
      parsed.usage == null &&
      choice.finish_reason === null &&
      isRecord(part) &&
      Object.entries(part).every(
        ([name, value]) =>
          ["content", "reasoning", "reasoning_content", "role"].includes(name) &&
          (typeof value === "string" || value === null),
      )
    );
  }
  function line(value: string) {
    const body = value.endsWith("\r") ? value.slice(0, -1) : value;
    let ordinary = !skipLine && (body === "" || body.startsWith(":"));
    if (!skipLine && value.length <= maxText && value.startsWith("data:")) {
      const data = body.slice(5);
      eventDataLines++;
      if (eventData !== undefined) {
        eventData =
          eventData.length + data.length + 1 <= maxText ? `${eventData}\n${data}` : undefined;
      }
      if (data.trim() === "[DONE]") {
        done = true;
      } else {
        ordinary = record(data, "delta") && !eventHasData;
      }
      eventHasData = true;
    } else if (!skipLine && body.length <= maxText && body.trimStart().startsWith('{"error"')) {
      // A gateway may prepend a bare JSON error to an SSE error on the same line.
      const boundary = /\}\s*data:\s*(?=\{)/u.exec(body);
      if (boundary) {
        record(body.slice(0, boundary.index + 1), "delta");
        record(body.slice(boundary.index + boundary[0].length), "delta");
      } else {
        record(body, "delta");
      }
    }
    // A blank line can release data from an earlier chunk to an SSE consumer.
    ordinary &&= eventOrdinary && !body.includes("\r") && !body.includes("\uFFFD");
    if (!skipLine && body === "") {
      if (eventDataLines > 1 && eventData !== undefined) {
        recordProviderError(parse(eventData));
      }
      eventData = "";
      eventDataLines = 0;
      eventOrdinary = true;
      eventHasData = false;
    } else {
      eventOrdinary = ordinary;
      if (skipLine || body.length > maxText) {
        eventData = undefined;
      }
    }
    skipLine = false;
    return ordinary;
  }
  return {
    push(chunk: Uint8Array) {
      const next = decoder.decode(chunk, { stream: true });
      if (!streaming) {
        buffer += next.slice(0, maxText + 1 - buffer.length);
        return false;
      }
      let ordinary = true;
      const parts = next.split("\n");
      const tail = parts.pop() ?? "";
      for (const part of parts) {
        ordinary = line(buffer + part) && ordinary;
        buffer = "";
      }
      if (!skipLine) {
        buffer += tail;
        if (buffer.length > maxText) {
          skipLine = true;
          buffer = "";
        }
      }
      return ordinary && !skipLine && !buffer && !eventHasData && chunk.at(-1) === 10;
    },
    finish() {
      buffer += decoder.decode();
      if (streaming) {
        line(buffer);
        if (eventDataLines > 1 && eventData !== undefined) {
          recordProviderError(parse(eventData));
        }
      } else if (buffer.length <= maxText) {
        record(buffer, "message");
      }
      return {
        repeat: observed ? repeatSeam(replyRepeatWords(text)) : undefined,
        finished: done || outcome.finishReason !== undefined,
        providerError,
        outcome,
      };
    },
  };
}
