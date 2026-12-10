import path from "node:path";
import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { FsSafeError, root } from "../../src/infra/fs-safe.js";
import { isChatAttachmentFilename } from "./chat-files.js";

export const memberFilesDirectory = "member-files";

export async function openProtectedMemberFilesRoot(stateDir: string) {
  const state = await root(stateDir, { symlinks: "reject" });
  const directory = `${memberFilesDirectory}/members`;
  await state.mkdir(directory, { private: true, mutationSymlinks: "reject" });
  const expected = path.join(state.rootReal, directory);
  const opened = await root(expected, { symlinks: "reject", hardlinks: "reject" });
  if (opened.rootReal !== expected) {
    throw new FsSafeError("path-mismatch", "Member files root does not match its admitted path.");
  }
  return opened;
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
    create: (name, bytes) => file(name, (owner, key) => owner.create(key, bytes)),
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
