import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import type { MainConnectorReadOutcome, MainConnectorToolName } from "./contract.ts";

export function countMainConnectorResult(name: MainConnectorToolName, text: string) {
  const collection =
    name === "gmail_search_threads"
      ? "threads"
      : name === "gmail_read_thread" || name === "recent_messages" || name === "search_messages"
        ? "messages"
        : undefined;
  if (!collection) {
    return;
  }
  let page: unknown;
  try {
    page = JSON.parse(text);
  } catch {
    // An unstructured result has no measurable row count.
    return;
  }
  if (!page || typeof page !== "object") {
    return;
  }
  const rows =
    collection === "threads"
      ? "threads" in page
        ? page.threads
        : undefined
      : "messages" in page
        ? page.messages
        : undefined;
  if (Array.isArray(rows) && rows.length <= 50) {
    return rows.length;
  }
}

export function serializeMainConnectorResult(outcome: MainConnectorReadOutcome) {
  return JSON.stringify(
    outcome.status === "ok"
      ? { status: "ok", result: wrapExternalContent(outcome.text, { source: "api" }) }
      : { status: "unavailable", message: outcome.message },
  );
}
