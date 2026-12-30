import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ProtectedChatSummary } from "@openclaw/gateway-protocol/protected";
import { createCanvasDocument } from "../../src/canvas/documents.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { createTestPluginApi } from "../../src/plugin-sdk/plugin-test-api.js";
import type { OpenClawPluginToolFactory } from "../../src/plugins/tool-types.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { chatWorkingFiles, restrictChatFiles } from "./chat-files.js";
import filesPlugin from "./files/index.js";
import { createProtectedMemberArtifacts, runProtectedArtifacts } from "./member-artifacts.js";
import {
  captureProtectedStateWorkerContext,
  prepareProtectedSharedState,
} from "./state-worker-context.js";
import { useTestStorageKey } from "./storage-key.test-support.js";

void test("member artifact lifecycle keeps exact bytes, stable identities, and independent ownership", async (t) => {
  const stateDir = path.resolve(".artifacts", `member-artifacts-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await useTestStorageKey(t, stateDir);
  await prepareProtectedSharedState(stateDir, () => {});
  const { environment: env } = captureProtectedStateWorkerContext(stateDir);
  const profile = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env },
  );
  const other = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: randomUUID() },
    { env },
  );
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(await readFile(`${stateDir}.key`));
  t.after(() => encryption.dispose());
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: profile.id,
    assertCurrent() {},
    maxBytes: null,
    encryption,
  });
  t.after(() => files.dispose());
  const chatId = randomUUID();
  const secondId = randomUUID();
  const chats: ProtectedChatSummary[] = [
    { id: chatId, title: "First", selectedAgentId: "research", version: "1", updatedAt: 1 },
    { id: secondId, title: "Second", selectedAgentId: "research", version: "1", updatedAt: 1 },
  ];
  let refuse = false;
  const owner = createProtectedMemberArtifacts({
    stateDir,
    chats: {
      async list() {
        return chats;
      },
    },
    async reserve() {
      if (refuse) {
        throw new Error("Synthetic quota refusal");
      }
      return { settle() {}, rollback() {} };
    },
  });
  const scope = { profileId: profile.id, chatId, files, assertCurrent() {}, async revalidate() {} };
  await files.create(`chats/${secondId}/web-fetch/preexisting.txt`, "Existing retained file");
  const create = async (
    content: string,
    encoding: "utf8" | "base64" = "utf8",
    attachToChat = true,
  ) => {
    const result = await owner.execute(scope, {
      action: "create",
      filename: "report.txt",
      content,
      encoding,
      attachToChat,
    });
    assert.ok("artifact" in result && result.artifact.kind === "file");
    return result;
  };
  const read = async (id: string, version?: string) => {
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const result = await owner.execute(scope, {
        action: "read",
        id,
        expectedVersion: version,
        offset,
        length: 262144,
      });
      assert.ok("content" in result);
      chunks.push(Buffer.from(result.content, "base64"));
      if (result.nextOffset === undefined) {
        return Buffer.concat(chunks);
      }
      offset = result.nextOffset;
    }
  };
  const freshScope = async () => {
    const freshProfile = await ensureCanonicalUserProfileForVerifiedIdentity(
      { issuer: "https://synthetic.example", subject: randomUUID() },
      { env },
    );
    const freshFiles = await createAuthorizedUserFiles({
      usersRoot,
      profileId: freshProfile.id,
      assertCurrent() {},
      maxBytes: null,
      encryption,
    });
    t.after(() => freshFiles.dispose());
    return { ...scope, profileId: freshProfile.id, files: freshFiles };
  };
  await t.test("file updates accept unchanged fields and refuse metadata changes", async () => {
    const source = await freshScope();
    let factory: OpenClawPluginToolFactory<2> | undefined;
    filesPlugin.register(
      createTestPluginApi({
        registerTool(tool) {
          if (typeof tool === "object" && "create" in tool && tool.contextVersion === 2) {
            factory = tool;
          }
        },
      }),
    );
    assert.ok(factory);
    const tool = factory.create({
      assertInvocationCurrent() {},
      toolRuntimeBindings: { "alcove-files": { execute: owner.execute.bind(null, source) } },
    });
    assert.ok(tool && !Array.isArray(tool));
    const saved = await owner.execute(source, {
      action: "create",
      filename: "report.txt",
      encoding: "utf8",
      content: "original",
    });
    assert.ok("artifact" in saved);
    const { id, version } = saved.artifact;
    const update = { action: "update", id, expectedVersion: version, content: "updated" };
    await assert.rejects(
      tool.execute("invalid-update", { ...update, filename: "new.txt", attachToChat: false }),
      /No changes were made.*use rename.*use attach or detach/u,
    );
    const original = await owner.execute(source, { action: "read", id, expectedVersion: version });
    assert.ok("content" in original);
    assert.equal(Buffer.from(original.content, "base64").toString(), "original");
    await tool.execute("valid-update", { ...update, filename: "report.txt", attachToChat: true });
    const updated = await owner.execute(source, { action: "read", id });
    assert.ok("content" in updated);
    assert.equal(Buffer.from(updated.content, "base64").toString(), "updated");
  });

  await t.test(
    "workspace publication replaces one saved file without resending bytes",
    async () => {
      const source = await freshScope();
      const filename = "page.html";
      const workspacePath = "edited.html";
      const initial = Buffer.from(
        "<html><body>The first section gives a short overview of the invented page.</body></html>",
      );
      const revised = Buffer.from(
        "<html><body>The first section is unchanged.<section>Here is a new section for the invented page.</section></body></html>",
      );
      let loads = 0;
      const load = (bytes: Buffer) => async () => {
        loads += 1;
        return { bytes, release() {} };
      };
      const original = await owner.publishWorkspace(
        source,
        { path: workspacePath, filename },
        load(initial),
      );
      const { id, version } = original.artifact;
      const opened = await owner.readWorkspace(source, id);
      assert.deepEqual(opened, {
        file: { id, name: filename, version, size: initial.length },
        bytes: initial,
      });
      await assert.rejects(
        owner.publishWorkspace(source, { path: workspacePath, filename }, load(revised)),
        (error: Error) =>
          error.message.includes(`id "${id}"`) &&
          error.message.includes(`expectedVersion "${version}"`) &&
          error.message.includes("another name"),
      );
      assert.equal(loads, 1, "The duplicate refusal must not load the workspace file.");
      assert.deepEqual(await owner.execute(source, { action: "list" }), {
        artifacts: [original.artifact],
      });
      const update = { path: workspacePath, filename, id, expectedVersion: version };
      const updated = await owner.publishWorkspace(source, update, load(revised));
      assert.equal(updated.artifact.id, id);
      assert.deepEqual(updated.artifact.chatIds, [chatId]);
      assert.notEqual(updated.artifact.version, version);
      assert.deepEqual((await owner.readWorkspace(source, id)).bytes, revised);
      await assert.rejects(
        owner.publishWorkspace(source, update, load(initial)),
        /artifact changed/u,
      );
      await assert.rejects(
        owner.publishWorkspace(
          await freshScope(),
          { ...update, expectedVersion: updated.artifact.version },
          load(initial),
        ),
        /Artifact not found/u,
      );
      const viewer = { ...source, shared: { chatId, async holdSource() {} } };
      await assert.rejects(
        owner.publishWorkspace(
          viewer,
          { ...update, expectedVersion: updated.artifact.version },
          load(initial),
        ),
        /read-only/u,
      );
      assert.equal(loads, 2, "A rejected replacement must not load the workspace file.");
      assert.deepEqual(await owner.execute(source, { action: "list" }), {
        artifacts: [updated.artifact],
      });
    },
  );

  await t.test(
    "workspace transfer leaves other chats unblocked and checks the version again",
    async () => {
      const original = await create("original");
      assert.equal(original.artifact.kind, "file");
      const { id, version, name: filename } = original.artifact;
      const transferStarted = Promise.withResolvers<void>();
      const finishTransfer = Promise.withResolvers<void>();
      let chatLocked = false;
      const publish = owner.publishWorkspace(
        scope,
        { path: "edited.txt", filename, id, expectedVersion: version },
        async () => {
          transferStarted.resolve();
          await finishTransfer.promise;
          return { bytes: Buffer.from("stale edit"), release() {} };
        },
        async (use) => {
          assert.equal(chatLocked, false);
          chatLocked = true;
          try {
            return await use();
          } finally {
            chatLocked = false;
          }
        },
      );
      const conflict = assert.rejects(publish, /artifact changed/u);
      try {
        await transferStarted.promise;
        assert.equal(chatLocked, false);
        await owner.execute(
          { ...scope, chatId: secondId },
          {
            action: "create",
            filename: "other.txt",
            encoding: "utf8",
            content: "other chat",
          },
        );
        await owner.execute(scope, {
          action: "update",
          id,
          expectedVersion: version,
          encoding: "utf8",
          content: "newer edit",
        });
      } finally {
        finishTransfer.resolve();
      }
      await conflict;
      assert.equal((await read(id)).toString(), "newer edit");
    },
  );

  await t.test("forward recovery keeps edits made to a parked legacy artifact", async () => {
    const source = await freshScope();
    const id = `artifact-${randomUUID()}`;
    const removeLocation = `chats/${chatId}/artifacts/legacy.txt`;
    const location = `artifacts/${id}/content`;
    const old = "original";
    const edited = Buffer.from("edited by the older release");
    const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
    await source.files.create(removeLocation, edited);
    await runProtectedArtifacts(
      stateDir,
      "protectedArtifacts.commit",
      {
        profileId: source.profileId,
        id,
        expectedGeneration: null,
        generation: randomUUID(),
        current: null,
        pending: {
          kind: "move",
          restored: true,
          restoredSha256: sha(old),
          removeLocation,
          next: {
            artifact: {
              kind: "file",
              id,
              name: "legacy.txt",
              size: old.length,
              version: sha(old),
              updatedAt: 1,
              chatIds: [chatId],
            },
            location,
            layout: "legacy",
            aliases: [],
            payloadBytes: source.files.storedSize(old.length) + 8192,
          },
        },
      },
      source.assertCurrent,
    );

    const result = await owner.execute(source, {
      action: "read",
      id,
      expectedVersion: sha(edited),
      offset: 0,
      length: edited.length,
    });
    assert.ok("content" in result);
    assert.deepEqual(Buffer.from(result.content, "base64"), edited);
    await assert.rejects(source.files.stat(removeLocation), { code: "not-found" });
  });

  await t.test(
    "empty, text, and binary deliverables preserve bytes above the former file ceiling",
    async () => {
      for (const bytes of [
        Buffer.alloc(0),
        Buffer.from("a\r\nb\né\0", "utf8"),
        Buffer.alloc(2 * 1024 * 1024 + 17, 255),
      ]) {
        const saved = await create(bytes.toString("base64"), "base64");
        assert.deepEqual(await read(saved.artifact.id, saved.artifact.version), bytes);
      }
      const text = await create("a\r\nb\né");
      assert.deepEqual(await read(text.artifact.id), Buffer.from("a\r\nb\né"));
      await assert.rejects(
        owner.execute(scope, {
          action: "create",
          filename: "../bad",
          encoding: "utf8",
          content: "",
        }),
        /Invalid file action/u,
      );
      await assert.rejects(
        owner.execute(scope, {
          action: "create",
          filename: "bad.txt",
          encoding: "hex",
          content: "",
        }),
        /Invalid file action/u,
      );
      await assert.rejects(
        owner.execute(scope, {
          action: "create",
          filename: "bad.txt",
          encoding: "utf8",
          content: "",
          memberId: other.id,
        }),
        /Invalid file action/u,
      );
      await assert.rejects(create("\ud800"), /invalid UTF-8/u);
      await assert.rejects(create("YQ", "base64"), /canonical base64/u);
    },
  );

  await t.test(
    "versioned mutations reject concurrent writes and preserve content on quota refusal",
    async () => {
      const saved = await create("original");
      const id = saved.artifact.id;
      const attempts = await Promise.allSettled([
        owner.execute(scope, {
          action: "update",
          id,
          expectedVersion: saved.artifact.version,
          encoding: "utf8",
          content: "first",
        }),
        owner.execute(scope, {
          action: "rename",
          id,
          expectedVersion: saved.artifact.version,
          filename: "renamed.txt",
        }),
      ]);
      assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(attempts.filter((result) => result.status === "rejected").length, 1);
      const current = (await owner.resolve(scope, id)).artifact;
      refuse = true;
      await assert.rejects(
        owner.execute(scope, {
          action: "update",
          id,
          expectedVersion: current.version,
          encoding: "utf8",
          content: "replacement",
        }),
        /quota refusal/u,
      );
      refuse = false;
      assert.equal((await owner.resolve(scope, id)).artifact.version, current.version);
      assert.equal((await read(id)).toString(), "first");
      const renamed = await owner.execute(scope, {
        action: "rename",
        id,
        expectedVersion: current.version,
        filename: "renamed.txt",
      });
      assert.ok("artifact" in renamed);
      assert.equal(renamed.artifact.id, id);
      const detached = await owner.execute(scope, {
        action: "detach",
        id,
        expectedVersion: renamed.artifact.version,
      });
      assert.ok("artifact" in detached);
      assert.deepEqual(detached.artifact.chatIds, []);
      const attached = await owner.execute(
        { ...scope, chatId: secondId },
        { action: "attach", id, expectedVersion: detached.artifact.version },
      );
      assert.ok("artifact" in attached);
      assert.deepEqual(attached.artifact.chatIds, [secondId]);
      await assert.rejects(
        owner.execute({ ...scope, profileId: other.id }, { action: "read", id }),
        /Artifact not found/u,
      );
      await owner.execute(scope, {
        action: "delete",
        id,
        expectedVersion: attached.artifact.version,
      });
      await assert.rejects(read(id), /Artifact not found/u);
    },
  );

  await t.test(
    "chat retirement retains standalone bytes and protects surviving references",
    async () => {
      const standalone = await create("standalone", "utf8", false);
      const shared = await create("shared");
      await owner.execute(
        { ...scope, chatId: secondId },
        { action: "attach", id: shared.artifact.id, expectedVersion: shared.artifact.version },
      );
      const preview = await owner.preview(scope, [{ id: chatId, version: "1" }]);
      await assert.rejects(
        owner.retireChats(scope, [chatId], "delete-exclusive", {
          chats: preview.chats,
          expectedPreviewVersion: "stale",
        }),
        /affected files changed/u,
      );
      const result = await owner.retireChats(scope, [chatId], "delete-exclusive", {
        chats: preview.chats,
        expectedPreviewVersion: preview.version,
      });
      assert.ok(result.deletedArtifacts > 0);
      assert.deepEqual((await owner.resolve(scope, shared.artifact.id)).artifact.chatIds, [
        secondId,
      ]);
      assert.deepEqual(await read(standalone.artifact.id), Buffer.from("standalone"));
      assert.deepEqual(await read(shared.artifact.id), Buffer.from("shared"));
      const isolated = {
        ...scope,
        isolated: true,
        runId: randomUUID(),
        automationId: randomUUID(),
      };
      await assert.rejects(
        owner.execute(isolated, { action: "list", scope: "library" }),
        /library is unavailable/u,
      );
      await assert.rejects(
        owner.execute(isolated, { action: "read", id: standalone.artifact.id }),
        /Artifact not found/u,
      );
      const current = await owner.execute(isolated, {
        action: "create",
        filename: "run.txt",
        encoding: "utf8",
        content: "current",
        attachToChat: false,
      });
      assert.ok("artifact" in current);
      assert.equal(current.artifact.source?.automationId, isolated.automationId);
      const listed = await owner.execute(isolated, { action: "list" });
      assert.ok("artifacts" in listed);
      assert.deepEqual(
        listed.artifacts.map((artifact) => artifact.id),
        [current.artifact.id],
      );
      const permitted = await owner.execute(isolated, { action: "read", id: current.artifact.id });
      assert.ok("content" in permitted);
      assert.equal(Buffer.from(permitted.content, "base64").toString(), "current");
    },
  );

  await t.test(
    "revoked writes recover without publishing partial content or losing the prior version",
    async () => {
      let active = true;
      let interrupt = true;
      let settled = 0;
      let rolledBack = 0;
      const assertCurrent = () => {
        if (!active) {
          throw new Error("Synthetic admission revoked");
        }
      };
      const interruptedFiles = {
        ...files,
        async create(name: string, content: string | Buffer) {
          await files.create(name, content);
          if (interrupt) {
            active = false;
          }
        },
      };
      const guarded = {
        ...scope,
        files: interruptedFiles,
        assertCurrent,
        async revalidate() {
          assertCurrent();
        },
      };
      const writer = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
        async reserve() {
          return {
            settle() {
              settled++;
            },
            rollback() {
              rolledBack++;
            },
          };
        },
      });
      await assert.rejects(
        writer.execute(guarded, {
          action: "create",
          filename: "partial.bin",
          encoding: "base64",
          content: Buffer.alloc(2 * 1024 * 1024, 7).toString("base64"),
        }),
        /admission revoked/u,
      );
      assert.equal(settled, 0);
      assert.equal(rolledBack, 0);
      active = true;
      interrupt = false;
      const partial = (
        await runProtectedArtifacts(stateDir, "protectedArtifacts.list", profile.id, assertCurrent)
      ).find(
        (row) =>
          row.pending?.next?.artifact.kind === "file" &&
          row.pending.next.artifact.name === "partial.bin",
      );
      assert.ok(partial?.pending?.next);
      await writer.migrate(guarded);
      assert.equal(rolledBack, 1);
      await assert.rejects(writer.resolve(guarded, partial.id), /Artifact not found/u);
      await assert.rejects(files.stat(partial.pending.next.location));

      const original = await writer.execute(guarded, {
        action: "create",
        filename: "complete.txt",
        encoding: "utf8",
        content: "complete\r\n",
      });
      assert.ok("artifact" in original);
      interrupt = true;
      await assert.rejects(
        writer.execute(guarded, {
          action: "update",
          id: original.artifact.id,
          expectedVersion: original.artifact.version,
          encoding: "utf8",
          content: "partial replacement",
        }),
        /admission revoked/u,
      );
      active = true;
      const recovered: string[] = [];
      const restarted = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
        recovered(_scope, id, current) {
          assert.ok(current);
          recovered.push(id);
        },
      });
      await restarted.migrate(scope);
      assert.deepEqual(recovered, [original.artifact.id]);
      const record = await restarted.resolve(scope, original.artifact.id);
      assert.equal(record.artifact.version, original.artifact.version);
      const result = await restarted.execute(scope, { action: "read", id: original.artifact.id });
      assert.ok("content" in result);
      assert.equal(Buffer.from(result.content, "base64").toString(), "complete\r\n");
    },
  );

  await t.test(
    "interrupted encrypted moves resume from their one authoritative destination",
    async () => {
      const source = await freshScope();
      await source.files.create(
        `chats/${secondId}/web-fetch/interrupted.txt`,
        "moved exactly once",
      );
      let active = true;
      const assertCurrent = () => {
        if (!active) {
          throw new Error("Synthetic migration revoked");
        }
      };
      const moving = {
        ...source,
        assertCurrent,
        files: {
          ...source.files,
          async move(from: string, to: string) {
            await source.files.move(from, to);
            active = false;
          },
        },
        async revalidate() {
          assertCurrent();
        },
      };
      const migrating = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
      });
      await assert.rejects(migrating.migrate(moving), /migration revoked/u);
      active = true;
      const pending = (
        await runProtectedArtifacts(
          stateDir,
          "protectedArtifacts.list",
          source.profileId,
          assertCurrent,
        )
      ).find((row) => row.pending?.kind === "move");
      assert.ok(pending?.pending?.next);
      await assert.rejects(source.files.stat(`chats/${secondId}/web-fetch/interrupted.txt`));
      const restarted = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
      });
      await restarted.migrate(source);
      const retained = await restarted.resolve(source, `${secondId}~interrupted.txt`);
      assert.equal(retained.artifact.id, pending.id);
      assert.equal(await source.files.readText(retained.location), "moved exactly once");
      await restarted.migrate(source);
      assert.equal((await restarted.resolve(source, retained.artifact.id)).artifact.id, pending.id);
    },
  );

  await t.test(
    "isolated fetched work never joins the library before the member's first migration",
    async () => {
      const source = await freshScope();
      const working = chatWorkingFiles(restrictChatFiles(source.files, new Set([chatId])));
      await working.write(`chats/${chatId}/web-fetch/internal.txt`, "Isolated working content");
      const restarted = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
      });
      const isolated = await restarted.execute(
        { ...source, isolated: true, runId: randomUUID() },
        { action: "list" },
      );
      assert.ok("artifacts" in isolated);
      assert.deepEqual(isolated.artifacts, []);
      const member = await restarted.execute(source, { action: "list", scope: "library" });
      assert.ok("artifacts" in member);
      assert.deepEqual(member.artifacts, []);
    },
  );

  await t.test(
    "completed migration never promotes later internal files, including after all artifacts are deleted",
    async () => {
      await files.create(`chats/${chatId}/web-fetch/internal.txt`, "Private working content");
      const restarted = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
      });
      const library = await restarted.execute(scope, { action: "list", scope: "library" });
      assert.ok("artifacts" in library);
      assert.ok(
        !library.artifacts.some(
          (artifact) => artifact.kind === "file" && artifact.name === "internal.txt",
        ),
      );
      for (const artifact of library.artifacts) {
        await restarted.execute(scope, {
          action: "delete",
          id: artifact.id,
          expectedVersion: artifact.version,
        });
      }
      const empty = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
      });
      const result = await empty.execute(scope, { action: "list", scope: "library" });
      assert.ok("artifacts" in result);
      assert.deepEqual(result.artifacts, []);
      assert.equal(
        await files.readText(`chats/${chatId}/web-fetch/internal.txt`),
        "Private working content",
      );
    },
  );

  await t.test("file reuse preserves or supplies provenance across chats", async () => {
    const source = await freshScope();
    const created = await owner.execute(source, {
      action: "create",
      filename: "reuse.txt",
      encoding: "utf8",
      content: "Original bytes",
    });
    assert.ok("artifact" in created);
    const destination = { ...source, chatId: secondId };
    const updated = await owner.execute(destination, {
      action: "update",
      id: created.artifact.id,
      expectedVersion: created.artifact.version,
      encoding: "utf8",
      content: "Reused in another chat",
    });
    assert.ok("artifact" in updated);
    const result = await owner.execute(source, {
      action: "read",
      id: updated.artifact.id,
      expectedVersion: updated.artifact.version,
    });
    assert.ok("content" in result);
    assert.equal(Buffer.from(result.content, "base64").toString(), "Reused in another chat");

    const unknown = await owner.execute(
      { ...source, chatId: undefined },
      {
        action: "create",
        filename: "unattributed.txt",
        encoding: "utf8",
        content: "Unattributed bytes",
      },
    );
    assert.ok("artifact" in unknown && !unknown.artifact.source);
    const attributed = await owner.execute(destination, {
      action: "update",
      id: unknown.artifact.id,
      expectedVersion: unknown.artifact.version,
      encoding: "utf8",
      content: "Acquires provenance from this write",
    });
    assert.ok("artifact" in attributed);
    assert.equal(attributed.artifact.source?.chatId, secondId);
  });

  await t.test(
    "legacy files and complete encrypted widgets migrate once and survive without a chat",
    async () => {
      const source = await freshScope();
      const migratedFiles = source.files;
      await migratedFiles.create(`chats/${secondId}/web-fetch/legacy.txt`, "legacy\r\n");
      const inputName = "attachment-00000000-0000-0000-0000-000000000000.txt";
      const inputPath = `chats/${secondId}/web-fetch/${inputName}`;
      await migratedFiles.create(inputPath, "Chat input");
      const widget = await createCanvasDocument(
        { html: "<p>Retained widget</p>", title: "Retained" },
        {
          storage: { files: migratedFiles, directory: `chats/${secondId}/widgets` },
        },
      );
      const restarted = createProtectedMemberArtifacts({
        stateDir,
        chats: {
          async list() {
            return chats;
          },
        },
      });
      await migratedFiles.create(
        `chats/${secondId}/widgets/${widget.id}/assets/payload.bin`,
        Buffer.from([0, 255, 1]),
      );
      await restarted.migrate(source);
      const library = await restarted.execute(source, { action: "list", scope: "library" });
      assert.ok("artifacts" in library);
      assert.equal(
        library.artifacts.some((item) => item.kind === "file" && item.name === inputName),
        false,
      );
      assert.equal(await migratedFiles.readText(inputPath), "Chat input");
      await assert.rejects(restarted.resolve(source, `${secondId}~${inputName}`));
      const legacyPage = await restarted.legacyPage(source, chats, null);
      assert.ok(
        legacyPage.artifacts.some((item) => item.kind === "file" && item.name === inputName),
      );
      const sameName = await restarted.execute(source, {
        action: "create",
        filename: inputName,
        encoding: "utf8",
        content: "Requested deliverable",
        attachToChat: false,
      });
      assert.ok("artifact" in sameName);
      assert.equal(sameName.artifact.kind, "file");
      const legacy = await restarted.resolve(source, `${secondId}~legacy.txt`);
      const retained = await restarted.resolve(source, `${secondId}~${widget.id}`);
      assert.equal(legacy.artifact.kind, "file");
      assert.equal(retained.layout, "widget");
      assert.deepEqual(
        await migratedFiles.read(`${retained.location}/assets/payload.bin`),
        Buffer.from([0, 255, 1]),
      );
      assert.equal(
        await migratedFiles.readText(`${retained.location}/index.html`),
        "<p>Retained widget</p>",
      );
      await assert.rejects(migratedFiles.stat(`chats/${secondId}/widgets/${widget.id}`));
      const first = await runProtectedArtifacts(
        stateDir,
        "protectedArtifacts.list",
        source.profileId,
        () => {},
      );
      await restarted.migrate(source);
      assert.deepEqual(
        await runProtectedArtifacts(
          stateDir,
          "protectedArtifacts.list",
          source.profileId,
          () => {},
        ),
        first,
      );
      await restarted.retireChats(source, [secondId], "retain");
      assert.deepEqual(
        (await restarted.resolve(source, retained.artifact.id)).artifact.chatIds,
        [],
      );
      assert.equal(
        (await restarted.resolve(source, retained.artifact.id)).artifact.source?.chatId,
        undefined,
      );
      assert.equal(
        await migratedFiles.readText(`${retained.location}/index.html`),
        "<p>Retained widget</p>",
      );
      await restarted.removeMember(source);
      assert.deepEqual(
        await runProtectedArtifacts(
          stateDir,
          "protectedArtifacts.list",
          source.profileId,
          () => {},
        ),
        [],
      );
      await assert.rejects(migratedFiles.stat(retained.location));
    },
  );
});

void test("startup admits pre-artifact state before creating artifact storage", async (t) => {
  const stateDir = path.resolve(".artifacts", `member-artifacts-upgrade-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const databasePath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir });
  t.after(async () => {
    await closeOpenClawStateDatabaseByPathAsync(databasePath);
    await rm(stateDir, { recursive: true, force: true });
  });
  await useTestStorageKey(t, stateDir);
  await prepareProtectedSharedState(stateDir, () => {});
  await closeOpenClawStateDatabaseByPathAsync(databasePath);
  const artifactSchema = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name LIKE '%protected_artifact%' AND sql IS NOT NULL ORDER BY name",
        )
        .all()
        .map((row) => row.name);
    } finally {
      db.close();
    }
  };
  assert.deepEqual(artifactSchema(), []);
  const prior = new DatabaseSync(databasePath);
  try {
    // Releases before saved artifacts use the same schema version without these tables.
    prior.exec(`
      DROP TABLE IF EXISTS protected_artifact_migrations;
      DROP TABLE IF EXISTS protected_artifacts;
    `);
  } finally {
    prior.close();
  }

  await prepareProtectedSharedState(stateDir, () => {});
  await runProtectedArtifacts(stateDir, "protectedArtifacts.usage", undefined, () => {});
  await closeOpenClawStateDatabaseByPathAsync(databasePath);
  assert.deepEqual(artifactSchema(), [
    "idx_protected_artifact_migrations_profile",
    "idx_protected_artifacts_profile",
    "protected_artifact_migrations",
    "protected_artifacts",
  ]);
});
