import type { SystemAgentChatEngine } from "./chat-engine.js";

export function buildNewAgentWelcome(params: {
  engine: Pick<SystemAgentChatEngine, "noteAssistantMessage">;
}): string {
  const welcome =
    "Tell me your agent's name and what it should do. I will propose the new agent for your approval.";
  params.engine.noteAssistantMessage(welcome);
  return welcome;
}
