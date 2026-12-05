#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const service = "ai.grogu.alcove-report-reader";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      origin: { type: "string" },
      all: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(
      "Usage: node scripts/alcove-reports.mjs --origin HTTPS_ORIGIN [--all | REPORT_ID]\n" +
        "Lists the owner's reports. REPORT_ID prints the full retained chat and run evidence as JSON.\n" +
        "Report details can contain private Messages or Gmail data. Keep the output private.\n",
    );
    return;
  }
  const [id] = positionals;
  const origin = new URL(values.origin ?? "");
  if (
    origin.protocol !== "https:" ||
    origin.href !== `${origin.origin}/` ||
    positionals.length > 1 ||
    (id !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)) ||
    (id !== undefined && values.all)
  ) {
    throw new Error(
      "Usage: node scripts/alcove-reports.mjs --origin HTTPS_ORIGIN [--all | REPORT_ID]",
    );
  }
  const clientId = process.env.CF_ACCESS_CLIENT_ID;
  const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("Configure the existing Cloudflare Access service credentials first.");
  }
  const token = execFileSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", service, "-a", origin.origin, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
  ).trim();
  if (!/^alcove_reports_[A-Za-z0-9_-]{43}$/u.test(token)) {
    throw new Error("The matching Keychain item does not contain a reports token.");
  }
  const url = new URL(`/api/protected/v1/report-reader/reports${id ? `/${id}` : ""}`, origin);
  if (values.all) {
    url.searchParams.set("status", "all");
  }
  const response = await fetch(url, {
    headers: {
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
      "X-Grogu-Test-Client-Id": clientId,
      "X-Grogu-Test-Client-Secret": clientSecret,
      Authorization: `Bearer ${token}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(id ? 60_000 : 15_000),
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) {
    await response.body?.cancel();
    throw new Error(
      `Reports request failed (${response.status}); check the grant and Access credentials.`,
    );
  }
  process.stdout.write(`${JSON.stringify(await response.json(), null, 2)}\n`);
}

try {
  await main();
} catch {
  // Child-process and HTTP errors can retain credential material.
  process.stderr.write(
    "Could not read Alcove reports. Check the HTTPS origin, Keychain item, and Access credentials.\n",
  );
  process.exitCode = 1;
}
