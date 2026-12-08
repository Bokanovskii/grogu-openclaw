import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { root } from "../../src/infra/fs-safe.js";
import * as fetchGuard from "../../src/infra/net/fetch-guard.js";
import type { GuardedFetchOptions } from "../../src/infra/net/fetch-guard.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

void test("Seats.aero OAuth requests narrow scopes and claims one session-pinned PKCE callback", async (t) => {
  const resource = "https://seats.aero/mcp";
  const issuer = "https://seats.aero";
  const origin = "https://alcove.example.test";
  const route = "/personal-connections/seats-aero";
  const redirect = `${origin}/api/protected/v1${route}/callback`;
  const legacyRedirect = "http://127.0.0.1:8989/oauth/callback";
  const loopbackRedirect = "http://127.0.0.1:8989/callback";
  const scope = "seats.reference.read seats.awards.read";
  const bearer = "fixture-access";
  const calls: string[] = [];
  const registrations: string[][] = [];
  let discoveryStatus = 200;
  let issueRefreshToken = false;
  let beforeTokenResponse: () => void | Promise<void> = () => {};
  t.mock.module("../../src/infra/net/fetch-guard.js", {
    exports: {
      ...fetchGuard,
      fetchWithSsrFGuard: async (options: GuardedFetchOptions) => {
        options.beforeRequest?.();
        const url = String(options.url);
        calls.push(url);
        const reply = (body: object, status = 200) => ({
          response: Response.json(body, { status }),
          release: async () => {},
          refreshTimeout() {},
        });
        switch (url) {
          case "https://seats.aero/.well-known/oauth-protected-resource/mcp":
            return reply(
              {
                resource,
                authorization_servers: [issuer],
                scopes_supported: [
                  "seats.account.read",
                  "seats.awards.read",
                  "seats.reference.read",
                ],
              },
              discoveryStatus,
            );
          case `${issuer}/.well-known/oauth-authorization-server`:
            return reply({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              registration_endpoint: `${issuer}/register`,
              response_types_supported: ["code"],
              grant_types_supported: ["authorization_code", "refresh_token"],
              token_endpoint_auth_methods_supported: ["none"],
              code_challenge_methods_supported: ["S256"],
            });
          case `${issuer}/register`: {
            const metadata = JSON.parse(String(options.init?.body));
            assert.equal(metadata.scope, scope);
            registrations.push(metadata.redirect_uris);
            return reply({ ...metadata, client_id: `fixture-client-${registrations.length}` }, 201);
          }
          case `${issuer}/token`: {
            const body = new URLSearchParams(String(options.init?.body));
            const callback = body.get("redirect_uri");
            const clientIndex = [legacyRedirect, redirect, loopbackRedirect].indexOf(
              callback ?? "",
            );
            assert.notEqual(clientIndex, -1);
            assert.equal(body.get("client_id"), `fixture-client-${clientIndex + 1}`);
            assert.equal(body.get("grant_type"), "authorization_code");
            const challenge = createHash("sha256")
              .update(body.get("code_verifier") ?? "")
              .digest("base64url");
            assert.equal(body.get("code"), challenge);
            await beforeTokenResponse();
            return reply({
              access_token: bearer,
              token_type: "Bearer",
              expires_in: 3600,
              ...(callback === loopbackRedirect &&
                issueRefreshToken && { refresh_token: "fixture-refresh" }),
            });
          }
          default:
            assert.fail("Unexpected OAuth request");
        }
      },
    },
  });

  const home = path.resolve(`.travel-oauth-test-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "key");
  const environment = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
  };
  const previous = Object.keys(environment).map((key) => [key, process.env[key]] as const);
  const database = resolveOpenClawStateSqlitePath(environment);
  const ownership: { release?: () => void } = {};
  t.after(async () => {
    try {
      await closeOpenClawStateDatabaseByPathAsync(database);
      ownership.release?.();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      await rm(home, { recursive: true, force: true });
    }
  });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(keyPath, randomBytes(32), { mode: 0o600 });
  Object.assign(process.env, environment);
  const owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  ownership.release = owner.release;
  await prepareProtectedSharedState(stateDir, owner.assertCurrent);
  const { relaySeatsAeroMcp } = await import("./seats-aero-mcp.js");
  const { createProtectedHttp } = await import("./http.js");
  const { resolveTravelOAuthIdentity, runProtectedTravelLoopbackLogin } =
    await import("./travel-oauth.js");
  const { startMcpOAuthAuthorization, completeOAuthCallback, recordMcpOAuthAuthorizationRequired } =
    await import("../../src/agents/mcp-oauth.js");
  const { resolveMcpTransportConfig } = await import("../../src/agents/mcp-transport-config.js");
  const legacy = resolveMcpTransportConfig("alcove-travel-seats-aero", {
    url: resource,
    auth: "oauth",
    transport: "streamable-http",
    oauth: { redirectUrl: legacyRedirect, scope },
  });
  assert.ok(legacy?.kind === "http");
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    ownerSubject: "owner",
    directory: { issuer, allowedSubjects: ["owner", "member"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request) => {
      const subject = request.headers.get("x-fixture-member") === "member" ? "member" : "owner";
      return {
        issuer,
        subject,
        kind: "human",
        ...(request.headers.has("x-fixture-test-lane") ? { ownerTestLane: true as const } : {}),
        sessionId: request.headers.get("x-fixture-session") ?? `${subject}-session`,
        expiresAt,
        assertCurrent: owner.assertCurrent,
        revalidate: async () => owner.assertCurrent(),
      };
    },
    turns: {
      models: [],
      async run() {},
      async steer() {
        assert.fail("OAuth does not steer turns.");
      },
    },
    maxChatsPerUser: 1,
    maxFileBytes: 1024,
  });
  t.after(() => app.shutdown());
  const api = `${origin}/api/protected/v1`;
  const fetchApp = (routePath: string, init?: RequestInit) =>
    app.fetch(new Request(`${api}${routePath}`, init));
  const profile = async (subject: string) => {
    const response = await fetchApp("/me", { headers: { "x-fixture-member": subject } });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).user.id as string;
  };
  const headers = {
    origin,
    "content-type": "application/json",
    "x-grogu-profile": await profile("owner"),
  };
  assert.equal((await fetchApp(route)).status, 403);
  assert.equal(
    (
      await fetchApp(route, {
        headers: { "x-fixture-member": "member", "x-grogu-profile": await profile("member") },
      })
    ).status,
    404,
  );
  const initialStatus = await fetchApp(route, { headers });
  assert.equal(initialStatus.status, 200);
  assert.deepEqual(await initialStatus.json(), { state: "disconnected" });
  const identity = resolveTravelOAuthIdentity();
  const oldStart = await startMcpOAuthAuthorization(identity, legacy, {});
  assert.equal(oldStart.status, "redirect");
  const oldCode = new URL(oldStart.authorizationUrl).searchParams.get("code_challenge");
  assert.ok(oldCode);
  assert.equal(
    await completeOAuthCallback(identity, legacy, { code: oldCode, state: oldStart.state }),
    "authorized",
  );
  assert.equal(
    await recordMcpOAuthAuthorizationRequired({ identity, rejectedAccessToken: bearer }),
    true,
  );
  const start = (extra?: Record<string, string>) =>
    fetchApp(route, { method: "POST", headers: { ...headers, ...extra }, body: "{}" });
  assert.equal((await start({ "x-fixture-test-lane": "owner" })).status, 404);
  discoveryStatus = 429;
  const diagnostics: string[] = [];
  const stderr = t.mock.method(process.stderr, "write", (line: string) => {
    diagnostics.push(line);
    return true;
  });
  try {
    const refused = await start();
    assert.equal(refused.status, 502);
    const { error } = await refused.json();
    assert.equal(error.code, "travel_oauth_failed");
    assert.match(error.message, /discovery information \(HTTP 429\)/u);
    assert.deepEqual(
      diagnostics
        .filter((line) => line.includes('"event":"travel-oauth-start-failed"'))
        .map((line) => JSON.parse(line)),
      [
        {
          event: "travel-oauth-start-failed",
          provider: "seats-aero",
          phase: "resource_metadata",
          upstreamStatus: 429,
          upstreamMethod: "GET",
        },
      ],
    );
  } finally {
    stderr.mock.restore();
    discoveryStatus = 200;
  }
  const started = await start();
  assert.equal(started.status, 200, await started.clone().text());
  const first = await started.json();
  assert.equal(first.completion, "redirect");
  assert.ok(first.expiresAt > Date.now());
  const authorization = new URL(first.authorizationUrl);
  assert.equal(authorization.searchParams.get("scope"), scope);
  assert.equal(authorization.searchParams.get("redirect_uri"), redirect);
  const code = authorization.searchParams.get("code_challenge");
  const state = authorization.searchParams.get("state");
  assert.ok(code && state);
  assert.deepEqual(registrations, [[legacyRedirect], [redirect]]);
  const finish = (params: URLSearchParams, extra?: Record<string, string>) =>
    fetchApp(`${route}/callback?${params}`, {
      headers: { "sec-fetch-site": "cross-site", ...extra },
    });
  const callback = new URLSearchParams({ code, state, iss: issuer });
  const assertReturn = (response: Response, outcome: "connected" | "failed") => {
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), `/?seatsAeroSignIn=${outcome}`);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("cache-control"), "no-store");
  };
  assert.equal((await finish(callback, { "x-fixture-member": "member" })).status, 404);
  assertReturn(await finish(callback, { "x-fixture-session": "another-session" }), "failed");
  assertReturn(await finish(new URLSearchParams({ code, state: "other-state" })), "failed");
  assert.equal((await finish(callback, { origin: "https://other.example.test" })).status, 403);
  const duplicate = new URLSearchParams(callback);
  duplicate.append("code", "extra");
  assert.equal((await finish(duplicate)).status, 400);
  assert.equal(
    (await fetchApp(`${route}/complete`, { method: "POST", headers, body: "{}" })).status,
    404,
  );
  const completed = await finish(callback);
  assertReturn(completed, "connected");
  assertReturn(await finish(callback), "failed");
  assert.deepEqual(await (await fetchApp(route, { headers })).json(), {
    state: "connected",
  });
  assert.equal(calls.filter((url) => url === `${issuer}/token`).length, 2);

  let callAttempts = 0;
  const mockFetch = t.mock.method(
    globalThis,
    "fetch",
    async (url: string | URL, init?: RequestInit) => {
      assert.equal(String(url), resource);
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${bearer}`);
      const { method } = JSON.parse(String(init?.body));
      if (method === "initialize") {
        return new Response(null, { status: 429 });
      }
      if (method === "tools/list") {
        return new Response("x".repeat(MEMBER_WORKER_CHUNK_BYTES + 1), { status: 200 });
      }
      if (callAttempts++ === 0) {
        throw new TypeError("fixture transport failure");
      }
      return new Response(null, { status: 401 });
    },
  );
  const { signal } = new AbortController();
  const authority = {
    assertCurrent: owner.assertCurrent,
    revalidate: async () => owner.assertCurrent(),
  };
  const discovery = [];
  for (const [method, expectedStatus] of [
    ["initialize", 429],
    ["tools/list", 502],
  ] as const) {
    const response = await relaySeatsAeroMcp(
      { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }) },
      authority,
      signal,
      () => assert.fail("Discovery must not count as a provider tool call."),
      ({ phase, httpStatus, relayStatus, reason }) => {
        discovery.push({ phase, httpStatus, relayStatus, reason });
      },
    );
    assert.equal(response.status, expectedStatus);
  }
  assert.deepEqual(discovery, [
    { phase: "connect", httpStatus: 429, relayStatus: undefined, reason: "http_error" },
    { phase: "list", httpStatus: 200, relayStatus: 502, reason: "response_too_large" },
  ]);
  const reported: { tool: string; httpStatus: number | null; relayStatus?: number }[] = [];
  const callSeats = () =>
    relaySeatsAeroMcp(
      {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search_availability", arguments: {} },
        }),
      },
      authority,
      signal,
      ({ tool, httpStatus, relayStatus, credentialMs, responseHeadersMs, latencyMs }) => {
        assert.ok(credentialMs !== null && credentialMs >= 0 && credentialMs <= latencyMs);
        if (httpStatus === null) {
          assert.equal(responseHeadersMs, null);
        } else {
          assert.ok(
            responseHeadersMs !== null && responseHeadersMs >= 0 && responseHeadersMs <= latencyMs,
          );
        }
        reported.push({ tool, httpStatus, ...(relayStatus !== undefined && { relayStatus }) });
      },
    );
  assert.equal((await callSeats()).status, 502);
  assert.deepEqual(await (await fetchApp(route, { headers })).json(), { state: "connected" });
  assert.equal((await callSeats()).status, 401);
  assert.deepEqual(reported, [
    { tool: "search_availability", httpStatus: null, relayStatus: 502 },
    { tool: "search_availability", httpStatus: 401 },
  ]);
  assert.deepEqual(await (await fetchApp(route, { headers })).json(), { state: "reauthorize" });
  const reconnectResponse = await start();
  assert.equal(reconnectResponse.status, 200, await reconnectResponse.clone().text());
  const reconnect = new URL((await reconnectResponse.json()).authorizationUrl);
  const raw = reconnect.searchParams.get("code_challenge");
  const reconnectState = reconnect.searchParams.get("state");
  assert.ok(raw && reconnectState);
  assertReturn(
    await finish(
      new URLSearchParams({ code: raw, state: reconnectState, iss: "https://wrong.example.test" }),
    ),
    "failed",
  );
  assert.equal(calls.filter((url) => url === `${issuer}/token`).length, 2);
  const finalStart = await start();
  assert.equal(finalStart.status, 200, await finalStart.clone().text());
  const finalAuthorization = new URL((await finalStart.json()).authorizationUrl);
  const finalCode = finalAuthorization.searchParams.get("code_challenge");
  const finalState = finalAuthorization.searchParams.get("state");
  assert.ok(finalCode && finalState);
  let logoutStatus: number | undefined;
  beforeTokenResponse = async () => {
    logoutStatus = (await fetchApp("/logout", { method: "POST", headers })).status;
  };
  assert.equal(
    (await finish(new URLSearchParams({ code: finalCode, state: finalState }))).status,
    401,
  );
  assert.equal(logoutStatus, 204);
  assert.deepEqual(
    await (
      await fetchApp(route, { headers: { ...headers, "x-fixture-session": "another-session" } })
    ).json(),
    { state: "reauthorize" },
  );
  assert.equal(calls.filter((url) => url === `${issuer}/token`).length, 3);
  mockFetch.mock.restore();
  beforeTokenResponse = () => {};
  for (const refreshToken of [false, true]) {
    issueRefreshToken = refreshToken;
    const controller = new AbortController();
    const published = Promise.withResolvers<string>();
    const loopbackLogin = runProtectedTravelLoopbackLogin(controller.signal, published.resolve);
    const settled = Promise.allSettled([loopbackLogin]);
    try {
      const link = new URL(
        await Promise.race([
          published.promise,
          loopbackLogin.then(() => assert.fail("Sign-in finished before a callback was sent")),
        ]),
      );
      assert.equal(link.searchParams.get("redirect_uri"), loopbackRedirect);
      assert.equal(link.searchParams.get("code_challenge_method"), "S256");
      const loopbackCode = link.searchParams.get("code_challenge");
      const loopbackState = link.searchParams.get("state");
      assert.ok(loopbackCode && loopbackState);
      const callbackUrl = new URL(loopbackRedirect);
      if (!refreshToken) {
        callbackUrl.search = new URLSearchParams({ code: loopbackCode, state: "wrong" }).toString();
        assert.equal((await fetch(callbackUrl)).status, 400);
        assert.equal(calls.filter((url) => url === `${issuer}/token`).length, 3);
      }
      callbackUrl.search = new URLSearchParams({
        code: loopbackCode,
        state: loopbackState,
      }).toString();
      const response = await fetch(callbackUrl);
      if (refreshToken) {
        assert.equal(response.status, 200);
        assert.match(await response.text(), /Seats.aero is connected to Alcove/u);
        await loopbackLogin;
      } else {
        assert.equal(response.status, 400);
        await assert.rejects(loopbackLogin, /Seats.aero did not return a refresh token/u);
      }
      assert.deepEqual(
        await (
          await fetchApp(route, { headers: { ...headers, "x-fixture-session": "another-session" } })
        ).json(),
        { state: refreshToken ? "connected" : "reauthorize" },
      );
    } finally {
      controller.abort();
      await settled;
    }
  }
});
