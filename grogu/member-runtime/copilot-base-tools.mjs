const common = ["bash", "read_bash", "stop_bash", "list_bash", "view", "glob", "web_fetch"];
const traditional = ["create", "edit", "grep"];
const patch = ["apply_patch", "rg"];

export const githubSearchToolName = "web_search";
export const loadPluginParameters = {
  type: "object",
  properties: { name: { type: "string", description: "Exact plugin/skill ID from the catalog." } },
  required: ["name"],
  additionalProperties: false,
};
export const nativeAutomationAuthoringTools = new Set([
  "automations_list",
  "automations_read",
  "automations_propose",
]);
export const nativeBuiltinToolFilter = [...common, ...traditional, ...patch, "skill"].map(
  (name) => `builtin:${name}`,
);

export function nativeBaseToolNames(model) {
  const id = model?.replace(/^sparky\//u, "") ?? "";
  const fileTools = /^gpt-(?:5|6)(?:[.-]|$)/u.test(id)
    ? patch
    : /^(?:claude|qwen)/u.test(id)
      ? traditional
      : [];
  return [...common, ...fileTools, "load_plugin"];
}
