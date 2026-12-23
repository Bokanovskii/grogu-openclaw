import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { FsSafeError, root, type Root } from "../../src/infra/fs-safe.js";
import { isChatAttachmentFilename } from "./chat-files.js";
import type { NativeChatWorkspace } from "./member-worker-contract.js";

export const memberFilesDirectory = "member-files";

type SharePermissions = { gid: number; directoryMode: number; fileMode: number };

function sharePermissions(mode: number, gid: number): SharePermissions | undefined {
  const permissions = mode & 0o7777;
  if (permissions === 0o700) {
    return undefined;
  }
  if (permissions !== 0o750 && permissions !== 0o755) {
    throw new FsSafeError("path-mismatch", "The member files share has invalid permissions.");
  }
  return { gid, directoryMode: permissions, fileMode: permissions === 0o750 ? 0o640 : 0o644 };
}

export async function protectedMemberFilesShare(users: Root) {
  const tree = await fs.lstat(path.dirname(users.rootReal));
  if (!tree.isDirectory() || tree.uid !== process.getuid?.()) {
    throw new FsSafeError("path-mismatch", "The member files share is not an owned directory.");
  }
  return sharePermissions(tree.mode, tree.gid);
}

async function ensureWorkspaceDirectory(
  owner: Root,
  name: string,
  assertCurrent: (() => void) | undefined,
  share?: SharePermissions,
) {
  try {
    await owner.mkdir(name, {
      private: true,
      mutationSymlinks: "reject",
      assertBeforeMutation: assertCurrent,
    });
  } catch (error) {
    // Private creation still owns new entries. Only the provisioned share may reopen a
    // directory that has already been granted its read-only worker mode.
    if (!(share && error instanceof FsSafeError && error.code === "insecure-permissions")) {
      throw error;
    }
    const existing = await owner.stat(name);
    if (
      !existing.isDirectory ||
      existing.isSymbolicLink ||
      existing.uid !== process.getuid?.() ||
      existing.gid !== share.gid ||
      (existing.mode & 0o7777) !== share.directoryMode
    ) {
      throw error;
    }
    assertCurrent?.();
  }
}

async function admitSharePath(
  owner: Root,
  relativePath: string,
  share: SharePermissions,
  assertCurrent: () => void,
  directory: boolean,
) {
  const admitted = await owner.stat(relativePath);
  if (admitted.isSymbolicLink || (directory ? !admitted.isDirectory : !admitted.isFile)) {
    throw new FsSafeError("path-alias", "Invalid member files share entry.");
  }
  const fd = await fs.open(
    path.join(owner.rootReal, relativePath),
    constants.O_RDONLY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK |
      (directory ? constants.O_DIRECTORY : 0),
  );
  try {
    const info = await fd.stat();
    const wanted = directory ? share.directoryMode : share.fileMode;
    if (
      info.dev !== admitted.dev ||
      info.ino !== admitted.ino ||
      info.gid !== share.gid ||
      (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
    ) {
      throw new FsSafeError("path-mismatch", "Member files share entry changed during admission.");
    }
    if ((info.mode & 0o7777) !== wanted) {
      assertCurrent();
      await fd.chmod(wanted);
    }
  } finally {
    await fd.close();
  }
}

export async function prepareProtectedChatWorkspace(
  users: Root,
  share: SharePermissions,
  profileId: string,
  chatId: string,
  assertCurrent: () => void,
): Promise<NativeChatWorkspace> {
  const profileDirectory = authorizedUserFilesDirectory(profileId);
  const scopedChat = `chats/${chatId}`;
  if (!chat.test(scopedChat)) {
    throw new FsSafeError("invalid-path", "Invalid chat workspace identity.");
  }
  await ensureWorkspaceDirectory(users, `${profileDirectory}/${scopedChat}`, assertCurrent, share);
  for (const dir of [
    profileDirectory,
    `${profileDirectory}/chats`,
    `${profileDirectory}/${scopedChat}`,
  ]) {
    await admitSharePath(users, dir, share, assertCurrent, true);
  }
  return { profileDirectory, chatId };
}

export async function openProtectedMemberFilesRoot(stateDir: string) {
  const state = await root(stateDir, { symlinks: "reject" });
  const directory = `${memberFilesDirectory}/members`;
  const share = await unlessMissing(() => state.stat(memberFilesDirectory));
  if (share && (!share.isDirectory || share.isSymbolicLink || share.uid !== process.getuid?.())) {
    throw new FsSafeError("path-mismatch", "The member files share is not an owned directory.");
  }
  await ensureWorkspaceDirectory(
    state,
    directory,
    undefined,
    share && sharePermissions(share.mode, share.gid),
  );
  const expected = path.join(state.rootReal, directory);
  const opened = await root(expected, { symlinks: "reject", hardlinks: "reject" });
  if (opened.rootReal !== expected) {
    throw new FsSafeError("path-mismatch", "Member files root does not match its admitted path.");
  }
  return opened;
}

export function createProtectedMemberWorkspaceFiles(
  options: Omit<Parameters<typeof createAuthorizedUserFiles>[0], "usersRoot" | "encryption"> & {
    usersRoot: Root;
    share?: SharePermissions;
  },
) {
  const { usersRoot, share, ...authority } = options;
  return createAuthorizedUserFiles({
    ...authority,
    usersRoot: {
      rootReal: usersRoot.rootReal,
      stat: usersRoot.stat.bind(usersRoot),
      mkdir: (name, settings) =>
        ensureWorkspaceDirectory(usersRoot, name, settings?.assertBeforeMutation, share),
    },
  });
}

const chat = /^chats\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const attachment = /^(chats\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/web-fetch\/([^/]+)$/u;
const artifactRoot = /^artifacts\/artifact-[a-f0-9-]{36}$/u;
const retainedAttachment = /^artifacts\/artifact-[a-f0-9-]{36}\/workspace$/u;

export function retainedMemberAttachmentPath(artifactId: string) {
  const location = `artifacts/${artifactId}/workspace`;
  if (!retainedAttachment.test(location)) {
    throw new FsSafeError("invalid-path", "Invalid retained attachment identity.");
  }
  return location;
}

function workspacePath(name: string) {
  if (
    name === "first-turn-files" ||
    name.startsWith("first-turn-files/") ||
    retainedAttachment.test(name)
  ) {
    return name;
  }
  const match = attachment.exec(name);
  return match && isChatAttachmentFilename(match[2]!) ? `${match[1]}/${match[2]}` : undefined;
}

async function unlessMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof FsSafeError && error.code === "not-found")) {
      throw error;
    }
    return undefined;
  }
}

/** Attachment paths are logical names; only their canonical payloads are in the workspace tree. */
export function bindProtectedMemberFiles(
  encrypted: AuthorizedUserFiles,
  workspace: AuthorizedUserFiles,
  shared?: { users: Root; permissions: SharePermissions; profileDirectory: string },
): AuthorizedUserFiles {
  const file = <T>(name: string, use: (owner: AuthorizedUserFiles, path: string) => Promise<T>) => {
    const mapped = workspacePath(name);
    return mapped ? use(workspace, mapped) : use(encrypted, name);
  };
  return {
    ...encrypted,
    read: (name) => file(name, (owner, key) => owner.read(key)),
    readText: (name) => file(name, (owner, key) => owner.readText(key)),
    stat: async (name) => {
      if (chat.test(name)) {
        return (await unlessMissing(() => workspace.stat(name))) ?? encrypted.stat(name);
      }
      return file(name, (owner, key) => owner.stat(key));
    },
    async list(name) {
      if (name?.endsWith("/web-fetch") && chat.test(name.slice(0, -10))) {
        const [working, inputs] = await Promise.all([
          unlessMissing(() => encrypted.list(name)),
          unlessMissing(() => workspace.list(name.slice(0, -10))),
        ]);
        if (working || inputs) {
          return [
            ...(working ?? []).filter((entry) => !isChatAttachmentFilename(entry)),
            ...(inputs ?? []).filter(isChatAttachmentFilename),
          ];
        }
      }
      return file(name ?? "", (owner, key) => owner.list(key));
    },
    mkdir: (name) => file(name, (owner, key) => owner.mkdir(key)),
    async create(name, bytes, options) {
      const mapped = workspacePath(name);
      if (!mapped) {
        return encrypted.create(name, bytes, options);
      }
      if (!shared || !attachment.test(name)) {
        return workspace.create(mapped, bytes, options);
      }
      await workspace.create(mapped, bytes, options);
      try {
        await admitSharePath(
          shared.users,
          `${shared.profileDirectory}/${mapped}`,
          shared.permissions,
          workspace.assertCurrent,
          false,
        );
      } catch (error) {
        await workspace.removeFile(mapped);
        throw error;
      }
    },
    write: (name, bytes) => file(name, (owner, key) => owner.write(key, bytes)),
    async move(from, to) {
      const source = workspacePath(from);
      const target = workspacePath(to);
      if (source && target && attachment.test(from) && retainedAttachment.test(to)) {
        await workspace.mkdir(path.posix.dirname(target));
        return await workspace.move(source, target);
      }
      if (source || target) {
        throw new FsSafeError("invalid-path", "Workspace file ownership does not support moves.");
      }
      await encrypted.move(from, to);
    },
    async remove(name) {
      if (chat.test(name) || artifactRoot.test(name)) {
        await unlessMissing(() => workspace.remove(name));
        await unlessMissing(() => encrypted.remove(name));
        return;
      }
      await file(name, (owner, key) => owner.remove(key));
    },
    removeFile: (name) => file(name, (owner, key) => owner.removeFile(key)),
    removeEmptyDirectory: (name) => file(name, (owner, key) => owner.removeEmptyDirectory(key)),
    dispose() {
      workspace.dispose();
      encrypted.dispose();
    },
  };
}
