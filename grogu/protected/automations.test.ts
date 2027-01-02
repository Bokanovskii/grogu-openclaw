import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Value } from "typebox/value";
import type { ProtectedAutomationProposal } from "../../packages/gateway-protocol/src/protected-conversations.js";
import {
  ProtectedAutomationCreateRequestSchema,
  isWithinProtectedAutomationQuietHours,
  ProtectedAutomationCatalogSchema,
  ProtectedAutomationPatchRequestSchema,
  type ProtectedAgentCatalogDto,
  type ProtectedModel,
} from "../../packages/gateway-protocol/src/protected.js";
import { createGatewaySchedulerClock } from "../../src/test-utils/gateway-scheduler-clock.js";
import { createProtectedAutomationScheduler } from "./automation-scheduler.js";
import {
  automationProposalModelIds,
  createProtectedAutomationsChatBindings,
} from "./automations-chat.js";
import {
  automationProposalParameters,
  parseAutomationProposalParameters,
} from "./automations-chat/contract.js";
import {
  createProtectedAutomationCatalog,
  applyProtectedAutomationPatch,
  projectAutomationValidationFields,
  validateProtectedAutomationDraft,
} from "./automations.js";

const agents: ProtectedAgentCatalogDto = {
  defaultAgentId: "travel",
  agents: [
    { id: "travel", name: "Travel", description: "Synthetic agent", tools: [] },
    { id: "grogu", name: "Grogu", description: "Synthetic agent", tools: [] },
  ],
};

void test("a native proposal edit preserves nullable fallback validation at worker wire depth", () => {
  const schema = automationProposalParameters(["gpt-6-luna"]);
  const wire = { frame: { tools: [{ name: "automations_propose", parameters: schema }] } };
  function nestedContainers(value: unknown): number {
    if (typeof value !== "object" || value === null) {
      return 0;
    }
    return 1 + Math.max(0, ...Object.values(value).map(nestedContainers));
  }
  // Leave room for the native tool normalizer's model-choice schema.
  assert.ok(nestedContainers(wire) <= 15);
  for (const [fallbackModel, expected] of [
    [null, true],
    [{ provider: "github-copilot", id: "gpt-6-luna", thinking: "medium" }, true],
    [{ provider: "unknown", id: "gpt-6-luna" }, false],
    [{ provider: "sparky" }, false],
    ["gpt-6-luna", false],
  ] as const) {
    const proposal = { edit: { automationId: randomUUID(), fallbackModel } };
    assert.equal(Value.Check(schema, proposal), expected);
    assert.equal(Boolean(parseAutomationProposalParameters(proposal)), expected);
  }
  const saved = { automationId: randomUUID() };
  for (const changes of [
    {},
    { contextAccess: "member" },
    { model: "gpt-6-luna" },
    { name: "Changed", expectedVersion: "1" },
    { fields: { name: "Changed" } },
  ]) {
    const proposal = { edit: { ...saved, ...changes } };
    assert.equal(Value.Check(schema, proposal), false);
    assert.equal(parseAutomationProposalParameters(proposal), undefined);
  }
  assert.equal(parseAutomationProposalParameters({ create: {}, edit: saved }), undefined);
});
const model: ProtectedModel = {
  provider: "sparky",
  id: "synthetic-sparky",
  label: "Synthetic Sparky",
  thinking: { levels: ["ultra"], default: "ultra" },
};
const baseDraft = {
  name: "Synthetic schedule",
  instructions: "Summarize public project updates.",
  whenToNotify: "Only when there is a meaningful update.",
  agentId: "grogu",
  model: { provider: "sparky", id: "synthetic-sparky" },
};

void test("a new chat proposal requires a method and defaults omitted choices", () => {
  const schedule = { kind: "every", everyMs: 604_800_000 };
  const fields = {
    name: baseDraft.name,
    instructions: baseDraft.instructions,
  };
  const create = { ...fields };
  for (const howToCheck of [undefined, null, "   "]) {
    assert.equal(
      parseAutomationProposalParameters({
        create: { ...create, schedule, ...(howToCheck !== undefined && { howToCheck }) },
      }),
      undefined,
    );
  }
  const howToCheck = "Compare the latest tag on the project's release page with the last alert.";
  assert.deepEqual(parseAutomationProposalParameters({ create: { ...create, howToCheck } }), {
    mode: "create",
    draft: {
      ...fields,
      howToCheck,
      schedule: { kind: "every", everyMs: 86_400_000 },
      whenToNotify: "Only notify when there is a new, useful result. Stay quiet otherwise.",
    },
  });
  assert.deepEqual(
    parseAutomationProposalParameters({
      create: { ...create, schedule, howToCheck, whenToNotify: baseDraft.whenToNotify },
    }),
    {
      mode: "create",
      draft: { ...fields, schedule, howToCheck, whenToNotify: baseDraft.whenToNotify },
    },
  );
  assert.ok(Value.Check(ProtectedAutomationCreateRequestSchema, { ...baseDraft, schedule }));
});

void test("the chat proposal leaves omitted cron zones unresolved without changing Save validation", () => {
  const schedule = { kind: "cron", expr: "0 8 * * *" };
  const proposal = { edit: { automationId: randomUUID(), schedule } };
  const schema = automationProposalParameters([]);
  assert.ok(Value.Check(schema, proposal));
  assert.ok(
    Value.Check(schema, {
      edit: { ...proposal.edit, schedule: { ...schedule, tz: "America/Los_Angeles" } },
    }),
  );
  assert.deepEqual(parseAutomationProposalParameters(proposal), {
    mode: "edit",
    edit: {
      automationId: proposal.edit.automationId,
      patch: { schedule },
    },
  });
  assert.equal(Value.Check(ProtectedAutomationPatchRequestSchema, { schedule }), false);
});

void test("retains an explicit provider-qualified fallback and validates both account models", () => {
  const copilot: ProtectedModel = {
    provider: "github-copilot",
    id: model.id,
    label: "Personal Copilot",
    thinking: { levels: ["low", "high"], default: "low" },
  };
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model, copilot],
    personalModelsAvailable: true,
  });
  assert.ok(catalog);
  const result = validateProtectedAutomationDraft(
    {
      ...baseDraft,
      fallbackModel: { provider: copilot.provider, id: copilot.id },
      schedule: { kind: "every", everyMs: 60_000 },
    },
    catalog,
  );
  assert.ok(result.valid);
  assert.deepEqual(result.draft.fallbackModel, { provider: "github-copilot", id: model.id });
  assert.equal(result.draft.thinking, "ultra", "the primary keeps its own reasoning");
  const record = {
    ...result.draft,
    thinking: "ultra" as const,
    id: "synthetic",
    version: "1",
    enabled: true,
    state: "active" as const,
  };
  assert.deepEqual(
    applyProtectedAutomationPatch(record, { name: "Renamed" }).fallbackModel,
    result.draft.fallbackModel,
  );
  assert.equal(
    "fallbackModel" in applyProtectedAutomationPatch(record, { fallbackModel: null }),
    false,
  );
  const unavailable = validateProtectedAutomationDraft(result.draft, {
    ...catalog,
    models: [model],
  });
  assert.ok(!unavailable.valid);
  assert.ok(
    unavailable.errors.some(
      (error) => error.field === "fallbackModel" && error.code === "unsupported_model",
    ),
  );
  const legacy = createProtectedAutomationCatalog({ agents, models: [model, copilot] });
  assert.ok(legacy);
  assert.equal(validateProtectedAutomationDraft(result.draft, legacy).valid, false);
});

void test("Copilot-only automation catalogs accept an account model and refuse Sparky", () => {
  const copilot: ProtectedModel = {
    provider: "github-copilot",
    id: "synthetic",
    label: "Personal Copilot",
    thinking: { levels: ["low"], default: "low" },
  };
  const inputs = { agents, models: [copilot] };
  const base = createProtectedAutomationCatalog(inputs);
  assert.ok(base?.capabilities.automations.list);
  assert.deepEqual(base.models, [], "the shared catalog must not bypass account admission");
  assert.ok(Value.Check(ProtectedAutomationCatalogSchema, base));
  const catalog = createProtectedAutomationCatalog({ ...inputs, personalModelsAvailable: true });
  assert.ok(catalog);
  assert.deepEqual(catalog.models, [copilot]);
  const selection = { provider: copilot.provider, id: copilot.id };
  const draft = { ...baseDraft, schedule: { kind: "every", everyMs: 604_800_000 } };
  assert.ok(validateProtectedAutomationDraft({ ...draft, model: selection }, catalog).valid);
  const disabled = validateProtectedAutomationDraft(draft, catalog);
  assert.ok(!disabled.valid);
  assert.ok(disabled.errors.some(({ code }) => code === "unsupported_model"));
});

void test("validates only the advertised local calendar schedules", () => {
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model],
    calendarDraftValidationAvailable: true,
  });
  assert.ok(catalog);
  assert.equal(Value.Check(ProtectedAutomationCatalogSchema, catalog), true);
  assert.deepEqual(catalog.schedule, {
    kinds: ["every", "cron"],
    everyMs: { minimum: 1, maximum: 8_640_000_000_000_000 },
    cron: {
      format: "5-field",
      repeats: ["daily", "weekdays", "saturday"],
      timeZones: ["America/Los_Angeles"],
      timePrecision: "minute",
      staggerMs: 0,
      daylightSaving: {
        nonexistentLocalTime: "skip",
        repeatedLocalTime: "first",
      },
    },
  });

  for (const expr of ["0 7 * * *", "0 7 * * 1-5", "0 7 * * 6"]) {
    const result = validateProtectedAutomationDraft(
      {
        ...baseDraft,
        schedule: { kind: "cron", expr, tz: "America/Los_Angeles" },
      },
      catalog,
    );
    assert.equal(result.valid, true, expr);
  }
});

void test("returns calendar schedules in canonical form without leading zeros", () => {
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model],
    calendarDraftValidationAvailable: true,
  });
  assert.ok(catalog);

  for (const [expr, canonical] of [
    ["00 06 * * *", "0 6 * * *"],
    ["05 07 * * 1-5", "5 7 * * 1-5"],
    ["30 18 * * 6", "30 18 * * 6"],
  ] as const) {
    const result = validateProtectedAutomationDraft(
      { ...baseDraft, schedule: { kind: "cron", expr, tz: "America/Los_Angeles" } },
      catalog,
    );
    assert.equal(result.valid, true, expr);
    if (result.valid) {
      assert.deepEqual(result.draft.schedule, {
        kind: "cron",
        expr: canonical,
        tz: "America/Los_Angeles",
      });
    }
  }
});

void test("rejects ambiguous, unsupported, or invalid calendar schedules", () => {
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model],
    calendarDraftValidationAvailable: true,
  });
  assert.ok(catalog);

  for (const schedule of [
    { kind: "cron", expr: "0 8,24 * * *", tz: "America/Los_Angeles" },
    { kind: "cron", expr: "0 8 30 2 *", tz: "America/Los_Angeles" },
    { kind: "cron", expr: "60 7 * * *", tz: "America/Los_Angeles" },
    { kind: "cron", expr: "0 7 * * *", tz: "Mars/Olympus" },
  ]) {
    const result = validateProtectedAutomationDraft({ ...baseDraft, schedule }, catalog);
    assert.equal(result.valid, false, JSON.stringify(schedule));
    if (!result.valid) {
      assert.ok(
        result.errors.some(
          (entry) =>
            entry.field === (schedule.tz === "Mars/Olympus" ? "schedule.tz" : "schedule.expr"),
        ),
      );
    }
  }
});

void test("a chat proposal can repair a rejected calendar time zone and publish a review card", async () => {
  const luna: ProtectedModel = {
    provider: "github-copilot",
    id: "gpt-6-luna",
    label: "Luna",
    thinking: { levels: ["medium"], default: "medium" },
  };
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model, luna],
    personalModelsAvailable: true,
    calendarDraftValidationAvailable: true,
  });
  assert.ok(catalog);
  const proposals: ProtectedAutomationProposal[] = [];
  const topicConflict = {
    topicId: "museum-holiday-hours",
    checkedBy: { id: "another-checker", name: "Holiday watch", enabled: true, nextCheckAt: null },
  };
  const candidates = [
    { id: "museum-hours", title: "Museum hours", checkedBy: "Research" },
    { id: topicConflict.topicId, title: "Holiday hours", checkedBy: "Holiday watch" },
  ];
  let matches = candidates;
  let lookups = 0;
  const tool = createProtectedAutomationsChatBindings({
    stateDir: "unused",
    deviceTimeZone: "Asia/Kathmandu",
    proposalModelIds: automationProposalModelIds(catalog.models),
    validationCatalog: async () => catalog,
    modelDefault: async () => ({ provider: "github-copilot", id: luna.id, thinking: "medium" }),
    authority: { profileId: "fixture-owner", assertCurrent: () => {} },
    revalidate: async () => {},
    present: () => assert.fail("Draft validation does not load a saved automation."),
    findDraftTopics: async (name, instructions) => {
      assert.equal(name, "Museum hours");
      assert.match(instructions, /Seattle Art Museum/u);
      lookups++;
      return matches;
    },
    inspectTopicSelection: async (checkerId, topicIds, contextAccess) => {
      assert.equal(checkerId, undefined);
      assert.equal(contextAccess, "member");
      assert.deepEqual(topicIds, ["museum-hours", topicConflict.topicId]);
      return [topicConflict];
    },
    publishProposal: async (proposal) => {
      proposals.push(proposal);
    },
  });
  const fixture = {
    name: "Museum hours",
    instructions: "Watch for changes to the Seattle Art Museum's opening hours.",
    howToCheck: "Compare hours on the museum's official visitor page with the previous check.",
    whenToNotify: "Notify only when the hours change.",
    model: "claude-haiku-5.5",
    thinking: "medium",
    fallbackModel: { ...baseDraft.model, thinking: "ultra" },
    schedule: { kind: "cron", expr: "0 9 * * 1", tz: "Mars/Olympus" },
  };
  const propose = (args: unknown) => {
    const proposal = parseAutomationProposalParameters({ create: args });
    assert.ok(proposal?.mode === "create");
    return tool.proposeCreate({ draft: proposal.draft });
  };
  assert.equal(
    parseAutomationProposalParameters({
      create: {
        ...fixture,
        quietHours: { start: "22:00", end: "07:00", tz: "America/Los_Angeles" },
      },
    }),
    undefined,
  );
  const invalid = await propose(fixture);
  const schema = automationProposalParameters(tool.proposalModelIds);
  assert.equal(Value.Check(schema, { create: fixture }), false);
  assert.equal(invalid.status, "invalid");
  assert.equal(invalid.errors[0]?.field, "model");
  assert.equal(invalid.errors[0]?.code, "unsupported_model");
  assert.match(invalid.errors[0]?.message ?? "", /gpt-6-luna/u);
  const { model: _chatModel, ...defaultProposal } = fixture;
  assert.ok(Value.Check(schema, { create: defaultProposal }));
  for (const badProposal of [
    { ...defaultProposal, expectedVersion: "1" },
    { ...defaultProposal, fallbackModel: null },
    { name: defaultProposal.name },
  ]) {
    assert.equal(parseAutomationProposalParameters({ create: badProposal }), undefined);
  }
  const invalidSchedule = await propose(defaultProposal);
  assert.equal(invalidSchedule.status, "invalid");
  assert.match(invalidSchedule.message, /call automations_propose again/u);
  assert.deepEqual(invalidSchedule.errors, [
    {
      field: "schedule.tz",
      code: "unsupported_schedule",
      message: "Use a supported IANA time zone such as Europe/Paris or UTC.",
    },
  ]);
  assert.deepEqual(
    projectAutomationValidationFields([
      ...invalidSchedule.errors,
      { field: "private-value", code: "invalid_value" },
    ]),
    [{ field: "schedule.tz", code: "unsupported_schedule" }],
  );
  assert.equal(proposals.length, 0);
  fixture.schedule.tz = "US/Pacific";
  const selection = await propose(defaultProposal);
  assert.equal(selection.status, "select_topics");
  assert.deepEqual(selection.topics, candidates);
  assert.equal(proposals.length, 0);
  assert.equal(lookups, 1);

  const corrected = await propose({
    ...defaultProposal,
    topicIds: ["museum-hours", topicConflict.topicId],
  });
  assert.equal(corrected.status, "proposed");
  assert.equal(corrected.writeApplied, false);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0]?.kind, "create");
  assert.deepEqual(proposals[0]?.draft.schedule, fixture.schedule);
  assert.deepEqual(proposals[0]?.draft.fallbackModel, fixture.fallbackModel);
  assert.equal(proposals[0]?.draft.agentId, "grogu");
  assert.deepEqual(proposals[0]?.draft.model, { provider: luna.provider, id: luna.id });
  assert.equal(proposals[0]?.draft.contextAccess, "member");
  assert.deepEqual(proposals[0]?.topicIds, ["museum-hours", topicConflict.topicId]);
  assert.deepEqual(proposals[0]?.topicConflicts, [topicConflict]);
  const noSelection = await propose({
    ...defaultProposal,
    topicIds: [],
  });
  assert.equal(noSelection.status, "proposed");
  assert.equal(proposals.length, 2);
  assert.equal(proposals.at(-1)?.topicIds, undefined);
  assert.equal(lookups, 1);

  matches = [];
  const noTimeZone = await propose({
    ...defaultProposal,
    schedule: { kind: "cron", expr: "0 8 * * *" },
  });
  assert.equal(noTimeZone.status, "proposed");
  assert.equal(proposals.at(-1)?.topicIds, undefined);
  assert.deepEqual(proposals.at(-1)?.draft.schedule, {
    kind: "cron",
    expr: "0 8 * * *",
    tz: "Asia/Kathmandu",
  });

  const isolated = await propose({
    ...defaultProposal,
    contextAccess: "isolated",
  });
  assert.equal(isolated.status, "proposed");
  assert.equal(proposals.at(-1)?.draft.contextAccess, "isolated");
  assert.equal(lookups, 2);
});

void test("five-field cron validation returns schedules the protected scheduler can run", async (t) => {
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model],
    calendarDraftValidationAvailable: true,
  });
  assert.ok(catalog);

  for (const [expr, canonical, after, next] of [
    ["0 8,20 * * *", "0 8,20 * * *", "01-15T15:59", "01-15T16:00"],
    ["0 8,20 * * *", "0 8,20 * * *", "01-15T16:00", "01-16T04:00"],
    ["30 9 * * MON,THU", "30 9 * * MON,THU", "01-15T17:29", "01-15T17:30"],
    ["42,08,17 * * * *", "8,17,42 * * * *", "01-15T17:09", "01-15T17:17"],
    ["07 * * * *", "7 * * * *", "01-15T17:07", "01-15T18:07"],
    ["*/20 * * * *", "*/20 * * * *", "01-15T17:41", "01-15T18:00"],
    ["*/15 02-04 * * *", "*/15 2-4 * * *", "01-15T12:45", "01-16T10:00"],
    // Skip the missing 02:xx hour; do not repeat 01:xx after the clock rolls back.
    ["*/15 2-4 * * *", "*/15 2-4 * * *", "03-08T09:59", "03-08T10:00"],
    ["12,52 * * * *", "12,52 * * * *", "11-01T08:51", "11-01T08:52"],
    ["12,52 * * * *", "12,52 * * * *", "11-01T08:52", "11-01T10:12"],
  ] as const) {
    const draft = { ...baseDraft, schedule: { kind: "cron", expr, tz: "America/Los_Angeles" } };
    assert.equal(validateProtectedAutomationDraft(draft, catalog).valid, true, expr);
    const result = validateProtectedAutomationDraft(draft, catalog, undefined, { intraday: true });
    assert.ok(result.valid, JSON.stringify(result));
    assert.deepEqual(result.draft.schedule, { ...draft.schedule, expr: canonical });

    await t.test(`${canonical}: next run after ${after} UTC`, async () => {
      const updatedAt = Date.parse(`2026-${after}:00Z`);
      const due = Date.parse(`2026-${next}:00Z`);
      const time = createGatewaySchedulerClock(updatedAt);
      const scheduler = createProtectedAutomationScheduler(async () => {}, time.clock);
      try {
        scheduler.update({
          id: "synthetic",
          version: "1",
          updatedAt,
          schedule: result.draft.schedule,
        });
        assert.deepEqual(scheduler.nextCheck("synthetic", "1"), { atMs: due });
      } finally {
        await scheduler.stop();
      }
    });
  }
});

void test("cron validation rejects malformed syntax, unsupported zones and pacing", () => {
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model],
    calendarDraftValidationAvailable: true,
  });
  assert.ok(catalog);
  const validate = (expr: string, tz = "America/Los_Angeles") =>
    validateProtectedAutomationDraft(
      { ...baseDraft, schedule: { kind: "cron", expr, tz } },
      catalog,
      undefined,
      { intraday: true },
    );
  for (const expr of [
    "*/0 * * * *",
    "*/15 2-24 * * *",
    "60 * * * *",
    "7,60 * * * *",
    "0 7 * * * *",
    "@hourly",
  ]) {
    const result = validate(expr);
    assert.ok(!result.valid && result.errors.some(({ field }) => field === "schedule.expr"), expr);
  }
  for (const tz of ["America/New_York", "US/Eastern", "Etc/GMT+5", "UTC"]) {
    const result = validate("7 * * * *", tz);
    assert.ok(result.valid, tz);
    assert.deepEqual(result.draft.schedule, { kind: "cron", expr: "7 * * * *", tz });
  }
  for (const tz of ["Mars/Olympus", "+05:00"]) {
    const result = validate("7 * * * *", tz);
    assert.ok(!result.valid && result.errors.some(({ field }) => field === "schedule.tz"), tz);
  }
  assert.equal(validate("05 07 * * 1-5").valid, true);
  const intervalOnlyCatalog = createProtectedAutomationCatalog({ agents, models: [model] });
  assert.ok(intervalOnlyCatalog);
  const hourlyDraft = {
    ...baseDraft,
    schedule: { kind: "cron", expr: "7 * * * *", tz: "America/Los_Angeles" },
  };
  assert.equal(
    validateProtectedAutomationDraft(hourlyDraft, intervalOnlyCatalog, undefined, {
      intraday: true,
    }).valid,
    false,
  );
  assert.equal(
    validateProtectedAutomationDraft(
      { ...hourlyDraft, pacing: { minMs: 60_000, maxMs: 120_000 } },
      {
        ...catalog,
        schedule: { ...catalog.schedule, pacing: { minimumMs: 60_000, maximumMs: 120_000 } },
      },
      undefined,
      { intraday: true },
    ).valid,
    false,
  );
});

void test("automations offer and accept only Grogu while saved legacy agents still edit", () => {
  const catalog = createProtectedAutomationCatalog({ agents, models: [model] });
  assert.ok(catalog);
  assert.equal(catalog.defaultAgentId, "grogu");
  assert.deepEqual(
    catalog.agents.map((agent) => agent.id),
    ["grogu"],
  );
  const draft = { ...baseDraft, schedule: { kind: "every", everyMs: 60_000 } };
  const { agentId: _agentId, ...withoutAgent } = draft;
  const omitted = validateProtectedAutomationDraft(withoutAgent, catalog);
  assert.ok(omitted.valid);
  assert.equal(omitted.draft.agentId, "grogu");
  for (const [agentId, retainedAgent, valid] of [
    ["grogu", undefined, true],
    ["travel", undefined, false],
    ["general", undefined, false],
    ["general", { id: "general" }, true],
    ["research", { id: "general" }, false],
    ["travel", { id: "general" }, false],
  ] as const) {
    const result = validateProtectedAutomationDraft({ ...draft, agentId }, catalog, retainedAgent);
    assert.equal(result.valid, valid, `${agentId} with saved ${retainedAgent?.id ?? "none"}`);
    if (!result.valid) {
      assert.deepEqual(
        result.errors.find((entry) => entry.field === "agentId"),
        {
          field: "agentId",
          code: "unsupported_agent",
          message: 'Automations always run as Grogu. Use agentId "grogu" or omit it.',
        },
      );
    }
  }
});

void test("quiet hours need distinct times in a real zone and may cross midnight", () => {
  const catalog = createProtectedAutomationCatalog({ agents, models: [model] });
  assert.ok(catalog);
  const draft = { ...baseDraft, schedule: { kind: "every", everyMs: 3_600_000 } };
  const quietHours = { start: "22:00", end: "06:00", tz: "America/Los_Angeles" };
  const valid = validateProtectedAutomationDraft({ ...draft, quietHours }, catalog);
  assert.ok(valid.valid);
  assert.deepEqual(valid.draft.quietHours, quietHours);
  for (const candidate of [
    { ...quietHours, end: "22:00" },
    { ...quietHours, tz: "Mars/Olympus_Mons" },
    { ...quietHours, start: "24:00" },
    { ...quietHours, start: "7:00" },
  ]) {
    assert.equal(
      validateProtectedAutomationDraft({ ...draft, quietHours: candidate }, catalog).valid,
      false,
    );
  }
  // 2026-07-01 is PDT (UTC-7): 05:30Z = 22:30 local, 13:30Z = 06:30 local, 12:59Z = 05:59 local.
  assert.equal(
    isWithinProtectedAutomationQuietHours(quietHours, Date.parse("2026-07-01T05:30:00Z")),
    true,
  );
  assert.equal(
    isWithinProtectedAutomationQuietHours(quietHours, Date.parse("2026-07-01T12:59:00Z")),
    true,
  );
  assert.equal(
    isWithinProtectedAutomationQuietHours(quietHours, Date.parse("2026-07-01T13:00:00Z")),
    false,
  );
  assert.equal(
    isWithinProtectedAutomationQuietHours(quietHours, Date.parse("2026-07-01T20:00:00Z")),
    false,
  );
  const midday = { start: "12:00", end: "13:00", tz: "UTC" };
  assert.equal(
    isWithinProtectedAutomationQuietHours(midday, Date.parse("2026-07-01T12:00:00Z")),
    true,
  );
  assert.equal(
    isWithinProtectedAutomationQuietHours(midday, Date.parse("2026-07-01T13:00:00Z")),
    false,
  );
  assert.deepEqual(
    applyProtectedAutomationPatch(
      {
        ...valid.draft,
        thinking: valid.draft.thinking ?? "ultra",
        id: "a",
        version: "1",
        enabled: true,
        state: "active",
      },
      { quietHours: null },
    ).quietHours,
    undefined,
  );
});

void test("paced drafts require an advertised interval and an in-bounds fallback", () => {
  const catalog = createProtectedAutomationCatalog({
    agents,
    models: [model],
    calendarDraftValidationAvailable: true,
  });
  assert.ok(catalog);
  const paced = {
    ...catalog,
    schedule: { ...catalog.schedule, pacing: { minimumMs: 60_000, maximumMs: 2_592_000_000 } },
  };
  const draft = {
    ...baseDraft,
    schedule: { kind: "every", everyMs: 90_000 },
    pacing: { minMs: 60_000, maxMs: 120_000 },
  };
  assert.equal(validateProtectedAutomationDraft(draft, catalog).valid, false);
  assert.equal(validateProtectedAutomationDraft(draft, paced).valid, true);
  for (const candidate of [
    { ...draft, schedule: { kind: "cron", expr: "0 7 * * *", tz: "America/Los_Angeles" } },
    { ...draft, pacing: { minMs: 1, maxMs: 120_000 } },
    { ...draft, pacing: { minMs: 120_000, maxMs: 180_000 } },
    { ...draft, pacing: { minMs: 60_000, maxMs: 80_000 } },
    { ...draft, pacing: { minMs: 60_000.5, maxMs: 120_000 } },
    { ...draft, pacing: { minMs: 60_000, maxMs: 2_592_000_001 } },
  ]) {
    assert.equal(validateProtectedAutomationDraft(candidate, paced).valid, false);
  }
});
