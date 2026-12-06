import { OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { buildMcpOAuthAuthorizationFetch } from "../../src/agents/mcp-http-fetch.js";
import { operatorMcpOAuthIdentity } from "../../src/agents/mcp-oauth-identity.js";
import type { McpOAuthLoginLifecycle } from "../../src/agents/mcp-oauth-provider.js";
import { readMcpOAuthStoreReadOnly } from "../../src/agents/mcp-oauth-store.js";
import { MCP_OAUTH_PENDING_STATE_TTL_MS } from "../../src/agents/mcp-oauth-store.kernel.js";
import { MCP_OAUTH_DEFAULT_REDIRECT_URL } from "../../src/agents/mcp-oauth-store.mutations.js";
import {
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
import { seatsAeroEndpoint } from "../plugins/travel/seats-aero.js";
import { ProtectedError } from "./errors.js";

const serverName = "alcove-travel-seats-aero";
const redirectUrl = MCP_OAUTH_DEFAULT_REDIRECT_URL;
const resourceMetadataUrl = new URL("/.well-known/oauth-protected-resource/mcp", seatsAeroEndpoint);
const travelScopes = ["seats.reference.read", "seats.awards.read", "seats.awards.live"];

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

function failed() {
  return new ProtectedError(
    502,
    "travel_oauth_failed",
    "Seats.aero sign-in could not finish. Start again.",
  );
}

function unavailable() {
  return new ProtectedError(
    409,
    "travel_oauth_unavailable",
    "This Seats.aero sign-in is no longer available. Start again.",
  );
}

function readCallback(value: string, state: string) {
  const invalid = () =>
    new ProtectedError(
      400,
      "invalid_travel_oauth_callback",
      "Paste the Seats.aero callback URL or authorization code for this sign-in.",
    );
  if (typeof value !== "string" || value.length > 8192) {
    throw invalid();
  }
  const text = value.trim();
  let code = text;
  if (text.startsWith(`${redirectUrl}?`) && !/[#\s\p{Cc}]/u.test(text)) {
    const query = new URLSearchParams(text.slice(redirectUrl.length + 1));
    if (
      query.has("error") ||
      query.getAll("state").length !== 1 ||
      query.get("state") !== state ||
      query.getAll("code").length !== 1
    ) {
      throw invalid();
    }
    code = query.get("code") ?? "";
  }
  if (code.length > 4096 || !/^[A-Za-z0-9._~+/=-]+$/u.test(code)) {
    throw invalid();
  }
  return { code, state };
}

function transport(scope?: string): ResolvedHttpMcpTransportConfig {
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

/** One shared operator grant and at most one paste-return attempt per listener. */
export function createProtectedTravelOAuth(listenerSignal: AbortSignal) {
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
      beforeTokensSaved: assertCurrent,
      onTokensSaved() {},
    };
    return { signal, assertCurrent, revalidate, login };
  }

  return {
    async status(authority: ProtectedTravelOAuthAuthority): Promise<{ state: TravelOAuthStatus }> {
      const op = operation(authority);
      await op.revalidate();
      const store = await readMcpOAuthStoreReadOnly(identity.storeKey);
      const status = await readMcpOAuthCredentialsStatus(identity, store);
      op.assertCurrent();
      if (
        status.state === "requires-authorization" ||
        store.credentialState === "cleared" ||
        (status.state === "authorized" &&
          status.expiresAt !== undefined &&
          status.expiresAt <= Date.now() &&
          !store.tokens?.refresh_token)
      ) {
        return { state: "reauthorize" };
      }
      return { state: status.state === "authorized" ? "connected" : "disconnected" };
    },

    async start(authority: ProtectedTravelOAuthAuthority) {
      const op = operation(authority);
      await op.revalidate();
      if (busy) {
        throw unavailable();
      }
      busy = true;
      try {
        const fetchMetadata = buildMcpOAuthAuthorizationFetch(transport(), op.assertCurrent);
        const response = await fetchMetadata(resourceMetadataUrl, { signal: op.signal });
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
        const store = await readMcpOAuthStoreReadOnly(identity.storeKey);
        safeChallenge(store.pendingAuthorizationChallenge, scope);
        const config = transport(scope);
        await op.revalidate();
        const expiresAt = Date.now() + MCP_OAUTH_PENDING_STATE_TTL_MS;
        pending = undefined;
        const started = await startMcpOAuthAuthorization(identity, config, {
          redirectUrl,
          login: op.login,
        });
        op.assertCurrent();
        if (started.status === "authorized") {
          throw new ProtectedError(
            409,
            "travel_oauth_connected",
            "Seats.aero is already connected.",
          );
        }
        const authorization = URL.parse(started.authorizationUrl);
        if (
          !authorization ||
          authorization.protocol !== "https:" ||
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
        return { authorizationUrl: started.authorizationUrl, expiresAt };
      } catch (error) {
        op.assertCurrent();
        throw error instanceof ProtectedError ? error : failed();
      } finally {
        busy = false;
      }
    },

    async complete(
      authority: ProtectedTravelOAuthAuthority,
      input: Readonly<{ callback: string }>,
    ): Promise<{ state: "connected" }> {
      const attempt = pending;
      const op = operation(authority, attempt?.expiresAt);
      op.assertCurrent();
      if (busy || !attempt || attempt.sessionHash !== authority.sessionHash) {
        throw unavailable();
      }
      const callback = readCallback(input.callback, attempt.state);
      // Claim before yielding; even a failed exchange cannot replay this attempt.
      pending = undefined;
      busy = true;
      try {
        await op.revalidate();
        const store = await readMcpOAuthStoreReadOnly(identity.storeKey);
        safeChallenge(store.pendingAuthorizationChallenge, attempt.config.oauth?.scope);
        await op.revalidate();
        const result = await completeOAuthCallback(identity, attempt.config, callback, op.login);
        op.assertCurrent();
        if (result !== "authorized") {
          throw unavailable();
        }
        return { state: "connected" };
      } catch (error) {
        op.assertCurrent();
        throw error instanceof ProtectedError ? error : failed();
      } finally {
        busy = false;
      }
    },
  };
}
