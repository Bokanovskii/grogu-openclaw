import { createHash, createPublicKey, verify } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  cancelUnreadResponseBody,
  readResponseWithLimit,
} from "../../src/infra/http-response-body.js";
import type { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";

type Exchange = Parameters<typeof createGmailOAuthAdmission>[0]["exchange"];
type VerifyAccount = Parameters<typeof createGmailCredentialCustody>[0]["verifyGoogleAccount"];
type Revoke = Parameters<typeof createGmailCredentialCustody>[0]["revoke"];
type LiveOperation = Pick<Parameters<Exchange>[0], "signal" | "assertCurrent">;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const REVOCATION_URL = "https://oauth2.googleapis.com/revoke";

function decode(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

/** Construct from the same reviewed client configuration as the admission owner. */
export function createGmailGoogleOAuth(params: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): { exchange: Exchange; verifyGoogleAccount: VerifyAccount; revoke: Revoke } {
  const { clientId, clientSecret, redirectUri, fetchImpl = fetch } = params;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Gmail Google OAuth client configuration is incomplete.");
  }

  async function requestJson(
    url: typeof TOKEN_URL | typeof KEYS_URL,
    live: LiveOperation,
    init?: RequestInit,
  ): Promise<unknown> {
    const signal = AbortSignal.any([live.signal, AbortSignal.timeout(10_000)]);
    signal.throwIfAborted();
    live.assertCurrent();
    const response = await fetchImpl(url, { ...init, redirect: "error", signal });
    try {
      if (!response.ok) {
        throw new Error("Google request failed.");
      }
      const body = await readResponseWithLimit(response, 128 * 1024, { signal });
      signal.throwIfAborted();
      live.assertCurrent();
      return JSON.parse(body.toString("utf8"));
    } finally {
      await cancelUnreadResponseBody(response);
    }
  }

  return {
    async revoke(live) {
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
    },

    async exchange(request) {
      try {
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
          payload.refresh_token !== undefined ||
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
          accessToken: payload.access_token,
          expiresAt: startedAt + payload.expires_in * 1000,
          scope: payload.scope,
          idToken: payload.id_token,
        };
      } catch {
        throw new Error("Gmail Google code exchange failed.");
      }
    },

    async verifyGoogleAccount(live) {
      try {
        const { signInProof, credential } = live;
        const token = signInProof?.idToken ?? "";
        const [headerPart, claimsPart, signature, extra] = token.split(".");
        if (
          !signInProof?.nonce ||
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
          claims.nonce !== signInProof.nonce ||
          claims.at_hash !== hash ||
          typeof claims.sub !== "string" ||
          !/^[\x21-\x7e]{1,255}$/u.test(claims.sub)
        ) {
          throw new Error("Google ID token does not match the Gmail grant.");
        }
        return claims.sub;
      } catch {
        throw new Error("Gmail Google account verification failed.");
      }
    },
  };
}
