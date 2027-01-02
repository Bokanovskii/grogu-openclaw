import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  createCloudflareAccessVerifier,
  protectedAccessProofPath,
  protectedTestClientSubject,
} from "./identity.js";
import {
  createProtectedOwnerTestGrant,
  issueProtectedOwnerTestGrant,
  protectedOwnerStorageHeader,
  protectedOwnerTestHeader,
} from "./owner-test-grant.js";

const issuer = "https://team.cloudflareaccess.com";
const origin = "https://chat.example";
const audience = "a".repeat(64);
const human = "11111111-1111-1111-1111-111111111111";
const testClientId = `${"b".repeat(32)}.access`;
const secret = "s".repeat(64);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
let issued = 0;

function token(claims: Record<string, unknown>, kid = "k1") {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "RS256", kid })}.${part({
    iss: issuer,
    aud: [audience],
    exp: Math.floor(Date.now() / 1000) + 600,
    jti: String(issued++),
    ...claims,
  })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")}`;
}

const serviceToken = () => token({ sub: "", common_name: testClientId });

type Edge = (proof: Request, answer: (request: Request) => Promise<Response>) => Promise<Response>;

/** Stands in for the Access edge: a valid credential reaches the origin with a new assertion. */
const forwardValid =
  (current: { secret: string }): Edge =>
  (proof, answer) =>
    proof.headers.get("cf-access-client-id") === testClientId &&
    proof.headers.get("cf-access-client-secret") === current.secret
      ? answer(new Request(proof.url, { headers: { "cf-access-jwt-assertion": serviceToken() } }))
      : Promise.resolve(new Response("Forbidden", { status: 403 }));

function verifier(
  configured: string | undefined,
  edge: Edge = forwardValid({ secret }),
  now: () => number = () => Date.now(),
  settings: Pick<
    Parameters<typeof createCloudflareAccessVerifier>[0],
    "ownerTestGrant" | "isAllowed"
  > = { isAllowed: ({ subject }) => subject === human },
) {
  const proofs: Headers[] = [];
  let identityFetches = 0;
  const verify = createCloudflareAccessVerifier({
    issuer,
    audience,
    origin,
    testClientId: configured,
    now,
    ...settings,
    fetchImpl: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${issuer}/cdn-cgi/access/certs`) {
        return Response.json({ keys: [jwk] });
      }
      if (url === `${issuer}/cdn-cgi/access/get-identity`) {
        identityFetches++;
        return Response.json({ user_uuid: human });
      }
      assert.equal(new URL(url).origin + new URL(url).pathname, origin + protectedAccessProofPath);
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      proofs.push(headers);
      return edge(new Request(url, { headers }), verify.answerProof);
    }) as typeof fetch,
  });
  return Object.assign(verify, { proofs, identityFetchCount: () => identityFetches });
}

const serviceRequest = (
  jwt: string | undefined,
  credential: { id?: string; secret?: string } = { id: testClientId, secret },
) =>
  new Request(`${origin}/me`, {
    headers: {
      cookie: "CF_Authorization=stale",
      ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}),
      ...(credential.id ? { "x-grogu-test-client-id": credential.id } : {}),
      ...(credential.secret ? { "x-grogu-test-client-secret": credential.secret } : {}),
    },
  });

void test("the test client proves its credential through a fresh Access request", async () => {
  let now = Date.now();
  const current = { secret };
  const verify = verifier(testClientId, forwardValid(current), () => now);
  const first = await verify(serviceRequest(serviceToken()));
  assert.equal(first.subject, `service-token:${testClientId}`);
  assert.equal(first.kind, "development");
  await first.revalidate();
  assert.equal(verify.proofs.length, 1);
  const [proof] = verify.proofs;
  assert.equal(proof?.get("cookie"), null);
  assert.equal(proof?.get("cf-access-jwt-assertion"), null);
  assert.equal(proof?.get("cf-access-client-secret"), secret);

  // Each request carries a new assertion, but the run and logout session stays stable.
  const second = await verify(
    serviceRequest(token({ sub: "", common_name: testClientId, exp: Math.floor(now / 1000) + 5 })),
  );
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.expiresAt, first.expiresAt);
  now += 10_000;
  assert.throws(() => second.assertCurrent(), { status: 401 });
  assert.doesNotMatch(first.sessionId, new RegExp(secret));

  current.secret = "r".repeat(64);
  now += 5 * 60_000 - 10_000;
  const proofCount = verify.proofs.length;
  await assert.rejects(first.revalidate(), { status: 401 });
  assert.equal(verify.proofs.length, proofCount + 1);
  await assert.rejects(first.revalidate(), { status: 401 });
  assert.equal(verify.proofs.length, proofCount + 2);
  const rotated = await verify(
    serviceRequest(serviceToken(), { id: testClientId, secret: current.secret }),
  );
  assert.notEqual(rotated.sessionId, first.sessionId);
});

void test("the owner test grant requires live Access and both admissions, with a separate owner session", async () => {
  const allowed = new Set([human, protectedTestClientSubject(testClientId)]);
  const initialGrant = issueProtectedOwnerTestGrant(human, testClientId);
  const settings = (digest: string) => ({
    ownerTestGrant: createProtectedOwnerTestGrant(human, testClientId, digest),
    isAllowed: ({ subject }: { subject: string }) => allowed.has(subject),
  });
  const verify = verifier(testClientId, undefined, undefined, settings(initialGrant.digest));
  const withGrant = (request: Request, grant = initialGrant.token) => {
    request.headers.set(protectedOwnerTestHeader, grant);
    return request;
  };
  const ownerBrowser = await verify(serviceRequest(token({ sub: human })));
  const development = await verify(serviceRequest(serviceToken()));
  const ownerTest = await verify(withGrant(serviceRequest(serviceToken())));
  assert.equal(ownerTest.subject, ownerBrowser.subject);
  assert.equal(ownerTest.kind, ownerBrowser.kind);
  assert.equal(ownerTest.ownerTestLane, true);
  assert.equal(ownerTest.storageSubject, development.subject);
  assert.equal(ownerBrowser.storageSubject, undefined);
  assert.equal(development.storageSubject, undefined);
  assert.equal(ownerBrowser.ownerTestLane, undefined);
  assert.equal(development.ownerTestLane, undefined);
  assert.notEqual(ownerTest.sessionId, ownerBrowser.sessionId);
  assert.notEqual(ownerTest.sessionId, development.sessionId);
  assert.equal(
    (await verify(withGrant(serviceRequest(serviceToken())))).sessionId,
    ownerTest.sessionId,
  );
  assert.equal(verify.proofs.at(-1)?.get(protectedOwnerTestHeader), null);
  const ownerStorage = (request: Request, value = "owner") => {
    request.headers.set(protectedOwnerStorageHeader, value);
    return request;
  };
  const genuineOwner = await verify(ownerStorage(withGrant(serviceRequest(serviceToken()))));
  assert.equal(genuineOwner.subject, human);
  assert.equal(genuineOwner.kind, "human");
  assert.equal(genuineOwner.ownerTestLane, true);
  assert.equal(genuineOwner.storageSubject, undefined);
  assert.notEqual(genuineOwner.sessionId, ownerTest.sessionId);
  assert.notEqual(genuineOwner.sessionId, ownerBrowser.sessionId);
  await assert.rejects(verify(ownerStorage(serviceRequest(serviceToken()))), { status: 401 });
  await assert.rejects(verify(ownerStorage(serviceRequest(token({ sub: human })))), {
    status: 401,
  });
  await assert.rejects(verify(ownerStorage(withGrant(serviceRequest(serviceToken())), "test")), {
    status: 401,
  });
  await assert.rejects(verify(withGrant(serviceRequest(token({ sub: human })))), { status: 401 });
  await assert.rejects(
    verify(withGrant(serviceRequest(serviceToken(), { id: testClientId, secret: "wrong" }))),
    { status: 401 },
  );
  await assert.rejects(verify.verifySetupIdentity(withGrant(serviceRequest(serviceToken()))), {
    status: 401,
  });

  allowed.delete(protectedTestClientSubject(testClientId));
  await assert.rejects(ownerTest.revalidate(), { status: 401 });
  allowed.add(protectedTestClientSubject(testClientId));
  allowed.delete(human);
  await assert.rejects(verify(withGrant(serviceRequest(serviceToken()))), { status: 401 });
  allowed.add(human);

  const revoked = verifier(testClientId);
  await assert.rejects(revoked(withGrant(serviceRequest(serviceToken()))), { status: 401 });
  const rotated = issueProtectedOwnerTestGrant(human, testClientId);
  const reissued = verifier(testClientId, undefined, undefined, settings(rotated.digest));
  await assert.rejects(reissued(withGrant(serviceRequest(serviceToken()))), { status: 401 });
  assert.notEqual(
    (await reissued(withGrant(serviceRequest(serviceToken()), rotated.token))).sessionId,
    ownerTest.sessionId,
  );
});

void test("setup verifies a new human without admitting them to member routes", async () => {
  const subject = "new-invitee";
  const email = "invitee@example.invalid";
  const verified = createCloudflareAccessVerifier({
    issuer,
    audience,
    origin,
    testClientId,
    isAllowed: () => false,
    bindVerifiedIdentity: async () => assert.fail("Setup must never bind membership."),
    fetchImpl: async (url) =>
      url === `${issuer}/cdn-cgi/access/certs`
        ? Response.json({ keys: [jwk] })
        : Response.json({ user_uuid: subject, email }),
  });
  const request = serviceRequest(token({ sub: subject }));
  const setup = await verified.verifySetupIdentity(request);
  assert.equal(setup.subject, subject);
  assert.equal(setup.email, email);
  await assert.rejects(verified(request), { status: 401 });
  await assert.rejects(verified.verifySetupIdentity(serviceRequest(serviceToken())), {
    status: 401,
  });
  await assert.rejects(
    verified.verifySetupIdentity(serviceRequest(token({ sub: subject, aud: "other-audience" }))),
    { status: 401 },
  );
});

void test("the test client is denied without every proof requirement", async () => {
  const stale = () =>
    Response.json({ challenge: "x".repeat(43) }, { headers: { "cache-control": "no-store" } });
  const echo = (proof: Request, cache: string) =>
    Response.json(
      { challenge: new URL(proof.url).searchParams.get("challenge") },
      { headers: { "cache-control": cache } },
    );
  const forwardAs =
    (jwt: string | undefined): Edge =>
    (proof, answer) =>
      answer(new Request(proof.url, jwt ? { headers: { "cf-access-jwt-assertion": jwt } } : {}));
  const cases: Array<[string, Request, Edge?]> = [
    ["credential copies without an assertion", serviceRequest(undefined)],
    ["missing credential copies", serviceRequest(serviceToken(), {})],
    ["missing secret copy", serviceRequest(serviceToken(), { id: testClientId })],
    ["another client copy", serviceRequest(serviceToken(), { id: "other.access", secret })],
    ["a bad secret", serviceRequest(serviceToken(), { id: testClientId, secret: "bad" })],
    ["a redirect", serviceRequest(serviceToken()), async () => Response.redirect(origin, 302)],
    ["a cached reply", serviceRequest(serviceToken()), async () => stale()],
    [
      "a cacheable echo",
      serviceRequest(serviceToken()),
      async (proof) => echo(proof, "max-age=60"),
    ],
    ["a proof without an assertion", serviceRequest(serviceToken()), forwardAs(undefined)],
    ["a human proof assertion", serviceRequest(serviceToken()), forwardAs(token({ sub: human }))],
    [
      "another client's proof assertion",
      serviceRequest(serviceToken()),
      forwardAs(token({ sub: "", common_name: "other.access" })),
    ],
  ];
  for (const [name, request, edge] of cases) {
    await assert.rejects(verifier(testClientId, edge)(request), { status: 401 }, name);
  }
  const echoes = verifier(testClientId, async (proof) => echo(proof, "no-store"));
  await echoes(serviceRequest(serviceToken()));
  await assert.rejects(
    echoes.answerProof(new Request(`${origin}${protectedAccessProofPath}?challenge=short`)),
    { status: 401 },
  );
  const expired = token({
    sub: "",
    common_name: testClientId,
    exp: Math.floor(Date.now() / 1000) - 60,
  });
  await assert.rejects(
    echoes.answerProof(
      new Request(`${origin}${protectedAccessProofPath}?challenge=${"x".repeat(43)}`, {
        headers: { "cf-access-jwt-assertion": expired },
      }),
    ),
    { status: 401 },
  );
});

void test("human identities keep cookie and identity-lookup behavior", async () => {
  const verify = verifier(testClientId);
  const jwt = token({ sub: human });
  const identity = await verify(
    new Request(`${origin}/me`, { headers: { cookie: `CF_Authorization=${jwt}` } }),
  );
  assert.equal(identity.subject, human);
  assert.equal(identity.kind, "human");
  const next = await verify(
    new Request(`${origin}/me`, {
      headers: { cookie: `CF_Authorization=${token({ sub: human })}` },
    }),
  );
  assert.notEqual(next.sessionId, identity.sessionId);
  assert.equal(verify.proofs.length, 0);
});

void test("refreshes Access keys before expiry and checks the edge on every request", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  let keyFetches = 0;
  let identities = 0;
  let kid = "k1";
  let remoteAllowed = true;
  const verify = createCloudflareAccessVerifier({
    issuer,
    audience,
    isAllowed: () => true,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/certs")) {
        keyFetches++;
        return Response.json({ keys: [{ ...jwk, kid }] });
      }
      identities++;
      return remoteAllowed
        ? Response.json({ user_uuid: human })
        : new Response(null, { status: 403 });
    },
  });
  const stop = verify.startKeyRefresh();
  t.after(stop);
  const call = (key: string) => verify(serviceRequest(token({ sub: human }, key)));
  await call("k1");
  assert.equal(keyFetches, 1);
  t.mock.timers.tick(4 * 60_000);
  await setImmediate();
  assert.equal(keyFetches, 2);
  t.mock.timers.tick(61_000);
  await call("k1");
  assert.equal(keyFetches, 2, "the request after the original deadline did not fetch keys");
  kid = "k2";
  await call(kid);
  assert.equal(keyFetches, 3, "a new signing key forces an inline refresh");
  await assert.rejects(call("k1"), { status: 401 });
  remoteAllowed = false;
  await assert.rejects(call(kid), { status: 401 });
  assert.equal(identities, 4);
});

void test("human identities reuse successful remote revalidation for five minutes", async () => {
  let now = Date.now();
  const verify = verifier(testClientId, undefined, () => now);
  const identity = await verify(
    new Request(`${origin}/me`, {
      headers: { cookie: `CF_Authorization=${token({ sub: human })}` },
    }),
  );
  assert.equal(verify.identityFetchCount(), 1);
  await identity.revalidate();
  assert.equal(verify.identityFetchCount(), 1);
  const anotherIdentity = await verify(
    new Request(`${origin}/me`, {
      headers: {
        cookie: `CF_Authorization=${token({ sub: human, exp: Math.floor(now / 1000) + 3600 })}`,
      },
    }),
  );
  assert.equal(verify.identityFetchCount(), 2);
  await identity.revalidate();
  await anotherIdentity.revalidate();
  assert.equal(verify.identityFetchCount(), 2);
  now += 5 * 60_000 - 1;
  await identity.revalidate();
  assert.equal(verify.identityFetchCount(), 2);
  now++;
  await identity.revalidate();
  assert.equal(verify.identityFetchCount(), 3);
});

void test("failed and thrown remote revalidations are never reused", async () => {
  let now = Date.now();
  let identityFetches = 0;
  let remoteFailure: "throw" | "wrong-identity" | undefined;
  const verify = createCloudflareAccessVerifier({
    issuer,
    audience,
    isAllowed: () => true,
    now: () => now,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url === `${issuer}/cdn-cgi/access/certs`) {
        return Response.json({ keys: [jwk] });
      }
      identityFetches++;
      if (remoteFailure === "throw") {
        remoteFailure = undefined;
        throw new Error("synthetic Access outage");
      }
      if (remoteFailure === "wrong-identity") {
        remoteFailure = undefined;
        return Response.json({ user_uuid: "another-member" });
      }
      return Response.json({ user_uuid: human });
    }) as typeof fetch,
  });
  const identity = await verify(
    new Request(`${origin}/me`, {
      headers: { cookie: `CF_Authorization=${token({ sub: human })}` },
    }),
  );
  now += 5 * 60_000;
  remoteFailure = "throw";
  await assert.rejects(identity.revalidate(), { status: 503, code: "identity_unavailable" });
  remoteFailure = "wrong-identity";
  await assert.rejects(identity.revalidate(), { status: 401 });
  await identity.revalidate();
  assert.equal(identityFetches, 4);
});

void test("token expiry and local membership revocation remain immediate in the cache window", async () => {
  let now = Date.now();
  const expiresAt = Math.floor(now / 1000) + 5;
  const verify = verifier(testClientId, undefined, () => now);
  const expiring = await verify(
    new Request(`${origin}/me`, {
      headers: { cookie: `CF_Authorization=${token({ sub: human, exp: expiresAt })}` },
    }),
  );
  now += 5_000;
  await assert.rejects(expiring.revalidate(), { status: 401 });
  assert.equal(verify.identityFetchCount(), 1);

  let allowed = true;
  let identityFetches = 0;
  const locallyRevocable = createCloudflareAccessVerifier({
    issuer,
    audience,
    isAllowed: () => allowed,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url === `${issuer}/cdn-cgi/access/certs`) {
        return Response.json({ keys: [jwk] });
      }
      identityFetches++;
      return Response.json({ user_uuid: human });
    }) as typeof fetch,
  });
  const admitted = await locallyRevocable(
    new Request(`${origin}/me`, {
      headers: { cookie: `CF_Authorization=${token({ sub: human })}` },
    }),
  );
  await admitted.revalidate();
  allowed = false;
  await assert.rejects(admitted.revalidate(), { status: 401 });
  assert.equal(identityFetches, 1);
});

void test("accepts only the exact configured single-string audience", async () => {
  const verify = verifier(testClientId);
  const claims = { sub: "", common_name: testClientId };
  const identity = await verify(serviceRequest(token({ ...claims, aud: audience })));
  assert.equal(identity.subject, `service-token:${testClientId}`);
  await assert.rejects(verify(serviceRequest(token({ ...claims, aud: `${audience}x` }))), {
    status: 401,
  });
  await assert.rejects(verify(serviceRequest(token({ ...claims, aud: [`${audience}x`] }))), {
    status: 401,
  });
});

void test("does not fall back to a cookie when an assertion is invalid", async () => {
  await assert.rejects(
    verifier(testClientId)(
      new Request(`${origin}/me`, {
        headers: {
          cookie: `CF_Authorization=${serviceToken()}`,
          "cf-access-jwt-assertion": "invalid",
          "x-grogu-test-client-id": testClientId,
          "x-grogu-test-client-secret": secret,
        },
      }),
    ),
    { status: 401 },
  );
});

void test("other service tokens and unconfigured test clients are denied", async () => {
  await assert.rejects(
    verifier(testClientId)(serviceRequest(token({ sub: "", common_name: "other.access" }))),
    { status: 401 },
  );
  const unconfigured = verifier(undefined);
  await assert.rejects(unconfigured(serviceRequest(serviceToken())), { status: 401 });
  await assert.rejects(
    unconfigured.answerProof(
      new Request(`${origin}${protectedAccessProofPath}?challenge=${"x".repeat(43)}`, {
        headers: { "cf-access-jwt-assertion": serviceToken() },
      }),
    ),
    { status: 401 },
  );
});

void test("verified email binds new admission and is cached only while admission remains current", async () => {
  const subject = "11111111-1111-1111-1111-111111111111";
  const now = Date.now();
  let allowed = false;
  let approved = true;
  let bindings = 0;
  const verify = createCloudflareAccessVerifier({
    issuer,
    audience,
    isAllowed: () => allowed,
    now: () => now,
    bindVerifiedIdentity: async (_identity, assertCurrent) => {
      assertCurrent();
      bindings++;
      allowed = approved;
      return allowed;
    },
    fetchImpl: (async (url: string) =>
      Response.json(
        url.endsWith("/certs")
          ? { keys: [jwk] }
          : { user_uuid: subject, email: "member@example.invalid" },
      )) as typeof fetch,
  });
  const request = new Request(`${origin}/me`, {
    headers: { cookie: `CF_Authorization=${token({ sub: subject })}` },
  });
  await assert.rejects(verify(request, { existingMemberOnly: true }), { status: 401 });
  assert.equal(bindings, 0);
  const identity = await verify(request);
  await identity.revalidate();
  await identity.revalidate();
  assert.equal(bindings, 1);
  verify.invalidateSubject(subject);
  const mismatch = new Error("Synthetic profile mismatch.");
  const guarded: string[] = [];
  await assert.rejects(
    verify(request, {
      async beforeMemberBinding(memberIdentity) {
        memberIdentity.assertCurrent();
        guarded.push(memberIdentity.subject);
        throw mismatch;
      },
    }),
    (error) => error === mismatch,
  );
  assert.deepEqual(guarded, [subject]);
  await verify(request, { existingMemberOnly: true });
  assert.equal(bindings, 1);
  await identity.revalidate();
  assert.equal(bindings, 2);
  approved = false;
  allowed = false;
  await assert.rejects(identity.revalidate(), { status: 401 });
  assert.equal(bindings, 2);
});

void test("an Access outage is a retryable 503, while a refusal stays a 401", async () => {
  let answer: "throw" | "timeout" | 429 | 502 | 403 | undefined;
  const verify = createCloudflareAccessVerifier({
    issuer,
    audience,
    isAllowed: () => true,
    fetchImpl: (async (input: string | URL) => {
      if (String(input) === `${issuer}/cdn-cgi/access/certs`) {
        return Response.json({ keys: [jwk] });
      }
      if (answer === "throw") {
        throw new TypeError("fetch failed");
      }
      if (answer === "timeout") {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (answer) {
        return new Response("no", { status: answer });
      }
      return Response.json({ user_uuid: human });
    }) as typeof fetch,
  });
  const request = () =>
    new Request(`${origin}/me`, {
      headers: { cookie: `CF_Authorization=${token({ sub: human })}` },
    });
  for (const outage of ["throw", "timeout", 429, 502] as const) {
    answer = outage;
    await assert.rejects(verify(request()), { status: 503, code: "identity_unavailable" });
  }
  answer = 403;
  await assert.rejects(verify(request()), { status: 401, code: "unauthorized" });
  answer = undefined;
  assert.equal((await verify(request())).subject, human);
});
