import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { MemberWorkerControl } from "./member-worker-contract.js";
import { installProtectedRuntimeSourceArchive } from "./runtime-source-archive.mjs";

test("compiled journal importer retires Sparky and compacts on Luna", async (t) => {
  const {
    ALCOVE_DISPOSABLE_CONTROL_SOCKET: endpoint,
    ALCOVE_PROOF_RUNTIME_SETTINGS: settingsFile,
  } = process.env;
  const uid = process.getuid?.();
  assert.ok(uid && uid === process.geteuid?.());
  assert.ok(endpoint && settingsFile && path.isAbsolute(endpoint) && path.isAbsolute(settingsFile));
  assert.equal(await realpath(endpoint), endpoint);
  assert.equal(path.basename(endpoint), "control.sock");
  assert.notEqual(path.dirname(endpoint), "/private/var/db/ai.grogu.member-worker-socket");
  const directory = await lstat(path.dirname(endpoint));
  assert.ok(directory.isDirectory() && directory.uid === uid && (directory.mode & 0o777) === 0o700);
  const admitted = await lstat(endpoint);
  assert.ok(admitted.isSocket() && admitted.uid === uid && (admitted.mode & 0o077) === 0);
  assert.ok(installProtectedRuntimeSourceArchive(process.cwd()), "Compiled backend required.");

  const { parseRuntimeSettings, protectedOpenClawConfig, sparky, sparkyRef } =
    await import("./settings.js");
  const { readSettingsJson } = await import("./deployment-settings.js");
  const installed = parseRuntimeSettings(await readSettingsJson(settingsFile));
  const home = process.env.HOME;
  assert.ok(home && path.dirname(home) === path.dirname(endpoint));
  const proofHome = await lstat(home);
  assert.ok(proofHome.isDirectory() && proofHome.uid === uid && (proofHome.mode & 0o777) === 0o700);
  const stateDir = path.join(home, "state");
  const keyFile = path.join(home, "secrets", "storage-key");
  const environment = {
    HOME: home,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyFile,
  };
  for (const name of ["state", "secrets", "config"]) {
    await mkdir(path.join(home, name), { mode: 0o700 });
  }
  await writeFile(path.join(home, "secrets", "sparky-key"), "synthetic-fixture-only", {
    flag: "wx",
    mode: 0o600,
  });
  Object.assign(process.env, environment);
  const ownerSubject = randomUUID();
  const settings = parseRuntimeSettings({
    origin: "https://chat.bokanovski.com",
    accessIssuer: "https://synthetic.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    port: 19789,
    allowedSubjects: [],
    ownerSubject,
    stateDir,
    memberScripts: true,
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile: installed.ownerCopilotDelegationCredentialFile,
    ownerCopilotDelegationPrivateRepository: installed.ownerCopilotDelegationPrivateRepository,
    storageLimits: {
      globalBytes: 32 * 1024 * 1024,
      userBytes: 16 * 1024 * 1024,
      freeFloorBytes: 1,
    },
  });

  let fixtureCalls = 0;
  const fixture = createServer((request, response) => {
    const expected =
      request.method === "POST" &&
      request.url === "/v1/chat/completions" &&
      request.headers.authorization === "Bearer synthetic-fixture-only";
    if (expected) {
      fixtureCalls++;
    }
    request.resume();
    request.once("end", () => response.writeHead(expected ? 503 : 400).end());
  });
  await new Promise<void>((resolve, reject) => {
    fixture.once("error", reject);
    fixture.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        fixture.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = fixture.address();
  assert.ok(address && typeof address !== "string");
  const nativeSparky = protectedOpenClawConfig(stateDir, process.cwd()).models?.providers?.sparky;
  assert.ok(nativeSparky);
  const sparkyOrigin = new URL(nativeSparky.baseUrl).origin;
  const fetch = globalThis.fetch;
  const localSparky: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === sparkyOrigin) {
      assert.equal(url.pathname, "/v1/chat/completions");
      return fetch(`http://127.0.0.1:${address.port}${url.pathname}`, init);
    }
    return fetch(input, init);
  };
  t.mock.method(globalThis, "fetch", localSparky);

  const order: string[] = [];
  let primaryWorkspace: string | undefined;
  let fallbackWorkspace: string | undefined;
  const control: MemberWorkerControl = {
    async exchange(request, assertCurrent, signal, onDispatch) {
      assertCurrent();
      signal?.throwIfAborted();
      const current = await lstat(endpoint);
      assert.ok(current.isSocket() && current.uid === uid && !(current.mode & 0o077));
      assert.equal(current.dev, admitted.dev);
      assert.equal(current.ino, admitted.ino);
      assertCurrent();
      if (request.op === "native.exchange" && request.frame?.type === "open") {
        assert.equal(request.frame.historyOnly, true);
        assert.equal(request.frame.historyCompaction, true);
        if (request.frame.sparky) {
          assert.equal(primaryWorkspace, undefined);
          assert.equal(request.frame.model, `sparky/${sparky.id}`);
          assert.equal(request.frame.github, null);
          primaryWorkspace = request.workspaceId;
          order.push("primary-open");
        } else {
          assert.equal(fallbackWorkspace, undefined);
          assert.equal(order.at(-1), "primary-settled");
          assert.equal(request.frame.model, "gpt-6-luna");
          assert.equal(request.frame.github?.kind, "delegated-copilot");
          fallbackWorkspace = request.workspaceId;
          order.push("fallback-open");
        }
      }
      const limit = 96 * 1024;
      const bytes = Buffer.from(JSON.stringify(request));
      assert.ok(bytes.length > 0 && bytes.length <= limit);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      const timeout = AbortSignal.timeout(150_000);
      const socket = createConnection({
        path: endpoint,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      try {
        onDispatch?.();
        socket.write(Buffer.concat([header, bytes]));
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of socket) {
          assert.ok(Buffer.isBuffer(chunk));
          size += chunk.length;
          assert.ok(size <= limit + 4);
          chunks.push(chunk);
        }
        const frame = Buffer.concat(chunks);
        assert.ok(frame.length > 4 && frame.readUInt32BE() === frame.length - 4);
        assertCurrent();
        const reply = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4)),
        );
        if (
          request.op === "workspace.close" &&
          request.workspaceId === primaryWorkspace &&
          reply.closing === true &&
          reply.settled === true
        ) {
          order.push("primary-settled");
        }
        if (request.op === "native.exchange" && reply.frame?.type === "historyCompacted") {
          assert.equal(request.workspaceId, fallbackWorkspace);
          order.push("fallback-compacted");
        }
        return reply;
      } finally {
        socket.destroy();
      }
    },
  };
  t.mock.module(new URL("./member-worker-control.ts", import.meta.url).href, {
    exports: { createMemberWorkerControl: () => control },
  });

  const { configureProtectedRuntimeWorkers } = await import("./runtime-workers.js");
  const { acquireProtectedStateOwner } = await import("./state-owner.js");
  const { provisionProtectedStorageKeyAndMigrate } = await import("./storage-key.js");
  const { addProtectedSubject, bindProtectedAdmission, bindProtectedProfile } =
    await import("./admission-store.js");
  const { ensureCanonicalUserProfileForVerifiedIdentity } =
    await import("../../src/state/user-profile-writes.js");
  const { setCanonicalUserPreferences } = await import("../../src/state/user-preferences.js");
  const { closeOpenClawStateDatabaseByPathAsync } =
    await import("../../src/state/openclaw-state-db-cache.js");
  const { resolveOpenClawStateSqlitePath } =
    await import("../../src/state/openclaw-state-db.paths.js");
  const { chatModelDefaultPreference } = await import("./model-default-preferences.js");
  const { createProtectedAgentCatalog } = await import("./agents.js");
  const { withOfflineProtectedMember } = await import("./maintain-member.js");
  const { appendTranscriptMessage, loadTranscriptEvents, replaceTranscriptEvents } =
    await import("../../src/config/sessions/session-accessor.js");
  const { isRecord } = await import("@openclaw/normalization-core/record-coerce");
  await configureProtectedRuntimeWorkers(process.cwd());
  const owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  const profileId = await (async () => {
    try {
      await provisionProtectedStorageKeyAndMigrate(owner.assertCurrent);
      const identity = { issuer: settings.accessIssuer, subject: ownerSubject };
      assert.equal(await addProtectedSubject(stateDir, identity), "added");
      assert.ok(
        await bindProtectedAdmission(
          stateDir,
          { ...identity, email: "synthetic@example.test" },
          owner.assertCurrent,
          () => {},
        ),
      );
      const profile = await ensureCanonicalUserProfileForVerifiedIdentity(identity, {
        env: environment,
      });
      assert.ok(await bindProtectedProfile(stateDir, { ...identity, profileId: profile.id }));
      assert.ok(
        (
          await setCanonicalUserPreferences(
            profile.id,
            { [chatModelDefaultPreference]: { provider: "sparky", id: sparky.id } },
            { env: environment, assertCurrent: owner.assertCurrent },
          )
        )?.ok,
      );
      return profile.id;
    } finally {
      await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(environment));
      owner.release();
    }
  })();
  const expected: string[] = [];
  const input = await withOfflineProtectedMember(
    settings,
    { profileId },
    "seeding disposable history",
    async ({ authority, openStorage }) => {
      const { chats } = await openStorage(createProtectedAgentCatalog());
      const chat = await chats.create(authority, "Synthetic compaction proof");
      const scope = { ...chats.scope(authority, chat.id), sessionId: chat.id };
      const lifecycle = (await chats.readEntry(authority, chat.id)).lifecycleRevision ?? null;
      for (let index = 0; index < 24; index++) {
        const text = `Synthetic question ${index}: what is the test item's status?`;
        const answer = `Synthetic answer ${index}: the test item is ready.`;
        expected.push(text, answer);
        await chats.saveUserMessage(authority, chat.id, {
          runId: randomUUID(),
          requestId: randomUUID(),
          text,
          timestamp: Date.now(),
          parentLifecycleRevision: lifecycle,
        });
        const saved = await appendTranscriptMessage(scope, {
          message: {
            role: "assistant",
            content: answer,
            stopReason: "stop",
            timestamp: Date.now(),
          },
        });
        assert.ok(saved.appended);
      }
      const events = await loadTranscriptEvents(scope);
      const kept = events.at(-1);
      assert.ok(isRecord(kept) && typeof kept.id === "string");
      await replaceTranscriptEvents(scope, [
        ...events,
        {
          type: "compaction",
          id: randomUUID(),
          parentId: kept.id,
          firstKeptEntryId: kept.id,
          timestamp: new Date().toISOString(),
          tokensBefore: 100,
          summary: "Synthetic previous summary.",
        },
      ]);
      return {
        profileId,
        chatId: chat.id,
        version: String((await chats.readEntry(authority, chat.id)).updatedAt),
      };
    },
  );
  const { maintainProtectedChatJournal } = await import("./maintain-chat-journal.js");
  const result = await maintainProtectedChatJournal(settings, input);
  assert.ok("generation" in result);
  assert.equal(result.legacyCount, expected.length);
  assert.equal(result.importedCount, expected.length);
  assert.equal(fixtureCalls, 1);
  assert.deepEqual(order, [
    "primary-open",
    "primary-settled",
    "fallback-open",
    "fallback-compacted",
  ]);
  const { readCommittedSdkJournalRecords } = await import("./sdk-journal-storage.js");
  const { chatSdkJournalDirectory } = await import("./chat-files.js");
  await withOfflineProtectedMember(
    settings,
    { profileId },
    "verifying disposable history",
    async ({ authority, openStorage, withFiles }) => {
      const { chats } = await openStorage(createProtectedAgentCatalog());
      const journal = (await chats.readEntry(authority, input.chatId)).protectedSdkJournal;
      assert.ok(journal);
      assert.equal(journal.generation, result.generation);
      assert.deepEqual(
        (await chats.read(authority, input.chatId)).messages.map(({ text }) => text),
        expected,
      );
      await withFiles(async (files) => {
        assert.deepEqual(await files.list(chatSdkJournalDirectory(input.chatId)), [
          journal.generation,
        ]);
        let compacted = 0;
        for await (const { event } of readCommittedSdkJournalRecords({
          chatId: input.chatId,
          journal,
          files,
        })) {
          if (
            isRecord(event) &&
            event.type === "session.compaction_complete" &&
            event.checkpoint !== true &&
            isRecord(event.data) &&
            event.data.success === true &&
            event.data.trigger === "manual"
          ) {
            compacted++;
          }
        }
        assert.equal(compacted, 1);
      });
    },
  );
  console.log(
    JSON.stringify({
      realLunaCompaction: true,
      sparkyFixtureStatus: 503,
      primaryWorkerSettled: true,
      encryptedReadback: true,
      generations: 1,
      messages: expected.length,
    }),
  );
});
