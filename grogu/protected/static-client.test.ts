import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

void test("only hashed assets are cacheable; the shell, sw.js and missing files stay no-store", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "protected-static-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "assets"));
  await mkdir(path.join(dir, "request-access", "assets"), { recursive: true });
  await writeFile(path.join(dir, "index.html"), "<h1>Alcove</h1>");
  await writeFile(path.join(dir, "sw.js"), "");
  await writeFile(path.join(dir, "manifest.webmanifest"), "{}");
  await writeFile(path.join(dir, "assets", "privateApp-C2vzFs-4.js"), "");
  await writeFile(path.join(dir, "assets", "inter-latin-j6BbcsN8.woff2"), "");
  await writeFile(path.join(dir, "request-access", "assets", "alcove-7785c76ccbf6f0a5.png"), "");
  const client = await createProtectedStaticClient(await root(dir, { symlinks: "reject" }));
  const cacheControl = async (pathname: string) =>
    (await client(new Request(`http://alcove.test${pathname}`)))?.headers.get("cache-control");
  for (const pathname of [
    "/assets/privateApp-C2vzFs-4.js",
    "/assets/inter-latin-j6BbcsN8.woff2",
    "/request-access/assets/alcove-7785c76ccbf6f0a5.png",
  ]) {
    assert.equal(await cacheControl(pathname), "public, max-age=31536000, immutable", pathname);
  }
  for (const pathname of [
    "/",
    "/s/abc",
    "/sw.js",
    "/manifest.webmanifest",
    "/assets/missing-abc.js",
  ]) {
    assert.equal(await cacheControl(pathname), "no-store", pathname);
  }
});
