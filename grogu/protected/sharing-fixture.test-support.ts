import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MockTracker } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { ProtectedMeSchema } from "../../packages/gateway-protocol/src/protected.js";
import { closeSessionTranscriptReconcileWorkerPool } from "../../src/config/sessions/session-transcript-reconcile-pool.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { addProtectedSubject, migrateProtectedSubjects } from "./admission-store.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { measureProtectedStorage } from "./capacity.js";
import { createProtectedChats, mainJournalPost } from "./chats.js";
import { ProtectedError } from "./errors.js";
import { createProtectedHttp } from "./http.js";
import { MEMBER_WORKER_CHUNK_BYTES } from "./member-worker-contract.js";
import { NativeWorkerRequestFailure, type NativeSession } from "./member-worker-native-session.js";
import { createProtectedModelAccounts } from "./model-accounts.js";
import type { SdkJournalSnapshotManifest } from "./sdk-journal-snapshot.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";
import { telemetryDatabaseName, telemetrySchemaVersion } from "./telemetry-contract.js";
import { hasProtectedTelemetryDatabase } from "./telemetry-store.js";
import type { ProtectedTurn, ProtectedTurns } from "./turns.js";

export const subjects = {
  admin: "00000000-0000-4000-8000-000000000001",
  owner: "00000000-0000-4000-8000-000000000002",
  recipient: "00000000-0000-4000-8000-000000000003",
  second: "00000000-0000-4000-8000-000000000004",
  outsider: "00000000-0000-4000-8000-000000000005",
  development: `service-token:${"d".repeat(32)}.access`,
};
export type Member = keyof typeof subjects;

// Send and automation settlement do not await the telemetry writer.
export async function waitForTelemetry(
  stateDir: string,
  target: string | { requestId: string },
  event?: "turn.timing" | "turn.diagnostics" | "automation.delivery",
) {
  const deadline = performance.now() + 10_000;
  const filename = path.join(stateDir, "telemetry", telemetryDatabaseName);
  const byRunId = typeof target === "string";
  const id = byRunId ? target : target.requestId;
  const column = byRunId ? "trace_id" : "request_id";
  do {
    if (await hasProtectedTelemetryDatabase(stateDir)) {
      using db = new DatabaseSync(filename, { readOnly: true, timeout: 1_000 });
      if (
        db.prepare("PRAGMA user_version").get()?.user_version === telemetrySchemaVersion &&
        db
          .prepare(
            `SELECT 1 FROM traces
             WHERE traces.${column} = ? AND traces.ended_at_ms IS NOT NULL AND
               (? IS NULL OR EXISTS (
                 SELECT 1 FROM events WHERE events.trace_id = traces.trace_id AND events.type = ?
               ))
             LIMIT 1`,
          )
          .get(id, event ?? null, event ?? null)
      ) {
        return;
      }
    }
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(`Telemetry did not commit ${event ?? "the completed trace"} for ${column} ${id}`);
}

export function mockSyntheticWebPush(mock: MockTracker) {
  const runtime = {
    generateVAPIDKeys: () => ({ publicKey: "synthetic-public", privateKey: "synthetic-private" }),
    setVapidDetails() {},
    async sendNotification(
      ..._args: Parameters<typeof import("web-push").sendNotification>
    ): Promise<{ statusCode: number }> {
      throw new Error("Web Push is not configured for this test.");
    },
  };
  // The runtime caches the imported object; each test overrides only its sender.
  const module = mock.module("web-push", { exports: { default: runtime } });
  return { runtime, restore: () => module.restore() };
}

export async function connectSyntheticCopilot(stateDir: string, profileId: string) {
  const accounts = createProtectedModelAccounts(stateDir, () => {});
  await accounts.connect(
    { profileId, assertCurrent() {}, async revalidate() {} },
    { accessToken: "gho_syntheticJournalMember" },
  );
}

export type FixtureCleanup = {
  after(callback: () => void | Promise<void>): void;
  diagnostic?(message: string): void;
};

type SyntheticJournalOpening = Awaited<
  ReturnType<
    NonNullable<
      Parameters<NonNullable<ProtectedTurns["mainJournalWorker"]>["openNativeCopilot"]>[6]
    >
  >
>;

type SyntheticToolInvocation = { toolCallId: string; toolName: string; arguments: object };

const syntheticJournalWorker = () => ({
  bootGeneration: randomUUID(),
  workspaceId: randomUUID(),
  jobId: randomUUID(),
});

async function openSyntheticJournal({
  leaseId,
  restore,
  sdkSessionId: restoredSessionId,
}: SyntheticJournalOpening) {
  let sdkSessionId = restoredSessionId ?? randomUUID();
  const files = {
    "events.jsonl": Buffer.alloc(0),
    "workspace.yaml": Buffer.from("fixture: true\n"),
  };
  if (restore) {
    for (const { name, bytes } of restore.files) {
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < bytes;) {
        const { data }: { data: Uint8Array } = await restore.read(
          name,
          offset,
          Math.min(bytes - offset, MEMBER_WORKER_CHUNK_BYTES),
        );
        assert.ok(data.length);
        chunks.push(Buffer.from(data));
        offset += data.length;
      }
      files[name] = Buffer.concat(chunks, bytes);
    }
  }
  const append = (type: string, data: object) => {
    files["events.jsonl"] = Buffer.concat([
      files["events.jsonl"],
      Buffer.from(`${JSON.stringify({ type, id: randomUUID(), data })}\n`),
    ]);
  };
  const truncate = (eventId: string) => {
    assert.ok(restore);
    const rows = files["events.jsonl"].toString("utf8").trimEnd().split("\n");
    const cut = rows.findIndex((row) => JSON.parse(row).id === eventId);
    assert.ok(cut >= 0);
    files["events.jsonl"] = Buffer.from(
      rows
        .slice(0, cut)
        .map((row) => `${row}\n`)
        .join(""),
    );
  };
  const manifest = (): SdkJournalSnapshotManifest => ({
    leaseId,
    sdkSessionId,
    files: (["events.jsonl", "workspace.yaml"] as const).map((name) => ({
      name,
      bytes: files[name].length,
      sha256: createHash("sha256").update(files[name]).digest("hex"),
    })),
  });
  const read = async (name: keyof typeof files, offset: number, limit: number) => {
    const content = files[name];
    const data = content.subarray(offset, offset + limit);
    return { data, totalBytes: content.length, eof: offset + data.length === content.length };
  };
  return {
    append,
    history() {
      return files["events.jsonl"]
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          const event: unknown = JSON.parse(line);
          if (!isRecord(event) || !isRecord(event.data) || typeof event.data.content !== "string") {
            return [];
          }
          if (event.type === "user.message" || event.type === "assistant.message") {
            return [
              {
                role: event.type === "user.message" ? "user" : "assistant",
                content: event.data.content,
              },
            ];
          }
          return [];
        });
    },
    truncate,
    fork(eventId?: string) {
      assert.ok(restore);
      if (eventId) {
        truncate(eventId);
      }
      sdkSessionId = randomUUID();
    },
    manifest,
    read,
  };
}

type SyntheticJournalCheckpoint = Awaited<
  ReturnType<NonNullable<ProtectedTurn["prepareMainJournal"]>["prepare"]>
>;

type SyntheticNativeSend = Parameters<NativeSession["send"]>[0];
type SyntheticNativeTool = Parameters<SyntheticNativeSend["onTool"]>[0];

export function createSyntheticJournalWorker(
  respond?: (
    request: SyntheticNativeSend["turn"],
    callTool: (tool: Omit<SyntheticNativeTool, "type" | "turnId">) => Promise<string>,
    signal: AbortSignal,
    history: Array<{ role: string; content: string }>,
  ) => Promise<string>,
): NonNullable<ProtectedTurns["mainJournalWorker"]> {
  return {
    async openNativeCopilot(authority, opening, _sparky, _mark, _warm, _note, prepare) {
      assert.ok(prepare && (opening.historyOnly || respond));
      const worker = syntheticJournalWorker();
      const { append, fork, history, manifest, read, truncate } = await openSyntheticJournal(
        await prepare(worker, () => worker),
      );
      const session: NativeSession = {
        sessionId: opening.sessionId,
        async claim() {
          assert.fail("Synthetic history sessions cannot be claimed.");
        },
        async close() {},
        async send(input) {
          assert.ok(respond && !opening.historyOnly);
          const { clientTurnId, displayPrompt, prompt, resumeFirstMessage } = input.turn;
          assert.ok(clientTurnId && !resumeFirstMessage && !input.images?.length);
          const messageId = randomUUID();
          const turnId = randomUUID();
          const previousMessages = history();
          append("user.message", { messageId, clientTurnId, content: displayPrompt ?? prompt });
          if (input.commitFirstMessage) {
            await input.commitFirstMessage(await seal(), messageId);
          }
          append("assistant.turn_start", { turnId });
          input.onSparkyRequestTools?.(input.turn.tools.map(({ name }) => name));
          const answer = await respond(
            input.turn,
            async (event) => {
              input.authority.assertCurrent();
              const activity = {
                type: "activity" as const,
                turnId,
                callId: event.callId,
                name: event.name,
              };
              await input.onEvent({ ...activity, status: "running" });
              const result = await input.onTool(
                { ...event, type: "tool", turnId },
                input.authority.signal,
                worker,
              );
              assert.equal(result.type, "reply");
              await input.onEvent({ ...activity, status: "done" });
              return result.text;
            },
            input.authority.signal,
            previousMessages,
          );
          append("assistant.message", { turnId, originatingMessageId: messageId, content: answer });
          append("assistant.turn_end", { turnId });
          await input.onEvent({ type: "delta", turnId, text: answer });
          assert.ok(input.commitJournal);
          await input.commitJournal(await seal(), answer);
          return { type: "complete", text: answer };
        },
        async importHistoryMessage(message) {
          authority.assertCurrent();
          assert.equal(message.role, "assistant");
          append("assistant.message", { messageId: message.messageId, content: message.text });
        },
        async forkHistory(eventId) {
          authority.assertCurrent();
          fork(eventId);
        },
        async truncateHistory(eventId) {
          authority.assertCurrent();
          truncate(eventId);
        },
        sealJournal: seal,
      };
      async function seal() {
        return {
          manifest: manifest(),
          source: {
            assertCurrent: authority.assertCurrent,
            async manifest() {
              return manifest();
            },
            read,
            async restore() {
              assert.fail("Synthetic history sessions restore before opening.");
            },
          },
        };
      }
      return session;
    },
  };
}

export const syntheticHistoryWorker = createSyntheticJournalWorker();

export function syntheticSparkyJournalWorker(baseUrl: string, key: string) {
  return createSyntheticJournalWorker(async (turn, callTool, signal, history) => {
    const messages: object[] = [
      { role: "system", content: turn.promptContext },
      ...history,
      { role: "user", content: turn.prompt },
    ];
    const tools = turn.tools.map((tool) => ({ type: "function", function: tool }));
    for (let request = 0; request < 16; request++) {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: turn.model, messages, tools, stream: true }),
        signal,
      });
      const body = await response.text();
      if (!response.ok) {
        throw new NativeWorkerRequestFailure(
          {
            reason: response.status === 429 ? "rate_limit" : "http_error",
            status: response.status,
          },
          false,
        );
      }
      let answer = "";
      const calls: unknown[] = [];
      for (const line of body.split("\n")) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") {
          continue;
        }
        const chunk: unknown = JSON.parse(line.slice(6));
        assert.ok(isRecord(chunk) && Array.isArray(chunk.choices));
        const choice: unknown = chunk.choices[0];
        assert.ok(isRecord(choice) && isRecord(choice.delta));
        const delta = choice.delta;
        if (typeof delta.content === "string") {
          answer += delta.content;
        }
        if (Array.isArray(delta.tool_calls)) {
          calls.push(...delta.tool_calls);
        }
      }
      if (!calls.length) {
        return answer;
      }
      messages.push({ role: "assistant", tool_calls: calls });
      for (const call of calls) {
        assert.ok(isRecord(call) && typeof call.id === "string" && isRecord(call.function));
        const { name, arguments: raw } = call.function;
        assert.ok(typeof name === "string" && typeof raw === "string");
        const args: unknown = JSON.parse(raw);
        const content = await callTool({ name, callId: call.id, arguments: args });
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
    }
    return assert.fail("Synthetic provider exceeded the tool round budget.");
  });
}

export async function admitSyntheticReply(
  turn: Pick<
    ProtectedTurn,
    "prepareMainJournal" | "input" | "runId" | "ownerTestSessionHash" | "replyToPostId" | "steering"
  >,
  journalImages?: readonly { bytes: Buffer; mimeType: string }[],
) {
  const journal = turn.prepareMainJournal;
  assert.ok(journal, "Synthetic turns need an admitted journal.");
  const worker = syntheticJournalWorker();
  const checkpoint = await journal.prepare({ worker, readWorkerFence: () => worker });
  const { append, manifest, read } = await openSyntheticJournal(checkpoint.opening);
  const messageId = randomUUID();
  const requestId = turn.input.requestId ?? turn.runId;
  const inputImages = (turn.input.attachments ?? []).flatMap(({ modelImage }) => modelImage ?? []);
  const images = (journalImages ?? inputImages).map(({ bytes, mimeType }) => {
    const asset = {
      assetId: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      mimeType,
      byteLength: bytes.length,
    };
    append("session.binary_asset", { ...asset, type: "image", data: bytes.toString("base64") });
    return { type: "blob", assetId: asset.assetId, mimeType, byteLength: bytes.length };
  });
  const admitted = {
    requestId,
    runId: turn.runId,
    userText: turn.input.text,
    replyToPostId: turn.replyToPostId,
    attachments: turn.input.attachments?.map(({ metadata }) => metadata),
    modelImages: inputImages.map(({ bytes, mimeType }) => ({
      mimeType,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    })),
    ownerTestSessionHash: turn.ownerTestSessionHash,
  };
  append("user.message", {
    messageId,
    clientTurnId: requestId,
    content: turn.input.text,
    ...(images.length && { attachments: images }),
  });
  if (checkpoint.publishFirstMessage) {
    await checkpoint.publishFirstMessage(manifest(), read, { ...admitted, messageId });
    await journal.onFirstMessage?.();
  }
  return async (
    answer: string,
    reply?: Parameters<SyntheticJournalCheckpoint["publish"]>[2]["reply"],
    {
      toolInvocation,
      takeSteering,
      stopped,
      answerBeforeSteering,
      ...metadata
    }: Pick<
      Parameters<SyntheticJournalCheckpoint["publish"]>[2],
      "activityFileIds" | "replyUsage"
    > & {
      toolInvocation?: SyntheticToolInvocation;
      takeSteering?: readonly { id: string; text: string }[];
      stopped?: true;
      answerBeforeSteering?: string;
    } = {},
  ) => {
    let turnId = randomUUID();
    append("assistant.turn_start", { turnId });
    if (toolInvocation) {
      append("tool.execution_start", { ...toolInvocation, turnId });
      append("tool.execution_complete", { toolCallId: toolInvocation.toolCallId, success: true });
    }
    if (answerBeforeSteering) {
      append("assistant.message", {
        turnId,
        originatingMessageId: messageId,
        content: answerBeforeSteering,
      });
      append("assistant.turn_end", { turnId });
      turnId = randomUUID();
    }
    for (const { id, text } of takeSteering ?? []) {
      append("user.message", {
        messageId: randomUUID(),
        clientTurnId: id,
        delivery: answerBeforeSteering ? "queued" : "steering",
        turnId,
        content: text,
      });
    }
    if (answerBeforeSteering) {
      append("assistant.turn_start", { turnId });
    }
    if (stopped) {
      append("abort", {});
    } else {
      append("assistant.message", { turnId, originatingMessageId: messageId, content: answer });
    }
    append("assistant.turn_end", { turnId });
    if (stopped && answer) {
      append("assistant.message", { messageId: randomUUID(), content: answer });
    }
    await checkpoint.publish(manifest(), read, {
      ...admitted,
      ...metadata,
      ...(stopped && { stopped }),
      ...(turn.steering && { steering: turn.steering.expected() }),
      answer,
      reply,
    });
  };
}

export async function publishSyntheticReply(
  turn: ProtectedTurn,
  answer: string,
  reply?: Parameters<SyntheticJournalCheckpoint["publish"]>[2]["reply"],
) {
  const publish = await admitSyntheticReply(turn);
  await turn.delta(answer);
  await publish(answer, reply);
}

export async function createSharingFixture(
  t: FixtureCleanup,
  onTurn?: (turn: ProtectedTurn) => Promise<true | void>,
  deferredMember?: Member,
  options: {
    origin?: string;
    filesOrigin?: string;
    accessIssuer?: string;
    stateDir?: string;
    maxChatsPerUser?: number;
    maxFileBytes?: number | null;
    storageUserBytes?: number;
    withMemoryReview?: boolean;
    assertStorageHostCurrent?: () => void;
    assertIdentityCurrent?: (request: Request) => void;
    revalidateIdentity?: (request: Request) => void | Promise<void>;
    proxyDisclosures?: Parameters<typeof createProtectedHttp>[0]["proxyDisclosures"];
    probeGuestReadiness?: Parameters<typeof createProtectedHttp>[0]["probeGuestReadiness"];
    agentExtensions?: Parameters<typeof createProtectedHttp>[0]["agentExtensions"];
    reportReader?: Parameters<typeof createProtectedHttp>[0]["reportReader"];
    ownerCopilotDelegation?: Parameters<typeof createProtectedHttp>[0]["ownerCopilotDelegation"];
    managedResearchOwnerFactory?: Parameters<
      typeof createProtectedHttp
    >[0]["managedResearchOwnerFactory"];
    localPersonalConnections?: boolean;
  } = {},
) {
  const stateDir =
    options.stateDir ?? path.resolve(".artifacts", `protected-sharing-test-${randomUUID()}`);
  const origin = options.origin ?? "https://alcove.example";
  const maxFileBytes = options.maxFileBytes === undefined ? 4096 : options.maxFileBytes;
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const issuer = options.accessIssuer ?? "https://access.example";
  const allowed = new Set<string>(
    Object.entries(subjects)
      .filter(([member]) => member !== deferredMember)
      .map(([, subject]) => subject),
  );
  const expiresAt = Date.now() + 86_400_000;
  await prepareProtectedSharedState(stateDir, () => {});
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [...allowed] });
  const encryption = createStorageValueEncryption(randomBytes(32));
  const usersRoot = await root(usersDir);
  const memoryReview = options.withMemoryReview
    ? (await import("./memory-review.js")).createProtectedMemoryReview()
    : undefined;
  const storageLimits = {
    globalBytes: 50_000_000,
    userBytes: options.storageUserBytes ?? 10_000_000,
    freeFloorBytes: 1,
  };
  let canonicalResearchRun: ProtectedTurns["run"] | undefined;
  const httpOptions: Parameters<typeof createProtectedHttp>[0] = {
    origin,
    filesOrigin: options.filesOrigin,
    accessIssuer: issuer,
    directory: {
      issuer,
      get allowedSubjects() {
        return [...allowed];
      },
    },
    ownerSubject: subjects.admin,
    ownerCopilotDelegation: options.ownerCopilotDelegation,
    probeGuestReadiness: options.probeGuestReadiness,
    reportReader: options.reportReader,
    onRemoveSubject: (subject) => allowed.delete(subject),
    stateDir,
    usersRoot,
    encryption,
    memoryReview,
    verifyIdentity: async (request) => {
      const subject = request.headers.get("x-test-subject") ?? "";
      if (!allowed.has(subject)) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }

      const login = request.headers.get("x-test-login");
      const ownerTest = subject === subjects.admin && login === "owner-test";
      const ownerStorage = ownerTest && request.headers.get("x-grogu-owner-storage") === "owner";
      return {
        issuer,
        subject,
        kind: subject === subjects.development ? "development" : "human",
        ...(ownerTest && {
          ownerTestLane: true as const,
          ...(!ownerStorage && { storageSubject: subjects.development }),
        }),
        sessionId: ownerStorage ? "owner-test-owner-storage" : (login ?? `session-${subject}`),
        expiresAt,
        assertCurrent() {
          options.assertIdentityCurrent?.(request);
        },
        async revalidate() {
          await options.revalidateIdentity?.(request);
        },
      };
    },
    maxChatsPerUser: options.maxChatsPerUser ?? 5,
    maxFileBytes,
    proxyDisclosures: options.proxyDisclosures,
    agentExtensions: options.agentExtensions,
    managedResearchOwnerFactory: options.managedResearchOwnerFactory,
    localPersonalConnections: options.localPersonalConnections,
    storageLimits,
    assertStorageHostCurrent: options.assertStorageHostCurrent,
    turns: {
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          thinking: { levels: ["low", "medium"], default: "low" },
        },
      ],
      mainJournalWorker: syntheticHistoryWorker,
      async run(turn) {
        try {
          if (await onTurn?.(turn)) {
            return;
          }
          if (
            turn.automationContextAccess !== undefined &&
            turn.researchTopics &&
            !turn.researchTopics.producer &&
            canonicalResearchRun
          ) {
            return await canonicalResearchRun(turn);
          }
          await publishSyntheticReply(
            turn,
            turn.automationContextAccess
              ? "[[GROGU_NOTIFICATION]]\nSynthetic reply for the automation.\n[[/GROGU_NOTIFICATION]]"
              : `Synthetic reply to ${turn.input.text}`,
          );
        } catch (error) {
          t.diagnostic?.(error instanceof Error ? (error.stack ?? error.message) : String(error));
          throw error;
        }
      },
    },
  };
  let activeHttpOptions = httpOptions;
  let app = createProtectedHttp(activeHttpOptions);
  const chats = createProtectedChats({
    stateDir,
    maxChatsPerUser: options.maxChatsPerUser ?? 5,
    agentCatalog: createProtectedAgentCatalog(options.agentExtensions),
    usersRoot,
    encryption,
    maxFileBytes,
  });
  const databasePath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir });
  t.after(async () => {
    await app.shutdown();
    const { closePreparedModelRuntimeSnapshots } =
      await import("../../src/agents/prepared-model-runtime.lifecycle.js");
    const { closeSkillsWatchers } = await import("../../src/skills/runtime/refresh.js");
    await closePreparedModelRuntimeSnapshots();
    await closeSkillsWatchers();
    encryption.dispose();
    await closeSessionTranscriptReconcileWorkerPool();
    await closeOpenClawAgentDatabasesAsync(stateDir);
    // Whole-runtime close also retires session workers, whose environment snapshot can
    // name this state directory after a case points OPENCLAW_STATE_DIR here.
    await closeOpenClawStateDatabaseAsync();
    await rm(stateDir, { recursive: true, force: true });
  });

  const profiles = new Map<Member, string>();
  const call = (
    member: Member,
    pathname: string,
    init: {
      method?: string;
      body?: object;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${pathname}`, {
        method: init.method ?? "GET",
        signal: init.signal,
        headers: {
          origin,
          "x-test-subject": subjects[member],
          ...(profiles.has(member) ? { "x-grogu-profile": profiles.get(member)! } : {}),
          ...(init.body && !(init.body instanceof FormData)
            ? { "content-type": "application/json" }
            : {}),
          ...init.headers,
        },
        ...(init.body
          ? { body: init.body instanceof FormData ? init.body : JSON.stringify(init.body) }
          : {}),
      }),
    );
  const ok = async (response: Response, status = 200) => {
    assert.equal(response.status, status, await response.clone().text());
    return status === 204 ? undefined : await response.json();
  };
  const errorCode = async (response: Response) => (await response.json()).error.code;

  for (const member of Object.keys(subjects) as Member[]) {
    if (member === deferredMember) {
      continue;
    }
    const me = await ok(await call(member, "/me"));
    assert.ok(Value.Check(ProtectedMeSchema, me));
    assert.equal(me.capabilities.sharing, member !== "development");
    profiles.set(member, me.user.id);
  }
  const id = (member: Member) => profiles.get(member)!;
  await ok(
    await call("owner", "/account/name", {
      method: "PUT",
      body: { displayName: "Synthetic Owner" },
    }),
  );
  const removeMember = async (member: Member) => {
    const { people } = await ok(await call("admin", "/admin/people"));
    const person = people.find((entry: { subject?: string }) => entry.subject === subjects[member]);
    await ok(
      await call("admin", `/admin/people/${person.id}/remove`, { method: "POST", body: {} }),
    );
  };
  // Uses the service's measurement owner, so a limit squeezed from it admits nothing new.
  const globalUsage = async () =>
    (
      await measureProtectedStorage(
        protectedStorageMeasurement({ chats, usersRoot, maxFileBytes, encryption, stateDir }),
        id("owner"),
        () => {},
        true,
      )
    ).globalBytes;
  return {
    get app() {
      return app;
    },
    stateDir,
    usersRoot,
    encryption,
    storageLimits,
    globalUsage,
    chats,
    async appendJournalPost(
      member: Member,
      chatId: string,
      operationId: string,
      message: Parameters<typeof mainJournalPost>[0],
    ) {
      const authority = {
        profileId: id(member),
        assertCurrent() {},
        async revalidate() {},
        signal: new AbortController().signal,
      };
      const files = await createAuthorizedUserFiles({
        ...authority,
        usersRoot,
        encryption,
        maxBytes: maxFileBytes,
      });
      try {
        await chats.editSdkJournal({
          authority,
          chatId,
          files,
          scripts: syntheticHistoryWorker,
          retainForRecovery: () => assert.fail("Synthetic journal post must settle."),
          edit: { type: "append", operationId, message: mainJournalPost(message) },
        });
        const receipt = await chats.readSdkJournalReceipt(authority, chatId, operationId);
        assert.ok(receipt, "Synthetic journal post must have a receipt.");
        return receipt;
      } finally {
        files.dispose();
      }
    },
    async seedJournal(
      member: Member,
      chatId: string,
      text: string,
      answer: string,
      {
        runId = randomUUID(),
        reply,
        toolInvocation,
      }: {
        runId?: string;
        reply?: Parameters<SyntheticJournalCheckpoint["publish"]>[2]["reply"];
        toolInvocation?: SyntheticToolInvocation;
      } = {},
    ) {
      const authority = { profileId: id(member), assertCurrent() {}, async revalidate() {} };
      const files = await createAuthorizedUserFiles({
        ...authority,
        usersRoot,
        encryption,
        maxBytes: maxFileBytes,
      });
      try {
        const entry = await chats.readEntry(authority, chatId);
        const publish = await admitSyntheticReply({
          runId,
          input: { text, provider: "sparky", model: "synthetic" },
          prepareMainJournal: {
            generation: entry.protectedSdkJournal?.generation ?? null,
            prepare: (fence) =>
              chats.prepareSdkJournalTurn({
                ...fence,
                chatId,
                authority,
                files,
                expectedGeneration: entry.protectedSdkJournal?.generation ?? null,
                retainForRecovery: () => assert.fail("Synthetic journal must settle."),
              }),
          },
        });
        await publish(answer, reply, { toolInvocation });
      } finally {
        files.dispose();
      }
    },
    databasePath,
    call,
    ok,
    errorCode,
    id,
    removeMember,
    useCanonicalResearchRun: (run: ProtectedTurns["run"]) => {
      canonicalResearchRun = run;
    },
    useCanonicalTurns: (turns: typeof httpOptions.turns) => {
      httpOptions.turns = turns;
      activeHttpOptions.turns = turns;
    },
    admitMember: async (member: Member, route: "/me" | "/account" = "/me") => {
      await addProtectedSubject(stateDir, {
        issuer,
        subject: subjects[member],
      });
      allowed.add(subjects[member]);
      const me = await ok(await call(member, route));
      profiles.set(member, me.user.id);
    },
    stop: () => app.shutdown(),
    restart: async ({
      startAutomations = true,
      ...overrides
    }: Pick<
      typeof httpOptions,
      | "syntheticScheduledPersonalRead"
      | "localScheduledCalendarRead"
      | "reportReader"
      | "ownerCopilotChat"
      | "ownerCopilotAllChats"
      | "ownerCopilotScheduled"
      | "copilotTestSubject"
      | "ownerTestStorageSubject"
      | "readPersonalConnectionsStatus"
      | "ownerGmail"
      | "heartbeatSparky"
      | "localForegroundCalendarList"
      | "localForegroundRecentMessages"
      | "syntheticForegroundRecentMessages"
      | "privateConnectorCopilotOrigin"
    > & { startAutomations?: boolean } = {}) => {
      await app.shutdown();
      activeHttpOptions = { ...httpOptions, ...overrides };
      app = createProtectedHttp(activeHttpOptions);
      if (activeHttpOptions.assertStorageHostCurrent) {
        await app.initializeStorageMeasurement();
      }
      await app.startChatModelFallback();
      if (startAutomations) {
        await app.startAutomations(() => {});
      }
    },
  };
}
