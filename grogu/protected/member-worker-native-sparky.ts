import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { ProtectedError } from "./errors.js";
import {
  decodeMemberWorkerChunk,
  isNativeToolNames,
  MEMBER_WORKER_CHUNK_BYTES,
  MemberWorkerFailure,
  type NativeSessionFrame,
} from "./member-worker-contract.js";

const maxRequestBytes = 4 * 1024 * 1024;
const maxResponseBytes = 4 * 1024 * 1024;
type ProviderFrame = Extract<NativeSessionFrame, { type: "sparkyResponse" }>;
type ObserveTools = (names: string[] | null) => void;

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
  return { input, messages: input.messages, wireBody: JSON.stringify(input) };
}

export function measureNativeSparkyCompactionRequest(
  body: string,
  model: { id: string; contextWindow: number; maxTokens: number },
) {
  const { input, messages, wireBody } = parseSparkyRequest(body, model.id);
  const allowsText = (content: unknown) =>
    typeof content === "string" ||
    (Array.isArray(content) &&
      content.every(
        (part: unknown) =>
          isRecord(part) &&
          part.type === "text" &&
          typeof part.text === "string" &&
          Object.keys(part).length === 2,
      ));
  if (
    Object.keys(input).some(
      (key) =>
        !["model", "messages", "stream", "tools", "max_tokens", "max_completion_tokens"].includes(
          key,
        ),
    ) ||
    (input.stream !== undefined && input.stream !== false) ||
    (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.length !== 0)) ||
    messages.length === 0 ||
    messages.some(
      (message: unknown) =>
        !isRecord(message) ||
        !["system", "user", "assistant"].some((role) => message.role === role) ||
        !allowsText(message.content) ||
        Object.keys(message).length !== 2,
    )
  ) {
    throw new ProtectedError(
      409,
      "journal_compaction_shape",
      "The SDK compaction request is not a text-only request.",
    );
  }
  let outputTokensReserved = model.maxTokens;
  for (const limit of [input.max_tokens, input.max_completion_tokens]) {
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
        throw new ProtectedError(
          409,
          "journal_compaction_shape",
          "The SDK compaction request has an invalid output limit.",
        );
      }
      outputTokensReserved = Math.max(outputTokensReserved, limit);
    }
  }
  const requestBytes = Buffer.byteLength(wireBody);
  // Qwen's byte-level vocabulary cannot use more ordinary tokens than the UTF-8 bytes.
  // Charge the entire JSON plus separate headroom for server-added chat-template tokens.
  const inputTokenUpperBound = requestBytes + 64 * messages.length + 4096;
  return {
    requestBytes,
    inputTokenUpperBound,
    outputTokensReserved,
    contextWindow: model.contextWindow,
    fits:
      requestBytes <= maxRequestBytes &&
      inputTokenUpperBound + outputTokensReserved <= model.contextWindow,
  };
}

export class NativeSparkyIdleTimeout extends Error {
  constructor() {
    super("The Sparky response stopped making progress.");
  }
}

export class NativeSparkyCompactionFailure extends ProtectedError {
  constructor(status: number) {
    super(
      status,
      "journal_compaction_provider_failed",
      `Sparky compaction returned HTTP ${status}.`,
    );
  }
}

export type NativeSparkyRoute = {
  baseUrl: string;
  model: string;
  resolveCredential(): Promise<string>;
};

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

export function prepareNativeSparkyProbe(route: NativeSparkyRoute) {
  const destination = sparkyDestination(route, "models");
  return async (lifetime: AbortSignal) => {
    const credential = await route.resolveCredential();
    if (!credential) {
      return 401;
    }
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
    try {
      const response = await fetch(destination, {
        headers: { authorization: `Bearer ${credential}`, accept: "application/json" },
        redirect: "error",
        signal,
      });
      await response.body?.cancel();
      return response.ok && !response.headers.get("content-type")?.includes("application/json")
        ? 502
        : response.status;
    } catch (error) {
      lifetime.throwIfAborted();
      if (signal.aborted || error instanceof TypeError) {
        return 502;
      }
      throw error;
    }
  };
}

export function prepareNativeSparkyRelay(route: NativeSparkyRoute) {
  const { model, resolveCredential } = route;
  const destination = sparkyDestination(route, "chat/completions");

  return async function request(
    body: string,
    authority: RequestAuthority,
    signal: AbortSignal,
    observeTools?: ObserveTools,
  ) {
    const { input, wireBody } = parseSparkyRequest(body, model);
    signal.throwIfAborted();
    await authority.revalidate();
    signal.throwIfAborted();
    authority.assertCurrent();
    const credential = await resolveCredential();
    await authority.revalidate();
    signal.throwIfAborted();
    authority.assertCurrent();
    if (!credential) {
      throw new ProtectedError(401, "provider_credential_required", "Connect this provider first.");
    }
    const idle = new AbortController();
    const timer = setTimeout(() => {
      idle.abort(new NativeSparkyIdleTimeout());
    }, 5 * 60_000);
    const progress = () => timer.refresh();
    const dispose = () => clearTimeout(timer);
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
      const response = await fetch(destination, {
        method: "POST",
        headers: {
          accept: "text/event-stream, application/json",
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
        },
        redirect: "error",
        body: wireBody,
        signal: AbortSignal.any([signal, idle.signal]),
      });
      progress();
      return { response, idle: idle.signal, progress, dispose };
    } catch (error) {
      dispose();
      signal.throwIfAborted();
      if (idle.signal.aborted) {
        throw idle.signal.reason;
      }
      if (error instanceof TypeError) {
        return {
          response: new Response(null, { status: 502 }),
          idle: idle.signal,
          progress,
          dispose,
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
): AsyncGenerator<ProviderFrame> {
  const envelope = { type: "sparkyResponse", turnId, requestId } as const;
  const { response, idle, progress, dispose } = await relay(body, authority, signal, observeTools);
  const media = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
  const contentType = media === "text/event-stream" ? media : "application/json";
  const retryAfter = response.headers.get("retry-after");
  const usable = media === "text/event-stream" || media === "application/json";
  const reader = response.ok && usable ? response.body?.getReader() : undefined;
  try {
    let first: ReadableStreamReadResult<Uint8Array> | undefined;
    let status = response.ok && !usable ? 502 : response.status;
    if (reader) {
      try {
        first = await reader.read();
        if (first.done) {
          status = 502;
        }
      } catch (error) {
        signal.throwIfAborted();
        idle.throwIfAborted();
        if (!(error instanceof TypeError)) {
          throw error;
        }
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
    if (reader && first) {
      let bytes = 0;
      for (let next = first; !next.done; next = await reader.read()) {
        const chunk = next.value;
        signal.throwIfAborted();
        if (chunk.byteLength) {
          progress();
        }
        bytes += chunk.byteLength;
        if (bytes > maxResponseBytes) {
          throw new MemberWorkerFailure("execution-failed");
        }
        for (let at = 0; at < chunk.byteLength; at += MEMBER_WORKER_CHUNK_BYTES) {
          yield {
            ...envelope,
            phase: "data",
            data: Buffer.from(chunk.subarray(at, at + MEMBER_WORKER_CHUNK_BYTES)).toString(
              "base64",
            ),
          };
        }
      }
      idle.throwIfAborted();
    }
  } catch (error) {
    signal.throwIfAborted();
    idle.throwIfAborted();
    throw error;
  } finally {
    dispose();
    if (reader) {
      // An errored read already released the upstream transport.
      try {
        await reader.cancel().catch((error: unknown) => {
          if (!idle.aborted && !signal.aborted && !(error instanceof TypeError)) {
            throw error;
          }
        });
      } finally {
        reader.releaseLock();
      }
    } else if (!response.bodyUsed) {
      await response.body?.cancel();
    }
  }
  yield { ...envelope, phase: "end" };
}

export function appendNativeSparkyRequest(
  batch: { chunks: Uint8Array[]; bytes: number },
  data: string,
) {
  const chunk = decodeMemberWorkerChunk(data, MEMBER_WORKER_CHUNK_BYTES);
  if (!chunk.length || batch.bytes + chunk.length > maxRequestBytes) {
    throw new MemberWorkerFailure("invalid-request");
  }
  batch.bytes += chunk.length;
  batch.chunks.push(chunk);
}
