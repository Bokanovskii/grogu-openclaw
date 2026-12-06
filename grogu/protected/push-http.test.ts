import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { mock, test } from "node:test";
import { root } from "../../src/infra/fs-safe.js";
import { withBoundWebPushSubscriptions } from "../../src/infra/push-web.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("members manage their own push devices and only the owner receives request pushes", async (t) => {
  const sendNotification = mock.fn(
    async (_subscription: unknown, _payload: string, _options?: unknown) => ({
      statusCode: 201,
    }),
  );
  const mocked = mock.module("web-push", {
    defaultExport: {
      generateVAPIDKeys: () => ({ publicKey: "synthetic-public", privateKey: "synthetic-private" }),
      setVapidDetails() {},
      sendNotification,
    },
  });
  t.after(() => mocked.restore());
  const { createProtectedHttp } = await import("./http.js");
  const stateDir = path.resolve(".artifacts", `protected-push-test-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const scope = await useTestStorageKey(t, stateDir);
  scope.defer(() => rm(stateDir, { recursive: true, force: true }));
  const issuer = "https://access.example";
  const ownerSubject = "00000000-0000-4000-8000-000000000001";
  const otherSubject = "00000000-0000-4000-8000-000000000002";
  const developmentSubject = "00000000-0000-4000-8000-000000000003";
  const removedSubject = "00000000-0000-4000-8000-000000000004";
  const subjects = [ownerSubject, otherSubject, developmentSubject, removedSubject];
  const expiresAt = Date.now() + 60_000;
  await migrateProtectedSubjects(stateDir, { issuer, subjects });
  const app = createProtectedHttp({
    origin: "https://alcove.example",
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: subjects },
    ownerSubject,
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => ({
      issuer,
      kind: request.headers.get("x-test-subject") === developmentSubject ? "development" : "human",
      subject: request.headers.get("x-test-subject") ?? otherSubject,
      sessionId: `session-${request.headers.get("x-test-subject") ?? otherSubject}`,
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {
        assert.fail("A push request must not start a model.");
      },
      async steer() {
        assert.fail("A push request must not steer a model.");
      },
    },
  });
  scope.defer(async () => {
    await app.shutdown();
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
  });
  const call = (
    pathname: string,
    method: "GET" | "POST",
    subject: string,
    data?: object,
    capabilities = "member-push-v1",
  ) =>
    app.fetch(
      new Request(`https://alcove.example${pathname}`, {
        method,
        headers: {
          origin: "https://alcove.example",
          "x-test-subject": subject,
          "x-alcove-capabilities": capabilities,
          ...(data ? { "content-type": "application/json" } : {}),
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      }),
    );
  const subscription = {
    endpoint: "https://push.example.invalid/device",
    keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
  };
  const memberSubscription = {
    endpoint: "https://push.example.invalid/member",
    keys: { p256dh: "synthetic-member-key", auth: "synthetic-member-auth" },
  };
  const api = "/api/protected/v1";
  const me = async (subject: string, capabilities?: string) =>
    (await (await call(`${api}/me`, "GET", subject, undefined, capabilities)).json()).capabilities;
  assert.equal((await me(otherSubject)).push, true);
  assert.equal((await me(otherSubject, "")).push, undefined);
  assert.equal((await me(developmentSubject)).push, undefined);
  assert.equal((await call(`${api}/push/key`, "GET", otherSubject, undefined, "")).status, 404);
  assert.equal(
    (await call(`${api}/push/subscribe`, "POST", otherSubject, memberSubscription, "")).status,
    404,
  );
  for (const [route, method] of [
    ["key", "GET"],
    ["subscribe", "POST"],
    ["unsubscribe", "POST"],
  ] as const) {
    const data = method === "POST" ? memberSubscription : undefined;
    const refused = await call(`${api}/push/${route}`, method, developmentSubject, data);
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).error.code, "push_unavailable");
  }
  assert.deepEqual(await (await call(`${api}/push/key`, "GET", otherSubject)).json(), {
    publicKey: "synthetic-public",
  });
  assert.equal(
    (await call(`${api}/admin/push/subscribe`, "POST", otherSubject, memberSubscription)).status,
    403,
  );
  const subscribe = async (subject: string, data: object, route = "push/subscribe") => {
    const response = await call(`${api}/${route}`, "POST", subject, data);
    assert.equal(response.status, 200);
    return (await response.json()).subscriptionId;
  };
  const unsubscribe = async (subject: string, endpoint: string) =>
    (await (await call(`${api}/push/unsubscribe`, "POST", subject, { endpoint })).json()).removed;
  assert.equal(typeof (await subscribe(otherSubject, memberSubscription)), "string");
  assert.equal(await unsubscribe(otherSubject, memberSubscription.endpoint), true);
  assert.equal(await unsubscribe(otherSubject, memberSubscription.endpoint), false);
  await subscribe(otherSubject, memberSubscription);
  await subscribe(ownerSubject, subscription, "admin/push/subscribe");
  assert.equal(await unsubscribe(otherSubject, subscription.endpoint), false);

  const statusCaps = "member-push-v1,push-status-v1";
  const status = async (subject: string, endpoint: string, route = "push/status") => {
    const response = await call(`${api}/${route}`, "POST", subject, { endpoint }, statusCaps);
    assert.equal(response.status, 200);
    return await response.json();
  };
  assert.equal((await me(otherSubject, statusCaps)).pushStatus, true);
  assert.equal((await me(otherSubject)).pushStatus, undefined);
  assert.equal(
    (await call(`${api}/push/status`, "POST", otherSubject, memberSubscription)).status,
    404,
  );
  assert.deepEqual(await status(otherSubject, memberSubscription.endpoint), { registered: true });
  // Another profile's endpoint and unknown endpoints both read as not registered.
  assert.deepEqual(await status(otherSubject, subscription.endpoint), { registered: false });
  assert.deepEqual(await status(otherSubject, "https://push.example.invalid/unknown"), {
    registered: false,
  });
  assert.deepEqual(await status(ownerSubject, subscription.endpoint, "admin/push/status"), {
    registered: true,
  });
  assert.equal(
    (
      await call(
        `${api}/admin/push/status`,
        "POST",
        otherSubject,
        { endpoint: memberSubscription.endpoint },
        statusCaps,
      )
    ).status,
    403,
  );
  // Status is read-only: the member's binding survives repeated checks.
  assert.deepEqual(await status(otherSubject, memberSubscription.endpoint), { registered: true });

  await subscribe(removedSubject, {
    endpoint: "https://push.example.invalid/removed",
    keys: { p256dh: "synthetic-removed-key", auth: "synthetic-removed-auth" },
  });
  const people = (await (await call(`${api}/admin/people`, "GET", ownerSubject)).json())
    .people as Array<{ id: string; subject?: string; profileId?: string }>;
  const removed = people.find((person) => person.subject === removedSubject);
  assert.ok(removed?.profileId);
  const removal = await call(`${api}/admin/people/${removed.id}/remove`, "POST", ownerSubject);
  assert.equal(removal.status, 200, await removal.clone().text());
  await withBoundWebPushSubscriptions(stateDir, (subscriptions) => {
    assert.deepEqual(
      subscriptions.map((entry) => entry.endpoint).toSorted(),
      [memberSubscription.endpoint, subscription.endpoint].toSorted(),
    );
    return undefined;
  });
  const request = {
    email: "applicant@example.invalid",
    name: "Synthetic applicant",
    note: "Private synthetic note",
  };
  assert.equal((await call("/request-access/api", "POST", otherSubject, request)).status, 201);
  assert.equal((await call("/request-access/api", "POST", otherSubject, request)).status, 201);
  await app.shutdown();
  assert.deepEqual(
    sendNotification.mock.calls.map(
      (entry) => (entry.arguments[0] as { endpoint: string }).endpoint,
    ),
    [subscription.endpoint],
  );
  const payload = JSON.parse(String(sendNotification.mock.calls[0]?.arguments[1]));
  assert.deepEqual(payload, {
    title: "Alcove",
    body: "A request needs review.",
    tag: "access-request",
    url: "/settings/admin",
  });
  assert.deepEqual(sendNotification.mock.calls[0]?.arguments[2], {
    TTL: 86_400,
    urgency: "high",
    timeout: 10_000,
  });
});
