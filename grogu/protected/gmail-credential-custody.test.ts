import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";

type Deps = Parameters<typeof createGmailCredentialCustody>[0];
type Store = Deps["store"];
type Snapshot = NonNullable<Awaited<ReturnType<Store["read"]>>>;
type Authority = Parameters<ReturnType<typeof createGmailCredentialCustody>["execute"]>[0];
const token = "synthetic-bearer-not-for-output";
const nextToken = "synthetic-next-bearer-not-for-output";
const request = {
  mode: "unattended",
  request: { tool: "search_threads", query: "sample" },
} as const;
const connection = {
  profileId: "member-a",
  connectionId: "connection-a",
  googleAccountId: "sub-a",
};
const authority: Authority = {
  connection,
  sessionHash: "session-a",
  signal: new AbortController().signal,
  assertCurrent: () => undefined,
};

function grant(accessToken = token) {
  return { accessToken, expiresAt: Date.now() + 60_000 };
}

function callback(credential = grant()) {
  return {
    owner: { profileId: connection.profileId, sessionHash: authority.sessionHash },
    signal: authority.signal,
    assertCurrent: authority.assertCurrent,
    credential,
    signInProof: { idToken: "synthetic-id-token", nonce: "synthetic-nonce" },
  };
}

function fixture(options: Partial<Omit<Deps, "store">> = {}) {
  const rows = new Map<string, Snapshot>();
  const refreshTokens: Array<string | null | undefined> = [];
  const key = ({ profileId, connectionId }: Parameters<Store["read"]>[0]) =>
    JSON.stringify([profileId, connectionId]);
  let version = 0;
  const store: Store = {
    read: async (slot) => rows.get(key(slot)),
    assertCurrent: (slot, expectedVersion) => {
      if ((rows.get(key(slot))?.version ?? null) !== expectedVersion) {
        throw new Error("Stale fixture version.");
      }
      return undefined;
    },
    assertGrantRetired: (slot, retiredGrantVersion) => {
      const current = rows.get(key(slot));
      if (current?.credential !== null || current.retiredGrantVersion !== retiredGrantVersion) {
        throw new Error("Grant is not the currently retired grant.");
      }
      return undefined;
    },
    async compareAndSet({ slot, expectedVersion, state, assertCurrent, refreshToken }) {
      if ((rows.get(key(slot))?.version ?? null) !== expectedVersion) {
        return null;
      }
      assertCurrent();
      refreshTokens.push(refreshToken);
      const committed = String(++version);
      rows.set(key(slot), { ...state, version: committed });
      return committed;
    },
  };
  const deps: Deps = {
    store,
    refresh: async () => null,
    verifyGoogleAccount: async () => connection.googleAccountId,
    revoke: async ({ assertCurrent }) => {
      assertCurrent();
    },
    execute: async ({ assertCurrent }) => {
      assertCurrent();
      return { kind: "search_page", threads: [] };
    },
    ...options,
  };
  return {
    store,
    refreshTokens,
    open: () => createGmailCredentialCustody(deps),
    seedExpired: () => {
      rows.set(key(connection), {
        version: String(++version),
        googleAccountId: connection.googleAccountId,
        credential: { accessToken: token, expiresAt: 1 },
      });
    },
  };
}

test("only the admitted member, session and verified Google account can use a grant", async () => {
  let verifiedAccount = "another-google-subject";
  let calls = 0;
  const custody = fixture({
    verifyGoogleAccount: async () => verifiedAccount,
    execute: async ({ accessToken, assertCurrent }) => {
      assertCurrent();
      assert.ok(accessToken === token);
      calls++;
      return { kind: "search_page", threads: [] };
    },
  }).open();
  const accept = await custody.prepareSignIn(authority);
  for (const owner of [
    { ...callback().owner, profileId: "member-b" },
    { ...callback().owner, sessionHash: "session-b" },
  ]) {
    await assert.rejects(accept({ ...callback(), owner }), /does not match the admitted session/);
  }
  await assert.rejects(accept(callback()), /does not match the admitted account/);
  verifiedAccount = connection.googleAccountId;
  await accept(callback());
  assert.deepEqual(
    await custody.execute(
      { ...authority, connection: { ...connection, profileId: "member-b" } },
      request,
    ),
    { kind: "disconnected" },
  );
  await assert.rejects(
    custody.execute(
      { ...authority, connection: { ...connection, googleAccountId: "sub-b" } },
      request,
    ),
    /does not match the admitted account/,
  );
  const outcome = await custody.execute(authority, request);
  assert.deepEqual(outcome, { kind: "completed", result: { kind: "search_page", threads: [] } });
  assert.equal(calls, 1);
});

test("expired grants require reauthorization unless the bound refresh succeeds", async () => {
  let refreshAvailable = false;
  const f = fixture({
    refresh: async ({ connection: bound, version, assertCurrent }) => {
      assertCurrent();
      assert.deepEqual(bound, connection);
      assert.equal(version, (await f.store.read(connection))?.version);
      return refreshAvailable
        ? { credential: grant(nextToken), refreshToken: "synthetic-rotated-refresh" }
        : null;
    },
    execute: async ({ accessToken }) => {
      assert.ok(accessToken === nextToken);
      return { kind: "search_page", threads: [] };
    },
  });
  f.seedExpired();
  assert.deepEqual(await f.open().execute(authority, request), {
    kind: "reauthorization-required",
  });
  refreshAvailable = true;
  assert.equal((await f.open().execute(authority, request)).kind, "completed");
  assert.deepEqual(f.refreshTokens, ["synthetic-rotated-refresh"]);
  assert.deepEqual(Object.keys((await f.store.read(connection))?.credential ?? {}).toSorted(), [
    "accessToken",
    "expiresAt",
  ]);
  refreshAvailable = false;
  assert.equal((await f.open().execute(authority, request)).kind, "completed");
});

test("delegated access grants carry only a renewed access token", async () => {
  let refreshAvailable = false;
  const f = fixture({
    refresh: async () =>
      refreshAvailable
        ? { credential: grant(nextToken), refreshToken: "synthetic-rotated-refresh" }
        : null,
  });
  assert.equal(await f.open().readAccessGrant(authority), undefined);
  f.seedExpired();
  assert.equal(await f.open().readAccessGrant(authority), undefined);
  refreshAvailable = true;
  const delegated = await f.open().readAccessGrant(authority);
  assert.deepEqual(Object.keys(delegated ?? {}).toSorted(), ["accessToken", "expiresAt"]);
  assert.ok(delegated?.accessToken === nextToken);
  assert.ok(Object.isFrozen(delegated));
  assert.deepEqual(f.refreshTokens, ["synthetic-rotated-refresh"]);
});

test("disconnect fences a late callback even when the slot had no credential", async () => {
  const verified = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<string>();
  const f = fixture({
    verifyGoogleAccount: async () => {
      verified.resolve();
      return await resume.promise;
    },
  });
  const accept = await f.open().prepareSignIn(authority);
  const pending = accept(callback());
  await verified.promise;
  await f.open().disconnect(authority);
  resume.resolve(connection.googleAccountId);
  await assert.rejects(pending, /no longer authorized/);
  assert.deepEqual(await f.open().execute(authority, request), { kind: "disconnected" });
});

test("disconnect fences a late refresh", async () => {
  const refreshing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<ReturnType<typeof grant>>();
  const f = fixture({
    refresh: async () => {
      refreshing.resolve();
      return { credential: await resume.promise };
    },
  });
  f.seedExpired();
  const pending = f.open().execute(authority, request);
  await refreshing.promise;
  assert.deepEqual(await f.open().disconnect(authority), {
    kind: "disconnected",
    providerRevocation: "confirmed",
  });
  resume.resolve(grant(nextToken));
  await assert.rejects(pending, /connection changed/i);
  assert.deepEqual(await f.open().execute(authority, request), { kind: "disconnected" });
});

test("repeat disconnect fences a pending sign-in without canceling the first revocation", async () => {
  const revoking = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const custody = fixture({
    revoke: async ({ assertCurrent }) => {
      revoking.resolve();
      await resume.promise;
      assertCurrent();
    },
  }).open();
  await (
    await custody.prepareSignIn(authority)
  )(callback());
  const first = custody.disconnect(authority);
  await revoking.promise;
  const reconnect = await custody.prepareSignIn(authority);
  assert.deepEqual(await custody.disconnect(authority), {
    kind: "disconnected",
    providerRevocation: "not-attempted",
  });
  resume.resolve();
  assert.deepEqual(await first, { kind: "disconnected", providerRevocation: "confirmed" });
  await assert.rejects(reconnect(callback()), /no longer authorized/);
});

test("disconnect invalidates an already admitted adapter operation before its next request", async () => {
  const executing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let sentAfterDisconnect = false;
  const custody = fixture({
    execute: async ({ assertCurrent }) => {
      executing.resolve();
      await resume.promise;
      assertCurrent();
      sentAfterDisconnect = true;
      return { kind: "search_page", threads: [] };
    },
  }).open();
  await (
    await custody.prepareSignIn(authority)
  )(callback());
  const pending = custody.execute(authority, request);
  await executing.promise;
  await custody.disconnect(authority);
  resume.resolve();
  await assert.rejects(pending, /Gmail read could not finish/);
  assert.equal(sentAfterDisconnect, false);
});

test("write authority is checked again after asynchronous writer admission", async () => {
  const f = fixture();
  const comparing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const compareAndSet = f.store.compareAndSet;
  f.store.compareAndSet = async (input) => {
    comparing.resolve();
    await resume.promise;
    return await compareAndSet(input);
  };
  const controller = new AbortController();
  const accept = await f.open().prepareSignIn({ ...authority, signal: controller.signal });
  const pending = accept(callback());
  await comparing.promise;
  controller.abort();
  resume.resolve();
  await assert.rejects(pending, /could not be updated/);
  assert.deepEqual(await f.open().execute(authority, request), { kind: "disconnected" });
});

test("storage, adapter and revoke failures do not expose credentials or fake success", async () => {
  const failure = () => new Error(token, { cause: { accessToken: nextToken } });
  let revoked = false;
  const f = fixture({
    execute: async () => {
      throw failure();
    },
    revoke: async () => {
      revoked = true;
      throw failure();
    },
  });
  const custody = f.open();
  const accept = await custody.prepareSignIn(authority);
  await accept(callback());
  const sanitized = (message: string) => (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, message);
    assert.equal(JSON.stringify(error), "{}");
    assert.ok(!inspect(error).includes(token) && !inspect(error).includes(nextToken));
    return true;
  };
  await assert.rejects(
    custody.execute(authority, request),
    sanitized("Gmail read could not finish."),
  );
  const compareAndSet = f.store.compareAndSet;
  f.store.compareAndSet = async () => {
    throw failure();
  };
  await assert.rejects(
    custody.disconnect(authority),
    sanitized("Gmail credential storage could not be updated."),
  );
  assert.equal(revoked, false);
  f.store.compareAndSet = compareAndSet;
  assert.deepEqual(await custody.disconnect(authority), {
    kind: "disconnected",
    providerRevocation: "unconfirmed",
  });
  assert.equal(revoked, true);
  assert.deepEqual(await f.open().execute(authority, request), { kind: "disconnected" });
});
