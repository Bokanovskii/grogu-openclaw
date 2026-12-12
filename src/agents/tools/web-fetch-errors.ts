import { inspectTlsCertificateError } from "@openclaw/ai/internal/shared";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { SsrFBlockedError } from "../../infra/net/ssrf.js";
import { isTrustedSecretSurfaceUnavailableError } from "../../secrets/runtime-degraded-state.js";
import { htmlToMarkdown, markdownToText, truncateWebFetchText } from "./web-fetch-utils.js";

export function formatWebFetchErrorDetail(params: {
  detail: string;
  contentType?: string | null;
  maxChars: number;
}): string {
  const { detail, contentType } = params;
  if (!detail) {
    return "";
  }
  let text = detail;
  const contentTypeLower = normalizeOptionalLowercaseString(contentType);
  const head = normalizeLowercaseStringOrEmpty(detail.trimStart().slice(0, 256));
  if (
    contentTypeLower?.includes("text/html") ||
    head.startsWith("<!doctype html") ||
    head.startsWith("<html")
  ) {
    const rendered = htmlToMarkdown(detail);
    const withTitle = rendered.title ? `${rendered.title}\n${rendered.text}` : rendered.text;
    text = markdownToText(withTitle);
  }
  return truncateWebFetchText(text.trim(), params.maxChars).text;
}

export function createWebFetchConnectionError(error: unknown): Error {
  const certificate = inspectTlsCertificateError(error);
  return Object.assign(new Error("Web fetch connection failed.", { cause: error }), {
    code:
      certificate?.code ??
      (certificate ? "WEB_FETCH_TLS_CERTIFICATE" : "WEB_FETCH_TRANSPORT_FAILED"),
  });
}

export function describeWebFetchFailure(error: unknown): string {
  if (error instanceof SsrFBlockedError) {
    return "Web fetch blocked the destination under its network policy.";
  }
  if (isTrustedSecretSurfaceUnavailableError(error)) {
    return "Web fetch provider credentials are unavailable.";
  }
  const code: unknown =
    error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
  switch (code) {
    case "WEB_FETCH_INVALID_URL":
      return "Web fetch requires a valid HTTP or HTTPS URL.";
    case "WEB_FETCH_DISABLED":
      return "Web fetch is disabled.";
    case "WEB_FETCH_EXTRACTION_FAILED":
      return "Web fetch could not extract readable content from the response.";
  }
  if (typeof code === "string" && /^WEB_FETCH_HTTP_[1-5]\d\d$/u.test(code)) {
    return `Web fetch server returned HTTP ${code.slice(-3)}.`;
  }
  if (code === "WEB_FETCH_TRANSPORT_FAILED") {
    let cause: unknown = error;
    for (let depth = 0; depth < 5 && cause instanceof Error; depth++) {
      if (cause instanceof DOMException && cause.name === "TimeoutError") {
        return "Web fetch connection timed out.";
      }
      switch (Object.getOwnPropertyDescriptor(cause, "code")?.value) {
        case "ENOTFOUND":
        case "EAI_AGAIN":
          return "Web fetch could not resolve the hostname (DNS).";
        case "ETIMEDOUT":
        case "UND_ERR_CONNECT_TIMEOUT":
          return "Web fetch connection timed out.";
        case "ECONNREFUSED":
          return "Web fetch connection was refused.";
        case "ECONNRESET":
        case "UND_ERR_SOCKET":
          return "Web fetch connection closed unexpectedly.";
      }
      cause = Object.getOwnPropertyDescriptor(cause, "cause")?.value;
    }
    return "Web fetch could not establish a connection.";
  }
  if (code === "WEB_FETCH_TLS_CERTIFICATE" || inspectTlsCertificateError(error)) {
    return "Web fetch could not verify the server TLS certificate.";
  }
  return "Web fetch stopped with an unclassified host exception.";
}
