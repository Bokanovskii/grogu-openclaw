import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createCronScriptRuntimeFixture } from "./trigger-script.test-helpers.js";

describe("cron script output boundary", () => {
  it.each([
    { mode: "trigger", channel: "return" },
    { mode: "trigger", channel: "json" },
    { mode: "payload", channel: "return" },
    { mode: "payload", channel: "json" },
  ] as const)(
    "rejects a truncated $channel result for $mode without settling stale output",
    async ({ mode, channel }) => {
      const config: OpenClawConfig = { tools: { codeMode: { maxOutputBytes: 12288 } } };
      const runtime = createCronScriptRuntimeFixture({
        config,
        prepareRuntime: async () => ({
          context: { config, agentId: "main", sessionKey: "cron:synthetic:trigger" },
          createTools: async () => [],
        }),
      });
      const input = {
        jobId: "synthetic-output-limit",
        script:
          'json({fire: false, notify: "stale", state: {cursor: "stale"}}); ' +
          'const current = {fire: true, message: "x".repeat(12288), notify: "x".repeat(12288), state: {cursor: "current"}}; ' +
          (channel === "return" ? "return current;" : "json(current);"),
        state: null,
        toolsAllow: [],
      };
      const result = await (mode === "trigger"
        ? runtime.evaluateTrigger(input)
        : runtime.executePayload(input));
      expect(result).toEqual({
        kind: "error",
        code: "output_limit_exceeded",
        error: `cron ${mode === "trigger" ? "trigger" : "script payload"} result was truncated; return a smaller complete result`,
      });
    },
  );

  it.each(["trigger", "payload"] as const)(
    "accepts a complete returned %s decision despite oversized diagnostic output",
    async (mode) => {
      const config: OpenClawConfig = { tools: { codeMode: { maxOutputBytes: 12288 } } };
      const runtime = createCronScriptRuntimeFixture({
        config,
        prepareRuntime: async () => ({
          context: { config, agentId: "main", sessionKey: "cron:synthetic:trigger" },
          createTools: async () => [],
        }),
      });
      const input = {
        jobId: "synthetic-complete-result",
        script: 'text("x".repeat(12288)); return {fire: false, state: {cursor: "current"}};',
        state: null,
        toolsAllow: [],
      };
      const result = await (mode === "trigger"
        ? runtime.evaluateTrigger(input)
        : runtime.executePayload(input));
      expect(result).toEqual(
        mode === "trigger"
          ? { kind: "evaluated", fire: false, state: { cursor: "current" } }
          : { kind: "completed", stateChanged: true, state: { cursor: "current" } },
      );
    },
  );
});
