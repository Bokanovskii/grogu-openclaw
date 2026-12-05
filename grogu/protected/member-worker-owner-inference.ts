import { ProtectedError } from "./errors.js";

const requestLimit = 96 * 1024;
const responseLimit = 4 * 1024 * 1024;

type OwnerInferenceAuthority = {
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};

function textMessages(value: unknown[]): unknown[] {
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
    const content = message.content.map((part: unknown) => {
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

/** A turn owns at most one upstream dispatch, including ambiguous failures. */
export function createOwnerWorkerInference(options: {
  authority: OwnerInferenceAuthority;
  baseUrl: string;
  model: string;
  resolveCredential: () => Promise<string>;
  fetch?: typeof globalThis.fetch;
}) {
  const { authority, model, resolveCredential } = options;
  const destination = new URL(options.baseUrl);
  if (
    destination.protocol !== "https:" ||
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash
  ) {
    throw new Error("Owner worker inference requires a fixed HTTPS provider.");
  }
  destination.pathname = `${destination.pathname.replace(/\/$/, "")}/chat/completions`;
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
    const body = JSON.stringify({
      model,
      messages: textMessages(request.messages),
      stream: true,
      stream_options: { include_usage: true },
      enable_thinking: false,
    });
    const credential = await resolveCredential();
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
      throw new ProtectedError(502, "provider_unavailable", "The model provider is unavailable.");
    }
    const reader = response.body.getReader();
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
          throw new ProtectedError(502, "provider_unavailable", "The model response is too large.");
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
  };
}
