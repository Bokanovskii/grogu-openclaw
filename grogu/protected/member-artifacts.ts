import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ProtectedFileAction,
  ProtectedFileReadResponse,
  ProtectedMemberArtifact,
  ProtectedMemberArtifacts,
  ProtectedChatSummary,
} from "@openclaw/gateway-protocol/protected";
import { Value } from "typebox/value";
import { readCanvasDocumentHtmlSource } from "../../src/canvas/documents.js";
import {
  measureAuthorizedUserFileTree,
  type AuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import { FsSafeError } from "../../src/infra/fs-safe.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../src/infra/sqlite-worker-contract.js";
import { createSqliteWorkerOperationAdmission } from "../../src/infra/sqlite-worker-operation-admission.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import type {
  ProtectedArtifactPending,
  ProtectedArtifactRecord,
  ProtectedArtifactRow,
} from "../../src/state/protected-artifacts.js";
import type { ProtectedArtifactWorkerOperations } from "../../src/state/protected-artifacts.worker.js";
import {
  generatedFileDisplayName,
  listProtectedArtifacts,
  listProtectedChatFileCandidates,
  listProtectedChatUploads,
  pageProtectedArtifacts,
  uploadLibraryName,
  type Artifact,
} from "./artifacts.js";
import { chatWidgetsDirectory, isChatAttachmentFilename } from "./chat-files.js";
import type { ProtectedChats } from "./chats.js";
import { ProtectedError } from "./errors.js";
import {
  AlcoveFileError,
  alcoveFileDefinition,
  fileUpdateArgumentRepair,
  type AlcoveFileAction,
  type AlcoveFileBindings,
} from "./files/contract.js";
import { unreadableHtmlFileMessage } from "./files/html-readable.js";
import { retainedMemberAttachmentPath } from "./member-files.js";
import { MEMBER_WORKER_PUBLICATION_BYTES } from "./member-worker-contract.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";

const chunkBytes = 1024 * 1024;
type Scope = {
  profileId: string;
  chatId?: string;
  runId?: string;
  automationId?: string;
  isolated?: boolean;
  shared?: { chatId: string; holdSource(chatId: string): Promise<void> };
  files: AuthorizedUserFiles;
  assertCurrent(): void;
  revalidate(): Promise<void>;
  storageLimit?: () => Promise<number | null>;
};
const absent = () => new ProtectedError(404, "not_found", "Artifact not found.");
const changed = () =>
  new ProtectedError(412, "version_mismatch", "The artifact changed. Read it before continuing.");
const artifactDirectory = (id: string) => `artifacts/${id}`;
const generationLocation = (id: string) => `${artifactDirectory(id)}/${randomUUID()}`;
const chunkedPayloadBytes = (files: AuthorizedUserFiles, size: number) => {
  const chunks = Math.ceil(size / chunkBytes);
  return 8192 + chunks * 4096 + (size === 0 ? 0 : size + chunks * files.storedSize(0));
};
type ArtifactWriteReceipt = {
  settle(): void;
  rollback(): void;
};
export type ProtectedArtifactShareAccess = NonNullable<
  ProtectedArtifactWorkerOperations["protectedArtifacts.shareAccess"]["output"]
>;
export async function runProtectedArtifacts<Key extends keyof ProtectedArtifactWorkerOperations>(
  stateDir: string,
  type: Key,
  input: ProtectedArtifactWorkerOperations[Key]["input"],
  assertCurrent: () => void,
): Promise<ProtectedArtifactWorkerOperations[Key]["output"]> {
  const context = captureProtectedStateWorkerContext(stateDir);
  const result = await runOpenClawStateWorkerOperation(
    context,
    (worker) => worker.execute({ type, input }),
    {
      assertCurrent,
      ...(type === "protectedArtifacts.setShare"
        ? {
            createAdmission: () => ({
              nativeLocations: [context.admission.databasePath],
              admission: createSqliteWorkerOperationAdmission((request, grant) => {
                if (
                  (request.stage !== "transaction" && request.stage !== "commit") ||
                  !isDeepStrictEqual(request.facts, input)
                ) {
                  throw new Error("File sharing write admission is invalid.");
                }
                context.admission.assertCurrent();
                assertCurrent();
                if (!grant()) {
                  throw new Error("File sharing write admission expired.");
                }
              }),
            }),
          }
        : {}),
    },
  );
  assertCurrent();
  return result;
}

function contentBytes(input: Extract<ProtectedFileAction, { action: "create" | "update" }>) {
  if (input.encoding === "utf8") {
    // Reject unpaired surrogates rather than silently replacing requested bytes.
    const bytes = Buffer.from(input.content, "utf8");
    if (bytes.toString("utf8") !== input.content) {
      throw new ProtectedError(400, "invalid_encoding", "Content contains invalid UTF-8 text.");
    }
    return bytes;
  }
  const bytes = Buffer.from(input.content, "base64");
  if (bytes.toString("base64") !== input.content) {
    throw new ProtectedError(
      400,
      "invalid_encoding",
      "Content must use canonical base64 encoding.",
    );
  }
  return bytes;
}

/** One lifecycle for generic files and retained widget documents. Chat links never own bytes. */
export function createProtectedMemberArtifacts(options: {
  stateDir: string;
  chats: Pick<ProtectedChats, "list">;
  reserve?: (
    scope: Scope,
    previous: { id: string; bytes: number } | undefined,
    current: { id: string; bytes: number },
    stagingBytes: number,
  ) => Promise<ArtifactWriteReceipt>;
  reserveRelocation?: (
    scope: Scope,
    chatId: string,
    sourceBytes: number,
    entry: { id: string; bytes: number },
    retiringChat?: true,
  ) => Promise<ArtifactWriteReceipt>;
  deleted?: (scope: Scope, entry: { id: string; bytes: number }) => void;
  recovered?: (
    scope: Scope,
    id: string,
    current: { id: string; bytes: number } | undefined,
    source?: { chatId: string; bytes: number },
  ) => void;
}) {
  const writers = new Map<string, Promise<void>>();
  const migratedProfiles = new Set<string>();
  const uncertainProfiles = new Set<string>();
  const migrationReceipts = new Map<string, ArtifactWriteReceipt>();
  const relocationReceipts = new Map<
    string,
    { profileId: string; receipt: ArtifactWriteReceipt }
  >();
  const writeReceipts = new Map<
    string,
    { profileId: string; record: ProtectedArtifactRecord; receipt: ArtifactWriteReceipt }
  >();
  async function exclusive<T>(
    scope: Pick<Scope, "profileId" | "revalidate">,
    use: () => Promise<T>,
  ): Promise<T> {
    const previous = writers.get(scope.profileId);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    writers.set(scope.profileId, pending);
    try {
      await previous;
      await scope.revalidate();
      return await use();
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        uncertainProfiles.add(scope.profileId);
      }
      throw error;
    } finally {
      if (writers.get(scope.profileId) === pending) {
        writers.delete(scope.profileId);
      }
      release();
    }
  }
  const rows = (scope: Pick<Scope, "profileId" | "assertCurrent">) =>
    runProtectedArtifacts(
      options.stateDir,
      "protectedArtifacts.list",
      scope.profileId,
      scope.assertCurrent,
    );
  const measured = async (scope: Scope, record: ProtectedArtifactRecord) => ({
    id: `artifact:${record.artifact.id}`,
    bytes:
      record.payloadBytes +
      (await runProtectedArtifacts(
        options.stateDir,
        "protectedArtifacts.measure",
        { profileId: scope.profileId, record },
        scope.assertCurrent,
      )),
  });
  const reserve = async (
    scope: Scope,
    row: ProtectedArtifactRow | undefined,
    record: ProtectedArtifactRecord,
    stagingBytes = 0,
  ) => {
    const reservation = await options.reserve?.(
      scope,
      row?.current
        ? { id: `artifact:${row.id}`, bytes: row.storedBytes + row.current.payloadBytes }
        : undefined,
      await measured(scope, record),
      stagingBytes,
    );
    if (!reservation) {
      return undefined;
    }
    let closed = false;
    const receipt = {
      settle() {
        if (closed) {
          return;
        }
        reservation.settle();
        closed = true;
        writeReceipts.delete(record.artifact.id);
      },
      rollback() {
        if (closed) {
          return;
        }
        reservation.rollback();
        closed = true;
        writeReceipts.delete(record.artifact.id);
      },
    };
    writeReceipts.set(record.artifact.id, { profileId: scope.profileId, record, receipt });
    return receipt;
  };
  const commit = async (
    scope: Scope,
    id: string,
    row: ProtectedArtifactRow | undefined,
    current: ProtectedArtifactRecord | null,
    pending: ProtectedArtifactPending | null,
  ) =>
    runProtectedArtifacts(
      options.stateDir,
      "protectedArtifacts.commit",
      {
        profileId: scope.profileId,
        id,
        expectedGeneration: row?.generation ?? null,
        generation: randomUUID(),
        current,
        pending,
      },
      scope.assertCurrent,
    );
  const remove = async (scope: Scope, location: string) => {
    await scope.revalidate();
    try {
      await scope.files.remove(location);
    } catch (error) {
      if (!(error instanceof FsSafeError && error.code === "not-found")) {
        throw error;
      }
    }
  };
  const lookup = async (scope: Scope, location: string) => {
    try {
      return await scope.files.stat(location);
    } catch (error) {
      if (error instanceof FsSafeError && error.code === "not-found") {
        return undefined;
      }
      throw error;
    }
  };
  const writeChunks = async (scope: Scope, location: string, bytes: Buffer) => {
    await scope.revalidate();
    await scope.files.mkdir(location);
    for (let index = 0; index * chunkBytes < bytes.length; index++) {
      await scope.revalidate();
      await scope.files.create(
        `${location}/${index}`,
        bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes),
      );
    }
  };
  async function resume(scope: Scope, row: ProtectedArtifactRow) {
    const pending = row.pending;
    if (!pending) {
      return row;
    }
    if (pending.kind === "move") {
      if (!pending.next || !pending.removeLocation) {
        throw new AlcoveFileError(
          "artifact_migration_failed",
          "Artifact migration journal is incomplete.",
        );
      }
      const destinationExists = (await lookup(scope, pending.next.location)) !== undefined;
      if (!destinationExists) {
        if (!(await lookup(scope, pending.removeLocation))) {
          // An older release deleted the bytes (for example with their chat); nothing remains to own.
          await scope.revalidate();
          return await commit(scope, row.id, row, null, null);
        }
        await scope.revalidate();
        await scope.files.mkdir(artifactDirectory(row.id));
        await scope.files.move(pending.removeLocation, pending.next.location);
      } else if (await lookup(scope, pending.removeLocation)) {
        throw new AlcoveFileError(
          "artifact_migration_failed",
          "Artifact migration found two authoritative locations.",
        );
      }
      // Complete widgets include all assets, not just a copied HTML entrypoint.
      if (pending.next.layout === "widget") {
        await scope.files.stat(`${pending.next.location}/manifest.json`);
        await scope.files.stat(`${pending.next.location}/index.html`);
      } else {
        await scope.files.stat(pending.next.location);
      }
      await scope.revalidate();
      return await commit(scope, row.id, row, pending.next, null);
    }
    if (pending.kind === "delete") {
      await remove(scope, artifactDirectory(row.id));
      return await commit(scope, row.id, row, null, null);
    }
    if (pending.kind === "create") {
      await remove(scope, artifactDirectory(row.id));
    } else if (pending.removeLocation) {
      await remove(scope, pending.removeLocation);
    }
    return await commit(scope, row.id, row, row.current, null);
  }
  const contentSha256 = async (scope: Scope, location: string) =>
    createHash("sha256")
      .update(await scope.files.read(location))
      .digest("hex");
  // Reopen journals parked in chat by an older release.
  async function reopen(scope: Scope, row: ProtectedArtifactRow) {
    const pending = row.pending!;
    const next = pending.next!;
    const from = pending.removeLocation!;
    const info = await lookup(scope, from);
    if (!info) {
      return row;
    }
    let record: ProtectedArtifactRecord | undefined;
    if (next.artifact.kind === "file") {
      if (info.isFile) {
        // The older release could edit these bytes in place; publish what it left.
        const version = await contentSha256(scope, from);
        record =
          version === (pending.restoredSha256 ?? next.artifact.version) &&
          info.size === next.artifact.size
            ? next
            : {
                ...next,
                artifact: { ...next.artifact, version, size: info.size, updatedAt: Date.now() },
                payloadBytes: scope.files.storedSize(info.size) + 8192,
              };
      }
    } else if (
      info.isDirectory &&
      (await lookup(scope, `${from}/manifest.json`)) &&
      (await lookup(scope, `${from}/index.html`))
    ) {
      record = {
        ...next,
        payloadBytes: (await measureAuthorizedUserFileTree(scope.files, from, 4096)) + 4096,
      };
    }
    const { restored: _restored, restoredSha256: _parked, ...forward } = pending;
    await scope.revalidate();
    // Bytes the older release replaced with something unreadable stay in the chat, unowned.
    return await commit(scope, row.id, row, null, record ? { ...forward, next: record } : null);
  }
  async function recover(scope: Scope) {
    const inventory = await rows(scope);
    for (let row of inventory) {
      if (
        scope.isolated &&
        (!scope.runId || (row.pending?.next?.runId ?? row.current?.runId) !== scope.runId)
      ) {
        continue;
      }
      if (
        scope.shared &&
        !(row.current ?? row.pending?.next)?.artifact.chatIds.includes(scope.shared.chatId)
      ) {
        continue;
      }
      if (row.pending?.restored) {
        const reopened = await reopen(scope, row);
        if (!reopened) {
          options.recovered?.(scope, row.id, undefined);
          continue;
        }
        row = reopened;
      }
      const hasReceipt = writeReceipts.has(row.id) || relocationReceipts.has(row.id);
      let source: { chatId: string; bytes: number } | undefined;
      if (
        !hasReceipt &&
        row.pending?.kind === "move" &&
        row.pending.removeLocation &&
        row.pending.next
      ) {
        try {
          await scope.files.stat(row.pending.removeLocation);
          const chatId = row.pending.next.artifact.source?.chatId;
          if (chatId) {
            source = { chatId, bytes: row.pending.next.payloadBytes - 4096 };
          }
        } catch (error) {
          if (!(error instanceof FsSafeError && error.code === "not-found")) {
            throw error;
          }
        }
      }
      const recovered = row.pending ? await resume(scope, row) : row;
      if (row.pending && !hasReceipt) {
        options.recovered?.(
          scope,
          row.id,
          recovered?.current ? await measured(scope, recovered.current) : undefined,
          source,
        );
      }
      if (row.pending?.kind === "delete" && !recovered) {
        options.deleted?.(scope, {
          id: `artifact:${row.id}`,
          bytes: row.storedBytes + (row.pending.next?.payloadBytes ?? 0),
        });
      }
      const write = writeReceipts.get(row.id);
      if (write) {
        if (recovered?.current?.artifact.version === write.record.artifact.version) {
          write.receipt.settle();
        } else {
          write.receipt.rollback();
        }
      }
      if (recovered?.current) {
        const receipt = relocationReceipts.get(row.id);
        if (receipt) {
          receipt.receipt.settle();
          relocationReceipts.delete(row.id);
        }
      }
    }
    for (const [id, write] of writeReceipts) {
      if (
        write.profileId === scope.profileId &&
        permitted(scope, write.record) &&
        !inventory.some((row) => row.id === id)
      ) {
        write.receipt.rollback();
      }
    }
  }
  async function rewrite(scope: Scope, row: ProtectedArtifactRow, record: ProtectedArtifactRecord) {
    const receipt = await reserve(scope, row, record);
    try {
      await scope.revalidate();
      await commit(scope, row.id, row, record, null);
      receipt?.settle();
    } catch (error) {
      try {
        const current = (await rows(scope)).find((item) => item.id === row.id);
        if (current?.current?.artifact.version === record.artifact.version) {
          receipt?.settle();
        } else {
          receipt?.rollback();
        }
      } catch (recoveryError) {
        if (!hasSqliteWorkerOutcomeUnknown(error)) {
          throw recoveryError;
        }
        throw new AggregateError([error, recoveryError], "Artifact rewrite recovery failed.", {
          cause: recoveryError,
        });
      }
      throw error;
    }
  }
  async function migrate(
    scope: Scope,
    forceChatId?: string,
    widgetId?: string,
    retainAttachments = false,
    uploadNames?: ReadonlyMap<string, string>,
  ) {
    await recover(scope);
    if (scope.isolated && !widgetId) {
      return;
    }
    if (!forceChatId && !widgetId) {
      if (migratedProfiles.has(scope.profileId)) {
        return;
      }
      const complete = await runProtectedArtifacts(
        options.stateDir,
        "protectedArtifacts.migration",
        { profileId: scope.profileId, action: "read" },
        scope.assertCurrent,
      );
      const receipt = migrationReceipts.get(scope.profileId);
      if (receipt) {
        if (complete) {
          receipt.settle();
        } else {
          receipt.rollback();
        }
        migrationReceipts.delete(scope.profileId);
      }
      if (complete) {
        migratedProfiles.add(scope.profileId);
        return;
      }
    }
    const existing = await rows(scope);
    // Rows parked by a rollback restore still own their legacy alias.
    const aliases = new Set(existing.flatMap((row) => row.current?.aliases ?? []));
    for (const row of existing) {
      for (const alias of row.pending?.kind === "move" ? (row.pending.next?.aliases ?? []) : []) {
        aliases.add(alias);
      }
    }
    for (const chat of await options.chats.list({
      profileId: scope.profileId,
      assertCurrent: scope.assertCurrent,
    })) {
      if (scope.isolated && chat.id !== scope.chatId) {
        continue;
      }
      if (scope.shared && chat.id !== scope.shared.chatId) {
        continue;
      }
      if (forceChatId && chat.id !== forceChatId) {
        continue;
      }
      let cursor: string | null = null;
      do {
        const found = await listProtectedArtifacts({
          files: scope.files,
          chats: [chat],
          cursor,
          maxFileBytes: Number.MAX_SAFE_INTEGER,
        });
        const candidates = await listProtectedChatFileCandidates(scope.files, chat.id);
        for (const item of found.artifacts) {
          const isAttachment = item.kind === "file" && isChatAttachmentFilename(item.name);
          if (isAttachment !== retainAttachments) {
            continue;
          }
          if (widgetId && (item.kind !== "widget" || item.id !== widgetId)) {
            continue;
          }
          const alias = item.kind === "widget" ? `${chat.id}~${item.id}` : item.id;
          if (aliases.has(alias)) {
            continue;
          }
          const id = `artifact-${randomUUID()}`;
          const location = isAttachment
            ? retainedMemberAttachmentPath(id)
            : `${artifactDirectory(id)}/${item.kind === "widget" ? item.id : "content"}`;
          const candidate =
            item.kind === "file" ? candidates.find((file) => file.id === item.id) : undefined;
          const from =
            item.kind === "widget"
              ? `${chatWidgetsDirectory(chat.id)}/${item.id}`
              : candidate && `${candidate.directory}/${candidate.name}`;
          if (!from) {
            throw new AlcoveFileError(
              "artifact_migration_failed",
              "Artifact migration lost its source file.",
            );
          }
          if (item.kind === "file" && !candidate) {
            throw new AlcoveFileError(
              "artifact_migration_failed",
              "Artifact migration lost its file identity.",
            );
          }
          if (item.kind === "widget") {
            await readCanvasDocumentHtmlSource(item.id, {
              storage: { files: scope.files, directory: chatWidgetsDirectory(chat.id) },
            });
          }
          const common = {
            id,
            version: item.version,
            updatedAt: chat.updatedAt,
            chatIds: [chat.id],
            source: { chatId: chat.id },
          };
          const record: ProtectedArtifactRecord = {
            artifact:
              item.kind === "file"
                ? {
                    ...common,
                    kind: "file",
                    name: uploadLibraryName(uploadNames?.get(item.id) ?? "") ?? candidate!.name,
                    size: item.size,
                  }
                : { ...common, kind: "widget", title: item.title, widgetId: item.id },
            location,
            layout: item.kind === "widget" ? "widget" : "legacy",
            aliases: [alias],
            payloadBytes:
              item.kind === "file"
                ? scope.files.storedSize(item.size) + 8192
                : (await measureAuthorizedUserFileTree(scope.files, from, 4096)) + 4096,
            ...(scope.runId && chat.id === scope.chatId ? { runId: scope.runId } : {}),
          };
          const receipt = await options.reserveRelocation?.(
            scope,
            chat.id,
            item.kind === "file"
              ? scope.files.storedSize(item.size) + 4096
              : record.payloadBytes - 4096,
            await measured(scope, record),
            retainAttachments ? true : undefined,
          );
          if (receipt) {
            relocationReceipts.set(id, { profileId: scope.profileId, receipt });
          }
          try {
            const row = await commit(scope, id, undefined, null, {
              kind: "move",
              next: record,
              removeLocation: from,
            });
            if (!row) {
              throw new AlcoveFileError(
                "artifact_migration_failed",
                "Artifact migration journal was not saved.",
              );
            }
            await resume(scope, row);
            receipt?.settle();
            relocationReceipts.delete(id);
            aliases.add(alias);
          } catch (error) {
            const saved = (await rows(scope)).find((row) => row.id === id);
            if (!saved) {
              receipt?.rollback();
              relocationReceipts.delete(id);
            } else if (saved.current) {
              receipt?.settle();
              relocationReceipts.delete(id);
            }
            throw error;
          }
        }
        cursor = found.nextCursor ?? null;
      } while (cursor);
    }
    if (!scope.isolated && !scope.shared && !forceChatId) {
      const receipt = await options.reserve?.(
        scope,
        undefined,
        { id: "artifact-migration", bytes: 4096 },
        0,
      );
      if (receipt) {
        migrationReceipts.set(scope.profileId, receipt);
      }
      await scope.revalidate();
      await runProtectedArtifacts(
        options.stateDir,
        "protectedArtifacts.migration",
        { profileId: scope.profileId, action: "complete" },
        scope.assertCurrent,
      );
      receipt?.settle();
      migrationReceipts.delete(scope.profileId);
      migratedProfiles.add(scope.profileId);
    }
  }
  /** Uploads live in one chat's own directory until it is deleted, so no other chat can hold them. */
  async function countUploads(scope: Scope, chatIds: Iterable<string>) {
    let count = 0;
    for (const chatId of chatIds) {
      count += (await listProtectedChatUploads(scope.files, chatId)).length;
    }
    return count;
  }
  function legacyAlias(record: ProtectedArtifactRecord, chatId: string) {
    return record.artifact.kind === "widget"
      ? `${chatId}~${record.artifact.widgetId}`
      : (record.aliases.find(
          (alias) => alias.startsWith(`${chatId}~`) || alias.startsWith(`generated~${chatId}~`),
        ) ?? `${chatId}~file-${record.artifact.id.slice("artifact-".length)}`);
  }
  function permitted(scope: Scope, record: ProtectedArtifactRecord) {
    return (
      (!scope.shared || record.artifact.chatIds.includes(scope.shared.chatId)) &&
      (!scope.isolated || (scope.runId !== undefined && record.runId === scope.runId))
    );
  }
  async function holdSharedSources(scope: Scope, records: ProtectedArtifactRecord[]) {
    if (!scope.shared) {
      return records;
    }
    const sources = new Set(
      records.flatMap(({ artifact }) => (artifact.source?.chatId ? [artifact.source.chatId] : [])),
    );
    sources.delete(scope.shared.chatId);
    for (const source of sources) {
      await scope.shared.holdSource(source);
    }
    await scope.revalidate();
    return records;
  }
  async function target(scope: Scope, id: string, expectedVersion?: string) {
    const row = (await rows(scope)).find(
      (item) =>
        item.id === id ||
        item.current?.aliases.includes(id) ||
        item.current?.artifact.chatIds.some((chatId) => legacyAlias(item.current!, chatId) === id),
    );
    if (!row?.current || !permitted(scope, row.current)) {
      throw absent();
    }
    await holdSharedSources(scope, [row.current]);
    if (expectedVersion !== undefined && row.current.artifact.version !== expectedVersion) {
      throw changed();
    }
    return { row, record: row.current };
  }
  async function list(
    scope: Scope,
    input: Extract<ProtectedFileAction, { action: "list" }>,
  ): Promise<ProtectedMemberArtifacts> {
    if (scope.isolated && input.scope === "library") {
      throw new ProtectedError(
        403,
        "artifact_scope_unavailable",
        "The member library is unavailable in this isolated run.",
      );
    }
    const records = (await rows(scope)).flatMap(({ current }) =>
      current &&
      permitted(scope, current) &&
      (input.scope === "library" ||
        (scope.isolated && current.artifact.chatIds.length === 0) ||
        (scope.chatId && current.artifact.chatIds.includes(scope.chatId)))
        ? [current]
        : [],
    );
    const artifacts = (await holdSharedSources(scope, records))
      .map(({ artifact }) => artifact)
      .toSorted((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    let start = 0;
    if (input.cursor) {
      start = artifacts.findIndex((artifact) => artifact.id === input.cursor) + 1;
      if (!start) {
        throw new ProtectedError(
          400,
          "invalid_cursor",
          "The artifact cursor is no longer available. Read the first page again.",
        );
      }
    }
    const page = artifacts.slice(start, start + 100);
    return {
      artifacts: page,
      ...(start + page.length < artifacts.length ? { nextCursor: page.at(-1)!.id } : {}),
    };
  }
  async function read(
    scope: Scope,
    input: Extract<ProtectedFileAction, { action: "read" }>,
  ): Promise<ProtectedFileReadResponse> {
    const { record } = await target(scope, input.id, input.expectedVersion);
    return await readStoredFile(scope, record, input);
  }
  async function readStoredFile(
    scope: Pick<Scope, "files" | "revalidate">,
    record: ProtectedArtifactRecord,
    range: { offset?: number; length?: number },
  ): Promise<ProtectedFileReadResponse> {
    const file = record.artifact;
    if (file.kind !== "file") {
      throw new ProtectedError(
        409,
        "widget_immutable",
        "Use the widget viewer to read this document.",
      );
    }
    const offset = range.offset ?? 0;
    const length = Math.min(range.length ?? 65536, Math.max(0, file.size - offset));
    if (offset > file.size) {
      throw new ProtectedError(416, "invalid_range", "The byte offset is beyond the file.");
    }
    const bytes = await readFileBytes(scope, record, offset, length);
    return {
      file: { id: file.id, name: file.name, version: file.version, size: file.size },
      encoding: "base64",
      content: bytes.toString("base64"),
      offset,
      ...(offset + length < file.size ? { nextOffset: offset + length } : {}),
    };
  }
  async function readFileBytes(
    scope: Pick<Scope, "files" | "revalidate">,
    record: ProtectedArtifactRecord,
    offset: number,
    length: number,
  ): Promise<Buffer> {
    let bytes: Buffer;
    if (record.layout === "chunks") {
      const parts: Buffer[] = [];
      for (let position = offset; position < offset + length;) {
        const index = Math.floor(position / chunkBytes);
        const chunk = await scope.files.read(`${record.location}/${index}`);
        const start = position % chunkBytes;
        const count = Math.min(chunk.length - start, offset + length - position);
        if (count <= 0) {
          throw new AlcoveFileError(
            "artifact_content_inconsistent",
            "Saved file content is incomplete.",
          );
        }
        parts.push(chunk.subarray(start, start + count));
        position += count;
      }
      bytes = Buffer.concat(parts);
    } else {
      bytes = (await scope.files.read(record.location)).subarray(offset, offset + length);
    }
    await scope.revalidate();
    return bytes;
  }
  type FileUpdate = Extract<AlcoveFileAction, { action: "update" }>;
  async function updateTarget(scope: Scope, input: Omit<FileUpdate, "encoding" | "content">) {
    const previous = await target(scope, input.id, input.expectedVersion);
    const { artifact } = previous.record;
    if (artifact.kind !== "file") {
      throw new ProtectedError(
        409,
        "widget_immutable",
        "Raw file tools cannot edit widget documents.",
      );
    }
    const changedFields = {
      action: "update",
      ...(input.filename !== undefined && input.filename !== artifact.name && { filename: true }),
      ...(input.attachToChat !== undefined &&
        !(
          input.attachToChat === true &&
          scope.chatId &&
          artifact.chatIds.includes(scope.chatId)
        ) && { attachToChat: true }),
    };
    const repair = fileUpdateArgumentRepair(changedFields);
    if (repair) {
      throw new AlcoveFileError("invalid_file_action", `No changes were made. ${repair}`);
    }
    return { ...previous, name: artifact.name };
  }
  async function replace(
    scope: Scope,
    bytes: Buffer,
    filename: string,
    attachToChat?: boolean,
    previous?: Awaited<ReturnType<typeof updateTarget>>,
  ) {
    const id = previous?.record.artifact.id ?? `artifact-${randomUUID()}`;
    const version = randomUUID();
    const record: ProtectedArtifactRecord = {
      artifact: {
        id,
        version,
        kind: "file",
        name: filename,
        size: bytes.length,
        updatedAt: Date.now(),
        chatIds:
          previous?.record.artifact.chatIds ??
          (attachToChat !== false && scope.chatId ? [scope.chatId] : []),
        ...(previous?.record.artifact.source
          ? { source: previous.record.artifact.source }
          : scope.chatId
            ? {
                source: {
                  chatId: scope.chatId,
                  ...(scope.runId ? { runId: scope.runId } : {}),
                  ...(scope.automationId ? { automationId: scope.automationId } : {}),
                },
              }
            : {}),
      },
      location: generationLocation(id),
      layout: "chunks",
      aliases: previous?.record.aliases ?? [],
      payloadBytes: chunkedPayloadBytes(scope.files, bytes.length),
      ...(scope.runId ? { runId: scope.runId } : {}),
    };
    const receipt = await reserve(scope, previous?.row, record, record.payloadBytes);
    let committed = false;
    try {
      let row = await commit(scope, id, previous?.row, previous?.record ?? null, {
        kind: previous ? "replace" : "create",
        next: record,
        removeLocation: record.location,
        stagingBytes: record.payloadBytes,
      });
      if (!row) {
        throw new AlcoveFileError(
          "artifact_write_unconfirmed",
          "File write journal was not saved.",
        );
      }
      // A pending creation/replacement is rolled back on restart, never published without all bytes.
      await writeChunks(scope, record.location, bytes);
      await scope.revalidate();
      row = await commit(
        scope,
        id,
        row,
        record,
        previous
          ? {
              kind: "cleanup",
              removeLocation: previous.record.location,
              stagingBytes: previous.record.payloadBytes,
            }
          : null,
      );
      if (!row) {
        throw new AlcoveFileError("artifact_write_unconfirmed", "Saved file was not committed.");
      }
      if (row.pending) {
        await resume(scope, row);
      }
      committed = true;
      receipt?.settle();
      return { artifact: record.artifact, writeApplied: true as const };
    } catch (error) {
      if (!committed) {
        // Reconcile the canonical journal before releasing quota. An uncertain commit stays held.
        try {
          const stored = (await rows(scope)).find((row) => row.id === id);
          if (stored?.pending) {
            await resume(scope, stored);
          }
          if (stored?.current?.artifact.version === version) {
            receipt?.settle();
          } else {
            receipt?.rollback();
          }
        } catch (recoveryError) {
          if (!hasSqliteWorkerOutcomeUnknown(error)) {
            throw recoveryError;
          }
          throw new AggregateError([error, recoveryError], "File write recovery failed.", {
            cause: recoveryError,
          });
        }
      }
      throw error;
    }
  }
  function assertWritable(scope: Scope) {
    if (scope.shared) {
      throw new ProtectedError(403, "artifact_read_only", "Shared files are read-only.");
    }
  }
  async function publishWorkspace(
    scope: Scope,
    input: Parameters<AlcoveFileBindings["publishWorkspace"]>[0],
    load: Parameters<AlcoveFileBindings["publishWorkspace"]>[1],
    withChatLock?: <T>(use: () => Promise<T>) => Promise<T>,
  ) {
    assertWritable(scope);
    const { id, expectedVersion, filename, attachToChat } = input;
    if ((id === undefined) !== (expectedVersion === undefined)) {
      throw new AlcoveFileError(
        "invalid_file_action",
        "Pass both id and expectedVersion to update a saved file. No changes were made.",
      );
    }
    async function publicationTarget() {
      const previous =
        id !== undefined && expectedVersion !== undefined
          ? await updateTarget(scope, {
              action: "update",
              id,
              expectedVersion,
              filename,
              attachToChat,
            })
          : undefined;
      const { chatId } = scope;
      if (!previous && chatId) {
        const existing = (await rows(scope))
          .flatMap(({ current }) =>
            current &&
            permitted(scope, current) &&
            current.artifact.kind === "file" &&
            current.artifact.name === filename &&
            current.artifact.chatIds.includes(chatId)
              ? [current.artifact]
              : [],
          )
          .toSorted((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))[0];
        if (existing) {
          throw new AlcoveFileError(
            "workspace_file_exists",
            `This chat already has that file. Pass id "${existing.id}" and expectedVersion "${existing.version}" to update it, or use another name for a separate file.`,
          );
        }
      }
      return previous;
    }
    const locked = <T>(use: () => Promise<T>) => {
      const withMemberLock = () => exclusive(scope, use);
      return withChatLock ? withChatLock(withMemberLock) : withMemberLock();
    };
    await locked(async () => {
      await migrate(scope);
      await publicationTarget();
    });
    const { bytes, release } = await load();
    try {
      const unreadable = unreadableHtmlFileMessage({
        action: id === undefined ? "create" : "update",
        filename,
        encoding: "utf8",
        content: bytes.toString("utf8"),
      });
      if (unreadable) {
        throw new AlcoveFileError("file_html_unreadable", unreadable);
      }
      return await locked(async () => {
        const previous = await publicationTarget();
        await scope.revalidate();
        return await replace(scope, bytes, filename, attachToChat, previous);
      });
    } finally {
      release();
    }
  }
  async function readWorkspace(scope: Scope, id: string) {
    return await exclusive(scope, async () => {
      await migrate(scope);
      const { record } = await target(scope, id);
      const { artifact } = record;
      if (artifact.kind !== "file" || artifact.size > MEMBER_WORKER_PUBLICATION_BYTES) {
        throw new AlcoveFileError(
          "workspace_file_unavailable",
          "Open a saved file of at most 8 MiB in the workspace.",
        );
      }
      const { name, version, size } = artifact;
      const bytes = await readFileBytes(scope, record, 0, size);
      if (bytes.length !== size) {
        throw new AlcoveFileError(
          "artifact_content_inconsistent",
          "Saved file content is incomplete.",
        );
      }
      return { file: { id: artifact.id, name, version, size }, bytes };
    });
  }
  async function execute(scope: Scope, value: unknown) {
    if (!Value.Check(alcoveFileDefinition.parameters, value)) {
      throw new ProtectedError(
        400,
        "invalid_request",
        "Invalid file action. No changes were made.",
      );
    }
    const input = value;
    if (input.action !== "list" && input.action !== "read") {
      assertWritable(scope);
    }
    return exclusive(scope, async () => {
      await migrate(scope);
      if (input.action === "list") {
        return await list(scope, input);
      }
      if (input.action === "read") {
        return await read(scope, input);
      }
      if (input.action === "create") {
        return await replace(scope, contentBytes(input), input.filename, input.attachToChat);
      }
      if (input.action === "update") {
        const previous = await updateTarget(scope, input);
        return await replace(scope, contentBytes(input), previous.name, undefined, previous);
      }
      const { row, record } = await target(scope, input.id, input.expectedVersion);
      if (input.action === "delete") {
        const deleting = await commit(scope, row.id, row, null, { kind: "delete", next: record });
        if (!deleting) {
          throw new AlcoveFileError(
            "artifact_delete_unconfirmed",
            "Artifact deletion was not recorded.",
          );
        }
        await resume(scope, deleting);
        options.deleted?.(scope, {
          id: `artifact:${row.id}`,
          bytes: row.storedBytes + record.payloadBytes,
        });
        return { deletedId: row.id, writeApplied: true as const };
      }
      if (input.action === "rename") {
        if (record.artifact.kind !== "file") {
          throw new ProtectedError(
            409,
            "widget_immutable",
            "Raw file tools cannot rename widget documents.",
          );
        }
        record.artifact.name = input.filename;
      } else {
        if (!scope.chatId) {
          throw new ProtectedError(409, "chat_required", "This action requires the current chat.");
        }
        const refs = new Set(record.artifact.chatIds);
        if (input.action === "attach") {
          refs.add(scope.chatId);
        } else {
          refs.delete(scope.chatId);
        }
        record.artifact.chatIds = [...refs].toSorted();
      }
      record.artifact.version = randomUUID();
      record.artifact.updatedAt = Date.now();
      await rewrite(scope, row, record);
      return { artifact: record.artifact, writeApplied: true as const };
    });
  }
  return {
    execute,
    publishWorkspace,
    readWorkspace,
    sharedView(artifact: ProtectedMemberArtifact, chatId: string): ProtectedMemberArtifact {
      const { source, ...rest } = artifact;
      return {
        ...rest,
        chatIds: [chatId],
        ...(source?.chatId === chatId ? { source: { chatId } } : {}),
      };
    },
    recover: (scope: Scope) => exclusive(scope, () => recover(scope)),
    migrate: (scope: Scope) => exclusive(scope, () => migrate(scope)),
    importWidget: (scope: Scope, chatId: string, widgetId: string) =>
      exclusive(scope, () => migrate(scope, chatId, widgetId)),
    removeMember: (scope: Scope) =>
      exclusive(scope, async () => {
        await recover(scope);
        for (const row of await rows(scope)) {
          const record = row.current;
          if (!record) {
            continue;
          }
          const deleting = await commit(scope, row.id, row, null, { kind: "delete", next: record });
          if (!deleting) {
            throw new Error("Member artifact deletion was not recorded.");
          }
          await resume(scope, deleting);
          options.deleted?.(scope, {
            id: `artifact:${row.id}`,
            bytes: row.storedBytes + record.payloadBytes,
          });
        }
        migratedProfiles.delete(scope.profileId);
      }),
    legacyPage: (scope: Scope, chats: ProtectedChatSummary[], cursor: string | null) =>
      exclusive(scope, async () => {
        await migrate(scope);
        const visible = new Map(chats.map((chat) => [chat.id, chat]));
        const artifacts: Artifact[] = [];
        const records = (await rows(scope)).flatMap(({ current }) =>
          current && permitted(scope, current) ? [current] : [],
        );
        for (const record of await holdSharedSources(scope, records)) {
          for (const chatId of record.artifact.chatIds) {
            const chat = visible.get(chatId);
            if (!chat) {
              continue;
            }
            const alias = legacyAlias(record, chatId);
            const common = {
              chatId,
              chatTitle: chat.title,
              updatedAt: chat.updatedAt,
              version: record.artifact.version,
            };
            artifacts.push(
              record.artifact.kind === "widget"
                ? {
                    ...common,
                    kind: "widget",
                    id: record.artifact.widgetId,
                    title: record.artifact.title,
                    version: record.artifact.widgetId,
                  }
                : {
                    ...common,
                    kind: "file",
                    id: alias,
                    name:
                      alias === `generated~${chatId}~${record.artifact.name}`
                        ? (generatedFileDisplayName(record.artifact.name) ?? record.artifact.name)
                        : record.artifact.name,
                    size: record.artifact.size,
                  },
            );
          }
        }
        let inputCursor: string | null = null;
        do {
          const inputs = await listProtectedArtifacts({
            files: scope.files,
            chats: chats.filter((chat) => !scope.shared || chat.id === scope.shared.chatId),
            cursor: inputCursor,
            maxFileBytes: Number.MAX_SAFE_INTEGER,
          });
          artifacts.push(
            ...inputs.artifacts.filter(
              (item) => item.kind === "file" && isChatAttachmentFilename(item.name),
            ),
          );
          inputCursor = inputs.nextCursor ?? null;
        } while (inputCursor);
        return pageProtectedArtifacts(artifacts, cursor);
      }),
    resolve: (scope: Scope, id: string) =>
      exclusive(scope, async () => {
        await migrate(scope);
        return (await target(scope, id)).record;
      }),
    readStoredFile,
    async preview(scope: Scope, chats: readonly { id: string; version: string }[]) {
      return exclusive(scope, async () => {
        await migrate(scope);
        const selected = new Set(chats.map((chat) => chat.id));
        const artifacts = (await rows(scope)).flatMap((row) =>
          row.current ? [row.current.artifact] : [],
        );
        const linked = artifacts.filter((artifact) =>
          artifact.chatIds.some((id) => selected.has(id)),
        );
        return {
          version: createHash("sha256").update(JSON.stringify({ chats, artifacts })).digest("hex"),
          chats: [...chats],
          exclusiveArtifacts:
            linked.filter((artifact) => artifact.chatIds.every((id) => selected.has(id))).length +
            (await countUploads(scope, selected)),
          sharedArtifacts: linked.filter((artifact) =>
            artifact.chatIds.some((id) => !selected.has(id)),
          ).length,
          standaloneArtifacts: artifacts.filter((artifact) => !artifact.chatIds.length).length,
        };
      });
    },
    async retireChats(
      scope: Scope,
      chatIds: readonly string[],
      retention: "retain" | "delete-exclusive",
      preview?: {
        chats: readonly { id: string; version: string }[];
        expectedPreviewVersion?: string;
      },
      uploadNames?: ReadonlyMap<string, string>,
    ) {
      return exclusive(scope, async () => {
        await migrate(scope);
        if (retention === "retain") {
          for (const chatId of chatIds) {
            await migrate(scope, chatId, undefined, true, uploadNames);
          }
        }
        const selected = new Set(chatIds);
        const inventory = await rows(scope);
        if (retention === "delete-exclusive") {
          const artifacts = inventory.flatMap((row) => (row.current ? [row.current.artifact] : []));
          const version = createHash("sha256")
            .update(JSON.stringify({ chats: preview?.chats, artifacts }))
            .digest("hex");
          if (!preview?.expectedPreviewVersion || preview.expectedPreviewVersion !== version) {
            throw new ProtectedError(
              412,
              "preview_mismatch",
              "The affected files changed. Review the deletion again.",
            );
          }
        }
        // Uploads still in the chat are removed with its directory; only the kept ones have rows.
        let deletedArtifacts =
          retention === "delete-exclusive" ? await countUploads(scope, selected) : 0;
        let retainedArtifacts = 0;
        for (const row of inventory) {
          const record = row.current;
          if (!record) {
            continue;
          }
          const linked = record.artifact.chatIds.some((id) => selected.has(id));
          const sourceDeleted =
            record.artifact.source?.chatId !== undefined &&
            selected.has(record.artifact.source.chatId);
          if (!linked && !sourceDeleted) {
            continue;
          }
          if (
            retention === "delete-exclusive" &&
            linked &&
            record.artifact.chatIds.every((id) => selected.has(id))
          ) {
            const deleting = await commit(scope, row.id, row, null, {
              kind: "delete",
              next: record,
            });
            if (!deleting) {
              throw new Error("Artifact deletion was not recorded.");
            }
            await resume(scope, deleting);
            options.deleted?.(scope, {
              id: `artifact:${row.id}`,
              bytes: row.storedBytes + record.payloadBytes,
            });
            deletedArtifacts++;
          } else {
            record.artifact.chatIds = record.artifact.chatIds.filter((id) => !selected.has(id));
            const source = record.artifact.source?.chatId;
            if (source !== undefined && selected.has(source) && record.artifact.source) {
              delete record.artifact.source.chatId;
            }
            record.artifact.version = randomUUID();
            await rewrite(scope, row, record);
            retainedArtifacts++;
          }
        }
        return { retainedArtifacts, deletedArtifacts };
      });
    },
  };
}
export type ProtectedMemberArtifactsOwner = ReturnType<typeof createProtectedMemberArtifacts>;
