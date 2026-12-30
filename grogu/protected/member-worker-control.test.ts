import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as nodeProcess from "node:process";
import { test } from "node:test";
import * as timers from "node:timers/promises";
import {
  MEMBER_WORKER_CHUNK_BYTES,
  MEMBER_WORKER_FRAME_BYTES,
  MEMBER_WORKER_VERSION,
  MemberWorkerAdmissionFailure,
  memberWorkerErrorKind,
  NATIVE_JOURNAL_RESTORE_CHUNK_BYTES,
  parseMemberWorkerJournalRead,
  parseMemberWorkerResponse,
  parseNativeSessionExchange,
  type MemberWorkerRequest,
} from "./member-worker-contract.js";
import { startProtectedWorkerHealth } from "./member-worker-health.js";
import { createProtectedReleaseEntry } from "./release-entry.js";

test("native session replies ignore unknown events without discarding compaction progress", (t) => {
  const binding = {
    version: MEMBER_WORKER_VERSION,
    op: "native.exchange",
    requestId: "00000000-0000-4000-8000-000000000003",
    workspaceId: "00000000-0000-4000-8000-000000000004",
    jobId: "00000000-0000-4000-8000-000000000005",
  } as const;
  const request = { ...binding, frame: null };
  const compaction = { type: "compaction", turnId: binding.jobId, status: "running" };
  assert.deepEqual(
    parseNativeSessionExchange(
      request,
      { ...binding, admitted: true, frame: { ...compaction, futureProgress: 42 } },
      binding.jobId,
    ),
    { admitted: true, frame: compaction },
  );
  const logged: string[] = [];
  const capture = t.mock.method(process.stderr, "write", (line: string) => {
    logged.push(line);
    return true;
  });
  const future = { type: "future-private-event", text: "private-future-content" };
  try {
    assert.deepEqual(
      parseNativeSessionExchange(
        request,
        { ...binding, admitted: true, frame: future },
        binding.jobId,
      ),
      { admitted: true, frame: null },
    );
  } finally {
    capture.mock.restore();
  }
  assert.match(logged.join(""), /"reason":"unknown-event-kind"/u);
  assert.doesNotMatch(logged.join(""), /future-private-event|private-future-content/u);
  for (const [frame, turnId] of [
    [{ ...compaction, status: "invalid" }, binding.jobId],
    [{ type: "ready", turnId: binding.jobId }, null],
  ] as const) {
    assert.throws(
      () => parseNativeSessionExchange(request, { ...binding, admitted: true, frame }, turnId),
      { reason: "invalid-native-reply", operation: "native.exchange" },
    );
  }
  assert.throws(
    () =>
      parseNativeSessionExchange(
        request,
        { ...binding, error: "invalid-native-reply" },
        binding.jobId,
      ),
    { reason: "invalid-native-reply", operation: "native.exchange" },
  );
  assert.throws(
    () =>
      parseNativeSessionExchange(
        request,
        { ...binding, requestId: binding.jobId, admitted: true, frame: compaction },
        binding.jobId,
      ),
    { reason: "invalid-native-reply", operation: "native.exchange" },
  );
});

test("native workspace file refusals carry only a known reason", () => {
  const request = {
    version: MEMBER_WORKER_VERSION,
    op: "native.exchange",
    requestId: "00000000-0000-4000-8000-000000000003",
    workspaceId: "00000000-0000-4000-8000-000000000004",
    jobId: "00000000-0000-4000-8000-000000000005",
    frame: null,
  } as const;
  const { frame: _, ...binding } = request;
  const refusal = {
    type: "workspaceFileChunk",
    turnId: request.jobId,
    callId: "publish-1",
    offset: 0,
    refusal: true,
  };
  const parse = (frame: object) =>
    parseNativeSessionExchange(request, { ...binding, admitted: true, frame }, request.jobId).frame;
  assert.deepEqual(parse(refusal), refusal);
  const known = { ...refusal, reason: "file_changed" };
  assert.deepEqual(parse(known), known);
  assert.throws(() => parse({ ...refusal, reason: "/work/private-name" }), {
    reason: "invalid-native-reply",
    operation: "native.exchange",
  });
});

test("journal reads authenticate the response envelope and require exact canonical chunks", () => {
  const chunk = MEMBER_WORKER_CHUNK_BYTES;
  const request = {
    version: MEMBER_WORKER_VERSION,
    op: "native.journal.read",
    requestId: "00000000-0000-4000-8000-000000000003",
    workspaceId: "00000000-0000-4000-8000-000000000004",
    jobId: "00000000-0000-4000-8000-000000000005",
    leaseId: "00000000-0000-4000-8000-000000000006",
    name: "events.jsonl",
    offset: chunk,
    limit: 3,
  } as const;
  const response = {
    version: request.version,
    op: request.op,
    requestId: request.requestId,
    workspaceId: request.workspaceId,
    jobId: request.jobId,
    data: "YWJj",
    totalBytes: chunk + 3,
    eof: true,
  };
  assert.deepEqual(parseMemberWorkerJournalRead(request, response), {
    data: Buffer.from("abc"),
    totalBytes: chunk + 3,
    eof: true,
  });
  const nonterminal = {
    ...response,
    data: Buffer.alloc(chunk).toString("base64"),
    totalBytes: chunk * 2 + 3,
    eof: false,
  };
  assert.equal(
    parseMemberWorkerJournalRead({ ...request, limit: chunk }, nonterminal).data.length,
    chunk,
  );
  assert.throws(() => parseMemberWorkerJournalRead(request, nonterminal), /invalid extent/u);
  assert.throws(
    () => parseMemberWorkerJournalRead(request, { ...response, jobId: "previous-job" }),
    /did not match the request/u,
  );
  for (const invalid of [
    { ...response, data: "YWJj\n" },
    { ...response, eof: false },
    { ...response, totalBytes: chunk + 4 },
    { ...response, totalBytes: chunk },
  ]) {
    assert.throws(() => parseMemberWorkerJournalRead(request, invalid));
  }
});

test("fixed native adapter bounds AF_UNIX frames and denies changed custody or revoked writes", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "member-control-"));
  const path = join(root, "control.sock");
  const endpoint = "/private/var/db/ai.grogu.member-worker-socket/control.sock";
  const endpointDirectory = "/private/var/db/ai.grogu.member-worker-socket";
  const sockets = new Set<net.Socket>();
  const clientSockets = new Set<net.Socket>();
  let response = Buffer.from('{"ready":true}');
  let claimedSize: number | undefined;
  let writes = 0;
  let current = true;
  let revokeOnConnect = false;
  let replaceOnConnect = false;
  let abortOnConnect: AbortController | undefined;
  let holdReply = false;
  const heldReplies: net.Socket[] = [];
  const settleHeldReplies = async () => {
    const closed = Promise.all(
      Array.from(
        clientSockets,
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once("close", () => resolve());
          }),
      ),
    );
    for (const socket of heldReplies) {
      if (!socket.writableEnded) {
        socket.end();
      }
    }
    await closed;
  };
  let replyArrived: (() => void) | undefined;
  let inodeOffset = 0;
  let reply: ((request: MemberWorkerRequest) => object) | undefined;
  const requests: MemberWorkerRequest[] = [];
  const diagnostics: string[] = [];
  let databaseMode = 0o40755;
  let socketDirectoryMode = 0o40731;
  const server = net.createServer((socket) => {
    if (sockets.size === 4) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const chunks: Buffer[] = [];
    let bytes = 0;
    let frameLength: number | undefined;
    const receive = (chunk: Buffer) => {
      chunks.push(chunk);
      bytes += chunk.length;
      if (frameLength === undefined && bytes >= 4) {
        frameLength = (chunks[0]!.length >= 4 ? chunks[0]! : Buffer.concat(chunks)).readUInt32BE(0);
      }
      if (frameLength === undefined || bytes < 4 + frameLength) {
        return;
      }
      assert.equal(bytes, 4 + frameLength);
      socket.off("data", receive);
      const frame = Buffer.concat(chunks, bytes);
      writes++;
      if (reply) {
        const end = frame[4] === 0 ? frame.indexOf(0, 5) : -1;
        const request: MemberWorkerRequest = JSON.parse(
          frame.subarray(end === -1 ? 4 : 5, end === -1 ? undefined : end).toString("utf8"),
        );
        if (end !== -1) {
          assert.equal(request.op, "native.journal.restore");
          assert.equal(Object.hasOwn(request.chunk, "data"), false);
          request.chunk.data = frame.subarray(end + 1);
        }
        requests.push(request);
        response = Buffer.from(JSON.stringify(reply(request)));
      }
      const header = Buffer.alloc(4);
      header.writeUInt32BE(claimedSize ?? response.length);
      socket.write(header.subarray(0, 1));
      socket.write(header.subarray(1));
      if (holdReply) {
        socket.write(response);
        heldReplies.push(socket);
        replyArrived?.();
      } else {
        socket.end(response);
      }
    };
    socket.on("data", receive);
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
      ...nodeProcess,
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
      ...fs,
      lstat: async (requested: string) => {
        const stat = await originalLstat(requested === endpoint ? path : root);
        Object.defineProperties(stat, {
          uid: { value: requested === endpoint ? 501 : 0 },
          gid: { value: requested === endpointDirectory ? 498 : 20 },
          mode: {
            value:
              requested === endpoint
                ? 0o140600
                : requested === endpointDirectory
                  ? socketDirectoryMode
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
      ...net,
      createConnection: (options: { path: string }) => {
        assert.equal(options.path, endpoint);
        if (revokeOnConnect) {
          current = false;
        }
        if (replaceOnConnect) {
          inodeOffset = 1;
        }
        abortOnConnect?.abort(new Error("Job network grant revoked."));
        const socket = originalConnect({ path });
        clientSockets.add(socket);
        socket.once("close", () => clientSockets.delete(socket));
        return socket;
      },
    },
  });
  const { createMemberWorkerControl, readMemberWorkerDiskPressure } =
    await import("./member-worker-control.js");
  const control = createMemberWorkerControl();
  const warmRequest: MemberWorkerRequest = {
    version: MEMBER_WORKER_VERSION,
    requestId: "00000000-0000-4000-8000-000000000001",
    op: "readiness",
  };
  const assertCurrent = () => {
    if (!current) {
      throw new Error("Revoked invocation.");
    }
  };
  assert.deepEqual(await control.exchange(warmRequest, assertCurrent), { ready: true });
  const leaseId = "00000000-0000-4000-8000-000000000002";
  await t.test("only journal restore can send a full restore frame", async () => {
    const nextOffset = NATIVE_JOURNAL_RESTORE_CHUNK_BYTES;
    const restore = {
      ...warmRequest,
      op: "native.journal.restore",
      workspaceId: leaseId,
      jobId: leaseId,
      leaseId,
      name: "events.jsonl",
      offset: 0,
      chunk: {
        data: Buffer.alloc(nextOffset, 0xff),
        totalBytes: nextOffset,
        eof: true,
      },
    } as const;
    const ack = { nextOffset, complete: true };
    reply = () => ack;
    assert.deepEqual(await control.exchange(restore, assertCurrent), ack);
    assert.deepEqual(requests.pop(), restore);
    const before = writes;
    const oversizedRead = {
      ...warmRequest,
      op: "workspace.read",
      workspaceId: leaseId,
      path: "x".repeat(MEMBER_WORKER_FRAME_BYTES),
      offset: 0,
      limit: 1,
    } as const;
    const log = t.mock.method(process.stderr, "write", (line: string) => {
      diagnostics.push(line);
      return true;
    });
    try {
      await assert.rejects(control.exchange(oversizedRead, assertCurrent), {
        message: "The script request is too large.",
      });
      assert.match(diagnostics.pop() ?? "", /"reason":"request-size"/u);
    } finally {
      log.mock.restore();
    }
    assert.equal(writes, before);
  });
  const refusal = { ...warmRequest, error: "capacity" };
  reply = () => refusal;
  const stderr = t.mock.method(process.stderr, "write", (line: string) => {
    diagnostics.push(line);
    return true;
  });
  assert.deepEqual(
    await control.exchange(warmRequest, assertCurrent, undefined, undefined, {
      id: leaseId,
      background: true,
    }),
    refusal,
  );
  assert.deepEqual(diagnostics.splice(0), [
    `[protected-worker-refusal] {"op":"readiness","requestId":"${warmRequest.requestId}","owner":"warm","leaseId":"${leaseId}","reason":"capacity","errorClass":"worker_refusal"}\n`,
  ]);
  const closeRequest = { ...warmRequest, op: "workspace.close", workspaceId: leaseId } as const;
  reply = (request) => ({ ...request, error: "workspace-scratch-retained" });
  await control.exchange(closeRequest, assertCurrent);
  assert.deepEqual(diagnostics.splice(0), [
    `[protected-worker-refusal] {"op":"workspace.close","requestId":"${closeRequest.requestId}","owner":"foreground","reason":"workspace-scratch-retained","errorClass":"worker_refusal"}\n`,
  ]);
  stderr.mock.restore();
  const diagnosticPath = `$.field[1][1]${"[0]".repeat(14)}`;
  const depthRefusal = {
    version: MEMBER_WORKER_VERSION,
    error: "request-too-deep",
    path: diagnosticPath,
  };
  const captureDepth = t.mock.method(process.stderr, "write", (line: string) => {
    diagnostics.push(line);
    return true;
  });
  reply = () => depthRefusal;
  await assert.rejects(control.exchange(warmRequest, assertCurrent), {
    message: `Request too deeply nested at ${diagnosticPath}.`,
  });
  assert.equal(
    diagnostics.shift(),
    `[protected-worker-refusal] {"op":"readiness","requestId":"${warmRequest.requestId}","owner":"foreground","reason":"request-too-deep","path":"${diagnosticPath}"}\n`,
  );
  reply = () => {
    current = false;
    return refusal;
  };
  await assert.rejects(control.exchange(warmRequest, assertCurrent), /Revoked invocation/u);
  current = true;
  assert.match(
    diagnostics.shift() ?? "",
    /^\[protected-worker-refusal\] \{"op":"readiness","requestId":"[^"]+","owner":"foreground","reason":"unknown","errorKind":"Error@member-worker-control\.test\.ts:\d+"\}\n$/u,
  );
  assert.equal(
    memberWorkerErrorKind(
      Object.assign(new Error("write /Users/member/private"), { code: "EPIPE" }),
    ),
    "EPIPE",
  );
  const malformedRefusal = { ...depthRefusal, path: `${diagnosticPath}.private-key` };
  reply = () => malformedRefusal;
  const unbound = await control.exchange(warmRequest, assertCurrent);
  assert.throws(
    () => parseMemberWorkerResponse(warmRequest, {}, unbound),
    /did not match the request/u,
  );
  assert.doesNotMatch(diagnostics.join(""), /private-key|request-too-deep/u);
  captureDepth.mock.restore();
  diagnostics.length = 0;
  const probe = control.supportsNetworklessExecution;
  assert.ok(probe);
  const probeSignal = new AbortController().signal;
  reply = (request) => {
    assert.equal(request.op, "readiness.networkless");
    return { version: MEMBER_WORKER_VERSION, error: "invalid-request" };
  };
  assert.equal(await probe(assertCurrent, probeSignal), false);
  reply = (request) => ({ ...request, error: "not-ready" });
  assert.equal(await probe(assertCurrent, probeSignal), false);
  reply = (request) => ({ ...request, requestId: warmRequest.requestId, ready: true });
  await assert.rejects(probe(assertCurrent, probeSignal), /did not match the request/u);

  reply = (request) => {
    assert.equal(request.op, "readiness.disk");
    return { ...request, pressure: "critical" };
  };
  assert.equal(await readMemberWorkerDiskPressure(probeSignal, control), "critical");
  reply = (request) => ({ ...request, error: "not-ready" });
  assert.equal(await readMemberWorkerDiskPressure(probeSignal, control), "unavailable");
  reply = () => ({ version: MEMBER_WORKER_VERSION, error: "invalid-request" });
  assert.equal(await readMemberWorkerDiskPressure(probeSignal, control), "unavailable");
  reply = (request) => ({ ...request, requestId: warmRequest.requestId, pressure: "normal" });
  await assert.rejects(
    readMemberWorkerDiskPressure(probeSignal, control),
    /did not match the request/u,
  );
  reply = (request) => ({ ...request, ready: true });
  assert.equal(await probe(assertCurrent, probeSignal), true);
  reply = undefined;
  databaseMode = 0o40775;
  const beforeWritableParent = writes;
  await assert.rejects(control.exchange(warmRequest, assertCurrent), {
    code: "script_transport_unavailable",
    operation: "readiness",
    transportReason: "endpoint-directory-custody",
  });
  assert.equal(writes, beforeWritableParent);
  databaseMode = 0o40755;
  socketDirectoryMode = 0o40733;
  const beforeOpenSocketDirectory = writes;
  await assert.rejects(control.exchange(warmRequest, assertCurrent), /directory custody/u);
  assert.equal(writes, beforeOpenSocketDirectory);
  socketDirectoryMode = 0o40731;
  for (const [bytes, length, error] of [
    [Buffer.from('{"ready":true,"\\u0072eady":false}'), undefined, /duplicate keys/u],
    [Buffer.from([0xff]), undefined, /encoded data/u],
    [Buffer.from("{}"), 96 * 1024 + 1, /frame size/u],
    [Buffer.from("{}"), 3, /before confirming/u],
    [Buffer.from("{}!"), 2, /trailing frame bytes/u],
  ] as const) {
    response = bytes;
    claimedSize = length;
    await assert.rejects(control.exchange(warmRequest, assertCurrent), error);
  }
  claimedSize = undefined;
  response = Buffer.from('{"ready":true}');
  abortOnConnect = new AbortController();
  const beforeAbort = writes;
  await assert.rejects(
    control.exchange(warmRequest, assertCurrent, abortOnConnect.signal),
    /Job network grant revoked/u,
  );
  assert.equal(writes, beforeAbort);
  abortOnConnect = undefined;
  holdReply = true;
  const replyGate = new Promise<void>((resolve) => {
    replyArrived = resolve;
  });
  const inFlight = new AbortController();
  const held = control.exchange(warmRequest, assertCurrent, inFlight.signal);
  await replyGate;
  inFlight.abort(new Error("Active job control revoked."));
  await assert.rejects(held, /Active job control revoked/u);
  await settleHeldReplies();
  await t.test("user work and warm-ups outrank automation runs for control slots", async () => {
    heldReplies.length = 0;
    holdReply = true;
    const previousReply = reply;
    reply = (request) => ({ ...request, ready: true });
    let slotsHeld = Promise.withResolvers<void>();
    let expectedHeld = 2;
    replyArrived = () => {
      if (heldReplies.length === expectedHeld) {
        slotsHeld.resolve();
      }
    };
    const waitForHeld = async (count: number) => {
      if (heldReplies.length < count) {
        expectedHeld = count;
        await slotsHeld.promise;
      }
      slotsHeld = Promise.withResolvers<void>();
    };
    const lanes = new AbortController();
    const request = (name: string) => ({
      ...warmRequest,
      requestId: `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").padStart(12, "0")}`,
    });
    const sent = (name: string) =>
      requests.some(({ requestId }) => requestId === request(name).requestId);
    const run = (name: string) =>
      control.exchange(request(name), assertCurrent, lanes.signal, undefined, {
        backgroundRun: true,
      });
    const operations = [run("run1"), run("run2")];
    try {
      await waitForHeld(2);
      // Two runs leave the last slot to user work even though it is free.
      operations.push(run("run3"));
      operations.push(control.exchange(request("user1"), assertCurrent, lanes.signal));
      await waitForHeld(3);
      assert.equal(sent("run3"), false);
      operations.push(
        control.exchange(request("warm"), assertCurrent, lanes.signal, undefined, {
          id: leaseId,
          background: true,
        }),
        control.exchange(request("user2"), assertCurrent, lanes.signal),
      );
      for (const count of [4, 5, 6]) {
        heldReplies[count - 4]?.end();
        await waitForHeld(count);
      }
      assert.deepEqual(
        requests.slice(-3).map(({ requestId }) => requestId),
        ["user2", "warm", "run3"].map((name) => request(name).requestId),
      );
    } finally {
      lanes.abort();
      await Promise.allSettled(operations);
      await settleHeldReplies();
      reply = previousReply;
      response = Buffer.from('{"ready":true}');
      replyArrived = undefined;
    }
  });
  heldReplies.length = 0;
  holdReply = true;
  const allDispatched = Promise.withResolvers<void>();
  replyArrived = () => {
    if (heldReplies.length === 3) {
      allDispatched.resolve();
    }
  };
  const overlapping = new AbortController();
  const exchanges = Array.from({ length: 3 }, (_, index) =>
    control.exchange(
      warmRequest,
      assertCurrent,
      overlapping.signal,
      undefined,
      index < 2 ? { id: leaseId, background: true } : undefined,
    ),
  );
  try {
    await allDispatched.promise;
    const cancelled = new AbortController();
    const beforeWait = writes;
    const abandoned = control.exchange(warmRequest, assertCurrent, cancelled.signal);
    cancelled.abort(new Error("Queued foreground request revoked."));
    await assert.rejects(abandoned, /Queued foreground request revoked/u);
    assert.equal(writes, beforeWait);
    const next = control.exchange(warmRequest, assertCurrent, overlapping.signal);
    exchanges.push(next);
    holdReply = false;
    heldReplies[0]?.end();
    assert.deepEqual(await next, { ready: true });
    assert.equal(writes, beforeWait + 1);
  } finally {
    overlapping.abort();
    await Promise.allSettled(exchanges);
    await settleHeldReplies();
  }
  await t.test("a busy control socket does not discard an admitted warm worker", async () => {
    heldReplies.length = 0;
    holdReply = true;
    const saturated = Promise.withResolvers<void>();
    replyArrived = () => {
      if (heldReplies.length === 3) {
        saturated.resolve();
      }
    };
    const workspaceId = "00000000-0000-4000-8000-000000000004";
    const jobId = "00000000-0000-4000-8000-000000000005";
    const poll = {
      ...warmRequest,
      requestId: "00000000-0000-4000-8000-000000000009",
      workspaceId,
      jobId,
      op: "native.exchange",
      frame: null,
    } as const;
    const claim = {
      ...warmRequest,
      requestId: "00000000-0000-4000-8000-000000000010",
      workspaceId,
      jobId,
      op: "native.claim",
    } as const;
    reply = (request) => {
      switch (request.op) {
        case "native.exchange":
          return { ...request, admitted: true, frame: null };
        case "native.claim":
          return { ...request, claimed: true };
        default:
          return { ...request, ready: true };
      }
    };
    const lifetime = new AbortController();
    const operations = Array.from({ length: 3 }, () =>
      control.exchange(warmRequest, assertCurrent, lifetime.signal),
    );
    try {
      await saturated.promise;
      const waits: number[] = [];
      const admission = control.exchange(poll, assertCurrent, lifetime.signal, undefined, {
        id: leaseId,
        background: true,
        noteControlWait: (milliseconds) => waits.push(milliseconds),
      });
      void admission.catch(() => {});
      operations.push(admission);
      holdReply = false;
      const user = { ...warmRequest, requestId: "00000000-0000-4000-8000-000000000011" };
      const userSend = control.exchange(user, assertCurrent, lifetime.signal);
      operations.push(userSend);
      assert.ok(!requests.some(({ requestId }) => requestId === poll.requestId));
      heldReplies[0]?.end();
      await userSend;
      heldReplies[1]?.end();
      assert.deepEqual(await admission, { ...poll, admitted: true, frame: null });
      const order = requests.map(({ requestId }) => requestId);
      assert.ok(order.indexOf(user.requestId) < order.indexOf(poll.requestId));
      assert.equal(waits.length, 1);
      assert.ok(waits.every((milliseconds) => milliseconds > 0));
      assert.deepEqual(
        await control.exchange(claim, assertCurrent, lifetime.signal, undefined, {
          id: leaseId,
          background: false,
        }),
        { ...claim, claimed: true },
      );
    } finally {
      lifetime.abort();
      await Promise.allSettled(operations);
      await settleHeldReplies();
    }
  });
  await t.test("full control load keeps health ready and queues new work", async () => {
    heldReplies.length = 0;
    holdReply = true;
    const firstDispatched = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    replyArrived = () => {
      firstDispatched.resolve();
      if (heldReplies.length === 3) {
        dispatched.resolve();
      }
    };
    const lifetime = new AbortController();
    const cancelled = new AbortController();
    const abandoned = control.exchange(
      warmRequest,
      assertCurrent,
      AbortSignal.any([lifetime.signal, cancelled.signal]),
    );
    const active = [abandoned];
    try {
      await firstDispatched.promise;
      const [abandonedSocket] = clientSockets;
      assert.ok(abandonedSocket);
      active.push(
        control.exchange(warmRequest, assertCurrent, lifetime.signal),
        control.exchange(warmRequest, assertCurrent, lifetime.signal),
      );
      await dispatched.promise;
      const cancellation = assert.rejects(abandoned, /Dispatched work was abandoned/u);
      cancelled.abort(new Error("Dispatched work was abandoned."));
      await cancellation;
      assert.equal(abandonedSocket.destroyed, false);
      holdReply = false;
      reply = (request) => ({ ...request, ready: true });
      const sampled = Promise.withResolvers<void>();
      let clockReads = 0;
      const health = startProtectedWorkerHealth(
        async (signal) => {
          const receipt = await control.exchange(warmRequest, assertCurrent, signal, undefined, {
            healthProbe: true,
          });
          assert.deepEqual(receipt, { ...warmRequest, ready: true });
        },
        () => assert.fail("Capacity must not raise a worker outage."),
        () => {
          if (++clockReads === 2) {
            sampled.resolve();
          }
          return 0;
        },
      );
      try {
        await sampled.promise;
        const origin = "https://synthetic.example";
        const entry = createProtectedReleaseEntry({
          origin,
          runtimeUrl: "http://127.0.0.1:19791",
          fetch: async () => {
            const ready = health.ready();
            return Response.json({ ready }, { status: ready ? 200 : 503 });
          },
        });
        assert.equal((await entry.fetch(new Request(`${origin}/healthz`))).status, 200);
      } finally {
        health.stop();
      }

      const open: MemberWorkerRequest = {
        version: MEMBER_WORKER_VERSION,
        requestId: "00000000-0000-4000-8000-000000000006",
        workspaceId: "00000000-0000-4000-8000-000000000004",
        memberKey: "00000000-0000-4000-8000-000000000007",
        op: "workspace.open",
      };
      reply = (request) =>
        request.op === "workspace.open"
          ? { ...request, opened: true }
          : { ...request, closing: true, settled: true };
      const beforeQueue = writes;
      const opening = control.exchange(open, assertCurrent, lifetime.signal);
      active.push(opening);
      const close: MemberWorkerRequest = {
        version: MEMBER_WORKER_VERSION,
        requestId: "00000000-0000-4000-8000-000000000003",
        workspaceId: "00000000-0000-4000-8000-000000000004",
        op: "workspace.close",
      };
      const closures = Promise.all([
        control.exchange(close, assertCurrent, lifetime.signal),
        control.exchange(
          { ...close, requestId: "00000000-0000-4000-8000-000000000005" },
          assertCurrent,
          lifetime.signal,
          undefined,
          { id: leaseId, background: true },
        ),
      ]);
      assert.equal(writes, beforeQueue);
      heldReplies[0]?.end();
      assert.deepEqual(await opening, { ...open, opened: true });
      assert.deepEqual(
        (await closures).map((receipt) =>
          typeof receipt === "object" && receipt && "settled" in receipt ? receipt.settled : null,
        ),
        [true, true],
      );
      assert.equal(writes, beforeQueue + 3);
      assert.deepEqual(
        requests.slice(-3).map((request) => request.op),
        ["workspace.open", "workspace.close", "workspace.close"],
      );
    } finally {
      lifetime.abort();
      await Promise.allSettled(active);
      await settleHeldReplies();
      reply = undefined;
      response = Buffer.from('{"ready":true}');
    }
  });
  holdReply = false;
  replyArrived = undefined;
  replaceOnConnect = true;
  const beforeReplacement = writes;
  await assert.rejects(control.exchange(warmRequest, assertCurrent), /changed during connection/u);
  assert.equal(writes, beforeReplacement);
  replaceOnConnect = false;
  inodeOffset = 0;
  revokeOnConnect = true;
  const before = writes;
  await assert.rejects(control.exchange(warmRequest, assertCurrent), /Revoked invocation/u);
  assert.equal(writes, before);
  current = true;
  revokeOnConnect = false;
  let paused = Promise.withResolvers<void>();
  const pauseState: { wake?: () => void } = {};
  const releasePause = () => {
    assert.ok(pauseState.wake);
    pauseState.wake();
  };
  const pause = (delay: number, _value: unknown, options: { signal: AbortSignal }) => {
    assert.equal(delay, 250);
    paused.resolve();
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener("abort", abort, { once: true });
      pauseState.wake = () => {
        options.signal.removeEventListener("abort", abort);
        resolve();
      };
    });
  };
  // The broker calls timers.setTimeout on the default export, so replace it there as well.
  t.mock.module("node:timers/promises", {
    exports: {
      ...timers,
      default: { ...timers, setTimeout: pause },
      setTimeout: pause,
    },
  });
  const envelope = (request: MemberWorkerRequest) => ({
    version: request.version,
    requestId: request.requestId,
    op: request.op,
  });
  await t.test(
    "cold private admission waits for a bound native readiness refusal, without Jobs",
    async (cold) => {
      cold.mock.timers.enable({ apis: ["setTimeout"] });
      const { createProtectedScriptBroker } = await import("./member-scripts.js");
      requests.length = 0;
      reply = (request) => ({
        ...envelope(request),
        ...(requests.length === 1 ? { error: "not-ready" } : { ready: true }),
      });
      const broker = createProtectedScriptBroker({ control, enabled: false, onCleanupError() {} });
      cold.after(() => broker.shutdown());
      await broker.start();
      const observed = broker
        .admitTest({ signal: new AbortController().signal, assertCurrent })
        .then(
          (admission) => ({ admission }),
          (error: unknown) => ({ error }),
        );
      const phase = await Promise.race([paused.promise.then(() => ({ paused: true })), observed]);
      assert.ok(
        "paused" in phase,
        "Cold private readiness must wait instead of latching not-ready.",
      );
      assert.equal(requests.length, 1);
      releasePause();
      const result = await observed;
      assert.ok(
        "admission" in result,
        "Cold private readiness must finish before admitting a scope.",
      );
      assert.deepEqual(broker.availability(), { available: false, reason: "disabled" });
      assert.deepEqual(
        requests.map((request) => request.op),
        ["readiness", "readiness"],
      );
      assert.notEqual(requests[0]?.requestId, requests[1]?.requestId);
      await result.admission.retire();
    },
  );
  for (const [name, fields, error] of [
    ["genuine native failure", { error: "internal-error" }, /internal-error/u],
    ["wrong receipt identity", { requestId: "unrelated", ready: true }, /match the request/u],
    ["invalid readiness result", { ready: false }, /invalid operation result/u],
  ] as const) {
    await t.test(`private preparation latches ${name} without retrying`, async (failure) => {
      const { createProtectedScriptBroker } = await import("./member-scripts.js");
      requests.length = 0;
      reply = (request) => ({ ...envelope(request), ...fields });
      const broker = createProtectedScriptBroker({ control, enabled: false, onCleanupError() {} });
      failure.after(() => broker.shutdown());
      const owner = { signal: new AbortController().signal, assertCurrent };
      await assert.rejects(broker.admitTest(owner), (admissionError: unknown) => {
        assert.ok(admissionError instanceof MemberWorkerAdmissionFailure);
        assert.equal(admissionError.phase, "native-readiness");
        assert.ok(admissionError.cause instanceof Error);
        assert.match(admissionError.cause.message, error);
        return true;
      });
      await assert.rejects(broker.admitTest(owner), /unavailable/u);
      assert.deepEqual(
        requests.map((request) => request.op),
        ["readiness"],
      );
    });
  }
  for (const reason of ["abort", "authority", "deadline"] as const) {
    await t.test(
      `cold private readiness stops on ${reason} before another request`,
      async (stop) => {
        stop.mock.timers.enable({ apis: ["setTimeout"] });
        const { createProtectedScriptBroker } = await import("./member-scripts.js");
        paused = Promise.withResolvers<void>();
        delete pauseState.wake;
        requests.length = 0;
        reply = (request) => ({ ...envelope(request), error: "not-ready" });
        const broker = createProtectedScriptBroker({
          control,
          enabled: false,
          onCleanupError() {},
        });
        stop.after(() => broker.shutdown());
        const abort = new AbortController();
        const observed = broker.admitTest({ signal: abort.signal, assertCurrent });
        const rejected = assert.rejects(observed, (failure: unknown) => {
          assert.ok(failure instanceof MemberWorkerAdmissionFailure);
          assert.ok(failure.cause instanceof Error);
          assert.match(
            failure.cause.message,
            reason === "authority" ? /Revoked invocation/u : /aborted|not-ready/u,
          );
          return true;
        });
        await paused.promise;
        if (reason === "abort") {
          abort.abort();
        } else if (reason === "authority") {
          current = false;
          releasePause();
        } else {
          stop.mock.timers.tick(120_000);
        }
        await rejected;
        current = true;
        await assert.rejects(
          broker.admitTest({ signal: new AbortController().signal, assertCurrent }),
          /unavailable/u,
        );
        assert.deepEqual(
          requests.map((request) => request.op),
          ["readiness"],
        );
      },
    );
  }
});
