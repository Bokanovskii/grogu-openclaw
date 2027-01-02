import { describe, expect, it, vi } from "vitest";
import { buildNewAgentWelcome } from "./new-agent-welcome.js";

describe("buildNewAgentWelcome", () => {
  it("asks for the agent's name and purpose before approval", () => {
    const noteAssistantMessage = vi.fn();

    const welcome = buildNewAgentWelcome({ engine: { noteAssistantMessage } });
    expect(welcome).toContain("name and what it should do");
    expect(welcome).toContain("approval");
    expect(noteAssistantMessage).toHaveBeenCalledWith(welcome);
  });
});
