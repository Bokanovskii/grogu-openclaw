import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import { openTestGmailCredentialStore } from "./gmail-credential-store.test-support.js";
import { createGmailGoogleOAuth, createGmailGoogleOfflineConsent } from "./gmail-google-oauth.js";
import { createGmailOAuthAdmission } from "./gmail-oauth-admission.js";

const client = {
  clientId: "synthetic-client",
  clientSecret: "synthetic-secret",
  redirectUri: "https://alcove.example/gmail",
};
const accessToken = "synthetic-bearer";
const hash = "j8WpnvJLYolfMmeMwJZl7Q";
const code = "synthetic-code";
const gmail = "https://www.googleapis.com/auth/gmail.messages.readonly";
const emailAlias = "https://www.googleapis.com/auth/userinfo.email";
const subject = "synthetic-subject";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "synthetic-key" };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
type Store = Parameters<typeof createGmailCredentialCustody>[0]["store"];
type State = Parameters<Store["compareAndSet"]>[0]["state"];

type ProviderOptions = {
  claims?: Record<string, unknown>;
  token?: Record<string, unknown>;
  status?: number;
  signatureInvalid?: boolean;
  beforeExchangeResponse?: (abort: () => void) => void;
  beforeKeysResponse?: (abort: () => void) => void | Promise<void>;
};

function fakeGoogle(clientId: string, options: ProviderOptions, abort: () => void) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let nonce: string | null = null;
  const fetchImpl: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    if (url === "https://www.googleapis.com/oauth2/v3/certs") {
      await options.beforeKeysResponse?.(abort);
      return Response.json({ keys: [jwk] });
    }
    assert.equal(url, "https://oauth2.googleapis.com/token");
    options.beforeExchangeResponse?.(abort);
    const claims = {
      iss: "https://accounts.google.com",
      aud: clientId,
      exp: Math.floor(Date.now() / 1000) + 60,
      sub: subject,
      nonce,
      at_hash: hash,
      ...options.claims,
    };
    const input = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode(claims)}`;
    const signature = options.signatureInvalid
      ? Buffer.from("not-a-signature")
      : sign("RSA-SHA256", Buffer.from(input), privateKey);
    return Response.json(
      {
        access_token: accessToken,
        expires_in: 60,
        scope: `${gmail} ${emailAlias} openid`,
        token_type: "Bearer",
        id_token: `${input}.${signature.toString("base64url")}`,
        ...options.token,
      },
      { status: options.status },
    );
  };
  return {
    requests,
    fetchImpl,
    trackAuthorization(url: URL) {
      nonce = url.searchParams.get("nonce");
      const state = url.searchParams.get("state");
      assert.ok(state);
      return { state, code };
    },
  };
}

async function fixture(
  t: TestContext,
  options: ProviderOptions & {
    persisted?: { store: Store; slot: Parameters<Store["read"]>[0]; sessionHash: string };
  } = {},
) {
  const session = new AbortController();
  const authority = {
    profileId: options.persisted?.slot.profileId ?? "synthetic-member",
    sessionHash: options.persisted?.sessionHash ?? "synthetic-session",
    signal: session.signal,
    assertCurrent: () => undefined,
    revalidate: async () => {},
  };
  const connection = {
    profileId: authority.profileId,
    connectionId: options.persisted?.slot.connectionId ?? "gmail",
    googleAccountId: subject,
  };
  const abort = () => session.abort(new Error("synthetic private session detail"));
  const writes: State[] = [];
  const google = fakeGoogle(client.clientId, options, abort);
  const provider = createGmailGoogleOAuth({ ...client, fetchImpl: google.fetchImpl });
  const custody = createGmailCredentialCustody({
    ...provider,
    refresh: async () => null,
    revoke: async () => assert.fail("Unexpected revocation"),
    execute: async () => assert.fail("Unexpected Gmail read"),
    store: options.persisted?.store ?? {
      read: async () => undefined,
      assertCurrent: () => undefined,
      assertGrantRetired: () => assert.fail("Unexpected retirement"),
      compareAndSet: async (input) => {
        input.assertCurrent();
        writes.push(input.state);
        return "synthetic-version";
      },
    },
  });
  const admission = createGmailOAuthAdmission({
    operator: client,
    exchange: provider.exchange,
    acceptCredential: await custody.prepareSignIn({ ...authority, connection }),
  });
  t.after(admission.close);
  const url = new URL((await admission.start(authority)).authorizationUrl);
  const callback = google.trackAuthorization(url);
  return {
    url,
    requests: google.requests,
    writes,
    authority,
    callback,
    admission,
    disconnect: () => custody.disconnect({ ...authority, connection }),
    complete: () => admission.complete(authority, callback),
  };
}

test("the signed Google subject and exact bearer reach custody without identity proof in the write", async (t) => {
  const f = await fixture(t);
  assert.equal(f.url.searchParams.get("access_type"), "online");
  assert.equal(f.url.searchParams.has("prompt"), false);
  await f.complete();
  assert.equal(f.writes.length, 1);
  const write = f.writes[0];
  assert.ok(write?.credential && write.credential.expiresAt > Date.now());
  assert.deepEqual(write, {
    googleAccountId: subject,
    credential: { accessToken, expiresAt: write.credential.expiresAt },
  });
  assert.deepEqual(
    f.requests.map(({ url }) => url),
    ["https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v3/certs"],
  );
  const init = f.requests[0]?.init;
  assert.ok(init);
  assert.equal(init.redirect, "error");
  assert.equal(init.method, "POST");
  assert.ok(init.body instanceof URLSearchParams);
  const verifier = init.body.get("code_verifier");
  assert.ok(verifier);
  assert.deepEqual(Object.fromEntries(init.body), {
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: client.redirectUri,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
  });
  assert.equal(
    f.url.searchParams.get("code_challenge"),
    createHash("sha256").update(verifier).digest("base64url"),
  );
  await assert.rejects(f.complete(), /Gmail sign-in is no longer available/);
  assert.equal(f.requests.length, 2);
});

const refreshToken = "synthetic-offline-refresh";
const offlineClient = { ...client, clientId: "synthetic.apps.googleusercontent.com" };

async function offlineFixture(t: TestContext) {
  const db = await openTestGmailCredentialStore(t);
  const { profileId } = await db.add("synthetic-offline-owner");
  const slot = { profileId, connectionId: "owner-gmail" };
  const owner = { profileId, googleAccountId: subject, clientId: offlineClient.clientId };
  let continuity = true;
  const assertContinuity = () => {
    if (!continuity) {
      throw new Error(refreshToken);
    }
    return undefined;
  };
  await db.stop();
  await db.start({ owner, assertContinuity });
  return {
    db,
    slot,
    loseContinuity() {
      continuity = false;
    },
    make(caseContext: TestContext, options: ProviderOptions = {}) {
      const session = new AbortController();
      const authority = {
        profileId,
        sessionHash: "synthetic-offline-login",
        signal: session.signal,
        assertCurrent: () => undefined,
        revalidate: async () => {},
      };
      const google = fakeGoogle(
        offlineClient.clientId,
        { ...options, token: { refresh_token: refreshToken, ...options.token } },
        () => session.abort(new Error(refreshToken)),
      );
      const flow = createGmailGoogleOfflineConsent({
        ...offlineClient,
        owner,
        fetchImpl: google.fetchImpl,
        store: db.store,
        assertContinuity,
      });
      caseContext.after(flow.close);
      return {
        authority,
        flow,
        requests: google.requests,
        async start() {
          const url = new URL((await flow.start(authority)).authorizationUrl);
          const callback = google.trackAuthorization(url);
          return { url, callback, complete: () => flow.complete(authority, callback) };
        },
      };
    },
  };
}

test("explicit offline consent accepts only the owner login, bound token and exact Google grant", async (t) => {
  const f = await offlineFixture(t);
  for (const [name, options] of Object.entries({
    "no account proof": { token: { id_token: undefined } },
    "another account": { claims: { sub: "wrong-subject" } },
    "another client": { claims: { aud: "wrong-client" } },
    "wrong nonce": { claims: { nonce: "wrong-nonce" } },
    "another bearer": { token: { access_token: "another-bearer" } },
    "missing scopes": { token: { scope: gmail } },
    "broader scopes": { token: { scope: `${gmail} openid email profile` } },
    "ambiguous aliases": { token: { scope: `${gmail} openid email ${emailAlias}` } },
    "missing access token": { token: { access_token: undefined } },
    "missing refresh token": { token: { refresh_token: undefined } },
    "extra token": { token: { extra_token: "other-token" } },
    "time-limited refresh token": { token: { refresh_token_expires_in: 60 } },
    invalid_grant: {
      status: 400,
      token: { error: "invalid_grant", error_description: refreshToken },
    },
    consent_required: { token: { error: "consent_required", error_description: refreshToken } },
  })) {
    await t.test(name, async (caseContext) => {
      const attempt = f.make(caseContext, options);
      const { complete } = await attempt.start();
      await assert.rejects(complete(), {
        message: "Gmail sign-in could not finish. Start again.",
      });
      const requestCount = attempt.requests.length;
      assert.ok(requestCount === 1 || requestCount === 2);
      await assert.rejects(complete(), /Gmail sign-in is no longer available/);
      assert.equal(attempt.requests.length, requestCount);
      assert.equal(await f.db.store.read(f.slot), undefined);
    });
  }

  const attempt = f.make(t);
  await assert.rejects(
    attempt.flow.start({ ...attempt.authority, profileId: "another-member" }),
    /Gmail offline consent is no longer available/,
  );
  const { url, callback, complete } = await attempt.start();
  assert.equal(`${url.origin}${url.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("client_id"), offlineClient.clientId);
  assert.equal(url.searchParams.get("redirect_uri"), offlineClient.redirectUri);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("include_granted_scopes"), "false");
  assert.equal(url.searchParams.get("scope"), `openid email ${gmail}`);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(url.searchParams.get("nonce"));
  assert.ok(!url.href.includes(refreshToken));
  assert.ok(!url.href.includes(offlineClient.clientSecret));
  await assert.rejects(
    attempt.flow.complete({ ...attempt.authority, sessionHash: "wrong-login" }, callback),
    /Gmail sign-in is no longer available/,
  );
  assert.equal(attempt.requests.length, 0);
  assert.equal(await complete(), undefined);
  assert.deepEqual(
    attempt.requests.map((request) => [request.url, request.init?.redirect]),
    [
      ["https://oauth2.googleapis.com/token", "error"],
      ["https://www.googleapis.com/oauth2/v3/certs", "error"],
    ],
  );
  const body = attempt.requests[0]?.init?.body;
  assert.ok(body instanceof URLSearchParams);
  const verifier = body.get("code_verifier");
  assert.ok(verifier);
  assert.equal(
    url.searchParams.get("code_challenge"),
    createHash("sha256").update(verifier).digest("base64url"),
  );
  assert.deepEqual(Object.fromEntries(body), {
    client_id: offlineClient.clientId,
    client_secret: offlineClient.clientSecret,
    redirect_uri: offlineClient.redirectUri,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
  });
  await assert.rejects(f.db.store.read(f.slot), /Protected Gmail credential record is invalid/);
  for (const filename of [f.db.database, `${f.db.database}-wal`, f.db.authorityPath]) {
    const bytes = await readFile(filename);
    assert.ok(!bytes.includes(Buffer.from(refreshToken)));
    assert.ok(!bytes.includes(Buffer.from(accessToken)));
  }
  await assert.rejects(
    attempt.flow.start(attempt.authority),
    /Gmail offline consent is no longer available/,
  );
});

test("offline consent cannot complete after login, continuity, witness or slot retirement", async (t) => {
  await t.test("login abort and concurrent disconnect", async (cases) => {
    const f = await offlineFixture(cases);
    const aborted = f.make(cases, { beforeKeysResponse: (abort) => abort() });
    await assert.rejects(
      (await aborted.start()).complete(),
      /Gmail sign-in is no longer available/,
    );
    assert.ok(aborted.requests.at(-1)?.init?.signal?.aborted);
    assert.equal(await f.db.store.read(f.slot), undefined);

    const online = await fixture(cases, {
      persisted: { store: f.db.store, slot: f.slot, sessionHash: "synthetic-offline-login" },
    });
    const attempt = f.make(cases, {
      beforeKeysResponse: async () => {
        assert.deepEqual(await online.disconnect(), {
          kind: "disconnected",
          providerRevocation: "not-attempted",
        });
      },
    });
    const { complete } = await attempt.start();
    await assert.rejects(complete(), /Gmail sign-in could not finish/);
    assert.equal((await f.db.store.read(f.slot))?.credential, null);
    await assert.rejects(complete(), /Gmail sign-in is no longer available/);
    await assert.rejects(attempt.start(), /Gmail offline consent is no longer available/);
    assert.equal(attempt.requests.length, 2);
  });

  for (const lose of ["witness", "continuity"] as const) {
    await t.test(`lost ${lose}`, async (cases) => {
      const f = await offlineFixture(cases);
      const attempt = f.make(cases, {
        beforeKeysResponse: () =>
          lose === "witness" ? unlink(f.db.authorityPath) : f.loseContinuity(),
      });
      const { complete } = await attempt.start();
      await assert.rejects(complete(), {
        message: "Gmail sign-in could not finish. Start again.",
      });
      await assert.rejects(attempt.start(), /Gmail offline consent is no longer available/);
      assert.equal(attempt.requests.length, 2);
    });
  }
});
test("Google sign-in refuses grants that lack signed, exact account and token binding", async (t) => {
  for (const [name, options] of Object.entries({
    "bad signature": { signatureInvalid: true },
    "missing subject": { claims: { sub: undefined, email: "subject@example.test" } },
    "wrong subject": { claims: { sub: "wrong-subject", email: "subject@example.test" } },
    "wrong issuer": { claims: { iss: "https://issuer.example" } },
    "wrong audience": { claims: { aud: "another-client" } },
    "wrong presenter": { claims: { azp: "another-client" } },
    "expired ID token": { claims: { exp: 1 } },
    "wrong nonce": { claims: { nonce: "another-attempt" } },
    "missing bearer hash": { claims: { at_hash: undefined } },
    "malformed bearer hash": { claims: { at_hash: "not a hash" } },
    "different bearer": { token: { access_token: "another-bearer" } },
    "missing ID token": { token: { id_token: undefined } },
    "unexpected refresh token": { token: { refresh_token: "synthetic-refresh" } },
    "missing identity scopes": { token: { scope: gmail } },
    "extra scope": { token: { scope: `openid email ${gmail} profile` } },
    "broader Gmail scope": {
      token: { scope: "openid email https://www.googleapis.com/auth/gmail.readonly" },
    },
  })) {
    await t.test(name, async (caseContext) => {
      const f = await fixture(caseContext, options);
      await assert.rejects(f.complete(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Gmail sign-in could not finish. Start again.");
        assert.equal(error.cause, undefined);
        return true;
      });
      assert.deepEqual(f.writes, []);
    });
  }
});

test("late provider replies cannot write after Gmail session revocation", async (t) => {
  for (const stage of ["beforeExchangeResponse", "beforeKeysResponse"] as const) {
    await t.test(stage, async (caseContext) => {
      const f = await fixture(caseContext, { [stage]: (abort: () => void) => abort() });
      await assert.rejects(f.complete(), /Gmail sign-in is no longer available/);
      assert.deepEqual(f.writes, []);
      assert.ok(f.requests.at(-1)?.init?.signal?.aborted);
    });
  }
});

test("the protected Gmail callback only commits the current signed account to encrypted custody", async (t) => {
  const { store, add, database } = await openTestGmailCredentialStore(t);
  const slot = await add("synthetic-member-one");
  const other = await add("synthetic-member-two");
  const persisted = { store, slot, sessionHash: "synthetic-login-one" };
  const unavailable = { message: "Gmail sign-in is no longer available. Start again." };
  const failed = { message: "Gmail sign-in could not finish. Start again." };

  const wrongAccount = await fixture(t, { persisted, claims: { sub: "wrong-subject" } });
  const { admission, authority, callback } = wrongAccount;
  await assert.rejects(
    admission.complete({ ...authority, profileId: other.profileId }, callback),
    unavailable,
  );
  await assert.rejects(
    admission.complete({ ...authority, sessionHash: "another-login" }, callback),
    unavailable,
  );
  await assert.rejects(
    admission.complete(authority, { ...callback, state: "another-state" }),
    unavailable,
  );
  assert.equal(wrongAccount.requests.length, 0);
  await assert.rejects(wrongAccount.complete(), failed);
  assert.equal(wrongAccount.requests.length, 2);
  assert.equal(await store.read(slot), undefined);

  const loggedOut = await fixture(t, { persisted, beforeKeysResponse: (logout) => logout() });
  await assert.rejects(loggedOut.complete(), unavailable);
  assert.equal(loggedOut.requests.length, 2);
  assert.equal(await store.read(slot), undefined);

  const keysRequested = Promise.withResolvers<void>();
  const keysReleased = Promise.withResolvers<void>();
  const nextLogin = { ...persisted, sessionHash: "synthetic-login-two" };
  const old = await fixture(t, {
    persisted: nextLogin,
    beforeKeysResponse: () => {
      keysRequested.resolve();
      return keysReleased.promise;
    },
  });
  const pending = assert.rejects(old.complete(), failed);
  try {
    await Promise.race([
      keysRequested.promise,
      pending.then(() => assert.fail("Callback stopped before requesting signing keys")),
    ]);
    await assert.rejects(old.complete(), unavailable);
    assert.deepEqual(await old.disconnect(), {
      kind: "disconnected",
      providerRevocation: "not-attempted",
    });
  } finally {
    keysReleased.resolve();
    await pending;
  }
  const retired = await store.read(slot);
  assert.ok(retired?.credential === null);

  const current = await fixture(t, { persisted: nextLogin });
  await assert.rejects(current.admission.complete(current.authority, old.callback), unavailable);
  assert.equal(current.requests.length, 0);
  assert.equal(await current.complete(), undefined);
  await assert.rejects(current.complete(), unavailable);
  const stored = await store.read(slot);
  assert.ok(stored?.credential);
  assert.notEqual(stored.version, retired.version);
  assert.ok(stored.credential.expiresAt > Date.now());
  assert.deepEqual(stored, {
    googleAccountId: subject,
    credential: { accessToken, expiresAt: stored.credential.expiresAt },
    version: stored.version,
  });
  assert.equal(await store.read(other), undefined);

  const native = new DatabaseSync(database, { readOnly: true });
  try {
    const records = native
      .prepare(
        "SELECT scope_kind, scope_id, value FROM secret_store_entries WHERE name LIKE 'gmail-connection:%'",
      )
      .all();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.scope_kind, "identity");
    assert.equal(records[0]?.scope_id, slot.profileId);
    assert.match(String(records[0]?.value), /^OCSEAL1:/u);
  } finally {
    native.close();
  }
  const nonce = current.url.searchParams.get("nonce");
  const exchange = current.requests[0]?.init?.body;
  assert.ok(exchange instanceof URLSearchParams);
  const verifier = exchange.get("code_verifier");
  assert.ok(nonce && verifier);
  const secrets: readonly string[] = [accessToken, code, nonce, verifier];
  for (const filename of [database, `${database}-wal`]) {
    const bytes = await readFile(filename);
    for (const secret of secrets) {
      assert.equal(bytes.includes(Buffer.from(secret)), false);
    }
  }
});
