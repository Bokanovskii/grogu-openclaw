import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

test("validates job-owned browser process evidence", async (t) => {
  // openclaw-temp-dir: allow exercises bounded reads of synthetic procfs files.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "member-browser-proc-"));
  const ownerPid = process.pid;
  const browserPid = ownerPid + 1;
  const executable = "/opt/chromium/chrome-linux-arm64/chrome";
  const cgroup = "0::/synthetic-job\n";
  let fixture;
  let beforeOpen;
  let receipt;
  const translate = (filename) => {
    assert.match(filename, /^\/proc\/(?:self|[1-9]\d*)\/(?:status|cgroup|stat|cmdline|exe)$/);
    return path.join(fixture, filename.slice("/proc/".length));
  };
  const filesystem = mock.module("node:fs/promises", {
    namedExports: {
      open: async (filename, ...args) => {
        await beforeOpen?.(filename);
        return fs.open(translate(filename), ...args);
      },
      readlink: (filename) => fs.readlink(translate(filename)),
    },
  });
  const status = (parent = ownerPid, uid = process.getuid()) =>
    `Pid:\t${browserPid}\nPPid:\t${parent}\nUid:\t${Array(4).fill(uid).join("\t")}\n`;
  const stat = (started = "12345") =>
    `${browserPid} (chrome) S ${ownerPid} ${Array(17).fill("0").join(" ")} ${started}\n`;
  const write = (name, value) => fs.writeFile(translate(`/proc/${browserPid}/${name}`), value);
  const session = {
    async send(method) {
      if (method === "Browser.getBrowserCommandLine") {
        throw new Error("Command line not returned because --enable-automation not set.");
      }
      assert.equal(method, "SystemInfo.getProcessInfo");
      return receipt;
    },
  };
  try {
    const { readBrowserProcessEvidence } = await import("./browser-process.mjs");
    let index = 0;
    const fresh = async () => {
      fixture = path.join(root, String(index++));
      beforeOpen = undefined;
      receipt = { processInfo: [{ type: "browser", id: browserPid }] };
      await fs.mkdir(path.join(fixture, "self"), { recursive: true });
      await fs.mkdir(path.join(fixture, String(browserPid)));
      await fs.writeFile(path.join(fixture, "self", "cgroup"), cgroup);
      await write("status", status());
      await write("cgroup", cgroup);
      await write("stat", stat());
      await write("cmdline", `${executable}\0--headless\0--remote-debugging-pipe\0`);
      await fs.symlink(executable, translate(`/proc/${browserPid}/exe`));
    };
    await t.test("collects browser flags without the automation switch", async () => {
      await fresh();
      assert.deepEqual(await readBrowserProcessEvidence(session), {
        pid: browserPid,
        argv: [executable, "--headless", "--remote-debugging-pipe"],
      });
    });
    const failures = [
      [
        "ambiguous browser receipt",
        () => receipt.processInfo.push({ type: "browser", id: browserPid + 1 }),
        /one browser/,
      ],
      ["out-of-range PID", () => (receipt.processInfo[0].id = 4_194_305), /Invalid browser PID/],
      [
        "non-numeric PID",
        () => (receipt.processInfo[0].id = "../unrelated"),
        /Invalid browser PID/,
      ],
      [
        "foreign UID",
        () => write("status", status(ownerPid, process.getuid() + 1)),
        /Foreign process UID/,
      ],
      ["foreign cgroup", () => write("cgroup", "0::/another-job\n"), /Foreign process cgroup/],
      ["unowned ancestry", () => write("status", status(0)), /parent chain/],
      [
        "status PID mismatch",
        () => write("status", status().replace(`Pid:\t${browserPid}`, "Pid:\t1")),
        /status PID mismatch/,
      ],
      [
        "wrong executable",
        async () => {
          const filename = translate(`/proc/${browserPid}/exe`);
          await fs.unlink(filename);
          await fs.symlink("/unrelated/chrome", filename);
        },
        /Unexpected browser executable/,
      ],
      ["incomplete argv", () => write("cmdline", executable), /Incomplete browser argv/],
      [
        "wrong argv executable",
        () => write("cmdline", "/unrelated/chrome\0"),
        /argv executable mismatch/,
      ],
      [
        "oversized argv",
        () => write("cmdline", `${executable}\0${"x".repeat(8192)}\0`),
        /exceeds 8192 bytes/,
      ],
      [
        "sandbox-disabling flag with a value",
        () => write("cmdline", `${executable}\0--no-sandbox=false\0`),
        /Forbidden browser flag/,
      ],
      [
        "PID replacement during argv read",
        () => {
          beforeOpen = async (filename) => {
            if (filename.endsWith("/cmdline")) {
              await write("stat", stat("12346"));
            }
          };
        },
        /PID was replaced/,
      ],
      [
        "ownership change during argv read",
        () => {
          beforeOpen = async (filename) => {
            if (filename.endsWith("/cmdline")) {
              await write("status", status(ownerPid, process.getuid() + 1));
            }
          };
        },
        /Foreign process UID/,
      ],
    ];
    for (const [name, change, error] of failures) {
      await t.test(`rejects ${name}`, async () => {
        await fresh();
        await change();
        await assert.rejects(readBrowserProcessEvidence(session), error);
      });
    }
    await t.test("accepts a complete argv at the 8 KiB bound", async () => {
      await fresh();
      const value = "x".repeat(8192 - Buffer.byteLength(executable) - 2);
      await write("cmdline", `${executable}\0${value}\0`);
      const result = await readBrowserProcessEvidence(session);
      assert.equal(result.argv[1].length, value.length);
    });
  } finally {
    filesystem.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
