import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { executeOpenClawStateWorker } from "../../src/state/openclaw-state-worker-store.js";
import { copilotTokenAlertDue, verifyCopilotPersonalAccessToken } from "./copilot-token.js";
import {
  captureProtectedStateWorkerContext,
  prepareProtectedSharedState,
} from "./state-worker-context.js";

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

void test("the due expiry alert is the most urgent threshold crossed", () => {
  const expiresAt = now + 14 * day;
  assert.equal(copilotTokenAlertDue(expiresAt, now - 1), undefined);
  assert.equal(copilotTokenAlertDue(expiresAt, now), 14);
  assert.equal(copilotTokenAlertDue(expiresAt, now + 5 * day), 14);
  assert.equal(copilotTokenAlertDue(expiresAt, now + 11 * day + 1), 3);
  assert.equal(copilotTokenAlertDue(expiresAt, now + 13 * day + 30 * 60_000), 1);
  assert.equal(copilotTokenAlertDue(expiresAt, expiresAt), 0);
  assert.equal(copilotTokenAlertDue(expiresAt, expiresAt + day), undefined);
});

void test("sent alerts are recorded and pruned through the protected state worker", async (t) => {
  const home = path.resolve(".artifacts", `copilot-token-alerts-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "key");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
  const previous = {
    state: process.env.OPENCLAW_STATE_DIR,
    key: process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE,
  };
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyPath;
  t.after(async () => {
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
    for (const [name, value] of [
      ["OPENCLAW_STATE_DIR", previous.state],
      ["OPENCLAW_PROTECTED_STORAGE_KEY_FILE", previous.key],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    await rm(home, { recursive: true, force: true });
  });
  await prepareProtectedSharedState(stateDir, () => {});
  const worker = captureProtectedStateWorkerContext(stateDir);
  const alert = { profileId: "synthetic-profile", expiresAt: now + 3 * day, daysLeft: 3 };
  const sent = (daysLeft: number) =>
    executeOpenClawStateWorker(worker, {
      type: "protectedCopilotTokenAlerts.sent",
      input: { ...alert, daysLeft },
    });

  assert.equal(await sent(3), false);
  await executeOpenClawStateWorker(worker, {
    type: "protectedCopilotTokenAlerts.record",
    input: { ...alert, now },
  });
  assert.equal(await sent(14), true);
  assert.equal(await sent(1), false);
  await executeOpenClawStateWorker(worker, {
    type: "protectedCopilotTokenAlerts.prune",
    input: alert.expiresAt + day,
  });
  assert.equal(await sent(14), false);
});
