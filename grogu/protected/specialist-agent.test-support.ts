import type { ProtectedAgentExtension } from "./agents.js";

export const travelFixtureAgent = {
  id: "travel",
  name: "Travel",
  description: "Synthetic travel specialist.",
  instructions: "Answer the synthetic travel task.",
  selectable: true,
  skills: ["travel-dashboard"],
  presentation: { icon: "plane", widgetWidth: "wide" },
} satisfies ProtectedAgentExtension;
