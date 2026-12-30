import { type FailoverError, isFailoverError } from "../../src/agents/failover/error.js";

export class ProtectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly providerRefusal?: {
      reason: "rate_limit" | "timeout" | "server_error" | "http_error" | "auth";
      status: number | null;
    },
  ) {
    super(message);
  }
}

/** A rejected request that names its invalid field. The name is fixed by the server, never taken from input. */
export class ProtectedRequestFieldError extends ProtectedError {
  constructor(readonly field: string) {
    super(400, "invalid_request", "The request is invalid.");
  }
}

export class ProtectedJournalDamagedError extends ProtectedError {
  constructor() {
    super(
      500,
      "journal_damaged",
      "Alcove could not read this chat's saved history. It did not remove the saved files. Start a new chat to continue.",
    );
  }
}

export function unavailable(message: string): never {
  throw new ProtectedError(503, "unavailable", message);
}

export const providerTimeout = () =>
  new ProtectedError(
    504,
    "provider_timeout",
    "The model took too long to answer. Send again, or ask for a shorter reply.",
  );
export const copilotRateLimited = () =>
  new ProtectedError(
    429,
    "provider_rate_limited",
    "Copilot rate limit. Try again in a few minutes.",
  );

// Codes stay outside 401/409/412 so clients never read a provider failure as a session or chat
// conflict. Client copy treats rate_limit and plan_limit codes as personal plan limits.
function providerFailure(error: FailoverError): ProtectedError {
  const { reason, provider } = error;
  const sparky = provider === "sparky";
  switch (reason) {
    case "rate_limit":
      if (provider === "github-copilot") {
        return copilotRateLimited();
      }
      // Other providers keep their existing account-limit or service-busy error.
      return sparky
        ? new ProtectedError(
            503,
            "provider_busy",
            "Sparky reached its rate limit. Try again later or choose another model.",
            {
              reason: "rate_limit",
              status:
                typeof error.status === "number" &&
                Number.isInteger(error.status) &&
                error.status >= 400 &&
                error.status <= 599
                  ? error.status
                  : null,
            },
          )
        : new ProtectedError(
            429,
            "rate_limit",
            "The model account reached its rate limit. Wait, then send again.",
          );
    case "overloaded":
      return new ProtectedError(
        503,
        "provider_busy",
        sparky
          ? "Sparky could not accept this request. Try again later or choose another model."
          : "The model service is busy. Wait a minute, then send again.",
      );
    case "timeout":
      return providerTimeout();
    case "auth":
    case "auth_permanent":
    case "session_expired":
      return new ProtectedError(
        502,
        "provider_rejected",
        sparky
          ? "Sparky did not accept the service key. Choose another model, or ask the server operator to check Sparky."
          : "The model account did not accept this request. Reconnect this provider.",
      );
    case "billing":
      return new ProtectedError(
        402,
        "plan_limit",
        "The model account has no usage left. Check the account plan, or choose another model.",
      );
    case "context_overflow":
      return new ProtectedError(
        413,
        "chat_too_long",
        "This chat is too long for the model. Start a new chat.",
      );
    case "model_not_found":
      return new ProtectedError(422, "model_unavailable", "This model is not available.");
    default:
      return new ProtectedError(
        502,
        "provider_failed",
        "The model could not answer. Send again, or choose another model.",
      );
  }
}

export function publicError(error: unknown): ProtectedError {
  const seen = new Set<unknown>();
  for (let cause = error; cause && typeof cause === "object" && !seen.has(cause);) {
    seen.add(cause);
    if (isFailoverError(cause)) {
      return providerFailure(cause);
    }
    if (
      ("code" in cause &&
        (cause.code === "ENOSPC" || cause.code === "EDQUOT" || cause.code === "SQLITE_FULL")) ||
      ("errcode" in cause && typeof cause.errcode === "number" && (cause.errcode & 255) === 13)
    ) {
      return new ProtectedError(
        507,
        "storage_full",
        "The service could not save because storage is full.",
      );
    }
    if ("code" in cause && cause.code === "too-large") {
      return new ProtectedError(413, "file_too_large", "A file exceeds the file size limit.");
    }
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return error instanceof ProtectedError
    ? error
    : new ProtectedError(500, "operation_failed", "The operation failed. Retry deliberately.");
}
