import assert from "node:assert/strict";
import { test } from "node:test";
import { createProtectedReleaseEntry } from "./release-entry.js";

void test("stable status survives runtime shutdown and clears only on verified readiness", async () => {
  let available = true;
  let ready = false;
  let writes = 0;
  const entry = createProtectedReleaseEntry({
    origin: "https://synthetic.example",
    runtimeUrl: "http://127.0.0.1:19791",
    fetch: async (input, init) => {
      if (!available) {
        throw new Error("Synthetic offline runtime.");
      }
      if (String(input).endsWith("/healthz")) {
        return Response.json({ ready }, { status: ready ? 200 : 503 });
      }
      if (init?.method === "POST") {
        writes++;
      }
      return Response.json({ forwarded: true });
    },
  });
  const request = (path: string, method = "GET") =>
    new Request(`https://synthetic.example${path}`, { method });
  const status = async () =>
    (await entry.fetch(request("/api/protected/v1/service-status"))).json();
  assert.deepEqual(await status(), { status: "unavailable" });
  await entry.control("begin");
  assert.equal((await entry.fetch(request("/api/protected/v1/chats", "POST"))).status, 503);
  assert.equal(writes, 0);
  assert.equal((await entry.fetch(request("/api/protected/v1/logout", "POST"))).status, 200);
  available = false;
  assert.deepEqual(await status(), { status: "maintenance" });
  assert.equal((await entry.fetch(request("/api/protected/v1/chats"))).status, 503);
  await assert.rejects(entry.control("ready"), /not ready/u);
  available = true;
  assert.deepEqual(await status(), { status: "maintenance" });
  await assert.rejects(entry.control("ready"), /not ready/u);
  ready = true;
  await entry.control("ready");
  assert.deepEqual(await status(), { status: "ready" });
  assert.equal((await entry.fetch(request("/api/protected/v1/chats", "POST"))).status, 200);
});

void test("proxy preserves request authority, query, downloads and accepted stream bytes", async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  let seen: { url: string; init?: RequestInit } | undefined;
  const entry = createProtectedReleaseEntry({
    origin: "https://synthetic.example",
    runtimeUrl: "http://127.0.0.1:19791",
    fetch: async (input, init) => {
      seen = { url: String(input), init };
      return new Response(stream.readable, {
        headers: {
          "content-type": "application/x-ndjson",
          "content-disposition": "attachment; filename=synthetic.ndjson",
          "x-content-type-options": "nosniff",
        },
      });
    },
  });
  const response = await entry.fetch(
    new Request("https://synthetic.example/api/protected/v1/files/a?cursor=b", {
      headers: { "cf-access-jwt-assertion": "synthetic", "x-grogu-profile": "synthetic-profile" },
    }),
  );
  await entry.control("begin");
  assert.equal(seen?.url, "http://127.0.0.1:19791/api/protected/v1/files/a?cursor=b");
  assert.equal(new Headers(seen?.init?.headers).get("cf-access-jwt-assertion"), "synthetic");
  assert.equal(new Headers(seen?.init?.headers).get("x-grogu-profile"), "synthetic-profile");
  assert.equal(
    response.headers.get("content-disposition"),
    "attachment; filename=synthetic.ndjson",
  );
  const bytes = response.text();
  await writer.write(new TextEncoder().encode('{"type":"delta","text":"retained"}\n'));
  await writer.close();
  assert.equal(await bytes, '{"type":"delta","text":"retained"}\n');
});
