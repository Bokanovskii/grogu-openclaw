import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import type { MainConnectorReadOutcome, MainConnectorToolName } from "./contract.ts";

export function describeMainConnectorResult(name: MainConnectorToolName, text: string) {
  const collection =
    name === "gmail_search_threads"
      ? "threads"
      : name === "gmail_read_thread" || name === "search_messages"
        ? "messages"
        : undefined;
  if (!collection) {
    return {};
  }
  let page: unknown;
  try {
    page = JSON.parse(text);
  } catch {
    // An unstructured result has no measurable row count.
    return {};
  }
  if (!page || typeof page !== "object") {
    return {};
  }
  const rows =
    collection === "threads"
      ? "threads" in page
        ? page.threads
        : undefined
      : "messages" in page
        ? page.messages
        : undefined;
  const truncated =
    name === "search_messages" && "search_incomplete" in page && page.search_incomplete === true;
  const notes =
    name === "search_messages"
      ? [
          truncated && "Search unfinished; continue with next_cursor.",
          "undecodable" in page &&
            typeof page.undecodable === "number" &&
            Number.isSafeInteger(page.undecodable) &&
            page.undecodable > 0 &&
            `${page.undecodable} ${page.undecodable === 1 ? "message" : "messages"} could not be read.`,
        ].filter(Boolean)
      : [];
  return {
    returnedCount: Array.isArray(rows) && rows.length <= 50 ? rows.length : undefined,
    truncated,
    notice: notes.length ? notes.join(" ") : undefined,
  };
}

export function serializeMainConnectorResult(outcome: MainConnectorReadOutcome, notice?: string) {
  return JSON.stringify(
    outcome.status === "ok"
      ? {
          status: "ok",
          result: wrapExternalContent(outcome.text, { source: "api" }),
          notice,
        }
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
