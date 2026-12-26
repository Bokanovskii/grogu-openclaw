import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { readFileWindowFully } from "@openclaw/fs-safe/advanced";
import { safeParseJson } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { fileLogTransport } from "../../src/logging/logger-file-transport.js";

export const protectedApiReasonHeader = "x-alcove-private-api-reason";
/** The server-named request field behind an invalid_request rejection; never a client-supplied key or value. */
export const protectedApiFieldHeader = "x-alcove-private-api-field";
const requestFieldName = /^[A-Za-z][A-Za-z0-9_]{0,39}$/u;
/** Runtime-to-entry handoff so the single outcome-log writer records client failures. The name predates crash and stream records; host and guest release separately, so it stays. */
export const protectedClientFailureHeader = "x-alcove-private-client-rejection";
// Rows written by the #1774 recorder before client failures had their own record.
const legacyClientRejectionReason = "client_response_rejected";
const protectedBase = "/api/protected/v1";
const accessBase = "/request-access/api";
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const reasons = new Set([
  "account_settings_invalid",
  "account_settings_not_saved",
  "activation_interrupted",
  "activation_pending",
  "admission_conflict",
  "agent_unavailable",
  "already_reported",
  "artifact_read_only",
  "artifact_scope_unavailable",
  "attachment_changed",
  "attachment_images_unavailable",
  "attachment_invalid",
  "attachment_not_found",
  "attachment_offset_invalid",
  "attachment_too_large",
  "attachments_unavailable",
  "authoring_bound",
  "authoring_chat",
  "automation_busy",
  "automation_disabled",
  "automation_history_conflict",
  "automation_model_unavailable",
  "automation_unavailable",
  "busy",
  "chat_busy",
  "chat_changed",
  "chat_conflict",
  "chat_history_changed",
  "chat_limit_reached",
  "chat_required",
  "chat_too_long",
  "context_change_unavailable",
  "context_size_unavailable",
  "creation_access_unconfirmed",
  "creation_definition_changed",
  "creation_pending",
  "definition_changed",
  "delivery_pending",
  "development_hidden",
  "directory_changed",
  "directory_visibility_required",
  "edit_limit",
  "file_too_large",
  "forbidden",
  "icon_too_large",
  "icon_unsupported_type",
  "interrupted",
  "invalid",
  "invalid_automation",
  "invalid_cursor",
  "invalid_draft",
  "invalid_encoding",
  "invalid_evidence",
  "invalid_limit",
  "invalid_message",
  "invalid_origin",
  "invalid_range",
  "invalid_request",
  "invalid_time_zone",
  "invalid_title",
  "invite_busy",
  "invite_claimed",
  "invite_identity_mismatch",
  "invite_limit",
  "invite_policy_unavailable",
  "invite_setup_missing",
  "invite_unavailable",
  "limit_exempt",
  "main_history_changed",
  "main_journal_resume_failed",
  "main_required",
  "main_tail_changed",
  "member_inactive",
  "memory_changed",
  "model_account_delegation_unavailable",
  "model_account_grant_revoked",
  "model_account_grant_unavailable",
  "model_account_reconnect_required",
  "model_account_storage_unavailable",
  "model_account_token_check_failed",
  "model_account_token_expired",
  "model_account_token_invalid",
  "model_account_token_permission",
  "model_fallback_changed",
  "model_fallback_unavailable",
  "model_unavailable",
  "native_tool_duplicate",
  "native_tool_not_admitted",
  "native_turn_size",
  "not_found",
  "notification_already_staged",
  "notification_not_requested",
  "notification_not_useful",
  "notification_unmarked",
  "operation_failed",
  "outcome_unavailable",
  "owner_protected",
  "owner_required",
  "owner_unavailable",
  "person_not_found",
  "plan_limit",
  "policy_busy",
  "policy_in_progress",
  "policy_not_retryable",
  "post_connector_source_required",
  "post_destination_unavailable",
  "post_main_reference_required",
  "post_source_unavailable",
  "post_topic_context_changed",
  "post_topic_context_unavailable",
  "precondition_required",
  "preview_mismatch",
  "profile_mismatch",
  "provider_auth_failed",
  "provider_busy",
  "provider_connect_busy",
  "provider_connect_expired",
  "provider_connect_unavailable",
  "provider_credential_expired",
  "provider_credential_required",
  "provider_failed",
  "provider_rate_limited",
  "provider_rejected",
  "provider_timeout",
  "provider_unavailable",
  "push_unavailable",
  "quiet_hours_unavailable",
  "quota_exceeded",
  "rate_limit",
  "read_busy",
  "read_unavailable",
  "receipt_required",
  "release",
  "report_chat_unavailable",
  "report_reply_unavailable",
  "report_unavailable",
  "request_conflict",
  "request_id_ambiguous",
  "request_limit",
  "request_not_found",
  "request_too_large",
  "research_managed",
  "research_unavailable",
  "result_failed",
  "run_chat_read_only",
  "save_failed",
  "scheduler_required",
  "scheduler_unavailable",
  "script_binary_content",
  "script_busy",
  "script_cleanup_pending",
  "script_input_unavailable",
  "script_invalid",
  "script_output_too_large",
  "script_test_unavailable",
  "script_text_range",
  "script_unavailable",
  "script_worker_failed",
  "script_workspace_busy",
  "service_maintenance",
  "session_unavailable",
  "share_not_found",
  "sharing_unavailable",
  "side_unavailable",
  "steering_unavailable",
  "storage_full",
  "storage_unavailable",
  "thinking_unavailable",
  "topic_changed",
  "topic_closed",
  "topic_end_required",
  "topic_history_unavailable",
  "topic_unavailable",
  "travel_oauth_connected",
  "travel_oauth_failed",
  "travel_oauth_unavailable",
  "turn_already_admitted",
  "turn_failed",
  "unauthorized",
  "unavailable",
  "version_conflict",
  "version_mismatch",
  "version_required",
  "widget_immutable",
  "worker_busy",
  "workspace_file_unreadable",
]);
const protectedTemplates = [
  "/account",
  "/account/directory-settings",
  "/account/icon",
  "/account/icon/image",
  "/account/model-defaults",
  "/account/name",
  "/account/personal-connections",
  "/access-invites/complete",
  "/admin/automations",
  "/admin/health",
  "/admin/health/breakdown",
  "/admin/health/runs",
  "/admin/health/runs/:run",
  "/admin/people",
  "/admin/push/test",
  "/admin/reports",
  "/admin/requests",
  "/admin/telemetry",
  "/admin/people/:person/usage",
  "/admin/people/:person/remove",
  "/admin/people/:person/retry-policy",
  "/admin/people/:person/storage-limit",
  "/admin/people/:person/telemetry-access",
  "/admin/reports/:report",
  "/admin/reports/:report/chat",
  "/admin/requests/:request/approve",
  "/admin/requests/:request/deny",
  "/agents",
  "/artifacts",
  "/artifacts/:artifact",
  "/artifacts/:artifact/download",
  "/artifacts/:artifact/widget",
  "/automations",
  "/automations/catalog",
  "/automations/drafts/validate",
  "/automations/inbox",
  "/automations/inbox/read",
  "/automations/inbox/:receipt/read",
  "/automations/public",
  "/automations/public/:automation/runs",
  "/automations/public/:automation/runs/:run",
  "/automations/start",
  "/client-errors",
  "/automations/start/:request",
  "/automations/:automation",
  "/automations/:automation/delete-preview",
  "/automations/:automation/run",
  "/automations/:automation/run-history",
  "/automations/:automation/replies",
  "/chats",
  "/chats/:chat",
  "/chats/:chat/agent",
  "/chats/:chat/artifacts",
  "/chats/:chat/delete-preview",
  "/chats/:chat/feedback",
  "/chats/:chat/files",
  "/chats/:chat/messages/tail",
  "/chats/:chat/responses/:response/feedback",
  "/chats/:chat/responses/:response/reports",
  "/chats/:chat/runs/:run/private-connection-read",
  "/chats/:chat/runs/:run/steer",
  "/chats/:chat/runs/:run/steer/:request",
  "/chats/:chat/runs/:run/stop",
  "/chats/:chat/share",
  "/chats/:chat/share/recipients/:recipient",
  "/chats/:chat/side",
  "/chats/:chat/side/return",
  "/chats/:chat/title",
  "/chats/:chat/turn-diagnostics",
  "/chats/:chat/turns",
  "/chats/:chat/turns/:request",
  "/chats/:chat/widgets/:widget",
  "/conversations/main",
  "/export",
  "/files",
  "/files/:file",
  "/first-turns",
  "/first-turns/:request",
  "/logout",
  "/me",
  "/memory",
  "/memory/:reference",
  "/model-accounts",
  "/model-accounts/github-copilot",
  "/model-accounts/github-copilot/token",
  "/model-accounts/github-copilot/connect",
  "/model-accounts/github-copilot/connect/:attempt",
  "/model-accounts/grants",
  "/model-accounts/grants/:grant",
  "/model-accounts/grants/:grant/limits",
  "/model-fallback",
  "/model-health",
  "/people",
  "/people/:person/icon",
  "/personal-connections/status",
  "/personal-connections/calendar-events",
  "/personal-connections/calendar-events/approval",
  "/personal-connections/calendar-events/choices",
  "/personal-connections/calendar-events/:read",
  "/personal-connections/gmail-search",
  "/personal-connections/gmail",
  "/personal-connections/gmail/callback",
  "/personal-connections/messages-conversation/choices",
  "/personal-connections/recent-messages",
  "/personal-connections/recent-messages/approval",
  "/personal-connections/recent-messages/:read",
  "/personal-connections/seats-aero",
  "/personal-connections/seats-aero/callback",
  "/providers/github-copilot/connect",
  "/providers/github-copilot/connect/:attempt",
  "/providers/github-copilot/connect/:attempt/poll",
  "/providers/github-copilot/models",
  "/push/key",
  "/push/receipt",
  "/push/status",
  "/push/subscribe",
  "/push/unsubscribe",
  "/report-reader/health",
  "/report-reader/reports",
  "/report-reader/reports/:report",
  "/report-reader/telemetry",
  "/research",
  "/research/outcomes",
  "/research/outcomes/:outcome",
  "/research/topics",
  "/research/topics/:topic",
  "/research/topics/:topic/close",
  "/service-status",
  "/shared/chats",
  "/shared/chats/:owner/:chat",
  "/shared/chats/:owner/:chat/artifacts",
  "/shared/chats/:owner/:chat/files/:file",
  "/shared/chats/:owner/:chat/widgets/:widget",
  "/shares/:token/claim",
  "/storage/chats",
  "/widget-measurement",
  "/widget-sandbox",
];
const accessTemplates = [
  "",
  "/edit",
  "/status",
  "/withdraw",
  "/invites/start",
  "/invites/setup",
  "/invites/cancel",
  "/invites/:token",
];
const namespaces = [
  [protectedBase, protectedTemplates],
  [accessBase, accessTemplates],
] as const;
const routeMatchers = namespaces.map(([base, templates]) => ({
  base,
  routes: templates.map((template) => ({
    route: base + template,
    pattern: new RegExp(`^${template.replace(/:[a-z]+/gu, "[^/]+")}$`, "u"),
  })),
}));
const safeRoutes = new Set(
  routeMatchers.flatMap(({ base, routes }) => [
    `${base}/:unmatched`,
    ...routes.map(({ route }) => route),
  ]),
);

function isHttpStatus(status: unknown): status is number {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
}

function isNonSuccessStatus(status: unknown): status is number {
  return isHttpStatus(status) && (status < 200 || status >= 300);
}

export function protectedApiResponseReason(value: unknown): string | undefined {
  return typeof value === "string" && reasons.has(value) ? value : undefined;
}

function routeTemplate(pathname: string) {
  for (const { base, routes } of routeMatchers) {
    if (pathname === base || pathname.startsWith(`${base}/`)) {
      const suffix = pathname.slice(base.length);
      return routes.find(({ pattern }) => pattern.test(suffix))?.route ?? `${base}/:unmatched`;
    }
  }
  return undefined;
}

// One Alcove failure record. Layout reports carry allowlisted measurements, never page or chat content.
type ClientFailure = {
  id?: string;
  kind: ClientFailureKind;
  reason: string;
  error: string;
  method?: string;
  route?: string;
  status?: number;
  schemaPath?: string;
  requestId?: string;
  layout?: NonNullable<ReturnType<typeof clientLayout>>;
  build: string;
  clientAt?: number;
  count: number;
};
type ClientFailureKind = keyof typeof clientFailureReasons;

const clientFailureReasons = {
  response: new Set(["schema_mismatch", "invalid_json", "unexpected_response", "too_large"]),
  stream: new Set([
    "schema_mismatch",
    "invalid_json",
    "not_a_stream",
    "event_order",
    "line_too_large",
    "request_mismatch",
  ]),
  connection: new Set(["network_error", "timeout"]),
  crash: new Set(["uncaught_error", "unhandled_rejection"]),
  layout: new Set(["transcript_overflow"]),
};
const isClientFailureKind = (value: unknown): value is ClientFailureKind =>
  typeof value === "string" && Object.hasOwn(clientFailureReasons, value);
const buildPattern = /^(?:[0-9a-f]{7,40}|dev)$/u;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const requestIdPattern = /^[A-Za-z0-9_-]{8,64}$/u;
// Crash and connection errors carry only the error class name, never its message.
const errorClassPattern = /^[A-Z][A-Za-z]{0,39}$/u;
const schemaSegment = /^[a-z][A-Za-z]{0,39}$/u;

// Instance paths may carry record keys or array positions; keep only schema field names.
function schemaPathTemplate(value: string) {
  const segments = value.split("/").slice(1, 13);
  return segments.length === 0
    ? ""
    : `/${segments.map((part) => (schemaSegment.test(part) || part === ":n" ? part : /^\d+$/u.test(part) ? ":n" : ":key")).join("/")}`;
}

const optional = <T>(value: unknown, valid: (value: unknown) => value is T) =>
  value === undefined || valid(value);

const layoutLowest = new Set([
  "none",
  "frame",
  "measurement_frame",
  "hidden",
  "absolute",
  "fixed",
  "other",
]);
const maxLayoutPixels = 10_000_000;
const isLayoutPosition = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= maxLayoutPixels;
const isLayoutSize = (value: unknown): value is number => isLayoutPosition(value) && value >= 0;

function clientLayout(input: unknown) {
  if (!isRecord(input)) {
    return undefined;
  }
  const {
    scrollHeight,
    clientHeight,
    scrollTop,
    paddingBottom,
    lastContentBottom,
    composerTop,
    viewportHeight,
    viewportTop,
    frameTop,
    frameHeight,
    streaming,
    visible,
    lowest,
  } = input;
  if (
    !isLayoutSize(scrollHeight) ||
    !isLayoutSize(clientHeight) ||
    !isLayoutPosition(scrollTop) ||
    !isLayoutSize(paddingBottom) ||
    !isLayoutPosition(lastContentBottom) ||
    !isLayoutPosition(composerTop) ||
    !isLayoutSize(viewportHeight) ||
    !isLayoutPosition(viewportTop) ||
    !optional(frameTop, isLayoutPosition) ||
    !optional(frameHeight, isLayoutSize) ||
    (frameTop === undefined) !== (frameHeight === undefined) ||
    typeof streaming !== "boolean" ||
    typeof visible !== "boolean" ||
    typeof lowest !== "string" ||
    !layoutLowest.has(lowest)
  ) {
    return undefined;
  }
  return {
    scrollHeight,
    clientHeight,
    scrollTop,
    paddingBottom,
    lastContentBottom,
    composerTop,
    viewportHeight,
    viewportTop,
    streaming,
    visible,
    lowest,
    ...(frameTop !== undefined && frameHeight !== undefined && { frameTop, frameHeight }),
  };
}

function clientFailure(input: unknown): ClientFailure | undefined {
  if (!isRecord(input)) {
    return undefined;
  }
  // Alcove builds before the generic record report only response schema mismatches, without kind or reason.
  const { kind = "response", reason = "schema_mismatch", id, clientAt, count = 1 } = input;
  const { method, path: failedPath, status, schemaPath, error, build, requestId } = input;
  if (
    !isClientFailureKind(kind) ||
    typeof reason !== "string" ||
    !clientFailureReasons[kind].has(reason) ||
    !optional(id, (value): value is string => typeof value === "string" && idPattern.test(value)) ||
    !optional(
      clientAt,
      (value): value is number => Number.isSafeInteger(value) && Number(value) > 0,
    ) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 10_000 ||
    typeof error !== "string" ||
    error.length === 0 ||
    ((kind === "crash" || kind === "connection") && !errorClassPattern.test(error)) ||
    typeof build !== "string" ||
    !buildPattern.test(build) ||
    !optional(
      requestId,
      (value): value is string => typeof value === "string" && requestIdPattern.test(value),
    ) ||
    !optional(
      schemaPath,
      (value): value is string =>
        typeof value === "string" && (value.startsWith("/") || value === "") && value.length <= 512,
    )
  ) {
    return undefined;
  }
  const layout = kind === "layout" ? clientLayout(input.layout) : undefined;
  if (
    kind === "layout" &&
    (!layout ||
      error !== "TranscriptOverflow" ||
      schemaPath !== undefined ||
      requestId !== undefined)
  ) {
    return undefined;
  }
  let route: string | undefined;
  if (kind !== "crash" && kind !== "layout") {
    if (
      typeof method !== "string" ||
      !methods.has(method) ||
      typeof failedPath !== "string" ||
      failedPath.length > 2048 ||
      (kind === "connection" ? status !== undefined : !isHttpStatus(status))
    ) {
      return undefined;
    }
    route = routeTemplate(URL.parse(failedPath, "http://alcove.invalid")?.pathname ?? "");
    if (!route || !safeRoutes.has(route)) {
      return undefined;
    }
  } else if (method !== undefined || failedPath !== undefined || status !== undefined) {
    return undefined;
  }
  return {
    ...(id !== undefined && { id }),
    kind,
    reason,
    error: error.replace(/[^\x20-\x7e]/gu, "?").slice(0, 200),
    ...(route !== undefined && { method: method as string, route }),
    ...(typeof status === "number" && { status }),
    ...(schemaPath !== undefined && { schemaPath: schemaPathTemplate(schemaPath) }),
    ...(requestId !== undefined && { requestId }),
    ...(layout !== undefined && { layout }),
    build,
    ...(clientAt !== undefined && { clientAt }),
    count,
  };
}

/** Validates an Alcove failure report and returns the bounded header value, if valid. */
export function encodeProtectedClientFailure(input: unknown) {
  const failure = clientFailure(input);
  return failure && Buffer.from(JSON.stringify(failure)).toString("base64url");
}

const logName = "api-response-outcomes.log";
const maxLogBytes = 512 * 1024;
const outcomeLog = (stateDir: string) => path.join(stateDir, "logs", logName);

export function recordProtectedApiResponse(
  stateDir: string,
  pathname: string,
  method: string | undefined,
  status: number,
  reason: string | null | undefined,
  elapsed: number,
  field?: string,
) {
  if (!isNonSuccessStatus(status)) {
    return;
  }
  const route = routeTemplate(pathname);
  if (!route) {
    return;
  }
  fileLogTransport.enqueue({
    file: outcomeLog(stateDir),
    hostname: "grogu",
    maxFileBytes: maxLogBytes,
    payload: `${JSON.stringify({
      at: Date.now(),
      method: method && methods.has(method) ? method : "OTHER",
      route,
      status,
      reason: protectedApiResponseReason(reason) ?? "http_status",
      ...(field && requestFieldName.test(field) && { field }),
      latencyMs: Math.max(0, Math.round(elapsed)),
    })}\n`,
  });
}

const storedClientFailure = (row: Record<string, unknown>) =>
  clientFailure({ ...row, path: row.route });

export function recordProtectedClientFailure(stateDir: string, encoded: string) {
  const value = safeParseJson(Buffer.from(encoded, "base64url").toString("utf8"));
  const failure = isRecord(value) ? storedClientFailure(value) : undefined;
  if (!failure) {
    return;
  }
  fileLogTransport.enqueue({
    file: outcomeLog(stateDir),
    hostname: "grogu",
    maxFileBytes: maxLogBytes,
    payload: `${JSON.stringify({ at: Date.now(), source: "client", ...failure })}\n`,
  });
}

export async function readProtectedApiResponses(stateDir: string, from: number, to: number) {
  const file = await open(
    outcomeLog(stateDir),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error;
    }
  });
  const groups = new Map<
    string,
    {
      method: string;
      route: string;
      status: number;
      reason: string;
      count: number;
      maxLatencyMs: number;
    }
  >();
  const clientFailures = new Map<
    string,
    Omit<ClientFailure, "id" | "clientAt"> & { lastAt: number }
  >();
  const clientIds = new Set<string>();
  let oldestRecordedAt: number | null = null;
  let dropped = false;
  if (file) {
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) {
        throw new Error("The API outcome log is not a regular file.");
      }
      const size = Math.min(info.size, maxLogBytes);
      const bytes = Buffer.alloc(size);
      const bytesRead = await readFileWindowFully(file, bytes, info.size - size);
      dropped = bytesRead !== size;
      const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
      if (info.size > size) {
        lines.shift();
        dropped = true;
      }
      lines.pop();
      for (const line of lines) {
        const row = safeParseJson(line);
        if (!isRecord(row)) {
          dropped = true;
          continue;
        }
        const { at, latencyMs, method, route, status, reason, source } = row;
        if (typeof at !== "number" || !Number.isSafeInteger(at)) {
          dropped = true;
          continue;
        }
        if (source === "client" || reason === legacyClientRejectionReason) {
          const failure = storedClientFailure(
            source === "client" ? row : { ...row, reason: undefined },
          );
          if (!failure) {
            dropped = true;
            continue;
          }
          oldestRecordedAt = Math.min(oldestRecordedAt ?? at, at);
          // A client resends a queued record whose 204 it missed; the first accepted copy counts.
          if (at < from || at > to || (failure.id && clientIds.has(failure.id))) {
            continue;
          }
          if (failure.id) {
            clientIds.add(failure.id);
          }
          const { id: _id, clientAt: _clientAt, count, ...fields } = failure;
          const key = JSON.stringify([
            fields.kind,
            fields.reason,
            fields.method,
            fields.route,
            fields.status,
            fields.schemaPath,
          ]);
          const group = clientFailures.get(key);
          const requestId = fields.requestId ?? group?.requestId;
          clientFailures.set(key, {
            ...fields,
            ...(requestId !== undefined && { requestId }),
            count: (group?.count ?? 0) + count,
            lastAt: Math.max(group?.lastAt ?? at, at),
          });
          continue;
        }
        if (
          typeof latencyMs !== "number" ||
          !Number.isSafeInteger(latencyMs) ||
          latencyMs < 0 ||
          typeof method !== "string" ||
          (method !== "OTHER" && !methods.has(method)) ||
          typeof route !== "string" ||
          !safeRoutes.has(route) ||
          !isNonSuccessStatus(status) ||
          typeof reason !== "string" ||
          (reason !== "http_status" && !reasons.has(reason))
        ) {
          dropped = true;
          continue;
        }
        oldestRecordedAt = Math.min(oldestRecordedAt ?? at, at);
        if (at < from || at > to) {
          continue;
        }
        const key = JSON.stringify([method, route, status, reason]);
        const group = groups.get(key) ?? {
          method,
          route,
          status,
          reason,
          count: 0,
          maxLatencyMs: 0,
        };
        group.count += 1;
        group.maxLatencyMs = Math.max(group.maxLatencyMs, latencyMs);
        groups.set(key, group);
      }
    } finally {
      await file.close();
    }
  }
  return {
    oldestRecordedAt,
    dropped,
    groups: [...groups.values()],
    clientFailures: [...clientFailures.values()],
  };
}
