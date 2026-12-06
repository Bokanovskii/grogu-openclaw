import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openSecretStoreValue } from "../../src/secrets/store/secret-store-encryption.js";
import {
  disposeSqliteStorageValueEncryption,
  loadStorageValueEncryptionFromFile,
  registerSqliteStorageValueEncryption,
  setSqliteStorageValueEncryptionStrict,
} from "../../src/storage/sqlite-encryption.js";
import { listProtectedAdmissions, removeProtectedAdmission } from "./admission-store.js";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import { recoverProtectedGmailCredentials } from "./gmail-credential-recovery.js";
import { openTestGmailCredentialStore } from "./gmail-credential-store.test-support.js";

test("owner Gmail offline writes use the witnessed slot without exposing or reviving refresh material", async (t) => {
  const fixture = await openTestGmailCredentialStore(t);
  const { database, keyPath, stateDir, authorityPath, issuer } = fixture;
  const member = await fixture.add("synthetic-offline-owner");
  const other = await fixture.add("synthetic-offline-other-member");
  const slot = { ...member, connectionId: "owner-gmail" };
  const assertCurrent = () => undefined;
  const owner = {
    profileId: slot.profileId,
    googleAccountId: "synthetic-google-subject",
    clientId: "synthetic-client.apps.googleusercontent.com",
  };
  const online = {
    googleAccountId: owner.googleAccountId,
    credential: { accessToken: "synthetic-access", expiresAt: 4_000_000_000_000 },
  };
  const refreshToken = "synthetic-offline-refresh";
  const offline = { ...online, offline: { clientId: owner.clientId, refreshToken } };
  const rotated = {
    ...offline,
    offline: { ...offline.offline, refreshToken: "synthetic-rotated-refresh" },
  };
  type Write = Parameters<typeof fixture.store.compareAndSetOffline>[0];
  const write = (expectedVersion: string | null, overrides: Partial<Write> = {}) =>
    fixture.store.compareAndSetOffline({
      slot,
      expectedVersion,
      state: offline,
      signal: new AbortController().signal,
      assertCurrent,
      ...overrides,
    });
  const storedState = () => {
    const native = new DatabaseSync(database, { readOnly: true });
    try {
      registerSqliteStorageValueEncryption(
        native,
        loadStorageValueEncryptionFromFile(keyPath, stateDir),
      );
      setSqliteStorageValueEncryptionStrict(native, true);
      const rows = native
        .prepare("SELECT name, value FROM secret_store_entries WHERE scope_id = ?")
        .all(slot.profileId);
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.ok(row);
      const { name, value } = row;
      assert.ok(typeof name === "string" && typeof value === "string");
      assert.match(value, /^OCSEAL1:/u);
      const snapshot: unknown = JSON.parse(
        openSecretStoreValue(
          native,
          { scope_kind: "identity", scope_id: slot.profileId, name },
          value,
        ),
      );
      return snapshot;
    } finally {
      disposeSqliteStorageValueEncryption(native);
      native.close();
    }
  };

  await assert.rejects(write(null), /offline custody is disabled/u);
  await assert.rejects(
    fixture.store.compareAndSet({ slot, expectedVersion: null, state: offline, assertCurrent }),
    /credential replacement is invalid/u,
  );
  const onlineVersion = await fixture.store.compareAndSet({
    slot,
    expectedVersion: null,
    state: online,
    assertCurrent,
  });
  assert.ok(onlineVersion);
  await fixture.stop();
  const binding = { owner, assertContinuity: assertCurrent };
  await fixture.start(binding);
  assert.deepEqual(await fixture.store.read(slot), { ...online, version: onlineVersion });
  await assert.rejects(write(onlineVersion), /offline continuity is unavailable/u);
  const onlineRetirement = await fixture.store.compareAndSet({
    slot,
    expectedVersion: onlineVersion,
    state: {
      googleAccountId: owner.googleAccountId,
      credential: null,
      retiredGrantVersion: onlineVersion,
    },
    assertCurrent,
  });
  assert.ok(onlineRetirement);
  await assert.rejects(
    write(null, { slot: { ...slot, profileId: other.profileId } }),
    /offline authority does not match/u,
  );
  await assert.rejects(
    write(onlineRetirement, { state: { ...offline, googleAccountId: "other-google-subject" } }),
    /offline authority does not match/u,
  );
  await assert.rejects(
    write(onlineRetirement, {
      state: {
        ...offline,
        offline: { ...offline.offline, clientId: "other.apps.googleusercontent.com" },
      },
    }),
    /offline replacement is invalid/u,
  );
  await assert.rejects(
    write(onlineRetirement, {
      state: { ...offline, credential: { ...offline.credential, expiresAt: 1 } },
    }),
    /offline write is no longer authorized/u,
  );

  const priorWitness = await readFile(authorityPath);
  const version = await write(onlineRetirement);
  assert.ok(version);
  assert.ok(!version.includes(refreshToken));
  assert.partialDeepStrictEqual(storedState(), { ...offline, version });
  await assert.rejects(
    fixture.store.read(slot),
    /^Error: Protected Gmail credential record is invalid\.$/u,
  );
  await assert.rejects(
    fixture.store.compareAndSet({ slot, expectedVersion: version, state: online, assertCurrent }),
    /^Error: Protected Gmail credential record is invalid\.$/u,
  );
  const witness = await readFile(authorityPath);
  assert.notDeepEqual(witness, priorWitness);
  for (const filename of [database, `${database}-wal`, authorityPath]) {
    assert.ok(!(await readFile(filename)).includes(Buffer.from(refreshToken)));
  }
  await unlink(authorityPath);
  await assert.rejects(write(version, { state: rotated }), /recovery authority/u);
  await writeFile(authorityPath, priorWitness, { mode: 0o600 });
  await assert.rejects(write(version, { state: rotated }), /write witness does not match/u);
  await writeFile(authorityPath, witness);

  let checks = 0;
  const abort = new AbortController();
  await assert.rejects(
    write(version, {
      state: rotated,
      signal: abort.signal,
      assertCurrent() {
        if (++checks === 3) {
          abort.abort(new Error(refreshToken));
        }
        return undefined;
      },
    }),
    /^Error: Protected owner Gmail offline write is no longer authorized\.$/u,
  );
  assert.deepEqual(await readFile(authorityPath), witness);
  assert.partialDeepStrictEqual(storedState(), { ...offline, version });
  const nextVersion = await write(version, { state: rotated });
  assert.ok(nextVersion && nextVersion !== version);
  assert.partialDeepStrictEqual(storedState(), { ...rotated, version: nextVersion });

  const releaseRotation = Promise.withResolvers<void>();
  const staleRotation = releaseRotation.promise.then(() => write(nextVersion));
  const retirement = {
    googleAccountId: owner.googleAccountId,
    credential: null,
    retiredGrantVersion: nextVersion,
  };
  const retiredVersion = await write(nextVersion, { state: retirement });
  assert.ok(retiredVersion);
  releaseRotation.resolve();
  assert.equal(await staleRotation, null);
  const retired = await fixture.store.read(slot);
  assert.deepEqual(retired, { ...retirement, version: retiredVersion });
  assert.equal(JSON.stringify(storedState()).includes("refresh"), false);

  const newVersion = await write(retiredVersion);
  assert.ok(newVersion);
  await fixture.stop();
  await fixture.start(binding);
  await assert.rejects(write(newVersion, { state: rotated }), /offline continuity is unavailable/u);
  await fixture.stop();
  await recoverProtectedGmailCredentials(stateDir, async () => {});
  await fixture.start(binding);
  await assert.rejects(write(null), /offline continuity is unavailable/u);

  await fixture.stop();
  await fixture.start();
  const admission = (await listProtectedAdmissions(stateDir)).find(
    ({ profileId }) => profileId === slot.profileId,
  );
  assert.ok(admission);
  await removeProtectedAdmission(
    stateDir,
    { id: admission.id, issuer, ownerSubject: "synthetic-operator" },
    assertCurrent,
    () => {},
    () => {},
  );
  assert.partialDeepStrictEqual(storedState(), {
    googleAccountId: owner.googleAccountId,
    credential: null,
    retiredGrantVersion: null,
  });
  assert.equal(JSON.stringify(storedState()).includes("refresh"), false);
});

test("the protected Gmail worker preserves encrypted grants across restart but not rollback", async (t) => {
  const fixture = await openTestGmailCredentialStore(t);
  const { home, stateDir, keyPath, database, authorityPath, issuer, add, stop } = fixture;
  let { store } = fixture;
  const assertCurrent = () => undefined;
  async function start() {
    await fixture.start();
    store = fixture.store;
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
  await assert.rejects(
    store.compareAndSet({
      slot: first,
      expectedVersion: version,
      state: { ...grant, googleAccountId: "different-google-subject" },
      assertCurrent,
    }),
    /credential replacement is invalid/u,
  );
  fixture.assertOwnerCurrent();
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
