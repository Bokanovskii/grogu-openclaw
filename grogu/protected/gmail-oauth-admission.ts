import { randomBytes } from "node:crypto";
import { generateHexPkceVerifierChallenge } from "../../src/plugin-sdk/oauth-utils.js";

const AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.messages.readonly";
const SCOPES = ["openid", "email", GMAIL_SCOPE];
const TTL_MS = 5 * 60_000;
const MAX_ACTIVE = 24;

type Owner = Readonly<{ profileId: string; sessionHash: string }>;
// The server supplies this authority. Its signal belongs to the admitted session, not a request.
type Authority = Owner &
  Readonly<{
    signal: AbortSignal;
    assertCurrent: () => void;
    revalidate: () => Promise<void>;
  }>;
type LiveOperation = Readonly<{ signal: AbortSignal; assertCurrent: () => void }>;
type Credential = Readonly<{ accessToken: string; expiresAt: number }>;
type SignInProof = Readonly<{ idToken: string; nonce: string }>;
type Operator = Readonly<{ clientId: string; redirectUri: string }>;
type ExchangeRequest = LiveOperation &
  Operator &
  Readonly<{ tokenEndpoint: typeof TOKEN_ENDPOINT; code: string; codeVerifier: string }>;
type Flow = {
  owner: Owner;
  nonce: string;
  verifier: string | undefined;
  expiresAt: number;
  controller: AbortController;
};

export function hasExactGmailScopes(scope: string, rejectDuplicates = false) {
  const values = scope
    .split(" ")
    .map((value) => (value === "https://www.googleapis.com/auth/userinfo.email" ? "email" : value));
  const granted = new Set(values);
  return (
    (!rejectDuplicates || values.length === granted.size) &&
    granted.size === SCOPES.length &&
    SCOPES.every((value) => granted.has(value))
  );
}

export function hasGmailReadScope(scope: string) {
  return scope.split(" ").includes(GMAIL_SCOPE);
}

function unavailable() {
  return new Error("Gmail sign-in is no longer available. Start again.");
}

function assertAdmission(authority: Authority) {
  try {
    authority.signal.throwIfAborted();
    if (authority.assertCurrent() !== undefined) {
      throw unavailable();
    }
  } catch {
    throw unavailable();
  }
}

async function revalidate(authority: Authority) {
  try {
    await authority.revalidate();
  } catch {
    throw unavailable();
  }
  assertAdmission(authority);
}

/** No transport, member request parser, or credential store. */
export function createGmailOAuthAdmission(params: {
  operator: Operator;
  // The transport must check live authority immediately before sending the code.
  exchange: (
    request: ExchangeRequest,
  ) => Promise<Credential & Readonly<{ scope: string; idToken: string; refreshToken?: string }>>;
  // Request a refresh token so the grant survives restarts; the grant must then include one.
  offline?: true;
  // The custody owner must check live authority at the actual write, after any awaited work.
  acceptCredential: (
    request: LiveOperation &
      Readonly<{
        owner: Owner;
        credential: Credential;
        signInProof: SignInProof;
        refreshToken?: string;
      }>,
  ) => Promise<void>;
}) {
  const { exchange, acceptCredential, offline } = params;
  return createGmailOAuthFlow({
    operator: params.operator,
    ...(offline ? { offlineConsent: true as const } : {}),
    async finish({ owner, nonce, revalidate: revalidateOwner, ...request }) {
      const { accessToken, expiresAt, scope, idToken, refreshToken } = await exchange(request);
      request.assertCurrent();
      await revalidateOwner();
      request.assertCurrent();
      if (
        typeof scope !== "string" ||
        !hasExactGmailScopes(scope) ||
        !isUsableGmailCodeGrant({ accessToken, expiresAt, idToken }) ||
        (offline ? !refreshToken : refreshToken !== undefined)
      ) {
        throw new Error("Invalid Gmail grant.");
      }
      await acceptCredential({
        owner,
        credential: { accessToken, expiresAt },
        signInProof: { idToken, nonce },
        ...(refreshToken ? { refreshToken } : {}),
        signal: request.signal,
        assertCurrent: request.assertCurrent,
      });
    },
  });
}

export function isUsableGmailCodeGrant({
  accessToken,
  expiresAt,
  idToken,
}: Credential & {
  idToken: string;
}) {
  return (
    typeof idToken === "string" &&
    Boolean(idToken) &&
    typeof accessToken === "string" &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(accessToken) &&
    Number.isSafeInteger(expiresAt) &&
    expiresAt > Date.now()
  );
}

export function createGmailOAuthFlow(params: {
  operator: Operator;
  offlineConsent?: true;
  finish: (
    request: ExchangeRequest & {
      owner: Owner;
      nonce: string;
      revalidate: () => Promise<void>;
    },
  ) => Promise<void>;
}) {
  const { clientId, redirectUri } = params.operator;
  const redirect = URL.parse(redirectUri);
  if (
    !/^[A-Za-z0-9._-]+$/.test(clientId) ||
    redirect?.protocol !== "https:" ||
    redirect.href !== redirectUri ||
    redirect.username ||
    redirect.password ||
    /[?#]/.test(redirectUri)
  ) {
    throw new Error("Gmail sign-in configuration is invalid.");
  }
  const { finish, offlineConsent } = params;
  const flows = new Map<string, Flow>();
  let closed = false;

  function retire(state: string, flow: Flow) {
    flows.delete(state);
    flow.verifier = undefined;
    flow.controller.abort();
  }

  function owned(state: string, authority: Authority) {
    const flow = flows.get(state);
    if (
      !flow ||
      flow.owner.profileId !== authority.profileId ||
      flow.owner.sessionHash !== authority.sessionHash
    ) {
      throw unavailable();
    }
    if (Date.now() >= flow.expiresAt) {
      retire(state, flow);
      throw unavailable();
    }
    return flow;
  }

  return {
    hasPendingAttempt: () => flows.size > 0,

    async start(authority: Authority) {
      const { profileId, sessionHash, signal } = authority;
      await revalidate(authority);
      if (closed || !profileId || !sessionHash) {
        throw unavailable();
      }
      if (
        flows.size >= MAX_ACTIVE ||
        [...flows.values()].some((flow) => flow.owner.profileId === profileId)
      ) {
        throw new Error("Gmail sign-in is already active or busy. Cancel it or try again later.");
      }
      const state = randomBytes(32).toString("base64url");
      const { verifier, challenge } = generateHexPkceVerifierChallenge();
      const flow: Flow = {
        owner: Object.freeze({ profileId, sessionHash }),
        nonce: randomBytes(32).toString("base64url"),
        verifier,
        expiresAt: Date.now() + TTL_MS,
        controller: new AbortController(),
      };
      const url = new URL(AUTHORIZATION_ENDPOINT);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: SCOPES.join(" "),
        access_type: offlineConsent ? "offline" : "online",
        ...(offlineConsent ? { prompt: "consent", include_granted_scopes: "false" } : {}),
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        nonce: flow.nonce,
      }).toString();
      const end = () => retire(state, flow);
      const timer = setTimeout(end, TTL_MS);
      timer.unref();
      signal.addEventListener("abort", end, { once: true });
      flow.controller.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", end);
        },
        { once: true },
      );
      flows.set(state, flow);
      return { authorizationUrl: url.href, expiresAt: flow.expiresAt };
    },

    async complete(
      authority: Authority,
      callback: Readonly<{ state: string; code: string | null }>,
    ) {
      const { state, code } = callback;
      const flow = owned(state, authority);
      const codeVerifier = flow.verifier;
      if (!codeVerifier) {
        throw unavailable();
      }
      // Consume the verifier before yielding. Keep the claimed flow cancellable during exchange.
      flow.verifier = undefined;
      const signal = AbortSignal.any([flow.controller.signal, authority.signal]);
      const assertCurrent = () => {
        if (signal.aborted || Date.now() >= flow.expiresAt) {
          throw unavailable();
        }
        assertAdmission(authority);
      };
      try {
        assertCurrent();
        if (!code || code.length > 4096 || /[\s\p{Cc}]/u.test(code)) {
          throw new Error("Google did not return a valid sign-in code. Start again.");
        }
        await revalidate(authority);
        assertCurrent();
        try {
          await finish({
            tokenEndpoint: TOKEN_ENDPOINT,
            clientId,
            redirectUri,
            code,
            codeVerifier,
            signal,
            assertCurrent,
            owner: flow.owner,
            nonce: flow.nonce,
            revalidate: () => revalidate(authority),
          });
          assertCurrent();
        } catch {
          assertCurrent();
          throw new Error("Gmail sign-in could not finish. Start again.");
        }
      } finally {
        retire(state, flow);
      }
    },

    cancel(authority: Authority, state: string) {
      assertAdmission(authority);
      retire(state, owned(state, authority));
    },

    close() {
      closed = true;
      for (const [state, flow] of flows) {
        retire(state, flow);
      }
    },
  };
}
