import {
  MAIN_CONNECTOR_DESCRIPTIONS,
  MAIN_CONNECTOR_PARAMETERS,
  type MainConnectorBindings,
} from "./main-connector-tools/contract.js";

const names = [
  "gmail_search_threads",
  "gmail_read_thread",
  "recent_messages",
  "count_messages",
  "search_messages",
] as const;

export function ownerSdkConnectorDefinitions(binding?: MainConnectorBindings) {
  return names
    .filter((name) => binding?.names.includes(name))
    .map((name) => ({
      name,
      description: MAIN_CONNECTOR_DESCRIPTIONS[name],
      parameters: MAIN_CONNECTOR_PARAMETERS[name],
    }));
}
