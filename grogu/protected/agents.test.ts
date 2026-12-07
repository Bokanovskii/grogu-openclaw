import assert from "node:assert/strict";
import { test } from "node:test";
import { createProtectedAgentCatalog, protectedResearchAgent } from "./agents.js";

void test("every agent reports only actions a tool result confirmed", () => {
  const grogu = createProtectedAgentCatalog().get("grogu");
  assert.ok(grogu);
  for (const prompt of [grogu.systemPrompt, grogu.isolatedSystemPrompt]) {
    assert.match(prompt, /only when a tool result in this turn shows it happened/u);
    assert.match(prompt, /If no available tool can do what the member asked, say so plainly/u);
  }
});

void test("member-context automation guidance follows the admitted Research operations", () => {
  const grogu = createProtectedAgentCatalog().get("grogu");
  assert.ok(grogu);
  assert.match(grogu.systemPrompt, /In an automation run with `research_topics`/u);
  assert.match(grogu.systemPrompt, /`lookup` if not/u);
  assert.match(grogu.systemPrompt, /include an observation in `update`/u);
  assert.match(grogu.systemPrompt, /own instructions for when to post/u);
  assert.doesNotMatch(grogu.isolatedSystemPrompt, /In an automation run with `research_topics`/u);
});

void test("every chat can discover and read Travel without offering a Travel agent", () => {
  const catalog = createProtectedAgentCatalog([
    { ...protectedResearchAgent, skills: ["travel-dashboard"] },
  ]);
  assert.equal(catalog.get("travel"), undefined);
  assert.ok(catalog.list().every((agent) => agent.id !== "travel"));
  assert.ok(catalog.listV1().every((agent) => agent.id !== "travel"));
  const grogu = catalog.resolveStoredAgent("travel");
  assert.equal(grogu.id, "grogu");
  assert.equal(catalog.routeToolFor(grogu.id), undefined);
  for (const id of ["grogu", "general", "research"]) {
    const agent = catalog.get(id);
    assert.ok(agent);
    assert.match(agent.systemPrompt, /- Travel dashboard: Plan a trip step by step/u);
    assert.doesNotMatch(agent.systemPrompt, /work like a careful travel planner|trip-head/iu);
    const skills = agent.skillsSnapshot.discoverySkills?.filter(
      (skill) => skill.name === "Travel dashboard",
    );
    assert.equal(skills?.length, 1);
    assert.match(skills?.[0]?.readContent ?? "", /Work like a careful travel planner/u);
    assert.match(skills?.[0]?.readContent ?? "", /trip-head/u);
  }
});
