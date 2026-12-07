import {
  PROTECTED_OWNER_GMAIL_CALLBACK_PATH,
  type ProtectedOwnerGmailDisconnect,
  type ProtectedOwnerGmailSignIn,
} from "@openclaw/gateway-protocol/protected";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import { createForegroundGmailSearch } from "./gmail-foreground-http.js";
import { prepareGmailForegroundRead, projectGmailSearchPreviews } from "./gmail-foreground-read.js";
import { createGmailGoogleOAuth, createGmailGoogleOfflineRefresh } from "./gmail-google-oauth.js";
import { executeGmailMcpOperation } from "./gmail-mcp.js";
import { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";
import type { OwnerGmailOperator } from "./gmail-operator.js";
import { createGmailSearchDiagnostics } from "./gmail-search-diagnostics.js";
import { connectorReadFailure } from "./personal-mcp-foreground-admission.js";

type Login = Readonly<{ profileId: string; sessionHash: string }>;
const mainInboxQuery = "in:inbox newer_than:7d";
const mainInboxPreviewLimit = 10;

type Authority = Login &
  Readonly<{
    signal: AbortSignal;
    expiresAt: number;
    assertCurrent: () => void;
    revalidate: () => Promise<void>;
  }>;
function unavailable() {
  return new Error("Owner Gmail is unavailable. Try again or start sign-in again.");
}

type GmailReadRecord = ReturnType<
  ReturnType<ReturnType<typeof createGmailSearchDiagnostics>>["finish"]
>;
const reconnect = "Reconnect Gmail in Alcove Settings.";

/** A plain reason built only from fixed provider codes, never from mail or provider text. */
export function ownerGmailReadFailureMessage(
  outcome: string | undefined,
  record: GmailReadRecord,
): string {
  if (outcome === "disconnected") {
    return `Gmail is not connected. ${reconnect}`;
  }
  if (outcome === "reauthorization-required") {
    return `Google did not renew the Gmail sign-in. ${reconnect}`;
  }
  if (record.timeout === "provider") {
    return "Gmail did not answer within the time limit. Try again.";
  }
  const status = record.providerHttpStatus;
  if (status !== undefined) {
    const reason =
      record.providerErrorReason && record.providerErrorReason !== "other"
        ? ` (${record.providerErrorReason})`
        : record.providerErrorStatus && record.providerErrorStatus !== "other"
          ? ` (${record.providerErrorStatus})`
          : "";
    const next = status === 401 || status === 403 ? ` ${reconnect}` : " Try again.";
    return `Gmail refused the inbox read with HTTP ${status}${reason}.${next}`;
  }
  if (record.responseParse === "unusable" || record.stage === "preview-projection") {
    return "Gmail answered with a response that could not be read. Try again.";
  }
  return `The Gmail inbox read stopped at ${record.providerStage ?? record.stage}. Try again.`;
}

export function createOwnerGmail({
  origin,
  operator,
  store,
}: {
  origin: string;
  operator: OwnerGmailOperator;
  store: ReturnType<typeof createProtectedGmailCredentialStore>;
}) {
  if (origin !== "https://chat.bokanovski.com") {
    throw unavailable();
  }
  const redirectUri = `${origin}${PROTECTED_OWNER_GMAIL_CALLBACK_PATH}`;
  const google = createGmailGoogleOAuth({ ...operator, redirectUri });
  const custody = createGmailCredentialCustody({
    store,
    enrollment: operator.enrollOnFirstSignIn
      ? { expectedGoogleAddress: operator.expectedGoogleAddress }
      : undefined,
    verifyGoogleAccount: google.verifyGoogleAccount,
    async refresh({ connection: bound, version, signal, assertCurrent }) {
      const refreshToken = store.refreshToken(bound, version);
      if (!refreshToken) {
        return null;
      }
      const owner = {
        profileId: bound.profileId,
        googleAccountId: bound.googleAccountId,
        clientId: operator.clientId,
      };
      let verified:
        | { credential: { accessToken: string; expiresAt: number }; refreshToken?: string }
        | undefined;
      const outcome = await createGmailGoogleOfflineRefresh({
        owner,
        clientSecret: operator.clientSecret,
        fetchImpl: fetch,
      })({
        grant: { ...owner, connectionId: "owner-gmail", version, refreshToken },
        revocationSignal: signal,
        isCurrent: () => assertCurrent() === undefined,
        hasContinuity: () => true,
        acceptVerified({ credential, rotatedRefreshToken }) {
          verified = {
            credential,
            ...(rotatedRefreshToken ? { refreshToken: rotatedRefreshToken } : {}),
          };
          return true;
        },
      });
      return outcome === "verified" && verified ? verified : null;
    },
    // Revoking the refresh token ends the whole grant, even after its access token expired.
    revoke: ({ credential, ...live }) =>
      google.revoke({
        ...live,
        credential: {
          ...credential,
          accessToken: store.refreshToken(live.connection, live.version) ?? credential.accessToken,
        },
      }),
    execute: executeGmailMcpOperation,
  });
  const shutdown = new AbortController();
  const diagnoseMainRead = createGmailSearchDiagnostics("main");
  const connection = {
    profileId: operator.profileId,
    connectionId: "owner-gmail",
    googleAccountId: operator.googleAccountId,
  };
  const search = createForegroundGmailSearch({ connection, custody, signal: shutdown.signal });
  type Attempt = {
    login: Login;
    controller: AbortController;
    admission?: ReturnType<typeof createGmailOAuthAdmission>;
    finish?: Promise<void>;
    timer?: NodeJS.Timeout;
  };
  let attempt: Attempt | undefined;
  let disconnecting = false;
  const matches = (login: Login, authority: Login) =>
    login.profileId === authority.profileId && login.sessionHash === authority.sessionHash;
  const retire = (flow: Attempt) => {
    flow.controller.abort();
    flow.admission?.close();
    clearTimeout(flow.timer);
    if (attempt === flow && !flow.finish) {
      attempt = undefined;
    }
  };
  const available = (profileId: string) => !shutdown.signal.aborted && search.available(profileId);
  const admit = (authority: Authority) => {
    const signal = AbortSignal.any([authority.signal, shutdown.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      authority.assertCurrent();
      if (!available(authority.profileId) || Date.now() >= authority.expiresAt) {
        throw unavailable();
      }
      return undefined;
    };
    assertCurrent();
    return { ...authority, connection, signal, assertCurrent };
  };
  return {
    available,
    canSearch: (profileId: string) => !disconnecting && available(profileId),
    search,
    connectionId: connection.connectionId,
    async prepareMainInboxRead(authority: Authority & { runId: string }) {
      const { runId } = authority;
      if (disconnecting || !available(authority.profileId)) {
        return undefined;
      }
      const login = admit({
        ...authority,
        assertCurrent() {
          authority.assertCurrent();
          if (disconnecting) {
            throw unavailable();
          }
        },
      });
      await login.revalidate();
      // Only offline grants record this operator's OAuth client, so only they are credited.
      const version = await custody.currentGrant(login);
      if (!version || !store.refreshToken(connection, version)) {
        return undefined;
      }
      const assertCurrent = await custody.pinAccessGrant(login, version);
      if (!assertCurrent) {
        return undefined;
      }
      return {
        assertCurrent,
        async revalidate() {
          await login.revalidate();
          if (!(await custody.pinAccessGrant(login, version))) {
            throw unavailable();
          }
        },
        async read(toolSignal?: AbortSignal) {
          const signal = AbortSignal.any([
            login.signal,
            ...(toolSignal ? [toolSignal] : []),
            AbortSignal.timeout(60_000),
          ]);
          let released: string | undefined;
          const binding = { ...connection, sessionHash: login.sessionHash, runId };
          const diagnostic = diagnoseMainRead();
          const read = prepareGmailForegroundRead({
            custody,
            diagnostics: diagnostic.progress,
            pinnedVersion: version,
            action: {
              binding,
              request: {
                tool: "search_threads",
                query: mainInboxQuery,
                pageSize: mainInboxPreviewLimit,
              },
              signal,
            },
            assertCurrent: login.assertCurrent,
            revalidate: login.revalidate,
            releasePrivateResult(result) {
              diagnostic.progress.stage("preview-projection");
              released = JSON.stringify({
                threads: projectGmailSearchPreviews(result, mainInboxPreviewLimit),
              });
              return undefined;
            },
          });
          let outcome: string | undefined;
          try {
            outcome = await read();
          } catch {
            outcome = undefined;
          }
          if (outcome !== "completed" || released === undefined) {
            const record = diagnostic.finish("unavailable");
            signal.throwIfAborted();
            throw connectorReadFailure(
              "read-failed",
              ownerGmailReadFailureMessage(outcome, record),
            );
          }
          diagnostic.finish("result");
          signal.throwIfAborted();
          assertCurrent();
          return released;
        },
      };
    },
    async status(authority: Authority) {
      return custody.status(admit(authority), authority.revalidate);
    },
    async start(authority: Authority): Promise<ProtectedOwnerGmailSignIn> {
      const login = admit(authority);
      if (disconnecting || attempt) {
        throw unavailable();
      }
      const controller = new AbortController();
      const flow: Attempt = { login, controller };
      attempt = flow;
      const signal = AbortSignal.any([login.signal, controller.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        return login.assertCurrent();
      };
      try {
        const bound = { ...login, signal, assertCurrent };
        const acceptCredential = await custody.prepareSignIn(bound, { replaceConnected: false });
        assertCurrent();
        const admission = createGmailOAuthAdmission({
          operator: { clientId: operator.clientId, redirectUri },
          offline: true,
          exchange: google.exchange,
          acceptCredential,
        });
        flow.admission = admission;
        const result = await admission.start(bound);
        assertCurrent();
        const expiresAt = Math.min(result.expiresAt, authority.expiresAt);
        flow.timer = setTimeout(() => retire(flow), Math.max(0, expiresAt - Date.now()));
        flow.timer.unref();
        return { ...result, expiresAt };
      } catch (error) {
        retire(flow);
        throw error;
      }
    },
    async complete(authority: Authority, callback: { state: string; code: string | null }) {
      const login = admit(authority);
      const flow = attempt;
      if (!flow?.admission || flow.finish || !matches(flow.login, login)) {
        throw unavailable();
      }
      const { admission } = flow;
      const claimed = admission.complete(login, callback);
      flow.finish = claimed;
      try {
        await claimed;
      } finally {
        flow.finish = undefined;
        // A wrong state does not consume the real attempt.
        if (!admission.hasPendingAttempt() || flow.controller.signal.aborted) {
          retire(flow);
        }
      }
    },
    async disconnect(authority: Authority): Promise<ProtectedOwnerGmailDisconnect> {
      const login = admit(authority);
      if (disconnecting) {
        throw unavailable();
      }
      disconnecting = true;
      try {
        search.abort(() => true);
        const flow = attempt;
        if (flow) {
          retire(flow);
          await flow.finish?.catch(() => undefined);
        }
        await login.revalidate();
        return await custody.disconnect(login);
      } finally {
        disconnecting = false;
      }
    },
    abort(matchesLogin: (login: Login) => boolean) {
      search.abort(matchesLogin);
      if (attempt && matchesLogin(attempt.login)) {
        retire(attempt);
      }
    },
    disable() {
      shutdown.abort();
      if (attempt) {
        retire(attempt);
      }
    },
    close() {
      store.close();
    },
  };
}
