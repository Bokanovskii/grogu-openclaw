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
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

void test("Seats.aero OAuth requests narrow scopes and claims one session-pinned PKCE callback", async (t) => {
  const resource = "https://seats.aero/mcp";
  const issuer = "https://oauth.example.test";
  const redirect = "http://127.0.0.1:8989/oauth/callback";
  const scope = "seats.reference.read seats.awards.read";
  const bearer = "fixture-access";
  const calls: string[] = [];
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
            return reply({
              resource,
              authorization_servers: [issuer],
              scopes_supported: ["seats.account.read", "seats.awards.read", "seats.reference.read"],
            });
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
            assert.deepEqual(metadata.redirect_uris, [redirect]);
            return reply({ ...metadata, client_id: "fixture-client" }, 201);
          }
          case `${issuer}/token`: {
            const body = new URLSearchParams(String(options.init?.body));
            assert.equal(body.get("redirect_uri"), redirect);
            assert.equal(body.get("grant_type"), "authorization_code");
            const challenge = createHash("sha256")
              .update(body.get("code_verifier") ?? "")
              .digest("base64url");
            assert.equal(body.get("code"), challenge);
            await beforeTokenResponse();
            return reply({ access_token: bearer, token_type: "Bearer", expires_in: 3600 });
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
  const { createProtectedTravelTools } = await import("./travel-tools.js");
  const { createProtectedHttp } = await import("./http.js");
  const origin = "https://alcove.example.test";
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
  const route = "/personal-connections/seats-aero";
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
  const start = (extra?: Record<string, string>) =>
    fetchApp(route, { method: "POST", headers: { ...headers, ...extra }, body: "{}" });
  assert.equal((await start({ "x-fixture-test-lane": "owner" })).status, 404);
  const started = await start();
  assert.equal(started.status, 200, await started.clone().text());
  const first = await started.json();
  assert.ok(first.expiresAt > Date.now());
  const authorization = new URL(first.authorizationUrl);
  assert.equal(authorization.searchParams.get("scope"), scope);
  assert.equal(authorization.searchParams.get("redirect_uri"), redirect);
  const code = authorization.searchParams.get("code_challenge");
  const state = authorization.searchParams.get("state");
  assert.ok(code && state);
  const callback = `${redirect}?code=${code}&state=${state}`;
  const finish = (value: string, extra?: Record<string, string>) =>
    fetchApp(`${route}/complete`, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify({ callback: value }),
    });
  assert.equal((await finish(callback, { "x-fixture-session": "another-session" })).status, 409);
  assert.equal((await finish(callback.replace(state, "other-state"))).status, 400);
  assert.equal((await finish(callback, { origin: "https://other.example.test" })).status, 403);
  const completed = await finish(callback);
  assert.equal(completed.status, 200, await completed.clone().text());
  assert.deepEqual(await completed.json(), { state: "connected" });
  assert.equal((await finish(callback)).status, 409);
  assert.deepEqual(await (await fetchApp(route, { headers })).json(), {
    state: "connected",
  });
  assert.equal(calls.filter((url) => url === `${issuer}/token`).length, 1);

  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
    assert.equal(String(url), resource);
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${bearer}`);
    return new Response(null, { status: 401 });
  });
  const invocation = { signal: new AbortController().signal, assertCurrent: owner.assertCurrent };
  const travel = createProtectedTravelTools(stateDir)({
    ...invocation,
    revalidate: async () => owner.assertCurrent(),
    profileId: headers["x-grogu-profile"],
    travelEligible: true,
    sources: async () => assert.fail("A rejected call has no sources."),
  });
  assert.ok(travel);
  assert.match(await travel.execute({ action: "discover" }, invocation), /reconnect in Settings/u);
  assert.deepEqual(await (await fetchApp(route, { headers })).json(), { state: "reauthorize" });
  const reconnectResponse = await start();
  assert.equal(reconnectResponse.status, 200, await reconnectResponse.clone().text());
  const reconnect = new URL((await reconnectResponse.json()).authorizationUrl);
  const raw = reconnect.searchParams.get("code_challenge");
  assert.ok(raw);
  let logoutStatus: number | undefined;
  beforeTokenResponse = async () => {
    logoutStatus = (await fetchApp("/logout", { method: "POST", headers })).status;
  };
  assert.equal((await finish(raw)).status, 401);
  assert.equal(logoutStatus, 204);
  assert.deepEqual(
    await (
      await fetchApp(route, { headers: { ...headers, "x-fixture-session": "another-session" } })
    ).json(),
    { state: "reauthorize" },
  );
  assert.equal(calls.filter((url) => url === `${issuer}/token`).length, 2);
});
