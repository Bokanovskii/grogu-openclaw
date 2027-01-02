import { randomUUID } from "node:crypto";
import {
  isProtectedSendFailureEvent,
  protectedSendFailureCodes,
} from "@openclaw/gateway-protocol/protected";
import { safeParseJson } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";

export const protectedApiReasonHeader = "x-alcove-private-api-reason";
/** The server-named request field behind an invalid_request rejection; never a client-supplied key or value. */
export const protectedApiFieldHeader = "x-alcove-private-api-field";
const requestFieldName = /^[A-Za-z][A-Za-z0-9_]{0,39}$/u;
/** Private runtime-to-entry response metadata, stripped at the public listener. */
export const protectedClientFailureHeader = "x-alcove-private-client-rejection";
export const protectedApiTraceHeader = "x-alcove-private-api-trace";
export const protectedApiRequestIdHeader = "x-alcove-private-api-request-id";
export const protectedApiTestHeader = "x-alcove-private-api-test";
export const protectedApiReconnectHeader = "x-alcove-private-api-reconnect";
export const modelAccountReconnectReason = z.enum([
  "expired",
  "not_connected",
  "permission_changed",
  "account_changed",
]);
export type ModelAccountReconnectReason = z.infer<typeof modelAccountReconnectReason>;
const protectedBase = "/api/protected/v1";
const accessBase = "/request-access/api";
export const protectedChatWarmPath = "/chat-warm";
const automationPublicationActions = ["publication", "follow", "notifications"];
const automationHowToCheckActions = ["history", "restore"];
export const protectedAutomationPublicationRoute = new RegExp(
  `^/automations/([^/]+)/(${automationPublicationActions.join("|")})$`,
  "u",
);
export const protectedAutomationHowToCheckRoute = new RegExp(
  `^/automations/([^/]+)/how-to-check/(${automationHowToCheckActions.join("|")})$`,
  "u",
);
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
  "how_to_check_version_not_found",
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
  "method_not_allowed",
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
  "post_conflict",
  "post_connector_source_required",
  "post_destination_unavailable",
  "post_isolated_destination",
  "post_main_reference_required",
  "post_not_due",
  "post_outcome_unconfirmed",
  "post_self",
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
  "run_stream_ended",
  "run_stream_unavailable",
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
  "topic_checker_unavailable",
  "topic_closed",
  "topic_history_unavailable",
  "topic_link_conflict",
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
  "workspace_file_unavailable",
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
  "/access-proof",
  "/access-invites/complete",
  "/admin/access-invites",
  "/admin/access-invites/:invite",
  "/admin/access-invites/:invite/reconcile",
  "/admin/automations",
  "/admin/health",
  "/admin/health/breakdown",
  "/admin/health/runs",
  "/admin/health/runs/:run",
  "/admin/people",
  "/admin/push/key",
  "/admin/push/status",
  "/admin/push/subscribe",
  "/admin/push/test",
  "/admin/push/unsubscribe",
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
  "/artifacts/:artifact/share",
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
  ...automationPublicationActions.map((action) => `/automations/:automation/${action}`),
  ...automationHowToCheckActions.map((action) => `/automations/:automation/how-to-check/${action}`),
  "/automations/:automation/run",
  "/automations/:automation/run-history",
  "/automations/:automation/replies",
  "/chat-activity",
  protectedChatWarmPath,
  "/chats",
  "/chats/search",
  "/chats/:chat",
  "/chats/:chat/agent",
  "/chats/:chat/artifacts",
  "/chats/:chat/delete-preview",
  "/chats/:chat/feedback",
  "/chats/:chat/files",
  "/chats/:chat/messages/tail",
  "/chats/:chat/responses/:response/feedback",
  "/reports",
  "/chats/:chat/runs/:run/private-connection-read",
  "/chats/:chat/runs/:run/steer",
  "/chats/:chat/runs/:run/steer/:request",
  "/chats/:chat/runs/:run/stop",
  "/chats/:chat/runs/:run/stream",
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
  "/model-accounts/test-grant-recipient",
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
  "/personal-connections/messages-conversation",
  "/personal-connections/messages-conversation/approval",
  "/personal-connections/messages-conversation/choices",
  "/personal-connections/messages-conversation/:read",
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
  "/shared/chats/:owner/:chat/artifacts/:artifact",
  "/shared/chats/:owner/:chat/artifacts/:artifact/download",
  "/shared/chats/:owner/:chat/artifacts/:artifact/widget",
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
  ["/files", ["/", "/saved/", "/:chat/", "/:file"]],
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

// One Alcove failure record: a response or stream it could not read, a request that never reached the server, or an
// app crash. Fields are reporter codes, static schema text and class names only, never values or chat content.
type ClientFailure = Partial<z.infer<typeof crashLocation>> & {
  id?: string;
  kind: ClientFailureKind;
  reason: string;
  error: string;
  method?: string;
  route?: string;
  status?: number;
  schemaPath?: string;
  requestId?: string;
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
};
const isClientFailureKind = (value: unknown): value is ClientFailureKind =>
  typeof value === "string" && Object.hasOwn(clientFailureReasons, value);
const buildPattern = /^(?:[0-9a-f]{7,40}|dev)$/u;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const requestIdPattern = /^[A-Za-z0-9_-]{8,64}$/u;
const errorClassPattern = /^[A-Z][A-Za-z]{0,39}$/u;
const schemaSegment = /^[a-z][A-Za-z]{0,39}$/u;
const crashCoordinate = z.int().min(1).max(9_999_999);
const crashLocation = z.object({
  file: z.string().regex(/^[A-Za-z0-9_-]{1,100}\.js$/u),
  line: crashCoordinate,
  column: crashCoordinate,
});
function clientCrashLocation(input: Record<string, unknown>) {
  return input.kind === "crash" ? crashLocation.safeParse(input).data : undefined;
}

// Preserve schema-shaped segments and template array positions and other keys.
function schemaPathTemplate(value: string) {
  const segments = value.split("/").slice(1, 13);
  return segments.length === 0
    ? ""
    : `/${segments.map((part) => (schemaSegment.test(part) || part === ":n" ? part : /^\d+$/u.test(part) ? ":n" : ":key")).join("/")}`;
}

const optional = <T>(value: unknown, valid: (value: unknown) => value is T) =>
  value === undefined || valid(value);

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
  let route: string | undefined;
  if (kind !== "crash") {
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
    ...clientCrashLocation(input),
    error: error.replace(/[^\x20-\x7e]/gu, "?").slice(0, 200),
    ...(route !== undefined && { method: method as string, route }),
    ...(typeof status === "number" && { status }),
    ...(schemaPath !== undefined && { schemaPath: schemaPathTemplate(schemaPath) }),
    ...(requestId !== undefined && { requestId }),
    build,
    ...(clientAt !== undefined && { clientAt }),
    count,
  };
}

/** Validates an Alcove failure report and returns the bounded header value, if valid. */
export function encodeProtectedClientFailure(input: unknown) {
  const failure = isProtectedSendFailureEvent(input) ? input : clientFailure(input);
  return failure && Buffer.from(JSON.stringify(failure)).toString("base64url");
}

const allowed = (values: ReadonlySet<string>) => z.string().refine((value) => values.has(value));
const statusCode = z.int().min(100).max(599);
const failureIdentity = {
  failure_id: z.string().regex(idPattern),
  at_ms: z.int().nonnegative(),
  trace_id: z.string().regex(idPattern).nullable(),
  count: z.int().positive(),
  test_traffic: z.literal(1).optional(),
};
export const hostFailureReasons = z.enum([
  "entry_start_failed",
  "entry_listener_failed",
  "runtime_start_failed",
  "runtime_storage_unavailable",
  "runtime_listener_failed",
  "runtime_scheduler_failed",
  "tunnel_not_ready",
  "tunnel_probe_unreachable",
  "worker_panic_out-of-memory",
  "worker_panic_init-exit",
  "worker_panic_fatal-exception",
  "worker_panic_root-mount",
  "worker_panic_hung-task",
  "worker_panic_lockup",
  "worker_panic_unclassified",
  "worker_oom_kill",
  "worker_storage_image-open-io",
  "worker_storage_image-unlink-io",
  "worker_storage_block-io",
  "worker_storage_buffer-io",
  "worker_storage_ext4-error",
  "worker_storage_journal-abort",
]);
export const protectedFailure = z.discriminatedUnion("kind", [
  z
    .strictObject({
      ...failureIdentity,
      kind: z.literal("http"),
      route: allowed(safeRoutes),
      method: allowed(new Set([...methods, "OTHER"])),
      status: statusCode.refine(isNonSuccessStatus),
      reason: z.union([z.literal("http_status"), allowed(reasons)]),
      reconnect_reason: modelAccountReconnectReason.optional(),
      field: z.string().regex(requestFieldName).nullable(),
      latency_ms: z.int().nonnegative(),
      request_id: z.string().regex(idPattern).optional(),
    })
    .refine(
      ({ status, reason, reconnect_reason }) =>
        reconnect_reason === undefined ||
        (status === 401 && reason === "model_account_reconnect_required"),
    ),
  z
    .strictObject({
      ...failureIdentity,
      kind: z.enum(["crash", "connection", "response", "stream"]),
      reason: z.string(),
      error: z.string().regex(errorClassPattern).nullable(),
      route: allowed(safeRoutes).nullable(),
      method: allowed(methods).nullable(),
      status: statusCode.nullable(),
      schema_path: z
        .string()
        .refine((value) => schemaPathTemplate(value) === value)
        .nullable(),
      request_id: z.string().regex(requestIdPattern).nullable(),
      build: z.string().regex(buildPattern),
      ...crashLocation.partial().shape,
    })
    .refine(
      ({ kind, reason, error, method, route, status, count, trace_id, file, line, column }) =>
        clientFailureReasons[kind].has(reason) &&
        count <= 10_000 &&
        trace_id === null &&
        ((file === undefined && line === undefined && column === undefined) ||
          (kind === "crash" && file !== undefined && line !== undefined && column !== undefined)) &&
        (kind === "crash" ? !method && !route : Boolean(method && route)) &&
        (kind === "crash" || kind === "connection"
          ? status === null && error !== null
          : status !== null),
    ),
  z
    .strictObject({
      ...failureIdentity,
      kind: z.literal("send"),
      trace_id: z.null(),
      count: z.literal(1),
      reason: z.enum(protectedSendFailureCodes),
      status: statusCode.min(400).nullable(),
      build: z.string().regex(buildPattern),
    })
    .refine(({ reason, status }) => (reason === "http_error") === (status !== null)),
  z.strictObject({
    ...failureIdentity,
    kind: z.literal("host"),
    trace_id: z.null(),
    reason: hostFailureReasons,
  }),
]);
export type ProtectedFailure = z.infer<typeof protectedFailure>;
export type ProtectedHostFailureReason = z.infer<typeof hostFailureReasons>;

export function protectedApiFailure(
  pathname: string,
  method: string | undefined,
  status: number,
  reason: string | null | undefined,
  elapsed: number,
  field?: string,
  traceId?: string,
  requestId?: string,
  testTraffic = false,
  reconnect?: string,
): ProtectedFailure | undefined {
  if (!isNonSuccessStatus(status)) {
    return;
  }
  const route = routeTemplate(pathname);
  if (!route) {
    return;
  }
  const reconnectReason =
    status === 401 && reason === "model_account_reconnect_required"
      ? modelAccountReconnectReason.safeParse(reconnect).data
      : undefined;
  return {
    failure_id: randomUUID(),
    at_ms: Date.now(),
    trace_id: traceId && idPattern.test(traceId) ? traceId : null,
    count: 1,
    kind: "http",
    method: method && methods.has(method) ? method : "OTHER",
    route,
    status,
    reason: protectedApiResponseReason(reason) ?? "http_status",
    field: field && requestFieldName.test(field) ? field : null,
    latency_ms: Math.max(0, Math.round(elapsed)),
    ...(requestId && idPattern.test(requestId) && { request_id: requestId }),
    ...(testTraffic && { test_traffic: 1 }),
    ...(reconnectReason && { reconnect_reason: reconnectReason }),
  };
}

export function protectedAppFailure(
  encoded: string,
  testTraffic = false,
): ProtectedFailure | undefined {
  const value = safeParseJson(Buffer.from(encoded, "base64url").toString("utf8"));
  if (!isRecord(value)) {
    return;
  }
  if (isProtectedSendFailureEvent(value)) {
    return {
      failure_id: value.id,
      kind: "send",
      trace_id: null,
      reason: value.code,
      status: value.code === "http_error" ? value.httpStatus : null,
      at_ms: Math.min(value.clientAt, Date.now()),
      build: value.build,
      count: 1,
      ...(testTraffic && { test_traffic: 1 }),
    };
  }
  const parsed = protectedFailure.safeParse({
    failure_id: value.id ?? randomUUID(),
    at_ms: Date.now(),
    trace_id: null,
    kind: value.kind,
    reason: value.reason,
    error:
      typeof value.error === "string" && errorClassPattern.test(value.error) ? value.error : null,
    route: value.route ?? null,
    method: value.method ?? null,
    status: value.status ?? null,
    schema_path: typeof value.schemaPath === "string" ? schemaPathTemplate(value.schemaPath) : null,
    request_id: value.requestId ?? null,
    build: value.build,
    count: value.count,
    ...clientCrashLocation(value),
    ...(testTraffic && { test_traffic: 1 }),
  });
  return parsed.data?.kind === "http" || parsed.data?.kind === "host" ? undefined : parsed.data;
}
