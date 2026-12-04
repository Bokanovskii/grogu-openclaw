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

export type GmailSearchProgress = {
  stage: (value: Exclude<Stage, "received">) => void;
  providerRequest: () => void;
  providerResponse: (status: number) => void;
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
    let providerHttp: HttpClass = "not-observed";
    let responseParse: Parse = "not-observed";
    let timeout: Timeout = "none";
    const progress: GmailSearchProgress = {
      stage(value) {
        stage = value;
      },
      providerRequest() {
        providerHttp = "not-observed";
        responseParse = "not-observed";
      },
      providerResponse(status) {
        providerHttp = httpClasses[Math.floor(status / 100)] ?? "other";
        if (providerHttp === "2xx") {
          responseParse = "unusable";
        }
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
              providerHttp,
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
