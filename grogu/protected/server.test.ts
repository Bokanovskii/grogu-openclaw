import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { readAdminTelemetry } from "./admin-telemetry.js";
import {
  encodeProtectedClientFailure,
  protectedApiFailure,
  protectedApiFieldHeader,
  protectedApiReconnectHeader,
  protectedApiReasonHeader,
  protectedApiRequestIdHeader,
  protectedApiResponseReason,
  protectedApiTestHeader,
  protectedApiTraceHeader,
  protectedClientFailureHeader,
} from "./api-response-outcomes.js";
import { createProtectedReleaseEntry } from "./release-entry.js";
import { createProtectedServer } from "./server.js";
import {
  createProtectedTelemetryWriter,
  hasProtectedTelemetryDatabase,
} from "./telemetry-store.js";

void test("the configured files host never dispatches the shell or API", async (t) => {
  const server = createProtectedServer(
    "https://alcove.example",
    async () => new Response("files"),
    async () => new Response("shell"),
    "entry",
    undefined,
    "https://files.example",
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const request = (pathname: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      get(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path: pathname,
          headers: { host: "files.example" },
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
          response.once("error", reject);
        },
      ).once("error", reject);
    });
  for (const path of ["/", "/sw.js", "/api/protected/v1/me", "/files/../healthz"]) {
    assert.equal(await request(path), 404);
  }
  assert.equal(await request("/files/"), 200);
});

void test("entry failures survive runtime downtime and are queryable without request content", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "alcove-api-outcomes-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const origin = "https://alcove.example";
  const traceId = "7f4e1f40-88d6-4d60-8d14-0e0ae54b0c25";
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
      assert.equal(request.headers.has(protectedApiTestHeader), false);
      assert.equal(request.headers.has(protectedApiReconnectHeader), false);
      assert.equal(request.headers.has(protectedApiRequestIdHeader), false);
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
            [protectedApiTraceHeader]: traceId,
            [protectedApiRequestIdHeader]: traceId,
          },
        });
      }
      if (requestPath.endsWith("/github-copilot/models")) {
        const fixture = new URL(request.url).searchParams.get("fixture");
        return new Response(null, {
          status: 401,
          headers: {
            [protectedApiReasonHeader]: "model_account_reconnect_required",
            [protectedApiReconnectHeader]: fixture ?? "not_connected",
            ...(fixture !== null && { [protectedApiTestHeader]: "1" }),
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
          headers: {
            [protectedApiReasonHeader]: "not_found",
            ...(new URL(request.url).searchParams.has("fixture") && {
              [protectedApiTestHeader]: "1",
            }),
          },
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
  const entry = createProtectedServer(origin, front.fetch, undefined, "entry", stateDir);
  const entryUrl = await listen(entry);

  for (const [route, method, status] of [
    ["/api/protected/v1/chats/private-chat-id?secret=private-query", "DELETE", 500],
    ["/api/protected/v1/some-private-path", "GET", 204],
    ["/api/protected/v1/me", "GET", 304],
    ["/request-access/api/status", "GET", 404],
    ["/request-access/api/status?fixture", "GET", 404],
    ["/api/protected/v1/providers/github-copilot/models", "POST", 401],
    ["/api/protected/v1/providers/github-copilot/models?fixture=expired", "POST", 401],
    ["/api/protected/v1/providers/github-copilot/models?fixture=account_changed", "POST", 401],
    ["/api/protected/v1/providers/github-copilot/models?fixture=private-value", "POST", 401],
  ] as const) {
    const response = await fetch(`${entryUrl}${route}`, {
      method,
      redirect: "manual",
      headers: {
        [protectedApiTestHeader]: "1",
        [protectedApiReconnectHeader]: "permission_changed",
        [protectedApiRequestIdHeader]: traceId,
      },
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.has(protectedApiReasonHeader), false);
    assert.equal(response.headers.has(protectedApiTestHeader), false);
    assert.equal(response.headers.has(protectedApiReconnectHeader), false);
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
    assert.equal(response.headers.has(protectedApiTraceHeader), false);
    assert.equal(response.headers.has(protectedApiRequestIdHeader), false);
    await response.body?.cancel();
  }
  const report = {
    method: "GET",
    path: "/api/protected/v1/chats/private-chat-id?secret=private-query",
    status: 200,
    schemaPath: "/chat/activity/3/details/private-key/reason",
    error: "Expected union value \u2014 private-message",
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
    error: "DecodeError",
    build: "f2bae188ea5a",
    clientAt: 1_766_000_000_000,
    count: 3,
    requestId: "8f0c2d4e-turn-request",
  };
  const crashReport = {
    id: "6c1d3e5f-2a3b-4c5d-9e6f-7a8b9c0d1e2f",
    kind: "crash",
    reason: "uncaught_error",
    error: "ChunkLoadError",
    schemaPath: "/bundleManifest",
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
  for (const [input, status] of [
    [report, 204],
    [streamReport, 204],
    // A queued record resent after a lost 204 is accepted again but counted once.
    [{ ...streamReport, count: 9 }, 204],
    [crashReport, 204],
    [connectionReport, 204],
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
  await entry.flushFailureHandoff();
  front.stop();
  runtime.closeAllConnections();
  await new Promise<void>((resolve) => {
    runtime.close(() => resolve());
  });
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      const refused = await fetch(`${entryUrl}/api/protected/v1/chats/another-private-id`, {
        method: "DELETE",
      });
      assert.equal(refused.status, 503);
      assert.equal(refused.headers.has(protectedApiReasonHeader), false);
      await refused.body?.cancel();
    }),
  );
  await entry.flushFailureHandoff();
  assert.equal(await hasProtectedTelemetryDatabase(stateDir), false);
  const writer = createProtectedTelemetryWriter(stateDir);
  try {
    const now = Date.now();
    await writer.write({
      traces: [
        {
          trace_id: traceId,
          request_id: null,
          feature: "chat",
          trigger: null,
          started_at_ms: now,
          ended_at_ms: now,
          outcome: "refused",
        },
      ],
      spans: [],
      events: [],
    });
    await writer.ingestFailures();
  } finally {
    await writer.close();
  }
  const read = async (sql: string) => {
    const reply = await readAdminTelemetry(stateDir, sql, AbortSignal.timeout(10_000));
    assert.equal(reply.failed, false, reply.text);
    return JSON.parse(reply.text).rows as unknown[][];
  };
  const recent = await read(`
    SELECT kind, reason, SUM(count), COUNT(*) FROM failures
    WHERE at_ms >= unixepoch('now', '-1 hour') * 1000
    GROUP BY kind, reason ORDER BY kind, reason
  `);
  assert.deepEqual(recent, [
    ["connection", "network_error", 1, 1],
    ["crash", "uncaught_error", 1, 1],
    ["http", "http_status", 1, 1],
    ["http", "invalid_request", 9, 3],
    ["http", "model_account_reconnect_required", 4, 4],
    ["http", "not_found", 2, 2],
    ["http", "operation_failed", 1, 1],
    ["http", "service_maintenance", 8, 1],
    ["response", "schema_mismatch", 1, 1],
    ["stream", "schema_mismatch", 3, 1],
  ]);
  assert.deepEqual(
    await read(`
      SELECT test_traffic, reconnect_reason, SUM(count) FROM failures
      WHERE reason = 'model_account_reconnect_required'
      GROUP BY test_traffic, reconnect_reason ORDER BY test_traffic, reconnect_reason
    `),
    [
      [null, "not_connected", 1],
      [1, null, 1],
      [1, "account_changed", 1],
      [1, "expired", 1],
    ],
  );
  assert.deepEqual(
    await read(`
      SELECT test_traffic, request_id FROM failures
      WHERE reason = 'not_found' OR trace_id IS NOT NULL
      ORDER BY test_traffic, request_id
    `),
    [
      [null, null],
      [null, traceId],
      [null, traceId],
      [1, null],
    ],
  );
  assert.deepEqual(
    await read(`
    SELECT f.field, t.outcome FROM failures f JOIN traces t USING (trace_id)
    ORDER BY f.field NULLS LAST
  `),
    [
      ["text", "refused"],
      [null, "refused"],
    ],
  );
  const failures = await read("SELECT kind, route, schema_path, error, request_id FROM failures");
  assert.doesNotMatch(JSON.stringify(failures), /private-|secret/u);
  assert.ok(
    failures.some(
      (row) =>
        row.join(" ") ===
        "response /api/protected/v1/chats/:chat /chat/activity/:n/details/:key/reason  ",
    ),
  );
  assert.deepEqual(
    failures.find((row) => row[0] === "crash"),
    ["crash", null, crashReport.schemaPath, crashReport.error, null],
  );
  assert.ok(
    failures.some(
      (row) =>
        row[0] === "stream" && row[3] === streamReport.error && row[4] === streamReport.requestId,
    ),
  );
  assert.deepEqual(
    await read(`
      SELECT name FROM telemetry_catalog
      WHERE (name = 'failures' AND instr(fields_json, '"test_traffic"') > 0
        AND instr(fields_json, '"reconnect_reason"') > 0)
         OR (name = 'tool.call' AND instr(fields_json, '"outcome"') > 0)
      ORDER BY name
    `),
    [["failures"], ["tool.call"]],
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

void test("Health names the app routes declared by the protected handler", async () => {
  const source = await readFile(new URL("./http.ts", import.meta.url), "utf8");
  const routes = new Set(
    Array.from(source.matchAll(/\bpathname === "(\/[^"]*)"/gu), ([, pathname]) => pathname!),
  );
  const literals = new Map(
    Array.from(source.matchAll(/\bconst (\w+) = "(\/[^"]*)"/gu), ([, name, value]) => [
      name,
      value,
    ]),
  );
  for (const [, name] of source.matchAll(/\bpathname === (\w+)/gu)) {
    const route = literals.get(name);
    if (route) {
      routes.add(route);
    }
  }
  // Expand the handler's static alternatives and optional segments. IDs need only stand
  // in for the shape of a path. A catch-all tail is dispatched separately.
  const examples = (pattern: string): string[] => {
    const group = /\((?:\?:)?([^()]*)\)(\?)?/u.exec(pattern);
    if (!group) {
      return [pattern];
    }
    const choices = group[1]!.split("|");
    if (group[2]) {
      choices.push("");
    }
    return choices.flatMap((choice) =>
      examples(
        pattern.slice(0, group.index) + choice + pattern.slice(group.index + group[0].length),
      ),
    );
  };
  for (const [, pattern, input] of source.matchAll(
    /\/\^(.+?)\$\/u\.(?:exec|test)\(\s*(pathname|chatPath|rest|sharedRest)\b/gu,
  )) {
    for (const route of examples(
      pattern!
        .replaceAll(/(?:\(\?:\\\/(?:\(\.\*\)|\.\*)\)\?)/gu, "")
        .replaceAll(/\[[^\]]+\](?:[+?]|\{[\d,]+\})?/gu, "id")
        .replaceAll("\\/", "/")
        .replaceAll(/\.\+/gu, "id"),
    )) {
      // The run dispatcher captures an optional request ID, but only steer accepts it.
      if (input === "rest" && /^runs\/id\/(?:stop|private-connection-read)\/id$/u.test(route)) {
        continue;
      }
      routes.add(
        input === "rest"
          ? `/chats/id/${route}`
          : input === "sharedRest"
            ? `/shared/chats/id/id/${route}`
            : route,
      );
    }
  }
  for (const [, tail, suffix] of source.matchAll(/\b(rest|sharedRest) === "([a-z][^"]*)"/gu)) {
    routes.add(`${tail === "rest" ? "/chats/id" : "/shared/chats/id/id"}/${suffix}`);
  }
  const unmatched = [...routes].filter((route) => {
    const outcome = protectedApiFailure(`/api/protected/v1${route}`, "GET", 404, "not_found", 0);
    return outcome?.kind !== "http" || outcome.route.endsWith("/:unmatched");
  });
  assert.deepEqual(unmatched.toSorted(), []);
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
