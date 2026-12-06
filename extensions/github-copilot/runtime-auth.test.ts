import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCopilotRuntimeAuth, type QualifiedCopilotRuntimeAuth } from "./runtime-auth.js";

describe("resolveCopilotRuntimeAuth", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

  it("uses only the request qualification across runtime copies, even if the cache misses", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ambientFetch = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", ambientFetch);
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ endpoints: { api: "https://api.business.githubcopilot.com" } }),
    );
    const input = { githubToken: "qualified-synthetic-token", env: {} };
    let qualifiedScope: QualifiedCopilotRuntimeAuth | undefined;
    await resolveCopilotRuntimeAuth({
      ...input,
      fetchImpl,
      onQualified(scope) {
        qualifiedScope = scope;
      },
    });
    expect(qualifiedScope).toBeDefined();
    if (!qualifiedScope) {
      throw new Error("Missing request qualification");
    }

    vi.resetModules();
    const runtime = await import("./runtime-auth.js");
    expect(runtime.resolveCopilotRuntimeAuth).not.toBe(resolveCopilotRuntimeAuth);
    const resolve = () =>
      runtime.resolveCopilotRuntimeAuth({ ...input, reuseValidatedMs: 120_000 });
    expect(await qualifiedScope(resolve)).toMatchObject({
      baseUrl: "https://api.business.githubcopilot.com",
    });
    await expect(
      qualifiedScope(() =>
        runtime.resolveCopilotRuntimeAuth({ ...input, githubToken: "other-token" }),
      ),
    ).rejects.toThrow("qualified Copilot account route is no longer available");
    vi.setSystemTime(Date.now() + 120_000);
    await expect(qualifiedScope(resolve)).rejects.toThrow(
      "qualified Copilot account route is no longer available",
    );
    expect(ambientFetch).not.toHaveBeenCalled();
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
