import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";

const operator = { clientId: "synthetic-client", redirectUri: "https://alcove.example/gmail" };
const scope = "openid email https://www.googleapis.com/auth/gmail.messages.readonly";
const code = "synthetic-code";
const accessToken = "synthetic-token";
const idToken = "synthetic-id-token";
const grant = () => ({ accessToken, scope, idToken, expiresAt: Date.now() + 60_000 });
const unavailable = { message: "Gmail sign-in is no longer available. Start again." };
type Options = Parameters<typeof createGmailOAuthAdmission>[0];

function fixture(overrides: Partial<Pick<Options, "exchange" | "acceptCredential">> = {}) {
  const session = new AbortController();
  const authority = {
    profileId: "member",
    sessionHash: "session",
    signal: session.signal,
    assertCurrent() {},
    async revalidate() {},
  };
  const exchanges: Parameters<Options["exchange"]>[0][] = [];
  const custody: Parameters<Options["acceptCredential"]>[0][] = [];
  const admission = createGmailOAuthAdmission({
    operator: { ...operator },
    exchange: async (request) => {
      exchanges.push(request);
      return overrides.exchange ? overrides.exchange(request) : grant();
    },
    acceptCredential: async (request) => {
      custody.push(request);
      await overrides.acceptCredential?.(request);
    },
  });
  async function begin() {
    const { authorizationUrl, expiresAt } = await admission.start(authority);
    const url = new URL(authorizationUrl);
    const state = url.searchParams.get("state");
    assert.ok(state);
    return { url, expiresAt, callback: { state, code } };
  }
  return { admission, authority, session, exchanges, custody, begin };
}

test("binds the fixed read scope, redirect, PKCE verifier and member to one sign-in", async (t) => {
  const { admission, authority, begin, exchanges, custody } = fixture();
  t.after(admission.close);
  const { url, callback } = await begin();
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: operator.clientId,
    redirect_uri: operator.redirectUri,
    scope,
    response_type: "code",
    access_type: "online",
    state: callback.state,
    nonce: url.searchParams.get("nonce"),
    code_challenge: url.searchParams.get("code_challenge"),
    code_challenge_method: "S256",
  });
  await assert.rejects(
    admission.complete({ ...authority, profileId: "other-member" }, callback),
    unavailable,
  );
  await assert.rejects(
    admission.complete({ ...authority, sessionHash: "other-session" }, callback),
    unavailable,
  );
  assert.throws(
    () => admission.cancel({ ...authority, sessionHash: "other-session" }, callback.state),
    unavailable,
  );
  assert.equal(exchanges.length, 0);
  assert.equal(await admission.complete(authority, callback), undefined);
  assert.equal(exchanges.length, 1);
  const [exchange] = exchanges;
  assert.ok(exchange);
  assert.equal(exchange.tokenEndpoint, "https://oauth2.googleapis.com/token");
  assert.equal(exchange.redirectUri, operator.redirectUri);
  assert.equal(exchange.clientId, operator.clientId);
  assert.equal(exchange.code, code);
  assert.equal(
    url.searchParams.get("code_challenge"),
    createHash("sha256").update(exchange.codeVerifier).digest("base64url"),
  );
  assert.ok(!url.href.includes(exchange.codeVerifier));
  const [accepted] = custody;
  assert.ok(accepted);
  assert.deepEqual(accepted.owner, { profileId: "member", sessionHash: "session" });
  assert.equal(accepted.credential.accessToken, accessToken);
  assert.ok(accepted.signInProof.nonce);
  assert.notEqual(accepted.signInProof.nonce, callback.state);
  assert.deepEqual(accepted.signInProof, { idToken, nonce: url.searchParams.get("nonce") });
});

test("claims the callback before awaiting authority and never exchanges it again", async (t) => {
  const { admission, authority, begin, exchanges, custody } = fixture();
  t.after(admission.close);
  const { callback } = await begin();
  const gate = Promise.withResolvers<void>();
  const first = admission.complete({ ...authority, revalidate: () => gate.promise }, callback);
  await assert.rejects(admission.complete(authority, callback), unavailable);
  assert.equal(exchanges.length, 0);
  gate.resolve();
  await first;
  await assert.rejects(admission.complete(authority, callback), unavailable);
  assert.equal(exchanges.length, 1);
  assert.equal(custody.length, 1);
});

test("canceled, expired, denied, closed and disconnected attempts cannot exchange", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { admission, authority, session, begin, exchanges } = fixture();
  t.after(admission.close);
  const canceled = await begin();
  admission.cancel(authority, canceled.callback.state);
  await assert.rejects(admission.complete(authority, canceled.callback), unavailable);
  const expired = await begin();
  assert.equal(expired.expiresAt, Date.now() + 300_000);
  t.mock.timers.setTime(expired.expiresAt);
  await assert.rejects(admission.complete(authority, expired.callback), unavailable);
  const denied = await begin();
  await assert.rejects(
    admission.complete(authority, { ...denied.callback, code: null }),
    /Google did not return a valid sign-in code/,
  );
  await assert.rejects(admission.complete(authority, denied.callback), unavailable);
  const disconnected = await begin();
  session.abort();
  await assert.rejects(admission.complete(authority, disconnected.callback), unavailable);
  admission.close();
  await assert.rejects(
    admission.start({ ...authority, signal: new AbortController().signal }),
    unavailable,
  );
  assert.equal(exchanges.length, 0);
});

test("cancellation during exchange signals the transport and blocks late custody", async (t) => {
  const pending = Promise.withResolvers<ReturnType<typeof grant>>();
  const entered = Promise.withResolvers<AbortSignal>();
  const { admission, authority, begin, custody } = fixture({
    exchange: ({ signal }) => {
      entered.resolve(signal);
      return pending.promise;
    },
  });
  t.after(admission.close);
  const { callback } = await begin();
  const completion = admission.complete(authority, callback);
  const signal = await entered.promise;
  admission.cancel(authority, callback.state);
  assert.equal(signal.aborted, true);
  pending.resolve(grant());
  await assert.rejects(completion, unavailable);
  assert.equal(custody.length, 0);
});

test("revalidates member admission after exchange and before custody", async (t) => {
  let allowed = true;
  const { admission, authority, begin, custody } = fixture({
    exchange: async () => {
      allowed = false;
      return grant();
    },
  });
  t.after(admission.close);
  const { callback } = await begin();
  await assert.rejects(
    admission.complete(
      {
        ...authority,
        async revalidate() {
          if (!allowed) {
            throw new Error("synthetic private authority detail");
          }
        },
      },
      callback,
    ),
    { message: "Gmail sign-in could not finish. Start again." },
  );
  assert.equal(custody.length, 0);
});

test("rejects broader grants and does not expose provider or custody secrets", async (t) => {
  const output = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    t.mock.method(console, level, () => {}),
  );
  let mode = "broader";
  const { admission, authority, begin, custody } = fixture({
    exchange: async ({ code: callbackCode, codeVerifier }) => {
      if (mode === "exchange-error") {
        throw new Error(`${callbackCode} ${codeVerifier}`);
      }
      return mode === "broader" ? { ...grant(), scope: `${scope} other-scope` } : grant();
    },
    acceptCredential: async ({ credential }) => {
      throw new Error(credential.accessToken);
    },
  });
  t.after(admission.close);
  for (mode of ["broader", "exchange-error", "custody-error"]) {
    const { callback } = await begin();
    await assert.rejects(admission.complete(authority, callback), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Gmail sign-in could not finish. Start again.");
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.equal(custody.length, 1);
  for (const log of output) {
    assert.equal(log.mock.callCount(), 0);
  }
});
