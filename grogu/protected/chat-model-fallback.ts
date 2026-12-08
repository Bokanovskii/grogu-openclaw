import { ProtectedChatModelFallbackSettingsSchema } from "@openclaw/gateway-protocol/protected";
import type { ProtectedChatModelFallbackStatus } from "@openclaw/gateway-protocol/protected";
import { Value } from "typebox/value";

export const chatModelFallbackPreference = "grogu.protected.chat-model-fallback";
export const defaultChatModelFallback = {
  enabled: true,
  replacementModel: { provider: "github-copilot", id: "gpt-6-luna" },
} satisfies Omit<ProtectedChatModelFallbackStatus, "sparkyHealth">;

export function isChatModelFallbackSettings(
  value: unknown,
): value is Omit<ProtectedChatModelFallbackStatus, "sparkyHealth"> {
  return (
    Value.Check(ProtectedChatModelFallbackSettingsSchema, value) &&
    (!value.enabled || value.replacementModel !== null)
  );
}

export function isSparkyOutage(failure: { reason: string; status: number | null }) {
  return failure.status === null
    ? failure.reason === "server_error" || failure.reason === "overloaded"
    : failure.status >= 500;
}

export function canFallbackSparkyChat(failure: Parameters<typeof isSparkyOutage>[0]) {
  return failure.status === 429 || isSparkyOutage(failure);
}

export function createSparkyHealth() {
  let status: ProtectedChatModelFallbackStatus["sparkyHealth"] = "unknown";
  let previous: boolean | null = null;
  let revision = 0;
  const observe = (available: boolean | null) => {
    if (available !== null && available === previous) {
      status = available ? "up" : "down";
    }
    previous = available;
  };
  return {
    status: () => status,
    turn(available: boolean) {
      revision++;
      if (!available) {
        status = "down";
      }
      observe(available);
    },
    async refresh(probe: () => Promise<number>) {
      const started = revision;
      const response = await probe();
      if (revision === started) {
        observe(response >= 200 && response < 300 ? true : response >= 500 ? false : null);
      }
    },
  };
}
