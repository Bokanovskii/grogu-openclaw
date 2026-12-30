import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";

export function chatFilesDirectory(chatId: string) {
  return `chats/${chatId}`;
}

export function chatSdkJournalDirectory(chatId: string) {
  return `${chatFilesDirectory(chatId)}/sdk-journal`;
}

type JournalRemovalFiles = Pick<AuthorizedUserFiles, "list" | "remove" | "removeFile">;

export async function removeChatSdkJournalGeneration(
  files: JournalRemovalFiles,
  directory: string,
) {
  try {
    await files.remove(directory);
    return;
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "not-found") {
      return;
    }
    if (!(error instanceof FsSafeError && error.code === "too-large")) {
      throw error;
    }
  }
  for (const name of ["events.jsonl", "workspace.yaml", "pages"]) {
    const chunkDirectory = `${directory}/${name}`;
    try {
      for (const chunk of await files.list(chunkDirectory)) {
        await files.removeFile(`${chunkDirectory}/${chunk}`);
      }
    } catch (error) {
      if (!(error instanceof FsSafeError && error.code === "not-found")) {
        throw error;
      }
    }
  }
  await files.remove(directory);
}

export async function removeChatFilesDirectory(files: AuthorizedUserFiles, chatId: string) {
  const journal = chatSdkJournalDirectory(chatId);
  let generations: string[];
  try {
    generations = await files.list(journal);
  } catch (error) {
    if (!(error instanceof FsSafeError && error.code === "not-found")) {
      throw error;
    }
    generations = [];
  }
  for (const generation of generations) {
    await removeChatSdkJournalGeneration(files, `${journal}/${generation}`);
  }
  try {
    await files.remove(chatFilesDirectory(chatId));
  } catch (error) {
    if (!(error instanceof FsSafeError && error.code === "not-found")) {
      throw error;
    }
  }
}

export function chatWidgetsDirectory(chatId: string) {
  return `${chatFilesDirectory(chatId)}/widgets`;
}

export function chatArtifactsDirectory(chatId: string) {
  return `${chatFilesDirectory(chatId)}/web-fetch`;
}

const chatAttachmentFilename =
  /^attachment-[a-f0-9-]{36}\.(?:(png|jpg|webp|gif|heic|heif)|txt|md|csv|json|bin)$/u;

export function isChatAttachmentFilename(name: string) {
  return chatAttachmentFilename.test(name);
}

export function isChatImageAttachmentFilename(name: string) {
  return chatAttachmentFilename.exec(name)?.[1] !== undefined;
}

export function chatGeneratedArtifactsDirectory(chatId: string) {
  return `${chatFilesDirectory(chatId)}/artifacts`;
}

export function restrictChatFiles(
  files: AuthorizedUserFiles,
  allowedChatIds: ReadonlySet<string>,
): AuthorizedUserFiles {
  const check = (name: string) => {
    const [root, chatId] = name.split("/");
    if (root !== "chats" || !chatId || !allowedChatIds.has(chatId)) {
      throw new FsSafeError("invalid-path", "Files from other chats are unavailable.");
    }
    return name;
  };
  return mapChatFilePaths(files, check);
}

export const protectedChatSearchSnapshot = ".chat-search.sqlite";

/** Fetched working content stays chat-owned; only requested deliverables enter the library. */
export function chatWorkingFiles(files: AuthorizedUserFiles): AuthorizedUserFiles {
  const working = mapChatFilePaths(files, (name) => {
    const [root, , directory] = name.toLowerCase().split("/");
    if (root === protectedChatSearchSnapshot) {
      throw new FsSafeError("invalid-path", "Chat search is not a working file.");
    }
    if (root === "chats" && directory === "sdk-journal") {
      throw new FsSafeError("invalid-path", "SDK journals are not working files.");
    }
    return name.replace(/^(chats\/[^/]+)\/web-fetch(?=\/|$)/u, "$1/working/web-fetch");
  });
  return {
    ...working,
    async list(name = "") {
      const children = await working.list(name);
      if (!name) {
        return children.filter((child) => child.toLowerCase() !== protectedChatSearchSnapshot);
      }
      return /^chats\/[^/]+$/iu.test(name)
        ? children.filter((child) => child.toLowerCase() !== "sdk-journal")
        : children;
    },
  };
}

function mapChatFilePaths(
  files: AuthorizedUserFiles,
  check: (name: string) => string,
): AuthorizedUserFiles {
  return {
    assertCurrent: files.assertCurrent,
    read: (name) => files.read(check(name)),
    readText: (name) => files.readText(check(name)),
    list: (name = "") => files.list(check(name)),
    stat: (name) => files.stat(check(name)),
    storedSize: files.storedSize,
    mkdir: (name) => files.mkdir(check(name)),
    create: (name, data, options) => files.create(check(name), data, options),
    sync: (names) => files.sync(names.map(check)),
    write: (name, data) => files.write(check(name), data),
    move: (from, to) => files.move(check(from), check(to)),
    remove: (name) => files.remove(check(name)),
    removeFile: (name) => files.removeFile(check(name)),
    removeEmptyDirectory: (name) => files.removeEmptyDirectory(check(name)),
    dispose: () => {},
  };
}
