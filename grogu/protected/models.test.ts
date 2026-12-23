import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { CopilotRuntimeAuthError } from "../../extensions/github-copilot/runtime-auth-error.js";
import { bindGithubCopilotToken } from "../../src/plugin-sdk/github-copilot-domain.js";
import { LiveModelCatalogHttpError } from "../../src/plugin-sdk/provider-catalog-live-runtime.js";
import { ProtectedError } from "./errors.js";
import { createProtectedCopilotModelLookup, ProtectedCopilotLookupError } from "./models.js";
import { turnErrorIssue } from "./turn-diagnostics.js";

const individual = "https://api.individual.githubcopilot.com";
const business = "https://api.business.githubcopilot.com";
const member = {
  profileId: "member",
  signal: new AbortController().signal,
  revalidate: async () => {},
};
const credential = { accessToken: bindGithubCopilotToken("synthetic-token", "github.com") };

function fixture() {
  const calls: string[] = [];
  const state = {
    baseUrl: individual,
    model: "first",
    hidden: false,
    denyAccount: false,
    denyCatalog: false,
    accountFailures: [] as Error[],
    catalogFailures: [] as Error[],
    catalogReplies: [] as Promise<void>[],
    accountReady: Promise.resolve(),
  };
  const lookup = createProtectedCopilotModelLookup(async () => ({
    CopilotRuntimeAuthError,
    async resolveCopilotRuntimeAuth({ githubToken }) {
      calls.push("account");
      await state.accountReady;
      const failure = state.accountFailures.shift();
      if (failure) {
        throw failure;
      }
      if (state.denyAccount) {
        throw new CopilotRuntimeAuthError({ reason: "http_error", status: 403 });
      }
      return { apiKey: githubToken, baseUrl: state.baseUrl, source: "synthetic" };
    },
    async fetchCopilotModelCatalog({ baseUrl }) {
      calls.push(baseUrl);
      const failure = state.catalogFailures.shift();
      if (failure) {
        throw failure;
      }
      if (state.denyCatalog) {
        throw new LiveModelCatalogHttpError("github-copilot", 401);
      }
      await state.catalogReplies.shift();
      return [
        {
          id: state.model,
          name: baseUrl,
          api: "openai-responses",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 4096,
          maxTokens: 1024,
        },
      ];
    },
    isCopilotCatalogModelVisible: () => !state.hidden,
    getCopilotCatalogVendor: () => undefined,
    getCopilotCatalogContextSizes: () => undefined,
  }));
  return { lookup, state, calls };
}

void test("a failed catalog probe retries only after account confirmation and logs no provider text", async (t) => {
  const warn = t.mock.method(console, "warn", (_tag: string, _value: string) => {});
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { lookup, state, calls } = fixture();
  await lookup(credential, member);
  calls.length = 0;
  t.mock.timers.tick(60_001);
  state.catalogFailures.push(
    new TypeError("fetch failed", { cause: new Error("ECONNRESET sensitive content") }),
  );
  assert.equal((await lookup(credential, member))[0]?.model.id, "first");
  assert.deepEqual(calls, [individual, "account", individual]);
  assert.deepEqual(
    warn.mock.calls.map(({ arguments: args }) => args),
    [
      [
        "[protected-copilot-model-lookup]",
        '{"stage":"catalog","errorClass":"network","retry":true}',
      ],
    ],
  );
});

void test("account and catalog failures share one retry, and HTTP denials are not retried", async (t) => {
  const warn = t.mock.method(console, "warn", (_tag: string, _value: string) => {});
  const { lookup, state, calls } = fixture();
  state.accountFailures.push(new CopilotRuntimeAuthError({ reason: "http_error", status: 503 }));
  state.catalogFailures.push(new LiveModelCatalogHttpError("github-copilot", 502));
  await assert.rejects(lookup(credential, member), {
    code: "provider_failed",
    message: "GitHub Copilot returned HTTP 502 while loading the model list.",
    diagnostic: 'copilot-model-lookup:{"stage":"catalog","errorClass":"http","status":502}',
  });
  assert.deepEqual(calls.splice(0), ["account", "account", individual]);

  state.catalogFailures.push(new LiveModelCatalogHttpError("github-copilot", 403));
  await assert.rejects(lookup(credential, member), { code: "provider_auth_failed" });
  assert.deepEqual(calls, ["account", individual]);
  assert.deepEqual(
    warn.mock.calls.map(({ arguments: args }) => JSON.parse(args[1])),
    [
      { stage: "account", errorClass: "http", status: 503, retry: true },
      { stage: "catalog", errorClass: "http", status: 502, retry: false },
      { stage: "catalog", errorClass: "http", status: 403, retry: false },
    ],
  );
});

void test("a failed Copilot account retry retains a bounded network reason", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { lookup, state } = fixture();
  const failedFetch = () =>
    new TypeError("fetch failed", { cause: new Error("ECONNRESET private endpoint") });
  state.accountFailures.push(failedFetch(), failedFetch());

  await assert.rejects(lookup(credential, member), {
    code: "provider_failed",
    diagnostic: 'copilot-model-lookup:{"stage":"account","errorClass":"network"}',
  });
});

void test("a Copilot account timeout names the lookup and its cause in the turn issue", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { lookup, state } = fixture();
  state.accountFailures.push(new CopilotRuntimeAuthError({ reason: "timeout", timeoutMs: 10_000 }));

  await assert.rejects(lookup(credential, member), (error: unknown) => {
    assert.ok(error instanceof ProtectedError);
    assert.equal(error.code, "provider_failed");
    assert.deepEqual(turnErrorIssue(error, "admission"), {
      phase: "provider_request",
      reason: "timeout",
      summary:
        "GitHub Copilot timed out while checking the Copilot account. Check the network connection, then send again.",
    });
    return true;
  });
});

void test("every Copilot lookup stage and failure kind keeps a specific turn reason", () => {
  const issues = (
    [
      [{ stage: "account", errorClass: "timeout" }, "timeout", undefined],
      [{ stage: "catalog", errorClass: "network" }, "server_error", undefined],
      [{ stage: "account", errorClass: "http", status: 401 }, "auth", 401],
      [{ stage: "catalog", errorClass: "http", status: 429 }, "rate_limit", 429],
      [{ stage: "catalog", errorClass: "http", status: 503 }, "server_error", 503],
      [{ stage: "account", errorClass: "http", status: 404 }, "http_error", 404],
      [{ stage: "account", errorClass: "other" }, "server_error", undefined],
      [{ stage: "catalog", errorClass: "http" }, "server_error", undefined],
    ] as const
  ).map(([failure, reason, httpStatus]) => {
    const issue = turnErrorIssue(new ProtectedCopilotLookupError(failure), "admission");
    assert.equal(issue.phase, "provider_request");
    assert.equal(issue.reason, reason);
    assert.equal(issue.httpStatus, httpStatus);
    return issue.summary;
  });
  for (const summary of issues) {
    assert.match(
      summary,
      /^GitHub Copilot .+ while (checking the Copilot account|loading the model list)\./u,
    );
  }
});

void test("a later lookup overlaps both live checks and keeps no stale model or grant", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { lookup, state, calls } = fixture();
  assert.equal((await lookup(credential, member))[0]?.model.id, "first");
  assert.deepEqual(calls.splice(0), ["account", individual]);
  t.mock.timers.tick(60_001);
  const hold = Promise.withResolvers<void>();
  state.accountReady = hold.promise;
  state.hidden = true;
  const repeated = lookup(credential, member);
  await setImmediate();
  try {
    assert.deepEqual(calls.toSorted(), [individual, "account"].toSorted());
  } finally {
    hold.resolve();
  }
  assert.deepEqual(await repeated, []);
  state.hidden = false;
  state.baseUrl = business;
  t.mock.timers.tick(60_001);
  const moved = await lookup(credential, member);
  assert.equal(moved[0]?.model.label, business);
  assert.equal(moved[0]?.baseUrl, business);

  for (const source of ["denyAccount", "denyCatalog"] as const) {
    t.mock.timers.tick(60_001);
    state[source] = true;
    await assert.rejects(lookup(credential, member), { code: "provider_auth_failed" });
    state[source] = false;
    calls.length = 0;
    await lookup(credential, member);
    assert.deepEqual(calls, ["account", business], "a denial evicts the hint");
  }
});

void test("a turn within a minute reuses the confirmed account and catalog", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { lookup, state, calls } = fixture();
  await lookup(credential, member);
  calls.length = 0;
  state.denyAccount = true;
  t.mock.timers.tick(59_999);
  const reused = await lookup(credential, member, { includeVendor: true });
  assert.equal(reused[0]?.model.id, "first");
  assert.equal(reused[0]?.baseUrl, individual);
  assert.deepEqual(calls, [], "no live check within the minute");
  await lookup(credential, { ...member, profileId: "other" }).catch(() => {});
  assert.deepEqual(calls.splice(0), ["account"], "reuse never crosses profiles");
  await assert.rejects(
    lookup(credential, {
      ...member,
      revalidate: async () => {
        throw new Error("revoked");
      },
    }),
    /revoked/,
    "Alcove access is still checked on every lookup",
  );
  t.mock.timers.tick(1);
  await assert.rejects(lookup(credential, member), { code: "provider_auth_failed" });
});

void test("composer warming fills a cold catalog and refreshes it before the next turn needs it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { lookup, state, calls } = fixture();
  await lookup.warm(credential, member);
  assert.equal((await lookup(credential, member))[0]?.model.id, "first");
  assert.deepEqual(calls.splice(0), ["account", individual]);

  t.mock.timers.tick(45_000);
  await lookup.warm(credential, member);
  assert.deepEqual(calls, []);

  t.mock.timers.tick(10_000);
  const hold = Promise.withResolvers<void>();
  state.accountReady = hold.promise;
  state.model = "second";
  const refresh = lookup.warm(credential, member);
  try {
    await lookup.warm(credential, member);
    assert.equal((await lookup(credential, member))[0]?.model.id, "first");
    assert.deepEqual(calls.toSorted(), [individual, "account"].toSorted());
  } finally {
    hold.resolve();
    await refresh;
  }
  t.mock.timers.tick(6_000);
  assert.equal((await lookup(credential, member))[0]?.model.id, "second");
  assert.equal(calls.length, 2);

  t.mock.timers.tick(49_000);
  state.denyAccount = true;
  await assert.rejects(lookup.warm(credential, member), { code: "provider_auth_failed" });
  await assert.rejects(lookup(credential, member), { code: "provider_auth_failed" });
});

void test("a turn reuses a confirmed catalog while its overdue refresh is pending", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { lookup, state, calls } = fixture();
  await lookup(credential, member);
  calls.length = 0;
  t.mock.timers.tick(60_001);
  const hold = Promise.withResolvers<void>();
  state.accountReady = hold.promise;
  state.model = "second";
  const refreshes: Promise<void>[] = [];
  const turn = {
    backgroundRefresh: {
      signal: member.signal,
      track: (refresh: Promise<void>) => refreshes.push(refresh),
    },
  };
  try {
    assert.equal(
      await Promise.race([
        lookup(credential, member, turn).then((rows) => rows[0]?.model.id),
        setImmediate("blocked"),
      ]),
      "first",
    );
    assert.equal((await lookup(credential, member, turn))[0]?.model.id, "first");
    assert.deepEqual(calls.toSorted(), [individual, "account"].toSorted());
  } finally {
    hold.resolve();
    await Promise.all(refreshes);
  }
  assert.equal((await lookup(credential, member, turn))[0]?.model.id, "second");
  assert.equal(calls.length, 2, "the refresh supplied the new snapshot without a foreground read");
  await assert.rejects(
    lookup(
      credential,
      {
        ...member,
        revalidate: async () => {
          throw new Error("revoked");
        },
      },
      turn,
    ),
    /revoked/,
  );
});

void test("a late composer warm cannot restore a catalog after Send receives a provider denial", async () => {
  for (const deniedBy of ["catalog", "inference"] as const) {
    const { lookup, state, calls } = fixture();
    const hold = Promise.withResolvers<void>();
    state.catalogReplies.push(hold.promise);
    const warm = lookup.warm(credential, member);
    try {
      await setImmediate();
      assert.deepEqual(calls, ["account", individual]);
      state.denyAccount = true;
      if (deniedBy === "inference") {
        lookup.invalidate(credential.accessToken, member.profileId);
      } else {
        await assert.rejects(lookup(credential, member), { code: "provider_auth_failed" });
      }
    } finally {
      hold.resolve();
      await warm;
    }
    await assert.rejects(lookup(credential, member), { code: "provider_auth_failed" });
  }
});

void test("route hints never cross profiles, credentials, ambient tenants, or a deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { lookup, calls } = fixture();
  await lookup({ ...credential, expiresAt: 1_100 }, member);
  calls.length = 0;
  t.mock.timers.tick(101);
  await assert.rejects(lookup({ ...credential, expiresAt: 1_100 }, member), {
    code: "provider_credential_expired",
  });
  assert.deepEqual(calls, []);
  await lookup(credential, member);
  assert.deepEqual(
    calls.splice(0),
    ["account", individual],
    "the previous credential expiry caps its hint",
  );
  await assert.rejects(
    lookup(credential, {
      ...member,
      revalidate: async () => {
        throw new Error("revoked");
      },
    }),
    /revoked/,
  );
  assert.deepEqual(calls, []);
  for (const [token, profile] of [
    [credential.accessToken, "other"],
    [bindGithubCopilotToken("different-synthetic-token", "github.com"), member.profileId],
    [bindGithubCopilotToken("enterprise", "one.ghe.com"), member.profileId],
    [bindGithubCopilotToken("enterprise", "one.ghe.com"), member.profileId],
  ] as const) {
    await lookup({ accessToken: token }, { ...member, profileId: profile });
    assert.deepEqual(calls.splice(0), ["account", individual]);
  }
  t.mock.timers.tick(300_001);
  await lookup(credential, member);
  assert.deepEqual(
    calls,
    ["account", individual],
    "even an unexpired credential needs a fresh route after five minutes",
  );
});

void test("an unbound credential follows the current ambient tenant", async (t) => {
  const previous = process.env.COPILOT_GITHUB_DOMAIN;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.COPILOT_GITHUB_DOMAIN;
    } else {
      process.env.COPILOT_GITHUB_DOMAIN = previous;
    }
  });
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const { lookup, calls } = fixture();
  const token = { accessToken: "synthetic-unbound" };
  process.env.COPILOT_GITHUB_DOMAIN = "github.com";
  await lookup(token, member);
  t.mock.timers.tick(60_001);
  await lookup(token, member);
  assert.deepEqual(calls.splice(0), ["account", individual, individual, "account"]);
  process.env.COPILOT_GITHUB_DOMAIN = "one.ghe.com";
  await lookup(token, member);
  assert.deepEqual(calls, ["account", individual]);
});
