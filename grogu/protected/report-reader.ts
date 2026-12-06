import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { protectedTestClientSubject, type VerifiedProtectedIdentity } from "./identity.js";

const tokenPattern = /alcove_reports_[A-Za-z0-9_-]{43}/gu;
const exactTokenPattern = new RegExp(`^${tokenPattern.source}$`, "u");
export const reportReaderDigestPattern = /^[a-f0-9]{64}$/u;
const limit = 30;
const windowMs = 60_000;

export function maskProtectedReportReaderTokens(json: string) {
  return json.replace(tokenPattern, "***");
}

function digest(token: string, ownerSubject: string, testClientId: string): Buffer {
  return createHash("sha256")
    .update(
      JSON.stringify(["protected-report-reader-v2-all-members", ownerSubject, testClientId, token]),
    )
    .digest();
}

export function issueProtectedReportReader(ownerSubject: string, testClientId: string) {
  const token = `alcove_reports_${randomBytes(32).toString("base64url")}`;
  return { token, digest: digest(token, ownerSubject, testClientId).toString("hex") };
}

export function createProtectedReportReader(options: {
  ownerSubject: string;
  testClientId: string;
  digest: string;
}) {
  const expected = Buffer.from(options.digest, "hex");
  if (!reportReaderDigestPattern.test(options.digest)) {
    throw new Error("Invalid protected reports reader digest.");
  }
  const subject = protectedTestClientSubject(options.testClientId);
  let start = 0;
  let used = 0;
  let logged = 0;
  return {
    admit(request: Request, identity: VerifiedProtectedIdentity) {
      if (identity.kind !== "development" || identity.subject !== subject) {
        return "denied";
      }
      const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/iu)?.[1];
      if (!token || !exactTokenPattern.test(token)) {
        return "denied";
      }
      if (!timingSafeEqual(expected, digest(token, options.ownerSubject, options.testClientId))) {
        return "denied";
      }
      const now = performance.now();
      if (now - start >= windowMs) {
        start = now;
        used = 0;
        logged = 0;
      }
      return used++ < limit ? "allowed" : "rate-limited";
    },
    audit(outcome: "listed" | "read" | "status-updated" | "not-found" | "failed" | "rate-limited") {
      if (logged++ <= limit) {
        process.stderr.write(`${JSON.stringify({ event: "protected-report-reader", outcome })}\n`);
      }
    },
  };
}
