import { execFileSync } from "node:child_process";

const releaseLock = "/var/run/ai.grogu.protected.release";
const retryMs = 5_000;
const limitMs = 120_000;

export function isAlcoveProofSshDestination(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/u.test(value);
}

export function alcoveProofSshArgs(destination, command, user) {
  if (!isAlcoveProofSshDestination(destination)) {
    throw new Error("An Alcove proof needs a configured SSH host or alias.");
  }
  return ["-T", "-o", "BatchMode=yes", ...(user ? ["-l", user] : []), "--", destination, command];
}

export async function verifyAlcoveProofRelease(
  expected,
  {
    destination,
    user,
    readRevision = "/usr/bin/plutil -extract sourceCommit raw /Users/groguProtected/service/grogu-release.json",
    witness = "",
    run = execFileSync,
  } = {},
) {
  const command = `
set -eu
held() { test -e ${releaseLock} || test -L ${releaseLock}; }
was_held=no
if held; then was_held=yes; fi
if actual=$(${readRevision}); then
  printf '%s\\n' "$actual"
elif test "$was_held" = yes; then
  exit 75
else
  exit 1
fi
if test "$was_held" = yes || held; then exit 75; fi
${witness}
if held; then exit 75; fi`;
  const args = alcoveProofSshArgs(destination, command, user);
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    let output;
    let locked = false;
    try {
      output = run("/usr/bin/ssh", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: Math.max(1, Math.min(15_000, deadline - Date.now())),
      });
    } catch (error) {
      if (error.status !== 75) {
        throw new Error("The installed Alcove release could not be verified.", { cause: error });
      }
      output = error.stdout;
      locked = true;
    }
    const [actual, ...facts] = (output ?? "").trim().split("\n");
    if (actual && actual !== expected) {
      throw new Error("The installed Alcove revision changed.");
    }
    if (!locked) {
      if (actual !== expected) {
        throw new Error("The installed Alcove revision could not be read.");
      }
      return facts;
    }
    if (deadline - Date.now() < retryMs) {
      break;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, retryMs);
    });
  }
  throw new Error("The Alcove release lock did not clear within 2 minutes.");
}
