import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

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
