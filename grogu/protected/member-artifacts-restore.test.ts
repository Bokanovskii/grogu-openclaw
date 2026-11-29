import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ProtectedChatSummary } from "@openclaw/gateway-protocol/protected";
import { createCanvasDocument } from "../../src/canvas/documents.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { listProtectedArtifacts } from "./artifacts.js";
import { createStorageAdmission, measureProtectedStorage } from "./capacity.js";
import { createProtectedChats } from "./chats.js";
import { createProtectedMemberArtifacts, runProtectedArtifacts } from "./member-artifacts.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";

// Cached database workers close before another process owns the state or the directory disappears.
async function closeDatabases(stateDir: string) {
  await closeOpenClawAgentDatabasesAsync(stateDir);
  await closeOpenClawStateDatabaseByPathAsync(
    resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
  );
}

function removeState(directory: string, stateDir: string) {
  return async () => {
    await closeDatabases(stateDir);
    await rm(directory, { recursive: true, force: true });
  };
}

void test("rollback restore returns migrated chat files and widgets to the older layout and rolls forward without drift", async (t) => {
  const stateDir = path.resolve(".artifacts", `member-artifacts-restore-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(removeState(stateDir, stateDir));
  await useTestStorageKey(t, stateDir);
  await prepareProtectedSharedState(stateDir, () => {});
  const { id: profileId } = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env: { OPENCLAW_STATE_DIR: stateDir } },
  );
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(await readFile(`${stateDir}.key`));
  t.after(() => encryption.dispose());
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId,
    assertCurrent() {},
    maxBytes: null,
    encryption,
  });
  t.after(() => files.dispose());
  const chatA = randomUUID();
  const chatB = randomUUID();
  const chats: ProtectedChatSummary[] = [
    { id: chatA, title: "Research", selectedAgentId: "research", version: "1", updatedAt: 2 },
    { id: chatB, title: "Planning", selectedAgentId: "research", version: "1", updatedAt: 1 },
  ];
  const scope = { profileId, chatId: chatA, files, assertCurrent() {}, async revalidate() {} };
  // One stored-data admission charges at most 8 MiB, so the drift check needs a smaller limit.
  const limit = 4 * 1024 * 1024;
  const measurement = protectedStorageMeasurement({
    stateDir,
    usersRoot,
    encryption,
    maxFileBytes: null,
    chats: {
      capacityEntries: async () =>
        chats.map((chat) => ({
          profileId,
          id: chat.id,
          sessionKey: `session-${chat.id}`,
          updatedAt: chat.updatedAt,
          transient: false,
          title: chat.title,
        })),
      transcriptBytes: async () => 0,
    },
  });
  // Each listener start has a fresh ledger and owner, wired as the HTTP listener wires them.
  const listener = () => {
    const admit = createStorageAdmission({
      ...measurement,
      stateDir,
      limits: { userBytes: limit, globalBytes: 100 * limit, freeFloorBytes: 1 },
    });
    const owner = createProtectedMemberArtifacts({
      stateDir,
      chats: { list: async () => chats },
      async reserve(writer, previous, current, stagingBytes) {
        const storage = await admit(writer.profileId, writer.assertCurrent, "artifact");
        try {
          storage.assertStaging(stagingBytes);
          const next = { ...current, profileId: writer.profileId };
          if (previous) {
            const old = { ...previous, profileId: writer.profileId };
            const reservation = storage.reserveStoredDataReplacement({
              previous: old,
              current: next,
            });
            return {
              settle() {
                reservation.settle(next);
                storage.release();
              },
              rollback() {
                reservation.release(old);
                storage.release();
              },
            };
          }
          const reservation = storage.reserveStoredData(current.bytes);
          return {
            settle() {
              reservation.settle({ created: true, entries: [next] });
              storage.release();
            },
            rollback() {
              reservation.release();
              storage.release();
            },
          };
        } catch (error) {
          storage.release();
          throw error;
        }
      },
      async reserveRelocation(writer, chatId, sourceBytes, entry) {
        const storage = await admit(writer.profileId, writer.assertCurrent, "artifact");
        try {
          storage.assertStaging(8192);
          const receipt = storage.reserveChatArtifactRelocation(chatId, sourceBytes, {
            ...entry,
            profileId: writer.profileId,
          });
          return {
            settle() {
              receipt.settle();
              storage.release();
            },
            rollback() {
              receipt.release();
              storage.release();
            },
          };
        } catch (error) {
          storage.release();
          throw error;
        }
      },
      deleted(writer, entry) {
        admit.retiredStoredData([{ removed: { ...entry, profileId: writer.profileId } }]);
      },
      recovered(writer, id, current, source) {
        admit.recoveredArtifact(
          writer.profileId,
          id,
          current && { ...current, profileId: writer.profileId },
          source,
        );
      },
    });
    return { admit, owner };
  };
  // Offline maintenance has no listener ledger, as in `maintain.ts restore-legacy-artifacts`.
  const restore = (dryRun: boolean) =>
    createProtectedMemberArtifacts({
      stateDir,
      chats: { list: async () => chats },
    }).restoreLegacyLayout({ profileId, files, assertCurrent() {}, async revalidate() {} }, dryRun);
  // Roll forward on a fresh listener while one admission holds the ledger measured before it.
  const rollForward = async () => {
    const { admit, owner } = listener();
    const held = await admit(profileId, () => {}, "stored-data");
    try {
      await owner.migrate(scope);
      const fresh = await measureProtectedStorage(measurement, profileId, () => {}, false);
      held.charge(limit - fresh.personalBytes);
      assert.throws(() => held.charge(1), { code: "quota_exceeded" });
    } finally {
      held.release();
    }
    return owner;
  };
  const rows = () =>
    runProtectedArtifacts(stateDir, "protectedArtifacts.list", profileId, () => {});
  const tree = async (directory: string): Promise<Record<string, Buffer>> => {
    const result: Record<string, Buffer> = {};
    for (const name of await files.list(directory)) {
      const entry = `${directory}/${name}`;
      Object.assign(
        result,
        (await files.stat(entry)).isDirectory
          ? await tree(entry)
          : { [entry]: await files.read(entry) },
      );
    }
    return result;
  };
  const olderReleaseView = () =>
    listProtectedArtifacts({ files, chats, cursor: null, maxFileBytes: 2 * 1024 * 1024 });
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  // Older-release layout: requested and fetched files, a generated page, and a widget with assets.
  const attachment = `attachment-${randomUUID()}.txt`;
  const generated = `artifact-${randomUUID()}-weekly-report.html`;
  await files.create(`chats/${chatA}/web-fetch/notes.bin`, Buffer.from([0, 13, 10, 255, 65]));
  await files.create(`chats/${chatA}/web-fetch/draft.csv`, "a,b\r\n1,2\r\n");
  await files.create(`chats/${chatA}/web-fetch/old.txt`, "Old release file");
  await files.create(`chats/${chatA}/web-fetch/${attachment}`, "Chat input");
  await files.create(`chats/${chatA}/artifacts/${generated}`, "<h1>Weekly</h1>");
  const widget = await createCanvasDocument(
    { html: "<p>Widget</p>", title: "Widget" },
    { storage: { files, directory: `chats/${chatA}/widgets` } },
  );
  await files.create(
    `chats/${chatA}/widgets/${widget.id}/assets/payload.bin`,
    Buffer.from([1, 0, 2]),
  );
  await files.create(`chats/${chatB}/web-fetch/shared.txt`, "Shared later");
  await files.create(`chats/${chatB}/web-fetch/edited.txt`, "Edited later");
  const original = await tree("chats");
  const originalView = await olderReleaseView();
  assert.equal(originalView.artifacts.length, 8);

  // The new release migrates, then members save, link, rename, and edit artifacts.
  const first = listener().owner;
  await first.migrate(scope);
  assert.deepEqual(Object.keys(await tree("chats")), [`chats/${chatA}/web-fetch/${attachment}`]);
  const note = await first.execute(scope, {
    action: "create",
    filename: "note.md",
    encoding: "utf8",
    content: "Standalone note",
    attachToChat: false,
  });
  assert.ok("artifact" in note);
  const resolve = (alias: string) => first.resolve(scope, alias);
  const shared = await resolve(`${chatB}~shared.txt`);
  await first.execute(scope, {
    action: "attach",
    id: shared.artifact.id,
    expectedVersion: shared.artifact.version,
  });
  const draft = await resolve(`${chatA}~draft.csv`);
  await first.execute(scope, {
    action: "rename",
    id: draft.artifact.id,
    expectedVersion: draft.artifact.version,
    filename: "final.csv",
  });
  const edited = await resolve(`${chatB}~edited.txt`);
  await first.execute(scope, {
    action: "update",
    id: edited.artifact.id,
    expectedVersion: edited.artifact.version,
    encoding: "utf8",
    content: "Edited on the new release",
  });
  const migrated = await rows();
  assert.equal(migrated.length, 8);

  // A dry run reports the plan and changes nothing.
  const retained = { "linked-to-other-chats": 1, "saved-by-new-release": 1, standalone: 1 };
  const plan = {
    restoredFiles: 4,
    restoredWidgets: 1,
    alreadyRestored: 0,
    settledJournals: 0,
    retained,
  };
  assert.deepEqual(await restore(true), { ...plan, migrationMarkerCleared: false });
  assert.deepEqual(await rows(), migrated);
  assert.deepEqual(Object.keys(await tree("chats")), [`chats/${chatA}/web-fetch/${attachment}`]);

  // The older release lists and reads every restored item with its exact original bytes.
  assert.deepEqual(await restore(false), { ...plan, migrationMarkerCleared: true });
  const notRestored = new Set([
    `chats/${chatB}/web-fetch/shared.txt`,
    `chats/${chatB}/web-fetch/edited.txt`,
  ]);
  assert.deepEqual(
    await tree("chats"),
    Object.fromEntries(Object.entries(original).filter(([name]) => !notRestored.has(name))),
  );
  assert.deepEqual(
    (await olderReleaseView()).artifacts,
    originalView.artifacts.filter(
      (item) => item.kind !== "file" || !["shared.txt", "edited.txt"].includes(item.name),
    ),
  );
  assert.equal(
    await runProtectedArtifacts(
      stateDir,
      "protectedArtifacts.migration",
      { profileId, action: "read" },
      () => {},
    ),
    false,
  );
  // Retained items keep their rows and bytes for the next roll-forward.
  const parked = await rows();
  assert.equal(parked.length, 8);
  assert.equal(parked.filter((row) => row.pending?.restored).length, 5);
  for (const id of [note.artifact.id, shared.artifact.id, edited.artifact.id]) {
    assert.deepEqual(
      parked.find((row) => row.id === id)?.current,
      migrated.find((row) => row.id === id)?.current,
    );
  }
  assert.deepEqual(await restore(false), {
    ...plan,
    restoredFiles: 0,
    restoredWidgets: 0,
    alreadyRestored: 5,
    migrationMarkerCleared: true,
  });
  assert.deepEqual(await rows(), parked);

  // The older release edits one restored file, deletes another, and saves a new one.
  const changedNotes = Buffer.from([9, 8, 7]);
  await files.write(`chats/${chatA}/web-fetch/notes.bin`, changedNotes);
  await files.remove(`chats/${chatA}/web-fetch/old.txt`);
  await files.create(`chats/${chatB}/web-fetch/fresh.txt`, "Saved by the older release");

  // Roll-forward reopens each parked row under its identity and imports only the new file.
  const forward = await rollForward();
  const rolled = await rows();
  const byId = new Map(rolled.map((row) => [row.id, row]));
  const before = new Map(migrated.map((row) => [row.id, row]));
  assert.ok(rolled.every((row) => row.current && !row.pending));
  await assert.rejects(forward.resolve(scope, `${chatA}~old.txt`), /Artifact not found/u);
  assert.equal(rolled.length, 8);
  const fresh = rolled.filter((row) => !before.has(row.id));
  assert.equal(fresh.length, 1);
  assert.deepEqual(fresh[0]?.current?.aliases, [`${chatB}~fresh.txt`]);
  const aliases = rolled.flatMap((row) => row.current!.aliases);
  assert.equal(new Set(aliases).size, aliases.length);
  const notes = await forward.resolve(scope, `${chatA}~notes.bin`);
  assert.equal(notes.artifact.id, before.get(notes.artifact.id)?.id);
  assert.equal(notes.artifact.version, sha256(changedNotes));
  assert.equal(notes.artifact.kind === "file" && notes.artifact.size, changedNotes.length);
  assert.deepEqual(await files.read(notes.location), changedNotes);
  const renamed = byId.get(draft.artifact.id)?.current;
  assert.equal(renamed?.artifact.kind === "file" && renamed.artifact.name, "final.csv");
  assert.equal(renamed?.artifact.version, sha256(Buffer.from("a,b\r\n1,2\r\n")));
  for (const alias of [`generated~${chatA}~${generated}`, `${chatA}~${widget.id}`]) {
    const unchanged = await forward.resolve(scope, alias);
    assert.deepEqual(
      byId.get(unchanged.artifact.id)?.current,
      before.get(unchanged.artifact.id)?.current,
    );
  }
  for (const id of [note.artifact.id, shared.artifact.id, edited.artifact.id]) {
    assert.deepEqual(byId.get(id)?.current, before.get(id)?.current);
  }
  assert.deepEqual(Object.keys(await tree("chats")), [`chats/${chatA}/web-fetch/${attachment}`]);

  // A second restore and roll-forward cycle is idempotent: same rows and no quota drift.
  assert.deepEqual(await restore(false), { ...plan, migrationMarkerCleared: true });
  await rollForward();
  assert.deepEqual(
    new Map((await rows()).map((row) => [row.id, row.current])),
    new Map(rolled.map((row) => [row.id, row.current])),
  );
});

void test("rollback restore refuses before moving anything when the older release cannot start", async (t) => {
  const home = path.resolve(".artifacts", `member-artifacts-restore-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "secrets", "storage-key");
  const configPath = path.join(home, "config", "openclaw.json");
  for (const directory of [
    path.join(stateDir, "users"),
    path.dirname(keyPath),
    path.dirname(configPath),
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  t.after(removeState(home, stateDir));
  await useTestStorageKey(t, stateDir, keyPath);
  await prepareProtectedSharedState(stateDir, () => {});
  const { id: profileId } = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env: { OPENCLAW_STATE_DIR: stateDir } },
  );
  const usersRoot = await root(path.join(stateDir, "users"));
  const chats = createProtectedChats({
    stateDir,
    maxChatsPerUser: 10,
    agentCatalog: createProtectedAgentCatalog(),
    usersRoot,
    maxFileBytes: null,
  });
  const chatId = (await chats.create({ profileId, assertCurrent() {} })).id;
  const encryption = createStorageValueEncryption(await readFile(keyPath));
  t.after(() => encryption.dispose());
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId,
    assertCurrent() {},
    maxBytes: null,
    encryption,
  });
  t.after(() => files.dispose());
  const legacy = `chats/${chatId}/web-fetch/report.txt`;
  await files.create(legacy, "Older release file");
  await createProtectedMemberArtifacts({ stateDir, chats }).migrate({
    profileId,
    chatId,
    files,
    assertCurrent() {},
    async revalidate() {},
  });
  const migrated = await runProtectedArtifacts(
    stateDir,
    "protectedArtifacts.list",
    profileId,
    () => {},
  );
  // This release saves working files with no size limit; the older release starts only to 2 MiB.
  const large = `chats/${chatId}/working/web-fetch/page.txt`;
  await files.create(large, Buffer.alloc(2 * 1024 * 1024 + 1, 97));
  await closeDatabases(stateDir);
  const refused = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "restore-legacy-artifacts"],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: { ...process.env, HOME: home, OPENCLAW_CONFIG_PATH: configPath },
      encoding: "utf8",
    },
  );
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(
    refused.stderr,
    "A member file is larger than 2 MiB, so the older release cannot start. Nothing was restored. Do not roll back; start this release again.\n",
  );
  await assert.rejects(files.stat(legacy), { code: "not-found" });
  assert.deepEqual(
    await runProtectedArtifacts(stateDir, "protectedArtifacts.list", profileId, () => {}),
    migrated,
  );
});
