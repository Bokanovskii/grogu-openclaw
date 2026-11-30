import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MEMBER_WORKER_VERSION, type MemberWorkerRequest } from "./member-worker-contract.js";

test("fixed native adapter bounds AF_UNIX frames and denies changed custody or revoked writes", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "member-control-"));
  const path = join(root, "control.sock");
  const endpoint = "/private/var/db/ai.grogu.member-worker.sock";
  const sockets = new Set<net.Socket>();
  let response = Buffer.from('{"ready":true}');
  let claimedSize: number | undefined;
  let writes = 0;
  let current = true;
  let revokeOnConnect = false;
  let replaceOnConnect = false;
  let abortOnConnect: AbortController | undefined;
  let holdReply = false;
  let replyArrived: (() => void) | undefined;
  let inodeOffset = 0;
  let databaseMode = 0o40755;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.once("data", () => {
      writes++;
      const header = Buffer.alloc(4);
      header.writeUInt32BE(claimedSize ?? response.length);
      socket.write(header.subarray(0, 1));
      socket.write(header.subarray(1));
      if (holdReply) {
        socket.write(response);
        replyArrived?.();
      } else {
        socket.end(response);
      }
    });
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    t.mock.restoreAll();
    await fs.rm(path, { force: true });
    await fs.rmdir(root);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  const originalLstat = fs.lstat;
  const originalConnect = net.createConnection;
  t.mock.module("node:process", {
    exports: {
      default: {
        ...process,
        getuid: () => 501,
        geteuid: () => 501,
        getgid: () => 20,
        getegid: () => 20,
      },
    },
  });
  t.mock.module("node:fs/promises", {
    namedExports: {
      lstat: async (requested: string) => {
        const stat = await originalLstat(requested === endpoint ? path : root);
        Object.defineProperties(stat, {
          uid: { value: requested === endpoint ? 501 : 0 },
          gid: { value: 20 },
          mode: {
            value:
              requested === endpoint
                ? 0o140600
                : requested === "/private/var/run"
                  ? 0o40775
                  : requested === "/private/var/db"
                    ? databaseMode
                    : 0o40755,
          },
          ino: { value: stat.ino + inodeOffset },
        });
        return stat;
      },
    },
  });
  t.mock.module("node:net", {
    namedExports: {
      createConnection: (options: { path: string }) => {
        assert.equal(options.path, endpoint);
        if (revokeOnConnect) {
          current = false;
        }
        if (replaceOnConnect) {
          inodeOffset = 1;
        }
        abortOnConnect?.abort(new Error("Job network grant revoked."));
        return originalConnect({ path });
      },
    },
  });
  const { createMemberWorkerControl } = await import("./member-worker-control.js");
  const control = createMemberWorkerControl();
  const request: MemberWorkerRequest = {
    version: MEMBER_WORKER_VERSION,
    requestId: "00000000-0000-4000-8000-000000000001",
    op: "readiness",
  };
  const assertCurrent = () => {
    if (!current) {
      throw new Error("Revoked invocation.");
    }
  };
  assert.deepEqual(await control.exchange(request, assertCurrent), { ready: true });
  databaseMode = 0o40775;
  const beforeWritableParent = writes;
  await assert.rejects(control.exchange(request, assertCurrent), /directory custody/u);
  assert.equal(writes, beforeWritableParent);
  databaseMode = 0o40755;
  for (const [bytes, length, error] of [
    [Buffer.from('{"ready":true,"\\u0072eady":false}'), undefined, /duplicate keys/u],
    [Buffer.from([0xff]), undefined, /encoded data/u],
    [Buffer.from("{}"), 96 * 1024 + 1, /frame size/u],
    [Buffer.from("{}"), 3, /before confirming/u],
    [Buffer.from("{}!"), 2, /trailing frame bytes/u],
  ] as const) {
    response = bytes;
    claimedSize = length;
    await assert.rejects(control.exchange(request, assertCurrent), error);
  }
  claimedSize = undefined;
  response = Buffer.from('{"ready":true}');
  abortOnConnect = new AbortController();
  const beforeAbort = writes;
  await assert.rejects(
    control.exchange(request, assertCurrent, abortOnConnect.signal),
    /Job network grant revoked/u,
  );
  assert.equal(writes, beforeAbort);
  abortOnConnect = undefined;
  holdReply = true;
  const replyGate = new Promise<void>((resolve) => {
    replyArrived = resolve;
  });
  const inFlight = new AbortController();
  const held = control.exchange(request, assertCurrent, inFlight.signal);
  await replyGate;
  inFlight.abort(new Error("Active job control revoked."));
  await assert.rejects(held, /Active job control revoked/u);
  holdReply = false;
  replyArrived = undefined;
  replaceOnConnect = true;
  const beforeReplacement = writes;
  await assert.rejects(control.exchange(request, assertCurrent), /changed during connection/u);
  assert.equal(writes, beforeReplacement);
  replaceOnConnect = false;
  inodeOffset = 0;
  revokeOnConnect = true;
  const before = writes;
  await assert.rejects(control.exchange(request, assertCurrent), /Revoked invocation/u);
  assert.equal(writes, before);
});
