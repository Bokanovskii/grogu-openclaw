#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const service = "ai.grogu.alcove-report-reader";
const usage =
  "Usage: node scripts/alcove-reports.mjs --origin HTTPS_ORIGIN " +
  "[--all | REPORT_ID | --resolve REPORT_ID | --chat-id CHAT_ID | --run-id RUN_ID | --from START_MS --to END_MS] [--cursor CURSOR]";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      origin: { type: "string" },
      all: { type: "boolean" },
      resolve: { type: "string" },
      "chat-id": { type: "string" },
      "run-id": { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      cursor: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(
      `${usage}\n` +
        "Lists open reports across members. Use --all to include reviewed reports.\n" +
        "Use REPORT_ID for saved evidence. Use --run-id, --chat-id, or --from and --to for telemetry.\n" +
        "Use --resolve REPORT_ID to mark a report as reviewed.\n" +
        "Times are Unix milliseconds, including --from and excluding --to. Keep the output private.\n",
    );
    return;
  }
  const resolving = values.resolve !== undefined;
  const id = values.resolve ?? positionals[0];
  const origin = new URL(values.origin ?? "");
  const chatId = values["chat-id"];
  const runId = values["run-id"];
  const windowRequested = values.from !== undefined || values.to !== undefined;
  const telemetry = chatId !== undefined || runId !== undefined || windowRequested;
  if (
    origin.protocol !== "https:" ||
    origin.href !== `${origin.origin}/` ||
    positionals.length > 1 ||
    (resolving && positionals.length > 0) ||
    (id !== undefined &&
      (!uuid.test(id) || values.all || telemetry || values.cursor !== undefined)) ||
    (chatId !== undefined && !uuid.test(chatId)) ||
    (runId !== undefined && !uuid.test(runId)) ||
    (telemetry && values.all) ||
    (windowRequested &&
      (!/^\d+$/u.test(values.from ?? "") ||
        !/^\d+$/u.test(values.to ?? "") ||
        !Number.isSafeInteger(Number(values.from)) ||
        !Number.isSafeInteger(Number(values.to)) ||
        Number(values.from) >= Number(values.to)))
  ) {
    throw new Error(usage);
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
  const route = telemetry ? "telemetry" : `reports${id ? `/${id}` : ""}`;
  const url = new URL(`/api/protected/v1/report-reader/${route}`, origin);
  if (values.all) {
    url.searchParams.set("status", "all");
  }
  for (const [key, value] of Object.entries({
    chatId,
    runId,
    from: values.from,
    to: values.to,
    cursor: values.cursor,
  })) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }
  const method = resolving ? "PATCH" : "GET";
  const response = await fetch(url, {
    method,
    ...(resolving ? { body: JSON.stringify({ status: "reviewed" }) } : {}),
    headers: {
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
      "X-Grogu-Test-Client-Id": clientId,
      "X-Grogu-Test-Client-Secret": clientSecret,
      Authorization: `Bearer ${token}`,
      ...(resolving ? { Origin: origin.origin, "Content-Type": "application/json" } : {}),
    },
    redirect: "error",
    signal: AbortSignal.timeout(id || telemetry ? 60_000 : 15_000),
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) {
    process.stderr.write(
      `Alcove reports request failed: ${method} ${url.pathname} (HTTP ${response.status}).\n`,
    );
    process.exitCode = 1;
    await response.body?.cancel();
    return;
  }
  process.stdout.write(`${JSON.stringify(await response.json(), null, 2)}\n`);
}

try {
  await main();
} catch {
  // Child-process and HTTP errors can retain credential material.
  process.stderr.write(
    "Could not complete the Alcove reports request. Check the HTTPS origin, Keychain item, and Access credentials.\n",
  );
  process.exitCode = 1;
}
