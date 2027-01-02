import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readAlcoveProofTarget } from "./alcove-proof-transport.mjs";

function proofFile(t) {
  const root = mkdtempSync(join(tmpdir(), "alcove-proof-target-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "target.json");
  const target = {
    origin: "https://proof.example",
    sshDestination: "fixture-mac",
    client_id: "synthetic-id",
    client_secret: "synthetic-secret",
  };
  const write = (overrides = {}) =>
    writeFileSync(path, JSON.stringify({ ...target, ...overrides }), { mode: 0o600 });
  write();
  return { path, write };
}

test("credentials go only to the configured origin, and proof fetch refuses every redirect", async (t) => {
  const { path } = proofFile(t);
  const target = readAlcoveProofTarget(path);
  const sent = t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(url.href, "https://proof.example/api/protected/v1/me");
    assert.equal(new Headers(init.headers).get("CF-Access-Client-Secret"), "synthetic-secret");
    assert.equal(init.redirect, "error");
    throw new Error("synthetic redirect");
  });
  for (const url of [
    "https://proof.example.evil.example/",
    "https://proof.example:8443/",
    "http://proof.example/",
    "https://user@proof.example/",
  ]) {
    assert.throws(
      () => target.fetch(url, { headers: target.accessHeaders }),
      /outside its configured/u,
    );
  }
  assert.equal(sent.mock.callCount(), 0);
  await assert.rejects(
    target.fetch("https://proof.example/api/protected/v1/me", {
      headers: target.accessHeaders,
      redirect: "follow",
    }),
    /Alcove proof transport failed/u,
  );
  assert.equal(sent.mock.callCount(), 1);
});

test("proof configuration refuses unsafe ownership modes, links, and noncanonical targets", (t) => {
  const { path, write } = proofFile(t);
  chmodSync(path, 0o644);
  assert.throws(() => readAlcoveProofTarget(path), /mode 0600/u);
  chmodSync(path, 0o600);
  const link = `${path}.link`;
  symlinkSync(path, link);
  assert.throws(() => readAlcoveProofTarget(link), { code: "ELOOP" });
  for (const invalid of [
    { origin: "https://proof.example/" },
    { origin: "http://proof.example" },
    { origin: "https://proof.example/path" },
    { sshDestination: "-oProxyCommand=false" },
    { sshDestination: undefined },
    { client_secret: "synthetic\nsecret" },
  ]) {
    write(invalid);
    assert.throws(() => readAlcoveProofTarget(path), /Configure the exact HTTPS origin/u);
  }
  writeFileSync(path, '{"client_secret":"synthetic-secret"');
  assert.throws(
    () => readAlcoveProofTarget(path),
    (error) => error.message.startsWith("Configure the exact HTTPS origin") && !error.cause,
  );
});

test("an uncaught proof transport failure prints no request headers or credential values", () => {
  const headers = {
    "CF-Access-Client-Id": "synthetic-access-id",
    "CF-Access-Client-Secret": "synthetic-access-secret",
    "X-Grogu-Test-Client-Secret": "synthetic-grogu-secret",
    "X-Grogu-Owner-Test-Token": "synthetic-owner-token",
    Cookie: "synthetic-cookie",
    Authorization: "Bearer synthetic-auth",
  };
  const transport = new URL("./alcove-proof-transport.mjs", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
        import { runAlcoveProofTransport } from ${JSON.stringify(transport)};
        const headers = ${JSON.stringify(headers)};
        await runAlcoveProofTransport(async () => {
          const details = Object.entries(headers).map(([name, value]) => \`  - \${name}: \${value}\`);
          throw new Error(["route.fetch: Target page has been closed", "Call log:", ...details].join("\\n"),
            { cause: new Error(headers.Authorization) });
        });
      `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  const output = `${result.stdout}${result.stderr}`;
  for (const [name, value] of Object.entries(headers)) {
    assert.equal(output.toLowerCase().includes(name.toLowerCase()), false, name);
    assert.equal(output.includes(value.replace(/^Bearer /u, "")), false, name);
  }
  assert.match(output, /Error: Alcove proof transport failed\./u);
});
