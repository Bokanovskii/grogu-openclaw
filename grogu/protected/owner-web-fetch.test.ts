import assert from "node:assert/strict";
import test from "node:test";
import { createOwnerWebFetchTool } from "./owner-web-fetch.js";

test("owner fetch returns bounded public content without sending private or credentialed URLs", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.has("authorization") || headers.has("cookie"), false);
    if (url === "https://93.184.216.34/missing") {
      return new Response("Untrusted error body.", { status: 404 });
    }
    assert.equal(url, "https://93.184.216.34/page");
    return new Response("A synthetic public marker.\n".repeat(900), {
      headers: { "content-type": "text/plain" },
    });
  });
  const sources: unknown[] = [];
  const tool = createOwnerWebFetchTool({
    assertCurrent() {},
    async revalidate() {},
    sources(items) {
      sources.push(...items);
      return Promise.resolve();
    },
  });
  const execute = (url: string) => tool.execute("call_public", { url }, () => {}, t.signal);
  assert.match(
    (await execute("http://127.0.0.1/")).content[0]?.text ?? "",
    /public web fetch policy/u,
  );
  assert.match(
    (await execute("https://user:password@93.184.216.34/")).content[0]?.text ?? "",
    /without credentials/u,
  );
  assert.equal(fetch.mock.callCount(), 0);

  const missing = (await execute("https://93.184.216.34/missing")).content[0]?.text;
  assert.equal(missing, "Public fetch failed (HTTP 404).");
  assert.equal(sources.length, 0);

  const text = (await execute("https://93.184.216.34/page")).content[0]?.text ?? "";
  assert.match(text, /A synthetic public marker/u);
  assert.match(text, /untrusted|EXTERNAL_UNTRUSTED_CONTENT/iu);
  assert.doesNotMatch(text, /"spill"/u);
  assert.ok(Buffer.byteLength(text) < 24 * 1024);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(sources.length, 1);
});
