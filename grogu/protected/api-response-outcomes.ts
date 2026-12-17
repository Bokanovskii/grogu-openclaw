import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { readFileWindowFully } from "@openclaw/fs-safe/advanced";
import { safeParseJson } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { fileLogTransport } from "../../src/logging/logger-file-transport.js";

export const protectedApiReasonHeader = "x-alcove-private-api-reason";
const protectedBase = "/api/protected/v1";
const accessBase = "/request-access/api";
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const reasons = new Set([
  "already_reported",
  "attachment_invalid",
  "attachment_not_found",
  "attachment_too_large",
  "automation_busy",
  "automation_disabled",
  "busy",
  "chat_busy",
  "chat_changed",
  "chat_conflict",
  "chat_limit_reached",
  "file_too_large",
  "forbidden",
  "invalid_origin",
  "invalid_range",
  "invalid_request",
  "member_inactive",
  "not_found",
  "operation_failed",
  "owner_required",
  "precondition_required",
  "provider_busy",
  "provider_failed",
  "provider_rate_limited",
  "provider_rejected",
  "provider_timeout",
  "quota_exceeded",
  "request_too_large",
  "research_unavailable",
  "scheduler_unavailable",
  "service_maintenance",
  "session_unavailable",
  "storage_full",
  "storage_unavailable",
  "turn_already_admitted",
  "unauthorized",
  "unavailable",
  "version_conflict",
  "version_mismatch",
  "version_required",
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
  "/admin/people",
  "/admin/push/test",
  "/admin/reports",
  "/admin/requests",
  "/admin/telemetry",
  "/admin/people/:person/usage",
  "/admin/people/:person/remove",
  "/admin/people/:person/retry-policy",
  "/admin/people/:person/storage-limit",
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

function isNonSuccessStatus(status: unknown): status is number {
  return (
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599 &&
    (status < 200 || status >= 300)
  );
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
      latencyMs: Math.max(0, Math.round(elapsed)),
    })}\n`,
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
        const { at, latencyMs, method, route, status, reason } = row;
        if (
          typeof at !== "number" ||
          !Number.isSafeInteger(at) ||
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
        group.count++;
        group.maxLatencyMs = Math.max(group.maxLatencyMs, latencyMs);
        groups.set(key, group);
      }
    } finally {
      await file.close();
    }
  }
  return { oldestRecordedAt, dropped, groups: [...groups.values()] };
}
