import type { AuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { type createStorageAdmission, storageEntryOverheadBytes } from "./capacity.js";
import { removeChatFilesDirectory } from "./chat-files.js";
import { removeProtectedChatFeedback } from "./feedback-store.js";
import type { ProtectedMemberArtifactsOwner } from "./member-artifacts.js";
import { runProtectedSharing } from "./sharing-store.js";

type ArtifactScope = Parameters<ProtectedMemberArtifactsOwner["retireChats"]>[0];

export async function retireProtectedChatAssets(options: {
  stateDir: string;
  authority: Pick<ArtifactScope, "profileId" | "assertCurrent" | "revalidate">;
  withFiles<T>(use: (files: AuthorizedUserFiles) => Promise<T>): Promise<T>;
  artifacts: Pick<ProtectedMemberArtifactsOwner, "retireChats">;
  storageLimit?: ArtifactScope["storageLimit"];
  accounting?: Pick<ReturnType<typeof createStorageAdmission>, "retiredStoredData">;
  chatIds: readonly string[];
  deletion?: {
    chats: readonly { id: string; version: string }[];
    retention: "retain" | "delete-exclusive";
    expectedPreviewVersion?: string;
  };
}) {
  const { stateDir, authority, withFiles, artifacts, accounting, chatIds, deletion } = options;
  const { profileId, assertCurrent, revalidate } = authority;
  const result = await withFiles((files) =>
    artifacts.retireChats(
      { ...authority, files, storageLimit: options.storageLimit },
      chatIds,
      deletion?.retention ?? "retain",
      deletion,
    ),
  );
  for (const chatId of chatIds) {
    await withFiles((files) => removeChatFilesDirectory(files, chatId));
    await revalidate();
    // Keep the chat entry discoverable until dependent cleanup succeeds.
    const feedback = await removeProtectedChatFeedback(
      stateDir,
      profileId,
      chatId,
      storageEntryOverheadBytes,
    );
    accounting?.retiredStoredData(feedback);
    const sharing = await runProtectedSharing(
      stateDir,
      "protectedSharing.delete",
      { ownerProfileId: profileId, chatId, storageOverheadBytes: storageEntryOverheadBytes },
      assertCurrent,
    );
    accounting?.retiredStoredData(sharing.map((entry) => ({ removed: entry })));
  }
  await revalidate();
  return result;
}
