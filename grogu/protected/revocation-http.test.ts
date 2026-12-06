import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import {
  isProtectedForegroundGmailSearchFrame,
  isProtectedForegroundRecentMessagesResult,
  isProtectedPersonalConnectionsStatus,
  isProtectedPersonalConnectionsStatusV2,
  PROTECTED_FOREGROUND_CALENDAR_LIST_CAPABILITY,
  PROTECTED_FOREGROUND_GMAIL_SEARCH_CAPABILITY,
  PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_CAPABILITY,
  PROTECTED_FOREGROUND_RECENT_MESSAGES_CAPABILITY,
  PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY,
  PROTECTED_PERSONAL_CONNECTIONS_STATUS_CAPABILITY,
  PROTECTED_PERSONAL_CONNECTIONS_STATUS_V2_CAPABILITY,
  ProtectedForegroundCalendarChoicesSchema,
  ProtectedForegroundCalendarListApprovalSchema,
  ProtectedForegroundMessagesConversationApprovalSchema,
  ProtectedForegroundMessagesConversationChoicesSchema,
  ProtectedForegroundMessagesConversationResultSchema,
  ProtectedForegroundRecentMessagesApprovalSchema,
  ProtectedMeSchema,
  ProtectedPersonalConnectionReadApprovalSchema,
  type ProtectedForegroundCalendarListApproval,
  type ProtectedMe,
} from "@openclaw/gateway-protocol/protected";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { protectedConversationsCapability } from "../../packages/gateway-protocol/src/protected-conversations.js";
import { ProtectedAdminPeopleResponseSchema } from "../../packages/gateway-protocol/src/protected.js";
import { readSessionEntrySummariesInWorker } from "../../src/config/sessions/session-entry-read-runtime.js";
import { closeSessionTranscriptReconcileWorkerPool } from "../../src/config/sessions/session-transcript-reconcile-pool.js";
import { root } from "../../src/infra/fs-safe.js";
import type { GuardedFetchOptions } from "../../src/infra/net/fetch-guard.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { migrateProtectedSubjects } from "./admission-store.js";
import { ProtectedError } from "./errors.js";
import { createGmailCredentialCustody } from "./gmail-credential-custody.js";
import { createProtectedHttp } from "./http.js";
import { resolveProtectedProfile, type VerifiedProtectedIdentity } from "./identity.js";
import {
  composeProtectedPersonalConnection,
  createForegroundCalendarList,
  type ProtectedPersonalConnectionSource,
  type SyntheticForegroundCalendarList,
  type SyntheticForegroundRecentMessages,
} from "./personal-mcp.js";
import { createProtectedServer } from "./server.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

const originalStateDir = process.env.OPENCLAW_STATE_DIR;
const originalStorageKeyFile = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
const encryptionStateDir = path.resolve(".artifacts", `protected-revocation-key-${randomUUID()}`);
const encryptionKeyFile = `${encryptionStateDir}.key`;

before(async () => {
  await mkdir(encryptionStateDir, { recursive: true, mode: 0o700 });
  await writeFile(encryptionKeyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  process.env.OPENCLAW_STATE_DIR = encryptionStateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = encryptionKeyFile;
});

after(async () => {
  await rm(encryptionKeyFile, { force: true });
  await rm(encryptionStateDir, { recursive: true, force: true });
  if (originalStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = originalStateDir;
  }
  if (originalStorageKeyFile === undefined) {
    delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  } else {
    process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalStorageKeyFile;
  }
});

void test("personal connection status is negotiated, member-scoped, and fenced by removal", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-connections-test-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  await prepareProtectedSharedState(stateDir, () => {});
  const issuer = "https://access.example";
  const origin = "https://alcove.example";
  const member = "00000000-0000-4000-8000-000000000001";
  const owner = "00000000-0000-4000-8000-000000000002";
  const development = "00000000-0000-4000-8000-000000000003";
  const allowed = new Set([member, owner, development]);
  const expiresAt = Date.now() + 60_000;
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [...allowed] });
  const rows = [
    { id: "c_P4xA", kind: "seaglass", state: "connected" },
    { id: "c_H3sW", kind: "calendar", state: "unavailable" },
    { id: "c_V7nB", kind: "gmail", state: "reauthorization_required" },
  ] as const;
  const otherStates = [
    { id: "c_M2rA", kind: "gmail", state: "connected" },
    { id: "c_J5sK", kind: "gmail", state: "unavailable" },
    { id: "c_T8nC", kind: "calendar", state: "reauthorization_required" },
  ] as const;
  const started = Promise.withResolvers<void>();
  const lateRead = Promise.withResolvers<typeof rows>();
  let reader: "ready" | "other_states" | "held" | "failed" | "revoking" = "ready";
  const revokedObservation = new AbortController();
  let revokeOnRevalidation = false;
  let memberProfile = "";
  const options = {
    origin,
    accessIssuer: issuer,
    directory: {
      issuer,
      get allowedSubjects() {
        return [...allowed];
      },
    },
    ownerSubject: owner,
    onRemoveSubject: (subject) => allowed.delete(subject),
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request): Promise<VerifiedProtectedIdentity> => {
      const subject = request.headers.get("x-test-subject") ?? "";
      if (!allowed.has(subject)) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject,
        kind: subject === development ? "development" : "human",
        sessionId: `session-${subject}`,
        expiresAt,
        assertCurrent() {},
        async revalidate() {
          if (revokeOnRevalidation) {
            revokeOnRevalidation = false;
            revokedObservation.abort();
          }
        },
      };
    },
    maxChatsPerUser: 3,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {
        assert.fail("Status cannot run a turn.");
      },
      async steer() {
        assert.fail("Status cannot steer a turn.");
      },
    },
  } satisfies Parameters<typeof createProtectedHttp>[0];
  const noReader = createProtectedHttp(options);
  const app = createProtectedHttp({
    ...options,
    async readPersonalConnectionsStatus(profileId) {
      if (profileId !== memberProfile) {
        return [];
      }
      if (reader === "held") {
        started.resolve();
        return lateRead.promise;
      }
      if (reader === "failed") {
        throw new ProtectedError(502, "private_diagnostic", "Synthetic connector diagnostic.");
      }
      if (reader === "revoking") {
        revokeOnRevalidation = true;
        return [{ ...rows[2], revoked: revokedObservation.signal }];
      }
      return (reader === "other_states" ? otherStates : rows).map(({ id, kind, state }) => ({
        id,
        kind,
        state,
        privateMetadata: "must not reach the wire",
      }));
    },
  });
  t.after(async () => {
    lateRead.resolve(rows);
    await app.shutdown();
    await noReader.shutdown();
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
    await rm(stateDir, { recursive: true, force: true });
  });
  const capture = async (
    response: Response,
  ): Promise<{ status: number; headers: Record<string, string>; body: unknown }> => {
    assert.equal(response.headers.get("cache-control"), "no-store");
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.json(),
    };
  };
  const call = (
    subject: string,
    pathname: string,
    {
      profileId,
      negotiated = true,
      statusV2 = false,
      read = app.fetch,
      method = "GET",
      data,
      usage = false,
      usageCoverage = false,
    }: {
      profileId?: string;
      negotiated?: boolean;
      statusV2?: boolean;
      read?: typeof app.fetch;
      method?: "GET" | "POST" | "PUT";
      data?: object;
      usage?: boolean;
      usageCoverage?: boolean;
    } = {},
  ) =>
    read(
      new Request(`${origin}/api/protected/v1${pathname}`, {
        method,
        headers: {
          origin,
          "x-test-subject": subject,
          "x-alcove-capabilities": [
            "profile-v1",
            ...(negotiated ? [PROTECTED_PERSONAL_CONNECTIONS_STATUS_CAPABILITY] : []),
            ...(statusV2 ? [PROTECTED_PERSONAL_CONNECTIONS_STATUS_V2_CAPABILITY] : []),
            ...(usage ? ["feedback-v1", "owner-usage-v2"] : []),
            ...(usageCoverage ? ["owner-usage-coverage-v1"] : []),
          ].join(", "),
          ...(profileId ? { "x-grogu-profile": profileId } : {}),
          ...(data ? { "content-type": "application/json" } : {}),
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      }),
    );
  const completeSetup = async (subject: string, displayName: string) => {
    const initial = await call(subject, "/me");
    assert.equal(initial.status, 200);
    const { user }: ProtectedMe = await initial.json();
    const named = await call(subject, "/account/name", {
      method: "PUT",
      profileId: user.id,
      data: { displayName },
    });
    assert.equal(named.status, 200, await named.text());
  };
  await completeSetup(member, "Synthetic member");
  await completeSetup(owner, "Synthetic owner");

  const statusPath = "/personal-connections/status";
  const me = await capture(await call(member, "/me"));
  const memberMe = me.body as ProtectedMe;
  assert.equal(me.status, 200);
  assert.equal(memberMe.capabilities.personalConnectionsStatus, true);
  assert.equal("personalConnectionsStatusV2" in memberMe.capabilities, false);
  assert.equal(memberMe.user.setupRequired, false);
  assert.equal(me.headers.vary, "X-Alcove-Capabilities");
  memberProfile = memberMe.user.id;

  const otherMe = await capture(await call(owner, "/me"));
  const ownerMe = otherMe.body as ProtectedMe;
  assert.equal(otherMe.status, 200);
  assert.equal(ownerMe.capabilities.personalConnectionsStatus, true);
  assert.equal(ownerMe.user.setupRequired, false);
  assert.equal("ownerUsageV2" in ownerMe.capabilities, false);
  const usageMe = await capture(await call(owner, "/me", { usage: true }));
  assert.equal(usageMe.status, 200);
  const usageProfile = usageMe.body as ProtectedMe;
  assert.equal(usageProfile.capabilities.ownerUsageV2, true);
  assert.equal(usageProfile.capabilities.reportRecordRetention, "no_expiry");
  assert.equal(usageProfile.capabilities.reportEvidenceRetentionDays, 90);
  assert.match(usageProfile.disclosure, /Daily message counts.*do not expire/u);
  assert.match(usageProfile.disclosure, /Report evidence expires after 90 days/u);
  assert.match(usageProfile.disclosure, /With your explicit Model accounts consent/u);
  const status = await capture(await call(member, statusPath, { profileId: memberProfile }));
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(status.headers.vary, "X-Alcove-Capabilities");
  assert.ok(isProtectedPersonalConnectionsStatus(status.body));
  assert.deepEqual(status.body, { connections: rows });
  const empty = await capture(
    await call(owner, `${statusPath}?profileId=${memberProfile}`, { profileId: ownerMe.user.id }),
  );
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { connections: [] });

  const v2 = { negotiated: false, statusV2: true };
  const v2Member = { ...v2, profileId: memberProfile };
  const v2Me = await capture(await call(member, "/me", v2));
  assert.equal(v2Me.status, 200);
  assert.equal(v2Me.headers.vary, "X-Alcove-Capabilities");
  assert.ok(Value.Check(ProtectedMeSchema, v2Me.body));
  assert.equal(v2Me.body.capabilities.personalConnectionsStatusV2, true);
  assert.equal("personalConnectionsStatus" in v2Me.body.capabilities, false);
  assert.equal("foregroundRecentMessages" in v2Me.body.capabilities, false);
  assert.equal("foregroundCalendarList" in v2Me.body.capabilities, false);
  assert.equal("foregroundGmailSearch" in v2Me.body.capabilities, false);
  const v2Status = await capture(await call(member, statusPath, v2Member));
  assert.equal(v2Status.status, 200);
  assert.equal(v2Status.headers.vary, "X-Alcove-Capabilities");
  assert.ok(isProtectedPersonalConnectionsStatusV2(v2Status.body));
  assert.equal(isProtectedPersonalConnectionsStatus(v2Status.body), false);
  assert.deepEqual(v2Status.body, {
    connections: [rows[0], rows[1], { ...rows[2], nextStep: { kind: "contact_administrator" } }],
  });
  const [connected, , needsSignIn] = v2Status.body.connections;
  assert.ok(needsSignIn && "nextStep" in needsSignIn);
  assert.equal(
    isProtectedPersonalConnectionsStatusV2({
      connections: [{ ...connected, nextStep: needsSignIn.nextStep }],
    }),
    false,
  );
  const bothStatus = await capture(
    await call(member, statusPath, { ...v2Member, negotiated: true }),
  );
  assert.deepEqual(bothStatus, v2Status);
  reader = "other_states";
  const v2OtherStates = await capture(await call(member, statusPath, v2Member));
  assert.equal(v2OtherStates.status, 200);
  assert.deepEqual(v2OtherStates.body, { connections: otherStates });
  reader = "ready";
  const v2Empty = await capture(
    await call(owner, statusPath, { ...v2, profileId: ownerMe.user.id }),
  );
  assert.deepEqual(v2Empty, empty);

  const legacyMe = await capture(await call(member, "/me", { negotiated: false }));
  const missingReaderMe = await capture(await call(member, "/me", { read: noReader.fetch }));
  const developmentMe = await capture(await call(development, "/me"));
  for (const result of [legacyMe, missingReaderMe, developmentMe]) {
    assert.equal(result.status, 200);
    assert.equal("personalConnectionsStatus" in (result.body as ProtectedMe).capabilities, false);
  }
  const legacyStatus = await capture(
    await call(member, statusPath, { profileId: memberProfile, negotiated: false }),
  );
  const missingReaderStatus = await capture(
    await call(member, statusPath, { profileId: memberProfile, read: noReader.fetch }),
  );
  const developmentStatus = await capture(
    await call(development, statusPath, { profileId: (developmentMe.body as ProtectedMe).user.id }),
  );
  for (const result of [legacyStatus, missingReaderStatus, developmentStatus]) {
    assert.equal(result.status, 404);
    assert.deepEqual(result.body, { error: { code: "not_found", message: "Not found." } });
  }
  const v2MissingReaderMe = await capture(
    await call(member, "/me", { ...v2, read: noReader.fetch }),
  );
  assert.equal(v2MissingReaderMe.status, 200);
  assert.ok(Value.Check(ProtectedMeSchema, v2MissingReaderMe.body));
  assert.equal("personalConnectionsStatusV2" in v2MissingReaderMe.body.capabilities, false);
  const v2MissingReaderStatus = await capture(
    await call(member, statusPath, { ...v2Member, read: noReader.fetch }),
  );
  assert.deepEqual(v2MissingReaderStatus, missingReaderStatus);
  const wrongMember = await capture(await call(owner, statusPath, { profileId: memberProfile }));
  assert.equal(wrongMember.status, 403);
  assert.deepEqual(wrongMember.body, {
    error: {
      code: "profile_mismatch",
      message: "Reload before viewing the current account's personal connections.",
    },
  });
  const v2WrongMember = await capture(await call(owner, statusPath, v2Member));
  assert.deepEqual(v2WrongMember, wrongMember);
  const denied = await capture(
    await call("not-admitted", statusPath, { profileId: memberProfile }),
  );
  assert.equal(denied.status, 401);
  assert.deepEqual(denied.body, { error: { code: "unauthorized", message: "Sign in." } });
  reader = "failed";
  const unavailable = await capture(await call(member, statusPath, { profileId: memberProfile }));
  assert.equal(unavailable.status, 503);
  assert.deepEqual(unavailable.body, {
    error: { code: "unavailable", message: "Personal connection status is unavailable." },
  });
  const v2Unavailable = await capture(await call(member, statusPath, v2Member));
  assert.deepEqual(v2Unavailable, unavailable);
  reader = "revoking";
  const revoked = await capture(await call(member, statusPath, v2Member));
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body, { connections: [] });

  const directory: { people: { id: string; subject: string }[] } = await (
    await call(owner, "/admin/people", { usage: true })
  ).json();
  const person = directory.people.find(({ subject }) => subject === member);
  assert.ok(person);
  assert.equal("automationCounts" in person, false);
  const peopleResponse = await call(owner, "/admin/people", { usage: true, usageCoverage: true });
  assert.equal(peopleResponse.status, 200);
  const directoryWithCounts: unknown = await peopleResponse.json();
  assert.ok(Value.Check(ProtectedAdminPeopleResponseSchema, directoryWithCounts));
  assert.deepEqual(
    directoryWithCounts.people.find((entry) => entry.id === person.id)?.automationCounts,
    {
      total: 0,
      active: 0,
      paused: 0,
    },
  );
  assert.equal(
    (await call(member, "/admin/people", { usage: true, usageCoverage: true })).status,
    403,
  );
  const usagePath = `/admin/people/${person.id}/usage`;
  const legacyUsage = await call(owner, usagePath);
  assert.equal(legacyUsage.status, 200);
  assert.equal("automations" in (await legacyUsage.json()), false);
  const negotiatedUsage = await call(owner, `${usagePath}?days=all`, { usage: true });
  assert.equal(negotiatedUsage.status, 200, await negotiatedUsage.clone().text());
  const usage = await negotiatedUsage.json();
  assert.deepEqual(usage.automations, {
    active: 0,
    paused: 0,
    total: 0,
    items: [],
    nextCursor: null,
  });
  assert.deepEqual(usage.usageHistory, { bucket: "month", series: [] });
  assert.equal((await call(member, usagePath, { usage: true })).status, 403);
  const allTelemetry = await call(owner, "/admin/telemetry?days=all", { usage: true });
  assert.equal(allTelemetry.status, 200, await allTelemetry.clone().text());
  const telemetry = await allTelemetry.json();
  assert.equal(telemetry.days, "all");
  assert.equal(telemetry.retentionDays, null);
  assert.equal(telemetry.automation.coverage, "since_cutover");
  assert.equal("sinceAt" in telemetry.providerRequests, false);
  const coverage = await call(owner, "/admin/telemetry?days=all", {
    usage: true,
    usageCoverage: true,
  });
  assert.equal(coverage.status, 200);
  assert.equal((await coverage.json()).providerRequests.sinceAt, null);
  reader = "held";
  const pending = call(member, statusPath, v2Member);
  await Promise.race([
    started.promise,
    pending.then(() => assert.fail("Status returned before the deferred read started.")),
  ]);
  const removal = await call(owner, `/admin/people/${person.id}/remove`, { method: "POST" });
  assert.equal(removal.status, 200, await removal.text());
  lateRead.resolve(rows);
  const removedDuringRead = await capture(await pending);
  assert.equal(removedDuringRead.status, 401);
  assert.equal((removedDuringRead.body as { error: { code: string } }).error.code, "unauthorized");

  const fixture = process.env.OPENCLAW_PERSONAL_CONNECTIONS_CAPTURE_FILE;
  if (fixture) {
    await writeFile(
      fixture,
      JSON.stringify(
        {
          me,
          otherMe,
          populated: status,
          empty,
          legacyMe,
          notFound: legacyStatus,
          missingReaderMe,
          missingReaderStatus,
          mismatch: wrongMember,
          denied,
          revoked: removedDuringRead,
          v2: {
            me: v2Me,
            populated: v2Status,
            otherStates: v2OtherStates,
            empty: v2Empty,
            missingReaderMe: v2MissingReaderMe,
            missingReaderStatus: v2MissingReaderStatus,
            mismatch: v2WrongMember,
            unavailable: v2Unavailable,
            sourceRevoked: revoked,
            revoked: removedDuringRead,
          },
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
});

void test("standalone foreground Gmail search releases only the exact live private read", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-gmail-search-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const issuer = "https://access.example";
  const origin = "https://alcove.example";
  const member = randomUUID();
  const other = randomUUID();
  const expiresAt = Date.now() + 600_000;
  let asyncSessionCurrent = true;
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [member, other] });
  const identity = (subject: string, login = "primary"): VerifiedProtectedIdentity => ({
    issuer,
    subject,
    kind: login === "development" ? "development" : "human",
    sessionId: `${subject}:${login}`,
    expiresAt,
    assertCurrent() {
      if (Date.now() >= expiresAt) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
    },
    async revalidate() {
      this.assertCurrent();
      if (!asyncSessionCurrent) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
    },
  });
  const profile = async (subject: string) =>
    (
      await resolveProtectedProfile(identity(subject), {
        env: {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_PROTECTED_STORAGE_KEY_FILE: encryptionKeyFile,
        },
        assertCurrent() {},
      })
    ).id;
  const memberProfile = await profile(member);
  const otherProfile = await profile(other);
  const connection = {
    profileId: memberProfile,
    connectionId: "synthetic-connection",
    googleAccountId: "synthetic-subject",
  };
  const accessToken = "synthetic-access-token";
  const requestState = '{"synthetic":"private-continuation"}';
  const search = { query: "is:unread subject:exact", limit: 1 };
  const searchDiagnostics: string[] = [];
  const writeStderr = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof writeStderr>) => {
    const [chunk] = args;
    if (
      typeof chunk === "string" &&
      chunk.startsWith('{"event":"protected-settings-gmail-search",')
    ) {
      searchDiagnostics.push(chunk);
      return true;
    }
    return writeStderr(...args);
  });
  const latestDiagnostic = (): unknown => {
    const line = searchDiagnostics.at(-1);
    assert.ok(line);
    return JSON.parse(line);
  };
  const receipt = {
    event: "protected-settings-gmail-search",
    stage: "received",
    providerHttp: "not-observed",
    responseParse: "not-observed",
    timeout: "none",
    outcome: "refused",
  };
  const admitted = {
    ...receipt,
    stage: "access-token-available",
    providerStage: "initial-tool-call",
    providerHttp: "2xx",
  };
  const parsedResult = { ...admitted, responseParse: "result" };
  const projected = { ...parsedResult, stage: "preview-projection" };
  const privateProviderDetail = "synthetic-private-provider-detail";
  const providerDeadline = new AbortController();
  let providerFailure: "framing" | "timeout" | undefined;
  let providerHttpError: (() => Response) | undefined;
  const codedError = (
    status: unknown,
    reason: unknown,
    domain = "googleapis.com",
    type = "type.googleapis.com/google.rpc.ErrorInfo",
  ) =>
    Response.json(
      {
        error: {
          code: 418,
          status,
          message: privateProviderDetail,
          details: [
            { "@type": type, domain, reason, metadata: { consumer: privateProviderDetail } },
          ],
        },
      },
      { status: 403 },
    );
  const choices = [
    { value: "DENY_ONCE", label: "Provider: deny once" },
    { value: "ALLOW_ONCE", label: "Provider: allow once" },
  ];
  const challenge = {
    resultType: "input_required",
    requestState,
    inputRequests: {
      approval_choice: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Synthetic provider prompt",
          requestedSchema: {
            type: "object",
            required: ["approval_choice"],
            properties: {
              approval_choice: {
                type: "string",
                enum: ["DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_ONCE"],
                enumNames: [choices[0]!.label, "Always allow", choices[1]!.label],
              },
            },
          },
        },
      },
    },
  };
  const thread = {
    id: "synthetic-thread-id",
    messageCount: 2,
    messages: [
      { id: "synthetic-message-id", subject: "Synthetic subject", snippet: "Private snippet" },
    ],
  };
  let threads = [thread];
  let promptRequired = true;
  let grantVersion: string | null = "synthetic-grant";
  let googleAccountId = connection.googleAccountId;
  let credentialPresent = true;
  let retireOnReply = false;
  let heldReply:
    | { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }
    | undefined;
  const calls: { url: string; bearer: string | null; params: Record<string, unknown> }[] = [];
  t.mock.module("../../src/infra/net/fetch-guard.js", {
    exports: {
      fetchWithSsrFGuard: async (options: GuardedFetchOptions) => {
        options.beforeRequest?.();
        assert.equal(options.capture, false);
        const { id, params } = JSON.parse(String(options.init?.body));
        calls.push({
          url: options.url,
          bearer: new Headers(options.init?.headers).get("authorization"),
          params,
        });
        if (heldReply) {
          heldReply.entered.resolve();
          await heldReply.release.promise;
        }
        if (providerFailure === "timeout") {
          providerDeadline.abort(new DOMException(privateProviderDetail, "TimeoutError"));
          options.signal?.throwIfAborted();
          assert.fail("Provider deadline must stop the guarded fetch.");
        }
        if (providerFailure === "framing") {
          return {
            response: new Response(privateProviderDetail, {
              headers: { "content-type": "text/plain", "x-test-provider": privateProviderDetail },
            }),
            release: async () => {},
          };
        }
        if (providerHttpError && (!promptRequired || id === 2)) {
          return { response: providerHttpError(), release: async () => {} };
        }
        const result =
          promptRequired && id === 1
            ? challenge
            : {
                resultType: "complete",
                structuredContent: { threads, nextPageToken: "synthetic-page-token" },
              };
        if (retireOnReply) {
          grantVersion = null;
        }
        return { response: Response.json({ jsonrpc: "2.0", id, result }), release: async () => {} };
      },
    },
  });
  const { executeGmailMcpOperation } = await import("./gmail-mcp.js");
  const connector = new AbortController();
  let operationSignal: AbortSignal | undefined;
  const custody = createGmailCredentialCustody({
    store: {
      read: async (slot) => {
        assert.deepEqual(slot, { profileId: memberProfile, connectionId: connection.connectionId });
        if (!credentialPresent) {
          return undefined;
        }
        return {
          version: "synthetic-grant",
          googleAccountId,
          credential: { accessToken, expiresAt },
        };
      },
      assertCurrent: (_slot, version) => {
        assert.equal(version, grantVersion);
        return undefined;
      },
      compareAndSet: () => assert.fail("Search must not write a grant."),
      assertGrantRetired: () => assert.fail("Search must not retire a grant."),
    },
    verifyGoogleAccount: () => assert.fail("Search must not sign in."),
    refresh: () => assert.fail("Search must not refresh a grant."),
    revoke: () => assert.fail("Search must not contact Google to revoke a grant."),
    execute(operation) {
      operationSignal = operation.signal;
      return executeGmailMcpOperation(operation);
    },
  });
  const options = {
    origin,
    accessIssuer: issuer,
    ownerSubject: member,
    directory: { issuer, allowedSubjects: [member, other] },
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => {
      const subject = request.headers.get("x-test-subject");
      if (subject !== member && subject !== other) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return identity(subject, request.headers.get("x-test-login") ?? undefined);
    },
    maxChatsPerUser: 3,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {
        assert.fail("Gmail search must not run a turn.");
      },
      async steer() {
        assert.fail("Gmail search must not steer a turn.");
      },
    },
  } satisfies Parameters<typeof createProtectedHttp>[0];
  const disabled = createProtectedHttp(options);
  const app = createProtectedHttp({
    ...options,
    syntheticForegroundGmailSearch: { connection, custody, signal: connector.signal },
  });
  const server = createProtectedServer(origin, app.fetch);
  t.after(async () => {
    heldReply?.release.resolve();
    connector.abort();
    await app.shutdown();
    await disabled.shutdown();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
    await rm(stateDir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const route = "/personal-connections/gmail-search";
  const capability = PROTECTED_FOREGROUND_GMAIL_SEARCH_CAPABILITY;
  type Credentials = {
    subject?: string;
    profileId?: string;
    login?: string;
    originHeader?: string;
    capabilities?: string;
    signal?: AbortSignal;
  };
  const request = (
    pathname: string,
    method: "GET" | "POST" | "DELETE",
    data?: object,
    credentials: Credentials = {},
  ) => {
    const {
      subject = member,
      profileId = subject === member ? memberProfile : otherProfile,
      login = "primary",
      originHeader = origin,
      capabilities = capability,
      signal,
    } = credentials;
    return new Request(`http://127.0.0.1:${address.port}/api/protected/v1${pathname}`, {
      method,
      headers: {
        origin: originHeader,
        "x-test-subject": subject,
        "x-test-login": login,
        "x-grogu-profile": profileId,
        ...(capabilities ? { "x-alcove-capabilities": capabilities } : {}),
        ...(data ? { "content-type": "application/json" } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
      ...(signal ? { signal } : {}),
    });
  };
  const answer = (id: string, choice = "ALLOW_ONCE", credentials?: Credentials) =>
    fetch(request(`${route}/${id}/approval`, "POST", { choice }, credentials));
  const cancel = (id: string, credentials?: Credentials) =>
    fetch(request(`${route}/${id}`, "DELETE", undefined, credentials));
  const captureResponse = (response: Response) => ({
    status: response.status,
    headers: {
      "cache-control": response.headers.get("cache-control"),
      "content-type": response.headers.get("content-type"),
      "x-content-type-options": response.headers.get("x-content-type-options"),
      vary: response.headers.get("vary"),
    },
  });
  const meRequest = ({ capabilities = capability, ...credentials }: Credentials = {}) =>
    request("/me", "GET", undefined, {
      ...credentials,
      capabilities: capabilities ? `profile-v1, ${capabilities}` : "profile-v1",
    });
  const readMe = async (response: Response, expected?: true) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("vary"), "X-Alcove-Capabilities");
    const me: unknown = await response.json();
    assert.ok(Value.Check(ProtectedMeSchema, me));
    assert.equal(me.capabilities?.foregroundGmailSearch, expected);
    return {
      ...captureResponse(response),
      body: { capabilities: { foregroundGmailSearch: me.capabilities?.foregroundGmailSearch } },
    };
  };
  const privateResponse = async (response: Response, status: number) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const raw = await response.text();
    assert.doesNotMatch(
      raw,
      /synthetic-(access-token|subject|connection|page-token|thread-id|message-id)|private-continuation|Private snippet/,
    );
    return raw;
  };
  const captureArm = async (response: Response, status: number) => {
    await privateResponse(response, status);
    return captureResponse(response);
  };
  const open = async (credentials?: Credentials) => {
    const response = await fetch(request(route, "POST", search, credentials));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let remaining = "";
    let ndjson = "";
    const readLine = async () => {
      while (!remaining.includes("\n")) {
        const { value } = await reader.read();
        assert.ok(value, "Expected another private frame.");
        remaining += value;
      }
      const end = remaining.indexOf("\n");
      const line = remaining.slice(0, end + 1);
      remaining = remaining.slice(end + 1);
      const frame: unknown = JSON.parse(line);
      assert.ok(isProtectedForegroundGmailSearchFrame(frame));
      ndjson += line;
      return frame;
    };
    const form = await readLine();
    assert.ok(form.kind === "approval");
    assert.deepEqual(form, { kind: "approval", id: form.id, expiresAt: form.expiresAt, choices });
    return {
      id: form.id,
      async outcome(expected: object) {
        assert.deepEqual(await readLine(), expected);
        assert.equal(remaining, "");
        assert.equal((await reader.read()).done, true);
        return { ...captureResponse(response), ndjson };
      },
      reader,
    };
  };
  const completed = {
    kind: "result",
    providerApproval: "allowed-once",
    threads: [{ subject: thread.messages[0]!.subject, messageCount: 2 }],
  };
  const unavailable = { kind: "unavailable" };
  const me = await readMe(await fetch(meRequest()), true);
  await readMe(await disabled.fetch(meRequest()));
  await privateResponse(await disabled.fetch(request(route, "POST", search)), 404);
  const unsupported: Credentials[] = [
    { capabilities: "" },
    { capabilities: PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY },
    { subject: other },
    { login: "development" },
  ];
  for (const credentials of unsupported) {
    await readMe(await fetch(meRequest(credentials)));
    await privateResponse(await fetch(request(route, "POST", search, credentials)), 404);
  }
  for (const [credentials, status] of [
    [{ profileId: otherProfile }, 403],
    [{ originHeader: issuer }, 403],
  ] as const) {
    const beforeRefusal = searchDiagnostics.length;
    await privateResponse(await fetch(request(route, "POST", search, credentials)), status);
    assert.equal(searchDiagnostics.length, beforeRefusal + 1);
    assert.deepEqual(latestDiagnostic(), receipt);
  }
  for (const invalid of [
    { ...search, limit: 11 },
    { ...search, query: " \u00a0" },
    { ...search, query: "unread\n" },
    { ...search, query: "\u{1f916}".repeat(129) },
    { ...search, tool: "get_thread" },
  ]) {
    await privateResponse(await fetch(request(route, "POST", invalid)), 400);
  }
  assert.equal(calls.length, 0);

  const approved = await open();
  for (const credentials of unsupported) {
    await privateResponse(await answer(approved.id, "ALLOW_ONCE", credentials), 404);
    await privateResponse(await cancel(approved.id, credentials), 404);
  }
  await privateResponse(await answer(approved.id, "ALLOW_ONCE", { login: "other" }), 404);
  await privateResponse(await cancel(approved.id, { login: "other" }), 404);
  const invalidAnswerResponse = await captureArm(
    await answer(approved.id, "ALLOW_TOOL_ALWAYS"),
    400,
  );
  await privateResponse(await fetch(request(route, "POST", search)), 409);
  assert.equal(calls.length, 1);
  const beforeApproval = searchDiagnostics.length;
  const allow = await captureArm(await answer(approved.id), 204);
  const approvedStream = await approved.outcome(completed);
  assert.equal(searchDiagnostics.length, beforeApproval + 1);
  assert.deepEqual(latestDiagnostic(), {
    ...projected,
    providerStage: "approval-replay",
    outcome: "result",
  });
  const replay = await captureArm(await answer(approved.id), 404);
  const [first, second] = calls;
  assert.ok(first && second);
  assert.deepEqual(first.params.arguments, {
    query: search.query,
    pageSize: search.limit,
    view: "THREAD_VIEW_MINIMAL",
  });
  assert.equal(first.params.name, "search_threads");
  assert.equal(first.url, "https://gmailmcp.googleapis.com/mcp/v1");
  assert.equal(first.bearer, `Bearer ${accessToken}`);
  assert.deepEqual(second, {
    ...first,
    params: {
      ...first.params,
      requestState,
      inputResponses: {
        approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
      },
    },
  });

  const denied = await open();
  const deny = await captureArm(await answer(denied.id, "DENY_ONCE"), 204);
  const deniedStream = await denied.outcome({ kind: "denied" });
  const canceled = await open();
  const cancellation = await captureArm(await cancel(canceled.id), 204);
  const canceledStream = await canceled.outcome(unavailable);
  const expired = await open();
  const now = performance.now.bind(performance);
  const clock = t.mock.method(performance, "now", () => now() + 60_001);
  try {
    await privateResponse(await answer(expired.id), 403);
    await expired.outcome(unavailable);
    assert.deepEqual(latestDiagnostic(), {
      ...admitted,
      responseParse: "approval",
      timeout: "settings",
      outcome: "unavailable",
    });
  } finally {
    clock.mock.restore();
  }
  const disconnect = new AbortController();
  const disconnected = await open({ signal: disconnect.signal });
  assert.ok(operationSignal && !operationSignal.aborted);
  const providerStopped = new Promise<void>((resolve) => {
    operationSignal?.addEventListener("abort", () => resolve(), { once: true });
  });
  disconnect.abort();
  await assert.rejects(disconnected.reader.read(), /abort/i);
  await providerStopped;
  await privateResponse(await answer(disconnected.id), 404);
  const loggedOut = await open({ login: "logout" });
  await privateResponse(await fetch(request("/logout", "POST", {}, { login: "logout" })), 204);
  await loggedOut.outcome(unavailable);
  await privateResponse(await answer(loggedOut.id, "ALLOW_ONCE", { login: "logout" }), 401);
  assert.equal(calls.length, 7);

  promptRequired = false;
  googleAccountId = "other-synthetic-subject";
  const wrongAccount = await privateResponse(await fetch(request(route, "POST", search)), 200);
  assert.deepEqual(JSON.parse(wrongAccount), unavailable);
  assert.equal(calls.length, 7);
  assert.deepEqual(latestDiagnostic(), { ...receipt, stage: "authorized", outcome: "unavailable" });
  googleAccountId = connection.googleAccountId;
  credentialPresent = false;
  const beforeDisconnected = searchDiagnostics.length;
  for (let count = 0; count < 25; count++) {
    assert.deepEqual(
      JSON.parse(await privateResponse(await app.fetch(request(route, "POST", search)), 200)),
      unavailable,
    );
    assert.deepEqual(latestDiagnostic(), {
      ...receipt,
      stage: "custody-credential-read",
      outcome: "unavailable",
    });
  }
  assert.equal(searchDiagnostics.length - beforeDisconnected, 25);
  assert.equal(calls.length, 7);
  credentialPresent = true;

  const beforeBurst = searchDiagnostics.length;
  for (let count = 0; count < 25; count++) {
    const response = await app.fetch(request(route, "POST", search, { originHeader: issuer }));
    assert.equal(response.status, 403);
    await response.body?.cancel();
  }
  assert.ok(searchDiagnostics.length > beforeBurst);
  assert.ok(searchDiagnostics.length - beforeBurst < 25);

  const directResponse = await fetch(request(route, "POST", search));
  assert.equal(directResponse.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  const direct = await privateResponse(directResponse, 200);
  const directFrame: unknown = JSON.parse(direct);
  assert.ok(isProtectedForegroundGmailSearchFrame(directFrame));
  assert.deepEqual(directFrame, { ...completed, providerApproval: "not-requested" });
  assert.ok(direct.endsWith("\n"));
  assert.deepEqual(latestDiagnostic(), { ...projected, outcome: "result" });
  heldReply = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  const pending = fetch(request(route, "POST", search));
  await Promise.race([
    heldReply.entered.promise,
    pending.then(({ status }) => assert.fail(`Search responded before the held reply: ${status}`)),
  ]);
  asyncSessionCurrent = false;
  heldReply.release.resolve();
  const invalidSession = await privateResponse(await pending, 200);
  assert.deepEqual(JSON.parse(invalidSession), unavailable);
  assert.deepEqual(latestDiagnostic(), { ...parsedResult, outcome: "unavailable" });
  asyncSessionCurrent = true;
  heldReply = undefined;
  threads = [thread, thread];
  const overflow = await privateResponse(await fetch(request(route, "POST", search)), 200);
  assert.deepEqual(JSON.parse(overflow), unavailable);
  assert.deepEqual(latestDiagnostic(), { ...projected, outcome: "unavailable" });
  threads = [thread];
  retireOnReply = true;
  const revokedGrant = await privateResponse(await fetch(request(route, "POST", search)), 200);
  assert.deepEqual(JSON.parse(revokedGrant), unavailable);
  grantVersion = "synthetic-grant";
  retireOnReply = false;
  for (const [failure, expected] of [
    ["framing", { providerHttp: "2xx", responseParse: "unusable" }],
    ["timeout", { timeout: "provider" }],
  ] as const) {
    const timeout = AbortSignal.timeout;
    const mockTimeout =
      failure === "timeout"
        ? t.mock.method(AbortSignal, "timeout", (ms: number) =>
            ms === 30_000 ? providerDeadline.signal : timeout(ms),
          )
        : undefined;
    providerFailure = failure;
    try {
      assert.deepEqual(
        JSON.parse(await privateResponse(await fetch(request(route, "POST", search)), 200)),
        unavailable,
      );
      assert.deepEqual(latestDiagnostic(), {
        ...receipt,
        stage: "access-token-available",
        providerStage: "initial-tool-call",
        outcome: "unavailable",
        ...expected,
      });
    } finally {
      mockTimeout?.mock.restore();
      providerFailure = undefined;
    }
  }
  const httpFailure = {
    ...receipt,
    stage: "access-token-available",
    providerStage: "initial-tool-call",
    providerHttp: "4xx",
    providerHttpStatus: 403,
    providerErrorStatus: "other",
    providerErrorReason: "other",
    providerRpcErrorCode: "other",
    providerBadRequestFields: ["other"],
    outcome: "unavailable",
  };
  for (const [response, expected] of [
    [
      () => codedError("PERMISSION_DENIED", "SERVICE_DISABLED"),
      { providerErrorStatus: "PERMISSION_DENIED", providerErrorReason: "SERVICE_DISABLED" },
    ],
    [() => codedError(privateProviderDetail, privateProviderDetail), {}],
    [
      () => codedError("PERMISSION_DENIED", "SERVICE_DISABLED", privateProviderDetail),
      { providerErrorStatus: "PERMISSION_DENIED" },
    ],
    [
      () =>
        codedError(
          "PERMISSION_DENIED",
          "SERVICE_DISABLED",
          "googleapis.com",
          privateProviderDetail,
        ),
      { providerErrorStatus: "PERMISSION_DENIED" },
    ],
    [
      () =>
        new Response(`{"error":${privateProviderDetail}`, {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
      { providerHttp: "5xx", providerHttpStatus: 503 },
    ],
    ...[-32020, -32021, -32602, "-32020", -32099].map(
      (code) =>
        [
          () =>
            Response.json(
              {
                jsonrpc: "2.0",
                id: 1,
                error: {
                  code,
                  message: privateProviderDetail,
                  data: {
                    code: -32601,
                    details: [
                      {
                        "@type": "type.googleapis.com/google.rpc.BadRequest",
                        fieldViolations: [
                          { field: "params.name", description: privateProviderDetail },
                        ],
                      },
                    ],
                  },
                },
              },
              { status: 400 },
            ),
          {
            providerHttpStatus: 400,
            providerRpcErrorCode: code === "-32020" || code === -32099 ? "other" : code,
          },
        ] as const,
    ),
    [
      () =>
        Response.json(
          {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: privateProviderDetail,
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.BadRequest",
                  fieldViolations: [
                    { field: "params.arguments.query", description: privateProviderDetail },
                    { field: "query", description: privateProviderDetail },
                    { field: "params._meta", description: privateProviderDetail },
                    { field: `params.arguments.query.${privateProviderDetail}` },
                    { field: { field: "params.name", privateProviderDetail } },
                  ],
                },
              ],
            },
          },
          { status: 400 },
        ),
      {
        providerHttpStatus: 400,
        providerErrorStatus: "INVALID_ARGUMENT",
        providerBadRequestFields: ["query", "metadata", "other"],
      },
    ],
  ] as const) {
    providerHttpError = response;
    const beforeHttpError = searchDiagnostics.length;
    assert.deepEqual(
      JSON.parse(await privateResponse(await fetch(request(route, "POST", search)), 200)),
      unavailable,
    );
    assert.equal(searchDiagnostics.length, beforeHttpError + 1);
    assert.deepEqual(latestDiagnostic(), { ...httpFailure, ...expected });
  }
  promptRequired = true;
  providerHttpError = () => codedError("PERMISSION_DENIED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
  const rejectedReplay = await open();
  const beforeRejectedReplay = searchDiagnostics.length;
  await privateResponse(await answer(rejectedReplay.id), 204);
  await rejectedReplay.outcome(unavailable);
  assert.equal(searchDiagnostics.length, beforeRejectedReplay + 1);
  assert.deepEqual(latestDiagnostic(), {
    ...httpFailure,
    providerStage: "approval-replay",
    providerErrorStatus: "PERMISSION_DENIED",
    providerErrorReason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  });
  providerHttpError = undefined;
  const revokedConnection = await open();
  connector.abort();
  await revokedConnection.outcome(unavailable);
  await privateResponse(await answer(revokedConnection.id), 404);
  await privateResponse(await cancel(revokedConnection.id), 404);
  await privateResponse(await fetch(request(route, "POST", search)), 404);
  await readMe(await fetch(meRequest()));
  assert.equal(calls.length, 27);

  const diagnosticText = searchDiagnostics.join("");
  for (const privateValue of [
    member,
    memberProfile,
    connection.connectionId,
    connection.googleAccountId,
    accessToken,
    search.query,
    approved.id,
    thread.id,
    thread.messages[0]!.id,
    thread.messages[0]!.subject,
    thread.messages[0]!.snippet,
    "private-continuation",
    "synthetic-page-token",
    privateProviderDetail,
    "x-test-provider",
  ]) {
    assert.ok(!diagnosticText.includes(privateValue), "Private input must not reach stderr.");
  }

  const fixture = process.env.OPENCLAW_FOREGROUND_GMAIL_CAPTURE_FILE;
  if (fixture) {
    await writeFile(
      fixture,
      JSON.stringify(
        {
          capability,
          me,
          start: { path: `/api/protected/v1${route}`, method: "POST", body: search },
          arms: {
            answer: { path: `/api/protected/v1${route}/:id/approval`, method: "POST" },
            cancel: { path: `/api/protected/v1${route}/:id`, method: "DELETE" },
          },
          approved: { stream: approvedStream, answer: { choice: "ALLOW_ONCE" }, response: allow },
          direct: { ...captureResponse(directResponse), ndjson: direct },
          denied: { stream: deniedStream, answer: { choice: "DENY_ONCE" }, response: deny },
          canceled: { stream: canceledStream, response: cancellation },
          errors: { invalidAnswer: invalidAnswerResponse, replay },
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
});

void test("standalone foreground Calendar read binds one private result to the exact login", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-foreground-test-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const issuer = "https://access.example";
  const origin = "https://alcove.example";
  const member = "00000000-0000-4000-8000-000000000001";
  const other = "00000000-0000-4000-8000-000000000002";
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [member, other] });
  const expiresAt = Date.now() + 120_000;
  let grantCurrent = true;
  const identity = (subject: string, login = "primary"): VerifiedProtectedIdentity => ({
    issuer,
    subject,
    kind: "human",
    sessionId: `${subject}:${login}`,
    expiresAt,
    assertCurrent() {},
    async revalidate() {
      if (!grantCurrent) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
    },
  });
  const profile = (subject: string) =>
    resolveProtectedProfile(identity(subject), {
      env: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_PROTECTED_STORAGE_KEY_FILE: encryptionKeyFile,
      },
      assertCurrent() {},
    });
  const memberProfile = await profile(member);
  const otherProfile = await profile(other);
  const connector = new AbortController();
  const marker = "Synthetic private event";
  const nativeId = "synthetic-native-id-2";
  const selectedCalendars = [
    { calendarId: "synthetic-native-id-1", label: "Personal" },
    { calendarId: nativeId, label: "Family plans" },
  ];
  const window = {
    start: "2026-11-30T00:00:00Z",
    end: "2026-12-01T00:00:00Z",
    limit: 3,
  };
  const nativeEvent = {
    calendarId: nativeId,
    title: marker,
    start: "2026-11-30T08:00:00.000Z",
    end: "2026-12-01T08:00:00.000Z",
    isAllDay: true,
    startDate: "2026-11-30",
    endDateExclusive: "2026-12-01",
    timeZone: "America/Los_Angeles",
    notes: "synthetic native-only notes",
  };
  const nativeReply = (data: Record<string, unknown>, text = JSON.stringify(data)) => ({
    structuredContent: data,
    content: [{ type: "text" as const, text }],
    isError: false,
  });
  const result = nativeReply({
    events: [nativeEvent],
    truncated: false,
    providerMetadata: "synthetic native-only metadata",
  });
  let nextResult = result;
  const options = {
    origin,
    accessIssuer: issuer,
    ownerSubject: member,
    directory: { issuer, allowedSubjects: [member, other] },
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => {
      const subject = request.headers.get("x-test-subject");
      if (subject !== member && subject !== other) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return identity(subject, request.headers.get("x-test-login") ?? undefined);
    },
    maxChatsPerUser: 3,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {
        assert.fail("A foreground read cannot run a turn.");
      },
      async steer() {
        assert.fail("A foreground read cannot steer a turn.");
      },
    },
  } satisfies Parameters<typeof createProtectedHttp>[0];
  const noAction = createProtectedHttp(options);
  let calls = 0;
  const holdResult = () => ({
    entered: Promise.withResolvers<AbortSignal>(),
    release: Promise.withResolvers<typeof result>(),
  });
  let held: ReturnType<typeof holdResult> | undefined;
  const source = {
    id: "synthetic_calendar",
    profileId: memberProfile.id,
    selectedCalendars,
    revoked: connector.signal,
    client: {
      async callTool(operation, _schema, callOptions) {
        ++calls;
        assert.deepEqual(operation, {
          name: "calendar_list_events",
          arguments: { calendarId: nativeId, ...window },
        });
        assert.ok(callOptions?.signal);
        if (held) {
          held.entered.resolve(callOptions.signal);
          return await held.release.promise;
        }
        return nextResult;
      },
    },
  } satisfies SyntheticForegroundCalendarList;
  for (const duplicate of [
    { calendarId: nativeId, label: "Work" },
    { calendarId: "synthetic-native-id-3", label: "family plans" },
    { calendarId: "synthetic-native-id-3", label: `Leaked ${nativeId}` },
  ]) {
    assert.throws(() =>
      createForegroundCalendarList({
        ...source,
        selectedCalendars: [selectedCalendars[1]!, duplicate],
      }),
    );
  }
  const optionsWithCalendar: Parameters<typeof createProtectedHttp>[0] = {
    ...options,
    syntheticForegroundCalendarList: source,
  };
  const app = createProtectedHttp(optionsWithCalendar);
  const replacement = createProtectedHttp(optionsWithCalendar);
  const nonOwner = createProtectedHttp({ ...optionsWithCalendar, ownerSubject: other });
  const server = createProtectedServer(origin, app.fetch);
  t.after(async () => {
    held?.release.resolve(result);
    await app.shutdown();
    await noAction.shutdown();
    await replacement.shutdown();
    await nonOwner.shutdown();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
    await rm(stateDir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const route = "/personal-connections/calendar-events";
  const choicesRoute = `${route}/choices`;
  type CalendarFixtureCredentials = {
    subject?: string;
    profileId?: string;
    login?: string;
    originHeader?: string;
    capability?: string;
  };
  const request = (
    pathname: string,
    method: "POST" | "GET" | "DELETE",
    data?: object,
    {
      subject = member,
      profileId = subject === member ? memberProfile.id : otherProfile.id,
      login = "primary",
      originHeader = origin,
      capability = PROTECTED_FOREGROUND_CALENDAR_LIST_CAPABILITY,
    }: CalendarFixtureCredentials = {},
  ) =>
    new Request(`http://127.0.0.1:${address.port}/api/protected/v1${pathname}`, {
      method,
      headers: {
        origin: originHeader,
        "x-test-subject": subject,
        "x-test-login": login,
        "x-grogu-profile": profileId,
        ...(method === "GET"
          ? { "x-alcove-capabilities": capability ? `profile-v1, ${capability}` : "profile-v1" }
          : capability
            ? { "x-alcove-capabilities": capability }
            : {}),
        ...(data ? { "content-type": "application/json" } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const rejected = async (response: Response, status: number, expectedCalls: number) => {
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.equal(response.status, status, text);
    assert.ok(!text.includes(marker));
    for (const { calendarId } of selectedCalendars) {
      assert.ok(!text.includes(calendarId));
    }
    assert.equal(calls, expectedCalls);
    return text;
  };
  const captureResponse = (response: Response, payload: unknown) => ({
    status: response.status,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    body: payload,
  });
  const listChoices = async (login?: string) => {
    const response = await fetch(request(choicesRoute, "GET", undefined, { login }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload: unknown = await response.json();
    assert.ok(Value.Check(ProtectedForegroundCalendarChoicesSchema, payload));
    assert.deepEqual(
      payload.choices.map(({ label }) => label),
      ["Personal", "Family plans"],
    );
    assert.equal(new Set(payload.choices.map(({ choiceId }) => choiceId)).size, 2);
    return {
      requestBody: { choiceId: payload.choices[1]!.choiceId, ...window },
      capture: captureResponse(response, payload),
    };
  };
  let prepared:
    | {
        request: Awaited<ReturnType<typeof listChoices>>["requestBody"];
        response: ReturnType<typeof captureResponse>;
      }
    | undefined;
  const prepare = async (login?: string) => {
    const { requestBody } = await listChoices(login);
    const response = await fetch(request(route, "POST", requestBody, { login }));
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    const approval: ProtectedForegroundCalendarListApproval = await response.json();
    assert.ok(Value.Check(ProtectedForegroundCalendarListApprovalSchema, approval));
    assert.deepEqual(approval.operation, {
      kind: "calendar_events",
      calendarLabel: "Family plans",
      ...window,
    });
    prepared ??= { request: requestBody, response: captureResponse(response, approval) };
    return approval.id;
  };
  const answer = (id: string, credentials?: CalendarFixtureCredentials, decision = "allow_once") =>
    fetch(request(`${route}/approval`, "POST", { id, decision }, credentials));
  const cancel = (id: string, credentials?: CalendarFixtureCredentials) =>
    fetch(request(`${route}/${id}`, "DELETE", undefined, credentials));
  const pendingAnswer = async (id: string, credentials?: CalendarFixtureCredentials) => {
    const current = holdResult();
    held = current;
    const completion = answer(id, credentials);
    const signal = await Promise.race([
      current.entered.promise,
      completion.then((response) =>
        assert.fail(`Read settled before dispatch: ${response.status}`),
      ),
    ]);
    return {
      completion,
      signal,
      release: () => {
        held = undefined;
        current.release.resolve(result);
      },
    };
  };

  const readMe = async (response: Response, expected?: true) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const me: unknown = await response.json();
    assert.ok(Value.Check(ProtectedMeSchema, me));
    assert.equal(me.capabilities?.foregroundCalendarList, expected);
    assert.equal(me.capabilities?.personalConnectionReadApproval, undefined);
    return captureResponse(response, {
      capabilities: { foregroundCalendarList: me.capabilities?.foregroundCalendarList },
    });
  };
  const me = await readMe(await fetch(request("/me", "GET")), true);
  const stale = await listChoices();
  const now = performance.now.bind(performance);
  const choiceClock = t.mock.method(performance, "now", () => now() + 120_001);
  try {
    await rejected(await fetch(request(route, "POST", stale.requestBody)), 403, 0);
  } finally {
    choiceClock.mock.restore();
  }
  const selection = await listChoices();
  const body = selection.requestBody;
  await readMe(await noAction.fetch(request("/me", "GET")));
  await readMe(await nonOwner.fetch(request("/me", "GET")));
  await rejected(await noAction.fetch(request(choicesRoute, "GET")), 404, 0);
  await rejected(await nonOwner.fetch(request(choicesRoute, "GET")), 404, 0);
  await rejected(await noAction.fetch(request(route, "POST", body)), 404, 0);
  const replacementChoices = await replacement.fetch(request(choicesRoute, "GET"));
  assert.equal(replacementChoices.status, 200);
  await replacementChoices.body?.cancel();
  await rejected(await replacement.fetch(request(route, "POST", body)), 403, 0);
  for (const credentials of [
    { capability: "" },
    { capability: "foreground-calendar-list-v1" },
    { capability: PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY },
    { subject: other },
  ]) {
    await readMe(await fetch(request("/me", "GET", undefined, credentials)));
    await rejected(await fetch(request(choicesRoute, "GET", undefined, credentials)), 404, 0);
    await rejected(await fetch(request(route, "POST", body, credentials)), 404, 0);
  }
  await rejected(await fetch(request(route, "POST", body, { profileId: otherProfile.id })), 403, 0);
  await rejected(await fetch(request(route, "POST", body, { originHeader: issuer })), 403, 0);
  await rejected(await fetch(request(route, "POST", { ...body, tool: "calendar_status" })), 400, 0);
  await rejected(await fetch(request(route, "POST", { ...body, limit: 101 })), 400, 0);
  await rejected(await fetch(request(route, "POST", { ...window, calendarId: nativeId })), 400, 0);
  await rejected(await fetch(request(route, "POST", { ...body, calendarId: nativeId })), 400, 0);
  await rejected(
    await fetch(request(route, "POST", { ...body, choiceId: randomBytes(16).toString("hex") })),
    403,
    0,
  );
  const second = await listChoices("second");
  await rejected(await fetch(request(route, "POST", body, { login: "second" })), 403, 0);
  await rejected(
    await fetch(request(route, "POST", { ...body, end: "2027-01-02T00:00:00Z" })),
    403,
    0,
  );
  const first = await prepare();
  const legacy = { capability: PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY };
  await rejected(await answer(first, legacy), 404, 0);
  await rejected(await cancel(first, legacy), 404, 0);
  await rejected(await answer(first, { subject: other }), 404, 0);
  await rejected(await answer(first, { login: "second" }), 404, 0);
  await rejected(await cancel(first, { login: "second" }), 404, 0);
  await rejected(
    await fetch(request(route, "POST", second.requestBody, { login: "second" })),
    409,
    0,
  );
  await rejected(
    await fetch(
      request(`${route}/approval`, "POST", { id: first, decision: "allow_once", ...body }),
    ),
    400,
    0,
  );
  const allowed = await answer(first);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  const allowedText = await allowed.text();
  assert.deepEqual(JSON.parse(allowedText), {
    events: [
      {
        title: marker,
        start: "2026-11-30T08:00:00.000Z",
        end: "2026-12-01T08:00:00.000Z",
        isAllDay: true,
        startDate: "2026-11-30",
        endDateExclusive: "2026-12-01",
        timeZone: "America/Los_Angeles",
      },
    ],
    truncated: false,
  });
  assert.equal(calls, 1);
  const replay = await answer(first);
  const replayError = await rejected(replay, 404, 1);

  const denied = await prepare();
  await rejected(await answer(first), 403, 1);
  const denial = await answer(denied, undefined, "deny");
  assert.equal(await rejected(denial, 204, 1), "");
  await rejected(await answer(denied), 404, 1);
  const expired = await prepare();
  const clock = t.mock.method(performance, "now", () => now() + 60_001);
  try {
    await rejected(await answer(expired), 403, 1);
  } finally {
    clock.mock.restore();
  }
  const canceled = await prepare();
  const cancellation = await cancel(canceled);
  assert.equal(await rejected(cancellation, 204, 1), "");
  await rejected(await answer(canceled), 404, 1);
  const unauthorizedAtDispatch = await prepare();
  grantCurrent = false;
  await rejected(await answer(unauthorizedAtDispatch), 403, 1);
  grantCurrent = true;

  const canceledDuringRead = await prepare();
  const canceledRead = await pendingAnswer(canceledDuringRead);
  await rejected(await answer(canceledDuringRead), 403, 2);
  assert.equal((await cancel(canceledDuringRead)).status, 204);
  await rejected(await canceledRead.completion, 403, 2);
  assert.ok(canceledRead.signal.aborted);
  canceledRead.release();

  const unauthorizedAtRelease = await pendingAnswer(await prepare());
  grantCurrent = false;
  unauthorizedAtRelease.release();
  await rejected(await unauthorizedAtRelease.completion, 403, 3);
  grantCurrent = true;

  const timedEvent = {
    calendarId: nativeId,
    title: "Synthetic timed event",
    start: "2026-11-30T12:00:00.000Z",
    end: "2026-11-30T13:00:00.000Z",
    isAllDay: false,
  };
  const timedProjected = {
    title: timedEvent.title,
    start: timedEvent.start,
    end: timedEvent.end,
    isAllDay: false,
  };
  const atWindowStart = { start: window.start, end: window.start };
  const full = {
    events: [{ ...timedEvent, ...atWindowStart }, timedEvent, timedEvent],
    truncated: true,
  };
  const fullWithMetadata = (providerMetadata: string) => ({ ...full, providerMetadata });
  const padding = "x".repeat(32 * 1024 - Buffer.byteLength(JSON.stringify(fullWithMetadata(""))));
  const exactBytes = nativeReply(fullWithMetadata(padding));
  const overBytes = nativeReply(fullWithMetadata(`${padding.slice(1)}\u00e9`));
  const empty = { events: [], truncated: false };
  const zonedEvent = (title: string, start: string, end: string, timeZone: string) => ({
    title,
    start,
    end,
    timeZone,
    isAllDay: true,
    startDate: "2026-11-30",
    endDateExclusive: "2026-12-01",
  });
  const zonedEvents = [
    zonedEvent(
      "Synthetic all-day event in a named zone",
      "2026-11-29T11:00:00.000Z",
      "2026-11-30T11:00:00.000Z",
      "Pacific/Auckland",
    ),
    zonedEvent(
      "Synthetic all-day event in a fixed offset",
      "2026-11-29T18:15:00.000Z",
      "2026-11-30T18:15:00.000Z",
      "GMT+0545",
    ),
  ];
  const allDay = { events: zonedEvents, truncated: false };
  const boundedAnswer = async (reply: typeof result) => {
    nextResult = reply;
    return answer(await prepare());
  };
  for (const [reply, expected] of [
    [nativeReply(empty), empty],
    [
      exactBytes,
      {
        events: [{ ...timedProjected, ...atWindowStart }, timedProjected, timedProjected],
        truncated: true,
      },
    ],
    [
      nativeReply({
        ...allDay,
        events: zonedEvents.map((event) => Object.assign({ calendarId: nativeId }, event)),
      }),
      allDay,
    ],
  ] as const) {
    const response = await boundedAnswer(reply);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(await response.text()), expected);
  }
  let expectedCalls = 6;
  const invalidReplies: Array<[string, typeof result]> = [
    ["invalid JSON", nativeReply(full, "{")],
    ["multiple items", { ...result, content: [...result.content, { type: "text", text: "" }] }],
    ["one byte over", overBytes],
    ["one event over", nativeReply({ events: [...full.events, timedEvent], truncated: true })],
    ["truncated without reaching the limit", nativeReply({ events: [], truncated: true })],
    [
      "valid local dates that disagree with the event timestamps",
      nativeReply({
        events: [
          nativeEvent,
          { ...nativeEvent, startDate: "2026-12-10", endDateExclusive: "2026-12-11" },
        ],
        truncated: false,
      }),
    ],
    [
      "wrong selection",
      nativeReply({
        events: [nativeEvent, { ...timedEvent, calendarId: selectedCalendars[0]!.calendarId }],
        truncated: false,
      }),
    ],
    [
      "outside the approved window",
      nativeReply({
        events: [
          nativeEvent,
          { ...timedEvent, start: window.end, end: "2026-12-01T01:00:00.000Z" },
        ],
        truncated: false,
      }),
    ],
    [
      "ID in title",
      nativeReply({ events: [{ ...timedEvent, title: `Leaked ${nativeId}` }], truncated: false }),
    ],
    ["provider error", { ...result, isError: true }],
  ];
  for (const [name, reply] of invalidReplies) {
    const response = await boundedAnswer(reply);
    assert.equal(response.status, 403, name);
    const error = await rejected(response, 403, ++expectedCalls);
    assert.deepEqual(JSON.parse(error), {
      error: { code: "read_unavailable", message: "The personal read was not released." },
    });
  }

  const loggedOut = await prepare();
  assert.equal((await fetch(request("/logout", "POST"))).status, 204);
  await rejected(await answer(loggedOut), 401, expectedCalls);

  const revokedRead = await pendingAnswer(await prepare("second"), { login: "second" });
  connector.abort();
  await rejected(await revokedRead.completion, 403, ++expectedCalls);
  assert.ok(revokedRead.signal.aborted);
  revokedRead.release();
  await readMe(await fetch(request("/me", "GET", undefined, { login: "second" })));
  await rejected(
    await fetch(request(choicesRoute, "GET", undefined, { login: "second" })),
    404,
    expectedCalls,
  );
  await rejected(
    await fetch(request(route, "POST", body, { login: "second" })),
    404,
    expectedCalls,
  );

  const fixture = process.env.OPENCLAW_FOREGROUND_CALENDAR_CAPTURE_FILE;
  if (fixture) {
    await writeFile(
      fixture,
      JSON.stringify(
        {
          me,
          choices: selection.capture,
          prepared,
          allowed: captureResponse(allowed, allowedText),
          denied: captureResponse(denial, null),
          canceled: captureResponse(cancellation, null),
          replay: captureResponse(replay, JSON.parse(replayError)),
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
});

void test("standalone foreground recent Messages releases only approved metadata", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-messages-test-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  const issuer = "https://access.example";
  const origin = "https://alcove.example";
  const owner = "00000000-0000-4000-8000-000000000001";
  const other = "00000000-0000-4000-8000-000000000002";
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [owner, other] });
  const expiresAt = Date.now() + 120_000;
  let conversationGrantCurrent = true;
  const identity = (subject: string, login = "primary"): VerifiedProtectedIdentity => ({
    issuer,
    subject,
    kind: "human",
    sessionId: `${subject}:${login}`,
    expiresAt,
    assertCurrent() {},
    async revalidate() {
      if (!conversationGrantCurrent) {
        throw new ProtectedError(401, "unauthorized", "Sign in again to continue.");
      }
    },
  });
  const ownerProfile = await resolveProtectedProfile(identity(owner), {
    env: {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_PROTECTED_STORAGE_KEY_FILE: encryptionKeyFile,
    },
    assertCurrent() {},
  });
  const connector = new AbortController();
  const input = { sinceTs: 1_790_000_000, beforeTs: 1_790_086_400, limit: 1 };
  const nativeMessage = {
    message_id: 12345,
    chat_id: 54321,
    ts: input.beforeTs - 0.125,
    is_from_me: false,
    handle: "synthetic@example.invalid",
    sender: "synthetic@example.invalid",
    has_attachment: true,
  };
  const since = new Date(input.sinceTs * 1000).toISOString();
  const until = new Date(input.beforeTs * 1000).toISOString();
  const native = {
    source: "live_chat_db",
    newest_source_ts: input.beforeTs + 10,
    since,
    until,
    limit: 1,
    next_cursor: "1790086399875:12345",
    messages: [nativeMessage],
  };
  let nextPayload: unknown = native;
  const held = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  let calls = 0;
  const bodyMarker = "synthetic conversation body";
  const nativeConversation = {
    chat_id: nativeMessage.chat_id,
    n_messages: 1,
    messages: [
      {
        message_id: nativeMessage.message_id,
        ts: nativeMessage.ts,
        is_from_me: false,
        sender: nativeMessage.sender,
        text: bodyMarker,
        has_attachment: true,
        attachment_kind: "Photo",
      },
    ],
  };
  let conversationPayload: unknown = nativeConversation;
  let revokeOnConversationReply = false;
  let conversationCalls = 0;
  const source: SyntheticForegroundRecentMessages = {
    id: "synthetic_messages",
    profileId: ownerProfile.id,
    revoked: connector.signal,
    client: {
      async callTool(operation, _schema, callOptions) {
        assert.ok(callOptions?.signal);
        if (operation.name === "get_conversation") {
          ++conversationCalls;
          assert.deepEqual(operation, {
            name: "get_conversation",
            arguments: { chat_id: nativeConversation.chat_id, limit: 10 },
          });
          if (revokeOnConversationReply) {
            conversationGrantCurrent = false;
          }
          return {
            content: [{ type: "text", text: JSON.stringify(conversationPayload) }],
            structuredContent: nativeConversation,
          };
        }
        ++calls;
        assert.deepEqual(operation, {
          name: "recent_messages",
          arguments: { since, until, limit: 1, include_text: false },
        });
        if (hold) {
          held.resolve(callOptions.signal);
          await release.promise;
        }
        return { content: [{ type: "text", text: JSON.stringify(nextPayload) }] };
      },
    },
  };
  const options = {
    origin,
    accessIssuer: issuer,
    ownerSubject: owner,
    directory: { issuer, allowedSubjects: [owner, other] },
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => {
      const subject = request.headers.get("x-test-subject");
      if (subject !== owner && subject !== other) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return identity(subject, request.headers.get("x-test-login") ?? undefined);
    },
    maxChatsPerUser: 3,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {
        assert.fail("A foreground read cannot run a turn.");
      },
      async steer() {
        assert.fail("A foreground read cannot steer a turn.");
      },
    },
  } satisfies Parameters<typeof createProtectedHttp>[0];
  const disabled = createProtectedHttp(options);
  const app = createProtectedHttp({
    ...options,
    syntheticForegroundRecentMessages: source,
    syntheticForegroundMessagesConversation: {
      ...source,
      sessionId: identity(owner).sessionId,
      reviewedConversation: { chatId: nativeConversation.chat_id, label: "Reviewed family chat" },
    },
  });
  const server = createProtectedServer(origin, app.fetch);
  t.after(async () => {
    connector.abort();
    release.resolve();
    await app.shutdown();
    await disabled.shutdown();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
    await rm(stateDir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const route = "/personal-connections/recent-messages";
  const request = (
    pathname: string,
    data?: object,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ) =>
    new Request(`http://127.0.0.1:${address.port}/api/protected/v1${pathname}`, {
      method: data ? "POST" : "GET",
      signal,
      headers: {
        origin,
        "x-test-subject": owner,
        "x-grogu-profile": ownerProfile.id,
        "x-alcove-capabilities": `profile-v1, ${PROTECTED_FOREGROUND_RECENT_MESSAGES_CAPABILITY}`,
        ...(data && { "content-type": "application/json" }),
        ...headers,
      },
      body: data && JSON.stringify(data),
    });
  const privateBody = async (response: Response, status: number) => {
    const text = await response.text();
    assert.equal(response.status, status, text);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(!text.includes(nativeMessage.sender));
    return text;
  };
  const captureResponse = (response: Response, body: unknown) => ({
    status: response.status,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    body,
  });
  let prepared: ReturnType<typeof captureResponse> | undefined;
  const prepare = async () => {
    const response = await fetch(request(route, input));
    const approval: unknown = JSON.parse(await privateBody(response, 201));
    assert.ok(Value.Check(ProtectedForegroundRecentMessagesApprovalSchema, approval));
    assert.deepEqual(approval.operation, { kind: "recent_messages", ...input });
    prepared ??= captureResponse(response, approval);
    return approval.id;
  };
  const approvalRequest = (id: string, headers?: Record<string, string>, signal?: AbortSignal) =>
    request(`${route}/approval`, { id, decision: "allow_once" }, headers, signal);
  const advertised = async (response: Response, expected?: true) => {
    const me: unknown = JSON.parse(await privateBody(response, 200));
    assert.ok(Value.Check(ProtectedMeSchema, me));
    assert.equal(me.capabilities?.foregroundRecentMessages, expected);
    return captureResponse(response, {
      capabilities: { foregroundRecentMessages: me.capabilities?.foregroundRecentMessages },
    });
  };
  await advertised(await disabled.fetch(request("/me")));
  await privateBody(await disabled.fetch(request(route, input)), 404);
  const me = await advertised(await fetch(request("/me")), true);
  const unavailableHeaders: Record<string, string>[] = [
    { "x-alcove-capabilities": "profile-v1" },
    { "x-test-subject": other },
  ];
  for (const headers of unavailableHeaders) {
    await advertised(await fetch(request("/me", undefined, headers)));
    await privateBody(await fetch(request(route, input, headers)), 404);
  }
  await privateBody(await fetch(request(route, input, { "x-grogu-profile": "wrong" })), 403);
  for (const invalid of [
    { ...input, tool: "get_conversation" },
    { ...input, include_text: true },
    { ...input, limit: 11 },
    { ...input, beforeTs: input.beforeTs + 1 },
  ]) {
    await privateBody(await fetch(request(route, invalid)), 400);
  }
  const id = await prepare();
  await privateBody(await fetch(approvalRequest(id, { "x-test-login": "second" })), 404);
  await privateBody(await fetch(approvalRequest(id, { "x-grogu-profile": "wrong" })), 403);
  assert.equal(calls, 0);
  const allowed = await fetch(approvalRequest(id));
  const allowedText = await privateBody(allowed, 200);
  const result: unknown = JSON.parse(allowedText);
  assert.ok(isProtectedForegroundRecentMessagesResult(result));
  assert.deepEqual(result, {
    messages: [{ ts: nativeMessage.ts, isFromMe: false }],
    hasMore: true,
  });
  const replay = await fetch(approvalRequest(id));
  const replayBody: unknown = JSON.parse(await privateBody(replay, 404));
  assert.deepEqual(replayBody, { error: { code: "not_found", message: "Not found." } });
  const denied = await fetch(
    request(`${route}/approval`, { id: await prepare(), decision: "deny" }),
  );
  assert.equal(await privateBody(denied, 204), "");
  const canceledId = await prepare();
  const canceled = await fetch(
    new Request(request(`${route}/${canceledId}`), { method: "DELETE" }),
  );
  assert.equal(await privateBody(canceled, 204), "");
  await privateBody(await fetch(approvalRequest(canceledId)), 404);
  assert.equal(calls, 1);
  const expired = await prepare();
  const now = performance.now.bind(performance);
  const clock = t.mock.method(performance, "now", () => now() + 60_001);
  try {
    await privateBody(await fetch(approvalRequest(expired)), 403);
  } finally {
    clock.mock.restore();
  }
  assert.equal(calls, 1);
  for (const badReply of [
    { ...native, offset: 1 },
    { ...native, until: new Date((input.beforeTs + 1) * 1000).toISOString() },
    { ...native, messages: [nativeMessage, nativeMessage] },
    { ...native, messages: [{ ...nativeMessage, text: "unexpected body" }] },
    { ...native, messages: [{ ...nativeMessage, ts: input.sinceTs - 1 }] },
  ]) {
    nextPayload = badReply;
    const error = await privateBody(await fetch(approvalRequest(await prepare())), 403);
    assert.deepEqual(JSON.parse(error), {
      error: { code: "read_unavailable", message: "The personal read was not released." },
    });
  }
  assert.equal(calls, 6);
  nextPayload = native;
  hold = true;
  const disconnect = new AbortController();
  const completion = fetch(approvalRequest(await prepare(), undefined, disconnect.signal));
  const signal = await Promise.race([
    held.promise,
    completion.then((response) => assert.fail(`Read settled before dispatch: ${response.status}`)),
  ]);
  const aborted = new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  disconnect.abort();
  await assert.rejects(completion, { name: "AbortError" });
  await aborted;
  release.resolve();
  assert.equal(calls, 7);

  await t.test(
    "one reviewed conversation binds consent and releases only projected metadata",
    async () => {
      const conversationRoute = "/personal-connections/messages-conversation";
      const choicesRoute = `${conversationRoute}/choices`;
      const headers = {
        "x-alcove-capabilities": `profile-v1, ${PROTECTED_FOREGROUND_MESSAGES_CONVERSATION_CAPABILITY}`,
      };
      const read = async (response: Response, status: number) => {
        const text = await privateBody(response, status);
        assert.ok(!text.includes(bodyMarker));
        assert.doesNotMatch(text, /"chat_id"|"message_id"|"attachment_kind"|"sender"|"text"/u);
        return text;
      };
      await read(await disabled.fetch(request(choicesRoute, undefined, headers)), 404);
      await read(await fetch(request(choicesRoute)), 404);
      const foreignHeaders: Record<string, string>[] = [
        { "x-test-subject": other },
        { "x-test-login": "second" },
      ];
      for (const foreign of foreignHeaders) {
        await read(await fetch(request(choicesRoute, undefined, { ...headers, ...foreign })), 404);
      }
      const conversationMe: unknown = JSON.parse(
        await read(await fetch(request("/me", undefined, headers)), 200),
      );
      assert.ok(Value.Check(ProtectedMeSchema, conversationMe));
      assert.equal(conversationMe.capabilities?.foregroundMessagesConversation, true);
      const choices: unknown = JSON.parse(
        await read(await fetch(request(choicesRoute, undefined, headers)), 200),
      );
      assert.ok(Value.Check(ProtectedForegroundMessagesConversationChoicesSchema, choices));
      const choice = choices.choices[0]!;
      assert.equal(choice.label, "Reviewed family chat");
      const propose = (data: object, extra?: Record<string, string>) =>
        fetch(request(conversationRoute, data, { ...headers, ...extra }));
      const consent = (approvalId: string, extra?: Record<string, string>) =>
        fetch(
          request(
            `${conversationRoute}/approval`,
            { id: approvalId, decision: "allow_once" },
            {
              ...headers,
              ...extra,
            },
          ),
        );
      const prepareConversation = async (choiceId = choice.choiceId) => {
        const proposal: unknown = JSON.parse(await read(await propose({ choiceId }), 201));
        assert.ok(Value.Check(ProtectedForegroundMessagesConversationApprovalSchema, proposal));
        assert.deepEqual(proposal.operation, {
          kind: "get_conversation",
          conversationLabel: choice.label,
          limit: 10,
        });
        return proposal.id;
      };
      await read(await propose({ chat_id: nativeConversation.chat_id }), 400);
      await read(await propose({ choiceId: "0".repeat(32) }), 403);
      await read(await propose({ choiceId: choice.choiceId }, { "x-test-login": "second" }), 404);
      const conversationApprovalId = await prepareConversation();
      await read(await consent(conversationApprovalId, { "x-test-login": "second" }), 404);
      assert.equal(conversationCalls, 0);
      const conversationResult: unknown = JSON.parse(
        await read(await consent(conversationApprovalId), 200),
      );
      assert.ok(
        Value.Check(ProtectedForegroundMessagesConversationResultSchema, conversationResult),
      );
      assert.deepEqual(conversationResult, {
        messages: [{ ts: nativeMessage.ts, isFromMe: false }],
      });
      await read(await consent(conversationApprovalId), 404);
      let advance = 90_000;
      const choiceClock = t.mock.method(performance, "now", () => now() + advance);
      try {
        const expires = await prepareConversation();
        advance = 120_001;
        await read(await consent(expires), 403);
        await read(await propose({ choiceId: choice.choiceId }), 403);
      } finally {
        choiceClock.mock.restore();
      }
      const fresh: unknown = JSON.parse(
        await read(await fetch(request(choicesRoute, undefined, headers)), 200),
      );
      assert.ok(Value.Check(ProtectedForegroundMessagesConversationChoicesSchema, fresh));
      const freshChoiceId = fresh.choices[0]!.choiceId;
      assert.notEqual(freshChoiceId, choice.choiceId);
      conversationPayload = { ...nativeConversation, chat_id: nativeConversation.chat_id + 1 };
      await read(await consent(await prepareConversation(freshChoiceId)), 403);
      conversationPayload = { ...nativeConversation, n_messages: 2 };
      await read(await consent(await prepareConversation(freshChoiceId)), 403);
      conversationPayload = nativeConversation;
      revokeOnConversationReply = true;
      try {
        await read(await consent(await prepareConversation(freshChoiceId)), 403);
      } finally {
        conversationGrantCurrent = true;
      }
      assert.equal(conversationCalls, 4);
    },
  );
  connector.abort();
  await advertised(await fetch(request("/me")));
  await privateBody(await fetch(request(route, input)), 404);

  const fixture = process.env.OPENCLAW_FOREGROUND_RECENT_MESSAGES_CAPTURE_FILE;
  if (fixture) {
    await writeFile(
      fixture,
      JSON.stringify(
        {
          me,
          prepared: { request: input, response: prepared },
          allowed: captureResponse(allowed, allowedText),
          denied: captureResponse(denied, null),
          canceled: captureResponse(canceled, null),
          replay: captureResponse(replay, replayBody),
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
});

for (const saveDrafts of [false, true]) {
  void test(`removal denies and interrupts the person (${saveDrafts ? "saved drafts" : "legacy store"})`, async (t) => {
    const stateDir = path.resolve(".artifacts", `protected-revocation-test-${randomUUID()}`);
    const usersDir = path.join(stateDir, "users");
    await mkdir(usersDir, { recursive: true, mode: 0o700 });
    await prepareProtectedSharedState(stateDir, () => {});
    const issuer = "https://access.example";
    const ownerSubject = "00000000-0000-4000-8000-000000000001";
    const memberSubject = "00000000-0000-4000-8000-000000000002";
    const allowed = new Set([ownerSubject, memberSubject]);
    const expiresAt = Date.now() + 60_000;
    let started = Promise.withResolvers<string>();
    const transportStarted = Promise.withResolvers<AbortSignal>();
    const lateRead = Promise.withResolvers<{ content: [{ type: "text"; text: string }] }>();
    const privateMarker = `synthetic-owner-only-${randomUUID()}`;
    const lateMarker = `synthetic-removed-${randomUUID()}`;
    const statusStarted = Promise.withResolvers<void>();
    const lateStatus = Promise.withResolvers<"connected">();
    let readCalls = 0;
    let observations = 0;
    const identity = (
      subject: string,
      sessionId = `session-${subject}`,
    ): VerifiedProtectedIdentity => ({
      issuer,
      subject,
      kind: "human",
      sessionId,
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    });
    await migrateProtectedSubjects(stateDir, { issuer, subjects: [...allowed] });
    const profile = (subject: string) =>
      resolveProtectedProfile(identity(subject), {
        env: {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_PROTECTED_STORAGE_KEY_FILE: encryptionKeyFile,
        },
        assertCurrent() {},
      });
    const boundProfileId = saveDrafts ? undefined : (await profile(memberSubject)).id;
    const source =
      boundProfileId === undefined
        ? undefined
        : ({
            id: "synthetic",
            profileId: boundProfileId,
            kind: "calendar",
            foregroundApproval: "synthetic",
            client: {
              async callTool(request, _schema, options) {
                assert.deepEqual(request, { name: "read_record", arguments: { id: "fake" } });
                assert.ok(options?.signal);
                if (++readCalls === 1) {
                  return { content: [{ type: "text", text: privateMarker }] };
                }
                transportStarted.resolve(options.signal);
                return lateRead.promise;
              },
            },
            revoked: new AbortController().signal,
            readTools: [
              {
                name: "read_record",
                arguments: Type.Object({ id: Type.String() }, { additionalProperties: false }),
              },
            ],
            async observeStatus() {
              switch (++observations) {
                case 1:
                  return "reauthorization_required";
                case 2:
                  return "connected";
                default:
                  statusStarted.resolve();
                  return lateStatus.promise;
              }
            },
          } satisfies ProtectedPersonalConnectionSource);
    const personalConnection = composeProtectedPersonalConnection(source);
    const origin = "https://alcove.example";
    const app = createProtectedHttp({
      origin,
      accessIssuer: issuer,
      directory: {
        issuer,
        get allowedSubjects() {
          return [...allowed];
        },
      },
      ownerSubject,
      onRemoveSubject: (subject) => allowed.delete(subject),
      stateDir,
      usersRoot: await root(usersDir),
      ...personalConnection,
      verifyIdentity: async (request) => {
        const subject = request.headers.get("x-test-subject") ?? "";
        if (!allowed.has(subject)) {
          throw new ProtectedError(401, "unauthorized", "Sign in.");
        }
        return identity(subject, request.headers.get("x-test-session") ?? undefined);
      },
      maxChatsPerUser: 3,
      maxFileBytes: 1024,
      ...(saveDrafts
        ? { storageLimits: { globalBytes: 1_000_000, userBytes: 1_000_000, freeFloorBytes: 1 } }
        : {}),
      turns: {
        models: [
          {
            provider: "sparky",
            id: "synthetic",
            label: "Synthetic",
            thinking: { levels: ["low"], default: "low" },
          },
        ],
        async run(turn) {
          assert.equal(Object.hasOwn(turn, "personalMcp"), false);
          if (boundProfileId !== undefined && turn.profileId !== boundProfileId) {
            return;
          }
          started.resolve(turn.runId);
          await new Promise<void>((_resolve, reject) => {
            turn.signal.addEventListener("abort", () => reject(new Error("synthetic stop")), {
              once: true,
            });
          });
        },
        async steer() {
          assert.fail("A removed person's turn cannot be steered.");
        },
      },
    });
    const server = createProtectedServer(origin, app.fetch);
    t.after(async () => {
      lateStatus.resolve("connected");
      lateRead.resolve({ content: [{ type: "text", text: "late synthetic read" }] });
      await app.shutdown();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await closeSessionTranscriptReconcileWorkerPool();
      await closeOpenClawAgentDatabasesAsync(stateDir);
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
      );
      await rm(stateDir, { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const statusPath = "/personal-connections/status";
    const mainPath = "/conversations/main";
    const call = (
      pathname: string,
      method: "GET" | "POST",
      subject: string,
      data?: object,
      profileId?: string,
      sessionId?: string,
      negotiateApproval = true,
    ) =>
      fetch(`http://127.0.0.1:${address.port}/api/protected/v1${pathname}`, {
        method,
        headers: {
          origin,
          "x-test-subject": subject,
          ...(sessionId ? { "x-test-session": sessionId } : {}),
          ...(pathname === statusPath
            ? { "x-alcove-capabilities": PROTECTED_PERSONAL_CONNECTIONS_STATUS_CAPABILITY }
            : {}),
          ...(pathname === mainPath ||
          (profileId && method === "GET" && pathname.startsWith("/chats"))
            ? { "x-alcove-capabilities": protectedConversationsCapability }
            : {}),
          ...(negotiateApproval &&
          (pathname === "/me" || pathname.includes("/private-connection-read"))
            ? { "x-alcove-capabilities": PROTECTED_PERSONAL_CONNECTION_READ_APPROVAL_CAPABILITY }
            : {}),
          ...(profileId ? { "x-grogu-profile": profileId } : {}),
          ...(data ? { "content-type": "application/json" } : {}),
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
    const activeSince = Date.now();
    const me: ProtectedMe = await (await call("/me", "GET", memberSubject)).json();
    assert.equal(me.capabilities?.personalConnectionReadApproval, source ? true : undefined);
    assert.equal(me.capabilities?.foregroundCalendarList, undefined);
    if (source) {
      const ownerId = (await profile(ownerSubject)).id;
      const ownerMe: ProtectedMe = await (await call("/me", "GET", ownerSubject)).json();
      assert.equal(ownerMe.capabilities?.personalConnectionReadApproval, undefined);
      source.profileId = ownerId;
      const foreign = await call(statusPath, "GET", ownerSubject, undefined, ownerId);
      assert.equal(foreign.status, 200);
      assert.deepEqual(await foreign.json(), { connections: [] });
      for (const state of ["reauthorization_required", "connected"]) {
        const status = await call(statusPath, "GET", memberSubject, undefined, me.user.id);
        assert.equal(status.status, 200);
        assert.deepEqual(await status.json(), {
          connections: [{ id: "synthetic", kind: "calendar", state }],
        });
      }
      const foreignChat = await call("/chats", "POST", ownerSubject, {});
      assert.equal(foreignChat.status, 200);
      const { chat } = await foreignChat.json();
      const foreignTurn = await call(
        `/chats/${chat.id}/turns`,
        "POST",
        ownerSubject,
        { text: "Synthetic foreign turn", provider: "sparky", model: "synthetic" },
        ownerId,
      );
      assert.equal(foreignTurn.status, 200);
      assert.doesNotMatch(await foreignTurn.text(), /synthetic-(owner-only|removed)-/u);
    }
    const databasePath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir });
    const retainedIds: string[] = [];
    const retiredIds: string[] = [];
    if (saveDrafts) {
      const save = async (subject: string, name: string) => {
        const response = await call("/automations", "POST", subject, {
          name,
          instructions: "Summarize synthetic test material.",
          whenToNotify: "Only when there is a meaningful update.",
          agentId: "grogu",
          model: { provider: "sparky", id: "synthetic" },
          schedule: { kind: "every", everyMs: 60_000 },
        });
        assert.equal(response.status, 201);
        const { automation } = await response.json();
        assert.equal(automation.state, "paused");
        assert.equal(typeof automation.id, "string");
        const id: string = automation.id;
        return id;
      };
      retiredIds.push(await save(memberSubject, "Member draft one"));
      retiredIds.push(await save(memberSubject, "Member draft two"));
      retainedIds.push(await save(ownerSubject, "Other member draft"));
    }
    const initialPeople = await (await call("/admin/people", "GET", ownerSubject)).json();
    const initialMember = initialPeople.people.find(
      (person: { subject?: string }) => person.subject === memberSubject,
    );
    assert.ok(initialMember);
    assert.ok(initialMember.lastActiveAt >= activeSince);
    assert.ok(initialMember.lastActiveAt <= Date.now());
    const createdResponse = await call("/chats", "POST", memberSubject, {});
    assert.equal(createdResponse.status, 200);
    const { chat: created } = await createdResponse.json();
    const chatId: string = created.id;
    const expectedRetainedChats = [{ profileId: me.user.id, id: chatId, main: false }];
    if (saveDrafts) {
      const ownerMeResponse = await call("/me", "GET", ownerSubject);
      assert.equal(ownerMeResponse.status, 200);
      const ownerMe: ProtectedMe = await ownerMeResponse.json();
      assert.notEqual(ownerMe.user.id, me.user.id);
      const listResponse = await call("/chats", "GET", memberSubject, undefined, me.user.id);
      assert.equal(listResponse.status, 200);
      const owned: { chats: { id: string; main?: true }[] } = await listResponse.json();
      const mains = owned.chats.filter((chat) => chat.main);
      assert.equal(mains.length, 1, "/me must already have created the member's private Main");
      const main = mains[0]!;
      assert.notEqual(main.id, chatId);
      assert.deepEqual(owned.chats.map((chat) => chat.id).toSorted(), [chatId, main.id].toSorted());
      const mainResponse = await call(
        `/chats/${main.id}`,
        "GET",
        memberSubject,
        undefined,
        me.user.id,
      );
      assert.equal(mainResponse.status, 200);
      const { chat: mainChat } = await mainResponse.json();
      assert.equal(mainChat.id, main.id);
      assert.equal(mainChat.main, true);
      assert.equal(mainChat.title, "Main");
      assert.deepEqual(mainChat.messages, []);
      assert.equal(
        (await call(`/chats/${main.id}`, "GET", ownerSubject, undefined, ownerMe.user.id)).status,
        404,
      );
      expectedRetainedChats.push({ profileId: me.user.id, id: main.id, main: true });
    }
    const startTurn = (sessionId?: string) =>
      call(
        `/chats/${chatId}/turns`,
        "POST",
        memberSubject,
        { text: "Synthetic turn", provider: "sparky", model: "synthetic" },
        me.user.id,
        sessionId,
      );
    const privatePath = (runId: string) => `/chats/${chatId}/runs/${runId}/private-connection-read`;
    const readInput = { connectionId: "synthetic", tool: "read_record", arguments: { id: "fake" } };
    const approvalCapture = source
      ? process.env.OPENCLAW_PERSONAL_APPROVAL_CAPTURE_FILE
      : undefined;
    let approvalFixture: object | undefined;
    const captureResponse = (response: Response, body: unknown) => ({
      status: response.status,
      contentType: response.headers.get("content-type"),
      cacheControl: response.headers.get("cache-control"),
      body,
    });
    const prepare = async (runId: string, sessionId?: string) => {
      const response = await call(
        privatePath(runId),
        "POST",
        memberSubject,
        readInput,
        me.user.id,
        sessionId,
      );
      assert.equal(response.status, 201, await response.clone().text());
      assert.equal(response.headers.get("cache-control"), "no-store");
      const challenge: unknown = await response.json();
      assert.ok(Value.Check(ProtectedPersonalConnectionReadApprovalSchema, challenge));
      assert.deepEqual(challenge.operation, readInput);
      assert.equal(challenge.provider, "calendar");
      assert.ok(challenge.expiresAt > Date.now() && challenge.expiresAt <= Date.now() + 60_000);
      return {
        answer: { id: challenge.id, decision: "allow_once" },
        prepared: captureResponse(response, challenge),
      };
    };
    if (source) {
      const foreground = await startTurn();
      assert.equal(foreground.status, 200);
      assert.ok(foreground.body);
      const reader = foreground.body.getReader();
      const decoder = new TextDecoder();
      let turnText = "";
      while (!turnText.includes("\n")) {
        const next = await reader.read();
        assert.equal(next.done, false);
        turnText += decoder.decode(next.value, { stream: true });
      }
      const start = JSON.parse(turnText.slice(0, turnText.indexOf("\n")));
      assert.equal(start.type, "start");
      assert.equal(typeof start.runId, "string");
      const foregroundRun: string = start.runId;
      const route = privatePath(foregroundRun);
      const answerPath = `${route}/approval`;
      const { answer, prepared } = await prepare(foregroundRun);
      const legacy = await call(
        route,
        "POST",
        memberSubject,
        readInput,
        me.user.id,
        undefined,
        false,
      );
      assert.equal(legacy.status, 404);
      const foreign = await call(answerPath, "POST", ownerSubject, answer, source.profileId);
      const otherSession = await call(
        answerPath,
        "POST",
        memberSubject,
        answer,
        me.user.id,
        "another-session",
      );
      for (const denied of [foreign, otherSession]) {
        assert.equal(denied.status, 404);
        assert.doesNotMatch(await denied.text(), /synthetic-(owner-only|removed)-/u);
      }
      const changed = { ...readInput, arguments: { id: "changed" } };
      assert.equal((await call(route, "POST", memberSubject, changed, me.user.id)).status, 403);
      assert.equal(
        (
          await call(
            answerPath,
            "POST",
            memberSubject,
            { ...answer, arguments: changed.arguments },
            me.user.id,
          )
        ).status,
        400,
      );
      assert.equal(readCalls, 0);
      const released = await call(answerPath, "POST", memberSubject, answer, me.user.id);
      assert.equal(released.status, 200, await released.clone().text());
      assert.equal(released.headers.get("cache-control"), "no-store");
      assert.equal(released.headers.get("content-type"), "text/plain; charset=utf-8");
      const result = await released.text();
      assert.equal(result, privateMarker);
      const replay = await call(answerPath, "POST", memberSubject, answer, me.user.id);
      assert.equal(replay.status, 403);
      const replayBody = await replay.text();
      assert.doesNotMatch(replayBody, /synthetic-(owner-only|removed)-/u);
      if (approvalCapture) {
        approvalFixture = {
          capabilities: {
            personalConnectionReadApproval: me.capabilities?.personalConnectionReadApproval,
          },
          prepare: { request: readInput, response: prepared },
          answer: { request: answer, response: captureResponse(released, result) },
          replay: captureResponse(replay, JSON.parse(replayBody)),
        };
      }
      assert.equal(readCalls, 1);
      const stop = await call(
        `/chats/${chatId}/runs/${foregroundRun}/stop`,
        "POST",
        memberSubject,
        {},
        me.user.id,
      );
      assert.equal(stop.status, 200);
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        turnText += decoder.decode(next.value, { stream: true });
      }
      assert.doesNotMatch(turnText + decoder.decode(), /synthetic-(owner-only|removed)-/u);
      const history = await call(`/chats/${chatId}`, "GET", memberSubject);
      assert.equal(history.status, 200);
      assert.doesNotMatch(await history.text(), /synthetic-(owner-only|removed)-/u);
      started = Promise.withResolvers<string>();
      const logoutSession = "synthetic-logout-session";
      const logoutTurn = await startTurn(logoutSession);
      assert.equal(logoutTurn.status, 200);
      const logoutRun = await started.promise;
      const { answer: logoutAnswer } = await prepare(logoutRun, logoutSession);
      assert.equal(
        (await call("/logout", "POST", memberSubject, {}, me.user.id, logoutSession)).status,
        204,
      );
      const loggedOut = await call(
        `${privatePath(logoutRun)}/approval`,
        "POST",
        memberSubject,
        logoutAnswer,
        me.user.id,
        logoutSession,
      );
      assert.equal(loggedOut.status, 401);
      assert.equal(readCalls, 1);
      assert.match(await logoutTurn.text(), /"code":"interrupted"/u);
      started = Promise.withResolvers<string>();
    }
    const stream = await startTurn();
    assert.equal(stream.status, 200);
    const runId = await started.promise;
    const pendingRead = source
      ? call(
          `${privatePath(runId)}/approval`,
          "POST",
          memberSubject,
          (await prepare(runId)).answer,
          me.user.id,
        )
      : call(privatePath(runId), "POST", memberSubject, readInput, me.user.id);
    let mcpSignal: AbortSignal | undefined;
    if (source) {
      mcpSignal = await Promise.race([
        transportStarted.promise,
        pendingRead.then(() => assert.fail("The synthetic read settled before revocation.")),
      ]);
    } else {
      assert.equal((await pendingRead).status, 404);
    }
    const pendingStatus = source
      ? call(statusPath, "GET", memberSubject, undefined, me.user.id)
      : undefined;
    if (pendingStatus) {
      await Promise.race([
        statusStarted.promise,
        pendingStatus.then(() => assert.fail("Status returned before the deferred observation.")),
      ]);
    }
    const { people } = await (await call("/admin/people", "GET", ownerSubject)).json();
    const member = people.find((person: { subject?: string }) => person.subject === memberSubject);
    assert.ok(member);
    const lastActiveAt = member.lastActiveAt;
    if (!saveDrafts) {
      const legacy = new DatabaseSync(databasePath);
      try {
        assert.deepEqual(
          legacy
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('protected_automations', 'protected_automation_members', 'protected_automation_job_bindings')",
            )
            .all(),
          [],
        );
      } finally {
        legacy.close();
      }
    }
    const removal = await call(`/admin/people/${member.id}/remove`, "POST", ownerSubject, {});
    assert.equal(removal.status, 200, await removal.clone().text());
    assert.equal((await removal.json()).policy, "identity_unavailable");
    if (pendingStatus) {
      lateStatus.resolve("connected");
      const response = await pendingStatus;
      assert.equal(response.status, 401);
      assert.doesNotMatch(await response.text(), /connected|synthetic/u);
    }
    if (source) {
      const rejected = await pendingRead;
      assert.equal(rejected.status, 403);
      assert.equal(mcpSignal?.aborted, true);
      lateRead.resolve({ content: [{ type: "text", text: lateMarker }] });
      assert.doesNotMatch(await rejected.text(), /synthetic-(owner-only|removed)-/u);
    }
    assert.match(await stream.text(), /"code":"interrupted"/u);
    assert.equal((await call("/me", "GET", memberSubject)).status, 401);
    if (saveDrafts) {
      const stored = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const ids = stored
          .prepare("SELECT id FROM protected_automations ORDER BY id")
          .all()
          .map((row) => row.id);
        assert.deepEqual(ids, retainedIds.toSorted());
        for (const id of retiredIds) {
          assert.equal(
            stored
              .prepare(
                "SELECT automation_id FROM protected_automation_members WHERE automation_id = ?",
              )
              .get(id),
            undefined,
          );
        }
      } finally {
        stored.close();
      }
      const otherList = await call("/automations", "GET", ownerSubject);
      assert.equal(otherList.status, 200);
      assert.deepEqual(
        (await otherList.json()).automations.map((automation: { id: string }) => automation.id),
        [retainedIds[0]],
      );
      assert.equal((await call("/automations", "GET", memberSubject)).status, 401);
    }
    const usageResponse = await call(`/admin/people/${member.id}/usage`, "GET", ownerSubject);
    assert.equal(usageResponse.status, 200);
    const usage = await usageResponse.json();
    if (saveDrafts) {
      const retained = await readSessionEntrySummariesInWorker({
        agentId: "protected",
        env: {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_PROTECTED_STORAGE_KEY_FILE: encryptionKeyFile,
        },
        storePath: path.join(stateDir, "agents", "protected", "agent", "openclaw-agent.sqlite"),
      });
      const memberRows = retained
        .filter(
          ({ entry }) =>
            entry.createdActor?.type === "human" &&
            entry.createdActor.source === "profile" &&
            entry.createdActor.id === me.user.id,
        )
        .map(({ sessionKey, entry }) => {
          assert.equal(entry.createdVia, "plugin");
          assert.equal(sessionKey, `agent:protected:family:${me.user.id}:${entry.sessionId}`);
          return {
            profileId: entry.createdActor?.id,
            id: entry.sessionId,
            main: entry.pluginExtensions?.["alcove-conversations"]?.kind === "main",
          };
        });
      const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);
      assert.deepEqual(memberRows.toSorted(byId), expectedRetainedChats.toSorted(byId));
    }
    assert.equal(usage.chatCount, expectedRetainedChats.length);
    assert.equal(usage.lastActiveAt, lastActiveAt);
    const interruptedTurns = source ? 3 : 1;
    assert.equal(usage.daily[0]?.errors, interruptedTurns);
    assert.equal(usage.daily[0]?.missingUsage, interruptedTurns);
    assert.equal(usage.daily[0]?.missingMessages, interruptedTurns);
    assert.doesNotMatch(JSON.stringify(usage), /Synthetic turn/u);
    if (approvalCapture && approvalFixture) {
      await writeFile(approvalCapture, JSON.stringify(approvalFixture, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    }
  });
}
