import assert from "node:assert/strict";
import { open, readlink } from "node:fs/promises";

const executable = "/opt/chromium/chrome-linux-arm64/chrome";
const maxPid = 4_194_304;
const maxBytes = 8192;
const maxParents = 64;
const decoder = new TextDecoder("utf-8", { fatal: true });

function validPid(pid, allowZero = false) {
  return Number.isInteger(pid) && pid >= (allowZero ? 0 : 1) && pid <= maxPid;
}

async function readProc(filename) {
  const file = await open(filename, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) {
        break;
      }
      length += bytesRead;
    }
    assert.ok(length <= maxBytes, `Process evidence exceeds ${maxBytes} bytes: ${filename}`);
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

async function readText(filename) {
  return decoder.decode(await readProc(filename));
}

async function startTime(pid) {
  const text = await readText(`/proc/${pid}/stat`);
  assert.ok(text.startsWith(`${pid} (`), "Process stat PID mismatch.");
  const end = text.lastIndexOf(") ");
  assert.ok(end >= 0, "Malformed process stat.");
  const fields = text
    .slice(end + 2)
    .trim()
    .split(/\s+/);
  assert.match(fields[19] ?? "", /^\d+$/, "Missing process start time.");
  return fields[19];
}

async function validateParents(browserPid, ownerPid, uid, cgroup) {
  let pid = browserPid;
  const seen = new Set();
  for (let depth = 0; depth < maxParents; depth++) {
    assert.ok(validPid(pid) && !seen.has(pid), "Invalid or cyclic browser parent chain.");
    if (pid === ownerPid) {
      return;
    }
    seen.add(pid);
    const status = await readText(`/proc/${pid}/status`);
    assert.equal(
      Number(/^Pid:[ \t]+(\d+)$/m.exec(status)?.[1]),
      pid,
      "Process status PID mismatch.",
    );
    const uids = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)$/m.exec(status);
    assert.ok(
      uids && uids.slice(1).every((value) => Number(value) === uid),
      "Foreign process UID.",
    );
    assert.equal(await readText(`/proc/${pid}/cgroup`), cgroup, "Foreign process cgroup.");
    pid = Number(/^PPid:[ \t]+(\d+)$/m.exec(status)?.[1]);
    assert.ok(validPid(pid, true), "Invalid browser parent PID.");
  }
  assert.fail("Browser parent chain exceeds the bounded job inspection.");
}

export async function readBrowserProcessEvidence(session) {
  const ownerPid = process.pid;
  const uid = process.getuid();
  const receipt = await session.send("SystemInfo.getProcessInfo");
  assert.ok(Array.isArray(receipt.processInfo), "Missing browser process receipt.");
  const browsers = receipt.processInfo.filter((entry) => entry.type === "browser");
  assert.equal(browsers.length, 1, "Expected one browser process.");
  const pid = browsers[0].id;
  assert.ok(validPid(pid) && pid !== ownerPid, "Invalid browser PID.");
  const started = await startTime(pid);
  const cgroup = await readText("/proc/self/cgroup");
  assert.match(cgroup, /^0::\/[^\n]*\n$/, "Expected the job's cgroup v2 identity.");
  await validateParents(pid, ownerPid, uid, cgroup);
  assert.equal(await readlink(`/proc/${pid}/exe`), executable, "Unexpected browser executable.");

  const command = await readProc(`/proc/${pid}/cmdline`);
  assert.ok(command.length && command.at(-1) === 0, "Incomplete browser argv.");
  const argv = decoder.decode(command.subarray(0, -1)).split("\0");
  assert.equal(argv[0], executable, "Browser argv executable mismatch.");

  // Awaited proc reads can cross process exit, reparenting, or PID reuse.
  await validateParents(pid, ownerPid, uid, cgroup);
  assert.equal(await readlink(`/proc/${pid}/exe`), executable, "Browser executable changed.");
  assert.equal(await startTime(pid), started, "Browser PID was replaced.");
  assert.equal(await readText("/proc/self/cgroup"), cgroup, "Job cgroup changed.");
  for (const flag of ["--no-sandbox", "--disable-seccomp-filter-sandbox"]) {
    assert.ok(
      !argv.some((argument) => argument.split("=", 1)[0] === flag),
      `Forbidden browser flag: ${flag}`,
    );
  }
  return { pid, argv };
}
