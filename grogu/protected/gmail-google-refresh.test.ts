import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { createGmailGoogleOfflineRefresh } from "./gmail-google-oauth.js";

const TOKEN = "https://oauth2.googleapis.com/token";
const INFO = "https://oauth2.googleapis.com/tokeninfo";
const KEYS = "https://www.googleapis.com/oauth2/v3/certs";
const GMAIL = "https://www.googleapis.com/auth/gmail.messages.readonly";
const SCOPE = `openid email ${GMAIL}`;
const DENIED = "personal_read_reauthorization_required";
const bearer = "synthetic-bearer";
const clientSecret = "synthetic+secret&";
const grant = {
  profileId: "synthetic-owner",
  googleAccountId: "synthetic-subject",
  clientId: "synthetic.apps.googleusercontent.com",
  connectionId: "owner-gmail",
  version: "f31484ac-ed4a-4f62-b692-9426da02be68",
  refreshToken: "synthetic+refresh&",
} as const;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "synthetic-key" };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const expires = () => Math.floor(Date.now() / 1000) + 60;

function idToken(claims: Record<string, unknown> = {}, alg = "RS256") {
  const exp = expires();
  const input = `${encode({ alg, kid: jwk.kid })}.${encode({
    iss: "accounts.google.com",
    aud: grant.clientId,
    sub: grant.googleAccountId,
    exp,
    iat: exp - 60,
    at_hash: "j8WpnvJLYolfMmeMwJZl7Q",
    ...claims,
  })}`;
  const signature =
    alg === "RS256" ? sign("RSA-SHA256", Buffer.from(input), privateKey) : undefined;
  return `${input}.${signature?.toString("base64url") ?? ""}`;
}

type RefreshInput = Parameters<ReturnType<typeof createGmailGoogleOfflineRefresh>>[0];
type Material = Parameters<RefreshInput["acceptVerified"]>[0];
type Route = typeof TOKEN | typeof INFO | typeof KEYS;
type FixtureOptions = {
  token?: Record<string, unknown>;
  info?: Record<string, unknown>;
  responses?: Partial<Record<Route, (url: string, response: Response) => Response>>;
  clientSecret?: string;
};

function fixture(options: FixtureOptions = {}) {
  const revoked = new AbortController();
  const requests: { url: string; init?: RequestInit }[] = [];
  const released: Material[] = [];
  const tokenInfoExpiry = expires();
  const authority = {
    version: grant.version as string,
    continuity: true,
    accept: true,
  };
  const fetchImpl: typeof fetch = async (target, init) => {
    const url = String(target);
    requests.push({ url, init });
    const payloads = {
      [TOKEN]: {
        access_token: bearer,
        token_type: "Bearer",
        expires_in: 3600,
        scope: SCOPE,
        ...options.token,
      },
      [INFO]: {
        aud: grant.clientId,
        sub: grant.googleAccountId,
        scope: `${GMAIL} https://www.googleapis.com/auth/userinfo.email openid`,
        exp: String(tokenInfoExpiry),
        ...options.info,
      },
      [KEYS]: { keys: [jwk] },
    };
    if (url !== TOKEN && url !== INFO && url !== KEYS) {
      throw new Error("Unrecognized synthetic route.");
    }
    const response = Response.json(payloads[url]);
    Object.defineProperty(response, "url", { value: url, configurable: true });
    return options.responses?.[url]?.(url, response) ?? response;
  };
  const refresh = createGmailGoogleOfflineRefresh({
    owner: grant,
    clientSecret: options.clientSecret ?? clientSecret,
    fetchImpl,
  });
  const input: RefreshInput = {
    grant,
    revocationSignal: revoked.signal,
    isCurrent: (binding) => authority.version === binding.version,
    hasContinuity: () => authority.continuity,
    acceptVerified(material) {
      if (!authority.accept) {
        return false;
      }
      material.assertCurrent();
      released.push(material);
      return true;
    },
  };
  return {
    authority,
    requests,
    released,
    tokenInfoExpiry,
    revoke: () => revoked.abort(new Error(grant.refreshToken)),
    run: (overrides?: Partial<RefreshInput>) => refresh({ ...input, ...overrides }),
  };
}

test("refresh sends a bounded form, then proves the same bearer by fixed header-only POST", async () => {
  const f = fixture();
  assert.equal(await f.run(), "verified");
  assert.deepEqual(
    f.requests.map(({ url }) => url),
    [TOKEN, INFO],
  );
  const [exchange, introspection] = f.requests.map(({ init }) => init);
  for (const request of [exchange, introspection]) {
    assert.equal(request?.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
  }
  assert.ok(exchange?.body instanceof URLSearchParams);
  assert.deepEqual(Object.fromEntries(exchange.body), {
    grant_type: "refresh_token",
    client_id: grant.clientId,
    client_secret: clientSecret,
    refresh_token: grant.refreshToken,
  });
  assert.equal(introspection?.body, undefined);
  assert.deepEqual(
    [...new Headers(introspection?.headers).entries()],
    [
      ["authorization", `Bearer ${bearer}`],
      ["content-type", "application/x-www-form-urlencoded;charset=UTF-8"],
    ],
  );
  const { refreshToken: _refreshToken, ...binding } = grant;
  assert.equal(f.released.length, 1);
  assert.deepEqual(f.released[0]?.binding, binding);
  assert.deepEqual(f.released[0]?.credential, {
    accessToken: bearer,
    expiresAt: f.tokenInfoExpiry * 1000,
  });
  assert.equal(Object.hasOwn(f.released[0], "rotatedRefreshToken"), false);
  f.authority.version = "moved";
  assert.throws(f.released[0].assertCurrent, { message: DENIED });
});

test("rotation reaches only private custody after optional signed proof, with the shorter expiry", async () => {
  const before = Date.now();
  const rotated = "synthetic-rotated-token";
  const f = fixture({
    token: {
      refresh_token: rotated,
      expires_in: 20,
      id_token: idToken({ azp: grant.clientId }),
    },
    info: { exp: expires() },
  });
  assert.equal(await f.run(), "verified");
  assert.deepEqual(
    f.requests.map(({ url }) => url),
    [TOKEN, INFO, KEYS],
  );
  assert.equal(new Headers(f.requests[2]?.init?.headers).has("authorization"), false);
  const [material] = f.released;
  assert.ok(material);
  assert.equal(material.rotatedRefreshToken, rotated);
  assert.ok(material.credential.expiresAt >= before + 20_000);
  assert.ok(material.credential.expiresAt <= Date.now() + 20_000);
  assert.deepEqual(Object.keys(material).toSorted(), [
    "assertCurrent",
    "binding",
    "credential",
    "rotatedRefreshToken",
  ]);
});

test("wrong grants or missing independent live authority cannot reach Google", async (t) => {
  const structural = {
    owner: { profileId: "other-member" },
    slot: { connectionId: "another-slot" },
    client: { clientId: "another.apps.googleusercontent.com" },
    subject: { googleAccountId: "another-subject" },
    version: { version: "9ef9d5a5-65ac-4bdb-b8a4-c4388ebd99dc" },
    offline: { refreshToken: "" },
    "oversized refresh": { refreshToken: "x".repeat(4097) },
  };
  for (const [name, changed] of Object.entries(structural)) {
    await t.test(name, async () => {
      const f = fixture();
      const result = await f.run({
        // The fixed string also protects against untyped callers supplying a different slot.
        grant: Object.assign({}, grant, changed),
      });
      assert.equal(result, DENIED);
      assert.deepEqual(f.requests, []);
      assert.deepEqual(f.released, []);
    });
  }
  for (const name of ["continuity", "revocation", "oversized secret"] as const) {
    await t.test(name, async () => {
      const f = fixture({
        clientSecret: name === "oversized secret" ? "x".repeat(4097) : undefined,
      });
      if (name === "continuity") {
        f.authority.continuity = false;
      } else if (name === "revocation") {
        f.revoke();
      }
      assert.equal(await f.run(), DENIED);
      assert.deepEqual(f.requests, []);
      assert.deepEqual(f.released, []);
    });
  }
});

test("bad refresh replies never reach tokeninfo or leak newly returned material", async (t) => {
  for (const [name, token] of Object.entries({
    consent: { error: "consent_required", error_description: grant.refreshToken },
    "missing bearer": { access_token: undefined },
    "header injection": { access_token: `${bearer}\r\nheader` },
    "missing expiry": { expires_in: undefined },
    "zero expiry": { expires_in: 0 },
    "unsafe expiry": { expires_in: Number.MAX_SAFE_INTEGER },
    "string expiry": { expires_in: "3600" },
    "missing scopes": { scope: undefined },
    "extra scope": { scope: `${SCOPE} profile` },
    "duplicate scope": { scope: `${SCOPE} https://www.googleapis.com/auth/userinfo.email` },
    "wrong type": { token_type: "Basic" },
    "invalid rotation": { refresh_token: bearer },
    "untracked rotation expiry": { refresh_token_expires_in: 60 },
    "empty optional ID token": { id_token: null },
  })) {
    await t.test(name, async () => {
      const f = fixture({ token });
      assert.equal(await f.run(), DENIED);
      assert.deepEqual(
        f.requests.map(({ url }) => url),
        [TOKEN],
      );
      assert.deepEqual(f.released, []);
    });
  }
});

test("tokeninfo must attest all exact claims before releasing any bearer or rotated secret", async (t) => {
  for (const [name, info] of Object.entries({
    "missing audience": { aud: undefined },
    "wrong audience": { aud: "another-client" },
    "wrong presenter": { azp: "another-client" },
    "email without subject": { sub: undefined, email: "owner@example.test" },
    "wrong subject": { sub: "another-subject" },
    "missing expiry": { exp: undefined, expires_in: 3600 },
    expired: { exp: 1 },
    "ambiguous expiry": { exp: "9e9" },
    "missing scope": { scope: undefined },
    "narrower scope": { scope: `${GMAIL} email` },
    "wider scope": { scope: `${SCOPE} profile` },
    "duplicate scope": { scope: `${SCOPE} openid` },
    "provider challenge": { error: "consent_required", error_description: bearer },
  })) {
    await t.test(name, async () => {
      const f = fixture({ info, token: { refresh_token: "synthetic-rotation" } });
      assert.equal(await f.run(), DENIED);
      assert.deepEqual(
        f.requests.map(({ url }) => url),
        [TOKEN, INFO],
      );
      assert.deepEqual(f.released, []);
    });
  }
});

test("a refreshed ID token cannot substitute for or contradict tokeninfo", async (t) => {
  const missingSubject = fixture({ token: { id_token: idToken() }, info: { sub: undefined } });
  assert.equal(await missingSubject.run(), DENIED);
  assert.deepEqual(
    missingSubject.requests.map(({ url }) => url),
    [TOKEN, INFO],
  );
  assert.deepEqual(missingSubject.released, []);
  const tampered = idToken().split(".");
  tampered[2] = "invalid-signature";
  for (const [name, token, readsKeys] of [
    ["unsigned", idToken({}, "none"), false],
    ["bad signature", tampered.join("."), true],
    ["issuer", idToken({ iss: "https://example.test" }), true],
    ["audience", idToken({ aud: ["other-client", grant.clientId] }), true],
    ["presenter", idToken({ azp: "other-client" }), true],
    ["subject", idToken({ sub: "other-subject" }), true],
    ["missing hash", idToken({ at_hash: undefined }), true],
    ["wrong hash", idToken({ at_hash: "wrong-bearer" }), true],
    ["expired", idToken({ exp: 1 }), true],
    ["missing issue time", idToken({ iat: undefined }), true],
    ["future issue time", idToken({ iat: expires() }), true],
    ["future not before", idToken({ nbf: expires() }), true],
    ["untracked nonce", idToken({ nonce: "old-interactive-value" }), true],
  ] as const) {
    await t.test(name, async () => {
      const f = fixture({ token: { id_token: token } });
      assert.equal(await f.run(), DENIED);
      assert.deepEqual(
        f.requests.map(({ url }) => url),
        readsKeys ? [TOKEN, INFO, KEYS] : [TOKEN, INFO],
      );
      assert.deepEqual(f.released, []);
    });
  }
});

test("redirects, wrong response destinations, provider failures and oversized bodies are terminal", async (t) => {
  for (const [name, route, respond, expected] of [
    ["token redirect status", TOKEN, () => Response.redirect("https://example.test"), [TOKEN]],
    [
      "invalid grant status",
      TOKEN,
      () => Response.json({ error_description: grant.refreshToken }, { status: 400 }),
      [TOKEN],
    ],
    [
      "info wrong destination",
      INFO,
      (_: string, response: Response) =>
        Object.defineProperty(response, "url", { value: `${INFO}?access_token=${bearer}` }),
      [TOKEN, INFO],
    ],
    [
      "info followed redirect",
      INFO,
      (_: string, response: Response) =>
        Object.defineProperty(response, "redirected", { value: true }),
      [TOKEN, INFO],
    ],
    [
      "info body overflow",
      INFO,
      (url: string) =>
        Object.defineProperty(new Response("x".repeat(128 * 1024 + 1)), "url", { value: url }),
      [TOKEN, INFO],
    ],
    [
      "key fetch error",
      KEYS,
      () => {
        throw new Error(bearer);
      },
      [TOKEN, INFO, KEYS],
    ],
  ] as const) {
    await t.test(name, async () => {
      const f = fixture({ token: { id_token: idToken() }, responses: { [route]: respond } });
      assert.equal(await f.run(), DENIED);
      assert.deepEqual(
        f.requests.map(({ url }) => url),
        expected,
      );
      assert.deepEqual(f.released, []);
    });
  }
});

test("revocation, rotation, or lost continuity during any provider await prevent private release", async (t) => {
  for (const route of [TOKEN, INFO, KEYS] as const) {
    for (const change of ["revoke", "rotate", "restore"] as const) {
      await t.test(`${change} while awaiting ${route}`, async () => {
        const f = fixture({
          token: { id_token: idToken(), refresh_token: "synthetic-rotation" },
          responses: {
            [route](_url: string, response: Response) {
              if (change === "revoke") {
                f.revoke();
              } else if (change === "rotate") {
                f.authority.version = "successor";
              } else {
                f.authority.continuity = false;
              }
              return response;
            },
          },
        });
        assert.equal(await f.run(), DENIED);
        const ordered = [TOKEN, INFO, KEYS];
        assert.deepEqual(
          f.requests.map(({ url }) => url),
          ordered.slice(0, ordered.indexOf(route) + 1),
        );
        assert.deepEqual(f.released, []);
      });
    }
  }
  const f = fixture();
  f.authority.accept = false;
  assert.equal(await f.run(), DENIED);
  assert.deepEqual(f.released, []);
});

test("a concurrent refresh or revocation during tokeninfo body consumption cannot release", async () => {
  const f = fixture({
    responses: {
      [INFO](url, response) {
        const pending = new Response(
          new ReadableStream(
            {
              async pull(controller) {
                const bytes = await response.arrayBuffer();
                f.revoke();
                controller.enqueue(new Uint8Array(bytes));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        );
        return Object.defineProperty(pending, "url", { value: url });
      },
    },
  });
  const first = f.run();
  assert.equal(await f.run(), DENIED);
  assert.equal(await first, DENIED);
  assert.deepEqual(
    f.requests.map(({ url }) => url),
    [TOKEN, INFO],
  );
  assert.deepEqual(f.released, []);
});
