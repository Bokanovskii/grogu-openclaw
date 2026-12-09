import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { root } from "../../src/infra/fs-safe.js";
import * as fetchGuard from "../../src/infra/net/fetch-guard.js";
import type { GuardedFetchOptions } from "../../src/infra/net/fetch-guard.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { openNativeSeatsEndpoint } from "../member-runtime/copilot-native-seats.mjs";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import type { SeatsAeroDiscovery } from "./seats-aero-mcp.js";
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
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic" }],
      async run(turn) {
        turn.captureSeatsAeroFlightProof?.("fixture-call", { body: "e30=" });
      },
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
  const verifyProofStream = async (ownerTest: boolean, exactVersion: boolean) => {
    const requestId = randomUUID();
    const created = await fetchApp("/chats", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: `Seats proof ${requestId}` }),
    });
    assert.equal(created.status, 200);
    const { chat } = await created.json();
    const chatRoute = `/chats/${chat.id}`;
    const streamed = await fetchApp(`${chatRoute}/turns`, {
      method: "POST",
      headers: {
        ...headers,
        ...(ownerTest && { "x-fixture-test-lane": "owner" }),
        "x-alcove-flight-proof": `${chat.id}/${exactVersion ? chat.version : "stale"}/${requestId}`,
      },
      body: JSON.stringify({ requestId, text: "Synthetic award search.", provider: "anthropic" }),
    });
    assert.equal(streamed.status, 200);
    const events = (await streamed.text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.filter(({ type }) => type === "flightProof"),
      ownerTest && exactVersion
        ? [{ type: "flightProof", requestId, callId: "fixture-call", body: "e30=" }]
        : [],
    );
    const readBack = await fetchApp(chatRoute, { headers });
    const current = (await readBack.json()).chat;
    assert.equal(
      (
        await fetchApp(chatRoute, {
          method: "DELETE",
          headers: { ...headers, "if-match": current.version },
        })
      ).status,
      204,
    );
  };
  await verifyProofStream(false, true);
  await verifyProofStream(true, false);
  await verifyProofStream(true, true);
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
  const catalog = Buffer.from(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: Array.from({ length: 28 }, (_, index) => ({
          name: index === 0 ? "find_deals" : `fixture_award_tool_${index}`,
          description: `Tool ${index} ${index === 0 ? "has a sample. " : ""}${"東京".repeat(640)}`,
          inputSchema: { type: "object" },
        })),
      },
    }),
  );
  const reflectedCredential = Buffer.from(bearer);
  const awardBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { structuredContent: { flights: [{ miles_price: 60_000, remaining_seats: 4 }] } },
  });
  const rankedFares = Array.from({ length: 200 }, (_, index) => ({
    flight_ref: `fixture-ref-${index}`,
    origin: "JFK",
    destination: "LHR",
    cabin: "business",
    departs_at: "2027-01-15T10:00:00-05:00",
    arrives_at: "2027-01-16T00:30:00Z",
    stops: 1,
    flights: "AA 100, BA 200",
    miles_price: 60_000 + index,
    mileage_program: "american",
    operating_carriers: ["AA", "BA"],
    taxes: "USD 34.00",
    duration_minutes: 560,
    minutes_old: 15,
    remaining_seats: index,
    amenities: [
      { flight: "AA 100", origin: "JFK", destination: "LHR", seat: "Long detail ".repeat(250) },
    ],
  }));
  const largeAwardBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { structuredContent: { flights: rankedFares, total: 200, next_offset: null } },
  });
  const largeDealBody = `data: ${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      structuredContent: { summary: "A sample." },
      content: [
        {
          type: "text",
          text: JSON.stringify({
            deals: rankedFares.slice(0, 15),
            status: "A sample.",
            total: 15,
          }),
        },
      ],
    },
  })}\n\n`;
  const duplicateDealPage = {
    deals: rankedFares.slice(0, 12).map(({ amenities: _amenities, ...row }) => row),
    total: 12,
  };
  const duplicateDealBody = (copies: number) =>
    `data: ${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        structuredContent: duplicateDealPage,
        content: Array.from({ length: copies }, () => ({
          type: "text",
          text: JSON.stringify(duplicateDealPage),
        })),
      },
    })}\n\n`;
  let largeFares = false;
  let duplicateDeals: string | undefined;
  let upstreamBody: ReadableStreamDefaultController<Uint8Array> | undefined;
  let unsafe = false;
  const fetchLoopback = globalThis.fetch;
  const mockFetch = t.mock.method(
    globalThis,
    "fetch",
    async (url: string | URL, init?: RequestInit) => {
      assert.equal(String(url), resource);
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${bearer}`);
      const { method, params } = JSON.parse(String(init?.body));
      if (method === "initialize") {
        return new Response(null, { status: 429 });
      }
      if (method === "tools/list") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            upstreamBody = controller;
            controller.enqueue(catalog.subarray(0, MEMBER_WORKER_CHUNK_BYTES + 1));
          },
        });
        return new Response(body, {
          headers: {
            "content-type": "application/json",
            "mcp-protocol-version": "2025-03-26",
            "mcp-session-id": unsafe ? reflectedCredential.toString() : "fixture-mcp-session",
          },
        });
      }
      if (params?.name === "get_flights") {
        const body = largeFares ? largeAwardBody : awardBody;
        return new Response(unsafe ? `${body}${bearer}` : body, {
          headers: { "content-type": "application/json" },
        });
      }
      if (params?.name === "find_deals") {
        return new Response(
          largeFares
            ? largeDealBody
            : (duplicateDeals ??
                `data: ${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  result: { content: [{ type: "text", text: "A sample." }] },
                })}\n\n`),
          { headers: { "content-type": "text/event-stream" } },
        );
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
  const proofBodies: string[] = [];
  const sampleFlags: (boolean | undefined)[] = [];
  let inlineBytes: number | undefined;
  const captureAwardCall = async (name = "get_flights") => {
    let status: number | undefined;
    const chunks: Buffer[] = [];
    for await (const frame of relaySeatsAeroMcp(
      {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: {} },
        }),
      },
      authority,
      signal,
      (call) => {
        sampleFlags.push(call.findDealsUsesSample);
        inlineBytes = call.inlineBytes;
      },
      undefined,
      ({ body }) => proofBodies.push(Buffer.from(body, "base64").toString("utf8")),
    )) {
      if (frame.phase === "status") {
        status = frame.status;
      } else if (frame.phase === "data") {
        chunks.push(Buffer.from(frame.data, "base64"));
      }
    }
    return { status, body: Buffer.concat(chunks) };
  };
  assert.equal((await captureAwardCall()).status, 200);
  assert.deepEqual(proofBodies, [awardBody]);
  unsafe = true;
  assert.equal((await captureAwardCall()).status, 502);
  assert.deepEqual(proofBodies, [awardBody]);
  unsafe = false;
  assert.equal((await captureAwardCall("find_deals")).status, 200);
  assert.deepEqual(proofBodies, [awardBody]);
  assert.equal(sampleFlags.at(-1), true);
  const smallDuplicate = duplicateDealBody(2);
  const largeDuplicate = duplicateDealBody(11);
  assert.ok(Buffer.byteLength(smallDuplicate) < 18 * 1024);
  assert.ok(Buffer.byteLength(largeDuplicate) > 48_000);
  for (const upstream of [smallDuplicate, largeDuplicate]) {
    duplicateDeals = upstream;
    const duplicateResult = await captureAwardCall("find_deals");
    assert.equal(duplicateResult.status, 200);
    assert.ok(duplicateResult.body.length <= 18 * 1024);
    assert.equal(inlineBytes, duplicateResult.body.length);
    const normalized = JSON.parse(duplicateResult.body.toString().replace(/^data: /u, "")).result;
    assert.ok(!("structuredContent" in normalized), "the relay sent the fare page twice");
    assert.deepEqual(JSON.parse(normalized.content[0].text), duplicateDealPage);
    assert.equal(normalized.content.length, 2);
    assert.match(normalized.content[1].text, /missing seat counts are unpublished/u);
  }
  duplicateDeals = undefined;
  largeFares = true;
  assert.ok(Buffer.byteLength(largeAwardBody) > 512 * 1024);
  for (const [tool, rowsKey] of [
    ["get_flights", "flights"],
    ["find_deals", "deals"],
  ] as const) {
    const delivered = await captureAwardCall(tool);
    assert.equal(delivered.status, 200);
    assert.ok(delivered.body.length <= 18 * 1024);
    const payload = JSON.parse(delivered.body.toString().replace(/^data: /u, ""));
    const body = JSON.parse(payload.result.content[0].text);
    const total = tool === "get_flights" ? 200 : 15;
    assert.equal(body.total, total);
    assert.ok(body[rowsKey].length >= 15);
    assert.equal(
      body.inline_omitted,
      tool === "get_flights" ? total - body[rowsKey].length : undefined,
    );
    assert.match(payload.result.content[1].text, /missing seat counts are unpublished/u);
    assert.deepEqual(
      body[rowsKey].map(
        ({ miles_price, remaining_seats }: { miles_price: number; remaining_seats: number }) => ({
          miles_price,
          remaining_seats,
        }),
      ),
      rankedFares.slice(0, body[rowsKey].length).map((row) => ({
        miles_price: row.miles_price,
        remaining_seats: row.remaining_seats,
      })),
    );
  }
  assert.deepEqual(proofBodies, [awardBody]);
  assert.equal(sampleFlags.at(-1), true);
  largeFares = false;
  const discovery: Pick<
    SeatsAeroDiscovery,
    "phase" | "httpStatus" | "relayStatus" | "reason" | "responseBytes" | "findDealsUsesSample"
  >[] = [];
  const turn = { id: randomUUID(), seatsAero: true, acceptingTools: true };
  const endpointLifetime = new AbortController();
  let holdResponseOpen = false;
  let exchange: Promise<void> | undefined;
  const endpoint = await openNativeSeatsEndpoint({
    getTurn: () => turn,
    signal: endpointLifetime.signal,
    publish(request: Parameters<typeof relaySeatsAeroMcp>[0] & { requestId: string }) {
      exchange = (async () => {
        if (holdResponseOpen) {
          const binding = { turnId: turn.id, requestId: request.requestId };
          await endpoint.accept({ ...binding, phase: "status", status: 200 });
          await endpoint.accept({ ...binding, phase: "data", data: "WA==" });
          return;
        }
        for await (const frame of relaySeatsAeroMcp(
          request,
          authority,
          signal,
          () => assert.fail("Discovery must not count as a provider tool call."),
          ({ phase, httpStatus, relayStatus, reason, responseBytes, findDealsUsesSample }) => {
            discovery.push({
              phase,
              httpStatus,
              relayStatus,
              reason,
              responseBytes,
              ...(findDealsUsesSample !== undefined && { findDealsUsesSample }),
            });
          },
          () => assert.fail("Vocabulary proof must not return raw data."),
        )) {
          await endpoint.accept({ ...frame, turnId: turn.id, requestId: request.requestId });
        }
      })();
      void exchange.catch(() => {});
    },
  });
  t.after(() => endpoint.close());
  const sdkRequest = (method: string) =>
    fetchLoopback(endpoint.config.url, {
      method: "POST",
      headers: endpoint.config.headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      signal: AbortSignal.timeout(5_000),
    });
  assert.equal((await sdkRequest("initialize")).status, 429);
  await exchange;
  assert.ok(catalog.length > MEMBER_WORKER_CHUNK_BYTES);
  const listed = await sdkRequest("tools/list");
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("mcp-session-id"), "fixture-mcp-session");
  assert.equal(listed.headers.get("mcp-protocol-version"), "2025-03-26");
  const reader = listed.body!.getReader();
  // The SDK sees verified bytes while the upstream body is still open.
  const firstChunk = await reader.read();
  assert.ok(!firstChunk.done && firstChunk.value.length > 0);
  upstreamBody!.enqueue(catalog.subarray(MEMBER_WORKER_CHUNK_BYTES + 1));
  upstreamBody!.close();
  const chunks = [firstChunk.value];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value);
  }
  assert.deepEqual(Buffer.concat(chunks), catalog);
  await exchange;

  unsafe = true;
  const unsafeResponse = await sdkRequest("tools/list");
  assert.equal(unsafeResponse.headers.get("mcp-session-id"), null);
  const unsafeReader = unsafeResponse.body!.getReader();
  const prefix = await unsafeReader.read();
  assert.ok(!prefix.done && prefix.value.length > 0);
  upstreamBody!.enqueue(reflectedCredential.subarray(0, 2));
  upstreamBody!.enqueue(reflectedCredential.subarray(2, 6));
  upstreamBody!.enqueue(reflectedCredential.subarray(6));
  upstreamBody!.close();
  const received = [prefix.value];
  await assert.rejects(async () => {
    for (let next = await unsafeReader.read(); !next.done; next = await unsafeReader.read()) {
      received.push(next.value);
    }
  }, TypeError);
  const safePrefix = Buffer.concat(received);
  assert.deepEqual(safePrefix, catalog.subarray(0, safePrefix.length));
  await exchange;
  assert.deepEqual(discovery, [
    {
      phase: "connect",
      httpStatus: 429,
      relayStatus: undefined,
      reason: "http_error",
      responseBytes: 0,
    },
    {
      phase: "list",
      httpStatus: 200,
      relayStatus: undefined,
      reason: undefined,
      responseBytes: catalog.length,
      findDealsUsesSample: true,
    },
    {
      phase: "list",
      httpStatus: 200,
      relayStatus: undefined,
      reason: "unsafe_response",
      responseBytes: MEMBER_WORKER_CHUNK_BYTES + 1 + reflectedCredential.length,
    },
  ]);
  // A native socket disconnect aborts this lifetime before teardown closes the endpoint.
  holdResponseOpen = true;
  const interrupted = await sdkRequest("tools/list");
  assert.equal(interrupted.status, 200);
  const drained = endpoint.waitForEnd(turn.id).then(() => true);
  assert.equal(await Promise.race([drained, nextEventLoopTurn(false)]), false);
  endpointLifetime.abort();
  assert.equal(await Promise.race([drained, nextEventLoopTurn(false)]), true);
  await interrupted.body?.cancel();
  const reported: { tool: string; httpStatus: number | null; relayStatus?: number }[] = [];
  const callSeats = async () => {
    let status: number | undefined;
    for await (const frame of relaySeatsAeroMcp(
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
    )) {
      if (frame.phase === "status") {
        status = frame.status;
      }
    }
    return status;
  };
  assert.equal(await callSeats(), 502);
  assert.deepEqual(await (await fetchApp(route, { headers })).json(), { state: "connected" });
  assert.equal(await callSeats(), 401);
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
