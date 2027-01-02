import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewayTool } from "./gateway-tool.js";

const { callGatewayToolMock } = vi.hoisted(() => ({
  callGatewayToolMock: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ ok: true })),
}));

vi.mock("./gateway.js", () => ({
  callGatewayTool: callGatewayToolMock,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

describe("gateway tool", () => {
  beforeEach(() => {
    callGatewayToolMock.mockReset();
    callGatewayToolMock.mockResolvedValue({ ok: true });
  });

  it.each(["restart", "update.run"])("rejects removed action %s", async (action) => {
    const tool = createGatewayTool();

    await expect(tool.execute?.("tool-call", { action })).rejects.toThrow(
      `Unknown action: ${action}`,
    );
    expect(callGatewayToolMock).not.toHaveBeenCalled();
  });

  it.each([["config.get", { action: "config.get" }]])(
    "forwards the abort signal for %s",
    async (method, params) => {
      const controller = new AbortController();

      await createGatewayTool().execute("tool-call", params, controller.signal);

      expect(callGatewayToolMock).toHaveBeenCalledWith(
        method,
        expect.anything(),
        expect.anything(),
        {
          signal: controller.signal,
        },
      );
    },
  );
});
