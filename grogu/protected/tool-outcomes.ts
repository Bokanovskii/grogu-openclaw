import { isRecord } from "@openclaw/normalization-core/record-coerce";
import browserTools from "../member-runtime/browser-tool-catalog.json" with { type: "json" };
import { ALCOVE_BROWSER_TOOL_NAMES } from "./alcove-browser/contract.js";
import { MAIN_CONNECTOR_TOOL_NAMES } from "./main-connector-tools/contract.js";
import type { ToolOutcome } from "./telemetry-contract.js";

type Project = (details: Record<string, unknown>) => ToolOutcome | undefined;

const counted = (count: unknown) =>
  typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    ? count === 0
      ? "empty"
      : "ok"
    : undefined;
const collection =
  (field: string): Project =>
  (details) => {
    if (details.truncated === true) {
      return "truncated";
    }
    const rows = details[field];
    return Array.isArray(rows) ? counted(rows.length) : undefined;
  };
const found = collection("results");
const artifacts = collection("artifacts");
const topics = collection("topics");
const status: Project = (details) => {
  switch (details.status) {
    case "ok":
    case "accepted":
    case "staged":
      return "ok";
    case "forbidden":
    case "invalid":
    case "version_mismatch":
      return "refused";
    case "error":
    case "failed":
    case "timeout":
    case "not_found":
    case "unavailable":
      return "failed";
    default:
      return undefined;
  }
};
const connector: Project = (details) =>
  details.status === "unavailable"
    ? "failed"
    : details.truncated === true
      ? "truncated"
      : counted(details.returnedCount);
const file: Project = (details) =>
  details.writeApplied === true
    ? "ok"
    : details.encoding === "base64" && typeof details.content === "string"
      ? typeof details.nextOffset === "number"
        ? "truncated"
        : counted(details.content.length)
      : artifacts(details);

// A null mapping means that the host has lifecycle evidence, but no structured result.
const mappings = new Map<string, Project | null>([
  ...MAIN_CONNECTOR_TOOL_NAMES.map((name) => [name, connector] as const),
  ...ALCOVE_BROWSER_TOOL_NAMES.map((name) => [name, null] as const),
  ...browserTools.map(({ name }) => [name, null] as const),
  [
    "sessions_list",
    (details) =>
      details.truncationReason === "byte-limit" ||
      details.truncationReason === "scan-limit" ||
      details.enrichmentOmitted === true
        ? "truncated"
        : counted(details.count),
  ],
  ["sessions_search", found],
  ["sessions_history", collection("messages")],
  ["sessions_send", status],
  ["memory_search", found],
  [
    "memory_get",
    (details) => (typeof details.text === "string" ? counted(details.text.length) : undefined),
  ],
  ["memory_store", (details) => (typeof details.stored === "boolean" ? "ok" : undefined)],
  ["research_topics", topics],
  ["file", file],
  ["publish_workspace_file", file],
  ["web_fetch", (details) => (details.truncated === true ? "truncated" : undefined)],
  ["automation_state", status],
  ["automations_list", status],
  ["automations_read", status],
  ["automations_propose", status],
  ["automation_complete", status],
  ["notification_decision", status],
  ["next_check", status],
  ...[
    "admin_telemetry_sql",
    "apply_patch",
    "attachment_read",
    "bash",
    "create",
    "edit",
    "exec",
    "glob",
    "grep",
    "image_generation",
    "list_bash",
    "load_plugin",
    "read_bash",
    "rg",
    "route_to_agent",
    "show_widget",
    "skill",
    "skills_list",
    "skills_read",
    "stop_bash",
    "view",
    "web_search",
  ].map((name) => [name, null] as const),
]);

function mappedName(tool: string) {
  return tool.startsWith("alcove_browser-") ? tool.slice("alcove_browser-".length) : tool;
}

export function toolOutcomeMapping(tool: string): Project | null | undefined {
  return tool.startsWith("seats-aero-") ? null : mappings.get(mappedName(tool));
}

export function projectHostToolResult(tool: string, details: unknown): ToolOutcome | undefined {
  if (!isRecord(details)) {
    return undefined;
  }
  const project = toolOutcomeMapping(tool);
  if (!project) {
    return undefined;
  }
  const reported = status(details);
  return reported === "refused" || reported === "failed"
    ? reported
    : (project(details) ?? reported);
}
