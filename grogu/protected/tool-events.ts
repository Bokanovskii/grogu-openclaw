import { performance } from "node:perf_hooks";
import {
  ProtectedFileMutationResponseSchema,
  isProtectedScriptActivity,
  type ProtectedActivity,
  type ProtectedActivityDetail,
  type ProtectedFileReference,
  type ProtectedScriptActivity,
} from "@openclaw/gateway-protocol/protected";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { isAutoLinkedMarkdownLink } from "../../packages/markdown-core/src/ir-spans.js";
import { markdownToIR } from "../../packages/markdown-core/src/ir.js";
import { formatSingleUnitDuration } from "../../src/infra/format-time/format-duration-internal.js";
import { redactSensitiveFieldValue, redactSensitiveText } from "../../src/logging/redact.js";
import { MAIN_CONNECTOR_TOOL_NAMES } from "./main-connector-tools/contract.js";
import { NativeBrowserFailureSchema, type NativeBrowserFailure } from "./member-worker-contract.js";
import { SCRIPT_TOOL_NAMES, scriptRefusalText } from "./script-tools/contract.js";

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

// One owner for each tool's member-facing words: the row label and, for details clients, its name.
const toolPresentation: Partial<Record<string, { label: string; tool: string }>> = {
  web_search: { label: "Searching the web", tool: "Web search" },
  web_fetch: { label: "Fetching a source", tool: "Web page" },
  show_widget: { label: "Creating a widget", tool: "Widget" },
  file: { label: "Working on a file", tool: "File" },
  sessions_list: { label: "Looking through your chats", tool: "Chats" },
  sessions_search: { label: "Searching your chats", tool: "Chat search" },
  sessions_history: { label: "Reading another chat", tool: "Chat history" },
  sessions_send: { label: "Sending to another chat", tool: "Send to chat" },
  skills_read: { label: "Reading a skill", tool: "Skill" },
  route_to_agent: { label: "Asking another agent", tool: "Agent handoff" },
  memory_search: { label: "Searching memories", tool: "Memory search" },
  memory_get: { label: "Reading a memory", tool: "Memory" },
  memory_store: { label: "Saving a memory", tool: "Memory" },
  attachment_read: { label: "Reading an attachment", tool: "Attachment" },
  recent_messages: { label: "Reading Messages", tool: "Messages" },
  count_messages: { label: "Counting Messages", tool: "Messages" },
  search_messages: { label: "Searching Messages", tool: "Messages" },
  gmail_search_threads: { label: "Searching Gmail", tool: "Gmail" },
  gmail_read_thread: { label: "Reading Gmail", tool: "Gmail" },
  calendar_list_events: { label: "Reading calendar events", tool: "Calendar" },
  research_topics: { label: "Working on research topics", tool: "Research" },
  browser_open: { label: "Opening a page", tool: "Browser" },
  browser_snapshot: { label: "Reading a page", tool: "Browser" },
  browser_follow_link: { label: "Following a link", tool: "Browser" },
  browser_back: { label: "Going back a page", tool: "Browser" },
  automations_list: { label: "Looking through your automations", tool: "Automations" },
  automations_read: { label: "Reading an automation", tool: "Automations" },
  automations_propose: { label: "Suggesting an automation", tool: "Automations" },
  next_check: { label: "Choosing the next check", tool: "Schedule" },
  notification_decision: { label: "Deciding whether to notify", tool: "Notification" },
  automation_complete: { label: "Marking the automation complete", tool: "Automations" },
  temporary_file_read: { label: "Reading a temporary file", tool: "Temporary file" },
  temporary_file_write: { label: "Writing a temporary file", tool: "Temporary file" },
  temporary_file_edit: { label: "Editing a temporary file", tool: "Temporary file" },
  script_input: { label: "Staging an authorized script input", tool: "Script" },
  script_execute: { label: "Queuing a script", tool: "Script" },
  script_status: { label: "Checking script status", tool: "Script" },
  script_output: { label: "Reading script output", tool: "Script" },
  script_stop: { label: "Stopping a script", tool: "Script" },
  script_publish: { label: "Publishing a requested file", tool: "Script" },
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
  const refusal = isRecord(details) ? scriptRefusalText(details.error) : undefined;
  if (refusal) {
    return { kind: "error", text: refusal };
  }
  if (isProtectedScriptActivity(details) && details.kind === "error" && details.text.trim()) {
    return {
      kind: "error",
      text: redactSensitiveText(details.text, { mode: "tools" }).slice(0, 2000),
    };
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
  const kind =
    name === "web_search"
      ? "search"
      : name === "web_fetch"
        ? "fetch"
        : name === "show_widget"
          ? "widget"
          : "tool";
  return {
    id,
    kind,
    label: toolPresentation[name]?.label ?? "Using a tool",
    status,
  };
}

/** The member-facing tool name; tools without a reviewed name have none. */
export function activityToolName(name: unknown): string | undefined {
  return typeof name === "string" ? toolPresentation[name]?.tool : undefined;
}

const nativeToolName = /^[a-zA-Z0-9_.:-]{1,128}$/u;

export function projectNativeToolActivity(
  name: unknown,
  toolCallId: unknown,
  status: ProtectedActivity["status"],
  args?: unknown,
  browserFailure?: unknown,
  durationMs?: number,
): ProtectedActivity | undefined {
  const browser = projectNativeBrowserActivity(
    name,
    toolCallId,
    status,
    isRecord(args) ? args.target : undefined,
  );
  if (browser) {
    browser.detail =
      projectNativeBrowserFailure(name, browserFailure, durationMs) ?? browser.detail;
    return browser;
  }
  const activity = projectActivity(name, toolCallId, status);
  if (activity && name === "web_fetch" && isRecord(args)) {
    const detail = mergeActivityDetail(
      projectToolInput(name, { url: args.target }),
      status === "running" ? undefined : projectToolOutcome(name, args),
    );
    if (detail) {
      activity.detail = detail;
    }
  }
  if (activity && typeof name === "string" && nativeToolName.test(name)) {
    const safe = redactSensitiveText(name, { mode: "tools" });
    if (name === "seats-aero") {
      activity.label = "Seats.aero is unavailable";
    }
    activity.tool ??=
      activityToolName(name) ?? (nativeToolName.test(safe) ? safe.slice(0, 64) : undefined);
  }
  return activity;
}

const fileActions = new Set<ProtectedActivityDetail["action"]>([
  "list",
  "read",
  "create",
  "update",
  "rename",
  "delete",
  "attach",
  "detach",
]);

function detailText(value: unknown, max: number) {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = redactSensitiveText(value.replace(/\s+/gu, " ").trim(), { mode: "tools" });
  return text ? text.slice(0, max) : undefined;
}

const nativeBrowserToolName = /^browser_[a-z0-9_]{1,56}$/u;
const isNativeBrowserTool = (name: string) =>
  name === "open_alcove_browser" || nativeBrowserToolName.test(name);

const browserFailureLabels = {
  "no-page": "No open page",
  closed: "Page or browser closed",
  timeout: "Timed out",
  "not-actionable": "Target not actionable",
  "input-timeout": "Click input timed out",
  "navigation-timeout": "Navigation timed out",
  "navigation-in-progress": "Navigation already in progress",
  "target-missing": "Target not found",
  "page-crashed": "Browser page crashed",
  "page-unresponsive": "Page stopped responding",
  "browser-restarted": "Browser stopped responding",
  "network-error": "Browser network request failed",
  "backend-timeout": "Playwright backend timed out",
  "mcp-timeout": "Browser MCP request timed out",
  "mcp-transport-closed": "Browser MCP connection closed",
  "mcp-error": "Browser MCP request failed",
  exception: "Browser step raised an exception",
  "error-result": "Browser returned an error result",
  "sdk-error-not-reported": "SDK did not report a browser error",
  unknown: "Browser step failed",
} satisfies Record<NativeBrowserFailure["error"], string>;

export function nativeBrowserFailureReason(error: NativeBrowserFailure["error"]): string {
  return browserFailureLabels[error];
}

const timeoutFailures = new Set<NativeBrowserFailure["error"]>([
  "input-timeout",
  "navigation-timeout",
]);

const browserStageWork = {
  open: "starting the browser",
  navigate: "loading the page",
  wait: "waiting on the page",
  click: "clicking on the page",
  snapshot: "reading the page",
  evaluate: "running a script on the page",
  action: "working on the page",
} satisfies Record<NativeBrowserFailure["stage"], string>;

function browserFailureText(failure: NativeBrowserFailure, durationMs?: number) {
  const page = failure.origin
    ? `${failure.pageState === "requested" ? "Opening" : "Last page"}: ${failure.origin}`
    : {
        requested: "Requested page",
        navigated: "Navigated",
        "no-page": undefined,
        closed: undefined,
        unknown: "Page unknown",
      }[failure.pageState];
  const waited = failure.timeoutMs ?? durationMs;
  const label = nativeBrowserFailureReason(failure.error);
  // The reason label stays first so saved rows map back to their reason.
  // Only timeouts name a duration: a crash during a navigation did not hit its limit.
  const reason =
    failure.error === "timeout"
      ? `${label}${waited === undefined ? "" : ` after ${formatSingleUnitDuration(waited, true)}`} while ${browserStageWork[failure.stage]}`
      : timeoutFailures.has(failure.error) && failure.timeoutMs !== undefined
        ? `${label} after ${formatSingleUnitDuration(failure.timeoutMs, true)}`
        : failure.error === "unknown"
          ? `${label} while ${browserStageWork[failure.stage]}`
          : failure.error === "page-unresponsive"
            ? `${label} while ${browserStageWork[failure.stage]}, so Alcove closed it`
            : failure.error === "browser-restarted"
              ? `${label} while ${browserStageWork[failure.stage]}, so Alcove restarted it`
              : label;
  return [reason, page].filter(Boolean).join(" · ").slice(0, 300);
}

export function activityFailureReason(
  tool: ProtectedActivity["tool"],
  detail: ProtectedActivityDetail | undefined,
) {
  if (detail?.failure) {
    return detail.failure;
  }
  if (detail?.httpStatus !== undefined && detail.httpStatus >= 400) {
    return `http-${detail.httpStatus}`;
  }
  if (detail?.fetchFailure) {
    return detail.fetchFailure;
  }
  if (detail?.reason) {
    return detail.reason;
  }
  if (tool && isNativeBrowserTool(tool) && detail?.target) {
    // Saved browser rows carry the fixed display label plus optional page context.
    const [label = ""] = detail.target.split(" · ", 1);
    const reason = [
      ...Object.entries(browserFailureLabels),
      ["unknown", "Error not reported"],
    ].find(([, text]) => label === text || label.startsWith(`${text} `))?.[0];
    if (reason) {
      return reason;
    }
  }
  return "not-reported";
}

export function projectNativeBrowserFailure(name: unknown, value: unknown, durationMs?: number) {
  if (
    typeof name === "string" &&
    isNativeBrowserTool(name) &&
    Value.Check(NativeBrowserFailureSchema, value)
  ) {
    return { target: browserFailureText(value, durationMs) };
  }
  return undefined;
}

export function projectNativeBrowserActivity(
  name: unknown,
  toolCallId: unknown,
  status: ProtectedActivity["status"],
  target: unknown,
): ProtectedActivity | undefined {
  const id = projectToolCallId(toolCallId);
  if (!id || typeof name !== "string" || !isNativeBrowserTool(name)) {
    return undefined;
  }
  const safeTarget =
    typeof target === "string" && target.length <= 256 ? detailText(target, 256) : undefined;
  return {
    id,
    kind: "tool",
    label: name,
    tool: name,
    status,
    ...(safeTarget && { detail: { target: safeTarget } }),
  };
}

export function activityForOwner(activity: ProtectedActivity): ProtectedActivity {
  const { tool, detail } = activity;
  if (!tool || activity.label !== tool || !isNativeBrowserTool(tool) || !detail?.target) {
    return activity;
  }
  const { target, ...rest } = detail;
  // Existing clients use `tool` as the row text when it is present.
  const full = `${tool} · ${target}`;
  if (activity.status === "failed") {
    const short = full.length <= 64 ? full : `${tool} · ${target.split(" · ", 1)[0]}`;
    return {
      ...activity,
      label: full.length <= 200 ? full : short,
      tool: short.length <= 64 ? short : tool,
    };
  }
  const label = full.length <= 64 ? full : `${full.slice(0, 63).trimEnd()}…`;
  return { ...activity, label, tool: label, detail: compactDetail(rest) };
}

// Only the host: paths, query strings and fragments can carry secrets or private identifiers.
function detailTarget(value: unknown) {
  if (typeof value !== "string" || value.length > 8192) {
    return undefined;
  }
  const url = URL.parse(value);
  return url && ["https:", "http:"].includes(url.protocol) && url.hostname
    ? detailText(url.host, 300)
    : undefined;
}

function compactDetail(detail: ProtectedActivityDetail) {
  const entries = Object.entries(detail).filter(([, value]) => value !== undefined);
  return entries.length ? (Object.fromEntries(entries) as ProtectedActivityDetail) : undefined;
}

const inputTools = new Set([
  "web_search",
  "sessions_search",
  "memory_search",
  "web_fetch",
  "browser_open",
  "skills_read",
  "file",
]);

/**
 * Reviewed facts from one tool call's arguments. Unlisted tools return before any work, and only
 * the one reviewed field is read, redacted the way the live tool event redacts that argument.
 */
export function projectToolInput(name: unknown, args: unknown) {
  if (typeof name !== "string" || !inputTools.has(name) || !isRecord(args)) {
    return undefined;
  }
  const field = (key: string) => {
    const value = args[key];
    return typeof value === "string" && value.length <= 8192
      ? redactSensitiveFieldValue(key, value)
      : undefined;
  };
  switch (name) {
    case "web_fetch":
    case "browser_open":
      return compactDetail({ target: detailTarget(field("url")) });
    case "skills_read":
      return compactDetail({ skill: detailText(field("name"), 64) });
    case "file":
      return fileActions.has(args.action as ProtectedActivityDetail["action"])
        ? { action: args.action as ProtectedActivityDetail["action"] }
        : undefined;
    default:
      return compactDetail({ query: detailText(field("query"), 200) });
  }
}

const resultCount = (value: unknown) =>
  Array.isArray(value) && value.length <= 1000 ? value.length : undefined;

/** Reviewed facts from a tool result's details, including HTTP status on a failed fetch. */
export function projectToolOutcome(name: unknown, details: unknown) {
  if (!isRecord(details)) {
    return undefined;
  }
  switch (name) {
    case "web_search":
      return compactDetail({ count: resultCount(details.results ?? details.citations) });
    case "sessions_search":
    case "memory_search":
      return compactDetail({ count: resultCount(details.results) });
    case "web_fetch":
      return compactDetail({
        httpStatus:
          typeof details.status === "number" &&
          Number.isInteger(details.status) &&
          details.status >= 100 &&
          details.status <= 599
            ? details.status
            : undefined,
      });
    default:
      return undefined;
  }
}

export function projectConnectorFailure(
  name: unknown,
  details: unknown,
): "unavailable" | undefined {
  // Only the connector adapter's structured outcome counts, never result content or error text.
  if (
    MAIN_CONNECTOR_TOOL_NAMES.some((connector) => connector === name) &&
    isRecord(details) &&
    details.status === "unavailable"
  ) {
    return "unavailable";
  }
  return undefined;
}

// Saved and live rows keep the artifact behind a file name server-side, so reads can drop
// the name once the file is deleted. The id never reaches clients.
const activityFileIds = new WeakMap<ProtectedActivity, string>();

/** The changed file's base name and artifact id, from a committed file mutation result. */
export function projectFileOutcome(name: unknown, details: unknown) {
  if (
    name !== "file" ||
    !Value.Check(ProtectedFileMutationResponseSchema, details) ||
    details.artifact.kind !== "file"
  ) {
    return undefined;
  }
  const file = details.artifact.name.split(/[/\\]/u).at(-1)?.trim().slice(0, 255);
  return file ? { file, fileId: details.artifact.id } : undefined;
}

export function withActivityFile(
  activity: ProtectedActivity,
  outcome: ReturnType<typeof projectFileOutcome>,
) {
  if (outcome) {
    activity.detail = { ...activity.detail, file: outcome.file };
    activityFileIds.set(activity, outcome.fileId);
  }
  return activity;
}

export function copyActivityFile(from: ProtectedActivity, to: ProtectedActivity) {
  const fileId = activityFileIds.get(from);
  if (fileId) {
    activityFileIds.set(to, fileId);
  }
  return to;
}

export function activityFileId(activity: ProtectedActivity) {
  return activity.detail?.file === undefined ? undefined : activityFileIds.get(activity);
}

export function mergeActivityDetail(
  ...details: (ProtectedActivityDetail | undefined)[]
): ProtectedActivityDetail | undefined {
  return compactDetail(Object.assign({}, ...details.filter(Boolean)));
}

/** Shared recipients see which tools ran, not the owner's inputs, results or times. */
export function withoutOwnerActivityDetails(activity: ProtectedActivity) {
  if (activity.label === "Using a tool") {
    delete activity.tool;
  }
  delete activity.finishedAt;
  delete activity.detail;
}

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
      ? copyActivityFile(item, { ...item, durationMs })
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

function source(value: unknown, native = false): Source[] {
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
  if (native) {
    parsed.search = "";
    parsed.hash = "";
  }
  return [
    {
      url: parsed.href,
      title: native ? parsed.hostname : sourceTitle(value.title, parsed.hostname),
    },
  ];
}

export function projectWebSources(records: unknown): Source[] {
  return Array.isArray(records) ? records.slice(0, 20).flatMap((value) => source(value)) : [];
}

export function projectNativeWebSources(urls: string[]): Source[] {
  return urls.flatMap((url) => source({ url }, true));
}

export function projectReplySources(text: string, missingPages: ReadonlySet<string>): Source[] {
  const rendered = markdownToIR(text);
  return rendered.links
    .filter((link) => !isAutoLinkedMarkdownLink(link))
    .slice(0, 20)
    .flatMap((link) => {
      const [page] = projectNativeWebSources([link.href]);
      if (!page || missingPages.has(page.url)) {
        return [];
      }
      return [
        { ...page, title: sourceTitle(rendered.text.slice(link.start, link.end), page.title) },
      ];
    });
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
      sources: projectWebSources(records),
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
