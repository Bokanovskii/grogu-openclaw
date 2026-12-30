import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { MemberWorkerControl } from "./member-worker-contract.js";
import { withoutProofGithub } from "./member-worker-host-send.proof-support.mjs";
import { installProtectedRuntimeSourceArchive } from "./runtime-source-archive.mjs";

const frameLimit = 96 * 1024;
const expectedReply = "PONG from the disposable worker.";
const fixtureToken = "gho_syntheticWorkerProof";

test("the protected host saves a chat reply and a scheduled result through the disposable worker", async (t) => {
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
  const { racePromiseWithAbortSignal } = await import("../../src/infra/abort-signal.js");
  const { GatewayScheduler } = await import("../../src/infra/gateway-scheduler.js");
  const { canonicalProtectedTurns } = await import("./canonical-turns.test-support.js");
  const { createProtectedScriptBroker } = await import("./member-scripts.js");
  const { createProtectedModelAccounts } = await import("./model-accounts.js");
  const { protectedMaxFileBytes } = await import("./settings.js");
  const { createSharingFixture } = await import("./sharing-fixture.test-support.js");
  const { useTestStorageKey } = await import("./storage-key.test-support.js");
  const model = "synthetic";

  let sentTurns = 0;
  let toolCount = 0;
  let largestJournalChunk = 0;
  let scheduledAutomation = false;
  let scheduledTurnFrames = 0;
  let scheduledFinalAnswerOnly = false;
  let decidedQuiet = false;
  const finalAnswerOnlyByJob = new Map<string, boolean>();
  const scheduledReceipts = new Map<string, number>();
  const noteScheduledReceipt = (key: string) =>
    scheduledReceipts.set(key, (scheduledReceipts.get(key) ?? 0) + 1);
  const steerId = randomUUID();
  const steerText = "Keep the fixture reply unchanged.";
  const steerDispatched = Promise.withResolvers<void>();
  let steerFrames = 0;
  const workspaceText = "Disposable workspace file.\n";
  let workspaceRequested = false;
  let workspaceWritten = false;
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
        if (request.frame.historyOnly) {
          assert.equal(request.frame.github, null);
          assert.equal(request.frame.sparky, null);
        } else {
          assert.ok(request.frame.sparky);
          assert.equal(request.frame.github?.token, fixtureToken);
          // Offline Sparky cannot send GitHub telemetry or start GitHub search.
          outbound = { ...request, frame: withoutProofGithub(request.frame) };
        }
      }
      const bytes = Buffer.from(JSON.stringify(outbound));
      assert.ok(bytes.length > 0 && bytes.length <= frameLimit);
      if (request.op === "native.exchange" && request.frame?.type === "turn") {
        if (scheduledAutomation) {
          scheduledTurnFrames++;
          const advertised = finalAnswerOnlyByJob.get(request.jobId);
          assert.notEqual(advertised, undefined, "The scheduled native session must report ready.");
          assert.equal(request.frame.finalAnswerOnly, advertised ? true : undefined);
          scheduledFinalAnswerOnly = advertised === true;
          noteScheduledReceipt(`compact:${request.frame.compactAutomation === true}`);
          noteScheduledReceipt(
            `notificationTool:${request.frame.tools.some((tool) => tool.name === "notification_decision")}`,
          );
        } else {
          assert.equal(++sentTurns, 1);
          assert.equal(request.frame.clientTurnId, turnRequestId);
          assert.equal(request.frame.prompt, userText);
          toolCount = request.frame.tools.length;
          assert.ok(toolCount > 1, "The proof must carry the normal host tool catalog.");
          assert.ok(request.frame.tools.some((tool) => tool.name === "automations_propose"));
        }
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
        if (request.op === "native.exchange" && reply.frame?.type === "ready") {
          finalAnswerOnlyByJob.set(request.jobId, reply.frame.finalAnswerOnly === true);
        }
        if (request.op === "native.journal.read" && typeof reply.data === "string") {
          largestJournalChunk = Math.max(
            largestJournalChunk,
            Buffer.from(reply.data, "base64").length,
          );
        }
        if (request.op === "native.exchange" && request.frame?.type === "steer") {
          assert.equal(request.frame.steeringId, steerId);
          assert.equal(request.frame.prompt, steerText);
          assert.equal(reply.admitted, true);
          steerFrames++;
          steerDispatched.resolve();
        }
        if (request.op === "native.exchange" && request.frame?.type === "workspaceFileWrite") {
          assert.equal(request.frame.offset, 0);
          assert.equal(Buffer.from(request.frame.data, "base64").toString(), workspaceText);
        }
        if (reply.frame?.type === "workspaceFileWritten") {
          assert.equal(reply.frame.written, true);
          workspaceWritten = true;
        }
        if (scheduledAutomation && request.op === "native.exchange") {
          noteScheduledReceipt(reply.error ?? reply.frame?.type ?? "no-frame");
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
    onNativeExchangeFailed(phase, failure) {
      if (scheduledAutomation) {
        noteScheduledReceipt(`${phase}:${failure.refusalReason}`);
      }
    },
  });
  await mkdir(".artifacts", { recursive: true });
  const stateDir = await mkdtemp(path.resolve(".artifacts/member-worker-host-send-"));
  const cleanup = await useTestStorageKey(t, stateDir);
  const fixtureCleanup = { after: cleanup.defer.bind(cleanup) };
  const fixture = await createSharingFixture(fixtureCleanup, undefined, undefined, {
    stateDir,
    maxFileBytes: protectedMaxFileBytes,
  });
  const accounts = createProtectedModelAccounts(stateDir, () => {});
  const accountAuthority = {
    profileId: fixture.id("admin"),
    assertCurrent() {},
    async revalidate() {},
  };
  const connectFixtureAccount = () =>
    accounts.connect(accountAuthority, { accessToken: fixtureToken });
  await connectFixtureAccount();
  cleanup.defer(() => scripts.shutdown());
  await scripts.start();
  const { chat: source } = await fixture.ok(
    await fixture.call("admin", "/chats", {
      method: "POST",
      body: { title: "Disposable workspace source" },
    }),
  );
  const { artifact } = await fixture.ok(
    await fixture.call("admin", `/chats/${source.id}/files`, {
      method: "POST",
      body: {
        action: "create",
        filename: "proof.txt",
        encoding: "utf8",
        content: workspaceText,
        attachToChat: false,
      },
    }),
  );
  const canonical = await canonicalProtectedTurns(
    fixtureCleanup,
    stateDir,
    "active",
    async (_body, respond) => {
      if (scheduledAutomation) {
        noteScheduledReceipt("provider-request");
      }
      if (!scheduledAutomation) {
        await racePromiseWithAbortSignal(
          () => steerDispatched.promise,
          AbortSignal.any([t.signal, AbortSignal.timeout(15_000)]),
        );
      }
      const tool =
        scheduledAutomation && !decidedQuiet
          ? { name: "notification_decision", arguments: '{"notify":false}' }
          : !scheduledAutomation && !workspaceRequested
            ? { name: "open_workspace_file", arguments: JSON.stringify({ id: artifact.id }) }
            : undefined;
      if (tool) {
        if (scheduledAutomation) {
          decidedQuiet = true;
        } else {
          workspaceRequested = true;
        }
        respond(
          {
            role: "assistant",
            ...(scheduledFinalAnswerOnly && { content: "Disposable text before the tool call." }),
            tool_calls: [
              {
                index: 0,
                id: `call_disposable_${tool.name}`,
                type: "function",
                function: tool,
              },
            ],
          },
          false,
        );
        return;
      }
      respond({ role: "assistant", content: expectedReply }, true);
    },
    false,
    false,
    { scripts, nativeDispatcher: "public" },
    model,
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
  const response = await fixture.call("admin", "/first-turns", {
    method: "POST",
    body: {
      setup: "automation",
      provider: "sparky",
      model,
      text: userText,
      requestId: turnRequestId,
    },
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const frames = [];
  for await (const line of createInterface({
    input: Readable.from(response.body),
    crlfDelay: Infinity,
  })) {
    if (!line) {
      continue;
    }
    const frame = JSON.parse(line);
    frames.push(frame);
    if (frame.type === "start") {
      const added = await fixture.ok(
        await fixture.call("admin", `/chats/${frame.chatId}/runs/${frame.runId}/steer`, {
          method: "POST",
          body: { id: steerId, text: steerText },
        }),
      );
      assert.equal(added.queued, true);
    }
  }
  assert.deepEqual(canonical.errors, []);
  assert.equal(frames.at(-1)?.type, "done");
  assert.ok(
    frames
      .filter((frame) => frame.type === "delta")
      .map((frame) => frame.text)
      .join("")
      .includes(expectedReply),
  );
  assert.equal(sentTurns, 1);
  assert.equal(steerFrames, 1);
  assert.ok(workspaceRequested && workspaceWritten);
  assert.ok(frames.at(-1)?.takenSteeringIds?.includes(steerId));
  assert.ok(largestJournalChunk > 4096, "Exercise journal data larger than the old fixture cap.");
  const receipt = await fixture.ok(
    await fixture.call("admin", `/first-turns/${turnRequestId}`, {}),
  );
  const messages: { role: string; text: string }[] = receipt.chat.messages;
  assert.deepEqual(
    messages.filter(({ role }) => role === "user").map(({ text }) => text),
    [userText, steerText],
  );
  assert.equal(messages.at(-1)?.role, "assistant");
  assert.equal(messages.at(-1)?.text, expectedReply);
  // Catalog admission runs offline without a Copilot account to query.
  await fixture.ok(
    await fixture.call("admin", "/model-accounts/github-copilot", { method: "DELETE" }),
    204,
  );
  const { automation } = await fixture.ok(
    await fixture.call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Disposable scheduled proof",
        instructions: "Record a quiet result and reply with the fixture text.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: model },
        thinking: "medium",
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  type ScheduledJob = Parameters<InstanceType<typeof GatewayScheduler>["schedule"]>[0];
  let job: ScheduledJob | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: InstanceType<typeof GatewayScheduler>, input: ScheduledJob) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      job = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await fixture.app.startAutomations(() => {});
  await fixture.ok(
    await fixture.call("admin", `/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(job && "atMs" in job);
  // The native Sparky turn still requires a GitHub account before the socket adapter strips it.
  await connectFixtureAccount();
  scheduledAutomation = true;
  await job.run();
  const { runs: history } = await fixture.ok(
    await fixture.call("admin", `/automations/${automation.id}/run-history`),
  );
  assert.equal(history.length, 1);
  const [run] = history;
  assert.equal(run.trigger, "scheduled");
  assert.equal(
    run.status,
    "succeeded",
    JSON.stringify({ code: run.errorCode, receipts: Object.fromEntries(scheduledReceipts) }),
  );
  assert.ok(run.resultId);
  const { run: result } = await fixture.ok(
    await fixture.call("admin", `/automations/${automation.id}/runs/${run.resultId}`),
  );
  assert.equal(result.runId, run.id);
  assert.equal(result.text, expectedReply);
  assert.equal(scheduledTurnFrames, 1);
  assert.equal(scheduledReceipts.get("compact:true"), 1);
  assert.equal(scheduledReceipts.get("notificationTool:true"), 1);
  assert.ok(decidedQuiet);
  assert.deepEqual(canonical.errors, []);
  await scripts.shutdown();
  assert.deepEqual(cleanupErrors, []);
  console.log(
    JSON.stringify({
      realHostSend: true,
      toolCount,
      steeringSaved: true,
      workspaceFileWritten: true,
      scheduledResultSaved: true,
    }),
  );
});
