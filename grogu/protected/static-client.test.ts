import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { root } from "../../src/infra/fs-safe.js";
import { createProtectedStaticClient } from "./static-client.js";

void test("the protected shell allows local blob: images and nothing wider", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "protected-static-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "index.html"), "<h1>Alcove</h1>");
  const client = await createProtectedStaticClient(await root(dir, { symlinks: "reject" }));
  const shell = await client(new Request("http://alcove.test/settings/notifications"));
  assert.equal(await shell?.text(), "<h1>Alcove</h1>");
  const directives = (shell?.headers.get("content-security-policy") ?? "")
    .split(";")
    .map((directive) => directive.trim());
  // Attachment thumbnails and the image viewer render Blob object URLs that the page creates itself.
  assert.ok(directives.includes("img-src 'self' blob:"));
  assert.ok(directives.includes("default-src 'none'"));
  assert.equal(
    directives.filter((directive) => /\b(?:blob|data):/u.test(directive)).length,
    1,
    "Only img-src may name a local scheme.",
  );
});
