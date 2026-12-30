import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import { measureStorageLimits } from "./capacity.js";
import { createProtectedHttp } from "./http.js";
import { openProtectedMemberFilesRoot } from "./member-files.js";
import { protectedMaxFileBytes } from "./settings.js";
import { admitSyntheticReply } from "./sharing-fixture.test-support.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

// Keep this state root in its own test process, as the protected service does.
void test("deleting a chat counts its uploads and keeps or removes them as chosen", async (t) => {
  const ownDir = path.resolve(".artifacts", `protected-delete-uploads-${randomUUID()}`);
  const usersDir = path.join(ownDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const memberFiles = await openProtectedMemberFilesRoot(ownDir);
  await chmod(path.dirname(memberFiles.rootReal), 0o750);
  await chmod(memberFiles.rootReal, 0o750);
  const scope = await useTestStorageKey(t, ownDir);
  scope.defer(() => rm(ownDir, { recursive: true, force: true }));
  scope.defer(async () => {
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: ownDir }),
    );
  });
  await prepareProtectedSharedState(ownDir, () => {});
  const origin = "https://delete-uploads.example";
  await migrateProtectedSubjects(ownDir, { issuer: origin, subjects: ["alice"] });
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: origin,
    directory: { issuer: origin, allowedSubjects: ["alice"] },
    stateDir: ownDir,
    usersRoot: await root(usersDir),
    maxChatsPerUser: 10,
    maxFileBytes: protectedMaxFileBytes,
    storageLimits: measureStorageLimits(ownDir),
    verifyIdentity: async () => ({
      issuer: origin,
      subject: "alice",
      kind: "human",
      sessionId: "synthetic-alice",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    turns: {
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          attachments: { inputs: ["text", "image"], maxImages: 2 },
        },
      ],
      async run(turn) {
        await (
          await admitSyntheticReply(turn)
        )("Received");
      },
    },
  });
  scope.defer(() => app.shutdown());
  let profile = "";
  const call = async (method: string, route: string, data?: object, version?: string) => {
    const form = data instanceof FormData;
    const response = await app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        method,
        headers: {
          origin,
          cookie: "alice",
          ...(data && !form && { "content-type": "application/json" }),
          ...(profile && { "x-grogu-profile": profile }),
          ...(version && { "if-match": version }),
        },
        ...(data && { body: form ? data : JSON.stringify(data) }),
      }),
    );
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return body;
  };
  profile = JSON.parse(await call("GET", "/me")).user.id;
  const names = async () =>
    JSON.parse(await call("GET", "/artifacts"))
      .artifacts.map((artifact: { name: string }) => artifact.name)
      .toSorted();
  const uploadChat = async () => {
    const requestId = randomUUID();
    const form = new FormData();
    form.set("turn", JSON.stringify({ provider: "sparky", text: "Read these", requestId }));
    form.append("file", new File([new Uint8Array([0, 255, 1])], "Mietvertrag März (1).pdf"));
    form.append("file", new File([new Uint8Array([0, 255, 2])], "合同.pdf"));
    assert.match(await call("POST", "/first-turns", form), /"type":"done"/u);
    const { chat } = JSON.parse(await call("GET", `/first-turns/${requestId}`));
    const preview = JSON.parse(await call("GET", `/chats/${chat.id}/delete-preview`));
    assert.equal(preview.exclusiveArtifacts, 2);
    return { route: `/chats/${chat.id}`, version: chat.version, preview };
  };

  const removed = await uploadChat();
  const deletion = JSON.parse(
    await call(
      "DELETE",
      removed.route,
      { artifactRetention: "delete-exclusive", expectedPreviewVersion: removed.preview.version },
      removed.version,
    ),
  );
  assert.deepEqual([deletion.deletedArtifacts, deletion.retainedArtifacts], [2, 0]);
  assert.deepEqual(await names(), []);

  const kept = await uploadChat();
  await call("DELETE", kept.route, undefined, kept.version);
  const [original, fallback, ...others] = await names();
  assert.equal(original, "Mietvertrag-Marz-1.pdf");
  assert.match(fallback, /^attachment-[a-f0-9-]{36}\.bin$/u);
  assert.deepEqual(others, []);
});
