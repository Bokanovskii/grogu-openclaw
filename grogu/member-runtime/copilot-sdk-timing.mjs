import { constants } from "node:fs";
import { mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const sdkTimingPhases = Object.freeze(
  /** @type {const} */ ([
    "session.first_turn",
    "session.mcp_startup_wait",
    "session.provisioning",
    "session.timing.attempt_cache_control",
    "session.timing.attempt_incremental_input",
    "session.timing.attempt_message_assembly",
    "session.timing.attempt_pre_request",
    "session.timing.attempt_request_capture",
    "session.timing.auth_owner_admission",
    "session.timing.connector_credential_resolution",
    "session.timing.content_exclusion_policy_resolution",
    "session.timing.content_exclusion_preparation",
    "session.timing.context_assembly",
    "session.timing.context_budget_tool_estimate",
    "session.timing.context_command_initialization",
    "session.timing.custom_agent_loading",
    "session.timing.describe_client_model_catalog",
    "session.timing.exp_resolve",
    "session.timing.github_iq_read",
    "session.timing.github_mcp_authentication",
    "session.timing.http_client_acquisition",
    "session.timing.http_request_template_initialization",
    "session.timing.lsp_initialization",
    "session.timing.mcp",
    "session.timing.mcp_bridge_reconciliation",
    "session.timing.mcp_cached_token_adoption",
    "session.timing.mcp_catalog",
    "session.timing.mcp_config_preflight",
    "session.timing.mcp_config_read_attempt",
    "session.timing.mcp_initialization",
    "session.timing.mcp_loki_auth_policy",
    "session.timing.mcp_projection_load",
    "session.timing.mcp_projection_normalize",
    "session.timing.mcp_registry_policy",
    "session.timing.mcp_registry_repository",
    "session.timing.mcp_snapshot_publication",
    "session.timing.model_catalog",
    "session.timing.model_http_response_headers_to_first_output",
    "session.timing.model_http_to_response_headers",
    "session.timing.model_request_preparation",
    "session.timing.model_resolution",
    "session.timing.model_websocket_connect",
    "session.timing.model_websocket_to_first_output",
    "session.timing.persistence",
    "session.timing.policy_auth",
    "session.timing.pre_request_compaction",
    "session.timing.prompt_cache_prefix_capture",
    "session.timing.prompt_environment",
    "session.timing.proxy_resolution",
    "session.timing.resolve_current_auth_info",
    "session.timing.security_review_opt_in",
    "session.timing.session_update_options_auth",
    "session.timing.skill_catalog_load",
    "session.timing.skill_catalog_parse",
    "session.timing.skills",
    "session.timing.skills_custom_agents",
    "session.timing.skills_loading",
    "session.timing.system_message_inputs",
    "session.timing.turn_preparation",
  ]),
);
const knownPhases = new Set(sdkTimingPhases);
export const maxSdkTimingSpans = 96;
export const maxSdkTimingMs = 120_000;
const maxTraceBytes = 4 * 1024 * 1024;
// The runtime exports a turn's request spans together just after the turn settles.
const requestSpanPolls = 25;
const requestSpanPollMs = 10;

function isRequestSpan(phase) {
  return (
    phase.startsWith("session.timing.attempt_") ||
    phase.startsWith("session.timing.model_http_") ||
    phase.startsWith("session.timing.model_websocket_")
  );
}

function timestamp(value) {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !Number.isSafeInteger(value[0]) ||
    !Number.isSafeInteger(value[1]) ||
    value[0] < 0 ||
    value[1] < 0 ||
    value[1] >= 1e9
  ) {
    return Number.NaN;
  }
  return value[0] * 1000 + value[1] / 1e6;
}

function project(input, origin, live) {
  const spans = [];
  const lines = input.split("\n");
  if (live) {
    // The last row may still be in flight, and reclamation can cut an older row.
    lines.pop();
  }
  for (const line of lines) {
    if (!line) {
      continue;
    }
    let row;
    try {
      row = JSON.parse(line);
    } catch (error) {
      if (!live || !(error instanceof SyntaxError)) {
        throw error;
      }
      continue;
    }
    if (row?.type !== "span" || !knownPhases.has(row.name)) {
      continue;
    }
    const start = timestamp(row.startTime);
    const startMs = Math.round(start - origin);
    const durationMs = Math.round(timestamp(row.endTime) - start);
    if (
      !(
        startMs >= 0 &&
        startMs <= maxSdkTimingMs &&
        durationMs >= 0 &&
        durationMs <= maxSdkTimingMs
      )
    ) {
      continue;
    }
    spans.push({ phase: row.name, startMs, durationMs });
  }
  spans.sort((a, b) => a.startMs - b.startMs);
  return spans;
}

export async function createNativeSdkTiming(scratch) {
  const origin = Date.now();
  const started = performance.now();
  const directory = await mkdtemp(join(scratch, "alcove-sdk-"));
  const filePath = join(directory, "trace.jsonl");
  const unavailable = { status: "unavailable" };
  return {
    telemetry: { exporterType: "file", filePath, captureContent: false },
    startSend() {
      return Math.round(performance.now() - started);
    },
    async report(
      sendMs,
      bufferedWarm = false,
      {
        sdkSendMs,
        sdkSendStartMs,
        firstMessageSaveStartedMs,
        firstMessageSavedMs,
        firstMessageAcknowledgedMs,
        firstMessageContinuationMs,
        firstPublicDeltaMs,
        firstPublicTextMs,
        firstPublicReasoningMs,
        imageCompactionStartedMs,
        imageCompactionSettledMs,
        modelSettingsMs,
        toolBindingMs,
        turnWindow = false,
        awaitRequestSpans = false,
      } = {},
    ) {
      const windowStart = turnWindow ? sendMs : 0;
      const sendOffset = sendMs - windowStart;
      const boundary = {
        sendMs: sendOffset,
        ...(sdkSendStartMs >= sendMs &&
          sdkSendStartMs - windowStart <= maxSdkTimingMs && {
            sdkSendStartMs: sdkSendStartMs - windowStart,
          }),
        ...(sdkSendMs >= sendMs &&
          sdkSendMs - windowStart <= maxSdkTimingMs && {
            sdkSendMs: sdkSendMs - windowStart,
            ...(firstPublicDeltaMs >= sdkSendMs &&
              firstPublicDeltaMs - windowStart <= maxSdkTimingMs && {
                firstPublicDeltaMs: firstPublicDeltaMs - windowStart,
                ...(firstPublicTextMs >= firstPublicDeltaMs &&
                  firstPublicTextMs - windowStart <= maxSdkTimingMs && {
                    firstPublicTextMs: firstPublicTextMs - windowStart,
                  }),
                ...(firstPublicReasoningMs >= firstPublicDeltaMs &&
                  firstPublicReasoningMs - windowStart <= maxSdkTimingMs && {
                    firstPublicReasoningMs: firstPublicReasoningMs - windowStart,
                  }),
              }),
          }),
      };
      for (const [name, at] of Object.entries({
        firstMessageSaveStartedMs,
        firstMessageSavedMs,
        firstMessageAcknowledgedMs,
        firstMessageContinuationMs,
      })) {
        if (at >= sdkSendMs && at - windowStart <= maxSdkTimingMs) {
          boundary[name] = at - windowStart;
        }
      }
      // Image compaction runs before the SDK send starts.
      if (
        imageCompactionStartedMs >= sendMs &&
        imageCompactionStartedMs - windowStart <= maxSdkTimingMs
      ) {
        boundary.imageCompactionStartedMs = imageCompactionStartedMs - windowStart;
        if (
          imageCompactionSettledMs >= imageCompactionStartedMs &&
          imageCompactionSettledMs - windowStart <= maxSdkTimingMs
        ) {
          boundary.imageCompactionSettledMs = imageCompactionSettledMs - windowStart;
        }
      }
      const setupDurations = Object.fromEntries(
        Object.entries({ modelSettingsMs, toolBindingMs }).filter(
          ([, duration]) => duration >= 0 && duration <= maxSdkTimingMs,
        ),
      );
      const noSpans =
        turnWindow || boundary.sdkSendMs !== undefined
          ? {
              status: "boundaries",
              // Without spans the wire format uses Send, not worker startup, as zero.
              ...Object.fromEntries(
                Object.entries(boundary).map(([field, at]) => [field, at - sendOffset]),
              ),
              ...setupDurations,
              spans: [],
            }
          : unavailable;
      const read = async () => {
        const file = await open(
          filePath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        let input = "";
        try {
          const info = await file.stat();
          if (!info.isFile() || info.size === 0 || info.size > maxTraceBytes) {
            return [];
          }
          const stream = file.createReadStream({
            end: info.size - 1,
            autoClose: false,
            encoding: "utf8",
          });
          for await (const chunk of stream) {
            input += chunk;
          }
        } finally {
          await file.close();
        }
        return project(input, origin + windowStart, turnWindow);
      };
      try {
        if (!(sendMs >= 0 && sendOffset <= maxSdkTimingMs)) {
          return unavailable;
        }
        let spans = await read();
        // Wait only once the export has begun; an empty trace must not hold back the reply.
        if (awaitRequestSpans && spans.length && boundary.sdkSendStartMs !== undefined) {
          for (
            let poll = 0;
            poll < requestSpanPolls &&
            !spans.some(
              ({ phase, startMs }) => isRequestSpan(phase) && startMs >= boundary.sdkSendStartMs,
            );
            poll++
          ) {
            await delay(requestSpanPollMs);
            spans = await read();
          }
        }
        if (!spans.length) {
          return noSpans;
        }
        const bounded = spans.slice(0, maxSdkTimingSpans);
        if (spans.length > maxSdkTimingSpans && boundary.sdkSendStartMs !== undefined) {
          const firstHttp = spans.find(
            ({ phase, startMs }) =>
              phase === "session.timing.model_http_to_response_headers" &&
              startMs >= boundary.sdkSendStartMs,
          );
          if (firstHttp && !bounded.includes(firstHttp)) {
            bounded[bounded.length - 1] = firstHttp;
          }
        }
        return {
          status: spans.length > maxSdkTimingSpans ? "truncated" : "recorded",
          ...boundary,
          ...setupDurations,
          spans: bufferedWarm
            ? bounded.map(({ phase, startMs, durationMs }) => ({
                phase,
                startMs,
                durationMs,
                stage: startMs < sendMs ? "warm" : "send",
              }))
            : bounded,
        };
      } catch {
        // The export can contain metadata even with content capture disabled.
        return noSpans;
      }
    },
    async discard() {
      const file = await open(
        filePath,
        constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch((error) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
      });
      if (file) {
        try {
          await file.truncate(0);
        } finally {
          await file.close();
        }
      }
    },
    async dispose() {
      await unlink(filePath).catch((error) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
      });
      await rmdir(directory);
    },
  };
}
