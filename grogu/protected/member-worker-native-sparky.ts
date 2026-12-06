import { ProtectedError } from "./errors.js";
import {
  decodeMemberWorkerChunk,
  MEMBER_WORKER_CHUNK_BYTES,
  MemberWorkerFailure,
  type NativeSessionFrame,
} from "./member-worker-contract.js";

const maxRequestBytes = 4 * 1024 * 1024;
const maxResponseBytes = 4 * 1024 * 1024;
type ProviderFrame = Extract<NativeSessionFrame, { type: "sparkyResponse" }>;

export type NativeSparkyRoute = {
  baseUrl: string;
  model: string;
  resolveCredential(): Promise<string>;
};

type RequestAuthority = {
  assertCurrent(): void;
  revalidate(): Promise<void>;
};

export function prepareNativeSparkyRelay(route: NativeSparkyRoute) {
  const { model, resolveCredential } = route;
  const destination = new URL(route.baseUrl);
  if (
    !/^[A-Za-z0-9._-]{1,128}$/u.test(model) ||
    destination.protocol !== "https:" ||
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash
  ) {
    throw new Error("Native Sparky inference requires a fixed model and HTTPS provider.");
  }

  destination.pathname = `${destination.pathname.replace(/\/$/u, "")}/chat/completions`;

  return async function request(body: string, authority: RequestAuthority, signal: AbortSignal) {
    let input: unknown;
    try {
      input = JSON.parse(body);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      throw new ProtectedError(400, "invalid_request", "Invalid native Sparky request.");
    }
    if (
      !input ||
      typeof input !== "object" ||
      !("model" in input) ||
      input.model !== model ||
      !("messages" in input) ||
      !Array.isArray(input.messages)
    ) {
      throw new ProtectedError(400, "invalid_request", "Invalid native Sparky request.");
    }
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
    const deadline = AbortSignal.timeout(50_000);
    try {
      const response = await fetch(destination, {
        method: "POST",
        headers: {
          accept: "text/event-stream, application/json",
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
        },
        redirect: "error",
        body: JSON.stringify(input),
        signal: AbortSignal.any([signal, deadline]),
      });
      return { response, deadline };
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) {
        return { response: new Response(null, { status: 504 }), deadline };
      }
      if (error instanceof TypeError) {
        return { response: new Response(null, { status: 502 }), deadline };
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
): AsyncGenerator<ProviderFrame> {
  const envelope = { type: "sparkyResponse", turnId, requestId } as const;
  const { response, deadline } = await relay(body, authority, signal);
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
        if (!deadline.aborted && !(error instanceof TypeError)) {
          throw error;
        }
        status = deadline.aborted ? 504 : 502;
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
    }
  } finally {
    if (reader) {
      // An errored read already released the upstream transport.
      try {
        await reader.cancel().catch((error: unknown) => {
          if (!deadline.aborted && !signal.aborted && !(error instanceof TypeError)) {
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
