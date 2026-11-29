import type { AlcoveBrowserResult } from "../alcove-browser/contract.js";

export type DocumentResult = number | Exclude<AlcoveBrowserResult, { status: "ok" }>;

export function documentResponse(
  httpStatus: number,
  url: string,
  policyDenied: boolean,
): DocumentResult {
  if (policyDenied) {
    return {
      status: "blocked",
      reason: "Private and local network addresses or nonstandard ports are not allowed.",
      url,
      httpStatus,
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      status: "blocked",
      reason: `The site refused access (HTTP ${httpStatus}).`,
      url,
      httpStatus,
    };
  }
  if (httpStatus === 429) {
    return {
      status: "rate_limited",
      reason: "The site rate limited this browser (HTTP 429). Try later.",
      url,
      httpStatus,
    };
  }
  if (httpStatus >= 400) {
    return {
      status: "failed",
      reason: `The site returned an HTTP error (${httpStatus}).`,
      url,
      httpStatus,
    };
  }
  return httpStatus;
}
