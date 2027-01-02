import { describe, expect, it } from "vitest";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "../../config/bundled-channel-config-metadata.generated.js";

describe("QA channel history limit", () => {
  it("allows historyLimit on the channel but not on an individual account", () => {
    const schema = GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.find(
      (entry) => entry.channelId === "qa-channel",
    )?.schema;

    expect(schema).toHaveProperty("properties.historyLimit");
    const accountProperties = ["properties", "accounts", "additionalProperties", "properties"];
    expect(schema).toHaveProperty(accountProperties);
    expect(schema).not.toHaveProperty([...accountProperties, "historyLimit"]);
  });
});
