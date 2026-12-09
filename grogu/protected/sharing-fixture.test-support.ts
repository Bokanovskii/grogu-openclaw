import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { ProtectedMeSchema } from "../../packages/gateway-protocol/src/protected.js";
import { appendTranscriptMessage } from "../../src/config/sessions/session-accessor.js";
import { closeSessionTranscriptReconcileWorkerPool } from "../../src/config/sessions/session-transcript-reconcile-pool.js";
import { root } from "../../src/infra/fs-safe.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { createStorageValueEncryption } from "../../src/storage/encryption.js";
import { addProtectedSubject, migrateProtectedSubjects } from "./admission-store.js";
import { createProtectedAgentCatalog } from "./agents.js";
import { measureProtectedStorage } from "./capacity.js";
import { createProtectedChats } from "./chats.js";
import { ProtectedError } from "./errors.js";
import { createProtectedHttp } from "./http.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";
import type { ProtectedTurns } from "./turns.js";

export const subjects = {
  admin: "00000000-0000-4000-8000-000000000001",
  owner: "00000000-0000-4000-8000-000000000002",
  recipient: "00000000-0000-4000-8000-000000000003",
  second: "00000000-0000-4000-8000-000000000004",
  outsider: "00000000-0000-4000-8000-000000000005",
  development: `service-token:${"d".repeat(32)}.access`,
};
export type Member = keyof typeof subjects;

export type FixtureCleanup = {
  after(callback: () => void | Promise<void>): void;
};

export async function createSharingFixture(
  t: FixtureCleanup,
  onTurn?: ProtectedTurns["run"],
  deferredMember?: Member,
  options: {
    origin?: string;
    accessIssuer?: string;
    stateDir?: string;
    maxChatsPerUser?: number;
    maxFileBytes?: number | null;
    assertStorageHostCurrent?: () => void;
    proxyDisclosures?: Parameters<typeof createProtectedHttp>[0]["proxyDisclosures"];
    agentExtensions?: Parameters<typeof createProtectedHttp>[0]["agentExtensions"];
    reportReader?: Parameters<typeof createProtectedHttp>[0]["reportReader"];
    ownerCopilotDelegation?: Parameters<typeof createProtectedHttp>[0]["ownerCopilotDelegation"];
    managedResearchOwnerFactory?: Parameters<
      typeof createProtectedHttp
    >[0]["managedResearchOwnerFactory"];
    readPersonalConnectionsStatus?: Parameters<
      typeof createProtectedHttp
    >[0]["readPersonalConnectionsStatus"];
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
  const storageLimits = { globalBytes: 50_000_000, userBytes: 10_000_000, freeFloorBytes: 1 };
  let canonicalResearchRun: ProtectedTurns["run"] | undefined;
  const httpOptions: Parameters<typeof createProtectedHttp>[0] = {
    origin,
    accessIssuer: issuer,
    directory: {
      issuer,
      get allowedSubjects() {
        return [...allowed];
      },
    },
    ownerSubject: subjects.admin,
    ownerCopilotDelegation: options.ownerCopilotDelegation,
    reportReader: options.reportReader,
    onRemoveSubject: (subject) => allowed.delete(subject),
    stateDir,
    usersRoot,
    encryption,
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
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: options.maxChatsPerUser ?? 5,
    maxFileBytes,
    proxyDisclosures: options.proxyDisclosures,
    agentExtensions: options.agentExtensions,
    managedResearchOwnerFactory: options.managedResearchOwnerFactory,
    readPersonalConnectionsStatus: options.readPersonalConnectionsStatus,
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
      async run(turn) {
        const intent = await onTurn?.(turn);
        if (intent) {
          return intent;
        }
        if (turn.researchPass && canonicalResearchRun) {
          return await canonicalResearchRun(turn);
        }
        if (turn.input.requestId) {
          await turn.saveUserMessage();
        }
        for (const message of [
          ...(turn.input.requestId ? [] : [{ role: "user" as const, content: turn.input.text }]),
          {
            role: "assistant" as const,
            content: turn.automationContextAccess
              ? "[[GROGU_NOTIFICATION]]\nSynthetic reply for the automation.\n[[/GROGU_NOTIFICATION]]"
              : `Synthetic reply to ${turn.input.text}`,
            stopReason: "stop" as const,
          },
        ]) {
          turn.assertCurrent();
          await appendTranscriptMessage(
            { ...turn.target, sessionId: turn.id, env: { OPENCLAW_STATE_DIR: stateDir } },
            { message },
          );
        }
      },
      async steer() {
        assert.fail("This fixture does not steer turns.");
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
    capabilities = "sharing-v1",
  ) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${pathname}`, {
        method: init.method ?? "GET",
        signal: init.signal,
        headers: {
          origin,
          "x-test-subject": subjects[member],
          ...(capabilities ? { "X-Alcove-Capabilities": capabilities } : {}),
          ...(profiles.has(member) ? { "x-grogu-profile": profiles.get(member)! } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      }),
    );
  const ok = async (response: Response, status = 200) => {
    assert.equal(response.status, status, await response.clone().text());
    return status === 204 ? undefined : await response.json();
  };
  const errorCode = async (response: Response) => (await response.json()).error.code;

  const legacyMe = await ok(await call("owner", "/me", {}, ""));
  assert.equal("sharing" in legacyMe.capabilities, false);
  for (const member of Object.keys(subjects) as Member[]) {
    if (member === deferredMember) {
      continue;
    }
    const me = await ok(await call(member, "/me", {}, "profile-v1, agents-v1, sharing-v1"));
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
      const me = await ok(await call(member, route, {}, "profile-v1"));
      profiles.set(member, me.user.id);
    },
    stop: () => app.shutdown(),
    restart: async (
      overrides?: Pick<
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
      >,
    ) => {
      await app.shutdown();
      activeHttpOptions = { ...httpOptions, ...overrides };
      app = createProtectedHttp(activeHttpOptions);
      await app.startChatModelFallback();
      await app.startAutomations(() => {});
    },
  };
}
