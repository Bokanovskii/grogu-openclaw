import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  HostSessionSearchCandidate,
  HostSessionTranscriptMessage,
} from "../../src/agents/tools/scoped-session-access.js";
import { SessionWorkStartChangedError } from "../../src/config/sessions/work-start-error.js";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { registerSecretValueForRedaction } from "../../src/logging/secret-redaction-registry.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { chatWorkingFiles, protectedChatSearchSnapshot } from "./chat-files.js";
import { chatSearchDiagnostics } from "./chat-search-diagnostics.js";
import { createProtectedChatSearch } from "./chat-search.js";
import type { ChatSearchFacts } from "./telemetry-contract.js";

test("search repairs stale revisions in a retained FTS snapshot without rereading them on the next miss", async (t) => {
  let failCheckpoint = false;
  const { createSearch } = await searchFixture(t, () => {
    if (failCheckpoint) {
      failCheckpoint = false;
      throw new Error("synthetic checkpoint failure");
    }
  });
  let search = createSearch();
  const candidates = Array.from({ length: 40 }, (_, index) => ({
    sessionKey: `agent:protected:chat-${index}`,
    sessionId: `chat-${index}`,
    revision: "first",
  }));
  let reads = 0;
  const run = (query: string) =>
    search.search(
      "member",
      { candidates, query, limit: 10, withSession: async (_chat, fn) => fn() },
      async ({ sessionId, revision }) => {
        reads++;
        return {
          revision,
          messages: Array.from({ length: 96 }, (_, index) => ({
            id: `${sessionId}-${index}`,
            role: "user" as const,
            text: revision === "first" ? "old lighthouse booking" : "new harbor booking",
          })),
        };
      },
      () => {},
    );
  assert.deepEqual(await run("unmatched"), { hits: [], incomplete: false });
  await search.close();
  search = createSearch();
  reads = 0;
  assert.deepEqual(await run("unmatched"), { hits: [], incomplete: false });
  assert.equal(reads, 0, "the new worker must start from the saved index");
  for (const candidate of candidates) {
    candidate.revision = "edited";
  }
  failCheckpoint = true;
  let diagnostics: ChatSearchFacts | undefined;
  const repaired = await chatSearchDiagnostics.run(
    (facts) => (diagnostics = facts),
    () => run("harbor"),
  );
  assert.equal(repaired.hits.length, 10);
  assert.equal(repaired.incomplete, false);
  assert.equal(diagnostics?.stale_chats, candidates.length);
  assert.equal(diagnostics?.index_write_failures, 1);
  assert.equal(diagnostics?.index_write_failure, "snapshot_save_failed");
  reads = 0;
  const result = await run("lighthouse");
  assert.equal(reads, 0, "the refresh must not roll back and leave journals stale");
  assert.deepEqual(result, { hits: [], incomplete: false });
});

async function searchFixture(t: TestContext, beforeWrite?: () => void) {
  const directory = await mkdtemp(path.join(tmpdir(), "protected-chat-search-test-"));
  const usersRoot = await root(directory);
  const encryption = createStorageValueEncryption(randomBytes(32));
  let search: ReturnType<typeof createProtectedChatSearch> | undefined;
  t.after(async () => {
    await search?.close();
    encryption.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const createSearch = () =>
    (search = createProtectedChatSearch(async (profileId, assertAccess, use) => {
      const files = await createAuthorizedUserFiles({
        usersRoot,
        encryption,
        maxBytes: null,
        profileId,
        assertCurrent: assertAccess,
      });
      try {
        return await use(
          beforeWrite
            ? {
                read: (name) => files.read(name),
                removeFile: (name) => files.removeFile(name),
                write: (...args) => {
                  beforeWrite();
                  return files.write(...args);
                },
              }
            : files,
        );
      } finally {
        files.dispose();
      }
    }));
  return { createSearch, directory, usersRoot, encryption };
}

test("chat search ranks visible matches and only refreshes changed journals", async (t) => {
  const assertCurrent = () => {};
  const { createSearch, directory, usersRoot, encryption } = await searchFixture(t);
  let search = createSearch();
  const candidate = (sessionId: string, revision = "saved") => ({
    sessionKey: `agent:protected:${sessionId}`,
    sessionId,
    revision,
  });
  const strong = candidate("strong");
  const weak = candidate("weak");
  const hidden = candidate("hidden");
  const unstable = candidate("unstable");
  const broken = candidate("broken");
  const secret = "plumquartzmeadow";
  const message = (id: string, text: string): HostSessionTranscriptMessage => ({
    id,
    role: "user",
    text,
    timestamp: 100,
  });
  const journals = new Map([
    ["strong", [message("a", `Flights and bookings near the harbor. ${secret}`)]],
    ["weak", [message("b", "Flights to the coast.")]],
    ["hidden", [message("c", "Harbor bookings, flights and unlisted routes.")]],
    ["unstable", [message("e", "Flights and bookings change every day.")]],
  ]);
  const reads: string[] = [];
  let stopped = false;
  let hiddenUnavailable = false;
  let generation = 0;
  let revokeOnRead = false;
  const run = (
    candidates: HostSessionSearchCandidate[],
    query: string,
    limit = 10,
    stopAfterRefresh = false,
  ) =>
    search.search(
      "member",
      {
        candidates,
        query,
        limit,
        async withSession(chat, fn) {
          if (hiddenUnavailable && chat.sessionId === hidden.sessionId) {
            throw new SessionWorkStartChangedError("Chat no longer available.");
          }
          const result = await fn();
          if (stopAfterRefresh && chat === candidates.at(-1)) {
            stopped = true;
          }
          return result;
        },
      },
      async ({ sessionId, revision }) => {
        reads.push(sessionId);
        if (sessionId === broken.sessionId) {
          stopped = revokeOnRead;
          throw new Error("Unreadable synthetic journal.");
        }
        const messages = journals.get(sessionId);
        assert.ok(messages, "the admitted journal must exist");
        return {
          messages,
          revision: sessionId === unstable.sessionId ? String(++generation) : revision,
        };
      },
      () => {
        if (stopped) {
          throw new Error("Search stopped.");
        }
      },
      assertCurrent,
    );

  await run([hidden], "unlisted");
  reads.length = 0;
  await assert.rejects(
    run([strong, weak], "the flight book unrecorded", 2, true),
    /Search stopped/u,
  );
  assert.deepEqual(reads, ["strong", "weak"]);
  await search.close();
  search = createSearch();
  stopped = false;
  reads.length = 0;
  const { hits: cold } = await run([strong, weak], "the flight book unrecorded", 2);
  assert.deepEqual(
    cold.map(({ messageId, score }) => [messageId, score]),
    [
      ["a", 2 / 3],
      ["b", 1 / 3],
    ],
  );
  assert.match(cold[0]?.snippet ?? "", /Flights and bookings/u);
  assert.deepEqual(reads, ["strong", "weak"], "a stopped search kept its finished refresh");
  reads.length = 0;
  assert.deepEqual((await run([strong, weak], "flight book unrecorded", 2)).hits, cold);
  assert.deepEqual(reads, ["strong", "weak"], "unchanged journals only opened for excerpts");
  const memberDirectory = path.join(directory, authorizedUserFilesDirectory("member"));
  const names = await readdir(memberDirectory);
  assert.equal(names.length, 1, "one saved index, no retained copy");
  const snapshot = path.join(memberDirectory, protectedChatSearchSnapshot);
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
  assert.doesNotMatch((await readFile(snapshot)).toString("utf8"), /SQLite format 3|harbor/u);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    encryption,
    maxBytes: null,
    profileId: "member",
    assertCurrent,
  });
  try {
    const working = chatWorkingFiles(files);
    assert.deepEqual(await working.list(), []);
    assert.throws(() => working.read(protectedChatSearchSnapshot.toUpperCase()), /working file/u);
  } finally {
    files.dispose();
  }
  await search.close();
  search = createSearch();
  reads.length = 0;
  assert.deepEqual((await run([strong, weak], "flight book unrecorded", 2)).hits, cold);
  assert.deepEqual(reads, ["strong", "weak"], "restart does not refresh unchanged journals");

  assert.ok(cold[0]?.snippet.includes(secret));
  registerSecretValueForRedaction(secret);
  reads.length = 0;
  const masked = await run([strong, weak], "flight book unrecorded", 2);
  assert.equal(masked.hits.length, 2);
  assert.ok(!masked.hits[0]?.snippet.includes(secret));
  assert.deepEqual(reads, ["strong", "weak"], "new redactions do not refresh saved postings");

  hiddenUnavailable = true;
  const partial = await run([strong, hidden, unstable, broken], "flight book");
  assert.deepEqual(
    partial.hits.map((hit) => hit.messageId),
    ["a"],
  );
  assert.equal(partial.incomplete, true);
  assert.equal(generation, 3, "stop after two attempts to open the moving match");
  revokeOnRead = true;
  await assert.rejects(run([strong, broken], "flight"), /Search stopped/u);
  stopped = false;

  journals.set("strong", [message("d", "Moon phases.")]);
  reads.length = 0;
  const edited = candidate("strong", "edited");
  assert.deepEqual(
    (await run([edited, weak], "flight book unrecorded")).hits.map((hit) => hit.messageId),
    ["b"],
  );
  assert.deepEqual(reads, ["strong", "weak"]);
  await search.remove("member", assertCurrent, [weak.sessionId]);
  await search.close();
  search = createSearch();
  journals.set("weak", []);
  reads.length = 0;
  assert.deepEqual((await run([edited, weak], "flights")).hits, []);
  assert.deepEqual(reads, ["weak"], "deletion removes the indexed revision, not just its excerpt");
  assert.deepEqual((await run([edited], "unlisted")).hits, []);
  const choice = candidate("choice");
  journals.set(choice.sessionId, [
    {
      ...message("choice", "Which room?\n\n```options\nHold Cedar\nHold Birch\n```"),
      role: "assistant",
    },
  ]);
  assert.equal(
    (await run([choice], "cedar")).hits[0]?.snippet,
    "Which room?\n\nHold Cedar\nHold Birch",
  );
  assert.deepEqual((await run([choice], "options")).hits, []);
  await search.clear("member", assertCurrent);
  assert.deepEqual(await readdir(memberDirectory), []);
});
