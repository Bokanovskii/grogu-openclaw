import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import {
  MAIN_CONNECTOR_DESCRIPTIONS,
  MAIN_CONNECTOR_PARAMETERS,
  MAIN_CONNECTOR_READ_NOT_RELEASED,
  type MainConnectorBindings,
  type MainConnectorReadOutcome,
} from "./main-connector-tools/contract.js";

const names = [
  "gmail_search_threads",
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

export function ownerSdkConnectorResult(outcome: MainConnectorReadOutcome) {
  return JSON.stringify(
    outcome.status === "ok"
      ? { status: "ok", result: wrapExternalContent(outcome.text, { source: "api" }) }
      : { status: "unavailable", message: MAIN_CONNECTOR_READ_NOT_RELEASED },
  );
}
