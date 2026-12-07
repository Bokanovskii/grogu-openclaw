import { createHash, createPublicKey, verify } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  cancelUnreadResponseBody,
  readResponseWithLimit,
} from "../../src/infra/http-response-body.js";
import type { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import {
  hasExactGmailScopes,
  hasGmailReadScope,
  type createGmailOAuthAdmission,
} from "./gmail-oauth-admission.js";

type Exchange = Parameters<typeof createGmailOAuthAdmission>[0]["exchange"];
type VerifyAccount = Parameters<typeof createGmailCredentialCustody>[0]["verifyGoogleAccount"];
type Revoke = Parameters<typeof createGmailCredentialCustody>[0]["revoke"];
type LiveOperation = Pick<Parameters<Exchange>[0], "signal" | "assertCurrent">;
type Client = { clientId: string; clientSecret: string; redirectUri: string };
type GoogleTransportOptions = Omit<Client, "redirectUri"> & {
  redirectUri?: string;
  fetchImpl?: typeof fetch;
};
type VerifiedBearer = Parameters<VerifyAccount>[0]["credential"];

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const REVOCATION_URL = "https://oauth2.googleapis.com/revoke";

function decode(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

/** Construct from the same reviewed client configuration as the admission owner. */
export function createGmailGoogleOAuth(params: Client & { fetchImpl?: typeof fetch }): {
  exchange: Exchange;
  verifyGoogleAccount: VerifyAccount;
  revoke: Revoke;
} {
  if (!params.redirectUri) {
    throw new Error("Gmail Google OAuth client configuration is incomplete.");
  }
  const { exchange, verifyGoogleAccount, revoke } = createGoogleTransport(params);
  return { exchange, verifyGoogleAccount, revoke };
}

function createGoogleTransport(params: GoogleTransportOptions) {
  const { clientId, clientSecret, redirectUri, fetchImpl = fetch } = params;
  if (!clientId || !clientSecret || redirectUri === "") {
    throw new Error("Gmail Google OAuth client configuration is incomplete.");
  }

  async function requestJson(
    url: typeof TOKEN_URL | typeof KEYS_URL,
    live: LiveOperation & { strictResponse?: true },
    init?: RequestInit,
  ): Promise<unknown> {
    const signal = AbortSignal.any([live.signal, AbortSignal.timeout(10_000)]);
    signal.throwIfAborted();
    live.assertCurrent();
    const response = await fetchImpl(url, {
      ...init,
      ...(live.strictResponse ? { credentials: "omit" } : {}),
      redirect: "error",
      signal,
    });
    try {
      if (live.strictResponse) {
        signal.throwIfAborted();
        live.assertCurrent();
      }
      if (
        !response.ok ||
        (live.strictResponse &&
          (response.status !== 200 || response.redirected || response.url !== url))
      ) {
        throw new Error("Google request failed.");
      }
      const body = await readResponseWithLimit(response, 128 * 1024, { signal });
      signal.throwIfAborted();
      live.assertCurrent();
      return JSON.parse(body.toString("utf8"));
    } finally {
      void cancelUnreadResponseBody(response);
    }
  }

  async function exchangeCode(request: Parameters<Exchange>[0]) {
    if (
      request.tokenEndpoint !== TOKEN_URL ||
      request.clientId !== clientId ||
      request.redirectUri !== redirectUri
    ) {
      throw new Error("Google OAuth client does not match.");
    }
    const startedAt = Date.now();
    const payload = await requestJson(TOKEN_URL, request, {
      method: "POST",
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code: request.code,
        code_verifier: request.codeVerifier,
        grant_type: "authorization_code",
      }),
    });
    if (
      !isRecord(payload) ||
      payload.token_type !== "Bearer" ||
      typeof payload.access_token !== "string" ||
      typeof payload.id_token !== "string" ||
      typeof payload.scope !== "string" ||
      typeof payload.expires_in !== "number" ||
      !Number.isSafeInteger(payload.expires_in) ||
      payload.expires_in <= 0
    ) {
      throw new Error("Invalid Google OAuth response.");
    }
    return {
      payload,
      grant: {
        accessToken: payload.access_token,
        expiresAt: startedAt + payload.expires_in * 1000,
        scope: payload.scope,
        idToken: payload.id_token,
      },
    };
  }

  async function revoke(live: Parameters<Revoke>[0]) {
    try {
      const signal = AbortSignal.any([live.signal, AbortSignal.timeout(10_000)]);
      signal.throwIfAborted();
      live.assertCurrent();
      const response = await fetchImpl(REVOCATION_URL, {
        method: "POST",
        body: new URLSearchParams({ token: live.credential.accessToken }),
        redirect: "error",
        signal,
      });
      await cancelUnreadResponseBody(response);
      if (response.status !== 200 || signal.aborted) {
        throw new Error("Unconfirmed Gmail revocation.");
      }
    } catch {
      throw new Error("Unconfirmed Gmail revocation.");
    }
  }

  async function exchange(request: Parameters<Exchange>[0]) {
    try {
      const { grant, payload } = await exchangeCode(request);
      const refreshToken = payload.refresh_token;
      if (refreshToken === undefined) {
        return grant;
      }
      if (
        typeof refreshToken !== "string" ||
        !/^[\x21-\x7e]{1,4096}$/u.test(refreshToken) ||
        refreshToken === grant.accessToken ||
        refreshToken === grant.idToken ||
        !hasExactGmailScopes(grant.scope, true)
      ) {
        throw new Error("Invalid Google OAuth response.");
      }
      return { ...grant, refreshToken };
    } catch {
      throw new Error("Gmail Google code exchange failed.");
    }
  }

  async function verifyIdToken(
    token: string,
    credential: VerifiedBearer,
    live: Parameters<typeof requestJson>[1],
  ) {
    const [headerPart, claimsPart, signature, extra] = token.split(".");
    if (
      token.length > 16 * 1024 ||
      !headerPart ||
      !claimsPart ||
      !signature ||
      extra !== undefined ||
      !/^[\w.-]+$/u.test(token)
    ) {
      throw new Error("Invalid Google ID token.");
    }
    const header = decode(headerPart);
    if (
      !isRecord(header) ||
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      !header.kid ||
      header.crit !== undefined ||
      header.b64 !== undefined
    ) {
      throw new Error("Invalid Google ID token header.");
    }
    const jwks = await requestJson(KEYS_URL, live);
    const keys = isRecord(jwks) && Array.isArray(jwks.keys) ? jwks.keys : [];
    const key: unknown = keys.find(
      (candidate: unknown) => isRecord(candidate) && candidate.kid === header.kid,
    );
    if (
      !isRecord(key) ||
      key.kty !== "RSA" ||
      typeof key.n !== "string" ||
      typeof key.e !== "string" ||
      (key.alg !== undefined && key.alg !== "RS256") ||
      (key.use !== undefined && key.use !== "sig") ||
      !verify(
        "RSA-SHA256",
        Buffer.from(`${headerPart}.${claimsPart}`, "ascii"),
        createPublicKey({ key: { kty: "RSA", n: key.n, e: key.e }, format: "jwk" }),
        Buffer.from(signature, "base64url"),
      )
    ) {
      throw new Error("Invalid Google ID token signature.");
    }
    const claims = decode(claimsPart);
    const now = Date.now();
    // RS256 binds the exact OAuth bearer with the left half of its SHA-256 digest.
    const hash = createHash("sha256")
      .update(credential.accessToken, "ascii")
      .digest()
      .subarray(0, 16)
      .toString("base64url");
    if (
      !isRecord(claims) ||
      (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") ||
      claims.aud !== clientId ||
      (claims.azp !== undefined && claims.azp !== clientId) ||
      typeof claims.exp !== "number" ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp <= now / 1000 ||
      credential.expiresAt <= now ||
      claims.at_hash !== hash ||
      typeof claims.sub !== "string" ||
      !/^[\x21-\x7e]{1,255}$/u.test(claims.sub)
    ) {
      throw new Error("Google ID token does not match the Gmail grant.");
    }
    return { claims, subject: claims.sub };
  }

  async function verifyGoogleAccount(live: Parameters<VerifyAccount>[0]) {
    try {
      const { signInProof, credential, expectedGoogleAddress } = live;
      if (!signInProof?.nonce) {
        throw new Error("Invalid Google ID token.");
      }
      const { claims, subject } = await verifyIdToken(signInProof.idToken, credential, live);
      if (claims.nonce !== signInProof.nonce) {
        throw new Error("Google ID token does not match the Gmail sign-in attempt.");
      }
      if (
        expectedGoogleAddress !== undefined &&
        (claims.email_verified !== true || claims.email !== expectedGoogleAddress)
      ) {
        throw new Error("Google ID token does not match the expected verified address.");
      }
      return subject;
    } catch {
      throw new Error("Gmail Google account verification failed.");
    }
  }

  return { exchange, revoke, verifyGoogleAccount };
}

const REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "invalid_request",
  "invalid_scope",
]);

export type GmailOfflineRefreshResult =
  | Readonly<{
      outcome: "refreshed";
      credential: VerifiedBearer;
      rotatedRefreshToken?: string;
    }>
  | Readonly<{
      outcome: "reauthorization_required" | "unavailable";
      phase: "token-request" | "token-response";
      reason: string;
      httpStatus?: number;
    }>;

/** Exchange the owner's stored offline refresh token for a fresh Gmail access token. */
export function createGmailGoogleOfflineRefresh(params: {
  clientId: string;
  clientSecret: string;
  fetchImpl: typeof fetch;
}) {
  const { clientId, clientSecret, fetchImpl } = params;
  return async function refresh({
    refreshToken,
    signal,
  }: {
    refreshToken: string;
    signal: AbortSignal;
  }): Promise<GmailOfflineRefreshResult> {
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetchImpl(TOKEN_URL, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
        }),
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    } catch (error) {
      return {
        outcome: "unavailable",
        phase: "token-request",
        reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network",
      };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(
        (await readResponseWithLimit(response, 128 * 1024, { signal })).toString("utf8"),
      );
    } catch {
      payload = undefined;
    } finally {
      void cancelUnreadResponseBody(response);
    }
    const httpStatus = response.status;
    if (!response.ok) {
      const error = isRecord(payload) && typeof payload.error === "string" ? payload.error : "";
      // Google answers invalid_grant when the refresh token was revoked, expired or replaced.
      return {
        outcome: error === "invalid_grant" ? "reauthorization_required" : "unavailable",
        phase: "token-request",
        reason: REFRESH_ERRORS.has(error) ? error : "http-error",
        httpStatus,
      };
    }
    const invalid = (reason: string) =>
      ({ outcome: "unavailable", phase: "token-response", reason, httpStatus }) as const;
    if (
      !isRecord(payload) ||
      typeof payload.access_token !== "string" ||
      !payload.access_token ||
      typeof payload.expires_in !== "number" ||
      !(payload.expires_in > 0)
    ) {
      return invalid("malformed");
    }
    // Google reports every scope granted to this client; only the Gmail read scope is required.
    if (typeof payload.scope === "string" && !hasGmailReadScope(payload.scope)) {
      return { ...invalid("gmail-scope-missing"), outcome: "reauthorization_required" };
    }
    return {
      outcome: "refreshed",
      credential: Object.freeze({
        accessToken: payload.access_token,
        expiresAt: startedAt + Math.floor(payload.expires_in) * 1000,
      }),
      ...(typeof payload.refresh_token === "string" && payload.refresh_token
        ? { rotatedRefreshToken: payload.refresh_token }
        : {}),
    };
  };
}
