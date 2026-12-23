import {
  authorizedUserFilesDirectory,
  forEachAuthorizedUserFiles,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import { chatFilesDirectory, removeChatFilesDirectory } from "./chat-files.js";
import { legacyFirstTurnChatId, type ProtectedChats } from "./chats.js";

const stagingRoot = "first-turn-files";
const chatMarker = (id: string) => `chat-${id}`;

function isMissing(error: unknown) {
  return error instanceof FsSafeError && error.code === "not-found";
}

// An empty directory records only the lifetime of the upload. Attachment bytes are never copied.
export async function beginFirstTurnFiles(files: AuthorizedUserFiles, id: string) {
  try {
    await files.stat(chatFilesDirectory(id));
    throw new Error("Cannot adopt an existing file directory for a new chat.");
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }
  await files.mkdir(`${stagingRoot}/${chatMarker(id)}`);
}

export async function settleFirstTurnFiles(
  files: AuthorizedUserFiles,
  id: string,
  saved: boolean,
  markerName = chatMarker(id),
) {
  const marker = `${stagingRoot}/${markerName}`;
  try {
    if ((await files.list(marker)).length !== 0) {
      throw new Error("Unexpected data in a first-turn upload marker.");
    }
  } catch (error) {
    if (isMissing(error)) {
      return;
    }
    throw error;
  }
  if (!saved) {
    await removeChatFilesDirectory(files, id);
  }
  await files.removeEmptyDirectory(marker);
}

/** Before the listener opens, settle only interrupted first sends, never unrelated chat directories. */
export async function recoverFirstTurnFiles(
  options: Parameters<typeof forEachAuthorizedUserFiles>[0],
  chats: Pick<ProtectedChats, "capacityEntries">,
) {
  let saved: Set<string> | undefined;
  await forEachAuthorizedUserFiles(options, async (files, directory) => {
    let requests: string[];
    try {
      requests = await files.list(stagingRoot);
    } catch (error) {
      if (isMissing(error)) {
        return;
      }
      throw error;
    }
    for (const marker of requests) {
      const id =
        /^chat-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.exec(marker)?.[1] ??
        // Remove after the first reserved-ID release.
        legacyFirstTurnChatId(directory, marker);
      saved ??= new Set(
        (await chats.capacityEntries()).map(
          (entry) => `${authorizedUserFilesDirectory(entry.profileId)}/${entry.id}`,
        ),
      );
      options.assertCurrent();
      await settleFirstTurnFiles(files, id, saved.has(`${directory}/${id}`), marker);
    }
  });
}
