import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createProtectedMaintenance,
  isProtectedMaintenanceControl,
  protectedMaintenanceResponse,
} from "./maintenance.js";

void test("maintenance waits for accepted user settlement, but does not enroll automations", async () => {
  const owner = createProtectedMaintenance();
  const finishRequest = owner.trackUser();
  const finishTurn = owner.trackUser();
  owner.begin();
  let drained = false;
  const drain = owner.drain().then((result) => {
    drained = true;
    return result;
  });
  finishRequest();
  await Promise.resolve();
  assert.equal(drained, false);
  finishTurn();
  finishTurn();
  assert.deepEqual(await drain, { drained: true, remainingUserRequests: 0 });
  assert.deepEqual(owner.status(true), { status: "maintenance" });
});

void test("deadline ends the user drain without canceling accepted work", async () => {
  const owner = createProtectedMaintenance();
  const finish = owner.trackUser();
  const deadline = new AbortController();
  owner.begin();
  const drain = owner.drain(deadline.signal);
  deadline.abort();
  assert.deepEqual(await drain, { drained: false, remainingUserRequests: 1 });
  finish();
  assert.deepEqual(await owner.drain(), { drained: true, remainingUserRequests: 0 });
});

void test("maintenance rejection is retryable and only explicit stop and logout bypass it", async () => {
  const response = protectedMaintenanceResponse();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "3");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    error: { code: "service_maintenance", message: "The service is updating. Try again shortly." },
  });
  const request = (route: string, method = "POST") =>
    new Request(`https://synthetic.example/api/protected/v1${route}`, { method });
  assert.equal(isProtectedMaintenanceControl(request("/logout")), true);
  assert.equal(isProtectedMaintenanceControl(request("/chats/chat/runs/run/stop")), true);
  assert.equal(isProtectedMaintenanceControl(request("/chats/chat/runs/run/steer")), false);
  assert.equal(isProtectedMaintenanceControl(request("/chats/chat/runs/run/stop", "GET")), false);
});
