import fs from "node:fs";
import { describe, expect, it } from "vitest";

function source(relativePath: string): string {
  return fs.readFileSync(new URL(`../../../${relativePath}`, import.meta.url), "utf8");
}

describe("channel context builder callers", () => {
  it("binds QA ingress to the context produced by its scoped builder", () => {
    const inbound = source("extensions/qa-channel/src/inbound.ts");
    expect(inbound).toContain("channelIngress: access");
    expect(inbound).toContain("contextBinding");
    expect(inbound).toContain("params.buildContext ?? buildChannelInboundEventContext");
    expect(inbound).not.toContain("runtime.channel.inbound.buildContext");
    expect(source("extensions/qa-channel/src/gateway.ts")).toContain(
      "channelRuntime?.inbound.buildContext ?? buildChannelInboundEventContext",
    );
  });

  it("preserves ingress and the chosen builder on shared paths", () => {
    const directDm = source("src/channels/direct-dm.ts");
    expect(directDm).toContain("channelIngress: params.channelIngress");
    expect(directDm).toContain(
      "const injectedBuilder = params.channelRuntime?.inbound?.buildContext",
    );
    const reflection = source("src/channels/feedback-reflection.ts");
    expect(reflection).toContain('channelIngress: "unsupported"');
    expect(reflection).toContain("buildHostChannelInboundEventContext");
  });
});
