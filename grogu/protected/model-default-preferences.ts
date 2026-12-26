import {
  isProtectedSharedChatDefault,
  type ProtectedSharedChatDefault,
  type ProtectedSharedChatModel,
} from "../../packages/gateway-protocol/src/protected-model-defaults.js";

export const chatModelDefaultPreference = "grogu.protected.model-default.chat";
export const automationModelDefaultPreference = "grogu.protected.model-default.automation";
export const sharedChatModelDefaultPreference = "grogu.protected.model-default.shared-chat";
export const memberSharedChatDefaultPreference = "grogu.protected.model-default.member-shared-chat";

type SharedChatCapabilities = Pick<ProtectedSharedChatModel, "thinking" | "contextSizes">;

export function sharedChatCapabilities({
  thinking,
  contextSizes,
}: SharedChatCapabilities): SharedChatCapabilities {
  return {
    ...(thinking && {
      thinking: thinking.levels.includes("medium") ? { ...thinking, default: "medium" } : thinking,
    }),
    ...(contextSizes && {
      contextSizes: { ...contextSizes, default: Math.min(...contextSizes.options) },
    }),
  };
}

export function memberSharedChatChoices(
  saved: unknown,
  model: SharedChatCapabilities | null,
): ProtectedSharedChatDefault | null {
  if (!model || !isProtectedSharedChatDefault(saved)) {
    return null;
  }
  const thinking =
    saved.thinking !== undefined && model.thinking?.levels.includes(saved.thinking)
      ? saved.thinking
      : undefined;
  const contextSize =
    saved.contextSize !== undefined && model.contextSizes?.options.includes(saved.contextSize)
      ? saved.contextSize
      : undefined;
  return thinking === undefined && contextSize === undefined
    ? null
    : {
        ...(thinking !== undefined && { thinking }),
        ...(contextSize !== undefined && { contextSize }),
      };
}
