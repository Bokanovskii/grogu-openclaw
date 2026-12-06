import type { ProtectedAdmissionIdentity } from "../../src/state/protected-admission-current.js";
import { isExactProtectedMainChat, isExactProtectedOrdinaryChat } from "./chats.js";
import type { ProtectedTurn } from "./turns.js";

export type ExistingOrdinaryConnectorChat = Readonly<{
  chatId: string;
  lifecycleRevision: string;
}>;

export type LocalMainConnectorHost = Readonly<{
  owner: ProtectedAdmissionIdentity;
  model: string;
  ordinary?: ExistingOrdinaryConnectorChat & Readonly<{ sessionHash: string }>;
}>;

export const PRIVATE_CONNECTOR_COPILOT_MODEL = "gpt-6-luna";

export function matchesPrivateConnectorChat(
  entry: NonNullable<ProtectedTurn["sessionEntry"]>,
  profileId: string,
  ordinary: ExistingOrdinaryConnectorChat | undefined,
) {
  return ordinary
    ? isExactProtectedOrdinaryChat(entry, profileId, ordinary.chatId, ordinary.lifecycleRevision)
    : isExactProtectedMainChat(entry, profileId);
}
