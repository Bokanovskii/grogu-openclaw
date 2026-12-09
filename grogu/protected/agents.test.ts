import assert from "node:assert/strict";
import { test } from "node:test";
import { createProtectedAgentCatalog, protectedResearchAgent } from "./agents.js";
import { turnCapabilityGuidance } from "./turn-runner-context.js";

void test("every agent reports only actions a tool result confirmed", () => {
  const grogu = createProtectedAgentCatalog().get("grogu");
  assert.ok(grogu);
  for (const prompt of [grogu.systemPrompt, grogu.isolatedSystemPrompt]) {
    assert.match(prompt, /only when a tool result in this turn shows it happened/u);
    assert.match(prompt, /If no available tool can do what the member asked, say so plainly/u);
  }
});

void test("capability guidance names only admitted personal reads and checks sign-in before claiming access", () => {
  const declared = [
    { name: "Fixture Archive", access: "read", tools: ["gmail_read_thread"] },
    { name: "Fixture Actions", access: "act", tools: ["count_messages"] },
    { name: "Fixture Hidden", access: "read", tools: ["calendar_list_events"] },
  ] as const;
  const prompt = turnCapabilityGuidance(["gmail_read_thread", "count_messages"], declared);
  assert.match(
    prompt,
    /Available connections: Fixture Archive \(read-only\), Fixture Actions \(permitted actions\)/u,
  );
  assert.doesNotMatch(prompt, /Fixture Hidden/u);
  assert.doesNotMatch(turnCapabilityGuidance([], declared), /Fixture/u);
  const grogu = createProtectedAgentCatalog().get("grogu");
  assert.doesNotMatch(
    grogu?.native.systemPrompt ?? "",
    /cannot book, buy|chats, permitted files, and the public web/u,
  );
});

void test("the modern catalog advertises native web search without a host search key", () => {
  const catalog = createProtectedAgentCatalog([protectedResearchAgent]);
  for (const agent of catalog.listV1()) {
    assert.ok(agent.tools.includes("web_search"), agent.id);
  }
  assert.ok(
    catalog.list().every((agent) => !Array.from<string>(agent.tools).includes("web_search")),
  );
});

void test("the host skill reader offers Travel only outside the native plugin path", () => {
  const catalog = createProtectedAgentCatalog([
    { ...protectedResearchAgent, skills: ["travel-dashboard"] },
  ]);
  assert.equal(catalog.get("travel"), undefined);
  assert.ok(catalog.list().every((agent) => agent.id !== "travel"));
  assert.ok(catalog.listV1().every((agent) => agent.id !== "travel"));
  const grogu = catalog.resolveStoredAgent("travel");
  assert.equal(grogu.id, "grogu");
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
    assert.doesNotMatch(agent.native.systemPrompt, /Travel dashboard/u);
    assert.doesNotMatch(agent.native.isolatedSystemPrompt, /Travel dashboard/u);
    assert.ok(!agent.native.tools.includes("skills_read"));
    assert.equal(agent.native.skillsSnapshot.discoverySkills?.length, 0);
  }
});
