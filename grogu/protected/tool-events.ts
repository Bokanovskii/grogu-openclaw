import { performance } from "node:perf_hooks";
import {
  ProtectedFileMutationResponseSchema,
  isProtectedScriptActivity,
  type ProtectedActivity,
  type ProtectedFileReference,
  type ProtectedScriptActivity,
} from "@openclaw/gateway-protocol/protected";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { SCRIPT_TOOL_NAMES } from "./script-tools/contract.js";

export type Source = { url: string; title: string };
export type Widget = { id: string; title: string; replaces?: string };
export const widgetIdPattern = /^cv_[a-f0-9]{32}$/u;

/**
 * Owns which widget supersedes which. The model does not name an artifact, so a widget replaces the
 * newest earlier widget in the same chat with the same title.
 */
export function createWidgetChain(earlier: Iterable<Pick<Widget, "id" | "title">> = []) {
  const latest = new Map<string, string>();
  for (const widget of earlier) {
    latest.set(widget.title, widget.id);
  }
  return (widget: Widget): Widget => {
    const replaces = latest.get(widget.title);
    latest.set(widget.title, widget.id);
    return replaces && replaces !== widget.id ? { ...widget, replaces } : widget;
  };
}

const toolLabels: Partial<Record<string, string>> = {
  file: "Working on a file",
  sessions_list: "Looking through your chats",
  sessions_search: "Searching your chats",
  sessions_history: "Reading another chat",
  sessions_send: "Sending to another chat",
  skills_read: "Reading a skill",
  route_to_agent: "Asking another agent",
  memory_search: "Searching memories",
  memory_get: "Reading a memory",
  memory_store: "Saving a memory",
  attachment_read: "Reading an attachment",
  browser_open: "Opening a page",
  browser_snapshot: "Reading a page",
  browser_follow_link: "Following a link",
  browser_back: "Going back a page",
  automations_list: "Looking through your automations",
  automations_read: "Reading an automation",
  automations_propose_create: "Suggesting an automation",
  automations_propose_patch: "Suggesting an automation change",
  automation_draft_read: "Reading the automation draft",
  automation_draft_update: "Updating the automation draft",
  automation_draft_save: "Saving the automation",
  next_check: "Choosing the next check",
  notification_decision: "Deciding whether to notify",
  temporary_file_read: "Reading a temporary file",
  temporary_file_write: "Writing a temporary file",
  temporary_file_edit: "Editing a temporary file",
  script_input: "Staging an authorized script input",
  script_execute: "Queuing a script",
  script_status: "Checking script status",
  script_output: "Reading script output",
  script_stop: "Stopping a script",
  script_publish: "Publishing a requested file",
};

/** Responses can pair a call ID with a long opaque item ID. Bound only the public ID. */
export function projectToolCallId(id: unknown): string | undefined {
  if (typeof id !== "string" || !id) {
    return undefined;
  }
  return id.length <= 256 && !id.startsWith("sha256:") ? id : `sha256:${sha256Hex(id)}`;
}

export function projectScriptActivity(
  name: unknown,
  details: unknown,
  errorContent?: unknown,
): ProtectedScriptActivity | undefined {
  if (!SCRIPT_TOOL_NAMES.some((tool) => tool === name)) {
    return undefined;
  }
  if (errorContent !== undefined) {
    const text =
      typeof errorContent === "string"
        ? errorContent.slice(0, 2000)
        : Array.isArray(errorContent)
          ? errorContent
              .slice(0, 8)
              .flatMap((block) =>
                isRecord(block) && block.type === "text" && typeof block.text === "string"
                  ? [block.text.slice(0, 2000)]
                  : [],
              )
              .join("\n")
              .slice(0, 2000)
          : "";
    return { kind: "error", text: text || "Script tool failed without an error message." };
  }
  if (!isRecord(details)) {
    return undefined;
  }
  const value =
    name === "script_output" ? { kind: "output", ...details } : { kind: "status", ...details };
  if (!isProtectedScriptActivity(value)) {
    return undefined;
  }
  if (value.kind === "output") {
    const bytes = Buffer.byteLength(value.text, "utf8");
    const end = value.offset + bytes;
    if (
      bytes > 49152 ||
      end > value.totalBytes ||
      (value.nextOffset === undefined ? end !== value.totalBytes : value.nextOffset !== end)
    ) {
      return undefined;
    }
  }
  return value;
}

export function projectActivity(
  name: unknown,
  toolCallId: unknown,
  status: ProtectedActivity["status"],
): ProtectedActivity | undefined {
  const id = projectToolCallId(toolCallId);
  if (!id || typeof name !== "string") {
    return undefined;
  }
  const [kind, label] =
    name === "web_search"
      ? (["search", "Searching the web"] as const)
      : name === "web_fetch"
        ? (["fetch", "Fetching a source"] as const)
        : name === "show_widget"
          ? (["widget", "Creating a widget"] as const)
          : (["tool", toolLabels[name] ?? "Using a tool"] as const);
  return { id, kind, label, status };
}

export const activityTimingCapability = "activity-timing-v1";

/**
 * Times each tool call of one run, from its start event to its result event. Create one per run:
 * tool call ids are only unique within a run. A result returns its whole-millisecond duration;
 * a result without an observed start returns undefined, so no duration is guessed.
 */
export function createToolTimer(
  record: (kind: ProtectedActivity["kind"], durationMs: number) => void,
  now: () => number = () => performance.now(),
) {
  const running = new Map<string, { kind: ProtectedActivity["kind"]; startedAt: number }>();
  return (event: Record<string, unknown>): number | undefined => {
    if (event.phase !== "start" && event.phase !== "result") {
      return undefined;
    }
    const activity = projectActivity(event.name, event.toolCallId, "running");
    if (!activity) {
      return undefined;
    }
    if (event.phase === "start") {
      running.set(activity.id, { kind: activity.kind, startedAt: now() });
      return undefined;
    }
    const call = running.get(activity.id);
    if (!call) {
      return undefined;
    }
    running.delete(activity.id);
    const elapsed = now() - call.startedAt;
    record(call.kind, elapsed);
    return Math.max(0, Math.round(elapsed));
  };
}

/** Saved rows keep durations beside the activity, so older readers still accept every row. */
export function applyActivityDurations(
  activity: readonly ProtectedActivity[],
  durations: unknown,
): ProtectedActivity[] {
  if (!isRecord(durations)) {
    return [...activity];
  }
  return activity.map((item) => {
    const durationMs = Object.hasOwn(durations, item.id) ? durations[item.id] : undefined;
    return item.status !== "running" &&
      typeof durationMs === "number" &&
      Number.isSafeInteger(durationMs) &&
      durationMs >= 0
      ? { ...item, durationMs }
      : item;
  });
}

const maxSavedActivityDurations = 256;
export function activityDurations(
  activity: Iterable<Pick<ProtectedActivity, "id" | "durationMs">>,
): Record<string, number> | undefined {
  const durations: Record<string, number> = {};
  let count = 0;
  for (const { id, durationMs } of activity) {
    if (durationMs !== undefined && count < maxSavedActivityDurations) {
      durations[id] = durationMs;
      count++;
    }
  }
  return count ? durations : undefined;
}

// Web tools frame untrusted titles for the model; show members only the framed text.
const framedTitle =
  /^\n?<<<EXTERNAL_UNTRUSTED_CONTENT id="([a-f0-9]{16})">>>\nSource: Web (?:Search|Fetch)\n---\n([\s\S]*?)\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>$/u;

function sourceTitle(value: unknown, fallback: string) {
  if (typeof value !== "string") {
    return fallback;
  }
  const title = (framedTitle.exec(value)?.[2] ?? value).replace(/\s+/gu, " ").trim();
  return title.slice(0, 256) || fallback;
}

function source(value: unknown): Source[] {
  if (!isRecord(value) || typeof value.url !== "string" || value.url.length > 2048) {
    return [];
  }
  const parsed = URL.parse(value.url);
  if (
    !parsed ||
    !["https:", "http:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    return [];
  }
  return [
    {
      url: parsed.href,
      title: sourceTitle(value.title, parsed.hostname),
    },
  ];
}

export function projectToolResult(
  name: unknown,
  details: unknown,
): { sources: Source[]; widgets: Widget[]; files?: ProtectedFileReference[] } {
  if (name === "script_publish") {
    return projectToolResult("file", details);
  }
  const empty: { sources: Source[]; widgets: Widget[]; files?: ProtectedFileReference[] } = {
    sources: [],
    widgets: [],
  };
  if (!isRecord(details)) {
    return empty;
  }
  if (name === "file") {
    if (
      Value.Check(ProtectedFileMutationResponseSchema, details) &&
      details.artifact.kind === "file"
    ) {
      const { id, version, name: filename, size } = details.artifact;
      return { ...empty, files: [{ id, version, name: filename, size }] };
    }
    return empty;
  }
  if (name === "web_search") {
    const records = details.results ?? details.citations;
    return {
      ...empty,
      sources: Array.isArray(records) ? records.slice(0, 20).flatMap(source) : [],
    };
  }
  if (name === "web_fetch" && !details.error && details.status !== "error") {
    return {
      ...empty,
      sources: source({ url: details.finalUrl ?? details.url, title: details.title }),
    };
  }
  if (
    name === "show_widget" &&
    details.kind === "canvas" &&
    isRecord(details.view) &&
    typeof details.view.id === "string" &&
    widgetIdPattern.test(details.view.id) &&
    isRecord(details.presentation) &&
    typeof details.presentation.title === "string"
  ) {
    return {
      ...empty,
      widgets: [{ id: details.view.id, title: details.presentation.title.slice(0, 256) }],
    };
  }
  return empty;
}
