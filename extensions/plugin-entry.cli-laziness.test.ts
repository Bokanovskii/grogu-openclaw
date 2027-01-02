import { expect, it, vi } from "vitest";
import policyPlugin from "./policy/index.js";
import voiceCallPlugin from "./voice-call/index.js";

vi.mock("./policy/src/cli.js", () => {
  throw new Error("policy CLI eagerly imported");
});
vi.mock("./voice-call/src/cli.js", () => {
  throw new Error("voice-call CLI eagerly imported");
});

it.each([
  { id: "policy", plugin: policyPlugin },
  { id: "voice-call", plugin: voiceCallPlugin },
])("imports $id without evaluating its CLI", ({ id, plugin }) => {
  expect(plugin.id).toBe(id);
});
