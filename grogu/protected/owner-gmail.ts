import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import {
  PROTECTED_OWNER_GMAIL_CALLBACK_PATH,
  type ProtectedOwnerGmailDisconnect,
  type ProtectedOwnerGmailSignIn,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import type { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import { createForegroundGmailSearch } from "./gmail-foreground-http.js";
import { prepareGmailForegroundRead, projectGmailSearchPreviews } from "./gmail-foreground-read.js";
import { createGmailGoogleOAuth } from "./gmail-google-oauth.js";
import { executeGmailMcpOperation } from "./gmail-mcp.js";
import { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";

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
type Operator = Readonly<{
  profileId: string;
  googleAccountId: string;
  clientId: string;
  clientSecret: string;
}>;

/** Read the fixed service-held credential file, not a Gateway or member credential. */
export async function readOwnerGmailOperator(storageKeyPath: string): Promise<Operator> {
  try {
    const handle = await open(
      path.join(path.dirname(storageKeyPath), "owner-gmail-oauth.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o7777) !== 0o600 ||
        info.size > 4096
      ) {
        throw unavailable();
      }
      const buffer = Buffer.alloc(4097);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== info.size) {
        throw unavailable();
      }
      const value: unknown = JSON.parse(buffer.toString("utf8", 0, bytesRead));
      if (
        !isRecord(value) ||
        Object.keys(value).length !== 4 ||
        typeof value.profileId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/u.test(value.profileId) ||
        typeof value.googleAccountId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,255}$/u.test(value.googleAccountId) ||
        typeof value.clientId !== "string" ||
        !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/u.test(value.clientId) ||
        typeof value.clientSecret !== "string" ||
        !/^[\x21-\x7e]{1,512}$/u.test(value.clientSecret)
      ) {
        throw unavailable();
      }
      const { profileId, googleAccountId, clientId, clientSecret } = value;
      return Object.freeze({ profileId, googleAccountId, clientId, clientSecret });
    } finally {
      await handle.close();
    }
  } catch {
    throw unavailable();
  }
}

function unavailable() {
  return new Error("Owner Gmail is unavailable. Try again or start sign-in again.");
}

export function createOwnerGmail({
  origin,
  operator,
  store,
}: {
  origin: string;
  operator: Operator;
  store: ReturnType<typeof createProtectedGmailCredentialStore>;
}) {
  if (origin !== "https://chat.bokanovski.com") {
    throw unavailable();
  }
  const redirectUri = `${origin}${PROTECTED_OWNER_GMAIL_CALLBACK_PATH}`;
  const google = createGmailGoogleOAuth({ ...operator, redirectUri });
  const custody = createGmailCredentialCustody({
    store,
    verifyGoogleAccount: google.verifyGoogleAccount,
    refresh: async () => null,
    revoke: google.revoke,
    execute: executeGmailMcpOperation,
  });
  const shutdown = new AbortController();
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
  // The stored online grant does not record its OAuth client. Only credit a grant
  // verified by this instance's configured client and Google account.
  let mainCredentialVersion: string | undefined;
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
      const version = mainCredentialVersion;
      if (!version || disconnecting || !available(authority.profileId)) {
        return undefined;
      }
      const login = admit({
        ...authority,
        assertCurrent() {
          authority.assertCurrent();
          if (disconnecting || mainCredentialVersion !== version) {
            throw unavailable();
          }
        },
      });
      await login.revalidate();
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
          const read = prepareGmailForegroundRead({
            custody,
            pinnedVersion: version,
            action: {
              binding: { ...connection, sessionHash: login.sessionHash, runId },
              request: {
                tool: "search_threads",
                query: mainInboxQuery,
                pageSize: mainInboxPreviewLimit,
              },
              signal,
            },
            assertCurrent: login.assertCurrent,
            revalidate: login.revalidate,
            presentApproval() {
              // Main has no owner-bound presenter for Google's one-time challenge.
              throw unavailable();
            },
            releasePrivateResult(result) {
              released = JSON.stringify({
                threads: projectGmailSearchPreviews(result, mainInboxPreviewLimit),
              });
              return undefined;
            },
          });
          if ((await read()) !== "completed" || released === undefined) {
            throw unavailable();
          }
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
        const acceptCredential = await custody.prepareSignIn(bound, {
          replaceConnected: false,
          onCommitted: (version) => {
            mainCredentialVersion = version;
          },
        });
        assertCurrent();
        const admission = createGmailOAuthAdmission({
          operator: { clientId: operator.clientId, redirectUri },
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
      mainCredentialVersion = undefined;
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
