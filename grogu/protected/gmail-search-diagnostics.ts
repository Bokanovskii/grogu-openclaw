import { createFixedWindowBudget } from "../../src/infra/fixed-window-rate-limit.js";
import type { GmailReadAuthorityFailure } from "../../src/state/protected-tool-telemetry.js";

type Stage =
  | "received"
  | "authorized"
  | "custody-credential-read"
  | "access-token-available"
  | "preview-projection";
type HttpClass = "not-observed" | "1xx" | "2xx" | "3xx" | "4xx" | "5xx" | "other";
type ParseFailure =
  | "empty-body"
  | "body-read-failed"
  | "not-json"
  | "invalid-reply"
  | "invalid-approval"
  | "authorization-lost"
  | GmailReadAuthorityFailure
  | "transport-failed"
  | "provider-error"
  | "schema-mismatch"
  | "too-large"
  | "stream-ended";
type Parse = "not-observed" | ParseFailure | "approval" | "result";
type Timeout = "none" | "settings" | "provider";
type Outcome = "refused" | "unavailable" | "result" | "canceled";

type ProviderStage = "initial-tool-call" | "approval-replay";

export const gmailProviderErrorStatuses = [
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
  "other",
] as const;

export const gmailProviderErrorReasons = [
  "SERVICE_DISABLED",
  "MCP_SERVER_DISABLED",
  "ACCESS_TOKEN_EXPIRED",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  "ACCESS_TOKEN_TYPE_UNSUPPORTED",
  "CREDENTIALS_MISSING",
  "ACCOUNT_STATE_INVALID",
  "USER_BLOCKED_BY_ADMIN",
  "other",
] as const;

export const gmailProviderRpcErrorCodes = [
  -32700, -32600, -32601, -32602, -32603, -32020, -32021,
] as const;

type ProviderErrorStatus = (typeof gmailProviderErrorStatuses)[number];
type ProviderErrorReason = (typeof gmailProviderErrorReasons)[number];
type ProviderRpcErrorCode = (typeof gmailProviderRpcErrorCodes)[number] | "other";

export type GmailBadRequestField =
  | "method"
  | "tool-name"
  | "arguments"
  | "metadata"
  | "query"
  | "view"
  | "pagination"
  | "message-id"
  | "thread-id"
  | "message-format"
  | "request-state"
  | "input-responses"
  | "other";

type ProviderError = {
  status: ProviderErrorStatus;
  reason: ProviderErrorReason;
  rpcCode: ProviderRpcErrorCode;
  badRequestFields: readonly GmailBadRequestField[];
};

export type GmailSearchProgress = {
  stage: (value: Exclude<Stage, "received">) => void;
  providerRequest: (stage: ProviderStage) => void;
  providerNetworkFailed: () => void;
  providerResponse: (status: number) => void;
  providerError: (value: ProviderError) => void;
  parsed: (value: Exclude<Parse, "not-observed">) => void;
  timedOut: (where: Exclude<Timeout, "none">) => void;
};

const httpClasses = ["other", "1xx", "2xx", "3xx", "4xx", "5xx"] as const;
const unknownProviderError = {
  status: "other",
  reason: "other",
  rpcCode: "other",
  badRequestFields: ["other"],
} as const satisfies ProviderError;

export type GmailReadSurface = "settings" | "main";

export function createGmailSearchDiagnostics(surface: GmailReadSurface) {
  const refused = createFixedWindowBudget({
    maxRequests: 24,
    windowMs: 60_000,
    now: () => performance.now(),
  });
  return (runId?: string) => {
    let stage: Stage = "received";
    let providerStage: ProviderStage | undefined;
    let providerHttp: HttpClass = "not-observed";
    let providerHttpStatus: number | undefined;
    let providerTransport: "network" | undefined;
    let providerError: ProviderError | undefined;
    let responseParse: Parse = "not-observed";
    let timeout: Timeout = "none";
    const progress: GmailSearchProgress = {
      stage(value) {
        stage = value;
      },
      providerRequest(value) {
        providerStage = value;
        providerHttp = "not-observed";
        providerHttpStatus = undefined;
        providerTransport = undefined;
        providerError = undefined;
        responseParse = "not-observed";
      },
      providerNetworkFailed() {
        providerTransport = "network";
      },
      providerResponse(status) {
        providerHttp = httpClasses[Math.floor(status / 100)] ?? "other";
        if (Number.isInteger(status) && status >= 400 && status <= 599) {
          providerHttpStatus = status;
          providerError = unknownProviderError;
        }
      },
      providerError(value) {
        providerError = value;
      },
      parsed(value) {
        // The inner authority owner knows more than the adapter that caught its error.
        if (!responseParse.startsWith("authority-")) {
          responseParse = value;
        }
      },
      timedOut(where) {
        if (timeout === "none") {
          timeout = where;
        }
      },
    };
    return {
      progress,
      finish(outcome: Outcome, canceledByAuthority = false) {
        let finalParse = responseParse;
        if (outcome !== "result" && providerHttp === "2xx" && timeout === "none") {
          if (responseParse === "result") {
            finalParse = canceledByAuthority
              ? "authority-canceled"
              : stage === "preview-projection"
                ? "schema-mismatch"
                : "authority-check";
          } else if (
            canceledByAuthority &&
            (responseParse === "not-observed" || responseParse === "approval")
          ) {
            finalParse = "authority-canceled";
          }
        }
        const record = {
          event: "protected-gmail-read",
          surface,
          ...(outcome === "unavailable" && runId && { runId }),
          stage,
          providerStage,
          ...(providerTransport && { providerTransport }),
          providerHttp,
          providerHttpStatus,
          providerErrorStatus: providerError?.status,
          providerErrorReason: providerError?.reason,
          providerRpcErrorCode: providerError?.rpcCode,
          providerBadRequestFields: providerError?.badRequestFields,
          responseParse: finalParse,
          timeout,
          outcome,
        };
        if (outcome !== "refused" || refused.consume().allowed) {
          process.stderr.write(`${JSON.stringify(record)}\n`);
        }
        return record;
      },
    };
  };
}

export type GmailSearchDiagnostic = ReturnType<ReturnType<typeof createGmailSearchDiagnostics>>;
