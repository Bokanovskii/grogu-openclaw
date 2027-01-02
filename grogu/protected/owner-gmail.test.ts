import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  isProtectedPersonalConnectionsStatusV2,
  PROTECTED_OWNER_GMAIL_CALLBACK_PATH,
  PROTECTED_OWNER_GMAIL_CONNECTION_PATH,
  ProtectedOwnerGmailDisconnectSchema,
  ProtectedOwnerGmailSignInSchema,
} from "@openclaw/gateway-protocol/protected";
import { Value } from "typebox/value";
import { root } from "../../src/infra/fs-safe.js";
import type { GuardedFetchOptions } from "../../src/infra/net/fetch-guard.js";
import { createDeferredCore, type Deferred } from "../../src/shared/deferred.js";
import { recoverProtectedGmailCredentials } from "./gmail-credential-recovery.js";
import { openTestGmailCredentialStore } from "./gmail-credential-store.test-support.js";
import { readOwnerGmailOperator } from "./gmail-operator.js";
import { createProtectedHttp } from "./http.js";
import type { VerifiedProtectedIdentity } from "./identity.js";
import { serializeMainConnectorResult } from "./main-connector-tools/result.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import { createProtectedReleaseEntry } from "./release-entry.js";
import { createProtectedServer } from "./server.js";

type FetchGuard = typeof import("../../src/infra/net/fetch-guard.js").fetchWithSsrFGuard;
void test("installed owner Gmail composition signs in, privately searches, expires and disconnects", async (t) => {
  let fetchGuard: FetchGuard = async () => assert.fail("Gmail test transport is not configured.");
  t.mock.module("../../src/infra/net/fetch-guard.js", {
    exports: {
      fetchWithSsrFGuard: (options: GuardedFetchOptions) => fetchGuard(options),
    },
  });
  const setFetchGuard = (next: FetchGuard) => {
    fetchGuard = next;
  };
  await t.test("pre-pinned Google account", (scenario) =>
    exerciseOwnerGmail(scenario, false, setFetchGuard),
  );
  await t.test(
    "owner-only first sign-in enrollment keeps its pin after disconnect and restart",
    (scenario) => exerciseOwnerGmail(scenario, true, setFetchGuard),
  );
});

async function exerciseOwnerGmail(
  t: TestContext,
  enrollment: boolean,
  setFetchGuard: (guard: FetchGuard) => void,
) {
  const fixture = await openTestGmailCredentialStore(t);
  const ownerSubject = randomUUID();
  const otherSubject = randomUUID();
  const { profileId } = await fixture.add(ownerSubject);
  const other = await fixture.add(otherSubject);
  const { stateDir, issuer } = fixture;
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { mode: 0o700 });
  const origin = "https://chat.bokanovski.com";
  const callbackUrl = `${origin}${PROTECTED_OWNER_GMAIL_CALLBACK_PATH}`;
  const pinnedSub = "synthetic-pinned-sub";
  const expectedGoogleAddress = "synthetic-owner@example.test";
  const operator = {
    profileId,
    clientId: "synthetic.apps.googleusercontent.com",
    clientSecret: "synthetic-private-client-secret",
    ...(enrollment
      ? { enrollOnFirstSignIn: true, expectedGoogleAddress }
      : { googleAccountId: pinnedSub }),
  };
  const operatorFile = path.join(fixture.home, "owner-gmail-oauth.json");
  if (enrollment) {
    for (const invalid of [
      { ...operator, enrollOnFirstSignIn: false },
      { ...operator, googleAccountId: pinnedSub },
    ]) {
      await writeFile(operatorFile, JSON.stringify(invalid), { mode: 0o600 });
      await assert.rejects(
        readOwnerGmailOperator(fixture.keyPath),
        /configuration is unavailable/u,
      );
    }
  }
  await writeFile(operatorFile, JSON.stringify(operator), { mode: 0o600 });
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "synthetic-key" };
  const bearer = "synthetic-private-bearer";
  const refreshToken = "synthetic-private-refresh";
  let refreshFails = false;
  let refreshUnavailable = false;
  let refreshes = 0;
  const scopes = "openid email https://www.googleapis.com/auth/gmail.messages.readonly";
  let googleSub = pinnedSub;
  let email = expectedGoogleAddress;
  let emailVerified: unknown = true;
  let tokenHash = createHash("sha256")
    .update(bearer)
    .digest()
    .subarray(0, 16)
    .toString("base64url");
  let authorization: URL;
  let held: Deferred | undefined;
  let entered = Promise.withResolvers<void>();
  let aborted = Promise.withResolvers<void>();
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  const withUrl = (response: Response, url: string) => {
    Object.defineProperty(response, "url", { value: url });
    return response;
  };
  t.mock.method(globalThis, "fetch", async (resource: string, init?: RequestInit) => {
    if (resource.startsWith("http://127.0.0.1:")) {
      return realFetch(resource, init);
    }
    calls.push(resource);
    if (resource === "https://oauth2.googleapis.com/token") {
      const form = init?.body;
      assert.ok(form instanceof URLSearchParams);
      assert.equal(form.get("client_secret"), operator.clientSecret);
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), refreshToken);
        refreshes += 1;
        return withUrl(
          refreshUnavailable
            ? Response.json({ error: "backend_error" }, { status: 503 })
            : refreshFails
              ? Response.json({ error: "invalid_grant" }, { status: 400 })
              : Response.json({
                  access_token: bearer,
                  expires_in: 120,
                  scope: scopes,
                  token_type: "Bearer",
                }),
          resource,
        );
      }
      assert.equal(form.get("redirect_uri"), callbackUrl);
      const verifier = form.get("code_verifier");
      assert.ok(verifier);
      assert.equal(
        createHash("sha256").update(verifier).digest("base64url"),
        authorization.searchParams.get("code_challenge"),
      );
      if (held) {
        init?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        entered.resolve();
        await held.promise;
      }
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const input = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode({
        iss: "https://accounts.google.com",
        aud: operator.clientId,
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: googleSub,
        ...(enrollment ? { email, email_verified: emailVerified } : {}),
        nonce: authorization.searchParams.get("nonce"),
        at_hash: tokenHash,
      })}`;
      return Response.json({
        access_token: bearer,
        refresh_token: refreshToken,
        expires_in: 60,
        scope: scopes,
        token_type: "Bearer",
        id_token: `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`,
      });
    }
    if (resource === "https://www.googleapis.com/oauth2/v3/certs") {
      return Response.json({ keys: [jwk] });
    }
    assert.equal(resource, "https://oauth2.googleapis.com/revoke");
    const form = init?.body;
    assert.ok(form instanceof URLSearchParams);
    // Revoking the refresh token ends the whole offline grant.
    assert.equal(form.toString(), `token=${refreshToken}`);
    return new Response(null);
  });
  let oversized = false;
  let gmailHttpFailure = false;
  let approvalRequired = false;
  let mainRead = false;
  let expectedSearchPage: { query: string; pageToken?: string } | undefined;
  let threadRead: "matching" | "escaping-heavy" | "mismatched" | undefined;
  const threadId = "synthetic-private-thread-id";
  const requestState = '{"synthetic":"private-continuation"}';
  const choices = [
    { value: "DENY_ONCE", label: "Deny once" },
    { value: "ALLOW_ONCE", label: "Allow once" },
  ];
  const gmailRequests: number[] = [];
  setFetchGuard(async (options) => {
    options.beforeRequest?.();
    calls.push(options.url);
    assert.equal(options.url, "https://gmailmcp.googleapis.com/mcp/v1");
    assert.equal(new Headers(options.init?.headers).get("authorization"), `Bearer ${bearer}`);
    if (gmailHttpFailure) {
      return {
        response: Response.json({ error: { message: "private provider detail" } }, { status: 503 }),
        finalUrl: options.url,
        release: async () => {},
      };
    }
    const requestBody = options.init?.body;
    assert.ok(typeof requestBody === "string");
    const { id, params } = JSON.parse(requestBody);
    assert.equal(params.name, threadRead ? "get_thread" : "search_threads");
    assert.deepEqual(
      params.arguments,
      threadRead
        ? { threadId, messageFormat: "PLAIN_TEXT" }
        : mainRead
          ? {
              ...(expectedSearchPage ?? { query: "in:inbox newer_than:7d" }),
              pageSize: 10,
              view: "THREAD_VIEW_SUMMARY",
            }
          : { query: "is:unread", pageSize: 1, view: "THREAD_VIEW_MINIMAL" },
    );
    gmailRequests.push(id);
    if (approvalRequired && id === 1) {
      return {
        response: Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            resultType: "input_required",
            requestState,
            inputRequests: {
              approval_choice: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: "Synthetic provider prompt",
                  requestedSchema: {
                    type: "object",
                    required: ["approval_choice"],
                    properties: {
                      approval_choice: {
                        type: "string",
                        enum: choices.map((choice) => choice.value),
                        enumNames: choices.map((choice) => choice.label),
                      },
                    },
                  },
                },
              },
            },
          },
        }),
        finalUrl: options.url,
        release: async () => {},
      };
    }
    if (id === 2) {
      assert.equal(params.requestState, requestState);
      assert.deepEqual(params.inputResponses, {
        approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
      });
    }
    const thread = {
      id: threadId,
      messageCount: 1,
      messages: [
        {
          id: "synthetic-private-message-id",
          subject: "Example subject",
          sender: "Synthetic Sender",
          date: "2026-11-30T09:00:00Z",
          snippet: "Synthetic preview",
        },
      ],
    };
    return {
      response: Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          structuredContent: threadRead
            ? {
                id: threadRead === "mismatched" ? "different-thread" : threadId,
                messageCount: 6,
                messages: Array.from({ length: 6 }, () => ({
                  ...thread.messages[0],
                  plaintextBody:
                    threadRead === "escaping-heavy" ? "\\".repeat(5000) : "é".repeat(2500),
                  htmlBody: "<p>not projected</p>",
                })),
              }
            : {
                ...(expectedSearchPage &&
                  !expectedSearchPage.pageToken && {
                    nextPageToken: "synthetic-next-page",
                  }),
                threads: oversized
                  ? Array.from({ length: 11 }, () => thread)
                  : expectedSearchPage && !expectedSearchPage.pageToken
                    ? Array.from({ length: 10 }, (_, index) => ({
                        ...thread,
                        id: `search-thread-${index}`,
                        messages: [
                          {
                            ...thread.messages[0],
                            subject: "\\".repeat(256),
                            sender: "\\".repeat(256),
                            snippet: "\\".repeat(256),
                          },
                        ],
                      }))
                    : mainRead
                      ? [
                          thread,
                          {
                            id: "preview-without-metadata",
                            messages: [{ id: "message-without-metadata" }],
                          },
                        ]
                      : [thread],
              },
        },
      }),
      finalUrl: options.url,
      release: async () => {},
    };
  });
  const { createOwnerGmail } = await import("./owner-gmail.js");
  const provisioned = await readOwnerGmailOperator(fixture.keyPath);
  assert.ok(provisioned);
  const offlineOwner = { profileId, clientId: operator.clientId };
  await fixture.stop();
  await fixture.start(offlineOwner);
  const sessionExpiresAt = Date.now() + 900_000;
  const options = {
    origin,
    accessIssuer: issuer,
    ownerSubject,
    directory: { issuer, allowedSubjects: [ownerSubject, otherSubject] },
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request: Request): Promise<VerifiedProtectedIdentity> => {
      const subject = request.headers.get("x-test-subject") ?? ownerSubject;
      const login = request.headers.get("x-test-login") ?? "first";
      return {
        issuer,
        subject,
        kind: login === "development" ? "development" : "human",
        sessionId: createHash("sha256").update(`${subject}:${login}`).digest("hex"),
        expiresAt: sessionExpiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: 3,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {
        assert.fail("Gmail must not run a model turn.");
      },
    },
  } satisfies Parameters<typeof createProtectedHttp>[0];
  const disabled = createProtectedHttp(options);
  let app = disabled;
  const runtime = createProtectedServer(origin, (request) => app.fetch(request));
  const listen = async (server: typeof runtime) => {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  const runtimeUrl = await listen(runtime);
  const entry = createProtectedReleaseEntry({ origin, runtimeUrl, fetch: realFetch });
  const server = createProtectedServer(origin, (request) => entry.fetch(request));
  t.after(async () => {
    held?.resolve();
    await app.shutdown();
    if (app !== disabled) {
      await disabled.shutdown();
    }
    await Promise.all(
      [server, runtime].map(
        (listener) =>
          new Promise<void>((resolve) => {
            listener.close(() => resolve());
            listener.closeAllConnections();
          }),
      ),
    );
  });
  const url = await listen(server);
  const send = (
    endpoint: string,
    method = "GET",
    headers: Record<string, string> = {},
    body?: object,
  ) =>
    realFetch(`${url}${endpoint}`, {
      method,
      redirect: "manual",
      headers: {
        "x-grogu-profile": profileId,
        ...(method === "GET" ? {} : { origin }),
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const capture: Record<string, unknown> = {};
  const record = async (name: string, response: Response, expected: number) => {
    assert.equal(response.status, expected, name);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const raw = await response.text();
    assert.doesNotMatch(
      raw,
      /synthetic-(?:private|pinned|owner)|different-google-account|another-account@example\.test|renamed-owner@example\.test|not released/,
    );
    const body: unknown =
      raw && response.headers.get("content-type")?.startsWith("application/json")
        ? JSON.parse(raw)
        : raw;
    capture[name] = {
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      contentType: response.headers.get("content-type"),
      location: response.headers.get("location"),
      referrerPolicy: response.headers.get("referrer-policy"),
      body,
    };
    return body;
  };
  let ownerGmail: ReturnType<typeof createOwnerGmail> | undefined;
  const replaceApp = () => {
    ownerGmail = createOwnerGmail({ origin, operator: provisioned, store: fixture.store });
    app = createProtectedHttp({ ...options, ownerGmail });
  };
  const route = PROTECTED_OWNER_GMAIL_CONNECTION_PATH;
  const callback = () =>
    `${PROTECTED_OWNER_GMAIL_CALLBACK_PATH}?state=${authorization.searchParams.get("state")}&code=synthetic-code`;
  const browser = { "sec-fetch-site": "cross-site" };
  const sendBrowserCallback = (endpoint: string, extra: Record<string, string> = {}) =>
    realFetch(`${url}${endpoint}`, {
      headers: { ...browser, ...extra },
      redirect: "manual",
    });
  const start = async () => {
    const result = await record("start", await send(route, "POST"), 200);
    assert.ok(Value.Check(ProtectedOwnerGmailSignInSchema, result));
    authorization = new URL(result.authorizationUrl);
    assert.equal(authorization.origin, "https://accounts.google.com");
    assert.equal(authorization.searchParams.get("redirect_uri"), callbackUrl);
    assert.equal(authorization.searchParams.get("scope"), scopes);
    assert.equal(authorization.searchParams.get("access_type"), "offline");
    assert.equal(authorization.searchParams.get("prompt"), "consent");
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    for (const key of ["state", "nonce", "code_challenge"]) {
      assert.equal(authorization.searchParams.get(key)?.length, 43);
    }
    // Keep the live synthetic attempt out of the frontend evidence.
    const sanitized = new URL(authorization);
    for (const key of ["state", "nonce", "code_challenge"]) {
      sanitized.searchParams.set(key, "REDACTED");
    }
    capture.start = {
      ...(capture.start as object),
      body: { ...result, authorizationUrl: sanitized.href },
    };
  };
  const finish = async (name: string, endpoint: string, outcome: string, extra = {}) => {
    const response = await sendBrowserCallback(endpoint, extra);
    assert.equal(
      response.headers.get("location"),
      `/?gmailSignIn=${outcome}`,
      `${name}; provider calls: ${calls.join(", ")}`,
    );
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    await record(name, response, 303);
  };
  const status = async (state: string) => {
    const response = await send("/api/protected/v1/personal-connections/status");
    const result = await record(`status-${state}`, response, 200);
    assert.ok(isProtectedPersonalConnectionsStatusV2(result));
    assert.deepEqual(result.connections, [
      {
        id: "owner-gmail",
        kind: "gmail",
        state,
        ...(state === "connected" ? {} : { nextStep: { kind: "sign_in" } }),
      },
    ]);
  };
  const me = async (name: string, advertised: boolean, headers = {}) => {
    const response = await send("/api/protected/v1/me", "GET", headers);
    assert.equal(response.status, 200);
    const { capabilities: received } = await response.json();
    assert.equal(received.ownerGmailConnection, advertised ? true : undefined);
    capture[name] = {
      status: response.status,
      capabilities: {
        ownerGmailConnection: received.ownerGmailConnection,
        foregroundGmailSearch: received.foregroundGmailSearch,
        personalConnectionsStatusV2: received.personalConnectionsStatusV2,
      },
    };
  };
  await me("me-default-off", false);
  await record("start-default-off", await send(route, "POST"), 404);
  replaceApp();
  await me("me-owner", true);
  const otherHeaders = { "x-test-subject": otherSubject, "x-grogu-profile": other.profileId };
  await me("me-other-member", false, otherHeaders);
  await record("start-other-member", await send(route, "POST", otherHeaders), 404);
  await record(
    "start-development",
    await send(route, "POST", { "x-test-login": "development" }),
    404,
  );
  await record(
    "disconnect-wrong-profile",
    await send(route, "DELETE", { "x-grogu-profile": other.profileId }),
    403,
  );
  await record("start-cross-origin", await send(route, "POST", { origin: issuer }), 403);
  await record(
    "start-client-selected-account",
    await send(route, "POST", {}, { account: "other" }),
    400,
  );
  await status("disconnected");
  if (enrollment) {
    email = "another-account@example.test";
    await start();
    await finish("callback-wrong-verified-email", callback(), "failed");
    email = expectedGoogleAddress;
    emailVerified = "true";
    await start();
    await finish("callback-unverified-email", callback(), "failed");
    emailVerified = true;
    await status("disconnected");

    await start();
    held = createDeferredCore();
    const pending = finish("callback-first-enrollment-disconnect-race", callback(), "failed");
    await entered.promise;
    const stop = send(route, "DELETE");
    await aborted.promise;
    held.resolve();
    await pending;
    assert.equal((await stop).status, 200);
    held = undefined;
    entered = Promise.withResolvers<void>();
    aborted = Promise.withResolvers<void>();
    assert.equal(await fixture.store.read({ profileId, connectionId: "owner-gmail" }), undefined);
    calls.length = 0;
  }
  await start();
  await record(
    "callback-ambiguous",
    await sendBrowserCallback(`${callback()}&code=duplicate`),
    400,
  );
  await finish(
    "callback-wrong-state",
    callback().replace(/state=[^&]+/u, `state=${"A".repeat(43)}`),
    "failed",
  );
  await finish("callback-other-login", callback(), "failed", { "x-test-login": "second" });
  assert.deepEqual(calls, []);
  await finish("callback-success", callback(), "connected");
  await finish("callback-replay", callback(), "failed");
  assert.equal(calls.length, 2);
  await status("connected");
  assert.ok(ownerGmail);
  const delegated = await ownerGmail.delegateAccess(new AbortController().signal);
  assert.equal(delegated.status, "granted");
  assert.deepEqual(Object.keys(delegated).toSorted(), ["accessToken", "expiresAt", "status"]);
  await record("start-already-connected", await send(route, "POST"), 503);
  const searchRoute = "/api/protected/v1/personal-connections/gmail-search";
  const search = () => send(searchRoute, "POST", {}, { query: "is:unread", limit: 1 });
  const result = await record("bounded-private-search", await search(), 200);
  assert.deepEqual(JSON.parse(String(result)), {
    kind: "result",
    threads: [{ subject: "Example subject", messageCount: 1 }],
  });
  if (!enrollment) {
    const slot = { profileId, connectionId: "owner-gmail" };
    const before = await fixture.store.read(slot);
    assert.ok(before?.credential);
    approvalRequired = true;
    // Google asks for approval on every read; the adapter grants this read only.
    let requestStart = gmailRequests.length;
    const approvedSearch = await search();
    assert.equal(approvedSearch.status, 200);
    assert.equal(approvedSearch.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    assert.deepEqual(JSON.parse(await approvedSearch.text()), {
      kind: "result",
      threads: [{ subject: "Example subject", messageCount: 1 }],
    });
    assert.deepEqual(gmailRequests.slice(requestStart), [1, 2]);
    fixture.store.assertCurrent(slot, before.version);
    // Owner chats and automations answer Google's per-read approval themselves.
    mainRead = true;
    requestStart = gmailRequests.length;
    assert.ok(ownerGmail);
    // The shared connector binding can outlive its original turn-bound deadline.
    let refuseLoginAfterRequest: number | undefined;
    const lateTurn = {
      profileId,
      sessionHash: "synthetic-main-session",
      runId: "synthetic-main-run",
      signal: new AbortController().signal,
      expiresAt: Date.now() - 1,
      assertCurrent: () => undefined,
      revalidate: async () => {
        if (
          refuseLoginAfterRequest !== undefined &&
          gmailRequests.length > refuseLoginAfterRequest
        ) {
          throw new Error("Synthetic private login failure");
        }
      },
    };
    const mainInbox = await ownerGmail.prepareMainInboxRead(lateTurn);
    assert.ok(mainInbox);
    const proof: unknown[] = [];
    const recordProof = (sample: unknown) => proof.push(sample);
    assert.deepEqual(JSON.parse(await mainInbox.read(undefined, undefined, recordProof)), {
      threads: [
        {
          subject: "Example subject",
          messageCount: 1,
          threadId,
          from: "Synthetic Sender",
          date: "2026-11-30T09:00:00Z",
          snippet: "Synthetic preview",
        },
        {
          subject: null,
          messageCount: null,
          threadId: "preview-without-metadata",
          from: null,
          date: null,
          snippet: null,
        },
      ],
    });
    assert.deepEqual(gmailRequests.slice(requestStart), [1, 2]);
    refuseLoginAfterRequest = gmailRequests.length;
    await assert.rejects(mainInbox.read(undefined, undefined, recordProof), {
      gmailReadFailure: "gmail-read-authority-login",
      message: "Alcove could not confirm access to Gmail for this read. Try again.",
    });
    assert.deepEqual(gmailRequests.slice(refuseLoginAfterRequest), [1]);
    refuseLoginAfterRequest = undefined;
    const query = 'from:alerts@example.test subject:"Example" before:2026/12/01';
    expectedSearchPage = { query };
    const pageText = await mainInbox.read(undefined, { query });
    const page = JSON.parse(pageText);
    assert.equal(page.nextPageToken, "synthetic-next-page");
    assert.deepEqual(
      page.threads.map((match: { threadId: string }) => match.threadId),
      Array.from({ length: 10 }, (_, index) => `search-thread-${index}`),
    );
    assert.ok(
      Buffer.byteLength(serializeMainConnectorResult({ status: "ok", text: pageText })) <=
        MEMBER_WORKER_TOOL_RESULT_BYTES,
    );
    expectedSearchPage = { query, pageToken: page.nextPageToken };
    const next = JSON.parse(await mainInbox.read(undefined, expectedSearchPage));
    assert.equal(next.nextPageToken, undefined);
    assert.equal(next.threads[0].threadId, threadId);
    expectedSearchPage = undefined;
    requestStart = gmailRequests.length;
    threadRead = "matching";
    const opened = JSON.parse(await mainInbox.read(undefined, threadId, recordProof));
    assert.equal(opened.threadId, threadId);
    assert.equal(opened.messageCount, 6);
    assert.equal(opened.messagesTruncated, true);
    assert.equal(opened.messages.length, 5);
    assert.deepEqual(opened.messages[0], {
      subject: "Example subject",
      from: "Synthetic Sender",
      date: "2026-11-30T09:00:00Z",
      body: "é".repeat(2048),
      bodyTruncated: true,
    });
    assert.equal(
      opened.messages.reduce(
        (bytes: number, item: { body: string }) => bytes + Buffer.byteLength(item.body),
        0,
      ),
      6144,
    );
    assert.deepEqual(gmailRequests.slice(requestStart), [1, 2]);
    threadRead = "escaping-heavy";
    const escaped = await mainInbox.read(undefined, threadId);
    assert.ok(
      Buffer.byteLength(serializeMainConnectorResult({ status: "ok", text: escaped })) <=
        MEMBER_WORKER_TOOL_RESULT_BYTES,
    );
    assert.ok(JSON.parse(escaped).messages[0].body.startsWith("\\"));
    assert.equal(JSON.parse(escaped).messages[0].bodyTruncated, true);
    threadRead = "mismatched";
    await assert.rejects(mainInbox.read(undefined, threadId, recordProof), {
      gmailReadFailure: "gmail-read-schema-mismatch",
    });
    assert.deepEqual(proof, [
      { kind: "search", entries: 2, senderPresent: 1, subjectPresent: 1, datePresent: 1, threadId },
      { kind: "read", threadId },
    ]);
    threadRead = undefined;
    gmailHttpFailure = true;
    await assert.rejects(mainInbox.read(), {
      gmailReadFailure: "gmail-read-http-503",
    });
    gmailHttpFailure = false;
    oversized = true;
    await assert.rejects(mainInbox.read(), {
      message: "Gmail answered with a response that could not be read. Try again.",
    });
    oversized = false;
    mainRead = false;
    approvalRequired = false;
  }
  oversized = true;
  assert.deepEqual(
    JSON.parse(String(await record("oversized-provider-page", await search(), 200))),
    {
      kind: "unavailable",
    },
  );
  await app.shutdown();
  await fixture.stop();
  await fixture.start(offlineOwner);
  replaceApp();
  await status("connected");
  const prepareMainRead = () => {
    assert.ok(ownerGmail);
    return ownerGmail.prepareMainInboxRead({
      profileId,
      sessionHash: "synthetic-main-session",
      runId: "synthetic-main-run",
      signal: new AbortController().signal,
      assertCurrent: () => undefined,
      revalidate: async () => undefined,
    });
  };
  const authority = JSON.parse(await readFile(fixture.authorityPath, "utf8"));
  const [, device, inode] = authority.file.split(":");
  const writeAuthority = (file: string) =>
    writeFile(fixture.authorityPath, JSON.stringify({ ...authority, file }), { mode: 0o600 });
  // A reboot renumbers the APFS device; the same database file stays authoritative.
  await writeAuthority(`file:${BigInt(device) + 1n}:${inode}`);
  await status("connected");
  // Another physical file stays refused, as a classified read failure rather than "unclassified".
  await writeAuthority(`file:${device}:${BigInt(inode) + 1n}`);
  await assert.rejects(prepareMainRead(), {
    connectorReadStage: "credential-unavailable",
    message:
      "Alcove could not open the saved Gmail sign-in (grant). Try again, or reconnect Gmail in Alcove Settings if it keeps failing.",
  });
  await writeAuthority(authority.file);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // The stored offline grant renews itself after a Gateway restart.
  t.mock.timers.tick(61_000);
  await status("connected");
  assert.equal(refreshes, 1);
  refreshFails = true;
  t.mock.timers.tick(121_000);
  await status("reauthorization_required");
  assert.equal(refreshes, 2);
  // Owner chat reads name the exact refresh failure instead of a generic sign-in message.
  await assert.rejects(prepareMainRead(), {
    connectorReadStage: "refresh-failed",
    message:
      "Google would not renew the Gmail sign-in (invalid_grant, HTTP 400). Reconnect Gmail in Alcove Settings.",
  });
  refreshUnavailable = true;
  await assert.rejects(prepareMainRead(), {
    connectorReadStage: "refresh-failed",
    message:
      "Google could not renew the Gmail sign-in right now (http-error, HTTP 503). Try again.",
  });
  refreshUnavailable = false;
  assert.equal(refreshes, 4);
  await start();
  const expiredCallback = callback();
  const beforeExpired = calls.length;
  t.mock.timers.tick(301_000);
  await finish("callback-expired", expiredCallback, "failed");
  assert.equal(calls.length, beforeExpired);
  await start();
  googleSub = "different-google-account";
  await finish("callback-wrong-google-account", callback(), "failed");
  await status("reauthorization_required");
  await start();
  googleSub = pinnedSub;
  const originalHash = tokenHash;
  tokenHash = "mismatched-hash";
  await finish("callback-wrong-token-binding", callback(), "failed");
  tokenHash = originalHash;
  refreshFails = false;
  const disconnect = await record("disconnect", await send(route, "DELETE"), 200);
  assert.ok(Value.Check(ProtectedOwnerGmailDisconnectSchema, disconnect));
  assert.equal(disconnect.providerRevocation, "confirmed");
  await status("disconnected");
  if (enrollment) {
    await app.shutdown();
    await fixture.stop();
    await assert.rejects(
      recoverProtectedGmailCredentials(stateDir, async () => {
        assert.fail("Recovery must not reach a publisher that could erase the enrollment pin.");
      }),
      /pin-preserving recovery/u,
    );
    await fixture.start(offlineOwner);
    replaceApp();
    await status("disconnected");
    await start();
    googleSub = "different-google-account";
    await finish("callback-pinned-sub-mismatch-after-restart", callback(), "failed");
    await status("disconnected");
    await start();
    googleSub = pinnedSub;
    // A changed Google address is not authority once the immutable subject is pinned.
    email = "renamed-owner@example.test";
    await finish("callback-original-sub-after-restart", callback(), "connected");
    await status("connected");
    assert.equal((await send(route, "DELETE")).status, 200);
  }
  await start();
  held = createDeferredCore();
  const pending = finish("callback-disconnect-race", callback(), "failed");
  await entered.promise;
  const stop = send(route, "DELETE");
  await aborted.promise;
  held.resolve();
  await pending;
  assert.equal((await stop).status, 200);
  held = undefined;
  await status("disconnected");
  await start();
  held = createDeferredCore();
  entered = Promise.withResolvers<void>();
  aborted = Promise.withResolvers<void>();
  const drainingCallback = finish("callback-disable-race", callback(), "failed");
  await entered.promise;
  await entry.control("begin");
  await record("callback-entry-maintenance", await sendBrowserCallback(callback()), 503);
  const drain = app.drainUserRequests();
  await aborted.promise;
  held.resolve();
  await drainingCallback;
  assert.deepEqual(await drain, { drained: true, remainingUserRequests: 0 });
  const runtimeMaintenance = await realFetch(`${runtimeUrl}${callback()}`, {
    headers: browser,
    redirect: "manual",
  });
  await record("callback-runtime-maintenance", runtimeMaintenance, 503);
  const captureFile = process.env.OPENCLAW_OWNER_GMAIL_CAPTURE_FILE;
  if (captureFile && !enrollment) {
    await writeFile(captureFile, `${JSON.stringify({ callbackUrl, capture }, null, 2)}\n`, {
      mode: 0o600,
    });
  }
}
