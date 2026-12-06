import assert from "node:assert/strict";
import test from "node:test";
import { copilotTokenAlertDue, verifyCopilotPersonalAccessToken } from "./copilot-token.js";

const token = `github_pat_${"a".repeat(30)}`;
const now = Date.parse("2026-12-06T00:00:00Z");
const day = 24 * 60 * 60_000;

function github(user: Response, models = new Response("{}")) {
  const seen: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    return url.endsWith("/copilot_internal/user") ? user : models;
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

const expiring = (value: string, status = 200) =>
  new Response(
    status === 200
      ? '{"endpoints":{"api":"https://api.individual.githubcopilot.com"},"login":"synthetic-login"}'
      : null,
    {
      status,
      headers: { "github-authentication-token-expiration": value },
    },
  );

void test("a Copilot Requests PAT is verified with its GitHub expiry", async () => {
  const { fetch, seen } = github(expiring("2027-01-04 23:27:40 UTC"));
  assert.deepEqual(await verifyCopilotPersonalAccessToken(token, { fetch, now }), {
    expiresAt: Date.parse("2027-01-04T23:27:40Z"),
    login: "synthetic-login",
  });
  assert.deepEqual(seen, [
    "https://api.github.com/copilot_internal/user",
    "https://api.individual.githubcopilot.com/models",
  ]);
});

void test("pasted tokens fail with the reason the member can fix", async () => {
  const rejects = (promise: Promise<unknown>, code: string) =>
    assert.rejects(promise, (error: { code?: string }) => error.code === code);
  await rejects(
    verifyCopilotPersonalAccessToken("gho_device_token", {
      fetch: github(expiring("")).fetch,
      now,
    }),
    "model_account_token_invalid",
  );
  await rejects(
    verifyCopilotPersonalAccessToken(token, {
      fetch: github(new Response(null, { status: 401 })).fetch,
      now,
    }),
    "model_account_token_invalid",
  );
  await rejects(
    verifyCopilotPersonalAccessToken(token, {
      fetch: github(expiring("2026-12-05 00:00:00 UTC", 401)).fetch,
      now,
    }),
    "model_account_token_expired",
  );
  await rejects(
    verifyCopilotPersonalAccessToken(token, {
      fetch: github(new Response(null, { status: 404 })).fetch,
      now,
    }),
    "model_account_token_permission",
  );
  await rejects(
    verifyCopilotPersonalAccessToken(token, {
      fetch: github(expiring("2027-01-04 23:27:40 UTC"), new Response(null, { status: 403 })).fetch,
      now,
    }),
    "model_account_token_permission",
  );
});

void test("each expiry alert fires once in the hour it is crossed", () => {
  const expiresAt = now + 14 * day;
  assert.equal(copilotTokenAlertDue(expiresAt, now), 14);
  assert.equal(copilotTokenAlertDue(expiresAt, now + 60 * 60_000), undefined);
  assert.equal(copilotTokenAlertDue(expiresAt, now + 11 * day + 1), 3);
  assert.equal(copilotTokenAlertDue(expiresAt, now + 13 * day + 30 * 60_000), 1);
  assert.equal(copilotTokenAlertDue(expiresAt, expiresAt), 0);
  assert.equal(copilotTokenAlertDue(expiresAt, now + 5 * day), undefined);
  assert.equal(
    copilotTokenAlertDue(expiresAt, now + 3 * 60 * 60_000, 3 * 60 * 60_000 + 1),
    14,
    "a late sweep covers the span since the previous one",
  );
});
