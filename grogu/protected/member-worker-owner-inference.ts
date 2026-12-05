import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Stream } from "openai/streaming";
import { buildCopilotRuntimeHeaders } from "../../extensions/github-copilot/runtime-identity.js";
import { isPublicCopilotAccountEndpoint } from "./copilot-account-endpoints.js";
import { ProtectedError } from "./errors.js";

const requestLimit = 96 * 1024;
const responseLimit = 4 * 1024 * 1024;

type OwnerInferenceAuthority = {
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};

type TextPart = { type: "text"; text: string };
type TextMessage = {
  role: "system" | "developer" | "user" | "assistant";
  content: string | TextPart[];
};

function textMessages(value: unknown[]): TextMessage[] {
  return value.map((message: unknown) => {
    if (
      !message ||
      typeof message !== "object" ||
      !("role" in message) ||
      (message.role !== "system" &&
        message.role !== "developer" &&
        message.role !== "user" &&
        message.role !== "assistant") ||
      !("content" in message)
    ) {
      throw new ProtectedError(400, "invalid_request", "Invalid worker inference message.");
    }
    if (typeof message.content === "string") {
      return { role: message.role, content: message.content };
    }
    if (!Array.isArray(message.content) || message.content.length === 0) {
      throw new ProtectedError(400, "invalid_request", "Invalid worker inference message.");
    }
    const content = message.content.map((part: unknown): TextPart => {
      if (
        !part ||
        typeof part !== "object" ||
        !("type" in part) ||
        part.type !== "text" ||
        !("text" in part) ||
        typeof part.text !== "string"
      ) {
        throw new ProtectedError(400, "invalid_request", "Invalid worker inference content.");
      }
      return { type: "text", text: part.text };
    });
    return { role: message.role, content };
  });
}

function responseFailure() {
  return new ProtectedError(502, "provider_unavailable", "The model provider is unavailable.");
}

async function* copilotCompletionFrames(
  body: ReadableStream<Uint8Array>,
  model: string,
  signal: AbortSignal,
  onReasoningSummary?: (text: string) => Promise<void>,
) {
  const controller = new AbortController();
  const id = "confined-copilot-response";
  const chunk = (fields: object) =>
    Buffer.from(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model, ...fields })}\n\n`,
    );
  const choice = (delta: object, finish_reason: null | "stop") =>
    chunk({ choices: [{ index: 0, delta, finish_reason }] });
  try {
    for await (const event of Stream.fromSSEResponse<unknown>(new Response(body), controller)) {
      signal.throwIfAborted();
      if (!isRecord(event) || typeof event.type !== "string") {
        throw responseFailure();
      }
      if (event.type === "response.output_text.delta") {
        if (typeof event.delta !== "string") {
          throw responseFailure();
        }
        if (event.delta) {
          yield choice({ role: "assistant", content: event.delta }, null);
        }
      } else if (event.type === "response.reasoning_summary_text.delta" && onReasoningSummary) {
        if (typeof event.delta !== "string") {
          throw responseFailure();
        }
        if (event.delta) {
          await onReasoningSummary(event.delta);
        }
      } else if (event.type === "response.completed") {
        if (!isRecord(event.response) || event.response.status !== "completed") {
          throw responseFailure();
        }
        yield choice({}, "stop");
        const usage = event.response.usage;
        if (isRecord(usage)) {
          yield chunk({
            choices: [],
            usage: {
              prompt_tokens: usage.input_tokens,
              completion_tokens: usage.output_tokens,
              total_tokens: usage.total_tokens,
              ...(isRecord(usage.input_tokens_details)
                ? {
                    prompt_tokens_details: {
                      cached_tokens: usage.input_tokens_details.cached_tokens,
                    },
                  }
                : {}),
            },
          });
        }
        yield Buffer.from("data: [DONE]\n\n");
        return;
      } else if (event.type === "response.failed" || event.type === "response.incomplete") {
        throw responseFailure();
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ProtectedError) {
      throw error;
    }
    // The upstream error body is not safe to return to the guest or the chat.
    throw responseFailure();
  }
  throw responseFailure();
}

/** A turn owns at most one upstream dispatch, including ambiguous failures. */
export function createOwnerWorkerInference(options: {
  authority: OwnerInferenceAuthority;
  provider?: "sparky" | "github-copilot";
  reasoningEffort?: string;
  onReasoningSummary?: (text: string) => Promise<void>;
  baseUrl: string;
  model: string;
  resolveCredential: (signal: AbortSignal) => Promise<string>;
  fetch?: typeof globalThis.fetch;
}) {
  const { authority, model, reasoningEffort, resolveCredential } = options;
  const copilot = options.provider === "github-copilot";
  const destination = new URL(options.baseUrl);
  if (
    destination.protocol !== "https:" ||
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash ||
    (copilot && !isPublicCopilotAccountEndpoint(options.baseUrl))
  ) {
    throw new Error("Owner worker inference requires a fixed HTTPS provider.");
  }
  destination.pathname = `${destination.pathname.replace(/\/$/, "")}/${copilot ? "responses" : "chat/completions"}`;
  const fetchProvider = options.fetch ?? globalThis.fetch;
  let dispatchAttempted = false;

  const check = () => {
    authority.signal.throwIfAborted();
    authority.assertCurrent();
  };
  return async function* (bytes: Uint8Array, lifetime: AbortSignal) {
    const signal = AbortSignal.any([authority.signal, lifetime]);
    check();
    signal.throwIfAborted();
    if (dispatchAttempted) {
      throw new ProtectedError(409, "conflict", "Worker inference already started.");
    }
    if (bytes.byteLength === 0 || bytes.byteLength > requestLimit) {
      throw new ProtectedError(400, "invalid_request", "Invalid worker inference request.");
    }
    let request: unknown;
    try {
      request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) {
        throw error;
      }
      throw new ProtectedError(400, "invalid_request", "Invalid worker inference request.");
    }
    if (
      !request ||
      typeof request !== "object" ||
      !("model" in request) ||
      request.model !== model ||
      !("stream" in request) ||
      request.stream !== true ||
      !("messages" in request) ||
      !Array.isArray(request.messages) ||
      request.messages.length === 0 ||
      "tools" in request ||
      "functions" in request
    ) {
      throw new ProtectedError(400, "invalid_request", "Invalid worker inference request.");
    }
    // Rebuild the provider payload. Guest headers and request options are not authority.
    const messages = textMessages(request.messages);
    const onReasoningSummary =
      reasoningEffort && reasoningEffort !== "none" ? options.onReasoningSummary : undefined;
    const body = JSON.stringify(
      copilot
        ? {
            model,
            input: messages.map(({ role, content }) => ({
              role,
              content:
                typeof content === "string" ? content : content.map(({ text }) => text).join(""),
            })),
            stream: true,
            store: false,
            ...(reasoningEffort === undefined
              ? {}
              : {
                  reasoning: {
                    effort: reasoningEffort,
                    ...(onReasoningSummary && { summary: "auto" }),
                  },
                }),
          }
        : {
            model,
            messages,
            stream: true,
            stream_options: { include_usage: true },
            enable_thinking: false,
          },
    );
    const credential = await resolveCredential(signal);
    await authority.revalidate();
    check();
    signal.throwIfAborted();
    if (dispatchAttempted) {
      throw new ProtectedError(409, "conflict", "Worker inference already started.");
    }
    if (!credential) {
      throw new ProtectedError(401, "provider_credential_required", "Connect this provider first.");
    }
    dispatchAttempted = true;
    const response = await fetchProvider(destination, {
      method: "POST",
      headers: {
        ...(copilot ? buildCopilotRuntimeHeaders({ headers: { "x-initiator": "user" } }) : {}),
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      redirect: "error",
      signal,
      body,
    });
    if (
      !response.ok ||
      !response.body ||
      response.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "text/event-stream"
    ) {
      await response.body?.cancel();
      if (response.status === 429 || response.status === 503) {
        throw new ProtectedError(503, "provider_busy", "The model provider is busy.");
      }
      if (copilot && (response.status === 401 || response.status === 403)) {
        throw new ProtectedError(401, "provider_auth_failed", "Reconnect this provider first.");
      }
      throw responseFailure();
    }
    const responseBody = response.body;
    async function* readBody() {
      const reader = responseBody.getReader();
      let total = 0;
      try {
        for (;;) {
          check();
          signal.throwIfAborted();
          const next = await reader.read();
          check();
          signal.throwIfAborted();
          if (next.done) {
            return;
          }
          total += next.value.byteLength;
          if (total > responseLimit) {
            throw new ProtectedError(
              502,
              "provider_unavailable",
              "The model response is too large.",
            );
          }
          yield next.value;
        }
      } finally {
        try {
          await reader.cancel();
        } finally {
          reader.releaseLock();
        }
      }
    }
    const raw = readBody();
    const frames = copilot
      ? copilotCompletionFrames(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                const next = await raw.next();
                if (next.done) {
                  controller.close();
                } else {
                  controller.enqueue(next.value);
                }
              },
              async cancel() {
                await raw.return(undefined);
              },
            },
            { highWaterMark: 0 },
          ),
          model,
          signal,
          onReasoningSummary
            ? async (text) => {
                check();
                signal.throwIfAborted();
                await onReasoningSummary(text);
              }
            : undefined,
        )
      : raw;
    for await (const frame of frames) {
      check();
      signal.throwIfAborted();
      yield frame;
    }
  };
}
