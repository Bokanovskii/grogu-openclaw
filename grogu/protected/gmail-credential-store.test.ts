import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openSecretStoreValue } from "../../src/secrets/store/secret-store-encryption.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import {
  disposeSqliteStorageValueEncryption,
  loadStorageValueEncryptionFromFile,
  registerSqliteStorageValueEncryption,
  setSqliteStorageValueEncryptionStrict,
} from "../../src/storage/sqlite-encryption.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  addProtectedSubject,
  bindProtectedProfile,
  listProtectedAdmissions,
  removeProtectedAdmission,
} from "./admission-store.js";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import { recoverProtectedGmailCredentials } from "./gmail-credential-recovery.js";
import { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

test("the protected Gmail worker preserves encrypted grants across restart but not rollback", async (t) => {
  const dirs = createTempDirTracker();
  const home = dirs.make("protected-gmail-");
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "key");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(keyPath, randomBytes(32), { mode: 0o600 });
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
  };
  const saved = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const database = resolveOpenClawStateSqlitePath(env);
  const authorityPath = path.join(home, "gmail-recovery-authority.v1");
  let owner = await acquireProtectedStateOwner(stateDir);
  let store: ReturnType<typeof createProtectedGmailCredentialStore>;
  t.after(async () => {
    store?.close();
    await closeOpenClawStateDatabaseByPathAsync(database);
    owner?.release();
    for (const [key, previous] of saved) {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
    dirs.cleanup();
  });
  assert.ok(owner);
  await prepareProtectedSharedState(stateDir, owner.assertCurrent);
  owner.release();
  owner = undefined;
  await recoverProtectedGmailCredentials(stateDir, async () => {});
  owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  store = createProtectedGmailCredentialStore(stateDir, owner.assertCurrent);
  const assertCurrent = () => undefined;
  const issuer = "https://synthetic.example";
  async function add(subject: string) {
    assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
    const profile = await ensureCanonicalUserProfileForVerifiedIdentity(
      { issuer, subject },
      { env },
    );
    assert.equal(
      await bindProtectedProfile(stateDir, { issuer, subject, profileId: profile.id }),
      true,
    );
    return { profileId: profile.id, connectionId: "shared-test-slot" };
  }
  async function stop() {
    store.close();
    await closeOpenClawStateDatabaseByPathAsync(database);
    owner?.release();
    owner = undefined;
  }
  async function start() {
    owner = await acquireProtectedStateOwner(stateDir);
    assert.ok(owner);
    await prepareProtectedSharedState(stateDir, owner.assertCurrent);
    store = createProtectedGmailCredentialStore(stateDir, owner.assertCurrent);
  }
  async function restart() {
    await stop();
    await start();
  }

  const first = await add("synthetic-member-one");
  const second = await add("synthetic-member-two");
  const empty = { ...first, connectionId: "never-signed-in" };
  const token = "synthetic-bearer-that-must-not-be-in-sqlite";
  const grant = {
    googleAccountId: "synthetic-subject",
    credential: { accessToken: token, expiresAt: 4_000_000_000_000 },
  };
  const write = (slot: typeof first, expectedVersion: string | null) =>
    store.compareAndSet({ slot, expectedVersion, state: grant, assertCurrent });
  const disconnect = (slot: typeof first, expectedVersion: string | null) =>
    store.compareAndSet({
      slot,
      expectedVersion,
      state: {
        googleAccountId: grant.googleAccountId,
        credential: null,
        retiredGrantVersion: expectedVersion,
      },
      assertCurrent,
    });

  assert.equal(await store.read(first), undefined);
  const contenders = await Promise.all([write(first, null), write(first, null)]);
  assert.equal(contenders.filter((version) => version === null).length, 1);
  const version = contenders.find((value) => value !== null);
  assert.ok(version);
  owner.assertCurrent();
  const checkpointer = new DatabaseSync(database);
  try {
    const checkpoint = checkpointer.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    assert.ok(checkpoint);
    assert.equal(checkpoint.busy, 0);
    assert.equal(checkpoint.checkpointed, checkpoint.log);
  } finally {
    checkpointer.close();
  }
  // Only a fresh worker read can refresh authority after file-stamp drift.
  assert.deepEqual(await store.read(first), { ...grant, version });
  store.assertCurrent(first, version);
  assert.throws(() => store.assertCurrent(first, null), /obsolete/u);
  assert.equal(await store.read(second), undefined);
  const beforeNoop = await readFile(authorityPath);
  assert.equal(await write(second, version), null);
  assert.deepEqual(await readFile(authorityPath), beforeNoop);
  const databaseStat = await stat(database, { bigint: true });
  const future = new Date(Number(databaseStat.mtimeMs) + 60_000);
  await utimes(database, databaseStat.atime, future);
  const drifted = await stat(database, { bigint: true });
  assert.equal(drifted.ino, databaseStat.ino);
  assert.equal(drifted.birthtimeNs, databaseStat.birthtimeNs);
  assert.notEqual(drifted.mtimeNs, databaseStat.mtimeNs);
  assert.throws(() => store.assertCurrent(first, version), /authority is unavailable/u);
  assert.deepEqual(await store.read(first), { ...grant, version });
  store.assertCurrent(first, version);
  assert.equal(await store.read(second), undefined);
  store.assertCurrent(second, null);
  assert.throws(() => store.assertCurrent(second, version), /obsolete/u);

  let authorityChecks = 0;
  await assert.rejects(
    store.compareAndSet({
      slot: first,
      expectedVersion: version,
      state: grant,
      assertCurrent() {
        if (++authorityChecks === 2) {
          throw new Error("Synthetic Gmail authority expired at commit.");
        }
        return undefined;
      },
    }),
    /authority expired at commit/u,
  );
  assert.equal((await store.read(first))?.version, version);

  const native = new DatabaseSync(database, { readOnly: true });
  try {
    const stored = native
      .prepare(
        "SELECT value FROM secret_store_entries WHERE scope_id = ? AND name LIKE 'gmail-connection:%'",
      )
      .all(first.profileId);
    assert.equal(stored.length, 1);
    assert.match(String(stored[0]?.value), /^OCSEAL1:/u);
  } finally {
    native.close();
  }
  for (const filename of [database, `${database}-wal`]) {
    assert.equal((await readFile(filename)).includes(Buffer.from(token)), false);
  }

  assert.deepEqual(await store.read(first), { ...grant, version });
  const secondVersion = await write(second, null);
  assert.ok(secondVersion);
  const tombstone = await disconnect(first, version);
  assert.ok(tombstone);
  assert.throws(() => store.assertCurrent(first, version), /obsolete/u);
  store.assertGrantRetired(first, version);
  const emptyFence = await disconnect(empty, null);
  assert.ok(emptyFence);
  await restart();
  assert.deepEqual(await store.read(second), { ...grant, version: secondVersion });
  assert.deepEqual(await store.read(first), {
    version: tombstone,
    googleAccountId: grant.googleAccountId,
    credential: null,
    retiredGrantVersion: version,
  });
  assert.equal((await store.read(empty))?.version, emptyFence);
  assert.equal(await write(empty, null), null);
  assert.equal(await write(first, version), null);
  const replacement = await write(first, tombstone);
  assert.ok(replacement && replacement !== version && replacement !== tombstone);
  assert.throws(() => store.assertGrantRetired(first, version), /currently retired/u);
  const member = (await listProtectedAdmissions(stateDir)).find(
    ({ profileId }) => profileId === first.profileId,
  );
  assert.ok(member);
  await removeProtectedAdmission(
    stateDir,
    { id: member.id, issuer, ownerSubject: "synthetic-operator" },
    assertCurrent,
    () => assert.throws(() => store.assertCurrent(first, replacement), /unavailable/u),
    () => {},
  );
  await assert.rejects(store.read(first), /no longer admitted/u);
  assert.deepEqual(await store.read(second), { ...grant, version: secondVersion });
  store.assertCurrent(second, secondVersion);
  const retired = new DatabaseSync(database, { readOnly: true });
  try {
    registerSqliteStorageValueEncryption(
      retired,
      loadStorageValueEncryptionFromFile(keyPath, stateDir),
    );
    setSqliteStorageValueEncryptionStrict(retired, true);
    const records = retired
      .prepare(
        "SELECT name, value FROM secret_store_entries WHERE scope_id = ? AND name LIKE 'gmail-connection:%'",
      )
      .all(first.profileId);
    assert.equal(records.length, 2);
    for (const { name, value } of records) {
      assert.ok(typeof name === "string" && typeof value === "string");
      const {
        version: retiredVersion,
        generation,
        ...state
      } = JSON.parse(
        openSecretStoreValue(
          retired,
          {
            scope_kind: "identity",
            scope_id: first.profileId,
            name,
          },
          value,
        ),
      );
      assert.ok(
        typeof retiredVersion === "string" &&
          retiredVersion !== replacement &&
          retiredVersion !== emptyFence,
      );
      assert.equal(typeof generation, "string");
      assert.deepEqual(state, {
        googleAccountId: grant.googleAccountId,
        credential: null,
        retiredGrantVersion: null,
      });
    }
  } finally {
    disposeSqliteStorageValueEncryption(retired);
    retired.close();
  }

  const authority = await readFile(authorityPath);
  const unavailable = /recovery authority is missing or invalid/u;
  await unlink(authorityPath);
  assert.throws(() => store.assertCurrent(second, secondVersion), unavailable);
  await assert.rejects(store.read(second), unavailable);
  await writeFile(authorityPath, "{", { mode: 0o600 });
  await assert.rejects(store.read(second), unavailable);
  await writeFile(
    authorityPath,
    JSON.stringify({ ...JSON.parse(authority.toString()), head: randomBytes(32).toString("hex") }),
  );
  assert.throws(() => store.assertCurrent(second, secondVersion), /authority is unavailable/u);
  await assert.rejects(store.read(second), /write witness does not match/u);
  await writeFile(authorityPath, authority);
  assert.throws(() => store.assertCurrent(second, secondVersion), /authority is unavailable/u);
  assert.equal((await store.read(second))?.version, secondVersion);
  await assert.rejects(
    recoverProtectedGmailCredentials(stateDir, async () => {
      assert.fail("Recovery must not reach a publisher while the listener owns state");
    }),
    /Stop the protected listener/u,
  );

  const copy = path.join(home, "synthetic-older.sqlite");
  const source = new DatabaseSync(database, { readOnly: true });
  try {
    await backup(source, copy);
  } finally {
    source.close();
  }
  const older = await readFile(copy);
  async function publishOlder(assertOwnerCurrent: () => void) {
    const identity = await stat(database);
    assertOwnerCurrent();
    await writeFile(database, older);
    assert.equal((await stat(database)).ino, identity.ino);
  }

  // The supported publisher rotates authority even when Gmail contents are identical.
  await stop();
  await recoverProtectedGmailCredentials(stateDir, publishOlder);
  await start();
  assert.equal(await store.read(second), undefined);
  const newVersion = await write(second, null);
  assert.ok(newVersion);

  // Restore an earlier copy from this generation after disconnect, without the publisher.
  await unlink(copy);
  const connected = new DatabaseSync(database, { readOnly: true });
  try {
    await backup(connected, copy);
  } finally {
    connected.close();
  }
  assert.ok(await disconnect(second, newVersion));
  await stop();
  const sameFile = await stat(database);
  await writeFile(database, await readFile(copy));
  assert.equal((await stat(database)).ino, sameFile.ino);
  await start();
  await assert.rejects(store.read(second), /write witness does not match/u);
  await assert.rejects(write(second, null), /write witness does not match/u);
  await stop();

  for (const publish of [false, true]) {
    await assert.rejects(
      recoverProtectedGmailCredentials(stateDir, async (assertOwnerCurrent) => {
        if (publish) {
          await publishOlder(assertOwnerCurrent);
        }
        throw new Error("Synthetic recovery interrupted.");
      }),
      /Synthetic recovery interrupted/u,
    );
    await start();
    await assert.rejects(store.read(second), /recovery has not settled/u);
    await assert.rejects(write(second, null), /recovery has not settled/u);
    await stop();
  }

  await recoverProtectedGmailCredentials(stateDir, publishOlder);
  await start();
  assert.equal(await store.read(second), undefined);
  const freshGrant = { ...grant, credential: { ...grant.credential, accessToken: "fake-fresh" } };
  const signal = new AbortController().signal;
  const sessionHash = "synthetic-fresh-session";
  const custody = createGmailCredentialCustody({
    store,
    verifyGoogleAccount: async ({ assertCurrent: assertLive }) => {
      assertLive();
      return freshGrant.googleAccountId;
    },
    refresh: async () => assert.fail("Fake sign-in must not refresh Google credentials"),
    revoke: async () => assert.fail("Fake sign-in must not revoke Google credentials"),
    execute: async () => assert.fail("Fake sign-in must not call Gmail"),
  });
  const accept = await custody.prepareSignIn({
    connection: { ...second, googleAccountId: freshGrant.googleAccountId },
    sessionHash,
    signal,
    assertCurrent,
  });
  await accept({
    owner: { profileId: second.profileId, sessionHash },
    signal,
    assertCurrent,
    credential: freshGrant.credential,
    signInProof: { idToken: "synthetic-id-token", nonce: "synthetic-nonce" },
  });
  const fresh = await store.read(second);
  assert.ok(fresh);
  assert.deepEqual(fresh, { ...freshGrant, version: fresh.version });

  await unlink(authorityPath);
  const remaining = (await listProtectedAdmissions(stateDir)).find(
    ({ profileId }) => profileId === second.profileId,
  );
  assert.ok(remaining);
  const removal = await removeProtectedAdmission(
    stateDir,
    { id: remaining.id, issuer, ownerSubject: "synthetic-operator" },
    assertCurrent,
    () => {},
    () => {},
  );
  assert.ok(removal && removal !== "owner_protected");
  assert.equal(removal.status, "removed");
  assert.throws(
    () => store.assertCurrent(second, fresh.version),
    /unavailable after member removal/u,
  );
});
