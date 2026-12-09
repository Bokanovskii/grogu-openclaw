import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { ProtectedIdentityVerifier } from "./identity.js";
import {
  hasCandidateLaneSettings,
  protectedLoopbackOwnerDigest,
  protectedLoopbackPeerHeader,
  withProtectedLoopbackOwner,
} from "./loopback-owner.js";
import { createProtectedServer } from "./server.js";
import { parseRuntimeSettings, sparkyRef } from "./settings.js";

const owner = "00000000-0000-4000-8000-000000000001";
const issuer = "https://example.cloudflareaccess.com";
const token = `alcove_loopback_owner_${randomBytes(32).toString("base64url")}`;

function verifierFor(allowed = true) {
  let accessCalls = 0;
  const access: ProtectedIdentityVerifier = async () => {
    accessCalls += 1;
    throw new Error("access");
  };
  const verify = withProtectedLoopbackOwner(access, {
    digest: protectedLoopbackOwnerDigest(token),
    issuer,
    ownerSubject: owner,
    isAllowed: ({ subject }) => allowed && subject === owner,
  });
  return { verify, accessCalls: () => accessCalls };
}

function request(headers: Record<string, string>) {
  return new Request("https://chat.example/api/protected/v1/me", {
    headers: { host: "127.0.0.1:19889", [protectedLoopbackPeerHeader]: "1", ...headers },
  });
}

void test("a loopback owner bearer resolves to the owner and every off-host shape is refused", async () => {
  const { verify, accessCalls } = verifierFor();
  const identity = await verify(request({ authorization: `Bearer ${token}` }));
  assert.equal(identity.subject, owner);
  assert.equal(identity.kind, "human");
  assert.equal(identity.candidateLane, true);
  assert.equal(identity.storageSubject, undefined);
  const refused: Record<string, string>[] = [
    { authorization: `Bearer ${token}`, [protectedLoopbackPeerHeader]: "0" },
    { authorization: `Bearer ${token}`, "cf-connecting-ip": "203.0.113.1" },
    { authorization: `Bearer ${token}`, "cf-ray": "abc" },
    { authorization: `Bearer ${token}`, host: "chat.bokanovski.com" },
    { authorization: `Bearer ${token.slice(0, -1)}A` },
  ];
  for (const headers of refused) {
    await assert.rejects(verify(request(headers)), { status: 401 });
  }
  await assert.rejects(verifierFor(false).verify(request({ authorization: `Bearer ${token}` })), {
    status: 401,
  });
  assert.equal(accessCalls(), 0);
  await assert.rejects(verify(request({})), /access/u);
  assert.equal(accessCalls(), 1);
});

void test("the listener sets the loopback peer marker itself and drops a client copy", async (t) => {
  const seen: (string | null)[] = [];
  const server = createProtectedServer("https://chat.example", async (incoming) => {
    seen.push(incoming.headers.get(protectedLoopbackPeerHeader));
    return new Response(null, { status: 204 });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    httpRequest(
      { host: "127.0.0.1", port, path: "/", headers: { [protectedLoopbackPeerHeader]: "spoof" } },
      (response) => {
        response.resume();
        response.on("end", resolve);
      },
    )
      .on("error", reject)
      .end();
  });
  assert.deepEqual(seen, ["1"]);
});

void test("candidate lane settings stay out of production and are validated", () => {
  const configuration = {
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer: issuer,
    accessAudience: "a".repeat(64),
    stateDir: "/private/isolated/state",
    allowedSubjects: [owner],
    ownerSubject: owner,
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile: "/private/isolated/secrets/copilot-requests-pat",
    storageLimits: { userBytes: 1024, globalBytes: 2048, freeFloorBytes: 1024 },
  };
  assert.equal(hasCandidateLaneSettings(parseRuntimeSettings(configuration)), false);
  const candidate = parseRuntimeSettings({
    ...configuration,
    loopbackOwnerDigest: protectedLoopbackOwnerDigest(token),
    memberWorkerEndpoint: "/private/tmp/lane/stage/control.sock",
    candidatePort: 19889,
  });
  assert.equal(hasCandidateLaneSettings(candidate), true);
  for (const extra of [
    { loopbackOwnerDigest: "A".repeat(64) },
    { memberWorkerEndpoint: "stage/control.sock" },
    { memberWorkerEndpoint: "/private/tmp/lane/other.sock" },
    { candidatePort: 19889 },
  ]) {
    assert.throws(() => parseRuntimeSettings({ ...configuration, ...extra }), /Invalid/u);
  }
  const { ownerSubject: _owner, ...withoutOwner } = configuration;
  for (const candidatePort of [19791, 80, 19889.5]) {
    assert.throws(
      () =>
        parseRuntimeSettings({
          ...configuration,
          loopbackOwnerDigest: protectedLoopbackOwnerDigest(token),
          candidatePort,
        }),
      /Invalid/u,
    );
  }
  assert.throws(
    () =>
      parseRuntimeSettings({
        ...withoutOwner,
        loopbackOwnerDigest: protectedLoopbackOwnerDigest(token),
      }),
    /Invalid/u,
  );
});
