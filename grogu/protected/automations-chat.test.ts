import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProtectedModel } from "../../packages/gateway-protocol/src/protected.js";
import { createProtectedAutomationsChatBindings } from "./automations-chat.js";
import {
  automationToolNames,
  isAutomationsChatUpdateParameters,
} from "./automations-chat/contract.js";
import type { StoredAutomationRecord } from "./automations-store.js";
import { createProtectedAutomationCatalog } from "./automations.js";
import { ProtectedError } from "./errors.js";

const model: ProtectedModel = {
  provider: "sparky",
  id: "synthetic-sparky",
  label: "Synthetic Sparky",
  thinking: { levels: ["low"], default: "low" },
};
const catalog = createProtectedAutomationCatalog({
  agents: { defaultAgentId: "grogu", agents: [] },
  models: [model],
})!;
const authority = { profileId: "synthetic-profile", assertCurrent() {} };
const automation = { id: "synthetic-automation", version: "4" } as StoredAutomationRecord;
const request = {
  automationId: "11111111-1111-4111-8111-111111111111",
  expectedVersion: "3",
  patch: {
    schedule: { kind: "cron" as const, expr: "0 9,13,17 * * *", tz: "America/Los_Angeles" },
  },
};
const bindings = (
  savePatch?: Parameters<typeof createProtectedAutomationsChatBindings>[0]["savePatch"],
) =>
  createProtectedAutomationsChatBindings({
    stateDir: "/synthetic-state",
    catalog,
    authority,
    revalidate: async () => {},
    present: (record) => ({ ...record, presented: true }) as never,
    ...(savePatch ? { savePatch } : {}),
  });

void test("automations_update is offered only when the chat may apply edits", () => {
  assert.equal(automationToolNames({ chat: bindings() }).includes("automations_update"), false);
  const editable = bindings(async () => ({ status: "not_found" }));
  assert.equal(automationToolNames({ chat: editable }).includes("automations_update"), true);
});

void test("automations_update reports only the shared owner's committed edit as applied", async () => {
  const sent: unknown[] = [];
  const update = bindings(async (params) => {
    sent.push(params);
    return { status: "updated", automation };
  }).update!;
  assert.deepEqual(await update(request), {
    status: "updated",
    writeApplied: true,
    automation: { ...automation, presented: true },
  });
  assert.deepEqual(sent, [request]);

  const results = [
    [
      { status: "version_mismatch", currentVersion: "5" },
      { status: "version_mismatch", writeApplied: false, currentVersion: "5" },
    ],
    [
      { status: "automation_busy" },
      { status: "unavailable", writeApplied: false, reason: "automation_busy" },
    ],
    [
      { status: "scheduler_required" },
      { status: "unavailable", writeApplied: false, reason: "scheduler_unavailable" },
    ],
    [{ status: "not_found" }, { status: "not_found", writeApplied: false }],
    [
      {
        status: "invalid",
        validation: {
          valid: false,
          errors: [{ field: "schedule", code: "invalid_value", message: "Enter a valid value." }],
        },
      },
      {
        status: "invalid",
        writeApplied: false,
        errors: [{ field: "schedule", code: "invalid_value", message: "Enter a valid value." }],
      },
    ],
  ] as const;
  for (const [saved, expected] of results) {
    assert.deepEqual(await bindings(async () => saved as never).update!(request), expected);
  }
  assert.deepEqual(
    await bindings(async () => {
      throw new ProtectedError(409, "research_managed", "Research is system-managed.");
    }).update!(request),
    { status: "unavailable", writeApplied: false, reason: "research_managed" },
  );
  await assert.rejects(
    bindings(async () => ({ status: "member_inactive" })).update!(request),
    /no longer has access/u,
  );
});

void test("automations_update parameters stay inside the member patch contract", () => {
  assert.equal(isAutomationsChatUpdateParameters(request), true);
  for (const patch of [
    {},
    { quietHours: null },
    { quietHours: { start: "22:00", end: "06:00", tz: "UTC" } },
    { visibility: "public" },
  ]) {
    assert.equal(isAutomationsChatUpdateParameters({ ...request, patch }), false);
  }
});

void test("automations_run reports a queued run and the server's actionable refusals", async () => {
  const run = (runNow: (automationId: string) => Promise<{ runId: string | null } | undefined>) =>
    createProtectedAutomationsChatBindings({
      stateDir: "/synthetic-state",
      catalog,
      authority,
      revalidate: async () => {},
      present: (record) => record as never,
      runNow,
    }).run!;
  const automationId = request.automationId;
  assert.equal(automationToolNames({ chat: bindings() }).includes("automations_run"), false);
  assert.deepEqual(await run(async () => ({ runId: "synthetic-run" }))({ automationId }), {
    status: "queued",
    writeApplied: true,
    runId: "synthetic-run",
  });
  assert.deepEqual(await run(async () => ({ runId: null }))({ automationId }), {
    status: "queued",
    writeApplied: true,
  });
  assert.deepEqual(await run(async () => undefined)({ automationId }), {
    status: "not_found",
    writeApplied: false,
  });
  assert.deepEqual(
    await run(async () => {
      throw new ProtectedError(409, "automation_disabled", "This automation is paused.");
    })({ automationId }),
    { status: "unavailable", writeApplied: false, reason: "automation_disabled" },
  );
  await assert.rejects(
    run(async () => {
      throw new ProtectedError(403, "member_inactive", "This member no longer has access.");
    })({ automationId }),
    /no longer has access/u,
  );
});
