#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { alcoveProofFetch } from "./lib/alcove-proof-transport.mjs";

const service = "ai.grogu.alcove-owner-test";
const tokenPattern = /^alcove_owner_test_[A-Za-z0-9_-]{43}$/u;
const chatIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const usage = `Usage: node scripts/alcove-owner-test.mjs --origin HTTPS_ORIGIN
  store                        Store a newly issued grant from stdin in Keychain
  list                         List the owner's chats
  read CHAT_ID                 Read a chat
  turn CHAT_ID --provider ID --model ID   Stream a turn (prompt from stdin)
  --server-account              Use the owner's saved server model account
  --capabilities LIST          Set X-Alcove-Capabilities for the journey
  --owner-storage              Use the owner's own chats, Main and automations`;

function security(args, input) {
  return execFileSync("/usr/bin/security", args, {
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    timeout: 10_000,
  }).trim();
}

async function readStdin(maxBytes) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      throw new Error("Input exceeds the allowed size.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      origin: { type: "string" },
      capabilities: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      "server-account": { type: "boolean" },
      "owner-storage": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  const [command, id] = positionals;
  const turn = command === "turn";
  const serverAccount = values["server-account"];
  const origin = new URL(values.origin ?? "");
  if (
    origin.protocol !== "https:" ||
    origin.href !== `${origin.origin}/` ||
    !["store", "list", "read", "turn"].includes(command) ||
    positionals.length !== (command === "read" || turn ? 2 : 1) ||
    (id !== undefined && !chatIdPattern.test(id)) ||
    (turn ? !values.provider || !values.model : values.provider || values.model || serverAccount)
  ) {
    throw new Error(usage);
  }
  if (command === "store") {
    if (process.stdin.isTTY) {
      throw new Error("Pipe the issued grant directly into this command.");
    }
    const token = (await readStdin(128)).trim();
    if (!tokenPattern.test(token)) {
      throw new Error("No valid owner test grant was received.");
    }
    // security's stdin command mode keeps the password out of argv and shell history.
    security(["-i"], `add-generic-password -U -s ${service} -a ${origin.origin} -w ${token}\n`);
    process.stderr.write("Alcove owner test grant stored in Keychain.\n");
    return;
  }
  const clientId = process.env.CF_ACCESS_CLIENT_ID;
  const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("Configure the existing Cloudflare Access service credentials first.");
  }
  const token = security(["find-generic-password", "-s", service, "-a", origin.origin, "-w"]);
  if (!tokenPattern.test(token)) {
    throw new Error("No valid owner test grant was found in Keychain.");
  }
  const headers = new Headers({
    Origin: origin.origin,
    "CF-Access-Client-Id": clientId,
    "CF-Access-Client-Secret": clientSecret,
    "X-Grogu-Test-Client-Id": clientId,
    "X-Grogu-Test-Client-Secret": clientSecret,
    "X-Grogu-Owner-Test-Token": token,
  });
  if (values["owner-storage"]) {
    headers.set("X-Grogu-Owner-Storage", "owner");
  }
  const capabilities = [values.capabilities, serverAccount && "model-accounts-server-v1"].filter(
    Boolean,
  );
  if (capabilities.length) {
    headers.set("X-Alcove-Capabilities", capabilities.join(","));
  }
  const call = (route, init) =>
    alcoveProofFetch(new URL(`/api/protected/v1/${route}`, origin), {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(init ? 16 * 60_000 : 60_000),
      ...init,
    });
  let init;
  if (turn) {
    const text = (await readStdin(256 * 1024)).trimEnd();
    if (!text.trim()) {
      throw new Error("Supply the turn's text on stdin.");
    }
    const me = await call("me");
    if (!me.ok) {
      await me.body?.cancel();
      process.stderr.write(`Alcove identity lookup failed (HTTP ${me.status}).\n`);
      process.exitCode = 1;
      return;
    }
    const { user } = await me.json();
    if (!chatIdPattern.test(user?.id ?? "")) {
      throw new Error("Alcove returned no valid profile ID.");
    }
    headers.set("X-Grogu-Profile", user.id);
    headers.set("Content-Type", "application/json");
    init = {
      method: "POST",
      body: JSON.stringify({
        provider: values.provider,
        model: values.model,
        text,
        ...(serverAccount ? { account: "server" } : {}),
      }),
    };
  }
  const response = await call(`chats${id ? `/${id}` : ""}${turn ? "/turns" : ""}`, init);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    process.stderr.write(`Alcove ${command} failed (HTTP ${response.status}).\n`);
    process.exitCode = 1;
    return;
  }
  await pipeline(Readable.fromWeb(response.body), process.stdout);
}

try {
  await main();
} catch {
  // Child process and HTTP errors may contain credential material.
  process.stderr.write(
    `Alcove owner test helper failed. Check input, Keychain, and Access.\n${usage}\n`,
  );
  process.exitCode = 1;
}
