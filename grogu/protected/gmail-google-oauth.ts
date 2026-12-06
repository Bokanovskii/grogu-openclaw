import { createHash, createPublicKey, verify } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  cancelUnreadResponseBody,
  readResponseWithLimit,
} from "../../src/infra/http-response-body.js";
import type { ProtectedGmailOfflineOwner } from "../../src/state/protected-gmail-credentials.js";
import type { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import {
  createGmailOAuthFlow,
  hasExactGmailScopes,
  isUsableGmailCodeGrant,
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
type OfflineStore = Pick<
  ReturnType<typeof createProtectedGmailCredentialStore>,
  "read" | "assertCurrent" | "compareAndSetOffline"
>;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_INFO_URL = "https://oauth2.googleapis.com/tokeninfo";
const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const REVOCATION_URL = "https://oauth2.googleapis.com/revoke";
const OFFLINE_TOKEN_FIELDS = new Set([
  "access_token",
  "expires_in",
  "scope",
  "token_type",
  "id_token",
  "refresh_token",
]);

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
    url: typeof TOKEN_URL | typeof KEYS_URL | typeof TOKEN_INFO_URL,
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
      if (payload.refresh_token !== undefined) {
        throw new Error("Invalid Google OAuth response.");
      }
      return grant;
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

  return { exchangeCode, exchange, requestJson, revoke, verifyGoogleAccount, verifyIdToken };
}

type OfflineRefreshBinding = ProtectedGmailOfflineOwner &
  Readonly<{ connectionId: "owner-gmail"; version: string }>;
type OfflineRefreshGrant = OfflineRefreshBinding & Readonly<{ refreshToken: string }>;
const REAUTHORIZE = "personal_read_reauthorization_required";

function googleEpochMilliseconds(value: unknown): number {
  // Tokeninfo can encode epoch seconds as a decimal string. Do not coerce other shapes.
  const seconds =
    typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value) ? Number(value) : value;
  return typeof seconds === "number" &&
    seconds > 0 &&
    Number.isSafeInteger(seconds * 1000) &&
    Number.isSafeInteger(seconds)
    ? seconds * 1000
    : 0;
}

/** Uninstalled: an admitted owner supplies a versioned offline grant, never a store lookup. */
export function createGmailGoogleOfflineRefresh(params: {
  owner: ProtectedGmailOfflineOwner;
  clientSecret: string;
  fetchImpl: typeof fetch;
}) {
  const { profileId, googleAccountId, clientId } = params.owner;
  const { clientSecret, fetchImpl } = params;
  let inFlight = false;

  return async function refresh(input: {
    grant: OfflineRefreshGrant;
    revocationSignal: AbortSignal;
    // Both checks must synchronously read live owner-held facts, not an admission-time snapshot.
    isCurrent: (binding: OfflineRefreshBinding) => boolean;
    hasContinuity: () => boolean;
    // Private synchronous handoff only. Any future writer must recheck the fence at its CAS.
    acceptVerified: (input: {
      binding: OfflineRefreshBinding;
      credential: VerifiedBearer;
      rotatedRefreshToken?: string;
      assertCurrent: () => undefined;
    }) => boolean;
  }): Promise<"verified" | typeof REAUTHORIZE> {
    if (inFlight) {
      return REAUTHORIZE;
    }
    inFlight = true;
    try {
      const { grant, revocationSignal: signal, isCurrent, hasContinuity, acceptVerified } = input;
      const { refreshToken } = grant;
      const binding: OfflineRefreshBinding = Object.freeze({
        profileId: grant.profileId,
        googleAccountId: grant.googleAccountId,
        clientId: grant.clientId,
        connectionId: grant.connectionId,
        version: grant.version,
      });
      if (
        !profileId ||
        binding.profileId !== profileId ||
        !/^[\x21-\x7e]{1,255}$/u.test(googleAccountId) ||
        binding.googleAccountId !== googleAccountId ||
        clientId.length > 255 ||
        !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/u.test(clientId) ||
        binding.clientId !== clientId ||
        binding.connectionId !== "owner-gmail" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(binding.version) ||
        typeof fetchImpl !== "function" ||
        !/^[\x21-\x7e]{1,4096}$/u.test(clientSecret) ||
        typeof refreshToken !== "string" ||
        !/^[\x21-\x7e]{1,4096}$/u.test(refreshToken)
      ) {
        return REAUTHORIZE;
      }
      const assertCurrent = () => {
        try {
          if (
            !signal.aborted &&
            hasContinuity() === true &&
            isCurrent(binding) === true &&
            !signal.aborted
          ) {
            return undefined;
          }
        } catch {
          // Owner assertions may throw private diagnostics even when custody reuses this fence.
        }
        throw new Error(REAUTHORIZE);
      };
      const live = { signal, assertCurrent, strictResponse: true } as const;
      const google = createGoogleTransport({ clientId, clientSecret, fetchImpl });
      const startedAt = Date.now();
      const payload = await google.requestJson(TOKEN_URL, live, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
        }),
      });
      assertCurrent();
      // Google supplies access-token lifetime in seconds and reports granted scopes separately.
      // Do not assume omitted scope or accept a time-limited replacement we cannot represent.
      if (
        !isRecord(payload) ||
        Object.keys(payload).some((field) => !OFFLINE_TOKEN_FIELDS.has(field)) ||
        payload.token_type !== "Bearer" ||
        typeof payload.access_token !== "string" ||
        payload.access_token.length > 4096 ||
        !/^[A-Za-z0-9._~+/-]+=*$/u.test(payload.access_token) ||
        payload.access_token === refreshToken ||
        typeof payload.expires_in !== "number" ||
        !Number.isSafeInteger(payload.expires_in) ||
        payload.expires_in <= 0 ||
        typeof payload.scope !== "string" ||
        !hasExactGmailScopes(payload.scope, true) ||
        (payload.id_token !== undefined &&
          (typeof payload.id_token !== "string" ||
            !payload.id_token ||
            payload.id_token.length > 16 * 1024)) ||
        (payload.refresh_token !== undefined &&
          (typeof payload.refresh_token !== "string" ||
            !/^[\x21-\x7e]{1,4096}$/u.test(payload.refresh_token) ||
            payload.refresh_token === payload.access_token ||
            payload.refresh_token === payload.id_token))
      ) {
        return REAUTHORIZE;
      }
      const accessToken = payload.access_token;
      const responseExpiry = startedAt + payload.expires_in * 1000;
      if (!Number.isSafeInteger(responseExpiry) || responseExpiry <= Date.now()) {
        return REAUTHORIZE;
      }
      const info = await google.requestJson(TOKEN_INFO_URL, live, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          Authorization: `Bearer ${accessToken}`,
        },
      });
      assertCurrent();
      if (
        !isRecord(info) ||
        info.error !== undefined ||
        info.aud !== clientId ||
        (info.azp !== undefined && info.azp !== clientId) ||
        info.sub !== googleAccountId ||
        typeof info.scope !== "string" ||
        !hasExactGmailScopes(info.scope, true)
      ) {
        return REAUTHORIZE;
      }
      const credential = Object.freeze({
        accessToken,
        expiresAt: Math.min(responseExpiry, googleEpochMilliseconds(info.exp)),
      });
      const assertVerifiedCurrent = () => {
        assertCurrent();
        if (credential.expiresAt <= Date.now()) {
          throw new Error(REAUTHORIZE);
        }
        return undefined;
      };
      assertVerifiedCurrent();
      if (payload.id_token !== undefined) {
        const { claims, subject } = await google.verifyIdToken(payload.id_token, credential, {
          ...live,
          assertCurrent: assertVerifiedCurrent,
        });
        assertVerifiedCurrent();
        const now = Date.now();
        const issuedAt = googleEpochMilliseconds(claims.iat);
        const expiresAt = googleEpochMilliseconds(claims.exp);
        const notBefore = googleEpochMilliseconds(claims.nbf);
        const authTime = googleEpochMilliseconds(claims.auth_time);
        // A refresh did not request a fresh nonce and has no interactive nonce to compare.
        if (
          subject !== googleAccountId ||
          claims.nonce !== undefined ||
          typeof claims.iat !== "number" ||
          !issuedAt ||
          issuedAt > now ||
          expiresAt <= now ||
          issuedAt >= expiresAt ||
          (claims.nbf !== undefined &&
            (typeof claims.nbf !== "number" || !notBefore || notBefore > now)) ||
          (claims.auth_time !== undefined &&
            (typeof claims.auth_time !== "number" || !authTime || authTime > issuedAt))
        ) {
          return REAUTHORIZE;
        }
      }
      const verified = {
        binding,
        credential,
        ...(payload.refresh_token === undefined
          ? {}
          : { rotatedRefreshToken: payload.refresh_token }),
        assertCurrent: assertVerifiedCurrent,
      };
      assertVerifiedCurrent();
      return acceptVerified(verified) === true ? "verified" : REAUTHORIZE;
    } catch {
      // Provider, abort and custody diagnostics can contain tokens. Expose only the private outcome.
      return REAUTHORIZE;
    } finally {
      inFlight = false;
    }
  };
}

/** Uninstalled binding: only a fresh slot can receive an explicit offline grant. */
export function createGmailGoogleOfflineConsent(params: {
  owner: ProtectedGmailOfflineOwner;
  clientSecret: string;
  redirectUri: string;
  fetchImpl: typeof fetch;
  store: OfflineStore;
  // The trusted host must pin independent recovery continuity for this binding.
  assertContinuity: () => undefined;
}) {
  const { profileId, googleAccountId, clientId } = params.owner;
  const { clientSecret, redirectUri, fetchImpl, store, assertContinuity } = params;
  if (
    !profileId ||
    !/^[\x21-\x7e]{1,255}$/u.test(googleAccountId) ||
    !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/u.test(clientId)
  ) {
    throw new Error("Gmail offline owner configuration is invalid.");
  }
  const slot = Object.freeze({ profileId, connectionId: "owner-gmail" });
  const expectedVersion = null;
  const unavailable = () => new Error("Gmail offline consent is no longer available.");
  function assertFreshSlot() {
    if (
      assertContinuity() !== undefined ||
      store.assertCurrent(slot, expectedVersion) !== undefined
    ) {
      throw unavailable();
    }
    return undefined;
  }
  const google = createGoogleTransport({ clientId, clientSecret, redirectUri, fetchImpl });
  const flow = createGmailOAuthFlow({
    operator: { clientId, redirectUri },
    offlineConsent: true,
    async finish({ nonce, revalidate, owner, ...request }) {
      const { signal } = request;
      const assertCurrent = () => {
        request.assertCurrent();
        return assertFreshSlot();
      };
      if (owner.profileId !== profileId) {
        throw unavailable();
      }
      const { payload, grant } = await google.exchangeCode({ ...request, assertCurrent });
      const refreshToken = payload.refresh_token;
      if (
        Object.keys(payload).some((field) => !OFFLINE_TOKEN_FIELDS.has(field)) ||
        typeof refreshToken !== "string" ||
        !/^[\x21-\x7e]{1,4096}$/u.test(refreshToken) ||
        refreshToken === grant.accessToken ||
        refreshToken === grant.idToken ||
        !hasExactGmailScopes(grant.scope, true) ||
        !isUsableGmailCodeGrant(grant)
      ) {
        throw unavailable();
      }
      const credential = { accessToken: grant.accessToken, expiresAt: grant.expiresAt };
      await revalidate();
      const subject = await google.verifyGoogleAccount({
        credential,
        signInProof: { idToken: grant.idToken, nonce },
        signal,
        assertCurrent,
      });
      if (subject !== googleAccountId) {
        throw unavailable();
      }
      await revalidate();
      assertCurrent();
      if (
        !(await store.compareAndSetOffline({
          slot,
          expectedVersion,
          state: { googleAccountId, credential, offline: { clientId, refreshToken } },
          signal,
          assertCurrent,
        }))
      ) {
        throw unavailable();
      }
    },
  });
  return {
    ...flow,
    async start(authority: Parameters<typeof flow.start>[0]) {
      try {
        if (authority.profileId !== profileId || assertContinuity() !== undefined) {
          throw unavailable();
        }
        await authority.revalidate();
        authority.signal.throwIfAborted();
        if (authority.assertCurrent() !== undefined || (await store.read(slot))) {
          throw unavailable();
        }
        return await flow.start({
          ...authority,
          assertCurrent: () => {
            if (authority.assertCurrent() !== undefined) {
              throw unavailable();
            }
            return assertFreshSlot();
          },
        });
      } catch {
        throw unavailable();
      }
    },
  };
}
