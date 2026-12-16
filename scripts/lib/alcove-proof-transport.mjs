import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

// Do not retain a cause: Playwright errors can embed request headers in the message and stack.
export async function runAlcoveProofTransport(send) {
  try {
    return await send();
  } catch {
    throw new Error("Alcove proof transport failed.");
  }
}

export function alcoveProofFetch(input, init) {
  return runAlcoveProofTransport(() => fetch(input, init));
}

export function readAlcoveOwnerProofHeaders(origin) {
  const contents = readFileSync(
    `${homedir()}/.config/grogu-protected/test-service-token.json`,
    "utf8",
  );
  const access = JSON.parse(contents);
  const token = execFileSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", "ai.grogu.alcove-owner-test", "-a", origin, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
  ).trim();
  if (
    typeof access?.client_id !== "string" ||
    !access.client_id ||
    typeof access.client_secret !== "string" ||
    !access.client_secret ||
    !/^alcove_owner_test_[A-Za-z0-9_-]{43}$/u.test(token)
  ) {
    throw new Error("Alcove owner proof credentials were unavailable.");
  }
  return new Headers({
    "CF-Access-Client-Id": access.client_id,
    "CF-Access-Client-Secret": access.client_secret,
    "X-Grogu-Test-Client-Id": access.client_id,
    "X-Grogu-Test-Client-Secret": access.client_secret,
    "X-Grogu-Owner-Test-Token": token,
    "Content-Type": "application/json",
    Accept: "application/x-ndjson, application/json",
    Origin: origin,
  });
}
