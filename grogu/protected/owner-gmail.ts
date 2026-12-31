import {
  PROTECTED_OWNER_GMAIL_CALLBACK_PATH,
  type ProtectedOwnerGmailDisconnect,
  type ProtectedOwnerGmailSignIn,
} from "@openclaw/gateway-protocol/protected";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import { createForegroundGmailSearch } from "./gmail-foreground-http.js";
import {
  prepareGmailForegroundRead,
  serializeGmailInbox,
  serializeGmailThread,
  type GmailReadProof,
} from "./gmail-foreground-read.js";
import { createGmailGoogleOAuth, createGmailGoogleOfflineRefresh } from "./gmail-google-oauth.js";
import { executeGmailMcpOperation } from "./gmail-mcp.js";
import { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";
import type { OwnerGmailOperator } from "./gmail-operator.js";
import { createGmailSearchDiagnostics } from "./gmail-search-diagnostics.js";
import {
  connectorReadFailure,
  connectorReadFailureStage,
} from "./personal-mcp-foreground-admission.js";
import { protectedConnectorGrantTimeoutMs } from "./settings.js";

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

type RefreshFailure = Readonly<{
  outcome: "reauthorization_required" | "unavailable";
  phase: string;
  reason: string;
  httpStatus?: number;
}>;

function reportRefresh(failure: RefreshFailure) {
  process.stderr.write(`${JSON.stringify({ event: "protected-gmail-refresh", ...failure })}\n`);
}

/** A plain reason built only from fixed refresh codes, never from provider text. */
export function ownerGmailRefreshFailureMessage({ outcome, reason, httpStatus }: RefreshFailure) {
  if (reason === "none") {
    return "Gmail has no saved Google sign-in to renew. Reconnect Gmail in Alcove Settings.";
  }
  const detail = httpStatus === undefined ? reason : `${reason}, HTTP ${httpStatus}`;
  return outcome === "reauthorization_required"
    ? `Google would not renew the Gmail sign-in (${detail}). Reconnect Gmail in Alcove Settings.`
    : `Google could not renew the Gmail sign-in right now (${detail}). Try again.`;
}

type GmailReadRecord = ReturnType<
  ReturnType<ReturnType<typeof createGmailSearchDiagnostics>>["finish"]
>;
const reconnect = "Reconnect Gmail in Alcove Settings.";

/** A plain reason built only from fixed provider codes, never from mail or provider text. */
function ownerGmailReadFailure(outcome: string | undefined, record: GmailReadRecord) {
  const refusal = (gmailReadFailure: string, message: string) =>
    Object.assign(connectorReadFailure("read-failed", message), { gmailReadFailure });
  if (outcome === "disconnected") {
    return refusal("gmail-connection-unavailable", `Gmail is not connected. ${reconnect}`);
  }
  if (outcome === "reauthorization-required") {
    return refusal(
      "gmail-reauthorization-required",
      `Google did not renew the Gmail sign-in. ${reconnect}`,
    );
  }
  if (record.timeout === "provider") {
    return refusal("gmail-read-timeout", "Gmail did not answer within the time limit. Try again.");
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
    return refusal(
      `gmail-read-http-${status}`,
      `Gmail refused the inbox read with HTTP ${status}${reason}.${next}`,
    );
  }
  const parse = record.responseParse;
  if (parse === "authorization-lost" || parse.startsWith("authority-")) {
    return refusal(
      `gmail-read-${parse}`,
      "Alcove could not confirm access to Gmail for this read. Try again.",
    );
  }
  if (parse !== "not-observed" && parse !== "approval" && parse !== "result") {
    return refusal(
      `gmail-read-${parse}`,
      "Gmail answered with a response that could not be read. Try again.",
    );
  }
  return refusal(
    `gmail-read-${record.providerTransport ?? record.providerStage ?? "not-confirmed"}`,
    `The Gmail inbox read stopped at ${record.providerStage ?? record.stage}. Try again.`,
  );
}

type OwnerGmailPreparePhase = "admission" | "revalidate" | "grant" | "pin";

/** A fixed reason for a Gmail read that stopped before reaching Google. */
export function ownerGmailPrepareFailureMessage(phase: OwnerGmailPreparePhase): string {
  return phase === "revalidate"
    ? "Alcove could not confirm this request may still read Gmail. Try again."
    : `Alcove could not open the saved Gmail sign-in (${phase}). Try again, or reconnect Gmail in Alcove Settings if it keeps failing.`;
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
  const refreshOffline = createGmailGoogleOfflineRefresh({
    clientId: operator.clientId,
    clientSecret: operator.clientSecret,
    fetchImpl: fetch,
  });
  // Custody hides refresh errors behind a fixed message; keep the last fixed reason for the reader.
  let lastRefreshFailure: { at: number; failure: RefreshFailure } | undefined;
  const refreshFailed = (failure: RefreshFailure) => {
    reportRefresh(failure);
    lastRefreshFailure = { at: Date.now(), failure };
  };
  const custody = createGmailCredentialCustody({
    store,
    enrollment: operator.enrollOnFirstSignIn
      ? { expectedGoogleAddress: operator.expectedGoogleAddress }
      : undefined,
    verifyGoogleAccount: google.verifyGoogleAccount,
    async refresh({ connection: bound, version, signal }) {
      const refreshToken = store.refreshToken(bound, version);
      if (!refreshToken) {
        refreshFailed({ outcome: "reauthorization_required", phase: "material", reason: "none" });
        return null;
      }
      const result = await refreshOffline({ refreshToken, signal });
      if (result.outcome !== "refreshed") {
        refreshFailed(result);
        if (result.outcome === "unavailable") {
          // A temporary failure keeps the grant; only Google's rejection needs a new sign-in.
          throw new Error("Gmail access could not be refreshed.");
        }
        return null;
      }
      return {
        credential: result.credential,
        ...(result.rotatedRefreshToken ? { refreshToken: result.rotatedRefreshToken } : {}),
      };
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
  async function prepare(
    authority: Authority & { runId: string },
    enter: (phase: OwnerGmailPreparePhase) => void,
  ) {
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
    enter("revalidate");
    await login.revalidate();
    enter("grant");
    const startedAt = Date.now();
    const refreshFailure = () => {
      const last = lastRefreshFailure;
      return last && last.at >= startedAt
        ? Object.assign(
            connectorReadFailure("refresh-failed", ownerGmailRefreshFailureMessage(last.failure)),
            {
              gmailHttpStatus: last.failure.httpStatus,
              gmailReadFailure:
                last.failure.outcome === "reauthorization_required"
                  ? "gmail-reauthorization-required"
                  : last.failure.httpStatus === undefined
                    ? "gmail-refresh-failed"
                    : `gmail-refresh-http-${last.failure.httpStatus}`,
            },
          )
        : undefined;
    };
    let version: string | undefined;
    try {
      version = await custody.currentGrant(login);
    } catch (error) {
      throw refreshFailure() ?? error;
    }
    if (!version) {
      const failure = refreshFailure();
      if (failure) {
        throw failure;
      }
      return undefined;
    }
    // Only offline grants record this operator's OAuth client, so only they are credited.
    if (!store.refreshToken(connection, version)) {
      return undefined;
    }
    enter("pin");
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
      async read(
        toolSignal?: AbortSignal,
        selection?: string | { query?: string; pageToken?: string },
        recordProof?: (proof: GmailReadProof) => void,
      ) {
        const threadId = typeof selection === "string" ? selection : undefined;
        const page = typeof selection === "object" ? selection : undefined;
        const signal = AbortSignal.any([
          login.signal,
          ...(toolSignal ? [toolSignal] : []),
          AbortSignal.timeout(60_000),
        ]);
        let released: string | undefined;
        let proof: GmailReadProof | undefined;
        const binding = { ...connection, sessionHash: login.sessionHash, runId };
        const diagnostic = diagnoseMainRead(runId);
        const read = prepareGmailForegroundRead({
          custody,
          diagnostics: diagnostic.progress,
          pinnedVersion: version,
          action: {
            binding,
            request:
              threadId !== undefined
                ? { tool: "get_thread", threadId }
                : {
                    tool: "search_threads",
                    query: page?.query ?? mainInboxQuery,
                    pageToken: page?.pageToken,
                    pageSize: mainInboxPreviewLimit,
                    view: "THREAD_VIEW_SUMMARY",
                  },
            signal,
          },
          assertCurrent: login.assertCurrent,
          revalidate: login.revalidate,
          releasePrivateResult(result) {
            diagnostic.progress.stage("preview-projection");
            if (threadId !== undefined) {
              released = serializeGmailThread(result);
              proof = { kind: "read", threadId };
            } else {
              const inbox = serializeGmailInbox(result, mainInboxPreviewLimit);
              released = inbox.text;
              proof = inbox.proof;
            }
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
          throw ownerGmailReadFailure(outcome, record);
        }
        diagnostic.finish("result");
        signal.throwIfAborted();
        assertCurrent();
        if (proof) {
          recordProof?.(proof);
        }
        return released;
      },
    };
  }
  return {
    available,
    canSearch: (profileId: string) => !disconnecting && available(profileId),
    search,
    connectionId: connection.connectionId,
    async prepareMainInboxRead(authority: Omit<Authority, "expiresAt"> & { runId: string }) {
      let phase: OwnerGmailPreparePhase = "admission";
      try {
        return await prepare(
          { ...authority, expiresAt: Date.now() + protectedConnectorGrantTimeoutMs },
          (next) => {
            phase = next;
          },
        );
      } catch (error) {
        authority.signal.throwIfAborted();
        if (connectorReadFailureStage(error) !== "unclassified") {
          throw error;
        }
        // Custody and storage errors are fixed host strings; no mail or provider text reaches here.
        process.stderr.write(
          `${JSON.stringify({
            event: "protected-gmail-prepare-failed",
            phase,
            error: error instanceof Error ? error.name : typeof error,
            reason: error instanceof Error ? error.message.slice(0, 160) : "none",
          })}\n`,
        );
        throw Object.assign(
          connectorReadFailure("credential-unavailable", ownerGmailPrepareFailureMessage(phase)),
          { gmailReadFailure: `gmail-prepare-${phase}` },
        );
      }
    },
    // Candidate proof lanes borrow the owner's live grant for one read; see README.
    async delegateAccess(signal: AbortSignal) {
      let grant: Awaited<ReturnType<typeof custody.readAccessGrant>>;
      if (!disconnecting && available(operator.profileId)) {
        const login = admit({
          profileId: operator.profileId,
          sessionHash: "candidate-proof-lane",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          expiresAt: Date.now() + 30_000,
          assertCurrent() {
            if (disconnecting) {
              throw unavailable();
            }
          },
          revalidate: async () => undefined,
        });
        grant = await custody.readAccessGrant(login).catch(() => undefined);
      }
      const status = grant ? "granted" : "unavailable";
      process.stderr.write(
        `${JSON.stringify({ event: "protected-gmail-delegation", profile: "candidate-lane", status })}\n`,
      );
      return grant ? { status, ...grant } : { status };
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
