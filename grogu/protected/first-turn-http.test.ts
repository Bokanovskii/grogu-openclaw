import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { crc32, deflateSync } from "node:zlib";
import { authorizedUserFilesDirectory } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { isRecord } from "../../src/utils.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import { protectedApiReasonHeader } from "./api-response-outcomes.js";
import { attachmentPath } from "./attachments.js";
import { measureStorageLimits } from "./capacity.js";
import { chatFilesDirectory } from "./chat-files.js";
import { ProtectedError } from "./errors.js";
import { createProtectedHttp } from "./http.js";
import { openProtectedMemberFilesRoot, retainedMemberAttachmentPath } from "./member-files.js";
import {
  MemberWorkerConnectionLost,
  MemberWorkerFailure,
  MemberWorkerRetirementError,
} from "./member-worker-contract.js";
import { protectedMaxFileBytes } from "./settings.js";
import { admitSyntheticReply } from "./sharing-fixture.test-support.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import { projectToolResult } from "./tool-events.js";

function syntheticPhoto(height: number) {
  const width = 2500;
  const chunk = (type: string, bytes: Buffer) => {
    const frame = Buffer.alloc(bytes.length + 12);
    frame.writeUInt32BE(bytes.length);
    frame.write(type, 4);
    bytes.copy(frame, 8);
    frame.writeUInt32BE(crc32(frame.subarray(4, -4)), frame.length - 4);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((width + 1) * height), { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

void test("first turn admission at the member storage limit", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("This fixture never calls a provider."));
  const stateDir = path.resolve(".artifacts", `first-turn-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const memberFiles = await openProtectedMemberFilesRoot(stateDir);
  await chmod(path.dirname(memberFiles.rootReal), 0o750);
  await chmod(memberFiles.rootReal, 0o750);
  const scope = await useTestStorageKey(t, stateDir);
  scope.defer(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://first-turn.example";
  await migrateProtectedSubjects(stateDir, { issuer: origin, subjects: ["alice", "bob"] });
  const storageLimits = measureStorageLimits(stateDir);
  const expiresAt = Date.now() + 120_000;
  let dispatches = 0;
  const entered = createDeferred();
  const resume = createDeferred();
  const detachedReply = createDeferred();
  const detachedSaved = createDeferred();
  const detachedAdmitting = createDeferred();
  const admitDetached = createDeferred();
  const spendRemainder = createDeferred<number | undefined>();
  let quotaProbePassed = false;
  let quotaWorker: { folder: string; release(): Promise<void> } | undefined;
  const draftFile = Buffer.from([0, 255, 128, 10, 13, 0]);
  const photos = [syntheticPhoto(1000), syntheticPhoto(2400)];
  const journalPhotos = [syntheticPhoto(120), syntheticPhoto(240)].map((bytes) => ({
    bytes,
    mimeType: "image/png",
  }));
  let photoFailure: unknown;
  const requestedFile = "Requested first-turn result.";
  let expireAfterUpload: (() => Promise<boolean>) | undefined;
  const availableAfterHold = 68 * 1024;
  const appOptions: Parameters<typeof createProtectedHttp>[0] = {
    origin,
    accessIssuer: origin,
    directory: { issuer: origin, allowedSubjects: ["alice", "bob"] },
    stateDir,
    usersRoot: await root(usersDir),
    maxChatsPerUser: 100,
    maxFileBytes: protectedMaxFileBytes,
    storageLimits,
    verifyIdentity: async (request) => {
      const subject = request.headers.get("cookie")!;
      const upload = expireAfterUpload;
      let expired = false;
      const assertCurrent = () => {
        if (expired) {
          throw new ProtectedError(401, "unauthorized", "Sign in again to continue.");
        }
      };
      return {
        issuer: origin,
        subject,
        kind: "human",
        sessionId: `synthetic-${subject}`,
        expiresAt,
        assertCurrent,
        async revalidate() {
          if (upload && (await upload())) {
            expired = true;
          }
          assertCurrent();
        },
      };
    },
    turns: {
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          attachments: { inputs: ["text", "image"], maxImages: 2 },
        },
      ],
      async run(turn) {
        assert.deepEqual(turn.nativeChatWorkspace, {
          profileDirectory: authorizedUserFilesDirectory(turn.profileId),
          chatId: turn.id,
        });
        for (const { metadata, bytes } of turn.input.attachments ?? []) {
          const file = path.join(
            memberFiles.rootReal,
            turn.nativeChatWorkspace.profileDirectory,
            "chats",
            turn.id,
            path.basename(attachmentPath(metadata)),
          );
          assert.equal((await stat(file)).mode & 0o777, 0o640);
          assert.deepEqual(await readFile(file), bytes);
        }
        if (turn.input.text === "x".repeat(12 * 1024)) {
          assert.ok(turn.holdNativeChatWorkspace);
          quotaWorker = {
            folder: path.join(
              memberFiles.rootReal,
              turn.nativeChatWorkspace.profileDirectory,
              "chats",
              turn.id,
            ),
            release: turn.holdNativeChatWorkspace().release,
          };
        }
        if (turn.input.text === "Hold reservation") {
          const remaining = await spendRemainder.promise;
          if (remaining === undefined) {
            return;
          }
          const file = `chats/${turn.id}/quota-proof`;
          const bytes = remaining - 3 * 4096 - turn.files.storedSize(0);
          const contents = Buffer.alloc(bytes);
          await turn.files.create(file, contents);
          assert.ok(
            await turn.memoryFiles!.removeFileIfBytesMatch(file, contents, turn.revalidate),
          );
          quotaProbePassed = true;
          return;
        }
        if (turn.input.text === "Inspect the photos") {
          try {
            const publish = await admitSyntheticReply(turn, journalPhotos);
            const batch = turn.input.attachments ?? [];
            assert.equal(batch.length, photos.length);
            for (const [index, attachment] of batch.entries()) {
              assert.ok(attachment.modelImage);
              assert.ok(photos[index]?.equals(attachment.modelImage.bytes));
              assert.equal(attachment.modelImage.mimeType, "image/png");
              assert.ok(
                photos[index]?.equals(await turn.files.read(attachmentPath(attachment.metadata))),
              );
            }
            await publish("Both photos received");
          } catch (error) {
            photoFailure = error;
            throw error;
          }
          return;
        }
        if (turn.input.text === "Detached") {
          detachedAdmitting.resolve();
          await admitDetached.promise;
        }
        const publish = await admitSyntheticReply(turn);
        dispatches++;
        if (turn.input.text === "Before cutover" || turn.input.text === "Not sent before cutover") {
          await publish("Saved once");
          return;
        }
        if (turn.input.text === "Filesystem outage") {
          throw new MemberWorkerFailure("filesystem-unavailable", "native.start");
        }
        if (turn.input.text === "Worker failure") {
          turn.nativeTurnFailure?.({
            phase: "sdk_session",
            reason: "sdk_error",
            summary: "Native session retirement was not confirmed.",
          });
          throw new MemberWorkerRetirementError(
            new MemberWorkerConnectionLost("Synthetic worker disconnect."),
            new Error("Synthetic settlement failure."),
          );
        }
        if (turn.input.text === "Detached") {
          await detachedReply.promise;
          await publish("Still saved");
          detachedSaved.resolve();
          return;
        }
        if (turn.input.text === "Unrelated during close") {
          await publish("Unrelated answer");
          return;
        }
        if (turn.input.text === "Send during creation") {
          const [attachment] = turn.availableAttachments ?? [];
          assert.ok(attachment);
          assert.equal((await turn.files.read(attachmentPath(attachment))).toString(), "synthetic");
          await publish("Attachment received");
          return;
        }
        const [attachment, ...others] = turn.availableAttachments ?? [];
        assert.ok(attachment);
        assert.equal(others.length, 0);
        assert.deepEqual(await turn.files.read(attachmentPath(attachment)), draftFile);
        entered.resolve();
        await resume.promise;
        assert.ok(turn.fileActions && turn.file);
        const committed = await turn.fileActions.execute({
          action: "create",
          filename: "result.txt",
          encoding: "utf8",
          content: requestedFile,
        });
        const [file] = projectToolResult("file", committed).files ?? [];
        assert.ok(file);
        await turn.file(file);
        await publish("Synthetic answer");
      },
    },
  };
  const app = createProtectedHttp(appOptions);
  scope.defer(() => app.shutdown());
  scope.defer(() => resume.resolve());
  scope.defer(() => detachedReply.resolve());
  scope.defer(() => spendRemainder.resolve(undefined));
  const call = (subject: string, route: string, profile?: string, data?: object) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        method: data ? "POST" : "GET",
        headers: {
          origin,
          cookie: subject,
          ...(data && !(data instanceof FormData) ? { "content-type": "application/json" } : {}),
          ...(profile ? { "x-grogu-profile": profile } : {}),
        },
        ...(data ? { body: data instanceof FormData ? data : JSON.stringify(data) } : {}),
      }),
    );
  const me = await call("alice", "/me");
  assert.equal(me.status, 200, await me.clone().text());
  const aliceMe = await me.json();
  assert.equal(aliceMe.capabilities.firstTurn, true);
  const alice = aliceMe.user.id;
  const bob = (await (await call("bob", "/me")).json()).user.id;
  const sharePath = path.dirname(memberFiles.rootReal);
  await chmod(sharePath, 0o751);
  try {
    const unavailable = await call("alice", "/artifacts", alice);
    assert.equal(unavailable.status, 500);
  } finally {
    await chmod(sharePath, 0o750);
  }
  const recoveredFiles = await call("alice", "/artifacts", alice);
  assert.equal(recoveredFiles.status, 200, await recoveredFiles.clone().text());
  assert.deepEqual((await recoveredFiles.json()).artifacts, []);
  const bobsChatId = (await (await call("bob", "/chats", bob, { title: "Bob's chat" })).json()).chat
    .id;
  const readBobsChat = async () =>
    (await (await call("bob", `/chats/${bobsChatId}`, bob)).json()).chat;
  const bobsChat = await readBobsChat();
  const explicit = await call("alice", "/chats", alice, { title: "Keep" });
  assert.equal(explicit.status, 200, await explicit.clone().text());
  const retained = (await explicit.json()).chat;
  const initialChats = (await (await call("alice", "/chats")).json()).chats as { id: string }[];
  // Use a sparse file to exercise the initialized member limit without allocating that much disk.
  const dir = path.join(usersDir, authorizedUserFilesDirectory(alice), "chats", retained.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const fill = path.join(dir, "synthetic-fill");
  await writeFile(fill, Buffer.alloc(128), { mode: 0o600 });
  const measured = await call("alice", "/storage/chats", alice);
  assert.equal(measured.status, 200, await measured.clone().text());
  const storage = await measured.json();
  assert.equal(storage.limitBytes, storageLimits.userBytes);
  await truncate(fill, 128 + storage.limitBytes - storage.usedBytes - 40 * 1024);
  const request = { provider: "sparky", text: "First message", requestId: randomUUID() };
  const draftData = {
    ...request,
    title: "Trip",
    selectedAgentId: "grogu",
  };
  const upload = (data: object, ...files: File[]) => {
    const form = new FormData();
    form.set("turn", JSON.stringify(data));
    for (const file of files) {
      form.append("file", file);
    }
    return form;
  };
  const file = new File([new Uint8Array(draftFile)], "draft.bin");
  const draft = upload(draftData, file);
  const recovery = `/first-turns/${request.requestId}`;
  const rejected = await call("alice", "/first-turns", alice, draft);
  assert.equal(rejected.status, 413, await rejected.clone().text());
  assert.equal((await rejected.json()).error.code, "quota_exceeded");
  assert.equal((await call("alice", recovery, alice)).status, 404);
  assert.deepEqual(
    (await (await call("alice", "/chats")).json()).chats.map((c: { id: string }) => c.id),
    initialChats.map((chat) => chat.id),
  );
  // An explicit create is still authoritative, even if its later first turn fails.
  const created = await call("alice", "/chats", alice, {});
  assert.equal(created.status, 200, await created.clone().text());
  const { chat } = await created.json();
  const rejection = await call("alice", `/chats/${chat.id}/turns`, alice, request);
  assert.equal(rejection.status, 413, await rejection.clone().text());
  assert.equal((await rejection.json()).error.code, "quota_exceeded");
  const listed = (await (await call("alice", "/chats")).json()).chats;
  assert.equal(listed.length, initialChats.length + 1);
  const reloaded = (await (await call("alice", `/chats/${chat.id}`)).json()).chat;
  assert.equal(reloaded.title, "New chat");
  assert.deepEqual(reloaded.messages, []);
  assert.equal(dispatches, 0);
  assert.deepEqual(await readBobsChat(), bobsChat);
  // The attachment fits, but the first journal generation does not.
  await truncate(fill, 128);
  const usage = await (await call("alice", "/storage/chats", alice)).json();
  await truncate(fill, 128 + usage.limitBytes - usage.usedBytes - availableAfterHold - 16 * 1024);
  const held = await call("alice", `/chats/${retained.id}/turns`, alice, {
    provider: "sparky",
    text: "Hold reservation",
  });
  assert.equal(held.status, 200, held.ok ? "" : await held.text());
  const directories = await readdir(path.dirname(dir));
  const usedWhileHeld = async (): Promise<number> => {
    const response = await call("alice", "/storage/chats", alice);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).usedBytes;
  };
  const beforeFailures = await usedWhileHeld();
  const memberDirectory = authorizedUserFilesDirectory(alice);
  const workspaceRoot = await openProtectedMemberFilesRoot(stateDir);
  // Revoke before the other failures use quota to store their admission diagnostics.
  const memberChats = path.join(workspaceRoot.rootReal, memberDirectory, "chats");
  const beforeUpload = existsSync(memberChats) ? await readdir(memberChats) : [];
  expireAfterUpload = async () => {
    if (!existsSync(memberChats)) {
      return false;
    }
    for (const id of await readdir(memberChats)) {
      if (!beforeUpload.includes(id) && (await readdir(path.join(memberChats, id))).length) {
        return true;
      }
    }
    return false;
  };
  const revoked = await call("alice", "/first-turns", alice, draft);
  expireAfterUpload = undefined;
  assert.equal(revoked.status, 401, await revoked.clone().text());
  assert.equal((await revoked.json()).error.code, "unauthorized");
  assert.equal((await call("alice", recovery, alice)).status, 404);
  assert.deepEqual(await readdir(path.dirname(dir)), directories);
  const rollback = await call(
    "alice",
    "/first-turns",
    alice,
    upload(
      {
        ...draftData,
        text: "x".repeat(12 * 1024),
      },
      file,
    ),
  );
  assert.equal(rollback.status, 200, await rollback.clone().text());
  assert.match(await rollback.text(), /"type":"error","code":"quota_exceeded"/u);
  assert.equal((await call("alice", recovery, alice)).status, 404);
  assert.ok(quotaWorker);
  const [unsettledUpload] = await readdir(quotaWorker.folder);
  assert.ok(unsettledUpload, "An unsaved chat keeps its upload while the worker holds its mount.");
  assert.deepEqual(await readFile(path.join(quotaWorker.folder, unsettledUpload)), draftFile);
  await quotaWorker.release();
  assert.equal(existsSync(quotaWorker.folder), false);
  assert.deepEqual(await readdir(path.dirname(dir)), directories);
  const invalidAttachment = await call(
    "alice",
    "/first-turns",
    alice,
    upload(draftData, new File([], "empty.txt")),
  );
  assert.equal((await invalidAttachment.json()).error.code, "attachment_invalid");
  // Only durable diagnostics, not the rolled-back reservations, reduce the active turn's budget.
  const diagnosticsBytes = (await usedWhileHeld()) - beforeFailures;
  spendRemainder.resolve(availableAfterHold - diagnosticsBytes);
  const quotaProbeStream = await held.text();
  assert.ok(quotaProbePassed, quotaProbeStream);
  await rm(fill);
  const competing = await Promise.all([
    call("alice", "/first-turns", alice, draft),
    call("alice", "/first-turns", alice, draft),
  ]);
  const accepted = competing.find((r) => r.status === 200);
  if (!accepted) {
    assert.fail((await Promise.all(competing.map((r) => r.text()))).join("\n"));
  }
  assert.equal(competing.filter((r) => r.status === 409).length, 1);
  const reader = accepted.body!.getReader();
  const start = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  const actualFiles = path.join(
    workspaceRoot.rootReal,
    memberDirectory,
    chatFilesDirectory(start.chatId),
  );
  assert.equal(start.type, "start");
  assert.equal(start.requestId, request.requestId);
  const finished = reader.read();
  await Promise.race([
    entered.promise,
    finished.then((event) => assert.fail(new TextDecoder().decode(event.value))),
  ]);
  const running = await (await call("alice", recovery, alice)).json();
  assert.equal(running.activeRun.id, start.runId);
  assert.equal(running.chat.id, start.chatId);
  assert.equal(running.chat.selectedAgentId, "grogu");
  assert.equal(running.chat.messages.length, 1);
  assert.equal(running.chat.messages[0].requestId, draftData.requestId);
  assert.equal((await readdir(actualFiles)).length, 1);
  assert.equal((await call("bob", recovery, bob)).status, 404);
  assert.equal((await call("bob", `/chats/${start.chatId}`, bob)).status, 404);
  resume.resolve();
  const event = JSON.parse(new TextDecoder().decode((await finished).value));
  assert.equal(event.type, "file", JSON.stringify(event));
  assert.equal(event.file.name, "result.txt");
  assert.equal(JSON.parse(new TextDecoder().decode((await reader.read()).value)).type, "done");
  assert.equal((await reader.read()).done, true);
  const artifactRoute = `/artifacts/${event.file.id}`;
  const { artifact } = await (await call("alice", artifactRoute, alice)).json();
  assert.deepEqual(artifact.chatIds, [start.chatId]);
  assert.equal(artifact.source.runId, start.runId);
  assert.equal(
    await (await call("alice", `${artifactRoute}/download`, alice)).text(),
    requestedFile,
  );
  assert.equal((await call("bob", `${artifactRoute}/download`, bob)).status, 404);
  const recovered = (await (await call("alice", recovery, alice)).json()).chat;
  assert.deepEqual(
    recovered.messages.map((m: { text: string }) => m.text),
    [request.text, "Synthetic answer"],
  );
  const replay = await call("alice", "/first-turns", alice, draft);
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error.code, "turn_already_admitted");
  assert.equal(replay.headers.get(protectedApiReasonHeader), "turn_already_admitted");
  assert.equal(dispatches, 1);
  // A different member can use the same nonce without reading or adopting Alice's chat.
  const failed = await call("bob", "/first-turns", bob, { ...request, text: "Worker failure" });
  assert.equal(failed.status, 200);
  const workerError = (await failed.text())
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .find((candidate) => candidate.type === "error");
  assert.equal(workerError?.code, "script_worker_failed");
  assert.match(workerError?.message, /chat worker disconnected.*Try again/u);
  assert.equal(workerError?.diagnostics?.issue?.phase, "worker");
  assert.equal(workerError?.diagnostics?.issue?.reason, "worker_died");
  const saved = (await (await call("bob", recovery, bob)).json()).chat;
  assert.notEqual(saved.id, start.chatId);
  assert.equal(saved.messages.length, 1);
  assert.equal(saved.messages[0].text, "Worker failure");
  assert.equal((await call("bob", "/first-turns", bob, request)).status, 409);
  assert.equal(dispatches, 2);
  const filesystem = await call("bob", "/first-turns", bob, {
    ...request,
    requestId: randomUUID(),
    text: "Filesystem outage",
  });
  assert.equal(filesystem.status, 200);
  const filesystemError = (await filesystem.text())
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .find((candidate) => candidate.type === "error");
  assert.equal(filesystemError?.code, "script_unavailable");
  assert.match(filesystemError?.message, /worker disk needs maintenance/u);
  assert.equal(filesystemError?.diagnostics?.issue?.phase, "worker");
  assert.equal(filesystemError?.diagnostics?.issue?.reason, "worker_unavailable");
  const lost = { ...request, requestId: randomUUID(), text: "Detached" };
  let lostChatId: string | undefined;
  const heldReply = Promise.withResolvers<() => void>();
  const posted = t.mock.method(Worker.prototype, "postMessage");
  let intercepted = false;
  t.mock.method(
    Worker.prototype,
    "emit",
    function (this: Worker, workerEvent: string | symbol, ...args: unknown[]) {
      const reply = args[0];
      if (!intercepted && workerEvent === "message" && isRecord(reply) && reply.ok === true) {
        const workerRequest: unknown = posted.mock.calls.findLast(
          ({ this: worker, arguments: [candidate] }) =>
            worker === this && isRecord(candidate) && candidate.id === reply.id,
        )?.arguments[0];
        if (
          isRecord(workerRequest) &&
          workerRequest.type === "execute" &&
          workerRequest.input instanceof Uint8Array
        ) {
          const command: unknown = deserialize(workerRequest.input);
          if (
            isRecord(command) &&
            command.type === "session.entries.replace" &&
            isRecord(command.input) &&
            Array.isArray(command.input.replacements) &&
            command.input.replacements.some((replacement: unknown) => {
              if (!isRecord(replacement) || !isRecord(replacement.entry)) {
                return false;
              }
              const { sessionId, protectedFirstTurnRequestId, protectedSdkJournal } =
                replacement.entry;
              if (
                protectedFirstTurnRequestId !== lost.requestId ||
                typeof sessionId !== "string" ||
                !isRecord(protectedSdkJournal)
              ) {
                return false;
              }
              lostChatId = sessionId;
              return true;
            })
          ) {
            intercepted = true;
            heldReply.resolve(() => EventEmitter.prototype.emit.call(this, workerEvent, ...args));
            return true;
          }
        }
      }
      return EventEmitter.prototype.emit.call(this, workerEvent, ...args);
    },
  );
  const posting = call("alice", "/first-turns", alice, lost);
  try {
    await Promise.race([
      detachedAdmitting.promise,
      posting.then(() => assert.fail("Expected admission to wait for the first-input commit")),
    ]);
    const pendingReceipt = await call("alice", `/first-turns/${lost.requestId}`, alice);
    assert.equal(pendingReceipt.status, 409);
    assert.equal((await pendingReceipt.json()).error.code, "delivery_pending");
    const savedReceipt = await call("alice", recovery, alice);
    assert.equal(savedReceipt.status, 200);
    assert.equal((await savedReceipt.json()).chat.id, start.chatId);
  } finally {
    admitDetached.resolve();
  }
  const releaseReply = await Promise.race([
    heldReply.promise,
    posting.then(() => assert.fail("Expected the native first-input commit reply")),
  ]);
  assert.ok(lostChatId);
  const lostTarget = { ownerProfileId: alice, chatId: lostChatId };
  const closeSignal = new AbortController().signal;
  let drained = false;
  const draining = app.chatDisclosures
    .closeTrackedAdmission(lostTarget, closeSignal)
    .then((result) => {
      drained = true;
      return result;
    });
  const createRequest = new Request(`${origin}/api/protected/v1/chats`, {
    method: "POST",
    headers: {
      origin,
      cookie: "alice",
      "x-grogu-profile": alice,
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: "Independent chat" }),
  });
  const bodyReaderStarted = createDeferred();
  const createBody = createRequest.body!;
  const getReader = createBody.getReader.bind(createBody);
  t.mock.method(createBody, "getReader", () => {
    bodyReaderStarted.resolve();
    return getReader();
  });
  const createdWhileHeld = app.fetch(createRequest);
  const attachedInput = { ...lost, requestId: randomUUID(), text: "Send during creation" };
  const uploadRequest = new Request(`${origin}/api/protected/v1/first-turns`, {
    method: "POST",
    headers: { origin, cookie: "alice", "x-grogu-profile": alice },
    body: upload(attachedInput, new File(["synthetic"], "queued.txt")),
  });
  const uploadReaderStarted = createDeferred();
  const uploadBody = uploadRequest.body!;
  const pipeThrough = uploadBody.pipeThrough.bind(uploadBody);
  t.mock.method(uploadBody, "pipeThrough", (...args: Parameters<typeof pipeThrough>) => {
    uploadReaderStarted.resolve();
    return pipeThrough(...args);
  });
  const uploadWhileHeld = app.fetch(uploadRequest);
  try {
    const other = await app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId: alice, chatId: chat.id },
      closeSignal,
    );
    assert.equal(other.status, "closed");
    other.reopen();
    assert.equal(drained, false, "The first input owns admission before a run is registered");
    const observedUpload = await Promise.race([
      uploadWhileHeld.then(
        async (response) => `responded ${response.status}: ${await response.clone().text()}`,
      ),
      uploadReaderStarted.promise.then(() => setImmediate("waiting")),
    ]);
    assert.equal(
      observedUpload,
      "waiting",
      "An attached first Send must wait for current admission",
    );
    const observed = await Promise.race([
      createdWhileHeld.then(
        async (response) => `responded ${response.status}: ${await response.clone().text()}`,
      ),
      bodyReaderStarted.promise.then(() => setImmediate("waiting")),
    ]);
    assert.equal(observed, "waiting", "Independent chat creation must wait for current admission");
  } finally {
    releaseReply();
  }
  const lostResponse = await posting;
  const independentResponse = await createdWhileHeld;
  assert.equal(independentResponse.status, 200, await independentResponse.clone().text());
  const { chat: independent } = await independentResponse.json();
  assert.equal(independent.title, "Independent chat");
  assert.notEqual(independent.id, lostTarget.chatId);
  const attachedResponse = await uploadWhileHeld;
  assert.equal(attachedResponse.status, 200, await attachedResponse.clone().text());
  assert.match(await attachedResponse.text(), /"type":"done"/u);
  const attachedChat = (
    await (await call("alice", `/first-turns/${attachedInput.requestId}`, alice)).json()
  ).chat;
  assert.notEqual(attachedChat.id, lostTarget.chatId);
  assert.notEqual(attachedChat.id, independent.id);
  assert.deepEqual(
    attachedChat.messages.map(({ text }: { text: string }) => text),
    [attachedInput.text, "Attachment received"],
  );
  assert.equal(lostResponse.status, 200);
  const lostReader = lostResponse.body!.getReader();
  const lostStart = JSON.parse(new TextDecoder().decode((await lostReader.read()).value));
  assert.equal(lostStart.type, "start");
  await lostReader.cancel();
  // The admitted turn owns this write, and the drain waits for that turn.
  const steered = await call(
    "alice",
    `/chats/${lostTarget.chatId}/runs/${lostStart.runId}/steer`,
    alice,
    { id: randomUUID(), text: "Added while draining" },
  );
  assert.equal(steered.status, 200);
  assert.deepEqual(await steered.json(), { queued: true });
  assert.equal((await call("alice", "/first-turns", alice, lost)).status, 409);
  assert.equal(drained, false, "Detaching the reader cannot settle its turn");
  detachedReply.resolve();
  const closed = await draining;
  assert.equal(closed.status, "closed");
  await detachedSaved.promise;
  const blocked = await call("alice", `/chats/${lostTarget.chatId}/turns`, alice, {
    provider: "sparky",
    text: "Blocked while closed",
  });
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).error.code, "unavailable");
  const unrelated = await call("alice", `/chats/${chat.id}/turns`, alice, {
    provider: "sparky",
    text: "Unrelated during close",
  });
  assert.equal(unrelated.status, 200);
  assert.match(await unrelated.text(), /"type":"done"/u);
  const unrelatedChat = (await (await call("alice", `/chats/${chat.id}`, alice)).json()).chat;
  assert.deepEqual(
    unrelatedChat.messages.map(({ text }: { text: string }) => text),
    ["Unrelated during close", "Unrelated answer"],
  );
  closed.reopen();
  const afterDisconnect = (
    await (await call("alice", `/first-turns/${lost.requestId}`, alice)).json()
  ).chat;
  assert.deepEqual(
    afterDisconnect.messages.map((m: { text: string }) => m.text),
    ["Detached", "Still saved"],
  );
  assert.equal(dispatches, 6);
  // Before the next listener opens, an interrupted upload is either accepted or unowned.
  // Recreate both directory states and leave an unrelated file directory with no upload marker.
  const member = path.join(workspaceRoot.rootReal, memberDirectory);
  const interruptedId = randomUUID();
  const interrupted = path.join(member, "chats", interruptedId);
  const untouched = path.join(member, "chats", randomUUID());
  await mkdir(interrupted, { mode: 0o700 });
  await writeFile(path.join(interrupted, "unfinished"), "unaccepted fixture", { mode: 0o600 });
  await mkdir(untouched, { mode: 0o700 });
  const markers = path.join(member, "first-turn-files");
  await mkdir(path.join(markers, "chat-not-a-uuid"), { mode: 0o700 });
  await mkdir(path.join(markers, `chat-${interruptedId}`), { mode: 0o700 });
  await mkdir(path.join(markers, `chat-${start.chatId}`), { mode: 0o700 });
  const [filename] = await readdir(actualFiles);
  assert.deepEqual(await readFile(path.join(actualFiles, filename!)), draftFile);
  await app.recoverFirstTurnFiles(() => {});
  assert.deepEqual(await readdir(markers), ["chat-not-a-uuid"]);
  assert.equal(existsSync(interrupted), false);
  assert.equal(existsSync(untouched), true);
  assert.deepEqual(await readFile(path.join(actualFiles, filename!)), draftFile);
  const beforeMove = await stat(path.join(actualFiles, filename!), { bigint: true });

  await writeFile(fill, Buffer.alloc(128), { mode: 0o600 });
  const beforeDelete = await (await call("alice", "/storage/chats", alice)).json();
  await truncate(fill, 128 + beforeDelete.limitBytes - beforeDelete.usedBytes);
  const chatRoute = `/chats/${start.chatId}`;
  const current = (await (await call("alice", chatRoute, alice)).json()).chat;
  const removed = await app.fetch(
    new Request(`${origin}/api/protected/v1${chatRoute}`, {
      method: "DELETE",
      headers: { origin, cookie: "alice", "x-grogu-profile": alice, "if-match": current.version },
    }),
  );
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal((await call("alice", chatRoute, alice)).status, 404);
  assert.equal(existsSync(actualFiles), false);
  const { artifacts } = await (await call("alice", "/artifacts", alice)).json();
  const savedInput = artifacts.find((entry: { name: string }) => entry.name === "draft.bin");
  assert.ok(savedInput, "Keep-files deletion must retain the uploaded attachment.");
  assert.deepEqual(savedInput.chatIds, []);
  const afterMove = await stat(path.join(member, retainedMemberAttachmentPath(savedInput.id)), {
    bigint: true,
  });
  assert.equal(afterMove.dev, beforeMove.dev);
  assert.equal(afterMove.ino, beforeMove.ino);
  const download = await call("alice", `/artifacts/${savedInput.id}/download`, alice);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), draftFile);
  const photoTurn = { provider: "sparky", text: "Inspect the photos", requestId: randomUUID() };
  const photoUpload = (data: typeof photoTurn) =>
    upload(
      data,
      ...photos.map(
        (photo, index) =>
          new File([new Uint8Array(photo)], `photo-${index}.png`, { type: "image/png" }),
      ),
    );
  const photoResponse = await call("bob", "/first-turns", bob, photoUpload(photoTurn));
  assert.equal(photoResponse.status, 200, await photoResponse.clone().text());
  const photoReply = await photoResponse.text();
  assert.ifError(photoFailure);
  assert.match(photoReply, /"type":"done"/u);
  const photoChat = (await (await call("bob", `/first-turns/${photoTurn.requestId}`, bob)).json())
    .chat;
  assert.equal(photoChat.messages.at(-1)?.text, "Both photos received");
  const openedRoute = `/chats/${photoChat.id}`;
  const next = await call(
    "bob",
    `${openedRoute}/turns`,
    bob,
    photoUpload({ ...photoTurn, requestId: randomUUID() }),
  );
  assert.equal(next.status, 200, await next.clone().text());
  const nextReply = await next.text();
  assert.ifError(photoFailure);
  assert.match(nextReply, /"type":"done"/u);
  const { chat: reopened } = await (await call("bob", openedRoute, bob)).json();
  for (const index of [0, 2]) {
    assert.deepEqual(
      reopened.messages[index]?.attachments.map(
        ({ name, size }: { name: string; size: number }) => [name, size],
      ),
      photos.map((photo, photoIndex) => [`photo-${photoIndex}.png`, photo.length]),
    );
  }
  assert.equal(reopened.messages.at(-1)?.text, "Both photos received");
});

void test("deleting a chat counts its uploads and keeps or removes them as chosen", async (t) => {
  const ownDir = path.resolve(".artifacts", `protected-delete-uploads-${randomUUID()}`);
  const usersDir = path.join(ownDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const memberFiles = await openProtectedMemberFilesRoot(ownDir);
  await chmod(path.dirname(memberFiles.rootReal), 0o750);
  await chmod(memberFiles.rootReal, 0o750);
  const scope = await useTestStorageKey(t, ownDir);
  scope.defer(() => rm(ownDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(ownDir, () => {});
  const origin = "https://delete-uploads.example";
  await migrateProtectedSubjects(ownDir, { issuer: origin, subjects: ["alice"] });
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: origin,
    directory: { issuer: origin, allowedSubjects: ["alice"] },
    stateDir: ownDir,
    usersRoot: await root(usersDir),
    maxChatsPerUser: 10,
    maxFileBytes: protectedMaxFileBytes,
    storageLimits: measureStorageLimits(ownDir),
    verifyIdentity: async () => ({
      issuer: origin,
      subject: "alice",
      kind: "human",
      sessionId: "synthetic-alice",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    turns: {
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          attachments: { inputs: ["text", "image"], maxImages: 2 },
        },
      ],
      async run(turn) {
        await (
          await admitSyntheticReply(turn)
        )("Received");
      },
    },
  });
  scope.defer(() => app.shutdown());
  let profile = "";
  const call = async (method: string, route: string, data?: object, version?: string) => {
    const form = data instanceof FormData;
    const response = await app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        method,
        headers: {
          origin,
          cookie: "alice",
          ...(data && !form && { "content-type": "application/json" }),
          ...(profile && { "x-grogu-profile": profile }),
          ...(version && { "if-match": version }),
        },
        ...(data && { body: form ? data : JSON.stringify(data) }),
      }),
    );
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return body;
  };
  profile = JSON.parse(await call("GET", "/me")).user.id;
  const names = async () =>
    JSON.parse(await call("GET", "/artifacts"))
      .artifacts.map((artifact: { name: string }) => artifact.name)
      .toSorted();
  const uploadChat = async () => {
    const requestId = randomUUID();
    const form = new FormData();
    form.set("turn", JSON.stringify({ provider: "sparky", text: "Read these", requestId }));
    form.append("file", new File([new Uint8Array([0, 255, 1])], "Mietvertrag März (1).pdf"));
    form.append("file", new File([new Uint8Array([0, 255, 2])], "合同.pdf"));
    assert.match(await call("POST", "/first-turns", form), /"type":"done"/u);
    const { chat } = JSON.parse(await call("GET", `/first-turns/${requestId}`));
    const preview = JSON.parse(await call("GET", `/chats/${chat.id}/delete-preview`));
    assert.equal(preview.exclusiveArtifacts, 2);
    return { route: `/chats/${chat.id}`, version: chat.version, preview };
  };

  const removed = await uploadChat();
  const deletion = JSON.parse(
    await call(
      "DELETE",
      removed.route,
      { artifactRetention: "delete-exclusive", expectedPreviewVersion: removed.preview.version },
      removed.version,
    ),
  );
  assert.deepEqual([deletion.deletedArtifacts, deletion.retainedArtifacts], [2, 0]);
  assert.deepEqual(await names(), []);

  const kept = await uploadChat();
  await call("DELETE", kept.route, undefined, kept.version);
  const [original, fallback, ...others] = await names();
  assert.equal(original, "Mietvertrag-Marz-1.pdf");
  assert.match(fallback, /^attachment-[a-f0-9-]{36}\.bin$/u);
  assert.deepEqual(others, []);
});
