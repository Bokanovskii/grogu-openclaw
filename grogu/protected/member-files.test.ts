import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { bindProtectedMemberFiles, openProtectedMemberFilesRoot } from "./member-files.js";

test("canonical member bytes are visible in only the workspace tree, never the journal tree", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "grogu-member-files-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const state = await root(stateDir);
  await state.mkdir("users", { private: true });
  const usersRoot = await root(path.join(state.rootReal, "users"));
  const workspaceRoot = await openProtectedMemberFilesRoot(state.rootReal);
  const profileId = "synthetic-profile";
  const authority = { profileId, maxBytes: 1024, assertCurrent() {} };
  const encryption = createStorageValueEncryption(Buffer.alloc(32, 7));
  t.after(() => encryption.dispose());
  const encrypted = await createAuthorizedUserFiles({ ...authority, usersRoot, encryption });
  const workspace = await createAuthorizedUserFiles({ ...authority, usersRoot: workspaceRoot });
  const files = bindProtectedMemberFiles(encrypted, workspace);
  t.after(() => files.dispose());

  const chat = "chats/00000000-0000-4000-8000-000000000001";
  const name = "attachment-00000000-0000-4000-8000-000000000002.bin";
  const attachment = `${chat}/web-fetch/${name}`;
  const journal = `${chat}/sdk-journal/session.json`;
  const bytes = Buffer.from([0, 255, 128, 10]);
  await files.create(attachment, bytes);
  await files.create(journal, "secret synthetic journal");
  assert.deepEqual(await files.read(attachment), bytes);
  assert.deepEqual(await files.list(`${chat}/web-fetch`), [name]);
  assert.equal(await files.readText(journal), "secret synthetic journal");
  const directory = authorizedUserFilesDirectory(profileId);
  assert.deepEqual(await readFile(path.join(workspaceRoot.rootReal, directory, chat, name)), bytes);
  await assert.rejects(workspace.stat(journal), { code: "not-found" });
  await assert.rejects(encrypted.stat(attachment), { code: "not-found" });

  await encrypted.create(attachment, "old ciphertext attachment");
  await files.removeFile(attachment);
  await assert.rejects(files.read(attachment), { code: "not-found" });
  assert.deepEqual(await files.list(`${chat}/web-fetch`), []);
});
