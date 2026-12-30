import { createHash, timingSafeEqual } from "node:crypto";
import { ProtectedError } from "./errors.js";
import type { ProtectedIdentityVerifier, VerifiedProtectedIdentity } from "./identity.js";

/**
 * Candidate proof lane only: a per-run bearer lets a script on the same host act as the owner
 * without Cloudflare Access. The listener sets the peer marker from the accepted socket and drops
 * any copy a client sends. Requests that crossed the Cloudflare edge carry its headers and are
 * refused, so a tunnel can never present the bearer.
 */
export const protectedLoopbackPeerHeader = "x-grogu-loopback-peer";
export const protectedLoopbackOwnerDigestPattern = /^[a-f0-9]{64}$/u;
const tokenPattern = /^alcove_loopback_owner_[A-Za-z0-9_-]{43}$/u;
const bearerPrefix = "Bearer alcove_loopback_owner_";
const edgeHeaders = ["cf-connecting-ip", "cf-ray", "cf-access-jwt-assertion", "cf-warp-tag-id"];
const loopbackHosts = /^(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/u;

export function protectedLoopbackOwnerDigest(token: string) {
  return createHash("sha256").update(`alcove-loopback-owner-v1\0${token}`).digest("hex");
}

export function isLoopbackPeer(address: string | undefined) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/** Production runs behind the release entry, where these settings are refused at startup. */
export function hasCandidateLaneSettings(settings: {
  loopbackOwnerDigest?: string;
  memberWorkerEndpoint?: string;
  candidatePort?: number;
}) {
  return (
    settings.loopbackOwnerDigest !== undefined ||
    settings.memberWorkerEndpoint !== undefined ||
    settings.candidatePort !== undefined
  );
}

function denied(): never {
  throw new ProtectedError(401, "unauthorized", "Sign in again to continue.");
}

export function withProtectedLoopbackOwner<V extends ProtectedIdentityVerifier>(
  verifier: V,
  options: {
    digest: string;
    issuer: string;
    ownerSubject: string;
    isAllowed: (identity: { issuer: string; subject: string }) => boolean;
  },
): V {
  if (!protectedLoopbackOwnerDigestPattern.test(options.digest)) {
    throw new Error("Invalid protected loopback owner digest.");
  }
  const expected = Buffer.from(options.digest, "hex");
  const sessionId = createHash("sha256")
    .update("grogu-protected-loopback-owner\0")
    .update(options.digest)
    .digest("hex");
  const assertCurrent = () => {
    if (!options.isAllowed({ issuer: options.issuer, subject: options.ownerSubject })) {
      denied();
    }
  };
  const loopback = async (
    request: Request,
    requestOptions?: Parameters<ProtectedIdentityVerifier>[1],
  ): Promise<VerifiedProtectedIdentity> => {
    const authorization = request.headers.get("authorization");
    if (authorization === null || !authorization.startsWith(bearerPrefix)) {
      return verifier(request, requestOptions);
    }
    const token = authorization.slice("Bearer ".length);
    if (
      request.headers.get(protectedLoopbackPeerHeader) !== "1" ||
      !loopbackHosts.test(request.headers.get("host") ?? "") ||
      edgeHeaders.some((name) => request.headers.has(name)) ||
      !tokenPattern.test(token) ||
      !timingSafeEqual(expected, Buffer.from(protectedLoopbackOwnerDigest(token), "hex"))
    ) {
      return denied();
    }
    assertCurrent();
    return {
      issuer: options.issuer,
      subject: options.ownerSubject,
      kind: "human",
      ownerTestLane: true,
      candidateLane: true,
      expiresAt: Number.MAX_SAFE_INTEGER,
      sessionId,
      assertCurrent,
      revalidate: async () => assertCurrent(),
    };
  };
  return Object.assign(loopback, verifier);
}
