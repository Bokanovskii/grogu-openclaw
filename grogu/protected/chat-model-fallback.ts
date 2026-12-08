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

export function canFallbackSparkyChat({
  reason,
  status,
}: {
  reason: string;
  status: number | null;
}) {
  return (
    status === 429 ||
    (status !== null && status >= 500) ||
    (status === null && (reason === "server_error" || reason === "overloaded"))
  );
}

type SparkyHealth = ProtectedChatModelFallbackStatus["sparkyHealth"];
const recentChatMs = 2 * 60_000;
const latestHealthMs = 3 * 60_000;

export function createSparkyHealth() {
  let status: SparkyHealth = "unknown";
  let lastChatAt = -Infinity;
  let lastHeartbeatAt = -Infinity;
  let lastObservedAt = -Infinity;
  let recovering = false;
  let revision = 0;
  const observe = (observation: SparkyHealth, now: number) => {
    if (observation !== "up") {
      status = observation;
      recovering = false;
    } else if (status !== "down" || recovering || now - lastObservedAt >= latestHealthMs) {
      status = "up";
      recovering = false;
    } else {
      recovering = true;
    }
    lastObservedAt = now;
  };
  return {
    status: () => (Date.now() - lastObservedAt >= latestHealthMs ? "unknown" : status),
    turn(observation: SparkyHealth, observedAt = Date.now()) {
      if (observedAt < lastObservedAt) {
        return;
      }
      revision++;
      lastChatAt = observedAt;
      observe(observation, observedAt);
    },
    async refresh(heartbeat: () => Promise<SparkyHealth | null>) {
      const now = Date.now();
      if (now - lastChatAt < recentChatMs || now - lastHeartbeatAt < recentChatMs) {
        return;
      }
      const started = revision;
      lastHeartbeatAt = now;
      const observation = await heartbeat();
      if (observation !== null && revision === started) {
        observe(observation, now);
      }
    },
  };
}
