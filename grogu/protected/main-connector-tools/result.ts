import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import type { MainConnectorReadOutcome } from "./contract.ts";

export function serializeMainConnectorResult(outcome: MainConnectorReadOutcome) {
  return JSON.stringify(
    outcome.status === "ok"
      ? { status: "ok", result: wrapExternalContent(outcome.text, { source: "api" }) }
      : { status: "unavailable", message: outcome.message },
  );
}
