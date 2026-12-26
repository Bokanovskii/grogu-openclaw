import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProtectedAutomationStartRequest } from "../../packages/gateway-protocol/src/protected-conversations.js";
import type { ProtectedAutomationRecord } from "../../packages/gateway-protocol/src/protected.js";
import { createManagedResearchOwner } from "./managed-research.js";

void test("managed Research starts paced and retries a deferred cadence update", async () => {
  type Stored = Pick<
    ProtectedAutomationRecord,
    "version" | "enabled" | "schedule" | "pacing" | "contextAccess"
  >;
  let stored: Stored | undefined;
  let started: ProtectedAutomationStartRequest | undefined;
  let busy = true;
  const updates: string[] = [];
  const owner = createManagedResearchOwner({
    read: async () => stored,
    readRequest: async () => undefined,
    async start(_profileId, request) {
      started = request;
      stored = {
        version: "1",
        enabled: true,
        schedule: request.draft.schedule,
        contextAccess: "isolated",
      };
    },
    async updateDefinition(_profileId, _id, version, patch) {
      updates.push(version);
      if (!busy) {
        stored = { ...stored!, ...patch, version: String(Number(version) + 1) };
      }
    },
    defaults: async () => ({
      agentId: "main",
      model: { provider: "sparky", id: "synthetic" },
      thinking: "medium",
    }),
  });

  // The draft is created paced; a legacy fixed record (simulated by start) needs one update.
  const first = await owner.reconcile("profile");
  assert.deepEqual(
    [started?.draft.schedule, started?.draft.pacing],
    [
      { kind: "every", everyMs: 1_200_000 },
      { minMs: 60_000, maxMs: 1_200_000 },
    ],
  );
  assert.equal(first.version, "1");
  assert.equal(started?.draft.contextAccess, "member");
  assert.match(
    started.draft.instructions,
    /For a booking, registration, or purchase, search the member's Gmail before the web and verify the confirmation against the topic's subject, event, and dates\./u,
  );
  busy = false;
  const second = await owner.reconcile("profile");
  assert.deepEqual([second.version, second.enabled], ["2", true]);
  assert.equal(stored?.contextAccess, "member");
  assert.deepEqual(await owner.reconcile("profile"), second);
  assert.deepEqual(updates, ["1", "1"]);
});
