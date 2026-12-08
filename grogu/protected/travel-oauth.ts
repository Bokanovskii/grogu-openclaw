import { randomUUID } from "node:crypto";
import { OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { buildMcpOAuthAuthorizationFetch } from "../../src/agents/mcp-http-fetch.js";
import { operatorMcpOAuthIdentity } from "../../src/agents/mcp-oauth-identity.js";
import type { McpOAuthLoginLifecycle } from "../../src/agents/mcp-oauth-provider.js";
import { readMcpOAuthStoreReadOnly } from "../../src/agents/mcp-oauth-store.js";
import { MCP_OAUTH_PENDING_STATE_TTL_MS } from "../../src/agents/mcp-oauth-store.kernel.js";
import {
  cancelMcpOAuthAuthorization,
  completeOAuthCallback,
  readMcpOAuthCredentialsStatus,
  startMcpOAuthAuthorization,
} from "../../src/agents/mcp-oauth.js";
import {
  resolveMcpTransportConfig,
  type ResolvedHttpMcpTransportConfig,
} from "../../src/agents/mcp-transport-config.js";
import {
  cancelUnreadResponseBody,
  readResponseWithLimit,
} from "../../src/infra/http-response-body.js";
import { startOAuthLoopbackCallbackServer } from "../../src/infra/oauth-loopback-callback.js";
import { renderOAuthPage } from "../../src/shared/oauth-page.js";
import { ProtectedError } from "./errors.js";

export const seatsAeroEndpoint = "https://seats.aero/mcp";
const serverName = "alcove-travel-seats-aero";
const resourceMetadataUrl = new URL("/.well-known/oauth-protected-resource/mcp", seatsAeroEndpoint);
const travelScopes = ["seats.reference.read", "seats.awards.read", "seats.awards.live"];
const loopbackRedirect = "http://127.0.0.1:8989/callback";

export type ProtectedTravelOAuthAuthority = Readonly<{
  sessionHash: string;
  signal: AbortSignal;
  assertCurrent(): void;
  revalidate(): Promise<void>;
}>;

type TravelOAuthStatus = "disconnected" | "connected" | "reauthorize";

type Pending = {
  sessionHash: string;
  state: string;
  expiresAt: number;
  config: ResolvedHttpMcpTransportConfig;
};

export function resolveTravelOAuthIdentity() {
  return operatorMcpOAuthIdentity(serverName, seatsAeroEndpoint);
}

export async function readTravelOAuthStatus(): Promise<TravelOAuthStatus> {
  const identity = resolveTravelOAuthIdentity();
  const store = await readMcpOAuthStoreReadOnly(identity.storeKey);
  const status = await readMcpOAuthCredentialsStatus(identity, store);
  if (
    status.state === "requires-authorization" ||
    store.credentialState === "cleared" ||
    (status.state === "authorized" &&
      status.expiresAt !== undefined &&
      status.expiresAt <= Date.now() &&
      !store.tokens?.refresh_token)
  ) {
    return "reauthorize";
  }
  return status.state === "authorized" ? "connected" : "disconnected";
}

function failed() {
  return new ProtectedError(
    502,
    "travel_oauth_failed",
    "Seats.aero sign-in could not finish. Start again.",
  );
}

function startFailed(
  phase:
    | "configuration"
    | "resource_metadata"
    | "credential_store"
    | "stored_challenge"
    | "authorization"
    | "redirect",
  status?: number,
  method?: "GET" | "POST",
) {
  process.stderr.write(
    `${JSON.stringify({
      event: "travel-oauth-start-failed",
      provider: "seats-aero",
      phase,
      ...(status !== undefined && { upstreamStatus: status }),
      ...(method && { upstreamMethod: method }),
    })}\n`,
  );
  const http = status !== undefined && status >= 400 ? ` (HTTP ${status})` : "";
  const message =
    phase === "configuration"
      ? "Alcove needs a secure callback URL to start Seats.aero sign-in. Ask the operator to check Settings."
      : phase === "resource_metadata"
        ? `Alcove could not read the Seats.aero sign-in discovery information${http}. Try again later.`
        : phase === "credential_store"
          ? "Alcove could not read its saved Seats.aero connection. Check that Alcove is running and try again."
          : phase === "stored_challenge"
            ? "The saved Seats.aero connection does not match its current sign-in settings. Ask the operator to check it."
            : phase === "redirect"
              ? "Seats.aero returned an invalid sign-in link. No sign-in was opened."
              : `Seats.aero could not prepare the sign-in${http}. Try again later.`;
  return new ProtectedError(502, "travel_oauth_failed", message);
}

function unavailable() {
  return new ProtectedError(
    409,
    "travel_oauth_unavailable",
    "This Seats.aero sign-in is no longer available. Start again.",
  );
}

function transport(redirectUrl: string, scope?: string): ResolvedHttpMcpTransportConfig {
  const config = resolveMcpTransportConfig(serverName, {
    url: seatsAeroEndpoint,
    transport: "streamable-http",
    auth: "oauth",
    oauth: { redirectUrl, ...(scope ? { scope } : {}) },
  });
  if (config?.kind !== "http") {
    throw failed();
  }
  return config;
}

function safeChallenge(
  challenge: Awaited<ReturnType<typeof readMcpOAuthStoreReadOnly>>["pendingAuthorizationChallenge"],
  scope: unknown,
) {
  // The coordinator honors a stored resource challenge before configured scopes.
  if (
    (challenge?.scope && challenge.scope !== scope) ||
    (challenge?.resourceMetadataUrl && challenge.resourceMetadataUrl !== resourceMetadataUrl.href)
  ) {
    throw failed();
  }
}

/** One shared operator grant and at most one browser authorization attempt per listener. */
export function createProtectedTravelOAuth(listenerSignal: AbortSignal, redirectUrl: string) {
  return createTravelOAuth(listenerSignal, redirectUrl, false);
}

function createTravelOAuth(listenerSignal: AbortSignal, redirectUrl: string, loopback: boolean) {
  const identity = resolveTravelOAuthIdentity();
  let pending: Pending | undefined;
  let busy = false;

  function operation(authority: ProtectedTravelOAuthAuthority, expiresAt = Infinity) {
    const signal = AbortSignal.any([listenerSignal, authority.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      authority.assertCurrent();
      if (!authority.sessionHash || Date.now() >= expiresAt) {
        throw unavailable();
      }
    };
    const revalidate = async () => {
      assertCurrent();
      await authority.revalidate();
      assertCurrent();
    };
    const login: McpOAuthLoginLifecycle = {
      signal,
      assertCurrent,
      onAuthorizationPublished() {},
      ...(loopback && {
        validateTokens(hasRefreshToken: boolean) {
          if (!hasRefreshToken) {
            throw new ProtectedError(
              502,
              "travel_oauth_failed",
              "Seats.aero did not return a refresh token. Run the sign-in command again.",
            );
          }
        },
      }),
      beforeTokensSaved: assertCurrent,
      onTokensSaved() {},
    };
    return { signal, assertCurrent, revalidate, login };
  }

  return {
    async status(authority: ProtectedTravelOAuthAuthority): Promise<{ state: TravelOAuthStatus }> {
      const op = operation(authority);
      await op.revalidate();
      const state = await readTravelOAuthStatus();
      op.assertCurrent();
      return { state };
    },

    async start(authority: ProtectedTravelOAuthAuthority) {
      const op = operation(authority);
      await op.revalidate();
      if (busy) {
        throw unavailable();
      }
      busy = true;
      let phase: Parameters<typeof startFailed>[0] = "configuration";
      let upstreamStatus: number | undefined;
      let upstreamMethod: "GET" | "POST" | undefined;
      try {
        if (!loopback && new URL(redirectUrl).protocol !== "https:") {
          throw failed();
        }
        phase = "resource_metadata";
        const fetchMetadata = buildMcpOAuthAuthorizationFetch(
          transport(redirectUrl),
          op.assertCurrent,
        );
        const response = await fetchMetadata(resourceMetadataUrl, { signal: op.signal });
        upstreamStatus = response.status;
        upstreamMethod = "GET";
        if (!response.ok) {
          void cancelUnreadResponseBody(response);
          throw failed();
        }
        const body = await readResponseWithLimit(response, 64 * 1024, { signal: op.signal });
        const metadata = OAuthProtectedResourceMetadataSchema.parse(
          JSON.parse(body.toString("utf8")),
        );
        const scope = travelScopes
          .filter((value) => metadata.scopes_supported?.includes(value))
          .join(" ");
        if (metadata.resource !== seatsAeroEndpoint || !scope) {
          throw failed();
        }
        phase = "credential_store";
        upstreamStatus = undefined;
        upstreamMethod = undefined;
        const store = await readMcpOAuthStoreReadOnly(identity.storeKey);
        phase = "stored_challenge";
        safeChallenge(store.pendingAuthorizationChallenge, scope);
        const config = transport(redirectUrl, scope);
        await op.revalidate();
        const expiresAt = Date.now() + MCP_OAUTH_PENDING_STATE_TTL_MS;
        pending = undefined;
        phase = "authorization";
        const started = await startMcpOAuthAuthorization(identity, config, {
          redirectUrl,
          login: op.login,
          onHttpResponse(method, status) {
            if (method === "GET" || method === "POST") {
              upstreamStatus = status;
              upstreamMethod = method;
            }
          },
        });
        op.assertCurrent();
        if (started.status === "authorized") {
          throw new ProtectedError(
            409,
            "travel_oauth_connected",
            "Seats.aero is already connected.",
          );
        }
        phase = "redirect";
        upstreamStatus = undefined;
        upstreamMethod = undefined;
        const authorization = URL.parse(started.authorizationUrl);
        if (
          !authorization ||
          authorization.protocol !== "https:" ||
          (loopback && authorization.origin !== resourceMetadataUrl.origin) ||
          authorization.username ||
          authorization.password ||
          authorization.hash ||
          authorization.searchParams.get("scope") !== scope ||
          authorization.searchParams.get("redirect_uri") !== redirectUrl ||
          authorization.searchParams.get("state") !== started.state ||
          authorization.searchParams.get("code_challenge_method") !== "S256" ||
          !authorization.searchParams.get("code_challenge") ||
          started.redirectUrl !== redirectUrl ||
          Date.now() >= expiresAt
        ) {
          throw failed();
        }
        pending = { sessionHash: authority.sessionHash, state: started.state, expiresAt, config };
        return { authorizationUrl: started.authorizationUrl, expiresAt, completion: "redirect" };
      } catch (error) {
        op.assertCurrent();
        if (error instanceof ProtectedError && error.code !== "travel_oauth_failed") {
          throw error;
        }
        throw startFailed(phase, upstreamStatus, upstreamMethod);
      } finally {
        busy = false;
      }
    },

    async complete(
      authority: ProtectedTravelOAuthAuthority,
      input: Readonly<{ state: string; code: string | null; issuer: string | null }>,
    ): Promise<"connected" | "failed"> {
      const attempt = pending;
      const op = operation(authority, attempt?.expiresAt);
      op.assertCurrent();
      if (
        busy ||
        !attempt ||
        attempt.sessionHash !== authority.sessionHash ||
        attempt.state !== input.state
      ) {
        throw unavailable();
      }
      // Claim before yielding; even a failed exchange cannot replay this attempt.
      pending = undefined;
      busy = true;
      try {
        await op.revalidate();
        const store = await readMcpOAuthStoreReadOnly(identity.storeKey);
        safeChallenge(store.pendingAuthorizationChallenge, attempt.config.oauth?.scope);
        const issuer =
          store.discoveryState?.authorizationServerMetadata?.issuer ??
          store.discoveryState?.authorizationServerUrl;
        if ((input.issuer !== null && input.issuer !== issuer) || !input.code) {
          return "failed";
        }
        await op.revalidate();
        const result = await completeOAuthCallback(
          identity,
          attempt.config,
          { state: input.state, code: input.code },
          op.login,
        );
        op.assertCurrent();
        if (result !== "authorized") {
          throw unavailable();
        }
        return "connected";
      } catch (error) {
        op.assertCurrent();
        throw error instanceof ProtectedError ? error : failed();
      } finally {
        busy = false;
      }
    },
  };
}

export async function runProtectedTravelLoopbackLogin(
  signal: AbortSignal,
  publishUrl: (url: string) => void,
): Promise<void> {
  const oauth = createTravelOAuth(signal, loopbackRedirect, true);
  const authority = {
    sessionHash: randomUUID(),
    signal,
    assertCurrent: () => signal.throwIfAborted(),
    revalidate: async () => signal.throwIfAborted(),
  };
  const { authorizationUrl, expiresAt } = await oauth.start(authority);
  const state = new URL(authorizationUrl).searchParams.get("state");
  if (!state) {
    throw failed();
  }
  let callbackServer: Awaited<ReturnType<typeof startOAuthLoopbackCallbackServer>> | undefined;
  let connected = false;
  try {
    try {
      callbackServer = await startOAuthLoopbackCallbackServer({
        redirectUrl: loopbackRedirect,
        expectedState: state,
        timeoutMs: expiresAt - Date.now(),
        signal,
        deferResponse: true,
      });
    } catch {
      signal.throwIfAborted();
      throw new ProtectedError(
        502,
        "travel_oauth_failed",
        "Could not listen on 127.0.0.1:8989. Close any other Seats.aero sign-in and try again.",
      );
    }
    publishUrl(authorizationUrl);
    const callback = await callbackServer.waitForCallback().catch(() => {
      throw unavailable();
    });
    try {
      if (
        callback.type !== "authorization_code" ||
        (await oauth.complete(authority, {
          state: callback.state,
          code: callback.code,
          issuer: callback.parameters.get("iss"),
        })) !== "connected"
      ) {
        throw failed();
      }
      connected = true;
    } finally {
      await callbackServer.complete({
        status: connected ? 200 : 400,
        contentType: "text/html; charset=utf-8",
        body: renderOAuthPage({
          title: "Seats.aero sign-in",
          heading: connected ? "Seats.aero connected" : "Seats.aero not connected",
          message: connected
            ? "Seats.aero is connected to Alcove. You can close this page."
            : "Seats.aero did not connect. Return to Terminal and try again.",
        }),
      });
    }
  } finally {
    try {
      await callbackServer?.close();
    } finally {
      if (!connected) {
        await cancelMcpOAuthAuthorization(resolveTravelOAuthIdentity(), state);
      }
    }
  }
}
