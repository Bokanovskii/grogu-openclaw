import assert from "node:assert/strict";
import { test } from "node:test";
import { createProtectedAgentCatalog } from "./agents.js";

void test("every agent reports only actions a tool result confirmed", () => {
  const grogu = createProtectedAgentCatalog().get("grogu");
  assert.ok(grogu);
  for (const prompt of [grogu.systemPrompt, grogu.isolatedSystemPrompt]) {
    assert.match(prompt, /only when a tool result in this turn shows it happened/u);
    assert.match(prompt, /If no available tool can do what the member asked, say so plainly/u);
  }
});

void test("Grogu discovers the Travel skill without offering a Travel agent", () => {
  const catalog = createProtectedAgentCatalog();
  assert.equal(catalog.get("travel"), undefined);
  assert.ok(catalog.list().every((agent) => agent.id !== "travel"));
  assert.ok(catalog.listV1().every((agent) => agent.id !== "travel"));
  const grogu = catalog.resolveStoredAgent("travel");
  assert.equal(grogu.id, "grogu");
  assert.equal(catalog.routeToolFor(grogu.id), undefined);
  assert.match(grogu.systemPrompt, /- Travel dashboard: Plan a trip step by step/u);
  assert.doesNotMatch(grogu.systemPrompt, /work like a careful travel planner|trip-head/iu);
  const [skill] = grogu.skillsSnapshot.discoverySkills ?? [];
  assert.match(skill?.readContent ?? "", /Work like a careful travel planner/u);
  assert.match(skill?.readContent ?? "", /trip-head/u);
});
