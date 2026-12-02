import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCopilotRuntimeAuth } from "./runtime-auth.js";

describe("resolveCopilotRuntimeAuth", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses a recent account check only for callers that opt in", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ endpoints: { api: "https://api.business.githubcopilot.com" } }),
    );
    const resolve = (reuseValidatedMs?: number) =>
      resolveCopilotRuntimeAuth({
        githubToken: "reuse-token",
        env: {},
        fetchImpl,
        ...(reuseValidatedMs === undefined ? {} : { reuseValidatedMs }),
      });

    await resolve();
    expect(await resolve(60_000)).toEqual({
      apiKey: "reuse-token",
      source: "validated:https://api.github.com/copilot_internal/user",
      baseUrl: "https://api.business.githubcopilot.com",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await resolve();
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 60_001);
    await resolve(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("shares a confirmed account with a separately loaded copy of this module", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
    await resolveCopilotRuntimeAuth({ githubToken: "shared-token", env: {}, fetchImpl });
    vi.resetModules();
    const separate = await import("./runtime-auth.js");
    expect(separate.resolveCopilotRuntimeAuth).not.toBe(resolveCopilotRuntimeAuth);
    await separate.resolveCopilotRuntimeAuth({
      githubToken: "shared-token",
      env: {},
      fetchImpl,
      reuseValidatedMs: 60_000,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("forgets an account that GitHub rejects", async () => {
    let status = 200;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      status === 200 ? Response.json({}) : new Response(null, { status }),
    );
    const resolve = (reuseValidatedMs?: number) =>
      resolveCopilotRuntimeAuth({
        githubToken: "revoked-token",
        env: {},
        fetchImpl,
        reuseValidatedMs,
      });

    await resolve();
    status = 401;
    await expect(resolve()).rejects.toMatchObject({ status: 401 });
    await expect(resolve(60_000)).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
