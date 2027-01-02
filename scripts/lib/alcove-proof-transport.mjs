import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAlcoveProofSshDestination } from "./alcove-proof-release.mjs";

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

export function readAlcoveProofTarget(
  file = `${homedir()}/.config/grogu-protected/test-service-token.json`,
) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let record;
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.uid !== process.getuid() ||
      (info.mode & 0o7777) !== 0o600 ||
      info.nlink !== 1 ||
      info.size > 4096
    ) {
      throw new Error(
        "Use an operator-owned proof configuration file with mode 0600 and one link.",
      );
    }
    const bytes = Buffer.alloc(4097);
    const size = readSync(fd, bytes);
    if (size === info.size) {
      try {
        record = JSON.parse(bytes.toString("utf8", 0, size));
      } catch {
        // Parser errors can expose credentials. Report invalid configuration below.
      }
    }
  } finally {
    closeSync(fd);
  }
  const { origin, sshDestination, client_id: id, client_secret: secret } = record ?? {};
  const url = typeof origin === "string" ? URL.parse(origin) : null;
  const credential = (value) => typeof value === "string" && /^[!-~]+$/u.test(value);
  if (
    url?.protocol !== "https:" ||
    url.origin !== origin ||
    !isAlcoveProofSshDestination(sshDestination) ||
    !credential(id) ||
    !credential(secret)
  ) {
    throw new Error(
      "Configure the exact HTTPS origin, SSH host or alias, and Access credentials for Alcove proofs.",
    );
  }
  const accessHeaders = {
    Origin: origin,
    "CF-Access-Client-Id": id,
    "CF-Access-Client-Secret": secret,
    "X-Grogu-Test-Client-Id": id,
    "X-Grogu-Test-Client-Secret": secret,
  };
  return {
    origin,
    sshDestination,
    accessHeaders,
    fetch(input, init) {
      const request = typeof input === "string" ? URL.parse(input) : input;
      if (
        !(request instanceof URL) ||
        request.origin !== origin ||
        request.username ||
        request.password
      ) {
        throw new Error("Alcove proof request is outside its configured HTTPS origin.");
      }
      return alcoveProofFetch(request, { ...init, redirect: "error" });
    },
  };
}

export function readAlcoveOwnerProofHeaders({ origin, accessHeaders }) {
  const token = execFileSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", "ai.grogu.alcove-owner-test", "-a", origin, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
  ).trim();
  if (!/^alcove_owner_test_[A-Za-z0-9_-]{43}$/u.test(token)) {
    throw new Error("Alcove owner proof credentials were unavailable.");
  }
  return new Headers({
    ...accessHeaders,
    "X-Grogu-Owner-Test-Token": token,
    "Content-Type": "application/json",
    Accept: "application/x-ndjson, application/json",
  });
}
