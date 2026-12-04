import { createFixedWindowBudget } from "../../src/infra/fixed-window-rate-limit.js";

type Stage =
  | "received"
  | "authorized"
  | "custody-credential-read"
  | "access-token-available"
  | "preview-projection";
type HttpClass = "not-observed" | "1xx" | "2xx" | "3xx" | "4xx" | "5xx" | "other";
type Parse = "not-observed" | "unusable" | "approval" | "result";
type Timeout = "none" | "settings" | "provider" | "approval";
type Outcome = "refused" | "unavailable" | "result" | "denied" | "canceled";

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

type ProviderErrorStatus = (typeof gmailProviderErrorStatuses)[number];
type ProviderErrorReason = (typeof gmailProviderErrorReasons)[number];

export type GmailSearchProgress = {
  stage: (value: Exclude<Stage, "received">) => void;
  providerRequest: (stage: ProviderStage) => void;
  providerResponse: (status: number) => void;
  providerError: (status: ProviderErrorStatus, reason: ProviderErrorReason) => void;
  parsed: (value: "approval" | "result") => void;
  timedOut: (where: Exclude<Timeout, "none">) => void;
};

const httpClasses = ["other", "1xx", "2xx", "3xx", "4xx", "5xx"] as const;

export function createGmailSearchDiagnostics() {
  const refused = createFixedWindowBudget({
    maxRequests: 24,
    windowMs: 60_000,
    now: () => performance.now(),
  });
  return () => {
    let stage: Stage = "received";
    let providerStage: ProviderStage | undefined;
    let providerHttp: HttpClass = "not-observed";
    let providerHttpStatus: number | undefined;
    let providerErrorStatus: ProviderErrorStatus | undefined;
    let providerErrorReason: ProviderErrorReason | undefined;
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
        providerErrorStatus = undefined;
        providerErrorReason = undefined;
        responseParse = "not-observed";
      },
      providerResponse(status) {
        providerHttp = httpClasses[Math.floor(status / 100)] ?? "other";
        if (Number.isInteger(status) && status >= 400 && status <= 599) {
          providerHttpStatus = status;
          providerErrorStatus = "other";
          providerErrorReason = "other";
        }
        if (providerHttp === "2xx") {
          responseParse = "unusable";
        }
      },
      providerError(status, reason) {
        providerErrorStatus = status;
        providerErrorReason = reason;
      },
      parsed(value) {
        responseParse = value;
      },
      timedOut(where) {
        if (timeout === "none") {
          timeout = where;
        }
      },
    };
    return {
      progress,
      finish(outcome: Outcome) {
        if (outcome !== "refused" || refused.consume().allowed) {
          process.stderr.write(
            `${JSON.stringify({
              event: "protected-settings-gmail-search",
              stage,
              providerStage,
              providerHttp,
              providerHttpStatus,
              providerErrorStatus,
              providerErrorReason,
              responseParse,
              timeout,
              outcome,
            })}\n`,
          );
        }
      },
    };
  };
}

export type GmailSearchDiagnostic = ReturnType<ReturnType<typeof createGmailSearchDiagnostics>>;
