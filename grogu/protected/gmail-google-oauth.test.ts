import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import { createGmailGoogleOAuth } from "./gmail-google-oauth.js";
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

async function fixture(
  t: TestContext,
  options: {
    claims?: Record<string, unknown>;
    token?: Record<string, unknown>;
    signatureInvalid?: boolean;
    beforeExchangeResponse?: (abort: () => void) => void;
    beforeKeysResponse?: (abort: () => void) => void;
  } = {},
) {
  const session = new AbortController();
  const authority = {
    profileId: "synthetic-member",
    sessionHash: "synthetic-session",
    signal: session.signal,
    assertCurrent: () => undefined,
    revalidate: async () => {},
  };
  const connection = {
    profileId: authority.profileId,
    connectionId: "gmail",
    googleAccountId: subject,
  };
  const abort = () => session.abort(new Error("synthetic private session detail"));
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const writes: State[] = [];
  let nonce: string | null = null;
  const provider = createGmailGoogleOAuth({
    ...client,
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      if (url === "https://www.googleapis.com/oauth2/v3/certs") {
        options.beforeKeysResponse?.(abort);
        return Response.json({ keys: [jwk] });
      }
      assert.equal(url, "https://oauth2.googleapis.com/token");
      options.beforeExchangeResponse?.(abort);
      const claims = {
        iss: "https://accounts.google.com",
        aud: client.clientId,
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
      return Response.json({
        access_token: accessToken,
        expires_in: 60,
        scope: `${gmail} ${emailAlias} openid`,
        token_type: "Bearer",
        id_token: `${input}.${signature.toString("base64url")}`,
        ...options.token,
      });
    },
  });
  const custody = createGmailCredentialCustody({
    ...provider,
    refresh: async () => null,
    revoke: async () => assert.fail("Unexpected revocation"),
    execute: async () => assert.fail("Unexpected Gmail read"),
    store: {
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
  nonce = url.searchParams.get("nonce");
  const state = url.searchParams.get("state");
  assert.ok(state);
  return {
    url,
    requests,
    writes,
    complete: () => admission.complete(authority, { state, code }),
  };
}

test("the signed Google subject and exact bearer reach custody without identity proof in the write", async (t) => {
  const f = await fixture(t);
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
