import { isSignalTimeoutReason } from "../agents/failover/error.js";
import { formatToolExecutionErrorMessage } from "../agents/tool-result-error.js";
import {
  diagnosticErrorFailureKind,
  diagnosticHttpStatusCode,
} from "../infra/diagnostic-error-metadata.js";
import type { RunWebSearchResult } from "./runtime-types.js";

/** Keeps provider attribution and the original diagnostic across automatic fallback. */
export class WebSearchProviderError extends Error {
  constructor(
    readonly provider: string,
    cause: unknown,
  ) {
    super(formatToolExecutionErrorMessage(cause, "Search provider failed."), { cause });
    this.name = "WebSearchProviderError";
  }

  failureDiagnostic() {
    const status = diagnosticHttpStatusCode(this.cause);
    const challenge =
      this.provider === "duckduckgo" &&
      this.cause instanceof Error &&
      Object.getOwnPropertyDescriptor(this.cause, "code")?.value === "WEB_SEARCH_HUMAN_CHALLENGE";
    const kind = challenge
      ? "human_challenge"
      : status
        ? "upstream_http"
        : isSignalTimeoutReason(this.cause)
          ? "timeout"
          : (diagnosticErrorFailureKind(this.cause) ?? "provider_error");
    return { kind, ...(status && { status: Number(status) }) };
  }

  /** Model-facing diagnostics contain no upstream response body or credentials. */
  toResult(): RunWebSearchResult {
    const { kind, status } = this.failureDiagnostic();
    let message: string;
    if (kind === "human_challenge") {
      message = "DuckDuckGo requires a human check. Choose another configured search provider.";
    } else if (kind === "timeout") {
      // Only a numeric budget crosses the boundary; never parse upstream diagnostic prose.
      const timeoutMs: unknown =
        this.cause instanceof Error
          ? Object.getOwnPropertyDescriptor(this.cause, "timeoutMs")?.value
          : undefined;
      const bound =
        typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) && timeoutMs > 0
          ? ` after ${timeoutMs % 1_000 === 0 ? `${timeoutMs / 1_000}s` : `${timeoutMs}ms`}`
          : "";
      message = `Search timed out${bound}. Try again later or choose another provider.`;
    } else {
      const hint =
        status === 401 || status === 403
          ? "Check this search provider's credentials and access, or choose another provider."
          : status === 429
            ? "Check this search provider's quota or try again later."
            : "Check this search provider's configuration and connection, or choose another provider.";
      message = `Search failed${status ? ` (HTTP ${status})` : ""}. ${hint}`;
    }
    const retryAfterMs: unknown =
      this.cause instanceof Error
        ? Object.getOwnPropertyDescriptor(this.cause, "retryAfterMs")?.value
        : undefined;
    if (
      typeof retryAfterMs === "number" &&
      Number.isSafeInteger(retryAfterMs) &&
      retryAfterMs > 0
    ) {
      message += ` Retry after at least ${Math.ceil(retryAfterMs / 1_000)} seconds.`;
    }
    return {
      provider: this.provider,
      result: {
        error: "provider_error",
        message,
        docs: "https://docs.openclaw.ai/tools/web",
      },
    };
  }
}
