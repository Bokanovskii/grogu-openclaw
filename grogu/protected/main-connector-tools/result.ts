import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import type { MainConnectorReadOutcome, MainConnectorToolName } from "./contract.ts";

export function countMainConnectorResult(
  name: MainConnectorToolName,
  text: string,
): number | undefined {
  const collection =
    name === "gmail_search_threads"
      ? "threads"
      : name === "gmail_read_thread" || name === "recent_messages" || name === "search_messages"
        ? "messages"
        : undefined;
  if (!collection) {
    return undefined;
  }
  let page: unknown;
  try {
    page = JSON.parse(text);
  } catch {
    // An unstructured result has no measurable row count.
    return undefined;
  }
  if (!page || typeof page !== "object") {
    return undefined;
  }
  const rows =
    collection === "threads"
      ? "threads" in page
        ? page.threads
        : undefined
      : "messages" in page
        ? page.messages
        : undefined;
  return Array.isArray(rows) && rows.length <= 50 ? rows.length : undefined;
}

export function serializeMainConnectorResult(outcome: MainConnectorReadOutcome) {
  return JSON.stringify(
    outcome.status === "ok"
      ? { status: "ok", result: wrapExternalContent(outcome.text, { source: "api" }) }
      : {
          status: "unavailable",
          message:
            outcome.gmailReadFailure === "gmail-invalid-request" ||
            outcome.messagesReadFailure === "invalid-arguments"
              ? outcome.message
              : `${outcome.message} Report the unavailable connection, not zero or no matches.`,
        },
  );
}
