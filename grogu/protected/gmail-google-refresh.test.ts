import assert from "node:assert/strict";
import { test } from "node:test";
import { createGmailGoogleOfflineRefresh } from "./gmail-google-oauth.js";

const TOKEN = "https://oauth2.googleapis.com/token";
const GMAIL = "https://www.googleapis.com/auth/gmail.messages.readonly";
const clientId = "synthetic.apps.googleusercontent.com";
const clientSecret = "synthetic+secret&";
const refreshToken = "synthetic+refresh&";

function fixture(reply: Response | (() => Promise<Response>)) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (target, init) => {
    requests.push({ url: String(target), init });
    return typeof reply === "function" ? reply() : reply;
  };
  const refresh = createGmailGoogleOfflineRefresh({ clientId, clientSecret, fetchImpl });
  return {
    requests,
    run: () => refresh({ refreshToken, signal: new AbortController().signal }),
  };
}

test("refresh accepts Google's time-limited refresh replies and extra granted scopes", async () => {
  const before = Date.now();
  const f = fixture(
    Response.json({
      access_token: "synthetic-bearer",
      token_type: "Bearer",
      expires_in: 3599,
      refresh_token_expires_in: 604_799,
      scope: `openid ${GMAIL} https://www.googleapis.com/auth/userinfo.email profile`,
      id_token: "synthetic.id.token",
    }),
  );
  const result = await f.run();
  assert.equal(result.outcome, "refreshed");
  assert.equal(result.credential.accessToken, "synthetic-bearer");
  assert.ok(result.credential.expiresAt >= before + 3_599_000);
  assert.equal(Object.hasOwn(result, "rotatedRefreshToken"), false);
  assert.deepEqual(
    f.requests.map(({ url }) => url),
    [TOKEN],
  );
  const body = f.requests[0]?.init?.body;
  assert.ok(body instanceof URLSearchParams);
  assert.deepEqual(Object.fromEntries(body), {
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  });
});

test("a rotated refresh token is returned to custody", async () => {
  const result = await fixture(
    Response.json({ access_token: "a", expires_in: 60, refresh_token: "rotated" }),
  ).run();
  assert.equal(result.outcome === "refreshed" && result.rotatedRefreshToken, "rotated");
});

test("failures report a fixed phase, reason and HTTP status without provider text", async (t) => {
  const cases = {
    "revoked grant": [
      () =>
        Promise.resolve(
          Response.json(
            { error: "invalid_grant", error_description: refreshToken },
            { status: 400 },
          ),
        ),
      {
        outcome: "reauthorization_required",
        phase: "token-request",
        reason: "invalid_grant",
        httpStatus: 400,
      },
    ],
    "unknown provider error": [
      () => Promise.resolve(Response.json({ error: refreshToken }, { status: 503 })),
      { outcome: "unavailable", phase: "token-request", reason: "http-error", httpStatus: 503 },
    ],
    network: [
      () => Promise.reject(new TypeError("fetch failed")),
      { outcome: "unavailable", phase: "token-request", reason: "network" },
    ],
    "missing bearer": [
      () => Promise.resolve(Response.json({ expires_in: 60 })),
      { outcome: "unavailable", phase: "token-response", reason: "malformed", httpStatus: 200 },
    ],
    "Gmail scope removed": [
      () =>
        Promise.resolve(
          Response.json({ access_token: "a", expires_in: 60, scope: "openid email" }),
        ),
      {
        outcome: "reauthorization_required",
        phase: "token-response",
        reason: "gmail-scope-missing",
        httpStatus: 200,
      },
    ],
  } as const;
  for (const [name, [reply, expected]] of Object.entries(cases)) {
    await t.test(name, async () => {
      const result = await fixture(reply).run();
      assert.deepEqual(result, expected);
      assert.doesNotMatch(JSON.stringify(result), /synthetic\+refresh/u);
    });
  }
});
