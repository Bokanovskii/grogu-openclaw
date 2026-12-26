import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileLogTransport } from "../../src/logging/logger-file-transport.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import {
  encodeProtectedClientFailure,
  protectedApiFieldHeader,
  protectedApiReasonHeader,
  protectedApiResponseReason,
  protectedClientFailureHeader,
  readProtectedApiResponses,
} from "./api-response-outcomes.js";
import { createProtectedReleaseEntry } from "./release-entry.js";
import { createProtectedServer } from "./server.js";

void test("API Health counts only final non-success responses without identifiers", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "alcove-api-outcomes-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await mkdir(join(stateDir, "logs"));
  const origin = "https://alcove.example";
  const listen = async (server: ReturnType<typeof createProtectedServer>) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  const runtime = createProtectedServer(
    origin,
    async (request) => {
      const requestPath = new URL(request.url).pathname;
      if (request.method === "DELETE") {
        throw new Error("Synthetic private handler error.");
      }
      if (requestPath === "/api/protected/v1/client-errors") {
        const rejection = encodeProtectedClientFailure(await request.json());
        return new Response(null, {
          status: rejection ? 204 : 400,
          headers: rejection
            ? { [protectedClientFailureHeader]: rejection }
            : { [protectedApiReasonHeader]: "invalid_request" },
        });
      }
      if (requestPath.endsWith("/turns")) {
        return new Response(null, {
          status: 400,
          headers: {
            [protectedApiReasonHeader]: "invalid_request",
            [protectedApiFieldHeader]: request.headers.get("x-test-field") ?? "",
          },
        });
      }
      if (requestPath.endsWith("/me")) {
        return new Response(null, {
          status: 304,
          headers: { [protectedApiReasonHeader]: "secret" },
        });
      }
      if (requestPath === "/request-access/api/status") {
        return new Response(null, {
          status: 404,
          headers: { [protectedApiReasonHeader]: "not_found" },
        });
      }
      return new Response(null, { status: 204 });
    },
    undefined,
    "runtime-proxy",
    stateDir,
  );
  const runtimeUrl = await listen(runtime);
  const front = createProtectedReleaseEntry({
    origin,
    runtimeUrl,
    fetch,
    initialMaintenance: false,
  });
  const entryUrl = await listen(
    createProtectedServer(origin, front.fetch, undefined, "entry", stateDir),
  );

  for (const [route, method, status] of [
    ["/api/protected/v1/chats/private-chat-id?secret=private-query", "DELETE", 500],
    ["/api/protected/v1/some-private-path", "GET", 204],
    ["/api/protected/v1/me", "GET", 304],
    ["/request-access/api/status", "GET", 404],
  ] as const) {
    const response = await fetch(`${entryUrl}${route}`, { method, redirect: "manual" });
    assert.equal(response.status, status);
    assert.equal(response.headers.has(protectedApiReasonHeader), false);
    await response.body?.cancel();
  }
  // The runtime names the rejected request field; the entry logs only a well-formed name.
  for (const field of ["text", "private-value!"]) {
    const response = await fetch(`${entryUrl}/api/protected/v1/chats/private-chat-id/turns`, {
      method: "POST",
      headers: { "x-test-field": field },
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.has(protectedApiFieldHeader), false);
    await response.body?.cancel();
  }
  const report = {
    method: "GET",
    path: "/api/protected/v1/chats/private-chat-id?secret=private-query",
    status: 200,
    schemaPath: "/chat/activity/3/details/private-key/reason",
    error: "Expected union value \u2014 tool_reported_error",
    build: "f2bae188ea5a",
  };
  const streamReport = {
    id: "5b0c2d4e-1f2a-4b3c-8d4e-5f6a7b8c9d0e",
    kind: "stream",
    reason: "schema_mismatch",
    method: "POST",
    path: "/api/protected/v1/chats/private-chat-id/turns",
    status: 200,
    schemaPath: "/text",
    error: "delta event: must be string",
    build: "f2bae188ea5a",
    clientAt: 1_766_000_000_000,
    count: 3,
    requestId: "8f0c2d4e-turn-request",
  };
  const crashReport = {
    id: "6c1d3e5f-2a3b-4c5d-9e6f-7a8b9c0d1e2f",
    kind: "crash",
    reason: "uncaught_error",
    error: "TypeError",
    build: "f2bae188ea5a",
  };
  const connectionReport = {
    kind: "connection",
    reason: "network_error",
    method: "POST",
    path: "/api/protected/v1/chats/private-chat-id/turns",
    error: "TypeError",
    build: "f2bae188ea5a",
  };
  const layout = {
    scrollHeight: 1600,
    clientHeight: 800,
    scrollTop: -2,
    paddingBottom: 18,
    lastContentBottom: 1100,
    composerTop: 740,
    viewportHeight: 800,
    viewportTop: -10,
    streaming: false,
    visible: true,
    lowest: "measurement_frame",
  };
  const layoutWithFrame = { ...layout, frameTop: -20, frameHeight: 24 };
  const layoutReport = {
    kind: "layout",
    reason: "transcript_overflow",
    error: "TranscriptOverflow",
    build: "f2bae188ea5a",
    layout,
  };
  for (const [input, status] of [
    [report, 204],
    [streamReport, 204],
    // A queued record resent after a lost 204 is accepted again but counted once.
    [{ ...streamReport, count: 9 }, 204],
    [crashReport, 204],
    [connectionReport, 204],
    [layoutReport, 204],
    [
      {
        ...layoutReport,
        text: "private-text",
        layout: { ...layoutWithFrame, text: "private-text" },
      },
      204,
    ],
    [{ ...layoutReport, layout: { ...layout, scrollHeight: 1_000_000_000 } }, 400],
    [{ ...layoutReport, layout: { ...layout, scrollTop: -0.5 } }, 400],
    [{ ...layoutReport, layout: { ...layout, frameHeight: 24 } }, 400],
    [{ ...layoutReport, layout: { ...layout, streaming: 0 } }, 400],
    [{ ...layoutReport, layout: { ...layout, lowest: "private-element" } }, 400],
    [{ ...layoutReport, error: "private-error" }, 400],
    [{ ...layoutReport, requestId: "private-request" }, 400],
    [{ ...report, build: "private build" }, 400],
    [{ ...streamReport, count: 0 }, 400],
    [{ ...streamReport, requestId: "has spaces in it" }, 400],
    [{ ...streamReport, reason: "secret_reason" }, 400],
    [{ ...crashReport, error: "Cannot read private-value" }, 400],
    [{ ...crashReport, path: "/api/protected/v1/me" }, 400],
    [{ ...connectionReport, status: 502 }, 400],
  ] as const) {
    const response = await fetch(`${entryUrl}/api/protected/v1/client-errors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.has(protectedClientFailureHeader), false);
    await response.body?.cancel();
  }
  front.stop();
  const refused = await fetch(`${entryUrl}/api/protected/v1/chats/another-private-id`, {
    method: "DELETE",
  });
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.has(protectedApiReasonHeader), false);
  await refused.body?.cancel();
  await fileLogTransport.flush();
  const outcomeLog = await readFile(join(stateDir, "logs", "api-response-outcomes.log"), "utf8");
  assert.doesNotMatch(outcomeLog, /private-|secret/u);
  const lines = outcomeLog.split("\n");
  assert.deepEqual(
    lines
      .filter((line) => line.includes('"kind":"layout"'))
      .map((line) => (JSON.parse(line) as { layout: unknown }).layout),
    [layout, layoutWithFrame],
  );
  assert.deepEqual(
    lines
      .filter((line) => line.includes('"reason":"invalid_request"') && line.includes("/turns"))
      .map((line) => (JSON.parse(line) as { field?: string }).field),
    ["text", undefined],
  );
  // A row the #1774 recorder wrote before client failures had their own record.
  await appendFile(
    join(stateDir, "logs", "api-response-outcomes.log"),
    `${JSON.stringify({ at: Date.now(), method: "GET", route: "/api/protected/v1/me", status: 200, schemaPath: "/name", error: "must be string", build: "dev", reason: "client_response_rejected", latencyMs: 0 })}\n`,
  );
  const result = await readProtectedApiResponses(stateDir, 0, Date.now());
  assert.ok(result.oldestRecordedAt);
  assert.equal(result.dropped, false);
  const { groups, clientFailures } = result;
  assert.ok(
    groups.every(({ maxLatencyMs }) => Number.isSafeInteger(maxLatencyMs) && maxLatencyMs >= 0),
  );
  assert.deepEqual(
    groups.map(({ maxLatencyMs: _latency, ...group }) => group),
    [
      {
        method: "DELETE",
        route: "/api/protected/v1/chats/:chat",
        status: 500,
        reason: "operation_failed",
        count: 1,
      },
      {
        method: "GET",
        route: "/api/protected/v1/me",
        status: 304,
        reason: "http_status",
        count: 1,
      },
      {
        method: "GET",
        route: "/request-access/api/status",
        status: 404,
        reason: "not_found",
        count: 1,
      },
      {
        method: "POST",
        route: "/api/protected/v1/chats/:chat/turns",
        status: 400,
        reason: "invalid_request",
        count: 2,
      },
      {
        method: "POST",
        route: "/api/protected/v1/client-errors",
        status: 400,
        reason: "invalid_request",
        count: 14,
      },
      {
        method: "DELETE",
        route: "/api/protected/v1/chats/:chat",
        status: 503,
        reason: "service_maintenance",
        count: 1,
      },
    ],
  );
  assert.deepEqual(
    clientFailures.map(({ lastAt, ...group }) => {
      assert.ok(Number.isSafeInteger(lastAt));
      return group;
    }),
    [
      {
        kind: "response",
        reason: "schema_mismatch",
        error: "Expected union value ? tool_reported_error",
        method: "GET",
        route: "/api/protected/v1/chats/:chat",
        status: 200,
        schemaPath: "/chat/activity/:n/details/:key/reason",
        build: "f2bae188ea5a",
        count: 1,
      },
      {
        kind: "stream",
        reason: "schema_mismatch",
        error: "delta event: must be string",
        method: "POST",
        route: "/api/protected/v1/chats/:chat/turns",
        status: 200,
        schemaPath: "/text",
        requestId: "8f0c2d4e-turn-request",
        build: "f2bae188ea5a",
        count: 3,
      },
      {
        kind: "crash",
        reason: "uncaught_error",
        error: "TypeError",
        build: "f2bae188ea5a",
        count: 1,
      },
      {
        kind: "connection",
        reason: "network_error",
        error: "TypeError",
        method: "POST",
        route: "/api/protected/v1/chats/:chat/turns",
        build: "f2bae188ea5a",
        count: 1,
      },
      { ...layoutReport, layout: layoutWithFrame, count: 2 },
      {
        kind: "response",
        reason: "schema_mismatch",
        error: "must be string",
        method: "GET",
        route: "/api/protected/v1/me",
        status: 200,
        schemaPath: "/name",
        build: "dev",
        count: 1,
      },
    ],
  );
});

void test("response settlement covers bodyless replies, handler errors, and disconnected requests", async (t) => {
  const entered = createDeferredCore<void>();
  const resume = createDeferredCore<void>();
  const disconnected = createDeferredCore<void>();
  const settled = new Map<string, () => void>();
  const server = createProtectedServer("https://alcove.example", async (request, onSettled) => {
    const path = new URL(request.url).pathname;
    onSettled(() => settled.get(path)!());
    if (path === "/error") {
      throw new Error("Synthetic handler error");
    }
    if (path === "/stream-error") {
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("Synthetic stream error"));
          },
        }),
      );
    }
    if (path === "/disconnect") {
      request.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
      entered.resolve();
      await resume.promise;
      return new Response(
        new ReadableStream({
          cancel() {
            bodyCanceled = true;
          },
        }),
      );
    }
    return new Response(null, { status: 204 });
  });
  let bodyCanceled = false;
  const transportClosed = new Set<string>();
  server.prependListener("request", (incoming, outgoing) => {
    const path = incoming.url!;
    outgoing.once("finish", () => transportClosed.add(path));
    outgoing.once("close", () => transportClosed.add(path));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    resume.resolve();
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  const start = (path: string, signal?: AbortSignal) => {
    const completion = createDeferredCore<{ closed: boolean; canceled: boolean }>();
    settled.set(path, () =>
      completion.resolve({ closed: transportClosed.has(path), canceled: bodyCanceled }),
    );
    return {
      response: fetch(`http://127.0.0.1:${address.port}${path}`, { signal }),
      completion: completion.promise,
    };
  };
  for (const [path, status] of [
    ["/empty", 204],
    ["/error", 500],
  ] as const) {
    const request = start(path);
    const response = await request.response;
    assert.equal(response.status, status);
    assert.equal(await response.text().then(Boolean), status === 500);
    assert.deepEqual(await request.completion, { closed: true, canceled: false });
  }
  const streamFailure = start("/stream-error");
  await assert.rejects(async () => (await streamFailure.response).text());
  assert.deepEqual(await streamFailure.completion, { closed: true, canceled: false });

  const request = start("/disconnect", abort.signal);
  const failure = assert.rejects(request.response, { name: "AbortError" });
  await entered.promise;
  abort.abort();
  await failure;
  await disconnected.promise;
  resume.resolve();
  assert.deepEqual(await request.completion, { closed: true, canceled: true });
});

void test("Health names every refusal code the protected server throws", async () => {
  // A code missing from the fixed reason list is logged as the vague `http_status`.
  const dir = dirname(fileURLToPath(import.meta.url));
  const unnamed = new Set<string>();
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".ts") || name.includes(".test.")) {
      continue;
    }
    const source = await readFile(join(dir, name), "utf8");
    for (const [, status, code] of source.matchAll(
      /new ProtectedError\(\s*(\d{3}),\s*"([a-z0-9_]+)"/gu,
    )) {
      if (Number(status) >= 300 && protectedApiResponseReason(code) !== code) {
        unnamed.add(`${name}: ${code}`);
      }
    }
  }
  assert.deepEqual([...unnamed], []);
});

void test("client failures on the turn receipt and shared chat routes keep their route", () => {
  const routes = [
    "/api/protected/v1/chats/private-chat-id/turns/5b0c2d4e-1f2a-4b3c-8d4e-5f6a7b8c9d0e",
    "/api/protected/v1/shared/chats/private-owner/private-chat/artifacts",
    "/api/protected/v1/shared/chats/private-owner/private-chat/files/private~file",
    "/api/protected/v1/shared/chats/private-owner/private-chat/widgets/private-widget",
  ].map((path) => {
    const encoded = encodeProtectedClientFailure({
      method: "GET",
      path,
      status: 200,
      schemaPath: "/name",
      error: "must be string",
      build: "f2bae188ea5a",
    });
    assert.ok(encoded);
    return (JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { route: string })
      .route;
  });
  assert.deepEqual(routes, [
    "/api/protected/v1/chats/:chat/turns/:request",
    "/api/protected/v1/shared/chats/:owner/:chat/artifacts",
    "/api/protected/v1/shared/chats/:owner/:chat/files/:file",
    "/api/protected/v1/shared/chats/:owner/:chat/widgets/:widget",
  ]);
});
