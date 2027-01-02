import { expect, it, vi } from "vitest";
import * as loggingConfig from "../logging/config.js";
import { redactSetupInferenceError } from "./setup-inference-core.js";

it.each([true, false])("preserves the cause but masks credentials (Error=%s)", async (wrap) => {
  const marker = "provider-preparation-failed";
  const env = "synthetic-env-credential";
  const structured = "synthetic-structured-credential";
  const custom = "PRIVATE_SETUP_FIXTURE";
  const message = `${marker}; OPENAI_API_KEY=${env}; {"access_token":"${structured}"}; ${custom}`;
  const policy = vi.spyOn(loggingConfig, "readLoggingConfig").mockReturnValue({
    redactSensitive: "off",
    redactPatterns: ["PRIVATE_SETUP_[A-Z]+"],
  });
  try {
    const redacted = await redactSetupInferenceError(wrap ? new Error(message) : message);
    expect(redacted).toContain(marker);
    expect(redacted).not.toContain(env);
    expect(redacted).not.toContain(structured);
    expect(redacted).not.toContain(custom);
  } finally {
    policy.mockRestore();
  }
});

it("fully masks explicitly supplied known values", async () => {
  const known = "opaque-fixture-credential";
  expect(await redactSetupInferenceError(`before ${known} after`, known)).toBe(
    "before [redacted] after",
  );
});
