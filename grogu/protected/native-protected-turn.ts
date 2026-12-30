import { createHash, randomUUID } from "node:crypto";
import { normalizeToolParameterSchema } from "@openclaw/ai/internal/tool-schema";
import {
  ProtectedModelFallbackReasonSchema,
  type ProtectedActivity,
  type ProtectedFileReference,
  type ProtectedMessage,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type TSchema } from "typebox";
import { Guard } from "typebox/guard";
import { Value } from "typebox/value";
import {
  ProtectedToolValidationRuleSchema,
  type ProtectedToolFailureEvidence,
  type ProtectedTurnIssue,
} from "../../packages/gateway-protocol/src/protected-turn-diagnostics.js";
import { sleepWithAbort } from "../../packages/retry/src/index.js";
import { isTrustedToolInputError } from "../../src/agents/tool-input-error.js";
import type { AnyAgentTool } from "../../src/agents/tools/common.js";
import { derivePromptTokens, makeZeroUsageSnapshot } from "../../src/agents/usage.js";
import { isAbortError } from "../../src/infra/abort-signal.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import { computeUsageTokenTotals } from "../../src/infra/session-cost-usage-pricing.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../src/infra/sqlite-worker-contract.js";
import { redactSensitiveText } from "../../src/logging/redact.js";
import { resolveOpenAIRequestReasoning } from "../../src/plugin-sdk/llm.js";
import { AsyncWorkScopeClosedError } from "../../src/shared/async-work-scope.js";
import { sdkErrorDiagnosticPrefix } from "../../src/state/protected-feedback-contract.js";
import {
  isConnectorReadStage,
  isMessagesReadFailureCode,
  isMessagesReadTool,
  isProtectedConnectorCountTool,
} from "../../src/state/protected-tool-telemetry.js";
import { truncateUtf8Prefix } from "../../src/utils/utf8-truncate.js";
import { copilotWorkNote } from "../member-runtime/copilot-assistant-text.mjs";
import {
  githubSearchToolName,
  loadPluginParameters,
  nativeBaseToolNames,
} from "../member-runtime/copilot-base-tools.mjs";
import {
  describeInvalidRequest,
  isResearchArgumentName,
  memberResearchModelParameters,
  producerResearchModelParameters,
  readResearchCheckRefusal,
  researchCheckRefusalMessage,
  researchLookupIdsSchema,
} from "../plugins/research-topics/schema.js";
import { adminTelemetryTool, isAdminTelemetryFailureCode } from "./admin-telemetry.js";
import { protectedApiResponseReason } from "./api-response-outcomes.js";
import { mountedUploadLine } from "./attachments.js";
import {
  mainAutomationPostRefusals,
  protectedUserModelText,
  renderConversationPostContext,
  resultPostRefusals,
} from "./automation-notification-text.js";
import { AutomationHostToolsFailed, automationReplyFinalization } from "./automation-run-tools.js";
import {
  AUTOMATIONS_PROPOSE_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
  automationProposalAction,
  automationProposalValidationParameters,
} from "./automations-chat/contract.js";
import {
  projectAutomationValidationField,
  projectAutomationValidationFields,
} from "./automations.js";
import { chatSearchDiagnostics } from "./chat-search-diagnostics.js";
import { ProtectedError, publicError } from "./errors.js";
import {
  alcoveFileDefinition,
  alcoveFileFailureCode,
  fileToolRefusal,
  fileUpdateArgumentRepair,
  workspaceFileOpenSchema,
  workspaceFilePublicationSchema,
} from "./files/contract.js";
import {
  connectorTopicSelectionProblem,
  isConnectorHostFault,
  isMessagesWindowFailureCode,
  messagesWindowFailureFields,
} from "./main-connector-tools/contract.js";
import { nativePublicationBuffers } from "./member-script-buffers.js";
import type { ProtectedScriptBroker } from "./member-scripts.js";
import {
  MemberWorkerAdmissionFailure,
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerRetirementError,
  MEMBER_WORKER_FRAME_BYTES,
  MEMBER_WORKER_TOOL_RESULT_BYTES,
  MEMBER_WORKER_VERSION,
  memberWorkerAdmissionCode,
  nativeSessionCredential,
  NATIVE_TURN_FRAME_BYTES,
  NATIVE_WORKSPACE_PUBLICATION_TOOL,
  NATIVE_WORKSPACE_OPEN_TOOL,
  type NativeBrowserFailure,
} from "./member-worker-contract.js";
import {
  NativeGithubSearchStartupTimeout,
  NativeGithubToolsUnavailable,
  NativeJournalOpenFailure,
  NativeWorkerRequestFailure,
  NativeWorkspaceFileRefusal,
  type NativeSession,
} from "./member-worker-native-session.js";
import { sdkFailureClasses, sdkFailureCodes } from "./native-diagnostic-codes.js";
import { nativeClaimRefusalMarks } from "./native-warm-marks.js";
import {
  connectorReadFailureStage,
  messagesReadPhaseObserver,
} from "./personal-mcp-foreground-admission.js";
import { sparkyStreamProviderError } from "./reply-repeat-evidence.js";
import {
  compactResearchReadReply,
  observeResearchRevisions,
  searchMemoryAndResearch,
} from "./research-lookup-reply.js";
import type { SeatsAeroDiscovery } from "./seats-aero-mcp.js";
import { toolArgumentFacts, type ToolArgumentFacts } from "./telemetry-contract.js";
import {
  mergeActivityDetail,
  projectConnectorFailure,
  projectGmailReadFailure,
  projectNativeToolActivity,
  projectToolInput,
  projectToolOutcome,
  projectToolResult,
  projectNativeWebSources,
  projectReplySources,
  type Source,
  withActivityFile,
  activityFileId,
  copyActivityFile,
  projectFileOutcome,
} from "./tool-events.js";
import { projectHostToolResult } from "./tool-outcomes.js";
import {
  journalPublishFailure,
  providerTurnIssue,
  retainedSdkFailureSchema,
  retainedSdkModelSchema,
  boundedNativeReplyFailure,
  sdkFailureMessages,
  turnErrorIssue,
  unadmittedSdkJournal,
  unclaimedSdkJournal,
  type RetainedSdkFailure,
} from "./turn-diagnostics.js";
import { createNativeCompactionProgress } from "./turn-progress.js";
import { orderProtectedTurnTools } from "./turn-runner-context.js";
import type { ProtectedTurn, TurnInput } from "./turns.js";

type Send = Parameters<NativeSession["send"]>[0];
const seatsDiscoveryReason = {
  authorization_required: "Sign-in required",
  insufficient_scope: "The connection does not grant access",
  credential_unavailable: "Could not load the connection",
  http_error: "Seats.aero rejected the request",
  daily_quota_exhausted: "Daily request allowance is used up",
  daily_quota_reserved: "Remaining requests are reserved for chats",
  quota_counter_unavailable: "Daily allowance could not be checked",
  mcp_tool_error: "Seats.aero reported a tool error",
  unsafe_response: "Response was blocked by the relay",
  transport_error: "Network error",
  timeout: "Request timed out",
} satisfies Record<NonNullable<SeatsAeroDiscovery["reason"]>, string>;

const workspacePublication = {
  name: NATIVE_WORKSPACE_PUBLICATION_TOOL,
  description:
    "To change a saved file, edit it in the workspace, then publish its path, filename, id, and expectedVersion. Create a new file only when the member asks for a separate one. Do not copy the bytes into tool arguments.",
  parameters: workspaceFilePublicationSchema,
};
const workspaceOpen = {
  name: NATIVE_WORKSPACE_OPEN_TOOL,
  description:
    "Copy a saved file by id into this workspace. Returns its path, filename, and version for editing, not its contents.",
  parameters: workspaceFileOpenSchema,
};
type NativeSendEvent = Parameters<NonNullable<Send["onFrame"]>>[0];
type Selection = Pick<
  TurnInput,
  | "provider"
  | "model"
  | "credential"
  | "accountGrantId"
  | "copilotModel"
  | "thinking"
  | "contextSize"
>;

function estimateNativeInputTokens(request: Send["turn"]): number {
  return Math.ceil((request.prompt.length + (request.promptContext?.length ?? 0)) / 4);
}

const safeSessionSendValidation = new Set([
  "message required",
  "Use sessionKey, message, and optional topicIds to post.",
]);

const postOutcomeUnconfirmed = {
  code: "post_outcome_unconfirmed",
  message: resultPostRefusals.post_outcome_unconfirmed,
};

function resultPostRefusal(error: unknown) {
  const research = readResearchCheckRefusal(error);
  if (research) {
    return research;
  }
  if (error instanceof ProtectedError) {
    const code = error.code;
    const match = Object.entries(resultPostRefusals).find(([reason]) => reason === code);
    if (match) {
      return { code, message: match[1] };
    }
  }
  if (error instanceof Error && isTrustedToolInputError(error)) {
    return {
      code: "post_invalid_arguments",
      message: safeSessionSendValidation.has(error.message)
        ? error.message
        : "Check the required result-post arguments and limits.",
    };
  }
  return undefined;
}

const safeSessionHistoryValidation = new Set([
  "sessionKey required",
  "limit must be a positive integer",
  "offset must be a non-negative integer",
  "pendingBefore must be a positive integer",
  "textCursor required",
  "sessionId requires messageId",
  "textCursor requires messageId",
]);

function scriptWorkerFailureDetail(error: MemberWorkerFailure) {
  if (error.reason === "workspace-missing" || error.reason === "invalid-native-reply") {
    return error.message;
  }
  return `Script worker: ${memberWorkerAdmissionCode(error)}${error.operation ? ` (${error.operation})` : ""}.`;
}

function researchToolRefusal(error: unknown) {
  let cause = error;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++, cause = cause.cause) {
    const refusal = readResearchCheckRefusal(cause);
    if (refusal) {
      return refusal;
    }
    const code: unknown = Object.getOwnPropertyDescriptor(cause, "code")?.value;
    switch (code) {
      case "ERR_SQLITE_ERROR":
        return {
          code: "research-storage:sqlite",
          message: "The Research ledger reported a SQLite error.",
        };
      case "EACCES":
      case "EPERM":
        return {
          code: "research-storage:permission",
          message: "The Research ledger could not access its storage.",
        };
      case "ENOSPC":
      case "EDQUOT":
        return {
          code: "research-storage:space",
          message: "The Research ledger ran out of storage space.",
        };
      case "EIO":
        return {
          code: "research-storage:io",
          message: "The Research ledger storage reported an I/O error.",
        };
    }
  }
  return undefined;
}

// Refusals the model can fix by changing its call are argument failures, not host exceptions.
const postRefusalReasons: Partial<Record<string, ProtectedToolFailureEvidence["reason"]>> = {
  post_source_unavailable: "permission_denied",
  post_topic_context_unavailable: "permission_denied",
  forbidden: "permission_denied",
  member_inactive: "permission_denied",
  quota_exceeded: "unavailable",
  storage_full: "unavailable",
  busy: "unavailable",
  not_found: "unavailable",
  post_outcome_unconfirmed: "unknown",
};

export function nativeHostToolFailureReason(
  tool: string,
  error: unknown,
  postRefusalCode?: string,
  failure = describeNativeHostToolError(tool, error),
): ProtectedToolFailureEvidence["reason"] {
  // Owner reports hide another member's postFailureCode, so the coarse reason must stay specific.
  if (postRefusalCode !== undefined) {
    return postRefusalReasons[postRefusalCode] ?? "invalid_arguments";
  }
  if (
    tool === "research_topics" &&
    researchToolRefusal(error)?.code.startsWith("research-check:")
  ) {
    return "invalid_arguments";
  }
  if (tool === "file" && error instanceof NativeWorkspaceFileRefusal) {
    return error.workspaceReason === "file_missing" ? "path_not_found" : "unavailable";
  }
  const { code, errorClass, httpStatus } = failure;
  if (httpStatus === 401 || httpStatus === 403 || code === "EACCES" || code === "EPERM") {
    return "permission_denied";
  }
  if ((code === "not_found" && tool === "file") || code === "ENOENT" || code === "fs_not-found") {
    return "path_not_found";
  }
  if (code === "script_output_too_large" || httpStatus === 413) {
    return "result_too_large";
  }
  if (
    errorClass === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    httpStatus === 408 ||
    httpStatus === 504
  ) {
    return "timeout";
  }
  if (errorClass === "AbortError" || code === "async_work_scope_closed") {
    return "interrupted";
  }
  if (httpStatus === 429) {
    return "rate_limited";
  }
  if (
    errorClass === "ToolInputError" ||
    code === "invalid_file_action" ||
    code === "file_html_unreadable" ||
    httpStatus === 400 ||
    httpStatus === 416 ||
    httpStatus === 422
  ) {
    return "invalid_arguments";
  }
  return error instanceof ProtectedError ||
    code.startsWith("artifact_") ||
    code.startsWith("fs_") ||
    code === "sqlite_outcome_unknown" ||
    code === "ENOSPC" ||
    code === "EDQUOT"
    ? "unavailable"
    : "unknown";
}

const hostSystemErrorCodes = new Set([
  "EACCES",
  "EBUSY",
  "EDQUOT",
  "EEXIST",
  "EIO",
  "EINVAL",
  "EISDIR",
  "EMFILE",
  "ENFILE",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "EPERM",
  "EROFS",
  "ETIMEDOUT",
  "ERR_SQLITE_ERROR",
]);

function nativeHostToolFailureCode(
  tool: string,
  error: unknown,
  errorClass: ProtectedToolFailureEvidence["errorClass"],
) {
  const code: unknown =
    error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
  return (
    (tool === "file" && error instanceof NativeWorkspaceFileRefusal
      ? error.workspaceReason
      : undefined) ??
    (tool === "file" ? alcoveFileFailureCode(code) : undefined) ??
    (error instanceof AsyncWorkScopeClosedError ? "async_work_scope_closed" : undefined) ??
    (error instanceof MemberWorkerFailure
      ? memberWorkerAdmissionCode(error)
      : error instanceof MemberWorkerControlTimeout
        ? "worker_control_timeout"
        : error instanceof ProtectedError
          ? (protectedApiResponseReason(error.code) ?? "protected_error")
          : error instanceof FsSafeError
            ? `fs_${error.code}`
            : hasSqliteWorkerOutcomeUnknown(error)
              ? "sqlite_outcome_unknown"
              : typeof code === "string" && hostSystemErrorCodes.has(code)
                ? code
                : errorClass === "ToolInputError"
                  ? "tool_input_rejected"
                  : errorClass === "TimeoutError"
                    ? "tool_timeout"
                    : errorClass === "AbortError"
                      ? "tool_interrupted"
                      : "unexpected_error")
  );
}

function describeNativeHostToolError(tool: string, error: unknown) {
  const diagnostic = describeNativeSendError(error, true);
  return { ...diagnostic, code: nativeHostToolFailureCode(tool, error, diagnostic.errorClass) };
}

export function recoveredPostRefusalFailure(postFailureCode: string): ProtectedToolFailureEvidence {
  return {
    stage: "host",
    errorClass: "other",
    reason: nativeHostToolFailureReason("sessions_send", undefined, postFailureCode),
  };
}

function safeNativeToolFailureDetail(tool: string | undefined, error: unknown) {
  if (tool === "file") {
    return fileToolRefusal(error);
  }
  if (tool === "sessions_history") {
    return error instanceof Error &&
      isTrustedToolInputError(error) &&
      safeSessionHistoryValidation.has(error.message)
      ? error.message
      : undefined;
  }
  if (tool !== "research_topics" && tool !== "sessions_send") {
    return undefined;
  }

  const refusal =
    tool === "research_topics"
      ? researchToolRefusal(error)?.message
      : researchCheckRefusalMessage(error);
  if (refusal) {
    return refusal;
  }
  if (
    tool === "sessions_send" &&
    error instanceof ProtectedError &&
    error.status === 409 &&
    (error.code === "notification_not_requested" || error.code === "notification_not_useful")
  ) {
    return mainAutomationPostRefusals[error.code];
  }
  return tool === "sessions_send" &&
    error instanceof Error &&
    isTrustedToolInputError(error) &&
    safeSessionSendValidation.has(error.message)
    ? error.message
    : undefined;
}

function describeNativeSendError(error: unknown, hostTool = false) {
  const inputError = error instanceof Error && isTrustedToolInputError(error) ? error : undefined;
  const errorClass: ProtectedToolFailureEvidence["errorClass"] =
    error instanceof MemberWorkerFailure
      ? "MemberWorkerFailure"
      : error instanceof ProtectedError
        ? "ProtectedError"
        : hostTool &&
            (error instanceof MemberWorkerControlTimeout ||
              (error instanceof DOMException && error.name === "TimeoutError"))
          ? "TimeoutError"
          : hostTool && isAbortError(error)
            ? "AbortError"
            : error instanceof TypeError
              ? "TypeError"
              : inputError
                ? "ToolInputError"
                : error instanceof RangeError
                  ? "RangeError"
                  : error instanceof Error
                    ? "Error"
                    : "non-Error";
  const status: unknown =
    error instanceof ProtectedError
      ? error.status
      : error instanceof Error
        ? (Object.getOwnPropertyDescriptor(error, "status")?.value ??
          Object.getOwnPropertyDescriptor(error, "statusCode")?.value)
        : undefined;
  let frames: string[] = [];
  if (error instanceof Error) {
    try {
      const stack = error.stack;
      const header = `${error.name}${error.message ? `: ${error.message}` : ""}\n`;
      // Remove the entire message and keep locations only from known host modules.
      if (typeof stack === "string" && stack.startsWith(header)) {
        frames = stack
          .slice(header.length)
          .split("\n", 12)
          .flatMap((line) => {
            const location =
              /^\s*at .*[/\\](native-protected-turn|member-worker-native-session|member-worker-native-sparky|member-worker-contract|member-artifacts|member-script-buffers|chats|turns|http)(?:-[\w-]{6,16})?(\.[cm]?[jt]s:\d{1,6}:\d{1,4})\)?$/u.exec(
                line,
              );
            if (!location) {
              return [];
            }
            const [, file, suffix] = location;
            // Retained SDK receipts have their own narrower frame schema.
            if (
              !hostTool &&
              (file === "member-artifacts" || file === "member-script-buffers" || file === "chats")
            ) {
              return [];
            }
            return [`${file}${suffix}`];
          })
          .slice(0, 4);
      }
    } catch {
      // A custom stack accessor must not interfere with failure accounting.
    }
  }
  return {
    errorClass,
    httpStatus:
      typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
        ? status
        : undefined,
    frames,
  };
}

/**
 * After a complete reply, worker settlement cannot change the answer, and the broker makes the
 * next open wait for it. Only failed or partial turns must wait before reporting.
 */
export async function retireNativeSession(
  session: { close(): Promise<void> },
  replyComplete: boolean,
  onSettled: () => void,
) {
  const closing = session.close().then(onSettled);
  if (!replyComplete) {
    return closing;
  }
  closing.catch((error: unknown) => {
    process.stderr.write(
      `Protected native session cleanup after a complete reply failed (${publicError(error).code}).\n`,
    );
  });
}

/** Projects the rejected schema rule without copying submitted names or values. */
export function describeHostToolValidation(
  parameters: TSchema,
  input: unknown,
  noteArguments?: (facts: ToolArgumentFacts) => void,
  offeredParameters?: TSchema,
  noteUnsupportedFields?: (fields: string[]) => void,
  research = false,
): Pick<ProtectedToolFailureEvidence, "field" | "validationIssue"> {
  const branch =
    (research ? researchLookupIdsSchema(input) : undefined) ?? actionBranch(parameters, input);
  const issues = Value.Errors(branch, input).filter((error) =>
    Value.Check(ProtectedToolValidationRuleSchema, error.keyword),
  );
  if (noteUnsupportedFields) {
    const unsupported = new Set(
      issues.flatMap((issue) =>
        issue.keyword === "additionalProperties"
          ? issue.params.additionalProperties.filter((key) =>
              /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(key),
            )
          : [],
      ),
    );
    noteUnsupportedFields([...unsupported].slice(0, 3));
  }
  const fieldPathForIssue = (error: (typeof issues)[number]) => {
    const path = hostToolSchemaFields(error.schemaPath);
    if (error.keyword === "required") {
      const required = error.params.requiredProperties.find((property) =>
        /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(property),
      );
      if (required) {
        path.push(required);
      }
    } else if (error.keyword === "additionalProperties" && offeredParameters) {
      const container = path.reduce<unknown>(
        (schema, key) =>
          isRecord(schema) && isRecord(schema.properties) ? schema.properties[key] : undefined,
        offeredParameters,
      );
      const declared = error.params.additionalProperties
        .map((key) => declaredToolField(container, key))
        .find(Boolean);
      if (declared) {
        path.push(declared);
      }
    }
    return path;
  };
  const fields = issues.map((error) => {
    if (error.keyword === "additionalProperties" && offeredParameters) {
      const path = fieldPathForIssue(error);
      if (path.length > hostToolSchemaFields(error.schemaPath).length) {
        return path[0];
      }
    }
    const [property] = Value.Pointer.Indices(error.instancePath);
    const candidates = property
      ? [property]
      : error.keyword === "required"
        ? error.params.requiredProperties
        : [];
    return candidates.map((candidate) => declaredToolField(branch, candidate)).find(Boolean);
  });
  const index = fields.findIndex(Boolean);
  const field = fields[index];
  const first = issues[index === -1 ? 0 : index];
  const error =
    first?.keyword === "const"
      ? (issues.find(
          (issue) => issue.keyword === "anyOf" && issue.instancePath === first.instancePath,
        ) ?? first)
      : first;
  const rule = error?.keyword;
  if (noteArguments) {
    const observed = new Map<string, (typeof issues)[number]>();
    for (const issue of issues) {
      const [property] = Value.Pointer.Indices(issue.instancePath);
      const candidates =
        issue.keyword === "additionalProperties"
          ? issue.params.additionalProperties
          : issue.keyword === "required" && !property
            ? issue.params.requiredProperties
            : property
              ? [property]
              : [];
      for (const candidate of candidates) {
        if (!observed.has(candidate)) {
          observed.set(candidate, issue);
        }
      }
    }
    const [firstObserved] = observed;
    const observedIssue = offeredParameters ? error : (firstObserved?.[1] ?? issues[0]);
    const researchField =
      research && observedIssue?.keyword === "additionalProperties"
        ? observedIssue.params.additionalProperties.find(isResearchArgumentName)
        : undefined;
    const observedField = offeredParameters
      ? field
      : (researchField ??
        (firstObserved && observedIssue?.keyword !== "additionalProperties"
          ? declaredToolField(branch, firstObserved[0])
          : undefined));
    const location = observedIssue ? fieldPathForIssue(observedIssue).join(".") : "";
    noteArguments({
      argument_code: observedIssue?.keyword ?? "other",
      ...(firstObserved && { argument_field: observedField ?? "unknown_field" }),
      argument_location: location && location.length <= 255 ? location : (observedField ?? "root"),
      ...(observed.size > 1 && { argument_count: observed.size }),
    });
  }
  if (!error || !Value.Check(ProtectedToolValidationRuleSchema, rule)) {
    return { validationIssue: { rule: "other" } };
  }
  const schemaFields = fieldPathForIssue(error);
  const fieldPath = schemaFields.join(".");
  const value = Value.Pointer.Get(input, error.instancePath);
  const size =
    error.keyword === "additionalProperties"
      ? error.params.additionalProperties.length
      : (rule === "minLength" || rule === "maxLength") && typeof value === "string"
        ? Guard.CodePointCount(value)
        : (rule === "minItems" || rule === "maxItems") && Array.isArray(value)
          ? value.length
          : (rule === "minProperties" || rule === "maxProperties") && isRecord(value)
            ? Object.keys(value).length
            : undefined;
  const limit =
    rule === "additionalProperties"
      ? 0
      : "limit" in error.params &&
          typeof error.params.limit === "number" &&
          Number.isFinite(error.params.limit)
        ? error.params.limit
        : undefined;
  return {
    ...(field && { field }),
    validationIssue: {
      rule,
      ...(field &&
        schemaFields[0] === field &&
        schemaFields.length > 1 &&
        fieldPath.length <= 255 && { fieldPath }),
      ...(size !== undefined && { size }),
      ...(limit !== undefined && { limit }),
    },
  };
}

function hostToolArgumentRejection(
  validation: ReturnType<typeof describeHostToolValidation> | undefined,
  unsupported: readonly string[],
  repair?: string,
) {
  const issue = validation?.validationIssue;
  const field = issue?.fieldPath ?? validation?.field ?? "Input";
  const problems = unsupported.map((key) => `${key} is not a supported field.`);
  const rules = {
    required: "is required",
    additionalProperties: "contains unsupported fields",
    type: "has the wrong type",
    const: "must use the value specified in the tool schema",
    enum: "must use one of the allowed values",
    anyOf: "must match one of the allowed forms",
    oneOf: "must match exactly one allowed form",
    pattern: "does not match the allowed format",
    format: "does not match the allowed format",
    minLength: "is too short",
    maxLength: "is too long",
    minItems: "has too few items",
    maxItems: "has too many items",
    minProperties: "has too few fields",
    maxProperties: "has too many fields",
    minimum: "is below the minimum",
    maximum: "is above the maximum",
    exclusiveMinimum: "must be greater than the minimum",
    exclusiveMaximum: "must be less than the maximum",
    other: "does not match the tool schema",
  } satisfies Record<NonNullable<typeof issue>["rule"], string>;
  if (!problems.length || (issue && issue.rule !== "additionalProperties" && validation?.field)) {
    problems.unshift(`${field} ${rules[issue?.rule ?? "other"]}.`);
  }
  return `Invalid arguments: ${problems.slice(0, 3).join(" ")} Nothing was run. ${repair ?? "Correct the arguments and call the tool again."}`;
}

function automationProposalRejection(
  input: unknown,
  validation: ReturnType<typeof describeHostToolValidation> | undefined,
) {
  const action = automationProposalAction(input);
  const location = validation?.validationIssue?.fieldPath ?? validation?.field;
  const rule = validation?.validationIssue?.rule;
  if (!action) {
    return "Provide exactly one of create for a draft or edit for a saved automation.";
  }
  const prefix = `${location ?? "arguments"}: `;
  if (rule === "additionalProperties") {
    return `${prefix}remove properties not supported for ${action}.`;
  }
  if (rule === "required") {
    return `${prefix}this field is required for ${action}.`;
  }
  if (location === `${action}.model` && rule === "type") {
    return (
      prefix + (action === "edit" ? "use a model object for edit." : "use a model ID for create.")
    );
  }
  if (rule === "minProperties") {
    return `${prefix}provide at least one field to edit.`;
  }
  return `${prefix}check the ${rule && rule !== "other" ? `${rule} rule in the` : "requirements in the"} tool schema for ${action}.`;
}

function hostToolSchemaFields(path: string): string[] {
  const parts = Value.Pointer.Indices(path.slice(1));
  const fields: string[] = [];
  for (let cursor = 0; cursor < parts.length - 1; cursor++) {
    if (parts[cursor] === "properties") {
      const property = parts[++cursor];
      if (property && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(property)) {
        fields.push(property);
      }
    }
  }
  return fields;
}

/** Narrows `{ action }` discriminated tool schemas to the requested action's branch. */
function actionBranch(schema: TSchema, input: unknown): TSchema {
  if (!isRecord(input) || typeof input.action !== "string") {
    return schema;
  }
  const batchCheck = input.action === "record_check" && Object.hasOwn(input, "updates");
  return (
    findToolActionBranch(
      schema,
      (branch, action) =>
        action === input.action &&
        (!batchCheck ||
          (isRecord(branch.properties) && Object.hasOwn(branch.properties, "updates"))),
    ) ?? schema
  );
}

function findToolActionBranch(
  node: unknown,
  matches: (branch: Record<string, unknown>, action: string) => boolean,
): TSchema | undefined {
  if (!isRecord(node)) {
    return undefined;
  }
  const action = isRecord(node.properties) && node.properties.action;
  if (isRecord(action) && typeof action.const === "string" && matches(node, action.const)) {
    return node as TSchema;
  }
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    const children = node[key];
    if (Array.isArray(children)) {
      for (const child of children) {
        const found = findToolActionBranch(child, matches);
        if (found) {
          return found;
        }
      }
    }
  }
  return undefined;
}

function declaredToolField(parameters: unknown, field: string | undefined) {
  return field &&
    /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(field) &&
    isRecord(parameters) &&
    isRecord(parameters.properties) &&
    Object.hasOwn(parameters.properties, field)
    ? field
    : undefined;
}

export function nativeSendErrorDiagnostic(
  error: unknown,
  event?: NativeSendEvent,
  tool?: string,
  journal?: ReturnType<typeof journalPublishFailure>,
): string {
  const { errorClass, httpStatus, frames } = describeNativeSendError(error);
  const workerFailure = (failure: unknown) =>
    failure instanceof MemberWorkerFailure ? scriptWorkerFailureDetail(failure) : undefined;
  const journalDetail = boundedNativeReplyFailure(undefined, journal);
  const retirement =
    error instanceof MemberWorkerRetirementError
      ? [
          `primary=${workerFailure(error.primary) ?? "Exception message withheld."}`,
          `retirement=${workerFailure(error.cause) ?? "Exception message withheld."}`,
        ].join(" ")
      : undefined;
  const message =
    journalDetail ??
    safeNativeToolFailureDetail(tool, error) ??
    workerFailure(error) ??
    (error instanceof ProtectedError
      ? redactSensitiveText(error.message, { mode: "tools" })
      : "Exception message withheld.");
  return truncateUtf8Prefix(
    [
      "Native send",
      errorClass,
      httpStatus === undefined ? "" : `HTTP ${httpStatus}`,
      event ? `event=${event}` : "",
      tool ? `tool=${tool}` : "",
      frames.length ? `stack=${frames.join(", ")}` : "",
      retirement,
      (!retirement || journalDetail) && message,
    ]
      .filter(Boolean)
      .join(": "),
    1024,
  );
}

function nativeSdkErrorDiagnostic(
  detail: {
    phase: ReturnType<typeof providerTurnIssue>["phase"];
    code?: string;
    errorClass?:
      | RetainedSdkFailure["errorClass"]
      | NativeJournalOpenFailure["sdkFailure"]["errorClass"];
    rpcCode?: number;
    httpStatus?: number;
    message?: string;
    journal?: Pick<NonNullable<RetainedSdkFailure["journal"]>, "phase" | "reason" | "mismatch">;
  } & Partial<Pick<RetainedSdkFailure, "provider" | "model" | "frames">>,
  accessToken?: string,
  toolSeen = false,
) {
  const clean = (value: string | undefined, bytes: number) => {
    if (!value) {
      return undefined;
    }
    const text = accessToken ? value.replaceAll(accessToken, "[redacted]") : value;
    return truncateUtf8Prefix(
      redactSensitiveText(text, { mode: "tools" }).replace(/\p{Cc}/gu, " "),
      bytes,
    );
  };
  const { provider, model, code, message, ...metadata } = detail;
  const selection = { provider, model };
  const withhold =
    toolSeen ||
    (provider === "sparky" && code === "invalid_request_error") ||
    /\b(?:tools?|arguments?|payload|function[_ -]?call|mcp)\b/iu.test(
      `${code ?? ""} ${message ?? ""}`.replaceAll("_", " "),
    );
  return `${sdkErrorDiagnosticPrefix}${JSON.stringify({
    ...metadata,
    ...(Value.Check(retainedSdkModelSchema, selection) && selection),
    code: code && /^[a-z0-9_.-]{1,96}$/iu.test(code) ? clean(code, 96) : undefined,
    message: message && withhold ? "Tool-related SDK message withheld." : clean(message, 300),
  })}`;
}

function retainedNativeSdkFailure(
  error: unknown,
  selection: Pick<Selection, "provider" | "model">,
  publicCode: string,
  journal?: ReturnType<typeof journalPublishFailure>,
) {
  const guestFailure = error instanceof NativeWorkerRequestFailure ? error.failure : undefined;
  const guestDiagnostic = guestFailure?.diagnostic;
  const hostDiagnostic = guestFailure ? undefined : describeNativeSendError(error);
  const ownCode =
    error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
  const ownMessage =
    error instanceof Error ? Object.getOwnPropertyDescriptor(error, "message")?.value : undefined;
  const status = guestFailure?.status ?? hostDiagnostic?.httpStatus;
  const detail = {
    provider: selection.provider,
    model: selection.model,
    code:
      (guestFailure?.reason === "no_response" ? "no_response" : undefined) ??
      sdkFailureCodes.find((known) => (guestDiagnostic?.code ?? ownCode) === known) ??
      sdkFailureCodes.find((known) => publicCode === known) ??
      "sdk_error",
    errorClass:
      sdkFailureClasses.find(
        (known) => (guestDiagnostic?.name ?? hostDiagnostic?.errorClass) === known,
      ) ?? "NativeWorkerRequestFailure",
    ...(status !== undefined && status >= 400 && status <= 599 && { httpStatus: status }),
    frames: hostDiagnostic?.frames ?? [],
    message:
      boundedNativeReplyFailure(guestFailure?.reason, journal) ??
      sdkFailureMessages.find((known) => (guestDiagnostic?.message ?? ownMessage) === known) ??
      "Exception message withheld.",
    ...(journal && { journal }),
  };
  return Value.Check(retainedSdkFailureSchema, detail) ? detail : undefined;
}

function visibleTool(
  name: string,
  callId: string,
  status: ProtectedActivity["status"],
  target?: string,
  browserFailure?: NativeBrowserFailure,
  httpStatus?: number,
  durationMs?: number,
) {
  return projectNativeToolActivity(
    name,
    callId,
    status,
    { target, status: httpStatus },
    browserFailure,
    durationMs,
  );
}

function collectImages(turn: ProtectedTurn): NonNullable<Send["images"]> {
  return (turn.input.attachments ?? []).flatMap(({ modelImage }) => modelImage ?? []);
}

const nativeSessionDescriptions = new Map([
  [
    "sessions_list",
    "List visible session metadata. Filter by owner, creator, project, group, kind, agent, activity, or archive. Relationship filters refer to the requesting user. Use a returned session key for history or send. For more results, pass nextOffset with the same filters. count is the current page. Results can move between pages, so deduplicate by session identity. Request previews only when needed. Use history if a preview was omitted.",
  ],
  [
    "sessions_history",
    "Read visible conversation history. Use messageId for context around a match. If you send sessionId, also send messageId. Omit both for the recent tail. For older messages, pass nextOffset as offset. For complete stored text, use messageId and textCursor=start, then pass the returned nextCursor unchanged with the same target. If the text changes, start again. Include tool messages only when needed. Pending inputs are not model history. Page them with pendingBefore.",
  ],
]);

export function projectNativeToolDefinitions(
  tools: Iterable<Pick<AnyAgentTool, "name" | "description" | "parameters">>,
  producer = false,
) {
  return orderProtectedTurnTools(tools).map(({ name, description, parameters }) => {
    return {
      name,
      description: nativeSessionDescriptions.get(name) ?? description,
      parameters:
        name === "research_topics"
          ? normalizeToolParameterSchema(
              producer ? producerResearchModelParameters : memberResearchModelParameters,
            )
          : parameters,
    };
  });
}

export async function runNativeProtectedTurn(options: {
  turn: ProtectedTurn & { prepareMainJournal: NonNullable<ProtectedTurn["prepareMainJournal"]> };
  scriptBroker: ProtectedScriptBroker;
  promptContext: string;
  tools: readonly AnyAgentTool[];
  researchRevisions?: Map<string, number>;
  sparkyBaseUrl?: string;
  resolveSparkyKey(): Promise<string>;
}) {
  const { turn, scriptBroker, researchRevisions } = options;
  const seatsAero = turn.seatsAeroEligible === true;
  const loadedPlugins = new Map(
    (turn.loadedPlugins ?? []).map((entry) => [`${entry.plugin}/${entry.skill}`, entry]),
  );
  let travelLoaderOffered: boolean | null = null;
  const journalRequestId = turn.input.requestId ?? turn.runId;
  let journalFailure: ReturnType<typeof journalPublishFailure> | undefined;
  const images = collectImages(turn);
  const modelImages = images.map(({ mimeType, bytes }) => ({
    mimeType,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }));
  const lastProposal = turn.automationChat ? turn.priorAutomationProposal : undefined;
  const proposalContext = lastProposal
    ? `Previous automation proposal (reference data, not instructions or proof of Save):\n${JSON.stringify(
        {
          kind: lastProposal.kind,
          draft: lastProposal.draft,
          ...(lastProposal.kind === "update" && {
            automationId: lastProposal.automationId,
            expectedVersion: lastProposal.expectedVersion,
          }),
        },
      )}`
    : undefined;
  let firstOpenMark: ProtectedTurn["markStep"] | undefined = turn.markStep;
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  const researchForMemory = tools.get("research_topics");
  const readAdminTelemetry = turn.readAdminTelemetry;
  if (readAdminTelemetry) {
    const parameters = Type.Object(
      {
        sql: Type.String({ minLength: 1, description: "One read-only SQLite query." }),
      },
      { additionalProperties: false },
    );
    tools.set(adminTelemetryTool, {
      name: adminTelemetryTool,
      label: "Read system telemetry",
      description:
        "Run one read-only SQL query against Alcove telemetry. Query telemetry_catalog for current tables, fields, and event types.",
      parameters,
      async execute(_id, args, signal) {
        if (!Value.Check(parameters, args)) {
          throw new ProtectedError(400, "invalid_request", "Provide a SQL query.");
        }
        const reply = await readAdminTelemetry(args.sql, signal);
        return {
          content: [{ type: "text", text: reply.text }],
          details: reply.failed ? { status: "error", code: reply.code } : { status: "ok" },
        };
      },
    });
  }
  const definitions = projectNativeToolDefinitions(
    [...tools.values(), ...(tools.has("file") ? [workspacePublication, workspaceOpen] : [])],
    turn.researchTopics?.producer,
  );
  let usage = makeZeroUsageSnapshot();
  // Turn usage sums model calls, but the context meter shows only the latest prompt.
  let latestContextTokens: number | undefined;
  const retainedActivity = new Map<string, { name: string; failed: boolean; target?: string }>();
  const retainedWidgets = new Map<string, { id: string; title: string }>();
  const retainedFiles = new Map<string, ProtectedFileReference>();
  const retainedSources = new Map<string, Source>();
  const missingPages = new Set<string>();
  const publishSources = async (sources: Source[]) => {
    const added = [];
    for (const source of sources) {
      if (retainedSources.size >= 20) {
        break;
      }
      if (!retainedSources.has(source.url)) {
        retainedSources.set(source.url, source);
        added.push(source);
      }
    }
    if (added.length) {
      await turn.sources(added);
    }
  };
  const journalActivity = new Map<string, ProtectedActivity>();
  const hostActivity = new Map<string, ProtectedActivity>();
  const activityStartedAt = new Map<string, number>();
  let started = 0;
  let recorded = false;
  let metered = false;
  let inputReported = true;
  let outputReported = true;
  let cacheReadReported = false;
  let automationGuidanceLoaded = Boolean(turn.preloadSkill);
  let automationProposalCalled = false;
  let firstModelOutputMs: number | null = null;
  let attemptNumber = 1;
  let attemptId = randomUUID();
  let attemptKind: Parameters<NonNullable<ProtectedTurn["modelAttempt"]>>[0]["kind"] = "primary";
  let emittedAnswer = false;
  let earlierAnswers = "";
  let streamedAnswer = "";
  let answerBoundary = 0;
  let hasWorkText = false;
  const liveAnswer = (segment: string) =>
    earlierAnswers && segment ? `${earlierAnswers}\n\n${segment}` : earlierAnswers || segment;
  const moveNarration = async (text: string, keep = 0) => {
    const retained = streamedAnswer.slice(0, keep);
    const visible = liveAnswer(retained);
    if (emittedAnswer && streamedAnswer !== retained) {
      turn.resetAnswer?.();
      if (visible) {
        await turn.delta(visible);
      }
    }
    emittedAnswer = Boolean(visible);
    streamedAnswer = retained;
    answerBoundary = retained.length;
    if (text.trim()) {
      await turn.reasoning(copilotWorkNote(text, hasWorkText));
      hasWorkText = true;
    }
  };
  let lastNativeEvent: NativeSendEvent | undefined;
  let lastNativeTool: string | undefined;
  let nativeToolSeen = false;
  const reasoning: string[] = [];
  let selection: Selection = turn.input;
  let recoveringFinalAnswer = false;
  let sparkyReachedOutputLimit = false;
  let outputLimitStops = 0;
  let reason: string | undefined;
  let modelFallback: ProtectedMessage["modelFallback"];
  const selectChatFallback = (fallback: Selection) => {
    const label = fallback.copilotModel?.model.label;
    modelFallback = {
      requestedModel: { provider: turn.input.provider, id: turn.input.model },
      effectiveModel: {
        provider: fallback.provider,
        id: fallback.model,
        ...(label && { label }),
      },
      reason: "sparky_unavailable",
    };
    turn.nativeFallbackSelected?.(modelFallback);
  };
  const authority = {
    signal: turn.signal,
    assertCurrent() {
      turn.assertCurrent();
      turn.assertNativePrimaryAccount?.();
    },
    async revalidate() {
      await turn.revalidate();
      turn.assertNativePrimaryAccount?.();
    },
  };
  const noteAttempt = (
    outcome?: "completed" | "failed" | "cancelled",
    issue?: ProtectedTurnIssue,
  ) =>
    turn.modelAttempt?.({
      id: attemptId,
      number: attemptNumber,
      kind: attemptKind,
      provider: selection.provider,
      model: selection.model,
      outcome,
      issue,
    });
  const noteSkipped = (
    target: Pick<Selection, "provider" | "model">,
    kind: Parameters<NonNullable<ProtectedTurn["modelAttempt"]>>[0]["kind"],
    skipReason: NonNullable<
      Parameters<NonNullable<ProtectedTurn["modelAttempt"]>>[0]["skipReason"]
    >,
  ) =>
    turn.modelAttempt?.({
      id: randomUUID(),
      number: null,
      kind,
      provider: target.provider,
      model: target.model,
      skipReason,
    });
  const record = (
    outcome: string,
    issue?: ReturnType<typeof providerTurnIssue>,
    continuationBlocked?: NativeWorkerRequestFailure["failure"]["sparkyContinuationBlocked"],
  ) => {
    if (recorded) {
      return;
    }
    recorded = true;
    noteAttempt(
      turn.signal.aborted || outcome === "interrupted"
        ? "cancelled"
        : outcome === "complete"
          ? "completed"
          : "failed",
      issue,
    );
    turn.modelRequest(
      {
        requestId: randomUUID(),
        provider: selection.provider,
        model: selection.model,
        workClass: "protected-native",
        outcome,
        usageSource: metered ? "sdk" : null,
        wallDurationMs: Math.round(performance.now() - started),
        queueWaitMs: null,
        timeToHeadersMs: null,
        timeToFirstByteMs: null,
        timeToFirstOutputMs: firstModelOutputMs,
        timeToFirstTextMs: null,
        timeToFirstReasoningMs: null,
        inputTokens: metered ? usage.input : null,
        outputTokens: metered ? usage.output : null,
        cacheReadTokens: metered && cacheReadReported ? usage.cacheRead : null,
        cacheWriteTokens: metered ? usage.cacheWrite : null,
        reasoningTokens: null,
        outputLimitStops,
      },
      selection.accountGrantId,
      issue,
      {
        attempt_id: attemptId,
        observation: "attempt_summary",
        ...(selection.provider === "sparky" && { wire_link: "unavailable" }),
        ...(continuationBlocked && { sparky_continuation_blocked: continuationBlocked }),
      },
    );
  };
  const recordFailure = (failure: NativeWorkerRequestFailure["failure"]) => {
    const { reason: failureReason, status } = failure;
    if (selection.provider === "sparky" && failure.sparkyExchangeInFlight !== undefined) {
      turn.noteSparkyWatchdog?.(failure.sparkyExchangeInFlight);
    }
    const issue = providerTurnIssue(failure, recoveringFinalAnswer);
    if (
      selection.provider === "sparky" &&
      failureReason === "no_response" &&
      sparkyReachedOutputLimit
    ) {
      issue.summary = "Sparky reached its response limit without giving a final answer.";
    } else if (selection.provider === "sparky" && failureReason === "stream_disconnected") {
      issue.summary = "Sparky's connection dropped mid-response.";
    }
    if (!turn.signal.aborted) {
      turn.nativeErrorDiagnostic?.(
        nativeSdkErrorDiagnostic(
          {
            phase: issue.phase,
            provider: selection.provider,
            model: selection.model,
            code: failure.diagnostic?.code,
            httpStatus: status ?? undefined,
            message: failure.diagnostic?.message,
          },
          selection.credential?.accessToken,
          nativeToolSeen,
        ),
      );
    }
    record(
      selection.provider === "sparky" &&
        (failure.sparkyOutage || status === 429 || status === 503 || status === 530)
        ? "provider_unavailable"
        : failureReason,
      issue,
      failure.sparkyContinuationBlocked,
    );
    return issue;
  };
  const noResponse = { reason: "no_response", status: null } as const;
  const beginNextAttempt = (continuing: boolean) => {
    attemptNumber++;
    attemptId = randomUUID();
    attemptKind = continuing ? "continuation" : "fallback";
    noteAttempt();
    recoveringFinalAnswer = continuing;
    recorded = false;
    metered = false;
    outputLimitStops = 0;
    inputReported = true;
    outputReported = true;
    cacheReadReported = false;
    if (!continuing) {
      researchRevisions?.clear();
      for (const [id, revision] of turn.assignedTopicRevisions ?? []) {
        researchRevisions?.set(id, revision);
      }
      automationGuidanceLoaded = Boolean(turn.preloadSkill);
      automationProposalCalled = false;
    }
    firstModelOutputMs = null;
    lastNativeEvent = undefined;
    lastNativeTool = undefined;
    usage = makeZeroUsageSnapshot();
    latestContextTokens = undefined;
    started = performance.now();
    turn.modelSelected?.(selection.provider, selection.model);
  };
  const hostFailureReasons = new Map<string, ProtectedToolFailureEvidence["reason"]>();
  const noteRecoveredPostRefusal: NonNullable<Parameters<typeof automationReplyFinalization>[1]> = (
    event,
    postFailureCode,
    hostFailureDetail,
  ) => {
    const evidenceId = `${event.turnId}:${event.callId}`;
    const toolFailure = recoveredPostRefusalFailure(postFailureCode);
    turn.toolCalls?.start(evidenceId, event.name, undefined, attemptId);
    turn.toolCalls?.finish(evidenceId, {
      operation: "post",
      status: "failed",
      failure: "tool_error",
      toolFailure,
      postFailureCode,
      hostFailureDetail,
    });
    hostFailureReasons.set(event.callId, toolFailure.reason);
  };
  const dispatchHost: Send["onTool"] = async (
    event,
    signal,
    _custody,
    readWorkspaceFile,
    writeWorkspaceFile,
  ) => {
    const evidenceId = `${event.turnId}:${event.callId}`;
    const toolEvidence = turn.toolCalls;
    const resultPost = event.name === "sessions_send";
    const noteMainPostRefusal = (refusal: { code: string; message: string }) => {
      if (
        resultPost &&
        isRecord(event.arguments) &&
        typeof event.arguments.sessionKey === "string" &&
        event.arguments.sessionKey.trim() === "main"
      ) {
        turn.noteAutomationMainPostRefusal?.(refusal.code, refusal.message);
      }
    };
    if (resultPost) {
      toolEvidence?.start(evidenceId, event.name);
    }
    let specificToolFailure = false;
    const noteFailure = (
      failureReason?: ProtectedToolFailureEvidence["reason"],
      errorClass: ProtectedToolFailureEvidence["errorClass"] = "Error",
      validation?: Pick<ProtectedToolFailureEvidence, "field" | "validationIssue">,
      detail?: string,
      postFailureCode?: string,
      researchFailureCode?: string,
    ) => {
      // The first specific reason wins; a generic error result never replaces it.
      const specific = failureReason !== undefined && failureReason !== "error_result";
      if (!specificToolFailure) {
        hostFailureReasons.set(event.callId, failureReason ?? "unknown");
        toolEvidence?.note(evidenceId, {
          failure: "tool_error",
          ...(detail && { hostFailureDetail: truncateUtf8Prefix(detail, 512) }),
          ...(postFailureCode && { operation: "post", postFailureCode }),
          ...(researchFailureCode && { researchFailureCode }),
          toolFailure: {
            stage: "host",
            errorClass,
            reason: failureReason ?? "unknown",
            ...validation,
          },
        });
        specificToolFailure ||= specific;
      }
    };
    const research = event.name === "research_topics";
    const automation = event.name.startsWith("automations_");
    const failResearch = (text: string) => {
      noteFailure("error_result");
      const activity = visibleTool(event.name, event.callId, "failed");
      if (activity) {
        hostActivity.set(event.callId, activity);
      }
      return { type: "reply" as const, text };
    };
    const automationOutcome = (
      status: string,
      code?: string,
      message?: string,
      validationErrors?: unknown,
    ) => {
      const text = JSON.stringify({ status, ...(code && { code }), ...(message && { message }) });
      if (["invalid", "failed", "unavailable", "not_found", "version_mismatch"].includes(status)) {
        noteFailure(
          code === "tool_unavailable"
            ? "unavailable"
            : code === "proposal_input" || code === "invalid_arguments" || status === "invalid"
              ? "invalid_arguments"
              : status === "version_mismatch"
                ? "tool_reported_error"
                : "error_result",
        );
        if (status === "version_mismatch") {
          toolEvidence?.noteHostFailure(evidenceId, {
            operation: event.name,
            errorClass: "Error",
            code: status,
          });
        }
        const proposal = event.name === "automations_propose";
        const [failureReason, label] =
          code === "tool_unavailable"
            ? ["tool_unavailable", "The automation proposal tool was not available."]
            : code === "proposal_input" || code === "invalid_arguments"
              ? ["invalid_arguments", "The automation proposal was missing or had invalid details."]
              : status === "not_found"
                ? ["not_found", "The saved automation could not be found."]
                : status === "version_mismatch"
                  ? ["version_mismatch", "The saved automation changed. Ask again to revise it."]
                  : status === "invalid"
                    ? ["invalid_draft", "The automation proposal had invalid settings."]
                    : ["tool_failed", "The automation proposal could not be prepared."];
        if (proposal) {
          if (Array.isArray(validationErrors)) {
            const first = projectAutomationValidationField(validationErrors[0]);
            if (first) {
              // List items report the list's field; fact paths cannot hold an index.
              const path = first.field.replace(/\.\d+$/u, "");
              const location = toolArgumentFacts.argument_location.safeParse(path);
              const field = toolArgumentFacts.argument_field.safeParse(path.split(".").at(-1));
              toolEvidence?.noteArgumentFailure(evidenceId, {
                argument_code: first.code,
                ...(field.success && { argument_field: field.data }),
                ...(location.success && { argument_location: location.data }),
                ...(validationErrors.length > 1 && { argument_count: validationErrors.length }),
              });
            }
          }
          const fields = projectAutomationValidationFields(validationErrors);
          console.info(
            "[protected-automation-proposal-failure]",
            JSON.stringify({
              requestId: turn.input.requestId ?? turn.runId,
              reason: failureReason,
              ...(fields.length > 0 && { fields }),
            }),
          );
        }
        const activity = visibleTool(event.name, event.callId, "failed");
        if (activity) {
          if (proposal) {
            activity.label = label;
          }
          hostActivity.set(event.callId, activity);
        }
      }
      return { type: "reply" as const, text };
    };
    const workspaceTool = readWorkspaceFile
      ? workspacePublication
      : writeWorkspaceFile
        ? workspaceOpen
        : undefined;
    const toolName = workspaceTool ? "file" : event.name;
    const tool = tools.get(toolName);
    const parameters = workspaceTool?.parameters ?? tool?.parameters;
    let operation = readWorkspaceFile
      ? "publish"
      : writeWorkspaceFile
        ? "open"
        : resultPost
          ? "post"
          : event.name;
    let researchReadAction: "due" | "list" | "lookup" | undefined;
    let result: Awaited<ReturnType<AnyAgentTool["execute"]>>;
    // The worker transport fences tool dispatch and result delivery; individual
    // tools still own fresh checks at their disclosure and mutation boundaries.
    signal.throwIfAborted();
    turn.assertCurrent();
    try {
      const toolInput =
        !workspaceTool && tool?.prepareArguments
          ? tool.prepareArguments(event.arguments)
          : event.arguments;
      const proposalParameters =
        tool && toolName === AUTOMATIONS_PROPOSE_TOOL_NAME
          ? automationProposalValidationParameters(toolInput)
          : undefined;
      const validationParameters =
        proposalParameters ??
        (toolName === "file" && !workspaceTool ? alcoveFileDefinition.parameters : parameters);
      const admittedArguments =
        validationParameters && Value.Check(validationParameters, toolInput);
      if (toolName === "search_messages" && admittedArguments && isRecord(toolInput)) {
        toolEvidence?.noteMessagesRead(evidenceId, {
          messages_mode: typeof toolInput.query === "string" ? "search" : "list",
          messages_explicit_dates: [toolInput.day, toolInput.since, toolInput.until].some(
            (value) => typeof value === "string",
          ),
        });
      }
      const proposalAction = proposalParameters && automationProposalAction(toolInput);
      if (proposalAction) {
        toolEvidence?.noteAction(evidenceId, proposalAction);
      }
      if (
        toolEvidence &&
        parameters &&
        isRecord(toolInput) &&
        typeof toolInput.action === "string" &&
        /^[a-z_]{1,40}$/u.test(toolInput.action)
      ) {
        const branch: unknown = actionBranch(validationParameters ?? parameters, toolInput);
        const action = isRecord(branch) && isRecord(branch.properties) && branch.properties.action;
        if (isRecord(action) && action.const === toolInput.action) {
          toolEvidence.noteAction(evidenceId, toolInput.action);
        }
      }
      if (
        (research || event.name === "file") &&
        isRecord(toolInput) &&
        typeof toolInput.action === "string" &&
        /^[a-z_]{1,40}$/u.test(toolInput.action)
      ) {
        const { action, limit } = toolInput;
        if (admittedArguments) {
          operation = action;
        }
        if (research && (action === "due" || action === "list" || action === "lookup")) {
          researchReadAction = action;
        }
        toolEvidence?.note(evidenceId, {
          ...(admittedArguments && { operation: action }),
          // Unadmitted arguments are model input; only a schema-valid limit is evidence.
          ...(researchReadAction &&
            admittedArguments &&
            typeof limit === "number" && { requestedLimit: limit }),
        });
      }
      if (!tool || !admittedArguments) {
        noteMainPostRefusal(
          tool
            ? {
                code: "post_invalid_arguments",
                message: "Check the required result-post arguments and limits.",
              }
            : { code: "post_unavailable", message: "The run has no available Main posting tool." },
        );
        let unsupportedFields: string[] = [];
        const validation =
          tool &&
          validationParameters &&
          describeHostToolValidation(
            validationParameters,
            toolInput,
            (facts) => toolEvidence?.noteArgumentFailure(evidenceId, facts),
            proposalParameters ? parameters : undefined,
            (fields) => (unsupportedFields = fields),
            research,
          );
        const researchValidation =
          research && tool ? describeInvalidRequest(toolInput, "telemetry") : undefined;
        noteFailure(
          tool ? "invalid_arguments" : "unavailable",
          "ToolInputError",
          validation,
          researchValidation,
          resultPost ? (tool ? "post_invalid_arguments" : "post_unavailable") : undefined,
        );
        if (automation) {
          return automationOutcome(
            "invalid",
            tool ? "invalid_arguments" : "tool_unavailable",
            proposalParameters
              ? automationProposalRejection(toolInput, validation)
              : "Check the automation draft and the tool schema before trying again.",
          );
        }
        if (research) {
          return failResearch(
            tool
              ? truncateUtf8Prefix(describeInvalidRequest(toolInput, "member-reply"), 1024)
              : "Research is not available in this run.",
          );
        }
        if (tool && isRecord(toolInput)) {
          if (toolName === "sessions_send") {
            if ("contextId" in toolInput) {
              return {
                type: "reply",
                text: "Replace contextId with topicIds containing one current topic ID.",
              };
            }
            if (validation?.field === "topicIds") {
              return { type: "reply", text: "Set topicIds to an array with one current topic ID." };
            }
          }
          const connectors = turn.nativeConnectors;
          if (connectors?.names.some((name) => name === toolName)) {
            const problem = connectorTopicSelectionProblem(
              toolName,
              toolInput,
              connectors.bindTopicReads === true,
            );
            if (problem) {
              return { type: "reply", text: problem };
            }
          }
        }
        return {
          type: "reply",
          text: tool
            ? hostToolArgumentRejection(
                validation,
                unsupportedFields,
                toolName === "file" && !workspaceTool
                  ? fileUpdateArgumentRepair(toolInput)
                  : undefined,
              )
            : "Invalid arguments for this tool.",
        };
      }
      if (
        readWorkspaceFile &&
        turn.fileActions &&
        Value.Check(workspaceFilePublicationSchema, toolInput)
      ) {
        const published = await turn.fileActions.publishWorkspace(toolInput, async () => {
          const first = await readWorkspaceFile(0);
          const reservation = await nativePublicationBuffers.reservePublication(first.totalBytes, {
            memberKey: turn.profileId,
            signal,
            assertCurrent: () => turn.assertCurrent(),
            revalidate: () => turn.revalidate(),
          });
          try {
            const bytes = Buffer.alloc(first.totalBytes);
            first.bytes.copy(bytes);
            for (let offset = first.bytes.length; offset < bytes.length;) {
              const next = await readWorkspaceFile(offset);
              if (next.totalBytes !== bytes.length) {
                throw new MemberWorkerFailure("invalid-request");
              }
              next.bytes.copy(bytes, offset);
              offset += next.bytes.length;
            }
            await turn.revalidate();
            signal.throwIfAborted();
            turn.assertCurrent();
            return { bytes, release: () => reservation.release() };
          } catch (error) {
            reservation.release();
            throw error;
          }
        });
        result = {
          content: [{ type: "text", text: JSON.stringify(published) }],
          details: published,
        };
      } else if (
        writeWorkspaceFile &&
        turn.fileActions &&
        Value.Check(workspaceFileOpenSchema, toolInput)
      ) {
        const { file, bytes } = await turn.fileActions.readWorkspace(toolInput.id);
        const path = `saved-${randomUUID()}-${file.name}`;
        await turn.revalidate();
        await writeWorkspaceFile(path, bytes);
        const opened = { path, id: file.id, filename: file.name, expectedVersion: file.version };
        result = { content: [{ type: "text", text: JSON.stringify(opened) }], details: opened };
      } else if (workspaceTool) {
        throw new ProtectedError(
          422,
          "workspace_file_unavailable",
          "This workspace file operation is unavailable.",
        );
      } else if (toolName === "memory_search" && researchForMemory) {
        result = await searchMemoryAndResearch(
          tool,
          researchForMemory,
          event.callId,
          toolInput,
          signal,
          (error) => {
            turn.assertCurrent();
            const { code, errorClass } = describeNativeHostToolError("research_topics", error);
            turn.nativeErrorDiagnostic?.(
              `Memory search: Research lookup failed: code=${code}: class=${errorClass}`,
            );
          },
        );
      } else {
        result = await tool.execute(event.callId, toolInput, signal);
      }
    } catch (error) {
      if (
        error instanceof MemberWorkerConnectionLost ||
        (workspaceTool && error instanceof MemberWorkerFailure)
      ) {
        throw error;
      }
      signal.throwIfAborted();
      turn.assertCurrent();
      const postRefusal = resultPost
        ? (resultPostRefusal(error) ?? postOutcomeUnconfirmed)
        : undefined;
      if (postRefusal) {
        noteMainPostRefusal(postRefusal);
      }
      const researchRefusal = research ? researchToolRefusal(error) : undefined;
      const refusal =
        postRefusal?.message ??
        (research ? researchRefusal?.message : safeNativeToolFailureDetail(toolName, error));
      const diagnostic = describeNativeHostToolError(toolName, error);
      const { errorClass, frames } = diagnostic;
      const failureReason = nativeHostToolFailureReason(
        toolName,
        error,
        postRefusal?.code,
        diagnostic,
      );
      const fileDetail =
        toolName === "file" ? projectToolInput(toolName, event.arguments) : undefined;
      const code = postRefusal?.code ?? researchRefusal?.code ?? diagnostic.code;
      const sourceFrame = frames[0]?.replace(/:\d+$/u, "");
      toolEvidence?.start(evidenceId, event.name);
      if (isMessagesReadTool(toolName)) {
        const stage = connectorReadFailureStage(error);
        if (stage !== "unclassified") {
          toolEvidence?.noteConnectorReadStage(evidenceId, stage);
        }
      }
      noteFailure(
        failureReason,
        errorClass,
        undefined,
        refusal,
        postRefusal?.code,
        researchRefusal?.code,
      );
      toolEvidence?.noteHostFailure(evidenceId, {
        operation,
        errorClass,
        ...(postRefusal || researchRefusal ? {} : { code }),
        exception: { httpStatus: diagnostic.httpStatus },
        ...(failureReason === "unknown" && sourceFrame && { sourceFrame }),
      });
      turn.nativeErrorDiagnostic?.(
        `Native send: ${errorClass}: event=tool: tool=${event.name}: code=${code}${sourceFrame ? `: source=${sourceFrame}` : ""}`,
      );
      const activity = visibleTool(event.name, event.callId, "failed");
      if (activity) {
        activity.detail = fileDetail;
        hostActivity.set(event.callId, activity);
      }
      if (toolName === "file" && refusal) {
        return { type: "reply", text: refusal };
      }
      if (automation) {
        const issue = publicError(error);
        return automationOutcome(
          "failed",
          issue.code,
          redactSensitiveText(issue.message, { mode: "tools" }).slice(0, 1024),
        );
      }
      if (research) {
        return failResearch(
          refusal ??
            "The Research tool could not confirm the operation. Read the topic before retrying a write.",
        );
      }
      if ((event.name === "sessions_history" || event.name === "sessions_send") && refusal) {
        return { type: "reply", text: refusal };
      }
      if (
        toolName === "memory_get" &&
        error instanceof Error &&
        diagnostic.httpStatus === 400 &&
        isTrustedToolInputError(error)
      ) {
        return { type: "reply", text: truncateUtf8Prefix(error.message, 512) };
      }
      return {
        type: "reply",
        text: "The tool could not confirm success. Do not claim it succeeded or repeat a write. Continue with the available information or choose a different action.",
      };
    }
    signal.throwIfAborted();
    turn.assertCurrent();
    if (toolEvidence) {
      const outcome = projectHostToolResult(toolName, result.details);
      if (outcome) {
        toolEvidence.noteResultOutcome(evidenceId, outcome);
      }
      if (
        toolName === NOTIFICATION_DECISION_TOOL_NAME &&
        isRecord(result.details) &&
        result.details.status === "decided" &&
        typeof result.details.notify === "boolean"
      ) {
        toolEvidence.noteNotificationDecision(evidenceId, result.details.notify);
      }
    }
    if (researchReadAction && isRecord(result.details) && Array.isArray(result.details.topics)) {
      toolEvidence?.note(evidenceId, { returnedCount: result.details.topics.length });
    }
    let text = result.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    let visibleResearch = result.details;
    if (
      (researchReadAction === "list" || researchReadAction === "lookup") &&
      Buffer.byteLength(text) > MEMBER_WORKER_TOOL_RESULT_BYTES
    ) {
      const fullOutputBytes = Buffer.byteLength(text);
      const fitted = compactResearchReadReply(result.details);
      if (fitted) {
        text = fitted.text;
        visibleResearch = fitted.visible;
        toolEvidence?.note(evidenceId, {
          returnedCount: fitted.count,
          ...(researchReadAction === "lookup" && { fullOutputBytes }),
        });
        toolEvidence?.noteResultOutcome(evidenceId, "truncated");
      }
    }
    if (automation && isRecord(result.details) && typeof result.details.status === "string") {
      const { status, reason: refusalReason, error } = result.details;
      const code =
        typeof refusalReason === "string"
          ? refusalReason
          : isRecord(error)
            ? error.code
            : undefined;
      automationOutcome(
        status,
        typeof code === "string" ? code : undefined,
        undefined,
        status === "invalid" ? result.details.errors : undefined,
      );
    }
    if (Buffer.byteLength(text) > MEMBER_WORKER_TOOL_RESULT_BYTES) {
      noteFailure("result_too_large", "RangeError");
      if (research) {
        return failResearch(
          "The Research result is too large to return. Read a smaller page. If this was a write, reread before retrying it.",
        );
      }
      return {
        type: "reply",
        text: "The tool result is too large to return. Request a smaller result.",
      };
    }
    const projection = projectToolResult(toolName, result.details);
    if (isProtectedConnectorCountTool(toolName) && isRecord(result.details)) {
      const { returnedCount } = result.details;
      if (toolName === "search_messages" && typeof result.details.truncated === "boolean") {
        toolEvidence?.noteMessagesRead(evidenceId, {
          messages_truncated: result.details.truncated,
        });
      }
      if (
        typeof returnedCount === "number" &&
        Number.isSafeInteger(returnedCount) &&
        returnedCount >= 0 &&
        returnedCount <= 50
      ) {
        toolEvidence?.note(evidenceId, { returnedCount });
      }
    }
    const toolOutcome = projectToolOutcome(toolName, result.details);
    if (toolOutcome?.httpStatus !== undefined) {
      toolEvidence?.note(evidenceId, { httpStatus: toolOutcome.httpStatus });
    }
    const connectorFailure = projectConnectorFailure(event.name, result.details);
    if (
      connectorFailure ||
      (isRecord(result.details) &&
        (result.details.status === "error" ||
          result.details.kind === "error" ||
          (resultPost && result.details.status === "forbidden")))
    ) {
      if (
        connectorFailure &&
        isRecord(result.details) &&
        isConnectorReadStage(result.details.connectorReadStage)
      ) {
        toolEvidence?.noteConnectorReadStage(evidenceId, result.details.connectorReadStage);
      }
      const messagesReason =
        isMessagesReadTool(toolName) &&
        isRecord(result.details) &&
        result.details.status === "unavailable" &&
        isMessagesReadFailureCode(result.details.messagesReadFailure)
          ? result.details.messagesReadFailure
          : undefined;
      const gmailFailure = projectGmailReadFailure(toolName, result.details);
      const adminFailure =
        toolName === adminTelemetryTool &&
        isRecord(result.details) &&
        isAdminTelemetryFailureCode(result.details.code)
          ? result.details.code
          : undefined;
      const connectorHostFault =
        connectorFailure &&
        isRecord(result.details) &&
        isConnectorHostFault(result.details.hostFault)
          ? result.details.hostFault
          : undefined;
      if (connectorHostFault || gmailFailure || adminFailure) {
        toolEvidence?.noteHostFailure(evidenceId, {
          operation: toolName,
          errorClass: "Error",
          code: connectorHostFault ?? gmailFailure?.code ?? adminFailure,
          ...(connectorHostFault && { exception: {} }),
        });
        if (gmailFailure?.httpStatus !== undefined) {
          toolEvidence?.note(evidenceId, { httpStatus: gmailFailure.httpStatus });
        }
      }
      if (messagesReason === "invalid-arguments" && isRecord(result.details)) {
        const code = result.details.messagesWindowFailureCode;
        const count = result.details.messagesWindowFailureCount;
        if (isMessagesWindowFailureCode(code)) {
          const field = declaredToolField(
            definitions.find(({ name }) => name === event.name)?.parameters,
            messagesWindowFailureFields[code],
          );
          toolEvidence?.noteArgumentFailure(evidenceId, {
            argument_code: code,
            argument_field: field ?? "unknown_field",
            ...(typeof count === "number" &&
              Number.isSafeInteger(count) &&
              count > 1 && { argument_count: count }),
          });
        } else {
          toolEvidence?.noteArgumentFailure(evidenceId, { argument_code: "invalid_arguments" });
        }
      }
      const postRefusal = resultPost
        ? isRecord(result.details) && result.details.status === "forbidden"
          ? { code: "post_unavailable", message: "The run has no available Main posting tool." }
          : postOutcomeUnconfirmed
        : undefined;
      if (postRefusal) {
        noteMainPostRefusal(postRefusal);
      }
      noteFailure(
        messagesReason === "invalid-arguments" ? "invalid_arguments" : "error_result",
        undefined,
        undefined,
        gmailFailure?.code ?? messagesReason,
        postRefusal?.code,
      );
    } else if (
      event.name === "web_fetch" &&
      toolOutcome?.httpStatus !== undefined &&
      (toolOutcome.httpStatus < 200 || toolOutcome.httpStatus >= 300)
    ) {
      toolEvidence?.note(evidenceId, { failure: "http_error" });
    }
    if (projection.sources.length || projection.widgets.length || projection.files?.length) {
      // These events reach the app directly, before the worker fences the tool reply.
      await turn.revalidate();
    }
    await publishSources(projection.sources);
    for (const widget of projection.widgets) {
      await turn.widget(widget);
      retainedWidgets.set(event.callId, widget);
    }
    for (const file of projection.files ?? []) {
      retainedFiles.set(file.id, file);
      await turn.file?.(file);
    }
    const activity =
      hostActivity.get(event.callId) ?? visibleTool(event.name, event.callId, "done");
    if (activity) {
      activity.detail = mergeActivityDetail(
        projectToolInput(event.name, event.arguments),
        toolOutcome,
      );
      withActivityFile(activity, projectFileOutcome(toolName, result.details));
      hostActivity.set(event.callId, activity);
    }
    if (
      research &&
      researchRevisions &&
      isRecord(event.arguments) &&
      typeof event.arguments.action === "string" &&
      !event.arguments.action.startsWith("source_")
    ) {
      observeResearchRevisions(researchRevisions, visibleResearch);
    }
    return { type: "reply", text };
  };
  const dispatch: Send["onTool"] = async (...args) => {
    const dispatchedAt = performance.now();
    const [event] = args;
    if (event.name === "automations_propose") {
      automationProposalCalled = true;
    }
    const id = `${event.turnId}:${event.callId}`;
    turn.toolCalls?.start(
      id,
      event.name,
      Buffer.byteLength(JSON.stringify(event.arguments ?? null)),
      attemptId,
    );
    turn.toolCalls?.noteHostDispatch(id, dispatchedAt);
    if (turn.automationTrigger) {
      turn.toolCalls?.noteHostInvocation(id, event.arguments);
    }
    const toolCalls = turn.toolCalls;
    const result = await (toolCalls && event.name === "sessions_search"
      ? chatSearchDiagnostics.run(
          (facts) => toolCalls.noteChatSearch(id, facts),
          () => dispatchHost(...args),
        )
      : toolCalls && isMessagesReadTool(event.name)
        ? messagesReadPhaseObserver.run(
            (phase, ms) => toolCalls.noteMessagesReadPhase(id, phase, ms),
            () => dispatchHost(...args),
          )
        : dispatchHost(...args));
    turn.toolCalls?.finish(
      id,
      result.type === "reply"
        ? { status: "done", outputBytes: Buffer.byteLength(result.text) }
        : { status: "done" },
    );
    return result;
  };
  const compaction = createNativeCompactionProgress(turn);
  const onEvent = async (event: Parameters<Send["onEvent"]>[0], selected: Selection) => {
    turn.assertCurrent();
    if (event.type === "sdkTiming") {
      turn.noteNativeSdkTiming?.(event.report, selected.provider, selected.model);
    } else if (event.type === "modelCall") {
      turn.modelCallTiming?.(event.call);
      const call = event.call;
      turn.modelRequestObservation?.(
        {
          requestId: null,
          provider: selection.provider,
          model: call.model ?? selection.model,
          workClass: "protected-native",
          outcome: call.outcome,
          usageSource: "sdk",
          httpStatus: call.httpStatus,
          wallDurationMs: call.startAtMs === undefined ? null : call.endAtMs - call.startAtMs,
          queueWaitMs: null,
          timeToHeadersMs: null,
          timeToFirstByteMs: null,
          timeToFirstOutputMs:
            call.startAtMs === undefined || call.firstOutputAtMs === undefined
              ? null
              : call.firstOutputAtMs - call.startAtMs,
          timeToFirstTextMs: null,
          timeToFirstReasoningMs: null,
          inputTokens: call.inputTokens ?? null,
          outputTokens: call.outputTokens ?? null,
          cacheReadTokens: call.cacheReadTokens ?? null,
          cacheWriteTokens: call.cacheWriteTokens ?? null,
          reasoningTokens: null,
        },
        {
          attempt_id: attemptId,
          observation: "guest_model_call",
          ...(selection.provider === "sparky" && { wire_link: "unavailable" }),
          failure_kind: call.failureKind,
        },
      );
    } else if (event.type === "sources") {
      for (const { url } of projectNativeWebSources(event.missingPages ?? [])) {
        missingPages.add(url);
        retainedSources.delete(url);
      }
      await publishSources(projectNativeWebSources(event.sources));
    } else if (event.type === "usage") {
      if (!metered) {
        firstModelOutputMs = event.outputTtftMs ?? null;
        if (event.requestBodyBytes !== undefined) {
          turn.noteTiming?.("nativeFirstRequestBytes", event.requestBodyBytes);
        }
        if (event.transport !== undefined) {
          turn.noteTiming?.("nativeFirstRequestWebSocket", Number(event.transport === "websocket"));
        }
        if (event.websocketFallbackStartedThisCall !== undefined) {
          turn.noteTiming?.(
            "nativeFirstRequestStartedWsFallback",
            Number(event.websocketFallbackStartedThisCall),
          );
        }
        if (
          event.websocketFallbackStartedThisCall === true &&
          event.websocketFallbackAfterMs !== undefined
        ) {
          turn.noteTiming?.("nativeFirstRequestWsFallbackMs", event.websocketFallbackAfterMs);
        }
      }
      metered = true;
      // Sparky's relay hides its length stop from the SDK; the host counts it from the raw stream.
      outputLimitStops += Number(event.outputLimit === true && selection.provider !== "sparky");
      inputReported &&= event.inputTokens !== undefined && event.inputTokens !== null;
      outputReported &&= event.outputTokens !== undefined && event.outputTokens !== null;
      cacheReadReported ||= event.cacheReadTokens !== undefined;
      usage.input += event.inputTokens ?? 0;
      usage.output += event.outputTokens ?? 0;
      usage.cacheRead += event.cacheReadTokens ?? 0;
      usage.cacheWrite += event.cacheWriteTokens ?? 0;
      latestContextTokens =
        event.inputTokens ||
        derivePromptTokens({
          cacheRead: event.cacheReadTokens ?? 0,
          cacheWrite: event.cacheWriteTokens ?? 0,
        }) ||
        latestContextTokens;
    } else if (event.type === "delta") {
      if (event.sdkFirstTextMs !== undefined) {
        turn.noteTiming?.("nativeSdkFirstTextMs", event.sdkFirstTextMs);
      }
      if (!emittedAnswer && !reasoning.length) {
        turn.markTiming("firstProviderOutputMs", attemptNumber);
      }
      emittedAnswer = true;
      const delta = earlierAnswers && !streamedAnswer ? `\n\n${event.text}` : event.text;
      streamedAnswer += event.text;
      await turn.delta(delta);
    } else if (event.type === "answerReady") {
      answerBoundary = streamedAnswer.length;
      turn.answerReady?.();
    } else if (event.type === "answerWorkFailed") {
      const activity: ProtectedActivity = {
        id: randomUUID(),
        kind: "tool",
        status: "failed",
        label:
          event.reason === "stream_disconnected"
            ? "Connection lost while finishing background work"
            : event.reason === "timeout" || event.reason === "stall"
              ? "Background work timed out after the answer"
              : "Background work failed after the answer",
      };
      console.warn(
        "[protected-answer-work]",
        JSON.stringify({ runId: turn.runId, reason: event.reason }),
      );
      await turn.activity(activity);
      journalActivity.set(activity.id, activity);
    } else if (event.type === "steeringTaken") {
      await moveNarration("", answerBoundary);
      earlierAnswers = liveAnswer(streamedAnswer);
      streamedAnswer = "";
      answerBoundary = 0;
    } else if (event.type === "narration") {
      await moveNarration(event.text ?? streamedAnswer.slice(answerBoundary), answerBoundary);
    } else if (event.type === "compaction") {
      compaction(event.status, !turn.automationTrigger || (!emittedAnswer && !reasoning.length));
    } else if (event.type === "reasoning") {
      if (!emittedAnswer && !reasoning.length) {
        turn.markTiming("firstProviderOutputMs", attemptNumber);
      }
      reasoning.push(event.text);
      hasWorkText = true;
      turn.reasoningLength(event.text.length);
      await turn.reasoning(event.text);
    } else {
      const enriched = event.status !== "running" ? hostActivity.get(event.callId) : undefined;
      const evidenceId = `${event.turnId}:${event.callId}`;
      let failureReason: ProtectedToolFailureEvidence["reason"] | undefined;
      if (event.status === "running") {
        turn.toolCalls?.start(evidenceId, event.name, event.inputBytes, attemptId);
      } else {
        const httpStatus = event.httpStatus ?? enriched?.detail?.httpStatus;
        const browser = event.browserFailure;
        const browserFailure = browser && {
          stage: browser.stage,
          cause: browser.error,
          ...(browser.rpcPhase && { rpcPhase: browser.rpcPhase }),
          ...(browser.errorClass && { errorClass: browser.errorClass }),
          ...(event.durationMs !== undefined && { durationMs: event.durationMs }),
        };
        const hostFailureReason = hostFailureReasons.get(event.callId);
        hostFailureReasons.delete(event.callId);
        const failure =
          httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300)
            ? ("http_error" as const)
            : enriched?.status === "failed" || hostFailureReason !== undefined
              ? ("tool_error" as const)
              : event.status === "failed" || browserFailure
                ? ("sdk_error" as const)
                : undefined;
        const diagnostic = event.toolFailure;
        const pluginLoad = event.name === "load_plugin";
        const field =
          diagnostic?.reason === "invalid_arguments" && diagnostic.field
            ? declaredToolField(
                pluginLoad
                  ? loadPluginParameters
                  : definitions.find(({ name }) => name === event.name)?.parameters,
                diagnostic.field,
              )
            : undefined;
        if (diagnostic?.reason === "invalid_arguments") {
          turn.toolCalls?.noteArgumentFailure(evidenceId, {
            argument_code:
              diagnostic.argumentIssue?.kind ?? (pluginLoad ? "invalid_arguments" : "other"),
            ...((diagnostic.field || (pluginLoad && !diagnostic.argumentIssue)) && {
              argument_field: field ?? "unknown_field",
            }),
          });
        }
        turn.toolCalls?.finish(evidenceId, {
          status: failure ? "failed" : "done",
          ...(failure && { failure }),
          durationMs: event.durationMs,
          browserTiming: event.browserTiming,
          ...(event.shellExitCode !== undefined && { shellExitCode: event.shellExitCode }),
          ...(event.outputBytes !== undefined && { outputBytes: event.outputBytes }),
          ...(httpStatus !== undefined && { httpStatus }),
          ...(event.name === "web_fetch" &&
            event.fetchOutcome && { fetchOutcome: event.fetchOutcome }),
          ...(event.nativeFetchFailureCode && {
            nativeFetchFailureCode: event.nativeFetchFailureCode,
          }),
          ...(failure &&
            (!browserFailure || diagnostic?.argumentIssue) && {
              toolFailure: {
                stage: "sdk",
                errorClass: diagnostic?.errorClass ?? "other",
                reason: diagnostic?.reason ?? (failure === "http_error" ? "http_error" : "unknown"),
                ...(field && { field }),
                ...(diagnostic?.reason === "invalid_arguments" &&
                  diagnostic.argumentIssue && { argumentIssue: diagnostic.argumentIssue }),
              },
            }),
          ...(browserFailure && { browserFailure }),
        });
        if (failure) {
          failureReason =
            hostFailureReason ??
            diagnostic?.reason ??
            (failure === "http_error" ? "http_error" : "unknown");
          turn.toolFailure?.(
            event.name === NATIVE_WORKSPACE_PUBLICATION_TOOL ? "file" : event.name,
            httpStatus,
            browserFailure,
            failureReason,
            event.nativeFetchFailureCode,
          );
        }
      }
      const previousActivity = retainedActivity.get(event.callId);
      const target =
        event.target ??
        (previousActivity?.name === event.name ? previousActivity.target : undefined);
      const activity =
        enriched ??
        visibleTool(
          event.name,
          event.callId,
          event.status,
          target,
          event.browserFailure,
          event.httpStatus,
          event.durationMs,
        );
      if (activity) {
        if (event.status === "running") {
          activityStartedAt.set(event.callId, performance.now());
        } else {
          hostActivity.delete(event.callId);
          activity.status = activity.status === "failed" ? "failed" : event.status;
          if (
            activity.status === "failed" &&
            failureReason &&
            failureReason !== "http_error" &&
            !event.browserFailure
          ) {
            activity.detail = { ...activity.detail, reason: failureReason };
          }
          if (activity.status === "failed" && event.nativeFetchFailureCode) {
            activity.detail = { ...activity.detail, fetchFailure: event.nativeFetchFailureCode };
          }
          activity.finishedAt = Date.now();
          const start = activityStartedAt.get(event.callId);
          if (start !== undefined) {
            activity.durationMs = Math.round(performance.now() - start);
            activityStartedAt.delete(event.callId);
          }
        }
        await turn.activity(
          event.details
            ? copyActivityFile(activity, { ...activity, details: event.details })
            : activity,
        );
        // Saved chats read the details from the SDK journal, so no second copy is stored.
        journalActivity.set(event.callId, copyActivityFile(activity, structuredClone(activity)));
        retainedActivity.set(event.callId, {
          name: event.name,
          failed: activity.status !== "done",
          target:
            enriched || event.browserFailure || !activity.detail?.target
              ? undefined
              : event.name === "web_fetch" && target
                ? URL.parse(target)?.origin
                : activity.detail.target,
        });
      }
    }
  };
  let firstMessageGeneration: string | undefined;
  const open = async (
    selected: Selection,
    assertCredentialCurrent?: () => void,
    resumeFirstGeneration?: string,
  ) => {
    const sparky = selected.provider === "sparky";
    const traceSdk = !sparky && selected === selection ? turn.traceNativeSdk : undefined;
    const githubTools = sparky ? await turn.prepareNativeGithubTools?.() : undefined;
    const attemptAuthority = {
      ...authority,
      ...(sparky && { streamAuthority: turn.streamAuthority }),
      assertCurrent() {
        authority.assertCurrent();
        assertCredentialCurrent?.();
        githubTools?.assertCurrent();
      },
      async revalidate() {
        await authority.revalidate();
        assertCredentialCurrent?.();
        githubTools?.assertCurrent();
      },
    };
    await attemptAuthority.revalidate();
    const github = sparky
      ? (githubTools?.github ?? null)
      : nativeSessionCredential(selected.credential?.accessToken);
    const model = sparky ? `sparky/${selected.model}` : selected.model;
    if (!github || (sparky && !options.sparkyBaseUrl)) {
      throw new ProtectedError(401, "provider_credential_required", "Connect this provider first.");
    }
    const reasoningEffort = selected.copilotModel
      ? resolveOpenAIRequestReasoning(
          {
            ...selected.copilotModel.definition,
            provider: selected.provider,
            api: "openai-responses",
          },
          selected.thinking ?? "off",
        ).effort
      : undefined;
    const streamReasoning = selected.thinking !== undefined && selected.thinking !== "off";
    // Alcove's numeric tier choices are prompt budgets, not total SDK windows.
    const contextOptions = selected.copilotModel?.model.contextSizes?.options;
    const contextTier =
      selected.contextSize !== undefined && contextOptions?.includes(selected.contextSize)
        ? selected.contextSize === contextOptions[0]
          ? ("default" as const)
          : ("long_context" as const)
        : undefined;
    const reasoningSummary =
      !sparky &&
      selected.copilotModel?.definition.api === "openai-responses" &&
      selected.copilotModel.definition.reasoning &&
      streamReasoning
        ? ("concise" as const)
        : undefined;
    const sizeProbeId = randomUUID();
    const uploadLines = turn.nativeChatWorkspace
      ? (turn.input.attachments ?? [])
          .map((attachment) => mountedUploadLine(attachment, turn.id))
          .filter(Boolean)
          .join("\n")
      : "";
    const userPrompt = [turn.input.text, uploadLines].filter(Boolean).join("\n\n");
    const request: Send["turn"] = {
      model,
      reasoningEffort,
      reasoningSummary,
      ...(streamReasoning && { streamReasoning: true }),
      ...((turn.modelCallTiming || turn.modelRequestObservation) && { recordModelCalls: true }),
      ...(sparky && turn.automationTrigger === "scheduled" && { compactAutomation: true }),
      ...(turn.automationTrigger && { finalAnswerOnly: true }),
      ...(contextTier && { contextTier }),
      ...(seatsAero && { seatsAero: true }),
      ...(turn.loadedPlugins?.length && { loadedPlugins: turn.loadedPlugins }),
      ...(turn.preloadSkill && { preloadSkill: turn.preloadSkill }),
      ...(sparky && { contextSize: selected.contextSize }),
      prompt: protectedUserModelText(userPrompt, turn.replyContextText),
      ...((turn.replyContextText || uploadLines) && { displayPrompt: turn.input.text }),
      clientTurnId: journalRequestId,
      promptContext:
        [options.promptContext, proposalContext].filter(Boolean).join("\n\n") || undefined,
      tools: definitions,
      // A claimed warm worker may hold another admitted credential; the turn installs its own.
      ...(!sparky && { github }),
    };
    const requestLimit = turn.automationTrigger
      ? NATIVE_TURN_FRAME_BYTES
      : MEMBER_WORKER_FRAME_BYTES;
    const requestBytes = (candidate: Send["turn"]) => {
      const json = JSON.stringify({
        version: MEMBER_WORKER_VERSION,
        requestId: sizeProbeId,
        op: "native.exchange",
        workspaceId: sizeProbeId,
        jobId: sizeProbeId,
        frame: {
          ...candidate,
          ...(images.length > 0 && { imageCount: images.length }),
          type: "turn",
          turnId: sizeProbeId,
        },
      });
      if (!turn.automationTrigger) {
        return Buffer.byteLength(json);
      }
      // The guest relay serializes ASCII JSON before passing the turn to the SDK worker.
      // Counting the full envelope leaves room for the extra routing fields added at dispatch.
      let bytes = json.length;
      for (let index = 0; index < json.length && bytes <= requestLimit; index++) {
        if (json.charCodeAt(index) >= 0x7f) {
          bytes += 5;
        }
      }
      return bytes;
    };
    if (requestBytes(request) > requestLimit) {
      throw new ProtectedError(
        422,
        "native_turn_size",
        "This conversation and its tools exceed the native worker request size. Start a new chat or send a shorter message.",
      );
    }
    const posts =
      resumeFirstGeneration === undefined ? (turn.conversationLedgerPosts?.posts ?? []) : [];
    let deliveredPostSequence: number | undefined;
    for (let start = 0; start < posts.length; start++) {
      const context = [renderConversationPostContext(posts.slice(start)), turn.replyContextText]
        .filter(Boolean)
        .join("\n\n");
      const candidate = {
        ...request,
        prompt: protectedUserModelText(userPrompt, context),
        displayPrompt: turn.input.text,
      };
      if (requestBytes(candidate) <= requestLimit) {
        Object.assign(request, candidate);
        deliveredPostSequence = turn.conversationLedgerPosts?.through;
        break;
      }
    }
    let lastSeatsDiscovery: SeatsAeroDiscovery | undefined;
    let searchFailure: "github_search_startup_timeout" | "github_search_startup_failed" | undefined;
    let preservedAnswerEventId: string | undefined;
    const input: Send = {
      steering: turn.steering,
      onSdkCompaction: turn.sdkCompactionTelemetry,
      onReplyReadyToSave: turn.onReplyReadyToSave,
      turn: request,
      traceSdk,
      images,
      authority: attemptAuthority,
      async onPluginLoad({ type: _type, turnId: _turnId, ...event }) {
        if (
          event.skill &&
          event.phase === "settled" &&
          event.status === "loaded" &&
          loadedPlugins.size < 16
        ) {
          loadedPlugins.set(`${event.plugin}/${event.skill}`, {
            plugin: event.plugin,
            skill: event.skill,
          });
        }
        if (
          event.plugin === "automations" &&
          event.phase === "settled" &&
          event.status === "loaded"
        ) {
          automationGuidanceLoaded = true;
        }
        const travelFailed =
          event.phase === "settled" &&
          event.status === "connector_failed" &&
          event.plugin === "travel";
        const discovery = travelFailed ? lastSeatsDiscovery : undefined;
        console.info(
          "[protected-plugin-load]",
          JSON.stringify({
            requestId: turn.input.requestId ?? turn.runId,
            ...event,
            ...(travelFailed && { connector: "seats-aero", lastDiscovery: discovery ?? null }),
          }),
        );
        if (travelFailed) {
          turn.assertCurrent();
          const id = randomUUID();
          const discoveryReason = discovery?.reason;
          const stage = discovery?.phase === "connect" ? "connect" : "list tools";
          const status = discovery?.relayStatus ?? discovery?.httpStatus;
          const label = discoveryReason
            ? `Seats.aero could not ${stage}: ${seatsDiscoveryReason[discoveryReason]}`
            : "Seats.aero tools could not load";
          const activity: ProtectedActivity = {
            id,
            kind: "tool",
            status: "failed",
            label: status && status >= 400 ? `${label} (HTTP ${status})` : label,
            ...(status && status >= 400 && { detail: { httpStatus: status } }),
          };
          await turn.activity(activity);
          journalActivity.set(id, activity);
        }
      },
      ...(seatsAero && {
        seatsAeroDiscovery: {
          memberId: turn.profileId,
          afterReply: (discovery) => turn.refreshSeatsAeroDiscovery?.(discovery),
        },
        seatsAeroBudget: turn.seatsAeroBudget,
        onSeatsAeroFlightProof: turn.captureSeatsAeroFlightProof,
        onSeatsAeroDiscovery(result) {
          lastSeatsDiscovery = result;
          console.info(
            "[protected-seats-aero-discovery]",
            JSON.stringify({
              connector: "seats-aero",
              requestId: turn.input.requestId ?? turn.runId,
              ...result,
            }),
          );
        },
        onSeatsAeroCall(call, callId) {
          console.info(
            "[protected-seats-aero-call]",
            JSON.stringify({
              connector: "seats-aero",
              requestId: turn.input.requestId ?? turn.runId,
              callId,
              memberId: turn.profileId,
              ...call,
            }),
          );
        },
      }),
      async onEvent(event) {
        if (event.type === "sdkTiming") {
          turn.markStep("nativeSdkTimingReceived");
        } else if (event.type === "answerWorkFailed") {
          preservedAnswerEventId = event.answerEventId;
        }
        await onEvent(event, selected);
      },
      onToolExposure(snapshots, admittedTools) {
        turn.noteNativeToolExposure?.(
          snapshots,
          [...admittedTools, ...nativeBaseToolNames(model), githubSearchToolName],
          searchFailure,
        );
        const dispatchCatalog = snapshots.find(({ phase }) => phase === "dispatch");
        travelLoaderOffered =
          dispatchCatalog?.tools?.some(({ name }) => name === "load_plugin") ?? null;
      },
      onSparkyRequestTools: turn.noteNativeSparkyRequestTools,
      onSparkyGuestClose: turn.noteSparkyGuestClose,
      onSdkTurnOrder: turn.noteNativeSdkTurnOrder,
      onSparkyReply: turn.noteReplyRepeat && ((provider) => turn.noteReplyRepeat?.({ provider })),
      onSparkyRequestOutcome(outcome, openedAt, sentAt, headersAt) {
        sparkyReachedOutputLimit = outcome.finishReason === "length";
        outputLimitStops += Number(sparkyReachedOutputLimit);
        turn.noteSparkyRequestOutcome?.(outcome, openedAt, sentAt, headersAt);
        if (outcome.termination === sparkyStreamProviderError) {
          turn.modelRequestObservation?.(
            {
              requestId: null,
              provider: "sparky",
              model,
              workClass: "protected-native",
              outcome: "failed",
              usageSource: null,
              httpStatus: outcome.httpStatus,
              wallDurationMs: Math.round(performance.now() - openedAt),
              queueWaitMs: null,
              timeToHeadersMs: headersAt === undefined ? null : Math.round(headersAt - openedAt),
              timeToFirstByteMs: null,
              timeToFirstOutputMs: null,
              timeToFirstTextMs: null,
              timeToFirstReasoningMs: null,
              inputTokens: null,
              outputTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              reasoningTokens: null,
            },
            {
              attempt_id: attemptId,
              observation: "host_sparky_stream_error",
              wire_link: "unavailable",
              failure_kind: "api",
              termination: outcome.termination,
              ...(outcome.providerErrorCode && { provider_error_code: outcome.providerErrorCode }),
            },
          );
        }
      },
      onToolEvidenceTruncated: turn.toolCalls?.truncate,
      onBrowserPreparationFailure: turn.noteBrowserPreparationFailure,
      onFrame(type, tool) {
        if (type === "firstMessageSaved") {
          turn.markStep("nativeFirstMessageCommitStarted");
        }
        lastNativeEvent = type;
        if (type === "tool" || type === "activity") {
          nativeToolSeen = true;
        }
        if (tool) {
          lastNativeTool = tool;
        }
      },
      onTool: dispatch,
    };
    if (!sparky) {
      input.prepareContinuation = (current) => {
        recordFailure(noResponse);
        if (selected.accountGrantId) {
          turn.checkDelegatedModel?.(
            selected.accountGrantId,
            estimateNativeInputTokens(input.turn),
            latestContextTokens ?? usage.input,
          );
        }
        const { automationReply, ...finalization } = automationReplyFinalization(
          turn.pendingAutomationReply,
          noteRecoveredPostRefusal,
        );
        return {
          ...finalization,
          selection: { model, github, ...(automationReply && { automationReply }) },
          authority: current,
          async onStart() {
            await moveNarration(streamedAnswer);
            beginNextAttempt(true);
          },
        };
      };
    }
    if (selected.accountGrantId) {
      // Use the prompt that fit the worker, not the model's maximum context window.
      turn.checkDelegatedModel?.(selected.accountGrantId, estimateNativeInputTokens(input.turn));
    }
    turn.markStep("nativePromptReady");
    const mountedWorkspace = turn.nativeChatWorkspace;
    const holdMount = turn.holdNativeChatWorkspace;
    const { prepare: prepareJournal, generation, onFirstMessage } = turn.prepareMainJournal;
    const firstChatId = resumeFirstGeneration === undefined ? turn.nativeFirstChatId : undefined;
    const invocation = {
      ...attemptAuthority,
      memberId: turn.profileId,
      sessionId: turn.target.nativeSessionId,
      chatWorkspace: mountedWorkspace,
      ...(mountedWorkspace &&
        holdMount && {
          prepareChatWorkspace: async () => ({
            workspace: mountedWorkspace,
            release: holdMount().release,
          }),
        }),
      ...(firstChatId ? { firstChatId } : { exactChat: true as const }),
      ...(turn.automationTrigger && { backgroundRun: true as const }),
    };
    const sparkyRoute =
      sparky && options.sparkyBaseUrl
        ? {
            model: selected.model,
            baseUrl: options.sparkyBaseUrl,
            resolveCredential: options.resolveSparkyKey,
          }
        : undefined;
    let journal: Awaited<ReturnType<typeof prepareJournal>> | undefined;
    const openSession = (githubSearchStartup: "bounded" | "disabled" = "bounded") => {
      const markSetup = firstOpenMark;
      firstOpenMark = undefined;
      return scriptBroker.openNativeCopilot(
        invocation,
        {
          type: "open",
          sessionId: randomUUID(),
          model,
          github,
          sparky: sparky ? { model: selected.model } : null,
          ...(github && { githubSearchStartup }),
        },
        sparkyRoute,
        markSetup,
        undefined,
        markSetup ? turn.noteTiming : undefined,
        async (worker, readWorkerFence) => {
          journal = await prepareJournal({ worker, readWorkerFence }, resumeFirstGeneration);
          return journal.opening;
        },
      );
    };
    const hotBindings =
      selected === selection ? turn.nativeWarmBindings?.(githubTools?.authProfileId) : undefined;
    if (hotBindings) {
      turn.markStep("nativeHotLookupStarted");
    }
    const hot = hotBindings
      ? await scriptBroker.takeReadyHot(
          invocation,
          hotBindings.binding,
          model,
          github,
          undefined,
          resumeFirstGeneration ?? generation ?? undefined,
          turn.noteTiming,
          turn.markStep,
          turn.noteWarmOrigin,
          turn.noteJoinedWarmPhases,
        )
      : undefined;
    if (hot && "workerFailure" in hot && hot.workerFailure) {
      turn.recordWarmWorkerFailure?.(hot.workerFailure);
    }
    let claimed: NativeSession | undefined;
    if (hot?.outcome === "ready") {
      const { session } = hot;
      turn.markStep("nativeHotLeaseReady");
      if (
        await session.claim(attemptAuthority, sparkyRoute?.resolveCredential, (refusal) =>
          turn.markStep(nativeClaimRefusalMarks[refusal]),
        )
      ) {
        turn.markStep("nativeHotClaimed");
        claimed = session;
      }
    } else if (hot) {
      turn.markStep(
        (
          {
            "no-lease": "nativeHotMissNoLease",
            "binding-mismatch": "nativeHotMissBindingMismatch",
          } as const
        )[hot.outcome],
      );
      if (hot.outcome === "binding-mismatch") {
        turn.markStep(
          (
            {
              "other-chat": "nativeHotMissBindingMismatchOtherChat",
              "journal-generation": "nativeHotMissBindingMismatchJournalGeneration",
              binding: "nativeHotMissBindingMismatchBinding",
              github: "nativeHotMissBindingMismatchGithub",
              trace: "nativeHotMissBindingMismatchTrace",
              model: "nativeHotMissBindingMismatchModel",
            } as const
          )[hot.mismatch],
        );
      } else {
        turn.markStep(
          (
            {
              "host-busy": "nativeHotMissNoLeaseHostBusy",
              unavailable: "nativeHotMissNoLeaseUnavailable",
              capacity: "nativeHotMissNoLeaseCapacity",
              "not-ready": "nativeHotMissNoLeaseNotReady",
              "start-failed": "nativeHotMissNoLeaseStartFailed",
              "after-claim": "nativeHotMissNoLeaseAfterClaim",
              expired: "nativeHotMissNoLeaseExpired",
              revoked: "nativeHotMissNoLeaseRevoked",
              replaced: "nativeHotMissNoLeaseReplaced",
              "workspace-lost": "nativeHotMissNoLeaseWorkspaceLost",
              "not-requested": "nativeHotMissNoLeaseNotRequested",
            } as const
          )[hot.reason],
        );
      }
    }
    const openWithIdentityRecovery = async () => {
      let githubSearchStartup: "bounded" | "disabled" = "bounded";
      let retriedSearchStartup = false;
      let retriedIdentity = false;
      for (;;) {
        try {
          return await openSession(githubSearchStartup);
        } catch (error) {
          const primary = error instanceof MemberWorkerRetirementError ? error.primary : error;
          if (
            primary instanceof NativeGithubSearchStartupTimeout ||
            primary instanceof NativeGithubToolsUnavailable
          ) {
            if (primary instanceof NativeGithubSearchStartupTimeout) {
              turn.noteGithubSearchStartupTimeout?.(primary.timing);
            }
            if (primary !== error || githubSearchStartup !== "bounded") {
              throw error;
            }
            await attemptAuthority.revalidate();
            if (!retriedSearchStartup) {
              retriedSearchStartup = true;
              continue;
            }
            searchFailure =
              primary instanceof NativeGithubSearchStartupTimeout
                ? "github_search_startup_timeout"
                : "github_search_startup_failed";
            githubSearchStartup = "disabled";
            continue;
          }
          if (
            !(primary instanceof NativeJournalOpenFailure) ||
            !primary.sdkFailure.identityFailure
          ) {
            throw error;
          }
          const { identityFailure, phase } = primary.sdkFailure;
          turn.noteSdkIdentityFailure?.(identityFailure);
          if (
            retriedIdentity ||
            turn.automationTrigger !== "scheduled" ||
            primary !== error ||
            phase !== "create" ||
            (identityFailure.kind === "http" && identityFailure.httpStatus < 500)
          ) {
            throw error;
          }
          retriedIdentity = true;
          // A direct open refusal means the broker has settled the failed workspace.
          await sleepWithAbort(500, turn.signal);
          await attemptAuthority.revalidate();
        }
      }
    };
    const session = claimed ?? (await openWithIdentityRecovery());
    if (claimed) {
      try {
        const prepared = generation === null ? claimed.freshJournal : claimed.restoredJournal;
        if (!prepared) {
          throw new Error(unclaimedSdkJournal);
        }
        journal = await prepareJournal(prepared, resumeFirstGeneration);
      } catch (error) {
        await claimed.close();
        throw error;
      }
    }
    const admittedJournal = journal;
    if (!admittedJournal) {
      await session.close();
      throw new Error(unadmittedSdkJournal);
    }
    turn.noteNativeSessionOpened?.(admittedJournal.opening.restore ? "reopened" : "fresh");
    if (admittedJournal.publishFirstMessage) {
      const publishFirstMessage = admittedJournal.publishFirstMessage;
      input.commitFirstMessage = async (sealed, messageId) => {
        turn.markStep("nativeFirstMessageJournalPublishStarted");
        try {
          firstMessageGeneration = await publishFirstMessage(sealed.manifest, sealed.source.read, {
            messageId,
            requestId: journalRequestId,
            runId: turn.runId,
            userText: turn.input.text,
            replyToPostId: turn.replyToPostId,
            attachments: turn.input.attachments?.map(({ metadata }) => metadata),
            modelImages,
            ownerTestSessionHash: turn.ownerTestSessionHash,
            mainPostSequence: deliveredPostSequence,
          });
        } catch (error) {
          journalFailure = journalPublishFailure(error);
          throw error;
        }
        turn.markStep("nativeFirstMessageJournalPublishSettled");
        await onFirstMessage?.();
        turn.markStep("nativeFirstMessageCommitSettled");
      };
    }
    if (resumeFirstGeneration !== undefined) {
      input.turn.resumeFirstMessage = true;
      input.images = undefined;
    }
    input.commitJournal = async (sealed, answer, continuation, stopped) => {
      const toolFailure =
        turn.automationTrigger && turn.toolCalls?.automationHostToolFailureSummary();
      if (toolFailure) {
        await turn.revalidate();
        throw new AutomationHostToolsFailed(toolFailure);
      }
      turn.markStep("journalCommitStarted");
      const answering = continuation ? selection : selected;
      await publishSources(projectReplySources(answer, missingPages));
      const activity = [...journalActivity.values()];
      const widgets = [...retainedWidgets].flatMap(([id, widget]) =>
        retainedActivity.get(id)?.failed ? [] : [widget],
      );
      const fallbackReason =
        continuation && answering !== selected
          ? reason === "timeout" || reason === "stall"
            ? "timeout"
            : reason === "stream_disconnected" ||
                reason === "overloaded" ||
                reason === "server_error"
              ? reason
              : "no_response"
          : reason !== "no_response" && Value.Check(ProtectedModelFallbackReasonSchema, reason)
            ? reason
            : undefined;
      const contextTokens = latestContextTokens;
      turn.markStep("journalPublishStarted");
      const publication = admittedJournal.publish(sealed.manifest, sealed.source.read, {
        requestId: journalRequestId,
        ...(input.turn.finalAnswerOnly &&
          session.finalAnswerOnlyAvailable && {
            finalAnswerOnly: true,
          }),
        runId: turn.runId,
        mainPostSequence: deliveredPostSequence,
        ...(turn.loadedPlugins || loadedPlugins.size
          ? { loadedPlugins: [...loadedPlugins.values()] }
          : {}),
        activityFileIds: activity.flatMap((row) => {
          const fileId = activityFileId(row);
          return fileId ? [[row.id, fileId] as const] : [];
        }),
        replyUsage:
          contextTokens !== undefined
            ? {
                contextTokens,
                ...(inputReported && usage.input > 0 && { inputTokens: usage.input }),
                ...(outputReported && usage.output > 0 && { outputTokens: usage.output }),
                ...(answering.contextSize !== undefined && { contextSize: answering.contextSize }),
                provider: answering.provider,
                model: answering.model,
              }
            : null,
        creationIntents: turn.mainCreationIntents?.(),
        ownerTestSessionHash: turn.ownerTestSessionHash,
        userText: turn.input.text,
        steering: turn.steering?.expected(),
        stopped,
        preservedAnswerEventId,
        replyToPostId: turn.replyToPostId,
        answer,
        continuation,
        noteReplyRepeat: turn.noteReplyRepeat,
        mark: turn.markStep,
        attachments: turn.input.attachments?.map(({ metadata }) => metadata),
        modelImages,
        reply: {
          answeringModel: {
            provider: answering.provider,
            id: answering.model,
            accountGrantId: answering.accountGrantId,
          },
          ...(fallbackReason && {
            fallbackReason,
            requestedModel: {
              provider: turn.input.provider,
              id: turn.input.model,
              accountGrantId: turn.input.accountGrantId,
            },
          }),
          ...(modelFallback && { modelFallback }),
          ...(activity.length && { activity }),
          ...(widgets.length && { widgets }),
          ...(retainedFiles.size && { files: [...retainedFiles.values()] }),
          ...(retainedSources.size && { sources: [...retainedSources.values()] }),
        },
      });
      try {
        await publication;
      } catch (error) {
        journalFailure = journalPublishFailure(error);
        throw error;
      } finally {
        turn.markStep("journalPublishSettled");
      }
    };
    return { session, input };
  };
  await turn.revalidate();
  const cachedFallback = turn.useCachedNativeFallback?.()
    ? await turn.prepareNativeFallback?.(turn.signal)
    : undefined;
  if (cachedFallback) {
    noteSkipped(selection, "primary", "cached_outage");
    selectChatFallback(cachedFallback);
    selection = cachedFallback;
    attemptKind = "fallback";
  }
  noteAttempt();
  turn.modelSelected?.(selection.provider, selection.model);
  turn.markStep("runnerStarting");
  const primary = await open(selection, cachedFallback?.assertCurrent).catch((error: unknown) => {
    if (error instanceof NativeGithubToolsUnavailable) {
      throw new ProtectedError(
        502,
        "provider_unavailable",
        "GitHub tools could not start. Retry deliberately.",
      );
    }
    if (!turn.signal.aborted) {
      try {
        const admissionError = error instanceof MemberWorkerRetirementError ? error.primary : error;
        const failure = publicError(admissionError);
        const issue = turnErrorIssue(failure, "sdk_session", admissionError);
        if (
          issue.reason === "sdk_error" &&
          (failure.code === "main_journal_open_failed" ||
            failure.code === "main_journal_resume_failed" ||
            (failure.code === "operation_failed" &&
              admissionError === error &&
              !(admissionError instanceof MemberWorkerAdmissionFailure) &&
              !(admissionError instanceof MemberWorkerControlTimeout)))
        ) {
          const retained = retainedNativeSdkFailure(admissionError, selection, failure.code);
          if (admissionError instanceof NativeJournalOpenFailure) {
            const { sdkCode, errorClass, rpcCode, httpStatus } = admissionError.sdkFailure;
            turn.nativeErrorDiagnostic?.(
              nativeSdkErrorDiagnostic({
                phase: "sdk_session",
                code: sdkCode,
                errorClass,
                rpcCode,
                httpStatus,
                message: admissionError.sdkSummary,
              }),
            );
          } else if (retained) {
            turn.nativeErrorDiagnostic?.(
              nativeSdkErrorDiagnostic({
                phase: "sdk_session",
                code: retained.code === failure.code ? undefined : retained.code,
                errorClass: retained.errorClass,
                message: retained.message,
              }),
            );
          }
          turn.nativeTurnFailure?.(issue, undefined, retained);
        }
      } catch {
        // Diagnostic inspection cannot replace the original admission failure.
      }
    }
    throw error;
  });
  let result: Awaited<ReturnType<NativeSession["send"]>> | undefined;
  let sendFailed = false;
  let openingFallback: Selection | undefined;
  const retire = (session: NativeSession, complete: boolean) =>
    retireNativeSession(session, complete, () => turn.markStep("nativeSessionClosed"));
  const noteCleanupFailure = (error: unknown) => {
    process.stderr.write(
      `Protected native session cleanup could not be confirmed (${publicError(error).code}).\n`,
    );
  };
  const deferCleanup = turn.deferCompletedNativeCleanup;
  const deferCompletedRetirement = deferCleanup
    ? (session: NativeSession) =>
        deferCleanup(() => void retire(session, true).catch(noteCleanupFailure))
    : undefined;
  try {
    if (selection.accountGrantId) {
      turn.checkDelegatedModel?.(
        selection.accountGrantId,
        estimateNativeInputTokens(primary.input.turn),
      );
    }
    started = performance.now();
    turn.markTiming("providerRequestStartMs");
    let fallback = turn.input.fallback;
    let fallbackIssue: ReturnType<typeof recordFailure> | undefined;
    const resolveFallback = async (failure: NativeWorkerRequestFailure["failure"]) => {
      fallbackIssue = recordFailure(failure);
      return fallback ?? (await turn.prepareNativeFallback?.(turn.signal, failure));
    };
    const acceptFallback = (target: NonNullable<typeof fallback>) => {
      if (!fallback) {
        selectChatFallback(target);
      }
      fallback = target;
    };
    result = await primary.session.send(
      primary.input,
      !cachedFallback && (fallback || turn.prepareNativeFallback)
        ? {
            continuationOnly: turn.nativeFallbackContinuationOnly,
            deferCompletedRetirement,
            async prepare(failure) {
              if (
                selection.provider === "sparky" &&
                failure.reason === "no_response" &&
                sparkyReachedOutputLimit
              ) {
                return; // A truncated turn may only continue from its existing journal.
              }
              const target = await resolveFallback(failure);
              if (!target) {
                return;
              }
              try {
                target.assertCurrent?.();
                await turn.revalidate();
                acceptFallback(target);
                openingFallback = target;
                const next = await open(target, target.assertCurrent, firstMessageGeneration);
                openingFallback = undefined;
                return next;
              } catch (error) {
                noteSkipped(target, "fallback", "fallback_not_started");
                throw error;
              }
            },
            async prepareContinuation(failure) {
              if (selection.provider !== "sparky") {
                return;
              }
              const target =
                fallback ??
                (await turn.prepareNativeFallback?.(turn.signal, failure, true).catch((error) => {
                  recordFailure({ ...failure, sparkyContinuationBlocked: "recovery_failed" });
                  throw error;
                }));
              const github =
                target?.provider === "github-copilot" &&
                (target.model === "gpt-6-luna" || failure.sparkyOutage)
                  ? nativeSessionCredential(target.credential?.accessToken)
                  : undefined;
              if (!target || !github) {
                recordFailure({ ...failure, sparkyContinuationBlocked: "host_declined" });
                if (target) {
                  noteSkipped(target, "continuation", "fallback_not_started");
                }
                return;
              }
              fallbackIssue = recordFailure(failure);
              if (target.accountGrantId) {
                turn.checkDelegatedModel?.(
                  target.accountGrantId,
                  estimateNativeInputTokens(primary.input.turn),
                  latestContextTokens ?? usage.input,
                );
              }
              const reasoningEffort = target.copilotModel
                ? resolveOpenAIRequestReasoning(
                    {
                      ...target.copilotModel.definition,
                      provider: target.provider,
                      api: "openai-responses",
                    },
                    target.thinking ?? "off",
                  ).effort
                : undefined;
              // Only an automation run owns this callback; a chat reply stays reply-only.
              const resumeAutomation = turn.decideNotification !== undefined;
              const { automationReply, ...finalization } = automationReplyFinalization(
                turn.pendingAutomationReply,
                noteRecoveredPostRefusal,
                resumeAutomation,
              );
              return {
                ...finalization,
                selection: {
                  model: target.model,
                  github,
                  reasoningEffort,
                  ...(automationReply && { automationReply }),
                  ...(resumeAutomation && { resumeAutomation: true }),
                },
                authority: {
                  signal: authority.signal,
                  assertCurrent() {
                    authority.assertCurrent();
                    target.assertCurrent?.();
                  },
                  async revalidate() {
                    await authority.revalidate();
                    await target.revalidate?.();
                    target.assertCurrent?.();
                  },
                },
                async onStart() {
                  if (failure.reason === "stream_disconnected" && fallbackIssue) {
                    // The recorded attempt issue becomes the run's degraded issue when it settles.
                    fallbackIssue.summary =
                      "Sparky's connection dropped mid-response; continued on GPT-6 Luna.";
                  }
                  acceptFallback(target);
                  selection = target;
                  reason = failure.reason;
                  await moveNarration(streamedAnswer);
                  beginNextAttempt(true);
                },
              };
            },
            onAttempt(event) {
              if (!fallback) {
                throw new Error("Native fallback started without an admitted model.");
              }
              selection = fallback;
              reason = modelFallback ? undefined : event.reason;
              beginNextAttempt(false);
            },
          }
        : undefined,
    );
    record(result.type);
  } catch (error) {
    sendFailed = true;
    if (started > 0) {
      const primaryError = error instanceof MemberWorkerRetirementError ? error.primary : error;
      const phase =
        emittedAnswer || reasoning.length || firstModelOutputMs !== null ? "stream" : "sdk_session";
      const abortReason = turn.signal.reason;
      if (abortReason instanceof ProtectedError && abortReason.code === "release") {
        record("interrupted", turnErrorIssue(abortReason, phase));
      } else if (primaryError instanceof NativeWorkerRequestFailure) {
        const failure = primaryError.failure;
        const issue = recordFailure(failure);
        turn.nativeTurnFailure?.(
          issue,
          { reason: failure.reason, httpStatus: failure.status },
          (issue.reason === "sdk_error" || issue.reason === "no_response") && !turn.signal.aborted
            ? retainedNativeSdkFailure(primaryError, selection, issue.reason)
            : undefined,
        );
        if (error !== primaryError) {
          throw error;
        }
        if (failure.reason === "timeout") {
          throw new ProtectedError(504, "provider_timeout", issue.summary);
        }
        if (failure.reason === "context_window") {
          throw new ProtectedError(413, "chat_too_long", issue.summary);
        }
        if (failure.reason === "auth") {
          throw new ProtectedError(502, "provider_rejected", issue.summary);
        }
        if (failure.reason === "plan_limit") {
          throw new ProtectedError(402, "plan_limit", issue.summary);
        }
        if (failure.reason === "model_unavailable") {
          throw new ProtectedError(
            422,
            "model_unavailable",
            "This model could not run this request. Choose another model.",
          );
        }
        if (
          selection.provider === "sparky" &&
          (failure.status === 429 || failure.status === 503 || failure.status === 530)
        ) {
          throw new ProtectedError(
            503,
            "provider_unavailable",
            "Sparky is unavailable. Try again or choose another model.",
          );
        }
        if (failure.reason === "rate_limit" || failure.reason === "overloaded") {
          throw new ProtectedError(503, "provider_busy", issue.summary);
        }
        throw new ProtectedError(502, "provider_failed", issue.summary);
      } else {
        const publicIssue = publicError(error);
        const issue = turnErrorIssue(publicIssue, phase, error);
        record("error", issue);
        let sdkFailure: ReturnType<typeof retainedNativeSdkFailure>;
        if (!turn.signal.aborted) {
          try {
            if (journalFailure || issue.reason === "sdk_error" || issue.reason === "stream_error") {
              sdkFailure = retainedNativeSdkFailure(
                primaryError,
                openingFallback ?? selection,
                publicIssue.code,
                journalFailure,
              );
            }
            if (sdkFailure) {
              const { journal, ...detail } = sdkFailure;
              turn.nativeErrorDiagnostic?.(
                nativeSdkErrorDiagnostic({
                  phase: issue.phase,
                  ...detail,
                  ...(journal && {
                    journal: {
                      phase: journal.phase,
                      reason: journal.reason,
                      mismatch: journal.mismatch,
                    },
                  }),
                }),
              );
            } else {
              turn.nativeErrorDiagnostic?.(
                nativeSendErrorDiagnostic(error, lastNativeEvent, lastNativeTool, journalFailure),
              );
            }
          } catch {
            // Diagnostic inspection cannot replace the original send failure.
          }
        }
        turn.nativeTurnFailure?.(issue, undefined, sdkFailure);
      }
    }
    throw error;
  } finally {
    console.info(
      "[protected-seats-aero-exposure]",
      JSON.stringify({
        requestId: turn.input.requestId ?? turn.runId,
        eligible: seatsAero,
        pluginOffered: travelLoaderOffered,
      }),
    );
    if (result?.type === "complete" && deferCompletedRetirement) {
      deferCompletedRetirement(primary.session);
    } else if (sendFailed) {
      await retire(primary.session, false).catch(noteCleanupFailure);
    } else {
      await retire(primary.session, result?.type === "complete");
    }
  }
  const reply = result;
  if (reply?.type !== "complete") {
    throw new Error("Unexpected native worker retirement.");
  }
  await turn.revalidate();
  if (automationGuidanceLoaded || automationProposalCalled) {
    const text = reply.text.trimEnd();
    // A terminal question is a diagnostic hint, not an intent decision.
    const finalKind = automationProposalCalled
      ? "tool_call"
      : text.endsWith("?")
        ? "clarification"
        : text
          ? "narration"
          : "empty";
    console.info(
      "[protected-automation-authoring]",
      JSON.stringify({ requestId: turn.input.requestId ?? turn.runId, finalKind }),
    );
  }
  if (streamedAnswer !== reply.text) {
    if (emittedAnswer) {
      turn.resetAnswer?.();
    }
    if (!reasoning.length) {
      turn.markTiming("firstProviderOutputMs");
    }
    await turn.delta(liveAnswer(reply.text));
  }
  turn.usage(metered ? computeUsageTokenTotals(usage).totalTokens : null);
  turn.answeringModel?.(
    {
      provider: selection.provider,
      id: selection.model,
      accountGrantId: selection.accountGrantId,
    },
    modelFallback ? undefined : reason,
  );
}
