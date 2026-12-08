import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { MemberWorkerControl } from "./member-worker-contract.js";
import { installProtectedRuntimeSourceArchive } from "./runtime-source-archive.mjs";

const frameLimit = 96 * 1024;
const expectedReply = "PONG from the disposable worker.";
const fixtureToken = "gho_syntheticWorkerProof";

test("the protected host sends its real automation tool catalog through the disposable worker", async (t) => {
  const endpoint = process.env.ALCOVE_DISPOSABLE_CONTROL_SOCKET;
  const uid = process.getuid?.();
  assert.ok(endpoint && uid && path.isAbsolute(endpoint));
  assert.equal(path.basename(endpoint), "control.sock");
  assert.notEqual(path.dirname(endpoint), "/private/var/db/ai.grogu.member-worker-socket");
  assert.equal(await realpath(endpoint), endpoint);
  const directory = await lstat(path.dirname(endpoint));
  assert.ok(directory.isDirectory() && directory.uid === uid && (directory.mode & 0o777) === 0o700);
  const initialSocket = await lstat(endpoint);
  assert.ok(initialSocket.isSocket() && initialSocket.uid === uid && !(initialSocket.mode & 0o077));
  assert.ok(
    installProtectedRuntimeSourceArchive(process.cwd()),
    "The candidate runtime did not load.",
  );
  const { canonicalProtectedTurns } = await import("./canonical-turns.test-support.js");
  const { createProtectedScriptBroker } = await import("./member-scripts.js");
  const { createProtectedModelAccounts } = await import("./model-accounts.js");
  const { protectedMaxFileBytes } = await import("./settings.js");
  const { createSharingFixture } = await import("./sharing-fixture.test-support.js");
  const { useTestStorageKey } = await import("./storage-key.test-support.js");

  let sentTurns = 0;
  let toolCount = 0;
  let largestJournalChunk = 0;
  const control: MemberWorkerControl = {
    async exchange(request, assertCurrent, signal, onDispatch) {
      assertCurrent();
      signal?.throwIfAborted();
      const currentSocket = await lstat(endpoint);
      assert.ok(
        currentSocket.isSocket() &&
          currentSocket.uid === uid &&
          currentSocket.dev === initialSocket.dev &&
          currentSocket.ino === initialSocket.ino &&
          currentSocket.mode === initialSocket.mode,
      );
      let outbound = request;
      if (request.op === "native.exchange" && request.frame?.type === "open") {
        assert.ok(request.frame.sparky);
        assert.equal(request.frame.github?.token, fixtureToken);
        // The disposable SDK can run Sparky offline only without GitHub telemetry.
        outbound = { ...request, frame: { ...request.frame, github: null } };
      }
      const bytes = Buffer.from(JSON.stringify(outbound));
      assert.ok(bytes.length > 0 && bytes.length <= frameLimit);
      if (request.op === "native.exchange" && request.frame?.type === "turn") {
        assert.equal(++sentTurns, 1);
        assert.equal(request.frame.clientTurnId, turnRequestId);
        assert.equal(request.frame.prompt, userText);
        toolCount = request.frame.tools.length;
        assert.ok(toolCount > 1, "The proof must carry the normal host tool catalog.");
        assert.ok(request.frame.tools.some((tool) => tool.name === "automations_propose"));
      }
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      assertCurrent();
      const socket = createConnection({
        path: endpoint,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
      });
      try {
        onDispatch?.();
        socket.write(Buffer.concat([header, bytes]));
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of socket) {
          assert.ok(Buffer.isBuffer(chunk));
          size += chunk.length;
          assert.ok(size <= frameLimit + 4, "Disposable worker response exceeded the frame limit.");
          chunks.push(chunk);
        }
        const response = Buffer.concat(chunks);
        assert.ok(response.length > 4 && response.readUInt32BE() === response.length - 4);
        assertCurrent();
        const reply = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(response.subarray(4)),
        );
        if (request.op === "native.journal.read" && typeof reply.data === "string") {
          largestJournalChunk = Math.max(
            largestJournalChunk,
            Buffer.from(reply.data, "base64").length,
          );
        }
        return reply;
      } finally {
        socket.destroy();
      }
    },
  };
  const cleanupErrors: unknown[] = [];
  const scripts = createProtectedScriptBroker({
    enabled: true,
    control,
    onCleanupError: (error) => cleanupErrors.push(error),
  });
  await mkdir(".artifacts", { recursive: true });
  const stateDir = await mkdtemp(path.resolve(".artifacts/member-worker-host-send-"));
  const cleanup = await useTestStorageKey(t, stateDir);
  const fixtureCleanup = { after: cleanup.defer.bind(cleanup) };
  const fixture = await createSharingFixture(fixtureCleanup, undefined, undefined, {
    stateDir,
    maxFileBytes: protectedMaxFileBytes,
  });
  await createProtectedModelAccounts(stateDir, () => {}).connect(
    { profileId: fixture.id("admin"), assertCurrent() {}, async revalidate() {} },
    { accessToken: fixtureToken },
  );
  cleanup.defer(() => scripts.shutdown());
  await scripts.start();
  const canonical = await canonicalProtectedTurns(
    fixtureCleanup,
    stateDir,
    "active",
    (_body, respond) => respond({ role: "assistant", content: expectedReply }, true),
    false,
    undefined,
    false,
    { scripts, nativeDispatcher: "public" },
    "owner-proof",
  );
  assert.ok(canonical.modelBaseUrl);
  const provider = new URL(canonical.modelBaseUrl);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, provider.origin, "The proof must not reach a non-fixture provider.");
    url.protocol = "http:";
    return fetch(url, init);
  });
  fixture.useCanonicalTurns(canonical.turns);
  const turnRequestId = randomUUID();
  const userText = "Reply with the fixture text. Do not create or save an automation.";
  const response = await fixture.call(
    "admin",
    "/first-turns",
    {
      method: "POST",
      body: {
        setup: "automation",
        provider: "sparky",
        model: "owner-proof",
        text: userText,
        requestId: turnRequestId,
      },
    },
    "first-turn-v1,automations-chat-v1",
  );
  assert.equal(response.status, 200);
  const frames = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(canonical.errors, []);
  assert.equal(frames.at(-1)?.type, "done");
  assert.equal(
    frames
      .filter((frame) => frame.type === "delta")
      .map((frame) => frame.text)
      .join(""),
    expectedReply,
  );
  assert.equal(canonical.completedRequests, 1);
  assert.equal(sentTurns, 1);
  assert.ok(largestJournalChunk > 4096, "Exercise journal data larger than the old fixture cap.");
  const receipt = await fixture.ok(
    await fixture.call("admin", `/first-turns/${turnRequestId}`, {}, "first-turn-v1"),
  );
  assert.deepEqual(
    receipt.chat.messages.map(({ role, text }: { role: string; text: string }) => ({ role, text })),
    [
      { role: "user", text: userText },
      { role: "assistant", text: expectedReply },
    ],
  );
  await scripts.shutdown();
  assert.deepEqual(cleanupErrors, []);
  console.log(JSON.stringify({ realHostSend: true, toolCount }));
});
