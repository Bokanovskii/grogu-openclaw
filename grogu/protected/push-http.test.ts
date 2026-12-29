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
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("members manage their own push devices and only the owner receives request pushes", async (t) => {
  let storageRejection: number | undefined;
  const sendNotification = mock.fn(
    async (
      subscription: { endpoint: string },
      _payload: string,
      _options?: { timeout?: number },
    ) => {
      if (subscription.endpoint.endsWith("/expired")) {
        throw Object.assign(new Error("private expired response"), { statusCode: 410 });
      }
      if (subscription.endpoint.endsWith("/offline")) {
        throw new Error("private transport failure");
      }
      if (storageRejection) {
        throw Object.assign(new Error("private rejection response"), {
          statusCode: storageRejection,
        });
      }
      return { statusCode: 201 };
    },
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
  await prepareProtectedSharedState(stateDir, () => {});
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
    profile?: string,
  ) =>
    app.fetch(
      new Request(`https://alcove.example${pathname}`, {
        method,
        headers: {
          origin: "https://alcove.example",
          "x-test-subject": subject,
          ...(profile === undefined ? {} : { "x-grogu-profile": profile }),
          ...(data ? { "content-type": "application/json" } : {}),
        },
        ...(data
          ? { body: JSON.stringify(data) }
          : method === "POST" && pathname.endsWith("/push/test")
            ? { body: new Uint8Array(0) }
            : {}),
      }),
    );
  const subscription = {
    endpoint: "https://web.push.apple.com/device",
    keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
  };
  const memberSubscription = {
    endpoint: "https://push.example.invalid/member",
    keys: { p256dh: "synthetic-member-key", auth: "synthetic-member-auth" },
  };
  const api = "/api/protected/v1";
  const me = async (subject: string) => {
    const response = await call(`${api}/me`, "GET", subject);
    assert.equal(response.status, 200);
    return (await response.json()).capabilities;
  };
  assert.equal((await me(otherSubject)).push, true);
  assert.equal((await me(developmentSubject)).push, undefined);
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

  const status = async (subject: string, endpoint: string, route = "push/status") => {
    const response = await call(`${api}/${route}`, "POST", subject, { endpoint });
    assert.equal(response.status, 200);
    return await response.json();
  };
  assert.equal((await me(otherSubject)).pushStatus, true);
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
      await call(`${api}/admin/push/status`, "POST", otherSubject, {
        endpoint: memberSubscription.endpoint,
      })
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
  const ownerMe = await (await call(`${api}/me`, "GET", ownerSubject)).json();
  assert.equal(ownerMe.capabilities.ownerPushTest, true);
  assert.equal((await me(otherSubject)).ownerPushTest, undefined);
  assert.equal((await me(developmentSubject)).ownerPushTest, undefined);
  const directTest = `${api}/admin/push/test`;
  assert.equal((await call(directTest, "POST", otherSubject)).status, 403);
  assert.equal((await call(directTest, "POST", ownerSubject)).status, 403);
  assert.equal(
    (await call(directTest, "POST", ownerSubject, undefined, removed.profileId)).status,
    403,
  );
  assert.equal((await call(directTest, "POST", ownerSubject, {}, ownerMe.user.id)).status, 413);
  assert.equal(sendNotification.mock.callCount(), 0);

  const expiredEndpoint = "https://web.push.apple.com/expired";
  const offlineEndpoint = "https://fcm.googleapis.com/fcm/send/offline";
  await subscribe(
    ownerSubject,
    { ...subscription, endpoint: expiredEndpoint },
    "admin/push/subscribe",
  );
  await subscribe(
    ownerSubject,
    { ...subscription, endpoint: offlineEndpoint },
    "admin/push/subscribe",
  );
  const sendTest = () => call(directTest, "POST", ownerSubject, undefined, ownerMe.user.id);
  const responses = await Promise.all([sendTest(), sendTest()]);
  assert.deepEqual(responses.map((response) => response.status).toSorted(), [200, 429]);
  const result = await responses.find((response) => response.status === 200)?.json();
  assert.deepEqual(
    result?.results.toSorted((a: { status: number }, b: { status: number }) => a.status - b.status),
    [
      { provider: "fcm", status: null, outcome: "failed" },
      { provider: "apple", status: 201, outcome: "accepted" },
      { provider: "apple", status: 410, outcome: "expired" },
    ],
  );
  assert.equal((await sendTest()).status, 429);
  assert.deepEqual(
    sendNotification.mock.calls.map(({ arguments: [device] }) => device.endpoint).toSorted(),
    [subscription.endpoint, expiredEndpoint, offlineEndpoint].toSorted(),
  );
  for (const {
    arguments: [, testPayload, options],
  } of sendNotification.mock.calls) {
    assert.deepEqual(JSON.parse(testPayload), { tag: "owner-push-test" });
    assert.deepEqual(options, { TTL: 86_400, urgency: "high", timeout: 10_000 });
  }
  assert.deepEqual(await status(ownerSubject, expiredEndpoint, "admin/push/status"), {
    registered: false,
  });
  assert.equal(
    (
      await call(`${api}/admin/push/unsubscribe`, "POST", ownerSubject, {
        endpoint: offlineEndpoint,
      })
    ).status,
    200,
  );
  sendNotification.mock.resetCalls();

  const { notifyProtectedHostStorage, notifyProtectedWorkerOutage, notifyProtectedWorkerStorage } =
    await import("./push.js");
  const hostAlert = { stateDir, issuer, ownerSubject, thresholdGiB: 30 } as const;
  assert.equal(await notifyProtectedHostStorage(hostAlert), true);
  assert.equal(await notifyProtectedHostStorage({ ...hostAlert, quarantined: true }), true);
  assert.equal(
    await notifyProtectedWorkerStorage({ stateDir, issuer, ownerSubject, pressure: "critical" }),
    true,
  );
  const workerAlert = { stateDir, issuer, ownerSubject, assertCurrent() {} };
  await notifyProtectedWorkerOutage({ ...workerAlert, reason: "runtime-unavailable" });
  await notifyProtectedWorkerOutage({ ...workerAlert, reason: "filesystem-unavailable" });
  assert.deepEqual(
    sendNotification.mock.calls.map(({ arguments: [device, payload] }) => [
      device.endpoint,
      JSON.parse(payload),
    ]),
    [
      [subscription.endpoint, { tag: "host-storage-low:30" }],
      [
        subscription.endpoint,
        {
          title: "Grogubot host storage is low",
          body: "Grogubot has less than 30 GiB free. A quarantined worker disk is retained at /private/var/db/ai.grogu.member-worker/.quarantined-disk.",
          tag: "host-storage-low:30",
        },
      ],
      [subscription.endpoint, { tag: "worker-storage-low:critical" }],
      [
        subscription.endpoint,
        {
          title: "Alcove chat is unavailable",
          body: "The chat worker has not stayed ready for at least three minutes. Check the worker service on Grogubot.",
          tag: "worker-runtime-unavailable",
          url: "/",
        },
      ],
      [
        subscription.endpoint,
        {
          title: "Alcove chat is unavailable",
          body: "The chat worker disk failed its startup check and has been left stopped. Recover it through the worker installer.",
          tag: "worker-filesystem-unavailable",
          url: "/",
        },
      ],
    ],
  );
  sendNotification.mock.resetCalls();
  const logs: string[] = [];
  const stderr = t.mock.method(process.stderr, "write", (line: string) => {
    logs.push(line);
    return true;
  });
  try {
    storageRejection = 429;
    await assert.rejects(notifyProtectedHostStorage(hostAlert), /Owner push delivery failed/);
    storageRejection = undefined;
    await assert.rejects(
      notifyProtectedHostStorage({
        ...hostAlert,
        assertCurrent() {
          throw new Error("private authority failure");
        },
      }),
      /private authority failure/,
    );
  } finally {
    stderr.mock.restore();
  }
  assert.deepEqual(
    logs.map((line) => JSON.parse(line)),
    [
      {
        event: "storage-alert-push",
        tag: "host-storage-low:30",
        phase: "provider-send",
        outcome: "rejected",
        statusCodes: [429],
        attempted: 1,
        accepted: 0,
        expired: 0,
        failed: 1,
      },
      {
        event: "storage-alert-push",
        tag: "host-storage-low:30",
        phase: "device-selection",
        outcome: "failed",
        statusCodes: [],
      },
    ],
  );
  sendNotification.mock.resetCalls();

  await subscribe(
    ownerSubject,
    { ...subscription, endpoint: offlineEndpoint },
    "admin/push/subscribe",
  );
  const partialLogs: string[] = [];
  const partialStderr = t.mock.method(process.stderr, "write", (line: string) => {
    partialLogs.push(line);
    return true;
  });
  try {
    assert.equal(await notifyProtectedHostStorage(hostAlert), true);
  } finally {
    partialStderr.mock.restore();
  }
  assert.deepEqual(
    partialLogs.map((line) => JSON.parse(line)),
    [
      {
        event: "storage-alert-push",
        tag: "host-storage-low:30",
        phase: "provider-send",
        outcome: "partially-accepted",
        statusCodes: [201],
        attempted: 2,
        accepted: 1,
        expired: 0,
        failed: 1,
      },
    ],
  );
  assert.ok(
    sendNotification.mock.calls.every(
      (notification) => notification.arguments[2]?.timeout === 5_000,
    ),
  );
  assert.equal(
    (
      await call(`${api}/admin/push/unsubscribe`, "POST", ownerSubject, {
        endpoint: offlineEndpoint,
      })
    ).status,
    200,
  );
  sendNotification.mock.resetCalls();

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
