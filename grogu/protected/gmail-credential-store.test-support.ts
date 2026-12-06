import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { addProtectedSubject, bindProtectedProfile } from "./admission-store.js";
import { recoverProtectedGmailCredentials } from "./gmail-credential-recovery.js";
import { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

export async function openTestGmailCredentialStore(t: Pick<TestContext, "after">) {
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
  const issuer = "https://synthetic.example";
  let owner: Awaited<ReturnType<typeof acquireProtectedStateOwner>>;
  let store: ReturnType<typeof createProtectedGmailCredentialStore>;
  async function stop() {
    store?.close();
    await closeOpenClawStateDatabaseByPathAsync(database);
    owner?.release();
    owner = undefined;
  }
  t.after(async () => {
    try {
      await stop();
    } finally {
      for (const [key, previous] of saved) {
        if (previous === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous;
        }
      }
      dirs.cleanup();
    }
  });
  async function start(offline?: Parameters<typeof createProtectedGmailCredentialStore>[2]) {
    owner = await acquireProtectedStateOwner(stateDir);
    assert.ok(owner);
    await prepareProtectedSharedState(stateDir, owner.assertCurrent);
    store = createProtectedGmailCredentialStore(stateDir, owner.assertCurrent, offline);
  }
  owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  await prepareProtectedSharedState(stateDir, owner.assertCurrent);
  owner.release();
  owner = undefined;
  await recoverProtectedGmailCredentials(stateDir, async () => {});
  owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  store = createProtectedGmailCredentialStore(stateDir, owner.assertCurrent);

  return {
    home,
    stateDir,
    keyPath,
    database,
    authorityPath,
    issuer,
    get store() {
      return store;
    },
    assertOwnerCurrent() {
      assert.ok(owner);
      owner.assertCurrent();
    },
    async add(subject: string) {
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
    },
    stop,
    start,
  };
}
