import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before as beforeSuite, describe, mock, test, type TestContext } from "node:test";
import { PROTECTED_SHARED_CHAT_ACCOUNT_ID } from "@openclaw/gateway-protocol/protected";
import type {
  ProtectedChatResponse,
  ProtectedMessage,
  ProtectedReturnSideChatResponse,
  ProtectedTopicOutcome,
  ProtectedTurnDiagnostics,
} from "@openclaw/gateway-protocol/protected";
import * as copilotApi from "../../extensions/github-copilot/api.js";
import { refreshPreparedModelRuntimeSnapshots } from "../../src/agents/prepared-model-runtime.js";
import {
  projectionLane,
  rotateDatabaseWorkers,
} from "../../src/config/sessions/session-transcript-worker-resources.js";
import { isSessionHistoryWorkerCold } from "../../src/config/sessions/session-transcript-worker-runtime.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { protectedWorkerOutcome } from "../../src/state/protected-run-details.js";
import { setCanonicalUserPreferences } from "../../src/state/user-preferences.js";
import { captureEnv } from "../../src/test-utils/env.js";
import { nativeBaseToolNames } from "../member-runtime/copilot-base-tools.mjs";
import { ProtectedError } from "./errors.js";
import { readProtectedTurnToolEvidence } from "./feedback-store.js";
import { managedResearchId } from "./managed-research.js";
import { createProtectedMemberMemory } from "./member-memory.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import {
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerTransportFailure,
  type MemberWorkerRequest,
  type NativeSessionEvent,
  type NativeSessionFrame,
} from "./member-worker-contract.js";
import { createProtectedModelAccounts } from "./model-accounts.js";
import { sharedChatModelDefaultPreference } from "./model-default-preferences.js";
import { createNativeProtectedTurns } from "./native-turn-runner.js";
import type {
  SyntheticForegroundCalendarList,
  SyntheticForegroundRecentMessages,
} from "./personal-mcp.js";
import { readSparkyRequestOutcomes } from "./reply-repeat-evidence.js";
import {
  captureProtectedReportChatReference,
  projectProtectedReportChat,
  projectReportReaderActivity,
} from "./report-chat.js";
import {
  parseRuntimeSettings,
  protectedMaxFileBytes,
  protectedOpenClawConfig,
} from "./settings.js";
import {
  createSharingFixture,
  subjects,
  waitForTelemetry,
} from "./sharing-fixture.test-support.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import { createProtectedTelemetryWriter } from "./telemetry-store.js";
import { turnAgentPrompt } from "./turn-runner-context.js";
import { createProtectedSharedTurnRuntime } from "./turn-runtime.js";

test("chat turn context uses the client's civil date rather than the UTC date", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-31T04:55:00Z") });
  const agent = { systemPrompt: "" };
  const input = { provider: "github-copilot" as const, model: "fixture", text: "Add the date." };
  const inPacific = { ...input, timeZone: "America/Los_Angeles" };
  assert.match(
    turnAgentPrompt({ input: inPacific }, agent),
    /local date for this turn is 2026-12-30\./u,
  );
  assert.match(
    turnAgentPrompt({ input: { ...input, timeZone: "Pacific/Auckland" } }, agent),
    /local date for this turn is 2026-12-31\./u,
  );
  assert.equal(turnAgentPrompt({ input }, agent), "");
  assert.equal(
    turnAgentPrompt({ input: inPacific, automationContextAccess: "member" }, agent),
    "The client's local time zone for this turn is America/Los_Angeles. This does not establish the member's location.",
  );
});

type NativeWorkerFailureCase =
  | "complete-guard"
  | "sparky-cancel"
  | "admission-frame"
  | "send-and-retirement"
  | "relay-refusal"
  | "worker-exit";

function jsonContainerDepth(value: unknown): number {
  if (typeof value !== "object" || value === null) {
    return 0;
  }
  return (
    1 + Object.values(value).reduce((max, child) => Math.max(max, jsonContainerDepth(child)), 0)
  );
}

describe("native worker failure receipts", () => {
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(() => mock.reset());
  let exercise: Awaited<ReturnType<typeof prepareNativeTurns>>;
  beforeSuite(async () => {
    exercise = await prepareNativeTurns(
      { mock, after: (callback) => cleanup.defer(callback) },
      false,
    );
  });
  after(() => cleanup.disposeAsync());
  test("owner Health records rejected turn frames and the complete guard code", async () => {
    await exercise(false, "sparky-cancel");
    await exercise(false, "complete-guard");
  });
  test("owner Health preserves host frame validation provenance during admission", () =>
    exercise(false, "admission-frame"));
  test("owner Health records a relay refusal without claiming a worker exit", () =>
    exercise(false, "relay-refusal"));
  test("owner Health records a worker exit when the relay reports exit evidence", () =>
    exercise(false, "worker-exit"));
  test("owner Health keeps the original disk error when workspace retirement also fails", () =>
    exercise(false, "send-and-retirement"));
  test("native turns retry GitHub search before opening without it", () =>
    exercise(false, undefined, false, false, true));
});

for (const [
  suite,
  name,
  warmOnly,
  workspaceFailureOnly,
  sharedOnly,
  telemetryOnly,
  toolInventoryOnly,
] of [
  [
    "native warm worker fixture",
    "prepared native workers serve fresh, resumed, provider, model, reasoning, context, side and Main turns",
    true,
    false,
  ],
  [
    "native workspace failure fixture",
    "owner Health records a workspace image I/O failure before inference",
    true,
    true,
  ],
  [
    "native owner fixture",
    "native turns preserve chat history and read owner connectors as ordinary tools",
    false,
    false,
  ],
  [
    "native shared chat fixture",
    "shared chat uses saved member choices and the current model defaults",
    false,
    false,
    true,
  ],
  [
    "native member telemetry fixture",
    "the owner can grant and revoke a member's telemetry tool without replacing a warm worker",
    false,
    false,
    false,
    true,
  ],
  [
    "native tool inventory fixture",
    "owner and member native turns do not expose classic delegation",
    false,
    false,
    false,
    false,
    true,
  ],
] as const) {
  describe(suite, () => {
    const cleanup = new AsyncDisposableStack();
    cleanup.defer(() => mock.reset());
    let exercise: Awaited<ReturnType<typeof prepareNativeTurns>>;
    beforeSuite(async () => {
      exercise = await prepareNativeTurns(
        { mock, after: (callback) => cleanup.defer(callback) },
        warmOnly,
      );
    });
    after(() => cleanup.disposeAsync());
    test(name, (t) =>
      exercise(
        workspaceFailureOnly,
        undefined,
        sharedOnly,
        telemetryOnly,
        false,
        toolInventoryOnly ? (message) => t.diagnostic(message) : undefined,
      ),
    );
  });
}

async function prepareNativeTurns(
  t: Parameters<typeof useTestStorageKey>[0] & Pick<TestContext, "mock">,
  warmOnly: boolean,
) {
  const copilotModel = "gpt-6-luna";
  const otherCopilotModel = "claude-haiku-4.5";
  let catalogModelIds = [copilotModel, otherCopilotModel];
  const delegationPat = "github_pat_syntheticDedicated";
  let expectSharedWarm = false;
  let catalogLookups = 0;
  let rejectNextCatalog: (() => void) | undefined;
  let pauseNextCatalog: (() => Promise<void>) | undefined;
  let contextSizes = {
    options: [128_000, 256_000],
    default: 256_000,
    longContextSurcharge: false,
  };
  let scheduledModelIds: readonly string[] | undefined;
  const proposalToolLists: string[] = [];
  const timingRecords: Record<string, unknown>[] = [];
  const authoringRecords: Record<string, unknown>[] = [];
  const proposalFailures: Record<string, unknown>[] = [];
  const warmFailures: Record<string, unknown>[] = [];
  const originalInfo = console.info;
  t.mock.method(console, "info", (tag: unknown, payload: unknown) => {
    if (tag === "[protected-turn-timing]" && typeof payload === "string") {
      timingRecords.push(JSON.parse(payload));
    } else if (tag === "[protected-automation-authoring]" && typeof payload === "string") {
      authoringRecords.push(JSON.parse(payload));
    } else if (tag === "[protected-automation-proposal-failure]" && typeof payload === "string") {
      proposalFailures.push(JSON.parse(payload));
    } else if (tag === "[protected-chat-warm]" && typeof payload === "string") {
      warmFailures.push(JSON.parse(payload));
    } else {
      originalInfo(tag, payload);
    }
  });
  t.mock.module(new URL("../../extensions/github-copilot/api.ts", import.meta.url).href, {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        catalogLookups++;
        return {
          apiKey: githubToken,
          source: "fixture",
          baseUrl: "https://api.individual.githubcopilot.com",
        };
      },
      async fetchCopilotModelCatalog() {
        catalogLookups++;
        if (pauseNextCatalog) {
          const pause = pauseNextCatalog;
          pauseNextCatalog = undefined;
          await pause();
        }
        if (rejectNextCatalog) {
          const rejected = rejectNextCatalog;
          rejectNextCatalog = undefined;
          rejected();
          throw new Error("Synthetic catalog refresh failure");
        }
        return catalogModelIds.map((id) => ({
          id,
          name: id,
          api: "openai-responses",
          reasoning: true,
          compat: id === otherCopilotModel ? { supportedReasoningEfforts: ["medium"] } : undefined,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 1024,
        }));
      },
      isCopilotCatalogModelVisible: () => true,
      getCopilotCatalogContextSizes: (definition: { id: string }) =>
        definition.id === copilotModel ? contextSizes : undefined,
    },
  });
  const stateDir = path.resolve(".artifacts", `protected-native-chat-test-${randomUUID()}`);
  await mkdir(path.dirname(stateDir), { recursive: true });
  const cleanup = await useTestStorageKey(t, stateDir);
  const env = captureEnv(["OPENCLAW_CONFIG_PATH"]);
  cleanup.defer(() => env.restore());
  const fixture = await createSharingFixture(
    { after: (callback) => cleanup.defer(callback) },
    undefined,
    undefined,
    {
      stateDir,
      maxChatsPerUser: 10,
      maxFileBytes: protectedMaxFileBytes,
      ownerCopilotDelegation: { kind: "delegated-copilot", token: delegationPat },
    },
  );
  const { call, ok } = fixture;
  let revokeMemberTelemetry: (() => Promise<void>) | undefined;
  const accounts = createProtectedModelAccounts(stateDir, () => {});
  const setPlatformFallback = (enabled: boolean, replacement = copilotModel) =>
    call("admin", "/model-fallback", {
      method: "PUT",
      body: {
        enabled,
        replacementModel: enabled ? { provider: "github-copilot", id: replacement } : null,
      },
    }).then(ok);
  await setPlatformFallback(false);
  for (const memberName of ["admin", "recipient"] as const) {
    await accounts.connect(
      { profileId: fixture.id(memberName), assertCurrent() {}, async revalidate() {} },
      { accessToken: memberName === "admin" ? "github_pat_syntheticOwner" : "gho_syntheticMember" },
    );
  }
  const readAccountStatus = async (headers?: Record<string, string>) =>
    (await ok(await call("admin", "/model-accounts", { headers }))).accounts[0].status;
  assert.equal(await readAccountStatus(), "ready");
  assert.equal(
    await readAccountStatus({
      "x-test-login": "owner-test",
      "x-grogu-profile": fixture.id("development"),
    }),
    "ready",
  );
  let messagesReads = 0;
  let nativeWorkerFailureCase: NativeWorkerFailureCase | undefined;
  let retainedFailureWorkspace: string | undefined;
  const invalidToolPrompt = "Check synthetic invalid tool arguments.";
  const syntheticMessageQuery = "synthetic private query";
  const failedMessageQuery = "synthetic failed Messages query";
  const missingFileCallId = "synthetic-missing-file";
  const missingFileId = `artifact-${randomUUID()}`;
  let encodingProofFile: { id: string; version: string } | undefined;
  let pendingMissingFile:
    | { jobId: string; turnId: string; phase: "dispatch" | "finish" }
    | undefined;
  const invalidToolInputs = [
    { name: "search_messages", arguments: { day: "synthetic bad day" } },
    { name: "search_messages", arguments: { since: "2999-12-30T12:15:00Z" } },
    { name: "search_messages", arguments: { query: syntheticMessageQuery } },
    { name: "search_messages", arguments: { query: failedMessageQuery } },
    {
      name: "calendar_list_events",
      arguments: { privateTestField: "synthetic private value", secondTestField: true },
    },
    {
      name: "research_topics",
      arguments: { action: "lookup", privateResearchField: "synthetic private value" },
    },
    {
      name: "file",
      arguments: { action: "create", filename: "synthetic invalid name.txt", content: "test" },
    },
    {
      name: "file",
      arguments: {
        action: "create",
        filename: "unsupported-field-proof.txt",
        unsupportedFixtureField: "synthetic private value",
        content: "test",
      },
    },
    {
      name: "file",
      arguments: {
        action: "create",
        filename: "encoding-proof.txt",
        encoding: "utf-8",
        content: "synthetic file content",
      },
    },
    {
      name: "file",
      arguments: {
        action: "update",
        content: "test",
        filename: "new-name.txt",
        attachToChat: false,
      },
    },
  ] as const;
  const messagesRevoked = new AbortController();
  cleanup.defer(() => messagesRevoked.abort());
  const syntheticForegroundRecentMessages: SyntheticForegroundRecentMessages = {
    id: "synthetic_messages",
    profileId: fixture.id("admin"),
    revoked: messagesRevoked.signal,
    client: {
      async callTool(operation) {
        messagesReads++;
        if (operation.arguments && "query" in operation.arguments) {
          if (operation.arguments.query === failedMessageQuery) {
            throw new Error("Synthetic private reader exception");
          }
          assert.deepEqual(operation, {
            name: "search_messages",
            arguments: { query: syntheticMessageQuery },
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  query: syntheticMessageQuery,
                  since: null,
                  until: "2026-09-22T00:00:00-07:00",
                  limit: 50,
                  next_cursor: "1:2",
                  search_incomplete: true,
                  messages: [],
                }),
              },
            ],
          };
        }
        assert.deepEqual(operation, {
          name: "search_messages",
          arguments: { day: "today", ...(settledSparkyFailure === "length" && { limit: 1 }) },
        });
        const reply = {
          source: "live_chat_db",
          newest_source_ts: 1_790_000_000,
          since: "2026-09-21T00:00:00-07:00",
          until: "2026-09-22T00:00:00-07:00",
          limit: 50,
          next_cursor: null,
          messages: [
            {
              message_id: 7,
              chat_id: 9,
              ts: 1_789_999_940,
              is_from_me: false,
              handle: "synthetic@example.invalid",
              has_attachment: false,
              text: "Synthetic message body.",
            },
          ],
        };
        return { content: [{ type: "text", text: JSON.stringify(reply) }] };
      },
    },
  };
  let calendarReads = 0;
  const syntheticCalendarId = "synthetic-native-calendar";
  const syntheticForegroundCalendarList: SyntheticForegroundCalendarList = {
    id: "synthetic_calendar",
    profileId: fixture.id("admin"),
    revoked: messagesRevoked.signal,
    // The default registration reads every granted calendar.
    selectedCalendars: [],
    client: {
      async callTool(operation) {
        calendarReads++;
        const args = operation.arguments as { calendarId?: string; start: string; end: string };
        assert.equal(args.calendarId, undefined);
        const start = Date.parse(args.start) + 3_600_000;
        const reply = {
          events: [
            {
              calendarId: syntheticCalendarId,
              calendarName: "Synthetic family",
              title: "Synthetic dentist visit",
              start: new Date(start).toISOString(),
              end: new Date(start + 1_800_000).toISOString(),
              isAllDay: false,
            },
          ],
          truncated: false,
        };
        return { content: [{ type: "text", text: JSON.stringify(reply) }] };
      },
    },
  };
  const connectors = { syntheticForegroundRecentMessages, syntheticForegroundCalendarList };
  process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
  const workspaceDir = path.join(stateDir, "workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const config = protectedOpenClawConfig(
    stateDir,
    process.cwd(),
    true,
    "https://synthetic.example/v1",
  );
  const provider = config.models?.providers?.sparky;
  const modelDefinition = provider?.models[0];
  assert.ok(provider && modelDefinition);
  const model = { provider: "sparky", id: "synthetic", label: "Synthetic" } as const;
  provider.models = [{ ...modelDefinition, id: model.id }];
  await writeFile(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { mode: 0o600 });
  await refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    startup: true,
    catalogMode: "static",
    allowGatewaySubagentBinding: false,
    defaultWorkspaceDir: workspaceDir,
  });

  const prompts: string[] = [];
  const parityLanes = new Set<string>();
  const toolInventory = new Map<string, string[]>();
  const relayValidatedLanes = new Set<string>();
  const setupFrames = new Map<string, { prefix: string; tools: string[] }>();
  const pending = new Map<
    string,
    { turnId: string; step: number; reasoning?: true; sentNote?: true | "moved" }
  >();
  const promptContexts: (string | undefined)[] = [];
  const restoredHistories: string[] = [];
  const githubToolJobs = new Set<string>();
  const delegatedGithubToolJobs = new Set<string>();
  const twoCallPrompt = "Synthetic question answered after a second model call.";
  const browserDiscoveryPrompt = "Synthetic browser discovery failure question.";
  const missingToolsPrompt = "Synthetic web search timeout question.";
  const browserPreparationFailure = {
    phase: "browser-discovery",
    durationMs: 17,
    message: "Synthetic catalog unavailable.",
  } as const;
  const copilotPending = new Map<
    string,
    {
      id: string;
      reasoning: boolean;
      secondCall: boolean;
      partial?: "send" | "fail";
      browserDiscoveryFailed?: true;
      exposedTools?: Array<{ name: string; deferLoading: boolean }>;
    }
  >();
  let setupRetryTurnId: string | undefined;
  let copilotTurns = 0;
  let copilotOpens = 0;
  const setupDraft = {
    name: "Synthetic project releases",
    instructions: "Check the public project release page.",
    howToCheck: "Compare the latest version on the public release page with the last check.",
    whenToNotify: "Only when a new version is published.",
    agentId: "grogu",
    model: model.id,
    schedule: { kind: "cron", expr: "0 8,20 * * *", tz: "America/Los_Angeles" },
  };
  const reviseSetup = "Keep everything else, but change the schedule to 9 AM.";
  const editSavedSetup = "Rename the saved automation to Morning release check.";
  const bookingConfirmation = "I already booked the synthetic workshop.";
  let savedSetup: { id: string; version: string; howToCheck: string } | undefined;
  let setupProposalJob: string | undefined;
  let setupProposalRequestId: string | undefined;
  let setupRetryCallId: "setup-create-invalid" | "setup-cron-invalid" | "setup-proposal";
  const invalidCron = "synthetic-private-invalid-cron";
  let onCopilotTurn: (() => Promise<void>) | undefined;
  let scheduledWorkspace: string | undefined;
  let scheduledWorkspaceClosed = false;
  let scheduleMessagesRead = false;
  let finalAnswerOnlyAvailable = false;
  let interactiveMessagesRead = false;
  let interactiveCalendarRead = false;
  let scheduledMessagesRead = false;
  let scheduledResearchTurn: string | undefined;
  let sawIsolatedTurn = false;
  let failIsolatedAfterSend = false;
  let disconnectBeforeWorkspaceDispatch = false;
  let activeResearchPass = false;
  let firstBatchTopic: { id: string; revision: number } | undefined;
  let secondBatchExpiry: number | undefined;
  let sawManagedResearchTurn = false;
  let managedResearchDueCount: number | undefined;
  let managedResearchCheck:
    | { id: string; expectedRevision: number; observation: string }
    | undefined;
  let managedResearchCalls:
    | import("../../src/state/protected-tool-telemetry.js").ProtectedToolEvidence
    | undefined;
  let expectDelegatedGithub = false;
  const fallbackPrompt = "Synthetic native fallback question.";
  const pendingFallbackRequests = new Map<string, string>();
  let chatFallbackSparkyRequests = 0;
  const automationOutagePrompt = "Synthetic scheduled Sparky outage.";
  let simulateAutomationOutage:
    | "first-request"
    | "implicit-first-request"
    | "after-output"
    | "after-tool"
    | undefined;
  let automationSparkyRequests = 0;
  let recoverNextAutomationSparkyRequest = false;
  const automationOutageJobs = new Map<string, "first-request" | "after-output">();
  const automationOutputPending = new Map<string, string>();
  const automationSparkyRequest = (turnId: string) => ({
    type: "sparkyRequest" as const,
    turnId,
    requestId: randomUUID(),
    data: Buffer.from(
      JSON.stringify({
        model: model.id,
        messages: [{ role: "user", content: automationOutagePrompt }],
      }),
    ).toString("base64"),
    last: true,
  });
  const failedFallbackOpenPrompt = "Synthetic fallback session open failure.";
  let failFallbackOpen = false;
  let failSearchStartup = false;
  let stallSearchStartup = false;
  let retainSearchWorkspace = false;
  let stalledSearchOpen: { workspaceId: string; sessionId: string; retired: boolean } | undefined;
  const emptySparkyPrompt = "Synthetic native empty Sparky question.";
  const emptySparkyJobs = new Set<string>();
  const settledSparkyPrompt = "Synthetic recovery after reading the thread.";
  const provisionalSparkyText = "I will read the thread.";
  const finishedByLuna = "Luna answered from the saved thread result.";
  const settledToolPending = new Set<string>();
  const settledOverloadJobs = new Set<string>();
  const settledToolJobs = new Set<string>();
  let settledSparkyFailure: 400 | 502 | 503 | "length" | undefined;
  const cutoffPost = "The fixture library reopens on Friday.";
  let stagedCutoffPosts = 0;
  const cutoffToolEvents = new Map<string, NativeSessionEvent[]>();
  const providerInvalidArguments = 'Invalid request: {"address":"synthetic private address"}';
  let settledToolResults = 0;
  const privateContinuationDetail = "Synthetic private continuation detail.";
  let failSettledContinuation: "sdk" | "journal" | undefined;
  const sdkTimeoutPrompt = "Synthetic worker SDK idle timeout.";
  const sdkTimeoutTurns = new Map<string, string>();
  const sdkTimeoutDetail = "Synthetic sensitive search phrase.";
  const partialFailurePrompt = "Synthetic fallback stops after output.";
  const unsettledPartialWorkspaces = new Set<string>();
  let disconnectAfterPartialOutput = false;
  const fetchOriginal = globalThis.fetch;
  const sparkyUnavailable = (status: number, advanceMs = 60_000) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    setImmediate(() => {
      t.mock.timers.tick(advanceMs);
      t.mock.timers.reset();
    });
    return new Response(null, { status });
  };
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === `${provider.baseUrl}/chat/completions`) {
      assert.equal(init?.method, "POST");
      assert.equal(typeof init?.body, "string");
      const text = String(init?.body);
      if (text.includes(fallbackPrompt)) {
        chatFallbackSparkyRequests++;
        return Promise.resolve(new Response(null, { status: 502 }));
      }
      if (text.includes(automationOutagePrompt)) {
        automationSparkyRequests++;
        if (simulateAutomationOutage === "first-request") {
          return Promise.resolve(new Response(null, { status: 502 }));
        }
        if (simulateAutomationOutage === "after-output") {
          if (recoverNextAutomationSparkyRequest) {
            recoverNextAutomationSparkyRequest = false;
            return Promise.resolve(Response.json({}));
          }
          recoverNextAutomationSparkyRequest = true;
          return Promise.resolve(sparkyUnavailable(502, 10_000));
        }
        return Promise.resolve(sparkyUnavailable(502));
      }
      if (
        text.includes(emptySparkyPrompt) ||
        text.includes(failedFallbackOpenPrompt) ||
        (settledSparkyFailure === "length" && text.includes(settledSparkyPrompt))
      ) {
        const finishReason = text.includes(failedFallbackOpenPrompt) ? "stop" : "length";
        return Promise.resolve(
          new Response(
            [
              ...(settledSparkyFailure === "length"
                ? [
                    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Fixture reasoning"},"finish_reason":null}]}',
                  ]
                : []),
              `data: {"choices":[{"index":0,"delta":{},"finish_reason":"${finishReason}"}]}`,
              'data: {"choices":[],"usage":{"prompt_tokens":128,"completion_tokens":8192,"completion_tokens_details":{"reasoning_tokens":8192}}}',
              "data: [DONE]",
              "",
            ].join("\n\n"),
            { headers: { "content-type": "text/event-stream" } },
          ),
        );
      }
      assert.ok(text.includes(partialFailurePrompt) || text.includes(settledSparkyPrompt));
      if (settledSparkyFailure === 400 && text.includes(settledSparkyPrompt)) {
        return Promise.resolve(
          Response.json(
            { error: { code: "invalid_request_error", message: providerInvalidArguments } },
            { status: 400 },
          ),
        );
      }
      return Promise.resolve(
        sparkyUnavailable(
          text.includes(settledSparkyPrompt) && typeof settledSparkyFailure === "number"
            ? settledSparkyFailure
            : 503,
        ),
      );
    }
    return fetchOriginal(input, init);
  });
  const connectionTools = new Set([
    "calendar_list_events",
    "gmail_search_threads",
    "count_messages",
    "search_messages",
  ]);
  const assertMessagesResult = (text: string) => {
    const outcome = JSON.parse(text);
    assert.equal(outcome.status, "ok");
    assert.match(outcome.result, /"handle":"synthetic@example\.invalid"/u);
    assert.match(outcome.result, /"text":"Synthetic message body\."/u);
  };
  let bootGeneration = randomUUID();
  type WorkerTurn = Extract<NativeSessionFrame, { type: "turn" }>;
  const sentWarmSettings = new Map<string, WorkerTurn>();
  const sentSharedSettings = new Map<string, Pick<WorkerTurn, "reasoningEffort" | "contextTier">>();
  const claimedJobs = new Set<string>();
  let refuseNextWarmClaim = false;
  const turnsOnClaimedJobs = new Map<string, string>();
  const warmOpening = new AsyncLocalStorage<{
    slot: string;
    chatId: string;
    alternateGithub: Extract<NativeSessionFrame, { type: "open" }>["alternateGithub"];
    alternateExpired: boolean;
  }>();
  let expireNextWarmAlternateAfterDispatch = false;
  const warmOpenings: NonNullable<ReturnType<typeof warmOpening.getStore>>[] = [];
  const warmJobs = new Map<string, NonNullable<ReturnType<typeof warmOpening.getStore>>>();
  const warmWorkspaceJobs = new Map<string, string>();
  const warmSparkyJobs = new Set<string>();
  type JournalStart = Extract<MemberWorkerRequest, { op: "native.start" }>;
  type BoundJournal = Extract<NonNullable<JournalStart["journal"]>, { sessionId: string }>;
  const firstPreparedOpen = Promise.withResolvers<void>();
  const firstPreparedRestore = Promise.withResolvers<void>();
  const sharedPreparedOpen = Promise.withResolvers<void>();
  const sharedPreparedRestore = Promise.withResolvers<void>();
  const journalJobs = new Map<
    string,
    {
      journal: BoundJournal;
      files: Record<"events.jsonl" | "workspace.yaml", Buffer>;
      closed: boolean;
      forkSessionId?: string;
      input?: { frame: WorkerTurn; messageId: string };
    }
  >();
  const journalEvent = (type: string, data: object) =>
    Buffer.from(`${JSON.stringify({ type, id: randomUUID(), data })}\n`);
  let workspaceOpenError: Error | undefined;
  let workspaceOpenAttempts: number | undefined;
  let rejectJournalLimit = false;
  const releaseStreamEntered = Promise.withResolvers<void>();
  let releaseDuringResearch = false;
  let releaseStreamJob: string | undefined;
  const scripts = createProtectedScriptBroker({
    enabled: true,
    onCleanupError: (error) => assert.fail(String(error)),
    control: {
      async exchange(request, assertCurrent, signal, onDispatch) {
        assertCurrent();
        if (request.op === "workspace.open" && disconnectBeforeWorkspaceDispatch) {
          throw new MemberWorkerConnectionLost("Synthetic workspace disconnect.");
        }
        onDispatch?.();
        const base = {
          version: request.version,
          requestId: request.requestId,
          op: request.op,
          ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
          ...("jobId" in request ? { jobId: request.jobId } : {}),
        };
        switch (request.op) {
          case "readiness":
          case "readiness.networkless":
            return { ...base, ready: true };
          case "readiness.native":
            return {
              ...base,
              ready: true,
              bootGeneration,
              memoryAdmission: true,
              warmAdmission: true,
              contextTiers: true,
            };
          case "readiness.nativeJournal":
            assert.equal(request.journalRouting, true);
            return { ...base, ready: true, bootGeneration, journalRouting: true };
          case "native.start": {
            assert.equal(request.expectedBootGeneration, bootGeneration);
            assert.ok(request.journal);
            const journal = request.journal;
            assert.ok("sessionId" in journal);
            const opening = warmOpening.getStore();
            if (opening) {
              warmJobs.set(request.jobId, opening);
              warmWorkspaceJobs.set(request.workspaceId, request.jobId);
            }
            journalJobs.set(request.jobId, {
              journal,
              files: {
                "events.jsonl": Buffer.alloc(0),
                "workspace.yaml": !journal.restore
                  ? Buffer.from("fixture: true\n")
                  : Buffer.alloc(0),
              },
              closed: false,
            });
            return { ...base, accepted: true };
          }
          case "native.claim":
            assert.ok(journalJobs.has(request.jobId));
            if (refuseNextWarmClaim) {
              refuseNextWarmClaim = false;
              return { ...base, claimed: false, refusal: "preempted" };
            }
            claimedJobs.add(request.jobId);
            return { ...base, claimed: true };
          case "native.journal.restore": {
            const job = journalJobs.get(request.jobId);
            assert.ok(job?.journal.restore);
            assert.equal(request.leaseId, job.journal.leaseId);
            const prior = job.files[request.name];
            assert.equal(request.offset, prior.length);
            const bytes = Buffer.concat([prior, request.chunk.data]);
            job.files[request.name] = bytes;
            return { ...base, nextOffset: bytes.length, complete: request.chunk.eof };
          }
          case "native.journal.manifest":
          case "native.journal.read": {
            const job = journalJobs.get(request.jobId);
            assert.ok(job?.input || job?.closed);
            assert.equal(request.leaseId, job.journal.leaseId);
            if (request.op === "native.journal.manifest") {
              const sdkSessionId = job.forkSessionId ?? job.journal.sessionId;
              assert.ok(sdkSessionId);
              return {
                ...base,
                leaseId: job.journal.leaseId,
                sdkSessionId,
                files: Object.entries(job.files).map(([name, content]) => ({
                  name,
                  bytes: content.length,
                  sha256: createHash("sha256").update(content).digest("hex"),
                })),
              };
            }
            const file = job.files[request.name];
            const data = file.subarray(request.offset, request.offset + request.limit);
            return {
              ...base,
              data: data.toString("base64"),
              totalBytes: file.length,
              eof: request.offset + data.length === file.length,
            };
          }
          case "workspace.open":
            if (workspaceOpenError) {
              throw workspaceOpenError;
            }
            if (rejectJournalLimit && !request.priority) {
              return {
                ...base,
                error: "storage-full",
                workspaceOpenDiagnostic: "admission:journal-limit",
                scratchBytes: 615 * 1024 ** 2,
              };
            }
            if (workspaceOpenAttempts !== undefined && !request.priority) {
              return workspaceOpenAttempts++ === 0
                ? {
                    ...base,
                    error: "workspace-open-failed",
                    workspaceOpenDiagnostic: "image-open:errno-5",
                  }
                : { ...base, error: "not-ready" };
            }
            return {
              ...base,
              opened: true,
              ...(request.journalBytes !== undefined && {
                scratchBytes: 256 * 1024 ** 2,
                journalLimitBytes: 210 * 1024 ** 2,
              }),
            };
          case "workspace.status": {
            const journal = journalJobs.get(request.jobId);
            if (journal && !journal.closed) {
              // Only the unclaimed warm spare's liveness check reads an open job.
              assert.ok(!claimedJobs.has(request.jobId));
              return {
                ...base,
                state: "running",
                settled: false,
                executionSettled: false,
                workspaceClosed: false,
                exitCode: null,
                textBytes: 0,
                textTruncated: false,
              };
            }
            return {
              ...base,
              state: "exited",
              settled: true,
              executionSettled: true,
              workspaceClosed: false,
              exitCode: 0,
              textBytes: 0,
              textTruncated: false,
            };
          }
          case "workspace.keepalive": {
            const jobId = warmWorkspaceJobs.get(request.workspaceId);
            return jobId && !claimedJobs.has(jobId) && journalJobs.get(jobId)?.closed === false
              ? { ...base, retained: true }
              : { ...base, error: "workspace-missing" };
          }
          case "network.exchange":
            return {
              ...base,
              channelId: request.channelId,
              networkVersion: request.networkVersion,
              messages: [],
            };
          case "workspace.close":
            if (request.workspaceId === retainedFailureWorkspace) {
              return { ...base, error: "workspace-scratch-retained" };
            }
            warmWorkspaceJobs.delete(request.workspaceId);
            if (stalledSearchOpen?.workspaceId === request.workspaceId) {
              stalledSearchOpen.retired = true;
            }
            if (unsettledPartialWorkspaces.delete(request.workspaceId)) {
              throw new ProtectedError(
                503,
                "script_unavailable",
                "Synthetic worker close refusal.",
              );
            }
            if (scheduledWorkspace && request.workspaceId === scheduledWorkspace) {
              scheduledWorkspaceClosed = true;
            }
            return { ...base, closing: true, settled: true };
          case "native.exchange": {
            if (request.frame?.type === "turn") {
              const wire = JSON.stringify(request);
              const depth = jsonContainerDepth(JSON.parse(wire));
              assert.ok(
                depth <= 16,
                `Native turn request reaches JSON depth ${depth}; the worker allows 16.`,
              );
            }
            const job = journalJobs.get(request.jobId);
            if (
              request.workspaceId === retainedFailureWorkspace &&
              request.frame === null &&
              !job?.closed
            ) {
              throw Object.assign(new Error("Synthetic private disk error detail."), {
                code: "EIO",
              });
            }
            assert.ok(job);
            const received = request.frame;
            if (received === null && nativeWorkerFailureCase === "worker-exit") {
              nativeWorkerFailureCase = undefined;
              return {
                ...base,
                error: "execution-failed",
                admissionTermination: { stage: "early-exit", exitCode: 1 },
              };
            }
            if (received === null && nativeWorkerFailureCase === "admission-frame") {
              nativeWorkerFailureCase = undefined;
              return { ...base, admitted: true, frame: { type: "delta", text: 42 } };
            }
            if (received?.type === "close") {
              job.closed = true;
              return { ...base, admitted: true, frame: null };
            }
            if (received?.type === "historyImport") {
              assert.equal(received.message.role, "assistant");
              job.files["events.jsonl"] = Buffer.concat([
                job.files["events.jsonl"],
                journalEvent("assistant.message", {
                  messageId: received.message.messageId,
                  content: received.text,
                }),
              ]);
              return {
                ...base,
                admitted: true,
                frame: { type: "historyImported", turnId: received.turnId },
              };
            }
            if (received?.type === "historyFork") {
              assert.ok(job.journal.restore);
              if (received.eventId) {
                const rows = job.files["events.jsonl"].toString("utf8").trimEnd().split("\n");
                const cut = rows.findIndex((row) => JSON.parse(row).id === received.eventId);
                assert.ok(cut > 0);
                job.files["events.jsonl"] = Buffer.from(`${rows.slice(0, cut).join("\n")}\n`);
              }
              job.forkSessionId = randomUUID();
              return {
                ...base,
                admitted: true,
                frame: {
                  type: "historyForked",
                  turnId: received.turnId,
                  sdkSessionId: job.forkSessionId,
                },
              };
            }
            let admittedFrame = received;
            if (received?.type === "turn") {
              const lane = received.prompt.includes("Isolated native catalog proof")
                ? "automation"
                : "chat";
              if (!relayValidatedLanes.has(lane)) {
                assert.equal(received.finalAnswerOnly, lane === "automation" ? true : undefined);
                // Swift consumes this field before forwarding the envelope to the relay.
                const { expectedBootGeneration: _bootGeneration, ...relayRequest } = request;
                type OpenFrame = Extract<NativeSessionFrame, { type: "open" }>;
                const github = { kind: "member-oauth", token: "gho_fixture" } as const;
                const turnFields = {
                  reasoningEffort: "medium",
                  reasoningSummary: "concise",
                  streamReasoning: true,
                  recordModelCalls: true,
                  compactAutomation: true,
                  finalAnswerOnly: true,
                  traceWarmSdk: true,
                  contextSize: 100_000,
                  contextTier: "default",
                  imageCount: 1,
                  clientTurnId: received.turnId,
                  commitFirstMessage: true,
                  resumeFirstMessage: true,
                  promptContext: "Fixture context",
                  preloadSkill: "automations",
                  loadedPlugins: [{ plugin: "travel", skill: "award-flights" }],
                  seatsAero: true,
                  displayPrompt: "Fixture prompt",
                  github,
                } satisfies Required<
                  Omit<WorkerTurn, "type" | "turnId" | "model" | "prompt" | "tools">
                >;
                const openFields = {
                  alternateGithub: { kind: "delegated-copilot", token: "github_pat_fixture" },
                  prepareSdk: true,
                  historyOnly: true,
                  githubSearchStartup: "bounded",
                } satisfies Required<
                  Omit<OpenFrame, "type" | "sessionId" | "model" | "github" | "sparky">
                >;
                const { contextTier, resumeFirstMessage, ...firstTurn } = turnFields;
                const open = {
                  type: "open",
                  sessionId: received.turnId,
                  model: "fixture",
                  github,
                  sparky: null,
                } satisfies OpenFrame;
                const frames: NativeSessionFrame[] = [
                  received,
                  {
                    type: "turn",
                    turnId: received.turnId,
                    model: "sparky/fixture",
                    prompt: "Fixture prompt",
                    tools: [],
                    ...firstTurn,
                  },
                  {
                    type: "turn",
                    turnId: received.turnId,
                    model: "fixture",
                    prompt: "Fixture prompt",
                    tools: [],
                    clientTurnId: received.turnId,
                    contextTier,
                    resumeFirstMessage,
                  },
                  {
                    ...open,
                    prepareSdk: openFields.prepareSdk,
                    alternateGithub: openFields.alternateGithub,
                  },
                  { ...open, github: null, historyOnly: openFields.historyOnly },
                  { ...open, githubSearchStartup: openFields.githubSearchStartup },
                ];
                const requests = [];
                for (const frame of frames) {
                  requests.push({ ...relayRequest, frame });
                }
                childProcess.execFileSync(
                  "python3",
                  [
                    "-B",
                    "-c",
                    `import json, sys
from member_worker_relay_protocol import Refused, validate_request

for request in json.load(sys.stdin):
    validate_request(request)
    request["frame"]["unlistedRegressionField"] = True
    try:
        validate_request(request)
    except Refused as error:
        if error.code != "invalid-request":
            raise
    else:
        raise AssertionError("Relay accepted an unlisted frame field")
`,
                  ],
                  {
                    cwd: new URL("../deploy/", import.meta.url),
                    input: JSON.stringify(requests),
                  },
                );
                relayValidatedLanes.add(lane);
              }
              assert.ok(received.clientTurnId);
              if (claimedJobs.has(request.jobId)) {
                turnsOnClaimedJobs.set(received.clientTurnId, request.jobId);
              }
              if (received.prompt.startsWith("Check warm settings:")) {
                sentWarmSettings.set(received.clientTurnId, received);
              }
              assert.ok(!job.input);
              if (job.journal.restore) {
                restoredHistories.push(job.files["events.jsonl"].toString("utf8"));
              }
              const messageId = randomUUID();
              const content = received.displayPrompt ?? received.prompt;
              job.input = { frame: received, messageId };
              if (!received.resumeFirstMessage) {
                job.files["events.jsonl"] = Buffer.concat([
                  job.files["events.jsonl"],
                  journalEvent("user.message", {
                    messageId,
                    content,
                    clientTurnId: received.clientTurnId,
                  }),
                ]);
              }
              if (received.commitFirstMessage) {
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "firstMessageSaved", turnId: received.turnId, messageId },
                };
              }
            } else if (received?.type === "firstMessageCommitted") {
              assert.ok(job.input);
              assert.equal(received.turnId, job.input.frame.turnId);
              assert.equal(received.messageId, job.input.messageId);
              admittedFrame = job.input.frame;
            }
            if (admittedFrame?.type === "turn") {
              job.files["events.jsonl"] = Buffer.concat([
                job.files["events.jsonl"],
                journalEvent("assistant.turn_start", { turnId: admittedFrame.turnId }),
              ]);
            }
            const infer = async (frame: NativeSessionFrame | null) => {
              if (frame?.type === "turn" && nativeWorkerFailureCase === "send-and-retirement") {
                retainedFailureWorkspace = request.workspaceId;
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "delta", turnId: frame.turnId, text: "Synthetic partial answer." },
                };
              }
              if (frame?.type === "turn" && nativeWorkerFailureCase === "complete-guard") {
                nativeWorkerFailureCase = undefined;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "Synthetic answer that must not be published.",
                    continuationReplyEventId: randomUUID(),
                  },
                };
              }
              if (frame?.type === "turn" && nativeWorkerFailureCase === "sparky-cancel") {
                nativeWorkerFailureCase = undefined;
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "sparkyCancel", turnId: frame.turnId, requestId: randomUUID() },
                };
              }
              if (frame?.type === "turn" && nativeWorkerFailureCase === "relay-refusal") {
                nativeWorkerFailureCase = undefined;
                return { ...base, error: "execution-failed" };
              }
              if (!frame && pendingMissingFile?.jobId === request.jobId) {
                const { turnId, phase } = pendingMissingFile;
                pendingMissingFile = undefined;
                return {
                  ...base,
                  admitted: true,
                  frame:
                    phase === "dispatch"
                      ? {
                          type: "tool",
                          turnId,
                          callId: missingFileCallId,
                          name: "file",
                          arguments: { action: "read", id: missingFileId },
                        }
                      : { type: "complete", turnId, text: "The test tools rejected their input." },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === missingFileCallId) {
                assert.equal(frame.text, "Saved file not found. List the files you can access.");
                pendingMissingFile = {
                  jobId: request.jobId,
                  turnId: frame.turnId,
                  phase: "finish",
                };
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: missingFileCallId,
                    name: "file",
                    status: "done",
                  },
                };
              }
              const invalidToolIndex =
                frame?.type === "turn" && frame.prompt === invalidToolPrompt
                  ? 0
                  : frame?.type === "toolResult" && frame.callId.startsWith("invalid-trace-tool-")
                    ? Number(frame.callId.slice("invalid-trace-tool-".length)) + 1
                    : undefined;
              if (
                (frame?.type === "turn" || frame?.type === "toolResult") &&
                invalidToolIndex !== undefined
              ) {
                if (frame?.type === "toolResult") {
                  const previous = invalidToolInputs[invalidToolIndex - 1];
                  if (previous?.name === "file") {
                    if (previous.arguments.action === "update") {
                      assert.match(
                        frame.text,
                        /^No changes were made\. To change the name, use rename\. To change the attachment, use attach or detach\.$/u,
                      );
                    } else if (previous.arguments.filename === "encoding-proof.txt") {
                      const {
                        artifact,
                      }: {
                        artifact: { name: unknown; id: unknown; version: unknown };
                      } = JSON.parse(frame.text);
                      assert.equal(artifact.name, "encoding-proof.txt");
                      assert.ok(typeof artifact.id === "string");
                      assert.ok(typeof artifact.version === "string");
                      encodingProofFile = { id: artifact.id, version: artifact.version };
                    } else if ("unsupportedFixtureField" in previous.arguments) {
                      assert.match(
                        frame.text,
                        /unsupportedFixtureField is not a supported field\./u,
                      );
                      assert.doesNotMatch(frame.text, /synthetic private value/u);
                    } else {
                      assert.match(
                        frame.text,
                        /^Invalid arguments: filename does not match the allowed format\. Nothing was run\./u,
                      );
                    }
                  }
                }
                const next = invalidToolInputs[invalidToolIndex];
                let args: unknown = next?.arguments;
                if (next?.name === "file" && next.arguments.action === "update") {
                  assert.ok(encodingProofFile);
                  args = {
                    ...next.arguments,
                    id: encodingProofFile.id,
                    expectedVersion: encodingProofFile.version,
                  };
                }
                if (!next) {
                  pendingMissingFile = {
                    jobId: request.jobId,
                    turnId: frame.turnId,
                    phase: "dispatch",
                  };
                }
                return {
                  ...base,
                  admitted: true,
                  frame: next
                    ? {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: `invalid-trace-tool-${invalidToolIndex}`,
                        ...next,
                        arguments: args,
                      }
                    : {
                        type: "activity",
                        turnId: frame.turnId,
                        callId: missingFileCallId,
                        name: "file",
                        status: "running",
                      },
                };
              }
              const fallbackTurnId = pendingFallbackRequests.get(request.jobId);
              if (!frame && fallbackTurnId) {
                pendingFallbackRequests.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "sparkyRequest",
                    turnId: fallbackTurnId,
                    requestId: randomUUID(),
                    data: Buffer.from(
                      JSON.stringify({
                        model: model.id,
                        messages: [{ role: "user", content: fallbackPrompt }],
                      }),
                    ).toString("base64"),
                    last: true,
                  },
                };
              }
              if (releaseDuringResearch && frame?.type === "turn" && activeResearchPass) {
                releaseStreamJob = request.jobId;
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "delta", turnId: frame.turnId, text: "Synthetic partial answer." },
                };
              }
              if (frame === null && request.jobId === releaseStreamJob) {
                assert.ok(signal);
                releaseStreamEntered.resolve();
                await new Promise<never>((_, reject) => {
                  signal.addEventListener(
                    "abort",
                    () => reject(new Error("Native exchange closed during maintenance")),
                    { once: true },
                  );
                });
              }
              if (frame?.type === "turn" && frame.prompt === settledSparkyPrompt) {
                assert.equal(frame.model, "sparky/synthetic");
                assert.ok(frame.tools.some(({ name }) => name === "search_messages"));
                settledToolPending.add(request.jobId);
                if (settledSparkyFailure) {
                  return { ...base, admitted: true, frame: null };
                }
                job.files["events.jsonl"] = Buffer.concat([
                  job.files["events.jsonl"],
                  journalEvent("assistant.message", {
                    turnId: frame.turnId,
                    originatingMessageId: job.input?.messageId,
                    content: provisionalSparkyText,
                  }),
                ]);
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "delta", turnId: frame.turnId, text: provisionalSparkyText },
                };
              }
              const queuedCutoffEvent = !frame && cutoffToolEvents.get(request.jobId)?.shift();
              if (queuedCutoffEvent) {
                return { ...base, admitted: true, frame: queuedCutoffEvent };
              }
              if (!frame && settledToolPending.delete(request.jobId)) {
                const turnId = job.input?.frame.turnId;
                assert.ok(turnId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId,
                    callId: "settled-sparky-tool",
                    name: "search_messages",
                    arguments:
                      settledSparkyFailure === "length"
                        ? { day: "today", limit: 1 }
                        : { day: "today" },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "cutoff-repeat-before") {
                assertMessagesResult(frame.text);
                cutoffToolEvents.set(request.jobId, [
                  { type: "compaction", turnId: frame.turnId, status: "done" },
                  {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "cutoff-repeat-after",
                    name: "search_messages",
                    arguments: { day: "today", limit: 1 },
                  },
                ]);
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "compaction", turnId: frame.turnId, status: "running" },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "cutoff-repeat-after") {
                assertMessagesResult(frame.text);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "cutoff-notify",
                    name: "notification_decision",
                    arguments: { notify: true },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "cutoff-repeat-luna") {
                assertMessagesResult(frame.text);
                const events = cutoffToolEvents.get(request.jobId);
                cutoffToolEvents.delete(request.jobId);
                const complete = events?.shift();
                assert.equal(complete?.type, "complete");
                return { ...base, admitted: true, frame: complete };
              }
              if (frame?.type === "toolResult" && frame.callId === "cutoff-notify") {
                assert.equal(JSON.parse(frame.text).notify, true);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "cutoff-post",
                    name: "sessions_send",
                    arguments: {
                      sessionKey: "main",
                      message: `[[GROGU_NOTIFICATION]]\n${cutoffPost}\n[[/GROGU_NOTIFICATION]]`,
                    },
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                (frame.callId === "settled-sparky-tool" || frame.callId === "cutoff-post")
              ) {
                if (frame.callId === "settled-sparky-tool") {
                  settledToolResults++;
                  settledToolJobs.add(request.jobId);
                  assertMessagesResult(frame.text);
                } else {
                  assert.equal(JSON.parse(frame.text).state, "pending-source-commit");
                  stagedCutoffPosts++;
                }
                job.files["events.jsonl"] = Buffer.concat([
                  job.files["events.jsonl"],
                  journalEvent("tool.execution_complete", {
                    turnId: frame.turnId,
                    toolCallId: frame.callId,
                    success: true,
                    result: { content: frame.text },
                  }),
                  journalEvent("assistant.turn_end", { turnId: frame.turnId }),
                ]);
                if (settledSparkyFailure === "length" && frame.callId === "settled-sparky-tool") {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "cutoff-repeat-before",
                      name: "search_messages",
                      arguments: { limit: 1, day: "today" },
                    },
                  };
                }
                if (settledSparkyFailure) {
                  settledOverloadJobs.add(request.jobId);
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "sparkyRequest",
                      turnId: frame.turnId,
                      requestId: randomUUID(),
                      data: Buffer.from(
                        JSON.stringify({
                          model: model.id,
                          messages: [{ role: "user", content: settledSparkyPrompt }],
                        }),
                      ).toString("base64"),
                      last: true,
                    },
                  };
                }
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "continuationReady",
                    turnId: frame.turnId,
                    failure: {
                      reason: "timeout",
                      status: null,
                      timeoutMs: 300_000,
                      sparkyExchangeInFlight: false,
                    },
                  },
                };
              }
              if (frame?.type === "sparkyResponse" && settledOverloadJobs.has(request.jobId)) {
                const outage = settledSparkyFailure === 502 || settledSparkyFailure === 503;
                if (frame.phase === "status") {
                  assert.equal(
                    frame.status,
                    settledSparkyFailure === "length" ? 200 : settledSparkyFailure,
                  );
                } else if (frame.phase === "data" && settledSparkyFailure === 400) {
                  assert.match(
                    Buffer.from(frame.data, "base64").toString(),
                    /invalid_request_error/u,
                  );
                }
                if (frame.phase !== (outage ? "disconnect" : "end")) {
                  return { ...base, admitted: true, frame: null };
                }
                settledOverloadJobs.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "continuationReady",
                    turnId: frame.turnId,
                    ...(settledSparkyFailure !== "length" && {
                      failure:
                        settledSparkyFailure === 400
                          ? {
                              reason: "http_error",
                              status: 400,
                              diagnostic: {
                                name: "Error",
                                code: "invalid_request_error",
                                message: providerInvalidArguments,
                              },
                            }
                          : { reason: "stream_disconnected", status: null },
                    }),
                  },
                };
              }
              if (frame?.type === "continueSettledTurn") {
                const afterTools = settledToolJobs.delete(request.jobId);
                const automationOutage = automationOutageJobs.delete(request.jobId);
                if (!afterTools && !automationOutage) {
                  assert.equal(job.input?.frame.prompt, emptySparkyPrompt);
                }
                if (!frame.selection && (!afterTools || settledSparkyFailure === "length")) {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "requestFailed",
                      turnId: frame.turnId,
                      reason: "no_response",
                      status: null,
                      replaySafe: !afterTools,
                    },
                  };
                }
                assert.equal(
                  frame.selection?.model,
                  simulateAutomationOutage === "after-tool" && settledSparkyFailure === 502
                    ? otherCopilotModel
                    : copilotModel,
                );
                if (afterTools) {
                  assert.match(
                    job.files["events.jsonl"].toString("utf8"),
                    /Synthetic message body/u,
                  );
                }
                if (settledSparkyFailure === "length") {
                  assert.equal(frame.selection?.github?.token, "github_pat_syntheticOwner");
                  assert.equal(frame.selection?.resumeAutomation, true);
                  assert.match(
                    job.files["events.jsonl"].toString("utf8"),
                    /pending-source-commit/u,
                  );
                }
                if (afterTools && failSettledContinuation === "sdk") {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "requestFailed",
                      turnId: frame.turnId,
                      reason: "sdk_error",
                      status: 502,
                      replaySafe: false,
                      sparkyContinuationBlocked: "recovery_failed",
                      diagnostic: {
                        name: "Error",
                        code: "ERR_INVALID_STATE",
                        message: privateContinuationDetail,
                      },
                    },
                  };
                }
                const continuationReplyEventId = randomUUID();
                job.files["events.jsonl"] = Buffer.concat([
                  job.files["events.jsonl"],
                  journalEvent("assistant.turn_start", { turnId: frame.turnId }),
                  Buffer.from(
                    `${JSON.stringify({
                      type: "assistant.message",
                      id: continuationReplyEventId,
                      data: { turnId: frame.turnId, content: finishedByLuna },
                    })}\n`,
                  ),
                  journalEvent("assistant.turn_end", { turnId: frame.turnId }),
                ]);
                const complete = {
                  type: "complete" as const,
                  turnId: frame.turnId,
                  text:
                    afterTools && failSettledContinuation === "journal"
                      ? privateContinuationDetail
                      : finishedByLuna,
                  continuationReplyEventId,
                };
                if (settledSparkyFailure === "length") {
                  cutoffToolEvents.set(request.jobId, [complete]);
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "cutoff-repeat-luna",
                      name: "search_messages",
                      arguments: { day: "today", limit: 1 },
                    },
                  };
                }
                return { ...base, admitted: true, frame: complete };
              }
              if (frame?.type === "sparkyResponse" && automationOutageJobs.has(request.jobId)) {
                const afterOutput = automationOutageJobs.get(request.jobId) === "after-output";
                if (frame.phase === "status") {
                  assert.ok(afterOutput);
                  assert.equal(frame.status, 200);
                }
                if (frame.phase !== (afterOutput ? "end" : "disconnect")) {
                  return { ...base, admitted: true, frame: null };
                }
                if (afterOutput) {
                  automationOutageJobs.delete(request.jobId);
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "complete",
                      turnId: frame.turnId,
                      text: "Sparky started. Sparky recovered.",
                    },
                  };
                }
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "continuationReady",
                    turnId: frame.turnId,
                    failure: { reason: "stream_disconnected", status: null },
                  },
                };
              }
              const outputPending = automationOutputPending.get(request.jobId);
              if (frame === null && outputPending) {
                automationOutputPending.delete(request.jobId);
                return { ...base, admitted: true, frame: automationSparkyRequest(outputPending) };
              }
              if (frame?.type === "sparkyResponse" && emptySparkyJobs.has(request.jobId)) {
                if (frame.phase !== "end") {
                  return { ...base, admitted: true, frame: null };
                }
                emptySparkyJobs.delete(request.jobId);
                if (job.input?.frame.prompt === failedFallbackOpenPrompt) {
                  failFallbackOpen = true;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "requestFailed",
                      turnId: frame.turnId,
                      reason: "no_response",
                      status: null,
                      replaySafe: true,
                    },
                  };
                }
                job.files["events.jsonl"] = Buffer.concat([
                  job.files["events.jsonl"],
                  journalEvent("assistant.turn_end", { turnId: frame.turnId }),
                ]);
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "continuationReady", turnId: frame.turnId },
                };
              }
              if (frame?.type === "open") {
                assert.equal(frame.sessionId, job.journal.sessionId);
                if (stalledSearchOpen && frame.githubSearchStartup) {
                  assert.ok(stalledSearchOpen.retired, "Retire the failed worker before retry.");
                  assert.notEqual(request.workspaceId, stalledSearchOpen.workspaceId);
                  assert.equal(frame.sessionId, stalledSearchOpen.sessionId);
                  stalledSearchOpen = undefined;
                }
                if (
                  frame.githubSearchStartup === "bounded" &&
                  (failSearchStartup || stallSearchStartup)
                ) {
                  const startupFailure: NativeSessionEvent = failSearchStartup
                    ? { type: "githubToolsUnavailable" }
                    : {
                        type: "githubSearchStartupTimeout",
                        phase: "github-catalog",
                        elapsedMs: 8_002,
                      };
                  if (failSearchStartup) {
                    failSearchStartup = false;
                  } else {
                    stallSearchStartup = false;
                  }
                  stalledSearchOpen = {
                    workspaceId: request.workspaceId,
                    sessionId: frame.sessionId,
                    retired: false,
                  };
                  if (retainSearchWorkspace) {
                    retainedFailureWorkspace = request.workspaceId;
                  }
                  return {
                    ...base,
                    admitted: true,
                    frame: startupFailure,
                  };
                }
                if (frame.model === copilotModel && !frame.prepareSdk && failFallbackOpen) {
                  failFallbackOpen = false;
                  throw Object.assign(new TypeError("Synthetic private session detail."), {
                    code: "ERR_INVALID_STATE",
                  });
                }
                if (frame.prepareSdk) {
                  const opening = warmJobs.get(request.jobId);
                  if (opening) {
                    opening.alternateGithub = frame.alternateGithub;
                    if (frame.alternateGithub && expireNextWarmAlternateAfterDispatch) {
                      expireNextWarmAlternateAfterDispatch = false;
                      opening.alternateExpired = true;
                    }
                  }
                  if (frame.sparky?.model === model.id) {
                    warmSparkyJobs.add(request.jobId);
                  }
                  (job.journal.restore ? firstPreparedRestore : firstPreparedOpen).resolve();
                }
                if (
                  frame.github?.kind === "delegated-copilot" &&
                  frame.github.token === "github_pat_syntheticOwner"
                ) {
                  githubToolJobs.add(request.jobId);
                }
                if (frame.github?.token === delegationPat) {
                  delegatedGithubToolJobs.add(request.jobId);
                  if (frame.model === copilotModel && frame.prepareSdk && expectSharedWarm) {
                    (job.journal.restore ? sharedPreparedRestore : sharedPreparedOpen).resolve();
                  }
                }
                if (frame.model === copilotModel) {
                  copilotOpens++;
                }
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "ready",
                    ...(frame.prepareSdk && { prepareSdk: true }),
                    reasoningSummaries: true,
                    streamReasoning: true,
                    contextTiers: true,
                    ...(finalAnswerOnlyAvailable && { finalAnswerOnly: true }),
                    retainedState: true,
                  },
                };
              }
              if (
                frame?.type === "turn" &&
                (frame.model === copilotModel ||
                  frame.model === otherCopilotModel ||
                  frame.prompt.startsWith("Check warm settings: sparky"))
              ) {
                if (frame.model === `sparky/${model.id}`) {
                  assert.ok(
                    warmSparkyJobs.has(request.jobId),
                    "Sparky relay must be ready before Send.",
                  );
                }
                if (onCopilotTurn) {
                  assert.ok(delegatedGithubToolJobs.has(request.jobId));
                  assert.equal(githubToolJobs.has(request.jobId), false);
                }
                if (frame.clientTurnId && delegatedGithubToolJobs.has(request.jobId)) {
                  sentSharedSettings.set(frame.clientTurnId, {
                    reasoningEffort: frame.reasoningEffort,
                    contextTier: frame.contextTier,
                  });
                }
                copilotTurns++;
                if (frame.prompt.includes(sdkTimeoutPrompt)) {
                  sdkTimeoutTurns.set(request.jobId, frame.turnId);
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "activity",
                      turnId: frame.turnId,
                      callId: "sdk-timeout-search",
                      name: "web_search",
                      status: "done",
                    },
                  };
                }
                await onCopilotTurn?.();
                onCopilotTurn = undefined;
                if (frame.prompt.includes(missingToolsPrompt)) {
                  assert.ok(frame.tools.some(({ name }) => name === "automations_propose"));
                }
                copilotPending.set(request.jobId, {
                  id: frame.turnId,
                  reasoning: frame.reasoningSummary === "concise",
                  secondCall: frame.prompt.includes(twoCallPrompt),
                  ...(frame.prompt.includes(partialFailurePrompt) && { partial: "send" }),
                  ...(frame.prompt.includes(browserDiscoveryPrompt) && {
                    browserDiscoveryFailed: true,
                  }),
                  ...(frame.prompt.includes(missingToolsPrompt) && {
                    exposedTools: [
                      ...nativeBaseToolNames(frame.model),
                      ...frame.tools.map(({ name }) => name),
                    ]
                      .filter((name) => name !== "view" && name !== "automations_propose")
                      .map((name) => ({ name, deferLoading: name === "research_topics" })),
                  }),
                });
                return {
                  ...base,
                  admitted: true,
                  frame: frame.traceWarmSdk
                    ? {
                        type: "sdkTiming",
                        turnId: frame.turnId,
                        report: frame.prompt.includes("Check warm settings: traced Main.")
                          ? { status: "boundaries", sendMs: 0, sdkSendMs: 2, spans: [] }
                          : {
                              status: "recorded",
                              sendMs: 40,
                              sdkSendStartMs: 42,
                              spans: [
                                {
                                  phase: "session.timing.model_http_to_response_headers",
                                  startMs: 45,
                                  durationMs: 60,
                                  stage: "send",
                                },
                              ],
                            },
                      }
                    : {
                        type: "usage",
                        turnId: frame.turnId,
                        inputTokens: 100,
                        cacheReadTokens: 30,
                        outputTokens: 10,
                      },
                };
              }
              const timeoutTurnId = sdkTimeoutTurns.get(request.jobId);
              if (frame === null && timeoutTurnId) {
                sdkTimeoutTurns.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "requestFailed",
                    turnId: timeoutTurnId,
                    reason: "timeout",
                    status: null,
                    timeoutMs: 60_000,
                    replaySafe: false,
                    diagnostic: {
                      name: "Error",
                      code: "ERR_INVALID_STATE",
                      message: sdkTimeoutDetail,
                    },
                  },
                };
              }
              const copilotTurn = copilotPending.get(request.jobId);
              if (copilotTurn && frame === null) {
                if (copilotTurn.partial === "send") {
                  copilotTurn.partial = "fail";
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "delta",
                      turnId: copilotTurn.id,
                      text: "Synthetic partial response.",
                    },
                  };
                }
                if (copilotTurn.partial === "fail") {
                  copilotPending.delete(request.jobId);
                  unsettledPartialWorkspaces.add(request.workspaceId);
                  if (disconnectAfterPartialOutput) {
                    throw new MemberWorkerConnectionLost("Synthetic private transport detail.");
                  }
                  throw new Error("Synthetic private transport detail.");
                }
                if (copilotTurn.secondCall) {
                  copilotTurn.secondCall = false;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "usage",
                      turnId: copilotTurn.id,
                      inputTokens: 120,
                      cacheReadTokens: 110,
                      outputTokens: 5,
                    },
                  };
                }
                if (copilotTurn.reasoning) {
                  copilotTurn.reasoning = false;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "reasoning",
                      turnId: copilotTurn.id,
                      text: "Checking the answer.",
                    },
                  };
                }
                copilotPending.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: copilotTurn.id,
                    text: "Synthetic Copilot reply.",
                    ...(copilotTurn.browserDiscoveryFailed && { browserPreparationFailure }),
                    ...(copilotTurn.exposedTools && {
                      sdkToolExposure: [{ phase: "dispatch", tools: copilotTurn.exposedTools }],
                    }),
                  },
                };
              }
              if (frame?.type === "turn") {
                const inventoryRole = ["owner", "member"].find((role) =>
                  frame.prompt.includes(`Synthetic ${role} tool inventory.`),
                );
                if (inventoryRole) {
                  toolInventory.set(inventoryRole, [
                    ...nativeBaseToolNames(frame.model),
                    ...frame.tools.map(({ name }) => name),
                  ]);
                  return {
                    ...base,
                    admitted: true,
                    frame: { type: "complete", turnId: frame.turnId, text: "Inventory recorded." },
                  };
                }
                if (scheduledModelIds) {
                  const proposal = frame.tools.find(({ name }) => name === "automations_propose");
                  assert.partialDeepStrictEqual(proposal?.parameters, {
                    properties: {
                      create: {
                        properties: {
                          model: { enum: scheduledModelIds },
                        },
                      },
                    },
                  });
                  proposalToolLists.push(JSON.stringify(frame.tools));
                }
                const setup = [
                  editSavedSetup,
                  reviseSetup,
                  "Compare ordinary tools.",
                  "Compare authoring tools.",
                ].find((text) => frame.prompt.includes(text));
                if (setup) {
                  assert.equal(frame.seatsAero, true);
                  assert.equal(
                    frame.preloadSkill,
                    setup === "Compare authoring tools." ? "automations" : undefined,
                  );
                  setupFrames.set(setup, {
                    prefix: frame.promptContext ?? "",
                    tools: frame.tools.map(({ name }) => name).toSorted(),
                  });
                  if (setup === "Compare authoring tools.") {
                    setupProposalJob = request.jobId;
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: "setup-edit-invalid",
                        name: "automations_propose",
                        arguments: {
                          edit: {
                            automationId: randomUUID(),
                            model: "synthetic-private-model-value",
                          },
                        },
                      },
                    };
                  }
                  if (setup === reviseSetup) {
                    assert.ok(setupProposalJob);
                    assert.notEqual(request.jobId, setupProposalJob);
                    assert.ok(frame.promptContext);
                    const proposal = JSON.parse(frame.promptContext.split("\n").at(-1)!);
                    assert.equal(proposal.kind, "create");
                    assert.equal(proposal.draft.instructions, setupDraft.instructions);
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: "setup-proposal",
                        name: "automations_propose",
                        arguments: {
                          create: {
                            ...proposal.draft,
                            model: proposal.draft.model.id,
                            schedule: { ...proposal.draft.schedule, expr: "0 9 * * *" },
                          },
                        },
                      },
                    };
                  }
                  if (setup === editSavedSetup) {
                    assert.ok(savedSetup);
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "tool",
                        turnId: frame.turnId,
                        callId: "setup-read",
                        name: "automations_read",
                        arguments: { automationId: savedSetup.id },
                      },
                    };
                  }
                  return {
                    ...base,
                    admitted: true,
                    frame: { type: "complete", turnId: frame.turnId, text: "Compared tools." },
                  };
                }
                if (frame.prompt === fallbackPrompt) {
                  assert.ok(frame.recordModelCalls);
                  pendingFallbackRequests.set(request.jobId, frame.turnId);
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "modelCall",
                      turnId: frame.turnId,
                      call: {
                        outcome: "failed",
                        endAtMs: Date.now(),
                        failureKind: "transport",
                      },
                    },
                  };
                }
                if (
                  frame.prompt === partialFailurePrompt ||
                  frame.prompt === emptySparkyPrompt ||
                  frame.prompt === failedFallbackOpenPrompt
                ) {
                  if (
                    frame.prompt === emptySparkyPrompt ||
                    frame.prompt === failedFallbackOpenPrompt
                  ) {
                    emptySparkyJobs.add(request.jobId);
                  }
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "sparkyRequest",
                      turnId: frame.turnId,
                      requestId: randomUUID(),
                      data: Buffer.from(
                        JSON.stringify({
                          model: model.id,
                          messages: [{ role: "user", content: frame.prompt }],
                        }),
                      ).toString("base64"),
                      last: true,
                    },
                  };
                }
                if (
                  simulateAutomationOutage &&
                  frame.prompt.includes("Request the synthetic Messages read.")
                ) {
                  if (simulateAutomationOutage === "after-tool") {
                    settledToolPending.add(request.jobId);
                    if (settledSparkyFailure === "length") {
                      return {
                        ...base,
                        admitted: true,
                        frame: {
                          type: "narration",
                          turnId: frame.turnId,
                          text: "Checking the saved messages.",
                        },
                      };
                    }
                    return { ...base, admitted: true, frame: null };
                  }
                  automationOutageJobs.set(
                    request.jobId,
                    simulateAutomationOutage === "after-output" ? "after-output" : "first-request",
                  );
                  if (simulateAutomationOutage === "after-output") {
                    automationOutputPending.set(request.jobId, frame.turnId);
                    return {
                      ...base,
                      admitted: true,
                      frame: { type: "delta", turnId: frame.turnId, text: "Sparky started. " },
                    };
                  }
                  return {
                    ...base,
                    admitted: true,
                    frame: automationSparkyRequest(frame.turnId),
                  };
                }
                const memberTurn = frame.prompt.includes("Synthetic member question.");
                const isolatedTurn = frame.prompt.includes("Isolated native catalog proof");
                const hasAdminSql = frame.tools.some(({ name }) => name === "admin_telemetry_sql");
                if (frame.prompt.includes("Probe the member telemetry catalog.")) {
                  assert.equal(hasAdminSql, false);
                  return {
                    ...base,
                    admitted: true,
                    frame: { type: "complete", turnId: frame.turnId, text: "No telemetry tool." },
                  };
                }
                if (frame.prompt.includes("Query telemetry as a granted member.")) {
                  assert.ok(hasAdminSql);
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "member-telemetry-query",
                      name: "admin_telemetry_sql",
                      arguments: {
                        sql: "SELECT trace_id FROM traces WHERE trace_id = 'synthetic-other-member'",
                      },
                    },
                  };
                }
                if (frame.prompt.includes("Check the synthetic test grant.")) {
                  assert.equal(hasAdminSql, false, "An owner test grant is not owner authority.");
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "complete",
                      turnId: frame.turnId,
                      text: "Synthetic test grant reply.",
                    },
                  };
                }
                if (memberTurn || isolatedTurn || activeResearchPass) {
                  assert.equal(
                    hasAdminSql,
                    false,
                    "Background and member turns cannot read telemetry.",
                  );
                }
                const longAdminRead = frame.prompt.includes(
                  "Start the synthetic long telemetry query.",
                );
                if (longAdminRead || frame.prompt.includes("Read synthetic system telemetry.")) {
                  assert.ok(hasAdminSql, "An ordinary owner chat can read telemetry.");
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: longAdminRead ? "native-admin-long-sql" : "native-admin-sql",
                      name: "admin_telemetry_sql",
                      arguments: {
                        sql: longAdminRead
                          ? "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n) SELECT max(i) FROM n"
                          : "SELECT name FROM sqlite_schema WHERE name IN ('traces','spans','events') ORDER BY name",
                      },
                    },
                  };
                }
                const lane = isolatedTurn ? "isolated" : memberTurn ? "guest" : "owner";
                if (!parityLanes.has(lane)) {
                  assert.equal(
                    frame.seatsAero,
                    true,
                    `Shared Travel connection is missing for ${lane}`,
                  );
                  assert.equal(
                    frame.tools.some(({ name }) => name === "research_topics"),
                    !isolatedTurn,
                    `${lane} topic tooling`,
                  );
                  parityLanes.add(lane);
                }
                if (isolatedTurn) {
                  assert.ok(
                    githubToolJobs.has(request.jobId),
                    "Isolated runs retain GitHub tools.",
                  );
                }
                if (memberTurn) {
                  assert.equal(delegatedGithubToolJobs.has(request.jobId), expectDelegatedGithub);
                  assert.equal(githubToolJobs.has(request.jobId), false);
                }
                assert.ok(frame.tools.some(({ name }) => name === "file"));
                assert.doesNotMatch(frame.prompt, /Travel dashboard: Plan a trip/u);
                assert.ok(!frame.tools.some(({ name }) => name === "skills_read"));
                if (frame.prompt.includes(bookingConfirmation)) {
                  assert.ok(hasAdminSql, "The owner's interactive Main receives the admin tool.");
                  const research = frame.tools.find(({ name }) => name === "research_topics");
                  assert.ok(research);
                  assert.match(
                    research.description,
                    /member says they already booked[^.]+lookup[^.]+matching active topic/u,
                  );
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "booking-lookup",
                      name: "research_topics",
                      arguments: {
                        action: "lookup",
                        queries: ["synthetic workshop"],
                        status: "active",
                      },
                    },
                  };
                }
                if (frame.prompt.includes("Add a research topic in this side chat.")) {
                  assert.ok(hasAdminSql, "An ordinary owner side chat can read telemetry.");
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "native-research-topic",
                      name: "research_topics",
                      arguments: {
                        action: "add",
                        id: "native-research",
                        title: "Synthetic workshop seat watch",
                        completionRule: "The member confirms they booked the synthetic workshop.",
                      },
                    },
                  };
                }
                if (frame.prompt.includes("Record a check in this side chat.")) {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "managed-research-check-target",
                      name: "research_topics",
                      arguments: { action: "lookup", id: "native-research" },
                    },
                  };
                }
                if (activeResearchPass) {
                  assert.ok(frame.tools.some(({ name }) => name === "research_topics"));
                  sawManagedResearchTurn = true;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "managed-research-due",
                      name: "research_topics",
                      arguments: { action: "due", limit: 3 },
                    },
                  };
                }
                assert.deepEqual(
                  frame.tools
                    .map(({ name }) => name)
                    .filter((name) => connectionTools.has(name))
                    .toSorted(),
                  memberTurn || isolatedTurn
                    ? []
                    : ["calendar_list_events", "count_messages", "search_messages"],
                );
                if (memberTurn || isolatedTurn) {
                  sawIsolatedTurn ||= isolatedTurn;
                  if (isolatedTurn && failIsolatedAfterSend) {
                    throw new MemberWorkerConnectionLost("Synthetic failure after model dispatch.");
                  }
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "complete",
                      turnId: frame.turnId,
                      text: memberTurn ? "Synthetic member reply." : "Synthetic isolated reply.",
                    },
                  };
                }
                if (scheduleMessagesRead) {
                  assert.equal(
                    frame.finalAnswerOnly,
                    undefined,
                    "Older guests do not accept the flag.",
                  );
                  const researchTool = frame.tools.find(({ name }) => name === "research_topics");
                  assert.ok(researchTool);
                  const { parameters } = researchTool;
                  assert.ok("properties" in parameters);
                  const { properties } = parameters;
                  assert.partialDeepStrictEqual(properties, {
                    checks: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["id"],
                        properties: {
                          id: { type: "string" },
                          expectedRevision: { type: "integer" },
                          observation: { type: "string", maxLength: 2000 },
                        },
                      },
                    },
                  });
                  const observation = (
                    properties as { checks: { items: { properties: { observation: unknown } } } }
                  ).checks.items.properties.observation;
                  assert.ok(observation && typeof observation === "object");
                  assert.ok(
                    "description" in observation && typeof observation.description === "string",
                  );
                  assert.match(observation.description, /Maximum 1200 UTF-8 bytes/u);
                  scheduledWorkspace = request.workspaceId;
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "scheduled-private-request",
                      name: "search_messages",
                      arguments: { day: "today" },
                    },
                  };
                }
                prompts.push(frame.prompt);
                promptContexts.push(frame.promptContext);
                assert.ok(
                  !frame.tools.some(({ name }) => name === "web_search" || name === "exec"),
                );
                pending.set(request.jobId, {
                  turnId: frame.turnId,
                  step: 0,
                  reasoning: frame.streamReasoning,
                });
                if (prompts.length === 1) {
                  return {
                    ...base,
                    admitted: true,
                    frame: {
                      type: "tool",
                      turnId: frame.turnId,
                      callId: "interactive-private-request",
                      name: "search_messages",
                      arguments: { day: "today" },
                    },
                  };
                }
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: "synthetic-search",
                    name: "web_search",
                    status: "running",
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                (frame.callId === "setup-edit-invalid" ||
                  frame.callId === "setup-create-invalid" ||
                  frame.callId === "setup-cron-invalid")
              ) {
                if (frame.callId === "setup-cron-invalid") {
                  assert.partialDeepStrictEqual(JSON.parse(frame.text), {
                    status: "invalid",
                    writeApplied: false,
                    errors: [{ field: "schedule.expr", code: "invalid_value" }],
                  });
                  setupRetryCallId = "setup-proposal";
                } else {
                  const edit = frame.callId === "setup-edit-invalid";
                  assert.deepEqual(JSON.parse(frame.text), {
                    status: "invalid",
                    code: "invalid_arguments",
                    message: edit
                      ? "edit.model: use a model object for edit."
                      : "create.howToCheck: this field is required for create.",
                  });
                  setupRetryCallId = edit ? "setup-create-invalid" : "setup-cron-invalid";
                }
                setupRetryTurnId = frame.turnId;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: frame.callId,
                    name: "automations_propose",
                    status: "done",
                  },
                };
              }
              if (frame === null && setupProposalJob === request.jobId && setupRetryTurnId) {
                const turnId = setupRetryTurnId;
                setupRetryTurnId = undefined;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId,
                    callId: setupRetryCallId,
                    name: "automations_propose",
                    arguments: {
                      create:
                        setupRetryCallId === "setup-cron-invalid"
                          ? {
                              ...setupDraft,
                              schedule: { ...setupDraft.schedule, expr: invalidCron },
                            }
                          : setupRetryCallId === "setup-proposal"
                            ? setupDraft
                            : {
                                name: setupDraft.name,
                                instructions: setupDraft.instructions,
                                whenToNotify: setupDraft.whenToNotify,
                                schedule: setupDraft.schedule,
                              },
                    },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "setup-read") {
                assert.ok(savedSetup);
                assert.match(frame.text, /"status":"found"/u);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "setup-proposal",
                    name: "automations_propose",
                    arguments: {
                      edit: {
                        automationId: savedSetup.id,
                        name: "Morning release check",
                        howToCheck: savedSetup.howToCheck,
                      },
                    },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "setup-proposal") {
                assert.match(frame.text, /"status":"proposed","writeApplied":false/u);
                return {
                  ...base,
                  admitted: true,
                  frame: { type: "complete", turnId: frame.turnId, text: "Ready for review." },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "native-admin-sql") {
                assert.deepEqual(JSON.parse(frame.text).rows, [["events"], ["spans"], ["traces"]]);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "Synthetic system telemetry was read.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "member-telemetry-query") {
                assert.deepEqual(
                  JSON.parse(frame.text).rows,
                  [["synthetic-other-member"]],
                  frame.text,
                );
                assert.ok(revokeMemberTelemetry);
                await revokeMemberTelemetry();
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "member-telemetry-after-revocation",
                    name: "admin_telemetry_sql",
                    arguments: { sql: "SELECT 'this result must not be disclosed'" },
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                frame.callId === "member-telemetry-after-revocation"
              ) {
                assert.deepEqual(JSON.parse(frame.text), {
                  error: "System telemetry access was turned off.",
                });
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "The next query was refused.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "native-admin-long-sql") {
                assert.fail("A revoked owner session cannot receive a telemetry tool result.");
              }
              if (frame?.type === "toolResult" && frame.callId === "booking-lookup") {
                const { topics } = JSON.parse(frame.text);
                const matches = topics.filter(
                  ({ title }: { title: string }) =>
                    title === "Synthetic workshop seat watch updated",
                );
                assert.equal(matches.length, 1);
                assert.equal(matches[0].id, "native-research");
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "booking-get",
                    name: "research_topics",
                    arguments: { action: "lookup", id: matches[0].id },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "booking-get") {
                const { id, revision, completionRule } = JSON.parse(frame.text);
                assert.match(completionRule, /member confirms they booked/u);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "booking-complete",
                    name: "research_topics",
                    arguments: {
                      action: "complete",
                      completions: [
                        { id, expectedRevision: revision, reason: bookingConfirmation },
                      ],
                    },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "booking-complete") {
                assert.deepEqual(JSON.parse(frame.text), {
                  topics: [{ id: "native-research", deleted: true }],
                });
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "The workshop is booked and the seat watch has stopped.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "native-research-topic") {
                const { id, revision } = JSON.parse(frame.text);
                assert.equal(id, "native-research");
                assert.equal(typeof revision, "number");
                firstBatchTopic = { id, revision };
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "native-research-batch-topic",
                    name: "research_topics",
                    arguments: {
                      action: "add",
                      id: "native-research-batch",
                      title: "Synthetic second topic",
                    },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "native-research-batch-topic") {
                const { id, revision, expiresAtMs } = JSON.parse(frame.text);
                assert.equal(id, "native-research-batch");
                assert.equal(typeof revision, "number");
                assert.equal(typeof expiresAtMs, "number");
                assert.ok(firstBatchTopic);
                secondBatchExpiry = expiresAtMs;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "native-research-batch-update",
                    name: "research_topics",
                    arguments: {
                      action: "update",
                      updates: [
                        {
                          id: firstBatchTopic.id,
                          expectedRevision: firstBatchTopic.revision,
                          changes: { title: "Synthetic workshop seat watch updated" },
                        },
                        {
                          id,
                          expectedRevision: revision,
                          changes: {
                            title: "Synthetic second topic updated",
                            newInformation: false,
                          },
                        },
                      ],
                    },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "native-research-batch-update") {
                assert.match(frame.text, /^\{"topics":/u);
                const { topics } = JSON.parse(frame.text);
                assert.equal(topics.length, 2);
                assert.equal(topics[0].title, "Synthetic workshop seat watch updated");
                assert.equal(topics[1].title, "Synthetic second topic updated");
                assert.equal(topics[1].expiresAtMs, secondBatchExpiry);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "Added the research topic.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "managed-research-due") {
                const { topics } = JSON.parse(frame.text);
                assert.ok(Array.isArray(topics));
                managedResearchDueCount = topics.length;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "managed-research-check-target",
                    name: "research_topics",
                    arguments: { action: "lookup", id: "native-research" },
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                frame.callId === "managed-research-check-target"
              ) {
                const { id, revision } = JSON.parse(frame.text);
                assert.equal(id, "native-research");
                assert.equal(typeof revision, "number");
                managedResearchCheck = {
                  id,
                  expectedRevision: revision,
                  observation: "The public source has no new finding.",
                };
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "managed-research-check-without-operation-id",
                    name: "research_topics",
                    arguments: { action: "record_check", checks: [managedResearchCheck] },
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                frame.callId === "managed-research-check-without-operation-id"
              ) {
                assert.match(frame.text, /"id":"native-research"/u);
                assert.doesNotMatch(frame.text, /"replayed":true/u);
                assert.ok(managedResearchCheck);
                const { observation, expectedRevision, id } = managedResearchCheck;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "managed-research-check-retry",
                    name: "research_topics",
                    arguments: {
                      action: "record_check",
                      observation,
                      expectedRevision,
                      id,
                    },
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "managed-research-check-retry") {
                assert.match(frame.text, /"replayed":true/u);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: frame.turnId,
                    text: "Synthetic research reply.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "scheduled-private-request") {
                assertMessagesResult(frame.text);
                scheduledMessagesRead = true;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "scheduled-research-invalid-check",
                    name: "research_topics",
                    arguments: {
                      action: "record_check",
                      checks: [
                        {
                          id: "synthetic-topic",
                          expectedRevision: 1,
                          observation: "🔎".repeat(2_001),
                          reason: "Synthetic value that should not be echoed.",
                          syntheticPrivateKey: "Synthetic private value.",
                        },
                      ],
                    },
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                frame.callId === "scheduled-research-invalid-check"
              ) {
                assert.match(
                  frame.text,
                  /checks\.0\.observation was 8004 UTF-8 bytes; shorten it to at most 1200 UTF-8 bytes and retry/u,
                );
                assert.doesNotMatch(frame.text, /🔎/u);
                assert.match(frame.text, /Unknown: checks\.0\.reason, 1 unexpected field/u);
                assert.doesNotMatch(
                  frame.text,
                  /syntheticPrivateKey|Synthetic (?:private )?value/u,
                );
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "scheduled-research-long-notes",
                    name: "research_topics",
                    arguments: {
                      action: "update",
                      updates: [
                        {
                          id: "synthetic-topic",
                          expectedRevision: 1,
                          changes: { notes: "🔎".repeat(2_001) },
                        },
                      ],
                    },
                  },
                };
              }
              if (
                frame?.type === "toolResult" &&
                frame.callId === "scheduled-research-long-notes"
              ) {
                assert.match(
                  frame.text,
                  /updates\.0\.changes\.notes is 2,001 characters; limit 2,000/u,
                );
                assert.match(frame.text, /move details and history to brief/u);
                assert.doesNotMatch(frame.text, /🔎|synthetic-topic/u);
                scheduledResearchTurn = frame.turnId;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: frame.callId,
                    name: "research_topics",
                    status: "done",
                  },
                };
              }
              if (frame === null && scheduledResearchTurn && scheduleMessagesRead) {
                const turnId = scheduledResearchTurn;
                scheduledResearchTurn = undefined;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId,
                    text: "Synthetic scheduled reply.",
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "interactive-private-request") {
                assertMessagesResult(frame.text);
                interactiveMessagesRead = true;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "tool",
                    turnId: frame.turnId,
                    callId: "interactive-calendar-request",
                    name: "calendar_list_events",
                    arguments: {},
                  },
                };
              }
              if (frame?.type === "toolResult" && frame.callId === "interactive-calendar-request") {
                const outcome = JSON.parse(frame.text);
                assert.equal(outcome.status, "ok");
                assert.match(outcome.result, /Synthetic dentist visit/u);
                assert.match(outcome.result, /Synthetic family/u);
                assert.doesNotMatch(outcome.result, /synthetic-native-calendar/u);
                interactiveCalendarRead = true;
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "activity",
                    turnId: frame.turnId,
                    callId: "synthetic-search",
                    name: "web_search",
                    status: "running",
                  },
                };
              }
              assert.ok(!frame || frame.type !== "toolResult", "Unexpected tool result.");
              const turn = pending.get(request.jobId);
              if (turn && frame === null) {
                if (turn.step === 1 && !turn.reasoning) {
                  turn.step++;
                }
                if (prompts.length === 1 && turn.step === 4 && !turn.sentNote) {
                  turn.sentNote = true;
                  return {
                    ...base,
                    admitted: true,
                    frame: { type: "delta", turnId: turn.turnId, text: "Checking the source." },
                  };
                }
                if (prompts.length === 1 && turn.step === 4 && turn.sentNote === true) {
                  turn.sentNote = "moved";
                  return {
                    ...base,
                    admitted: true,
                    frame: { type: "narration", turnId: turn.turnId, text: "Checking the source." },
                  };
                }
                const step = turn.step++;
                switch (step) {
                  case 0:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-search",
                        name: "web_search",
                        status: "done",
                      },
                    };
                  case 1:
                    return {
                      ...base,
                      admitted: true,
                      frame: { type: "reasoning", turnId: turn.turnId, text: " A \u{1F9EA} " },
                    };
                  case 2:
                  case 3:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-browser",
                        name: "browser_click",
                        ...(step === 2
                          ? { status: "running", target: "  Log in\nbutton  " }
                          : {
                              status: "failed",
                              browserFailure: {
                                stage: "click",
                                error: "navigation-timeout",
                                pageState: "navigated",
                                timeoutMs: 5000,
                                origin: "https://example.com",
                              },
                            }),
                      },
                    };
                  case 4:
                  case 5:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-fetch",
                        name: "web_fetch",
                        ...(step === 4
                          ? { status: "running", target: "https://example.test" }
                          : { status: "failed", httpStatus: 403 }),
                      },
                    };
                  case 6:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-view",
                        name: "view",
                        status: "failed",
                        toolFailure: { errorClass: "other", reason: "path_not_found" },
                      },
                    };
                  case 7:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "activity",
                        turnId: turn.turnId,
                        callId: "synthetic-fetch-refused",
                        name: "web_fetch",
                        status: "failed",
                        toolFailure: { errorClass: "other", reason: "exception" },
                        nativeFetchFailureCode: "connection",
                      },
                    };
                  case 8:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "delta",
                        turnId: turn.turnId,
                        text: `Synthetic native reply.${prompts.length === 2 ? "x".repeat(84 * 1024) : ""}`,
                        sdkFirstTextMs: 140,
                      },
                    };
                  case 9:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "usage",
                        turnId: turn.turnId,
                        transport: "http",
                        ...(prompts.length > 1 && {
                          cacheReadTokens: prompts.length === 2 ? 0 : 512,
                        }),
                        websocketFallbackStartedThisCall: true,
                        websocketFallbackAfterMs: 2810,
                      },
                    };
                  case 10:
                    if (prompts.length === 3) {
                      return {
                        ...base,
                        admitted: true,
                        frame: { type: "usage", turnId: turn.turnId },
                      };
                    }
                    break;
                  case 11:
                  case 12:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "compaction",
                        turnId: turn.turnId,
                        status: step === 11 ? "running" : "done",
                      },
                    };
                  case 13:
                    return {
                      ...base,
                      admitted: true,
                      frame: { type: "delta", turnId: turn.turnId, text: " Reply resumed." },
                    };
                  case 14:
                    return {
                      ...base,
                      admitted: true,
                      frame: {
                        type: "sdkCompaction",
                        turnId: turn.turnId,
                        sequence: 1,
                        atMs: Date.now(),
                        execution: "background",
                        outcome: "running",
                        counts: { context_tokens: 1234 },
                      },
                    };
                }
                pending.delete(request.jobId);
                return {
                  ...base,
                  admitted: true,
                  frame: {
                    type: "complete",
                    turnId: turn.turnId,
                    text: `Synthetic native reply.${prompts.length === 2 ? "x".repeat(84 * 1024) : prompts.length === 3 ? " Reply resumed." : ""}`,
                  },
                };
              }
              return { ...base, admitted: true, frame: null };
            };
            const result = await infer(admittedFrame);
            const event = "frame" in result ? result.frame : null;
            if (
              event?.type === "activity" &&
              ((event.status === "running" && event.callId === "synthetic-browser") ||
                (event.status !== "running" && event.callId === "synthetic-search"))
            ) {
              job.files["events.jsonl"] = Buffer.concat([
                job.files["events.jsonl"],
                journalEvent("tool.execution_start", {
                  turnId: event.turnId,
                  toolCallId: event.callId,
                }),
              ]);
            } else if (
              (event?.type === "complete" && !("continuationReplyEventId" in event)) ||
              event?.type === "reasoning" ||
              event?.type === "narration"
            ) {
              assert.ok(job.input);
              job.files["events.jsonl"] = Buffer.concat([
                job.files["events.jsonl"],
                event.type === "reasoning"
                  ? journalEvent("assistant.reasoning", {
                      turnId: event.turnId,
                      content: event.text,
                    })
                  : event.type === "narration"
                    ? journalEvent("assistant.message", {
                        turnId: event.turnId,
                        content: event.text,
                        ...(job.input.frame.commitFirstMessage || job.input.frame.resumeFirstMessage
                          ? {}
                          : { originatingMessageId: job.input.messageId }),
                        toolRequests: (settledSparkyFailure === "length"
                          ? ["settled-sparky-tool"]
                          : ["synthetic-fetch", "synthetic-view", "synthetic-fetch-refused"]
                        ).map((toolCallId) => ({ toolCallId })),
                      })
                    : Buffer.concat([
                        journalEvent("assistant.message", {
                          turnId: event.turnId,
                          content: event.text,
                          ...(job.input.frame.commitFirstMessage ||
                          job.input.frame.resumeFirstMessage
                            ? {}
                            : { originatingMessageId: job.input.messageId }),
                        }),
                        journalEvent("assistant.turn_end", { turnId: event.turnId }),
                      ]),
              ]);
            }
            return result;
          }
          default:
            assert.fail(`Unexpected synthetic worker request: ${request.op}`);
        }
      },
    },
  });
  cleanup.defer(() => scripts.shutdown());
  await scripts.start();
  const runtimeSettings = {
    stateDir,
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer: "https://synthetic.cloudflareaccess.com",
    accessAudience: "a".repeat(64),
    allowedSubjects: [],
    ownerCopilotDelegationCredentialFile: path.join(stateDir, "copilot-requests-pat"),
    storageLimits: {
      globalBytes: 64 * 1024 * 1024,
      userBytes: 32 * 1024 * 1024,
      freeFloorBytes: 1,
    },
  };
  assert.doesNotThrow(() => parseRuntimeSettings(runtimeSettings));
  assert.throws(
    () => parseRuntimeSettings({ ...runtimeSettings, nativeDispatcher: false }),
    /Remove nativeDispatcher/u,
  );
  assert.throws(() => parseRuntimeSettings({ ...runtimeSettings, nativeDispatcher: "false" }));
  const sharedRuntime = createProtectedSharedTurnRuntime({ config, workspaceDir, agentDir }, [
    model,
    { provider: "github-copilot" },
  ]);
  await sharedRuntime.warm("protected");
  let sharedNativeTurns = 0;
  const memberMemory = createProtectedMemberMemory();
  cleanup.defer(() => memberMemory.close());
  const profileFiles = await createAuthorizedUserFiles({
    profileId: fixture.id("admin"),
    assertCurrent() {},
    usersRoot: fixture.usersRoot,
    maxBytes: null,
    encryption: fixture.encryption,
  });
  try {
    await profileFiles.write(
      "member-memory/USER.md",
      "- Home city: Porto, Portugal\nPrivate note.",
    );
  } finally {
    profileFiles.dispose();
  }
  const turnOptions = {
    config,
    workspaceDir,
    agentDir,
    models: [
      { ...model, thinking: { levels: ["low", "medium"], default: "low" } },
      ...(warmOnly
        ? [{ provider: "github-copilot" as const, id: copilotModel, label: copilotModel }]
        : []),
    ],
    resolveSparkyKey: async () => "synthetic-only",
    scripts,
    memberMemory,
    sharedTurnRuntime: {
      ...sharedRuntime,
      async acquire(...args: Parameters<typeof sharedRuntime.acquire>) {
        const lease = await sharedRuntime.acquire(...args);
        if (lease) {
          sharedNativeTurns++;
        }
        return lease;
      },
    },
  } satisfies Parameters<typeof createNativeProtectedTurns>[0];
  const turns = createNativeProtectedTurns(turnOptions);
  const openNative = scripts.openNativeCopilot;
  t.mock.method(scripts, "openNativeCopilot", (...args: Parameters<typeof openNative>) => {
    const slot = args[4];
    if (!slot) {
      return openNative(...args);
    }
    const invocation = args[0];
    const alternate = invocation.warmAlternate;
    const opening = {
      slot,
      chatId: invocation.sessionId,
      alternateGithub: undefined,
      alternateExpired: false,
    };
    if (alternate) {
      const assertNotExpired = () => {
        assert.equal(opening.alternateExpired, false, "The unused warm credential has expired.");
      };
      args[0] = {
        ...invocation,
        warmAlternate: {
          ...alternate,
          assertCurrent() {
            assertNotExpired();
            alternate.assertCurrent();
          },
          async revalidate() {
            assertNotExpired();
            await alternate.revalidate();
          },
        },
      };
    }
    warmOpenings.push(opening);
    return warmOpening.run(opening, () => openNative(...args));
  });
  const warm = turns.requestNativeChatWarm;
  assert.ok(warm);
  let warmRequests = 0;
  let lastSharedWarm: { alternate: boolean } | undefined;
  const assertFirstSendWorkspace = (stream: string, requestId: string) => {
    const events = stream
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const chatId = events.find(({ type }) => type === "start")?.chatId;
    assert.ok(chatId);
    const jobId = turnsOnClaimedJobs.get(requestId);
    assert.ok(jobId, "The first Send used a claimed worker.");
    const opening = warmJobs.get(jobId);
    assert.ok(opening, "The claimed job came from an observed warm opening.");
    assert.equal(opening.chatId, chatId, "The claimed worker was reserved for the saved chat.");
    const refill = warmOpenings
      .slice(warmOpenings.indexOf(opening) + 1)
      .find((candidate) => candidate.slot === opening.slot);
    assert.ok(refill, "Claiming the worker refilled its spare slot.");
    assert.notEqual(refill.chatId, chatId, "The refill was reserved for a different chat.");
    return { chatId, events, opening, refill };
  };
  const claimedRequests = new Set<string>();
  const joinedRequests = new Set<string>();
  const outboundTraceRequests = new Set<string>();
  const traceBoundaries = new Map<string, number>();
  let failure: unknown;
  fixture.useCanonicalTurns({
    ...turns,
    requestNativeChatWarm(...args) {
      warmRequests++;
      if (args[3]?.token === delegationPat) {
        lastSharedWarm = { alternate: Boolean(args[0].warmAlternate) };
      }
      return warm(...args);
    },
    async run(turn) {
      if (turn.input.text.startsWith("Check warm settings: traced")) {
        assert.equal(turn.traceNativeSdk, true);
      }
      activeResearchPass =
        turn.automationContextAccess !== undefined &&
        turn.researchTopics !== undefined &&
        !turn.researchTopics.producer;
      try {
        const result = await turns.run({
          ...turn,
          noteNativeSdkTiming(report, selectedProvider, selectedModel) {
            if (
              turn.input.requestId &&
              report.status === "boundaries" &&
              report.sdkSendMs !== undefined
            ) {
              traceBoundaries.set(turn.input.requestId, report.sdkSendMs);
            }
            if (
              turn.input.requestId &&
              report.status === "recorded" &&
              report.spans.some(
                ({ phase }) => phase === "session.timing.model_http_to_response_headers",
              )
            ) {
              outboundTraceRequests.add(turn.input.requestId);
            }
            turn.noteNativeSdkTiming?.(report, selectedProvider, selectedModel);
          },
          markStep(step) {
            if (step === "nativeHotLookupPending" && turn.input.requestId) {
              joinedRequests.add(turn.input.requestId);
            }
            if (step === "nativeHotClaimed") {
              assert.equal(turn.automationContextAccess, undefined);
              assert.ok(turn.input.requestId);
              claimedRequests.add(turn.input.requestId);
            }
            turn.markStep(step);
          },
        });
        if (activeResearchPass) {
          managedResearchCalls = turn.toolCalls?.snapshot();
        }
        return result;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        activeResearchPass = false;
      }
    },
  });

  let heartbeatSignal: AbortSignal | undefined;
  await fixture.restart({
    ...connectors,
    startAutomations: false,
    ...(!warmOnly && {
      heartbeatSparky(signal: AbortSignal) {
        heartbeatSignal ??= signal;
        return new Promise<null>((resolve) => {
          signal.addEventListener("abort", () => resolve(null), { once: true });
        });
      },
    }),
  });
  const groupedPath = "/model-accounts/grants?groupBy=recipient";
  return async function exercise(
    workspaceFailureOnly = false,
    failureCase?: NativeWorkerFailureCase,
    sharedOnly = false,
    telemetryOnly = false,
    searchStartupOnly = false,
    reportTools?: (message: string) => void,
  ) {
    if (reportTools) {
      for (const [subject, role] of [
        ["admin", "owner"],
        ["recipient", "member"],
      ] as const) {
        const { chat } = await ok(await call(subject, "/chats", { method: "POST", body: {} }));
        const response = await call(subject, `/chats/${chat.id}/turns`, {
          method: "POST",
          body: {
            provider: model.provider,
            model: model.id,
            text: `Synthetic ${role} tool inventory.`,
            requestId: randomUUID(),
          },
        });
        assert.match(await response.text(), /Inventory recorded\./u);
        assert.ifError(failure);
        const offered = toolInventory.get(role);
        assert.ok(offered && offered.includes("file"), `${role} native tool inventory is missing`);
        assert.ok(!offered.includes("sessions_spawn"), `${role} can spawn sessions`);
        assert.ok(!offered.includes("subagents"), `${role} can control subagents`);
        reportTools(`${role} tools: ${[...new Set(offered)].toSorted().join(", ")}`);
      }
      return;
    }
    if (searchStartupOnly) {
      const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
      const sendTerminal = async (text: string, requestId: string = randomUUID()) => {
        const reply = await call("admin", `/chats/${chat.id}/turns`, {
          method: "POST",
          body: {
            provider: "github-copilot",
            model: copilotModel,
            text,
            requestId,
            account: "server",
          },
        });
        return (await reply.text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .at(-1);
      };
      const send = async (text: string, requestId?: string) => {
        const done = await sendTerminal(text, requestId);
        assert.ifError(failure);
        assert.equal(done.type, "done");
        return done;
      };

      await send("Start a synthetic chat with GitHub search.");
      stallSearchStartup = true;
      const recovered = await send("Read with GitHub search after a synthetic timeout.");
      assert.equal(stallSearchStartup, false, "The run must exercise the timeout before recovery.");
      assert.equal(recovered.diagnostics?.missingTools, undefined);

      const searchTurnCount = copilotTurns;
      failSearchStartup = true;
      stallSearchStartup = true;
      const requestId = randomUUID();
      const degraded = await send(missingToolsPrompt, requestId);
      assert.equal(degraded.diagnostics.outcome, "complete");
      assert.equal(degraded.diagnostics.issue, undefined);
      const missingTools = [
        { name: "automations_propose", reason: "missing_from_sdk_catalog" },
        { name: "view", reason: "missing_from_sdk_catalog" },
        { name: "web_search", reason: "github_search_startup_timeout" },
      ];
      assert.deepEqual(degraded.diagnostics.missingTools, missingTools);
      const reloadedChat = await ok(await call("admin", `/chats/${chat.id}`));
      assert.deepEqual(reloadedChat.latestTurnIssue, {
        runId: degraded.diagnostics.runId,
        outcome: "complete",
        missingTools,
      });
      assert.equal(copilotTurns, searchTurnCount + 1);
      const savedSearch = await ok(await call("admin", `/chats/${chat.id}/turn-diagnostics`));
      assert.deepEqual(savedSearch.diagnostics[0], degraded.diagnostics);
      assert.deepEqual(
        timingRecords.find((record) => record.requestId === requestId)
          ?.nativeGithubSearchStartupTimeouts,
        [{ phase: "github-catalog", elapsedMs: 8_002 }],
      );
      const healthy = await send("Read with GitHub search after startup recovers.");
      assert.equal(healthy.diagnostics?.missingTools, undefined);
      assert.equal((await ok(await call("admin", `/chats/${chat.id}`))).latestTurnIssue, null);

      const beforeRetained = copilotTurns;
      const retainedRequestId = randomUUID();
      stallSearchStartup = true;
      retainSearchWorkspace = true;
      try {
        const retained = await sendTerminal(
          "Do not reopen after unconfirmed cleanup.",
          retainedRequestId,
        );
        assert.equal(retained.type, "error");
        assert.equal(copilotTurns, beforeRetained);
        assert.equal(stalledSearchOpen?.retired, false);
        await waitForTelemetry(stateDir, { requestId: retainedRequestId }, "turn.diagnostics");
        const health = await ok(
          await call("admin", `/admin/health?requestId=${retainedRequestId}`),
        );
        const detail = health.events.find(
          (event: { type: string }) => event.type === "turn.diagnostics",
        );
        assert.equal(detail?.facts.worker_cleanup, "workspace_scratch_retained");
      } finally {
        retainSearchWorkspace = false;
        retainedFailureWorkspace = undefined;
        stalledSearchOpen = undefined;
        failure = undefined;
      }
      return;
    }
    if (telemetryOnly) {
      const writer = createProtectedTelemetryWriter(stateDir);
      const now = Date.now();
      try {
        await writer.write({
          traces: [
            {
              trace_id: "synthetic-other-member",
              request_id: null,
              feature: "chat",
              trigger: "human",
              started_at_ms: now - 1,
              ended_at_ms: now,
              outcome: "complete",
            },
          ],
          spans: [],
          events: [],
        });
      } finally {
        await writer.close();
      }
      const readPeople = async () =>
        (await ok(await call("admin", "/admin/people"))).people as Array<{
          id: string;
          subject?: string;
          telemetryAccess?: boolean;
        }>;
      const people = await readPeople();
      const member = people.find(({ subject }) => subject === subjects.recipient);
      const owner = people.find(({ subject }) => subject === subjects.admin);
      assert.ok(member && owner);
      assert.equal(member.telemetryAccess, false);
      assert.ok(!Object.hasOwn(owner, "telemetryAccess"));
      const route = `/admin/people/${member.id}/telemetry-access`;
      const update = (enabled: boolean) =>
        call("admin", route, { method: "PUT", body: { enabled } });
      const send = (text: string, requestId: string) =>
        call("recipient", "/first-turns", {
          method: "POST",
          body: { provider: model.provider, model: model.id, text, requestId },
        });
      const probeCatalog = async () => {
        assert.match(
          await (await send("Probe the member telemetry catalog.", randomUUID())).text(),
          /No telemetry tool\./u,
        );
        assert.ifError(failure);
      };
      await probeCatalog();

      const requestId = randomUUID();
      await ok(
        await call("recipient", "/chat-warm", {
          method: "POST",
          body: { provider: model.provider, model: model.id, draftRequestId: requestId },
        }),
        204,
      );
      assert.deepEqual(await ok(await update(true)), { telemetryAccess: true });
      assert.deepEqual(
        await ok(await call("recipient", route, { method: "PUT", body: { enabled: false } }), 403),
        { error: { code: "owner_required", message: "Owner access is required." } },
      );
      for (const adminRoute of ["/admin/telemetry", "/admin/people"]) {
        assert.equal((await call("recipient", adminRoute)).status, 403);
      }
      assert.equal((await readPeople()).find(({ id }) => id === member.id)?.telemetryAccess, true);
      revokeMemberTelemetry = async () => {
        assert.deepEqual(await ok(await update(false)), { telemetryAccess: false });
      };
      const stream = await (await send("Query telemetry as a granted member.", requestId)).text();
      assert.ifError(failure);
      assert.match(stream, /The next query was refused\./u);
      assertFirstSendWorkspace(stream, requestId);
      assert.equal((await readPeople()).find(({ id }) => id === member.id)?.telemetryAccess, false);
      await probeCatalog();

      assert.deepEqual(await ok(await update(true)), { telemetryAccess: true });
      await fixture.removeMember("recipient");
      assert.equal((await update(true)).status, 404);
      using state = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"), {
        readOnly: true,
      });
      assert.deepEqual(
        {
          ...state
            .prepare("SELECT status, telemetry_access FROM protected_admissions WHERE id = ?")
            .get(member.id),
        },
        { status: "removed", telemetry_access: 0 },
      );
      return;
    }
    if (sharedOnly) {
      return await checkSharedModel();
    }
    if (failureCase) {
      const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
      const requestId = randomUUID();
      nativeWorkerFailureCase = failureCase;
      try {
        const response = await call("admin", `/chats/${chat.id}/turns`, {
          method: "POST",
          body: {
            provider: "github-copilot",
            model: copilotModel,
            account: "server",
            text: "Exercise the native worker failure receipt.",
            requestId,
          },
        });
        assert.equal(response.status, 200);
        const reply = await response.text();
        if (failureCase === "send-and-retirement") {
          assert.match(reply, /"type":"error"/u);
          await waitForTelemetry(stateDir, { requestId }, "turn.diagnostics");
          const health = await ok(await call("admin", `/admin/health?requestId=${requestId}`));
          const detail = health.events.find(
            (event: { type: string }) => event.type === "turn.diagnostics",
          );
          assert.equal(detail?.facts.worker_cleanup, "workspace_scratch_retained");
          assert.deepEqual(detail?.facts.sdk_failure, { code: "EIO", error_class: "Error" });
          assert.doesNotMatch(JSON.stringify(health), /Synthetic private disk error detail/u);
          return;
        }
        assert.match(reply, /"code":"script_worker_failed"/u);
        await waitForTelemetry(stateDir, { requestId }, "turn.diagnostics");
        const health = await ok(await call("admin", `/admin/health?requestId=${requestId}`));
        assert.deepEqual(
          health.events
            .filter((event: { type: string }) => event.type === "turn.diagnostics")
            .map(
              (event: { facts: { native_worker_failure?: unknown } }) =>
                event.facts.native_worker_failure,
            ),
          [
            {
              operation: "native.exchange",
              refusalReason:
                failureCase === "complete-guard" || failureCase === "sparky-cancel"
                  ? "invalid-request"
                  : failureCase === "admission-frame"
                    ? "invalid-native-reply"
                    : "execution-failed",
              source:
                failureCase === "complete-guard" ||
                failureCase === "sparky-cancel" ||
                failureCase === "admission-frame"
                  ? "host-frame-validation"
                  : failureCase,
              ...(failureCase === "complete-guard" && {
                eventType: "complete",
                completeGuard: "continuation-binding-mismatch",
              }),
              ...(failureCase === "sparky-cancel" && { eventType: "sparkyCancel" }),
              ...(failureCase === "admission-frame" && { eventType: "delta" }),
            },
          ],
        );
      } finally {
        nativeWorkerFailureCase = undefined;
        retainedFailureWorkspace = undefined;
        failure = undefined;
      }
      return;
    }
    if (workspaceFailureOnly) {
      const headers = {
        "x-test-login": "owner-test",
        "x-grogu-owner-storage": "owner",
        "x-alcove-native-sdk-timing": "1",
      };
      const { chat } = await ok(
        await call("admin", "/chats", { method: "POST", body: {}, headers }),
      );
      const requestId = randomUUID();
      workspaceOpenAttempts = 0;
      try {
        const response = await call("admin", `/chats/${chat.id}/turns`, {
          method: "POST",
          headers,
          body: {
            provider: "github-copilot",
            model: copilotModel,
            account: "server",
            text: "Synthetic scratch image open failure.",
            requestId,
          },
        });
        assert.equal(response.status, 200);
        const reply = await response.text();
        assert.equal(workspaceOpenAttempts, 1);
        assert.match(reply, /"code":"script_worker_failed"/u);
        assert.ok(
          reply.includes(
            "Grogu could not open the workspace because of a disk error. The worker is restarting. Try again in a minute.",
          ),
        );
        await waitForTelemetry(stateDir, { requestId }, "turn.diagnostics");
        const health = await ok(await call("admin", `/admin/health?requestId=${requestId}`));
        assert.equal(health.run.causeKey, "worker:workspace_open_failed");
        const failedEvent = health.events.find(
          (event: { type: string }) => event.type === "send.failed",
        );
        assert.equal(failedEvent?.facts.workspace_open_diagnostic, "image-open:errno-5");
        const diagnostics = health.events.find(
          (event: { type: string }) => event.type === "turn.diagnostics",
        );
        assert.deepEqual(diagnostics?.facts.worker_start, {
          operation: "workspace.open",
          refusalReason: "workspace-open-failed",
          errorClass: "worker_refusal",
        });
        assert.deepEqual(
          health.events
            .filter(
              ({ type }: { type: string }) => type === "model.attempt" || type === "model.request",
            )
            .map(
              ({
                type,
                facts,
              }: {
                type: string;
                facts: {
                  attempt_number: number | null;
                  report_status: string;
                  outcome: string | null;
                };
              }) => [type, facts.attempt_number, facts.report_status, facts.outcome],
            ),
          [["model.attempt", 1, "unreported", null]],
        );
      } finally {
        failure = undefined;
        workspaceOpenAttempts = undefined;
      }
      const limitedRequestId = randomUUID();
      rejectJournalLimit = true;
      try {
        const response = await call("admin", `/chats/${chat.id}/turns`, {
          method: "POST",
          headers,
          body: {
            provider: "github-copilot",
            model: copilotModel,
            account: "server",
            text: "Synthetic saved journal over the limit.",
            requestId: limitedRequestId,
          },
        });
        assert.equal(response.status, 200);
        const reply = await response.text();
        assert.match(reply, /"code":"storage_full"/u);
        assert.match(reply, /This chat is too large to continue\./u);
        await waitForTelemetry(stateDir, { requestId: limitedRequestId }, "turn.diagnostics");
        const health = await ok(await call("admin", `/admin/health?requestId=${limitedRequestId}`));
        assert.equal(health.run.causeKey, "persistence:disk_full");
        const diagnostics = health.events.find(
          (event: { type: string }) => event.type === "turn.diagnostics",
        );
        assert.deepEqual(diagnostics?.facts.worker_start, {
          operation: "workspace.open",
          refusalReason: "storage-full",
          errorClass: "worker_refusal",
        });
      } finally {
        rejectJournalLimit = false;
      }
      for (const [error, refusalReason, errorClass, code, message, controlPhase] of [
        [
          new MemberWorkerTransportFailure(
            "workspace.open",
            "endpoint-socket-custody",
            "Synthetic private transport detail.",
          ),
          "endpoint-socket-custody",
          "transport_refusal",
          "script_transport_unavailable",
          "Synthetic private transport detail.",
          undefined,
        ],
        [
          new MemberWorkerConnectionLost("Synthetic disconnect."),
          "connection-lost",
          "control_disconnected",
          "script_worker_failed",
          "Grogu's chat worker disconnected before your reply finished. Try again.",
          undefined,
        ],
        [
          new MemberWorkerControlTimeout("connect"),
          "control-timeout",
          "control_timeout",
          "operation_failed",
          "The operation failed. Retry deliberately.",
          "connect",
        ],
        [
          new MemberWorkerFailure("not-ready", "workspace.open"),
          "not-ready",
          "worker_refusal",
          "script_unavailable",
          "Grogu's chat worker is not ready yet. Try again.",
          undefined,
        ],
        [
          new Error("Synthetic unclassified failure."),
          "unknown",
          "unclassified",
          "operation_failed",
          "The operation failed. Retry deliberately.",
          undefined,
        ],
      ] as const) {
        workspaceOpenError = error;
        const startupRequestId = randomUUID();
        try {
          const response = await call("admin", `/chats/${chat.id}/turns`, {
            method: "POST",
            headers,
            body: {
              provider: "github-copilot",
              model: copilotModel,
              account: "server",
              text: "Synthetic workspace startup failure.",
              requestId: startupRequestId,
            },
          });
          const lastLine = (await response.text()).trim().split("\n").at(-1);
          assert.ok(lastLine);
          const terminal = JSON.parse(lastLine);
          assert.equal(terminal.type, "error");
          assert.equal(terminal.code, code);
          assert.equal(terminal.message, message);
          await waitForTelemetry(stateDir, { requestId: startupRequestId }, "turn.diagnostics");
          const health = await ok(
            await call("admin", `/admin/health?requestId=${startupRequestId}`),
          );
          const diagnostic = health.events.find(
            (event: { type: string }) => event.type === "turn.diagnostics",
          );
          assert.deepEqual(diagnostic?.facts.worker_start, {
            operation: "workspace.open",
            refusalReason,
            errorClass,
            ...(controlPhase && { controlPhase }),
          });
          assert.ok(
            !health.events.some((event: { type: string }) => event.type === "model.request"),
          );
        } finally {
          workspaceOpenError = undefined;
        }
      }
      return;
    }
    if (warmOnly) {
      assert.equal(warmRequests, 0, "The disabled startup warm path must not prime this fixture.");
      const ownerStorageHeaders = {
        "x-test-login": "owner-test",
        "x-grogu-owner-storage": "owner",
      };
      expireNextWarmAlternateAfterDispatch = true;
      await ok(await call("admin", "/me", { headers: ownerStorageHeaders }));
      await firstPreparedOpen.promise;
      await rotateDatabaseWorkers(projectionLane);
      const missingChatId = randomUUID();
      for (const [chatId, status] of [
        ["not-a-chat-id", 400],
        [missingChatId, 404],
      ] as const) {
        assert.equal(
          (
            await call("admin", "/chat-warm", {
              method: "POST",
              body: { provider: "github-copilot", model: copilotModel, chatId },
            })
          ).status,
          status,
        );
      }
      assert.ok(isSessionHistoryWorkerCold(projectionLane), "Invalid hints must not prewarm.");
      const freshId = randomUUID();
      await ok(
        await call("admin", "/chat-warm", {
          method: "POST",
          headers: ownerStorageHeaders,
          body: { provider: "github-copilot", model: copilotModel, draftRequestId: freshId },
        }),
        204,
      );
      assert.ok(!isSessionHistoryWorkerCold(projectionLane), "An admitted hint must prewarm.");
      assert.deepEqual(
        warmFailures.map(({ reason, status, chatId }) => ({ reason, status, chatId })),
        [
          { reason: "invalid_request", status: 400, chatId: null },
          { reason: "not_found", status: 404, chatId: missingChatId },
        ],
      );
      assert.ok(
        warmFailures.every(({ elapsedMs }) => typeof elapsedMs === "number" && elapsedMs >= 0),
      );
      const fresh = await call("admin", "/first-turns", {
        method: "POST",
        headers: ownerStorageHeaders,
        body: {
          provider: model.provider,
          model: model.id,
          text: "Check warm settings: sparky fresh.",
          requestId: freshId,
        },
      });
      const freshStream = await fresh.text();
      assert.ifError(failure);
      assert.equal(fresh.status, 200, freshStream);
      assert.match(freshStream, /"type":"done"/u);
      assert.ok(claimedRequests.has(freshId), "Fresh Send must claim its prepared worker.");
      assert.ok(!joinedRequests.has(freshId), "Fresh Send must find the spare already ready.");
      assert.ok(turnsOnClaimedJobs.has(freshId), "Fresh Send must use the claimed job.");
      assert.equal(
        timingRecords.find(({ requestId }) => requestId === freshId)?.warmWorkerFailure,
        undefined,
      );
      await waitForTelemetry(stateDir, { requestId: freshId }, "turn.timing");
      const freshHealth = await ok(await call("admin", `/admin/health?requestId=${freshId}`));
      assert.partialDeepStrictEqual(
        freshHealth.events.find((event: { type: string }) => event.type === "turn.timing")?.facts,
        { test_traffic: true, warm_outcome: "hit", warm_hint_timing: "before_send" },
      );
      const { chatId, opening, refill } = assertFirstSendWorkspace(freshStream, freshId);
      assert.equal(opening.alternateExpired, true, "The unused credential expired before Send.");
      assert.deepEqual(opening.alternateGithub, {
        kind: "delegated-copilot",
        token: delegationPat,
      });
      assert.deepEqual(refill.alternateGithub, opening.alternateGithub);
      await ok(
        await call("admin", "/account/model-defaults", {
          method: "PUT",
          body: { chat: { provider: "github-copilot", id: copilotModel } },
        }),
      );
      const { chat: savedFresh } = await ok(await call("admin", `/chats/${chatId}`, {}));
      const freshDone = JSON.parse(freshStream.trimEnd().split("\n").at(-1)!);
      assert.equal(freshDone.replyMessageId, savedFresh.messages.at(-1)?.id);
      await firstPreparedRestore.promise;
      const { chat: side } = await ok(
        await call("admin", `/chats/${chatId}/side`, {
          method: "POST",
          body: { requestId: randomUUID() },
        }),
        201,
      );
      const resumedRequestId = randomUUID();
      const refused = await call("admin", `/chats/${chatId}/turns`, {
        method: "POST",
        body: {
          provider: model.provider,
          model: "unconfigured-fixture-model",
          text: "Check warm settings: refused.",
          requestId: resumedRequestId,
        },
      });
      assert.equal(refused.status, 422, await refused.text());
      for (const { label, chatId: turnChatId, selectedModel, thinking, contextSize } of [
        { label: "resumed", chatId, selectedModel: copilotModel },
        { label: "sparky reopened", chatId, selectedModel: model.id },
        { label: "model", chatId, selectedModel: otherCopilotModel },
        { label: "reasoning", chatId, selectedModel: copilotModel, thinking: "medium" },
        { label: "context", chatId, selectedModel: copilotModel, contextSize: 256_000 },
        { label: "side", chatId: side.id, selectedModel: copilotModel },
      ] satisfies {
        label: string;
        chatId: string;
        selectedModel: string;
        thinking?: string;
        contextSize?: number;
      }[]) {
        const requestId = label === "resumed" ? resumedRequestId : randomUUID();
        const sparky = selectedModel === model.id;
        // The first reopened Send must use the exact worker from GET without a composer hint.
        if (label !== "resumed") {
          const warmed = await call("admin", "/chat-warm", {
            method: "POST",
            body: { provider: "github-copilot", model: copilotModel, chatId: turnChatId },
          });
          assert.equal(warmed.status, 204, await warmed.text());
        }
        const response = await call("admin", `/chats/${turnChatId}/turns`, {
          method: "POST",
          body: {
            provider: sparky ? model.provider : "github-copilot",
            model: selectedModel,
            ...(!sparky && { account: "server" }),
            requestId,
            text: `Check warm settings: ${label}.`,
            ...(thinking && { thinking }),
            ...(contextSize && { contextSize }),
          },
        });
        const stream = await response.text();
        assert.equal(failure, undefined, `${label} Send failed: ${String(failure)}`);
        assert.equal(response.status, 200, stream);
        assert.match(stream, /"type":"done"/u);
        assert.ok(claimedRequests.has(requestId), `${label} Send must claim its prepared worker.`);
        assert.ok(turnsOnClaimedJobs.has(requestId), `${label} Send must use the claimed job.`);
        const frame = sentWarmSettings.get(requestId);
        assert.equal(frame?.model, sparky ? `sparky/${selectedModel}` : selectedModel);
        if (thinking) {
          assert.equal(frame?.reasoningEffort, thinking);
        }
        if (contextSize) {
          assert.equal(frame?.contextTier, "long_context");
        }
      }

      const traceHeaders = {
        "x-test-login": "owner-test",
        "x-grogu-profile": fixture.id("development"),
        "x-alcove-native-sdk-timing": "1",
      };
      const { models: traceModels } = await ok(
        await call("admin", "/providers/github-copilot/models", {
          method: "POST",
          headers: traceHeaders,
          body: { account: "server" },
        }),
      );
      assert.ok(traceModels.some(({ id }: { id: string }) => id === copilotModel));
      const traceId = randomUUID();
      const traceWarm = await call("admin", "/chat-warm", {
        method: "POST",
        headers: traceHeaders,
        body: { provider: "github-copilot", model: copilotModel, draftRequestId: traceId },
      });
      assert.equal(traceWarm.status, 204, await traceWarm.text());
      const traced = await call("admin", "/first-turns", {
        method: "POST",
        headers: traceHeaders,
        body: {
          provider: "github-copilot",
          model: copilotModel,
          account: "server",
          requestId: traceId,
          text: "Check warm settings: traced.",
        },
      });
      const traceStream = await traced.text();
      assert.ifError(failure);
      assert.equal(traced.status, 200, traceStream);
      assert.match(traceStream, /"type":"done"/u);
      assert.ok(claimedRequests.has(traceId), "Traced Send must claim its prepared worker.");
      assert.ok(turnsOnClaimedJobs.has(traceId), "Traced Send must use the claimed job.");
      assert.ok(outboundTraceRequests.has(traceId), "Traced Send must retain its HTTP span.");
      using qualification = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
        readOnly: true,
      });
      const readSpans = qualification.prepare(`
        SELECT kind, provider, model, spans.ended_at_ms - spans.started_at_ms AS ms
        FROM traces JOIN spans USING (trace_id)
        WHERE request_id = ?
        ORDER BY kind
      `);
      const readTrace = qualification.prepare("SELECT trace_id FROM traces WHERE request_id = ?");
      const resumedAttempts = qualification
        .prepare(`
        SELECT traces.trace_id, outcome, events.reason
        FROM traces LEFT JOIN events
          ON events.trace_id = traces.trace_id AND events.type = 'send.failed'
        WHERE request_id = ?
        ORDER BY outcome
      `)
        .all(resumedRequestId);
      assert.deepEqual(
        resumedAttempts.map(({ outcome, reason }) => [outcome, reason]),
        [
          ["complete", null],
          ["refused", "model_unavailable"],
        ],
      );
      assert.notEqual(resumedAttempts[0]?.trace_id, resumedAttempts[1]?.trace_id);
      assert.equal(
        qualification.prepare("SELECT outcome FROM traces WHERE request_id = ?").get(freshId)
          ?.outcome,
        "complete",
      );
      const recorded = readSpans.all(traceId);
      assert.deepEqual(
        recorded.map(({ kind }) => kind),
        ["sdk_rpc_to_provider_dispatch", "send_to_sdk_rpc"],
      );
      assert.deepEqual(
        { ...recorded[0] },
        {
          kind: "sdk_rpc_to_provider_dispatch",
          provider: "github-copilot",
          model: copilotModel,
          ms: 3,
        },
      );
      const { chatId: tracedChatId, opening: tracedOpening } = assertFirstSendWorkspace(
        traceStream,
        traceId,
      );
      assert.equal(tracedOpening.alternateGithub, undefined);
      assert.equal((await call("admin", `/chats/${tracedChatId}`)).status, 404);
      assert.equal(
        (await call("admin", `/chats/${tracedChatId}`, { headers: traceHeaders })).status,
        200,
      );
      const { chatId: mainId } = await ok(
        await call("admin", "/conversations/main", { headers: traceHeaders }),
      );
      for (const [label, tracedTarget] of [
        ["traced resume", tracedChatId],
        ["traced Main", mainId],
      ] as const) {
        const requestId = randomUUID();
        await ok(
          await call("admin", "/chat-warm", {
            method: "POST",
            headers: traceHeaders,
            body: { provider: "github-copilot", model: copilotModel, chatId: tracedTarget },
          }),
          204,
        );
        const response = await call("admin", `/chats/${tracedTarget}/turns`, {
          method: "POST",
          headers: traceHeaders,
          body: {
            provider: "github-copilot",
            model: copilotModel,
            account: "server",
            requestId,
            text: `Check warm settings: ${label}.`,
          },
        });
        const stream = await response.text();
        assert.equal(failure, undefined, `${label} Send failed: ${String(failure)}`);
        assert.equal(response.status, 200, stream);
        assert.match(stream, /"type":"done"/u);
        assert.ok(claimedRequests.has(requestId), `${label} Send must claim its prepared worker.`);
        assert.ok(turnsOnClaimedJobs.has(requestId), `${label} Send must use the claimed job.`);
        const attemptTrace = readTrace.get(requestId)?.trace_id;
        assert.ok(attemptTrace, `${label} Send must have a trace.`);
        assert.notEqual(attemptTrace, requestId, "A retried request must not reuse a trace ID.");
        if (label === "traced Main") {
          assert.equal(traceBoundaries.get(requestId), 2);
          assert.equal(outboundTraceRequests.has(requestId), false);
          assert.deepEqual(readSpans.all(requestId), []);
        } else {
          assert.ok(
            outboundTraceRequests.has(requestId),
            `${label} Send must retain its HTTP span.`,
          );
        }
      }
      const requestId = randomUUID();
      const ownerHeaders = {
        "x-test-login": "owner-test",
        "x-grogu-profile": fixture.id("development"),
      };
      await ok(
        await call("admin", "/chat-warm", {
          method: "POST",
          headers: ownerHeaders,
          body: { provider: "github-copilot", model: copilotModel, draftRequestId: requestId },
        }),
        204,
      );
      refuseNextWarmClaim = true;
      const recovered = await call("admin", "/first-turns", {
        method: "POST",
        headers: ownerHeaders,
        body: {
          provider: "github-copilot",
          model: copilotModel,
          account: "server",
          requestId,
          text: "Check warm settings: preempted worker.",
        },
      });
      assert.match(await recovered.text(), /"type":"done"/u);
      assert.ifError(failure);
      assert.equal(refuseNextWarmClaim, false);
      await waitForTelemetry(stateDir, { requestId }, "turn.timing");
      const health = await ok(await call("admin", `/admin/health?requestId=${requestId}`));
      assert.equal(health.run.outcome, "completed");
      const timing = health.events.find((event: { type: string }) => event.type === "turn.timing");
      assert.equal(timing?.facts.warm_outcome, "miss");
      assert.equal(timing?.facts.warm_miss_reason, "nativeHotMissClaimPreempted");
      assert.equal(timing?.facts.test_traffic, true);
      const recipientId = randomUUID();
      await ok(
        await call("recipient", "/chat-warm", {
          method: "POST",
          body: { provider: model.provider, model: model.id, draftRequestId: recipientId },
        }),
        204,
      );
      const recipient = await call("recipient", "/first-turns", {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text: "Check warm settings: sparky recipient.",
          requestId: recipientId,
        },
      });
      const recipientStream = await recipient.text();
      assert.ifError(failure);
      assert.equal(recipient.status, 200, recipientStream);
      assert.match(recipientStream, /"type":"done"/u);
      const recipientWorker = assertFirstSendWorkspace(recipientStream, recipientId);
      assert.equal(recipientWorker.opening.alternateGithub, undefined);
      assert.equal(recipientWorker.refill.alternateGithub, undefined);
      const { chat: empty } = await ok(
        await call("admin", "/chats", {
          method: "POST",
          body: { title: "Saved empty chat" },
        }),
        200,
      );
      await ok(
        await call("admin", "/chat-warm", {
          method: "POST",
          body: { provider: "github-copilot", model: copilotModel, chatId: empty.id },
        }),
        204,
      );
      const emptyRequestId = randomUUID();
      const emptyTurn = await call("admin", `/chats/${empty.id}/turns`, {
        method: "POST",
        body: {
          provider: "github-copilot",
          model: copilotModel,
          account: "server",
          requestId: emptyRequestId,
          text: "Send from a saved empty chat.",
        },
      });
      assert.match(await emptyTurn.text(), /"type":"done"/u);
      assert.ok(turnsOnClaimedJobs.has(emptyRequestId));
      await waitForTelemetry(stateDir, { requestId: emptyRequestId }, "turn.timing");
      const emptyHealth = await ok(
        await call("admin", `/admin/health?requestId=${emptyRequestId}`),
      );
      assert.equal(
        emptyHealth.events.find((event: { type: string }) => event.type === "turn.timing")?.facts
          .test_traffic,
        false,
      );
      await ok(
        await call("admin", "/model-fallback", {
          method: "PUT",
          body: { defaultModel: { provider: "github-copilot", id: copilotModel } },
        }),
      );
      await accounts.revoke({
        profileId: fixture.id("admin"),
        assertCurrent() {},
        async revalidate() {},
      });
      lastSharedWarm = undefined;
      await ok(
        await call("admin", "/chat-warm", {
          method: "POST",
          headers: ownerStorageHeaders,
          body: {
            provider: "github-copilot",
            model: copilotModel,
            accountGrantId: PROTECTED_SHARED_CHAT_ACCOUNT_ID,
            draftRequestId: randomUUID(),
          },
        }),
        204,
      );
      assert.deepEqual(lastSharedWarm, { alternate: false }, "The delegated spare still warms.");
      return;
    }
    assert.equal(heartbeatSignal?.aborted, false);
    const ownerTestHeaders = {
      "x-test-login": "owner-test",
      "x-grogu-profile": fixture.id("development"),
    };
    const { id: recentMessagesId } = await ok(
      await call("admin", "/personal-connections/recent-messages", {
        method: "POST",
        body: { sinceTs: 1_789_996_400, beforeTs: 1_790_000_000, limit: 1 },
        headers: ownerTestHeaders,
      }),
      201,
    );
    await ok(
      await call("admin", `/personal-connections/recent-messages/${recentMessagesId}`, {
        method: "DELETE",
        headers: ownerTestHeaders,
      }),
      204,
    );
    const invalidZone = await call("admin", "/first-turns", {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "First synthetic question.",
        requestId: randomUUID(),
        timeZone: "Nowhere/Unknown",
      },
    });
    assert.equal(invalidZone.status, 400);
    assert.equal(await fixture.errorCode(invalidZone), "invalid_time_zone");
    const prepareProposalModels = async () => {
      const { models } = await ok(await call("admin", "/automations/catalog"));
      assert.ok(models.some(({ id }: { id: string }) => id === copilotModel));
    };
    const originalNow = Date.now.bind(Date);
    const clock = t.mock.method(Date, "now", () => originalNow() - 61_000);
    try {
      await prepareProposalModels();
    } finally {
      clock.mock.restore();
    }
    let timedChatId: string | undefined;
    for (const text of ["First synthetic question.", "What was the first question?"]) {
      const first = !timedChatId;
      if (!first) {
        await fixture.stop();
        journalJobs.clear();
        claimedJobs.clear();
        restoredHistories.length = 0;
        bootGeneration = randomUUID();
        await fixture.restart({ ...connectors, startAutomations: false });
        await prepareProposalModels();
      }
      scheduledModelIds = [otherCopilotModel, copilotModel, model.id];
      const lookupsBeforeSend = catalogLookups;
      const response = await call("admin", first ? "/first-turns" : `/chats/${timedChatId}/turns`, {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text,
          timeZone: first ? "Pacific/Auckland" : "Etc/GMT+5",
          thinking: "low",
          requestId: randomUUID(),
        },
      });
      assert.equal(response.status, 200);
      const events = (await response.text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      scheduledModelIds = undefined;
      assert.equal(catalogLookups, lookupsBeforeSend, "Send must not discover scheduled models.");
      assert.ifError(failure);
      assert.equal(events.at(-1)?.type, "done", JSON.stringify(events));
      if (first) {
        assert.deepEqual(
          events
            .filter(
              ({ type, id, status, text: value }) =>
                (type === "activity" &&
                  status === "running" &&
                  (id === "synthetic-browser" || id === "synthetic-fetch")) ||
                (type === "reasoning" && value.includes("Checking the source.")),
            )
            .map(({ id, text: value }) => id ?? value),
          ["synthetic-browser", "\n\nChecking the source.\n\n", "synthetic-fetch"],
        );
        assert.deepEqual(
          events
            .filter(
              ({ type }) => type === "delta" || type === "answer-reset" || type === "reasoning",
            )
            .map(({ type, text: value }) => [type, value]),
          [
            ["reasoning", " A \u{1F9EA} "],
            ["delta", "Checking the source."],
            ["answer-reset", undefined],
            ["reasoning", "\n\nChecking the source.\n\n"],
            ["delta", "Synthetic native reply."],
          ],
        );
        assert.equal(heartbeatSignal?.aborted, true, "Chat admission yields the probe's capacity.");
        assert.equal((await ok(await call("admin", "/model-fallback"))).sparkyHealth, "up");
        timedChatId = events.find(({ type }) => type === "start")?.chatId;
        assert.ok(timedChatId);
      }
      assert.ok(
        events.some(
          (event) => event.type === "delta" && event.text.startsWith("Synthetic native reply."),
        ),
      );
      assert.deepEqual(
        events
          .filter((event) => event.type === "activity")
          .map(({ label, tool, status }: { label: string; tool: string; status: string }) => [
            label,
            tool,
            status,
          ]),
        [
          ["web_search", "web_search", "running"],
          ["web_search", "web_search", "done"],
          ["browser_click · Log in button", "browser_click · Log in button", "running"],
          [
            "browser_click · Navigation timed out after 5 seconds · Last page: https://example.com",
            "browser_click · Navigation timed out after 5 seconds",
            "failed",
          ],
          ["web_fetch", "web_fetch", "running"],
          ["web_fetch", "web_fetch", "failed"],
          ["view", "view", "failed"],
          ["web_fetch", "web_fetch", "failed"],
        ],
      );
      assert.equal(
        events.find(
          (event) =>
            event.type === "activity" &&
            event.tool?.startsWith("browser_click") &&
            event.status === "failed",
        )?.detail?.target,
        "Navigation timed out after 5 seconds · Last page: https://example.com",
      );
    }
    assert.equal(proposalToolLists.length, 2);
    assert.equal(proposalToolLists[1], proposalToolLists[0]);
    assert.ok(timedChatId);
    const chat = { id: timedChatId };
    assert.equal(interactiveMessagesRead, true);
    assert.equal(messagesReads, 1);
    assert.equal(interactiveCalendarRead, true);
    assert.equal(calendarReads, 1);
    const withOrder = await ok(await call("admin", `/chats/${chat.id}`, {}));
    const orderedReply: ProtectedMessage | undefined = withOrder.chat.messages.find(
      (message: ProtectedMessage) => message.role === "assistant" && message.activityOrder,
    );
    const work = " A \u{1F9EA} \n\nChecking the source.\n\n";
    assert.equal(orderedReply?.reasoning, work);
    assert.equal(orderedReply?.text, "Synthetic native reply.");
    assert.deepEqual(orderedReply?.activityOrder, [
      { activityId: "synthetic-search", reasoningOffset: 0 },
      { activityId: "synthetic-browser", reasoningOffset: " A \u{1F9EA} ".length },
      { activityId: "synthetic-fetch", reasoningOffset: work.length },
      { activityId: "synthetic-view", reasoningOffset: work.length },
      { activityId: "synthetic-fetch-refused", reasoningOffset: work.length },
    ]);
    const fetchActivity = orderedReply?.activity?.find(({ id }) => id === "synthetic-fetch");
    assert.deepEqual(fetchActivity?.detail, { target: "example.test", httpStatus: 403 });
    const viewActivity = orderedReply?.activity?.find(({ id }) => id === "synthetic-view");
    assert.equal(viewActivity?.status, "failed");
    assert.deepEqual(viewActivity?.detail, { reason: "path_not_found" });
    const refusedFetch = orderedReply?.activity?.find(({ id }) => id === "synthetic-fetch-refused");
    assert.deepEqual(refusedFetch?.detail, { reason: "exception", fetchFailure: "connection" });
    assert.ok(Number.isInteger(fetchActivity?.durationMs));
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0], "First synthetic question.");
    assert.equal(prompts[1], "What was the first question?");
    assert.match(promptContexts[0] ?? "", /local time zone for this turn is Pacific\/Auckland/u);
    assert.match(promptContexts[0] ?? "", /local date for this turn is \d{4}-\d{2}-\d{2}\./u);
    assert.match(
      promptContexts[1] ?? "",
      /^The client's local time zone for this turn is Etc\/GMT\+5\. This does not establish the member's location\.\n\nThe client's local date for this turn is \d{4}-\d{2}-\d{2}\.$/u,
      "The device zone must not preload saved memory.",
    );
    assert.match(restoredHistories[0] ?? "", /First synthetic question\./u);
    assert.match(restoredHistories[0] ?? "", /Synthetic native reply\./u);
    const browserEvidenceRequestId = randomUUID();
    const continued = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: `Current question: ${"y".repeat(15_980)}`,
        requestId: browserEvidenceRequestId,
      },
    });
    const continuedEvents = (await continued.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const firstDelta = continuedEvents.findIndex(({ type }) => type === "delta");
    assert.ok(firstDelta >= 0);
    assert.deepEqual(
      continuedEvents
        .slice(firstDelta)
        .filter(({ type }) => type === "delta" || type === "progress")
        .map(({ type, text, phase }) => (type === "delta" ? text : phase)),
      ["Synthetic native reply.", "compacting", "responding", " Reply resumed."],
    );
    assert.equal(continuedEvents.at(-1)?.type, "done");
    await waitForTelemetry(stateDir, { requestId: browserEvidenceRequestId });
    {
      using trace = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
        readOnly: true,
      });
      const rows = trace
        .prepare(`SELECT facts_json FROM traces JOIN events USING (trace_id)
                  WHERE request_id = ? AND type = 'sdk.compaction'`)
        .all(browserEvidenceRequestId);
      assert.equal(rows.length, 1);
      const facts = JSON.parse(String(rows[0]?.facts_json));
      assert.partialDeepStrictEqual(facts, {
        execution: "background",
        outcome: "cancelled",
        counts: { context_tokens: 1234 },
      });
      assert.equal(facts.duration_ms, facts.ended_at_ms - facts.started_at_ms);
    }
    assert.ifError(failure);
    assert.equal(prompts.length, 3);
    assert.equal(sharedNativeTurns, 3);
    const nativeTimings = timingRecords.filter(
      (record) => record.nativeSdkFirstTextMs !== undefined,
    );
    assert.equal(nativeTimings.length, 3);
    assert.deepEqual(
      nativeTimings.map((record) => record.modelCacheReadTokens),
      [undefined, 0, 512],
    );
    for (const record of nativeTimings) {
      assert.equal(record.nativeSdkFirstTextMs, 140);
      assert.equal(record.nativeFirstRequestWebSocket, 0);
      assert.equal(record.nativeFirstRequestStartedWsFallback, 1);
      assert.equal(record.nativeFirstRequestWsFallbackMs, 2810);
    }
    assert.match(prompts[2]!, /Current question:/u);
    assert.doesNotMatch(prompts[2]!, /x{100}/u);
    const result = await ok(await call("admin", `/chats/${chat.id}`, {}));
    const replies = result.chat.messages.filter(
      ({ role }: { role: string }) => role === "assistant",
    );
    assert.equal(replies.length, 3);
    assert.match(replies[1].text, /x{100}/u);
    for (const reply of replies) {
      for (const field of ["answeringModel", "fallbackReason", "requestedModel"]) {
        assert.equal(Object.hasOwn(reply, field), false, field);
      }
      assert.deepEqual(
        reply.activity.map(({ tool, status }: { tool: string; status: string }) => [tool, status]),
        [
          ["web_search", "done"],
          ["browser_click · Navigation timed out after 5 seconds", "failed"],
          ["web_fetch", "failed"],
          ["view", "failed"],
          ["web_fetch", "failed"],
        ],
      );
      assert.equal(
        reply.activity.find(({ id }: { id: string }) => id === "synthetic-browser")?.detail?.target,
        "Navigation timed out after 5 seconds · Last page: https://example.com",
      );
    }
    const reportSource = await fixture.chats.readReportChatSource(
      { profileId: fixture.id("admin"), assertCurrent() {} },
      chat.id,
      { submitting: true },
    );
    const evidence = projectProtectedReportChat({
      ...reportSource,
      reference: captureProtectedReportChatReference(
        reportSource.events,
        [],
        Date.now(),
        "Synthetic chat",
        reportSource.source,
      ),
      responseId: replies[0].id,
      reportedFileIds: [],
    });
    assert.equal(evidence.state, "available");
    const reportedActivity = projectReportReaderActivity(
      reportSource.chat,
      new Set([replies[0].id]),
    );
    assert.match(JSON.stringify(reportedActivity), /browser_click/u);
    assert.equal(
      reportedActivity[0]?.tools?.find(({ name }) => name === "view")?.failure,
      "path_not_found",
    );
    assert.doesNotMatch(
      JSON.stringify({ evidence, reportedActivity }),
      /example\.com|protectedBrowserFailure/u,
    );
    const admissionRequestId = randomUUID();
    workspaceOpenError = Object.assign(new TypeError("synthetic private workspace detail"), {
      code: "ERR_INVALID_STATE",
    });
    const admissionResponse = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "Synthetic workspace admission failure.",
        requestId: admissionRequestId,
      },
    });
    const admissionStream = await admissionResponse.text();
    assert.equal(failure, workspaceOpenError);
    workspaceOpenError = undefined;
    failure = undefined;
    assert.equal(admissionResponse.status, 200);
    assert.doesNotMatch(admissionStream, /synthetic private workspace detail/u);
    const admissionTiming = timingRecords.find(({ requestId }) => requestId === admissionRequestId);
    assert.ok(admissionTiming);
    assert.equal(admissionTiming.failurePhase, "sdk_session");
    assert.equal(admissionTiming.failureReason, "sdk_error");
    assert.equal(admissionTiming.providerRequestStartMs, null);
    assert.partialDeepStrictEqual(admissionTiming.sdkFailure, {
      code: "ERR_INVALID_STATE",
      errorClass: "TypeError",
      message: "Exception message withheld.",
    });
    const admissionRunId = admissionTiming.evidenceRunId ?? admissionRequestId;
    assert.ok(typeof admissionRunId === "string");
    const admissionEvidence = await readProtectedTurnToolEvidence(stateDir, admissionRunId);
    const admissionDiagnostic = admissionEvidence?.sdkErrorDiagnostic;
    assert.ok(
      typeof admissionDiagnostic === "string" && admissionDiagnostic.startsWith("native-sdk:"),
    );
    assert.deepEqual(JSON.parse(admissionDiagnostic.slice("native-sdk:".length)), {
      phase: "sdk_session",
      errorClass: "TypeError",
      code: "ERR_INVALID_STATE",
      message: "Exception message withheld.",
    });
    const { share } = await ok(await call("admin", `/chats/${chat.id}/share`, { method: "POST" }));
    await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
    const shared = await ok(
      await call("recipient", `/shared/chats/${fixture.id("admin")}/${chat.id}`, {}),
    );
    assert.match(JSON.stringify(shared), /Navigation timed out after 5 seconds/u);
    failure = undefined;
    const member = await ok(await call("recipient", "/chats", { method: "POST", body: {} }));
    const memberTurn = await call("recipient", `/chats/${member.chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "Synthetic member question.",
        requestId: randomUUID(),
      },
    });
    assert.match(await memberTurn.text(), /Synthetic member reply/u);
    assert.ifError(failure);
    const adminTurn = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "Read synthetic system telemetry.",
        requestId: randomUUID(),
      },
    });
    assert.match(await adminTurn.text(), /Synthetic system telemetry was read/u);
    assert.ifError(failure);
    const grantTurn = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      headers: { "x-test-login": "owner-test", "x-grogu-owner-storage": "owner" },
      body: {
        provider: model.provider,
        model: model.id,
        text: "Check the synthetic test grant.",
        requestId: randomUUID(),
      },
    });
    assert.match(await grantTurn.text(), /Synthetic test grant reply/u);
    assert.ifError(failure);
    const queryChild = Promise.withResolvers<{ pid: number; exited: Promise<unknown> }>();
    const originalFork = childProcess.fork;
    const observedFork = mock.method(
      childProcess,
      "fork",
      (...args: Parameters<typeof originalFork>) => {
        const child = originalFork(...args);
        const module = args[0];
        if (module instanceof URL && module.pathname.endsWith("/admin-telemetry-process.ts")) {
          assert.ok(child.pid);
          queryChild.resolve({ pid: child.pid, exited: once(child, "close") });
        }
        return child;
      },
    );
    syncBuiltinESMExports();
    try {
      const headers = { "x-test-login": "telemetry-query-revocation" };
      const response = call("admin", `/chats/${chat.id}/turns`, {
        method: "POST",
        headers,
        body: {
          provider: model.provider,
          model: model.id,
          text: "Start the synthetic long telemetry query.",
          requestId: randomUUID(),
        },
      }).then((turn) => turn.text());
      const { pid, exited } = await Promise.race([
        queryChild.promise,
        response.then(() => assert.fail("The telemetry query process did not start.")),
      ]);
      await ok(await call("admin", "/logout", { method: "POST", headers }), 204);
      await Promise.all([exited, response]);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.match(String(failure), /^AbortError: The turn lost access\.$/u);
      failure = undefined;
    } finally {
      observedFork.mock.restore();
      syncBuiltinESMExports();
    }

    for (const [text, setup] of [
      ["Compare ordinary tools.", undefined],
      ["Compare authoring tools.", "automation"],
    ] as const) {
      const requestId = randomUUID();
      const warming = await call("recipient", "/chat-warm", {
        method: "POST",
        body: { provider: model.provider, model: model.id, draftRequestId: requestId },
      });
      assert.equal(warming.status, 204, await warming.text());
      const response = await call("recipient", "/first-turns", {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text,
          requestId,
          ...(setup && { setup }),
        },
      });
      const stream = await response.text();
      assert.ifError(failure);
      assert.equal(response.status, 200, stream);
      assert.match(stream, /"type":"done"/u);
      const { chatId, events } = assertFirstSendWorkspace(stream, requestId);
      assert.ok(claimedRequests.has(requestId), "First Send must claim its prepared worker.");
      assert.ok(turnsOnClaimedJobs.has(requestId), "First Send must use the claimed job.");
      assert.deepEqual(
        authoringRecords.filter((record) => record.requestId === requestId),
        setup ? [{ requestId, finalKind: "tool_call" }] : [],
      );
      if (setup) {
        setupProposalRequestId = requestId;
        assert.deepEqual(
          proposalFailures.filter((record) => record.requestId === requestId),
          [
            { requestId, reason: "invalid_arguments" },
            { requestId, reason: "invalid_arguments" },
            {
              requestId,
              reason: "invalid_draft",
              fields: [{ field: "schedule.expr", code: "invalid_value" }],
            },
          ],
        );
        assert.ok(
          events.some(
            ({ type, status, label }) =>
              type === "activity" &&
              status === "failed" &&
              label === "The automation proposal was missing or had invalid details.",
          ),
        );
        const cards = events.filter(({ type }) => type === "automation-proposal");
        assert.equal(cards.length, 1);
        const [{ receipt }] = cards;
        assert.equal(receipt.kind, "create");
        const { chat: reopened } = await ok(await call("recipient", `/chats/${chatId}`));
        assert.deepEqual(
          reopened.messages.flatMap((message: { automationProposal?: unknown }) =>
            message.automationProposal ? [message.automationProposal] : [],
          ),
          [receipt],
        );
        const before = await ok(await call("recipient", "/automations"));
        assert.deepEqual(
          before.automations.filter(({ managed }: { managed?: boolean }) => !managed),
          [],
          "Proposing must not save an automation.",
        );
        const followup = await call("recipient", `/chats/${chatId}/turns`, {
          method: "POST",
          body: {
            provider: model.provider,
            model: model.id,
            text: reviseSetup,
            requestId: randomUUID(),
          },
        });
        const revisionEvents = (await followup.text())
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        assert.ok(revisionEvents.some(({ type }) => type === "done"));
        const revisions = revisionEvents.filter(({ type }) => type === "automation-proposal");
        assert.equal(revisions.length, 1);
        const { draft: revised } = revisions[0].receipt;
        assert.deepEqual(revised, {
          ...receipt.draft,
          schedule: { ...receipt.draft.schedule, expr: "0 9 * * *" },
        });
        const { automation } = await ok(
          await call("recipient", "/automations", {
            method: "POST",
            body: { ...revised, howToCheck: "Read the official release page." },
          }),
          201,
        );
        const saved = await ok(await call("recipient", `/automations/${automation.id}`));
        assert.equal(saved.automation.enabled, false);
        assert.deepEqual(saved.automation.schedule, revised.schedule);
        savedSetup = saved.automation;
        const editResponse = await call("recipient", `/chats/${chatId}/turns`, {
          method: "POST",
          body: {
            provider: model.provider,
            model: model.id,
            text: editSavedSetup,
            requestId: randomUUID(),
          },
        });
        const editCards = (await editResponse.text())
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter(({ type }) => type === "automation-proposal");
        assert.equal(editCards.length, 1);
        assert.equal(editCards[0].receipt.kind, "update");
        assert.equal(editCards[0].receipt.automationId, automation.id);
        assert.deepEqual(editCards[0].receipt.patch, { name: "Morning release check" });
        assert.deepEqual(await ok(await call("recipient", `/automations/${automation.id}`)), saved);
      }
    }
    const ordinaryFrame = setupFrames.get("Compare ordinary tools.");
    assert.ok(ordinaryFrame);
    assert.deepEqual(
      ordinaryFrame.tools.filter((name) => name.startsWith("automations_propose")),
      ["automations_propose"],
    );
    assert.ok(!ordinaryFrame.tools.includes("automations_start"));
    assert.ok(!ordinaryFrame.tools.includes("automation_draft_save"));
    assert.deepEqual(setupFrames.get("Compare authoring tools."), ordinaryFrame);

    const { grant } = await ok(
      await call("admin", "/model-accounts/grants", {
        method: "POST",
        body: {
          recipientPersonId: fixture.id("recipient"),
          provider: "github-copilot",
          modelId: copilotModel,
        },
      }),
    );
    const limitPath = `/model-accounts/grants/${grant.id}/limits`;
    await fixture.stop();
    await closeOpenClawStateDatabaseByPathAsync(fixture.databasePath);
    {
      using database = new DatabaseSync(fixture.databasePath);
      database.exec(`
      ALTER TABLE user_model_account_grants DROP COLUMN uncached_input_limit;
      ALTER TABLE user_model_account_grants DROP COLUMN output_limit;
    `);
    }
    await fixture.restart(connectors);
    const limitRequest = (limits: {
      uncachedInput24h: number | null;
      output24h: number | null;
    }) => ({
      method: "PUT",
      body: limits,
    });
    const limits = { uncachedInput24h: null, output24h: 10 };
    assert.equal((await call("recipient", limitPath, limitRequest(limits))).status, 403);
    assert.equal((await call("recipient", groupedPath, {})).status, 403);
    await ok(
      await call("admin", limitPath, limitRequest({ uncachedInput24h: 1, output24h: null })),
    );
    const copilotTurn = (
      memberName: "admin" | "recipient",
      chatId: string,
      accountGrantId?: string,
      thinking?: "medium",
    ) =>
      call(memberName, `/chats/${chatId}/turns`, {
        method: "POST",
        body: {
          provider: "github-copilot",
          model: copilotModel,
          text: thinking ? twoCallPrompt : "Synthetic quota question.",
          requestId: randomUUID(),
          account: "server",
          ...(thinking && { thinking }),
          ...(accountGrantId && { accountGrantId }),
        },
      });
    const forecast = await copilotTurn("recipient", member.chat.id, grant.id);
    assert.equal(forecast.status, 200);
    const forecastEvents = (await forecast.text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const { diagnostics: forecastDiagnostics, ...forecastError } = forecastEvents.at(-1);
    assert.equal(forecastDiagnostics.issue.reason, "plan_limit");
    assert.deepEqual(forecastError, {
      type: "error",
      seq: 2,
      code: "delegated_limit_reached",
      message: "This delegated model reached its usage limit for this turn. Choose another model.",
      provider: "github-copilot",
      modelId: copilotModel,
      limit: "uncachedInput24h",
      resetsAt: null,
    });
    assert.equal(copilotOpens, 0, "forecast rejection does not open the native worker");
    failure = undefined;
    await ok(await call("admin", limitPath, limitRequest({ ...limits, output24h: 20 })));
    onCopilotTurn = async () => {
      await ok(await call("admin", limitPath, limitRequest(limits)));
    };
    assert.match(
      await (await copilotTurn("recipient", member.chat.id, grant.id)).text(),
      /Synthetic Copilot reply/u,
    );
    assert.ifError(failure);
    const blocked = await copilotTurn("recipient", member.chat.id, grant.id);
    const { error } = await ok(blocked, 429);
    assert.equal(error.code, "delegated_limit_reached");
    assert.equal(error.limit, "output24h");
    assert.equal(error.diagnostics.issue.reason, "plan_limit");
    assert.ok(error.resetsAt > Date.now());
    assert.equal(copilotTurns, 1);
    assert.equal(copilotOpens, 1);
    const thought = (await (await copilotTurn("admin", chat.id, undefined, "medium")).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === "reasoning" || type === "delta")
      .map(({ seq: _seq, ...event }) => event);
    assert.deepEqual(thought, [
      { type: "reasoning", text: "Checking the answer." },
      { type: "delta", text: "Synthetic Copilot reply." },
    ]);
    const savedThought = await ok(await call("admin", `/chats/${chat.id}`));
    assert.equal(savedThought.chat.messages.at(-1)?.reasoning, "Checking the answer.");
    assert.equal(savedThought.usage?.contextTokens, 120);
    assert.match(
      await (await copilotTurn("recipient", member.chat.id)).text(),
      /Synthetic Copilot reply/u,
    );
    await setPlatformFallback(true);
    const { chat: fallbackChat } = await ok(
      await call("recipient", "/chats", { method: "POST", body: {} }),
    );
    const fallbackPath = `/chats/${fallbackChat.id}`;
    const emptySparkyRequestId = randomUUID();
    const emptySparkyTurn = await call("recipient", "/first-turns", {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: emptySparkyPrompt,
        requestId: emptySparkyRequestId,
      },
    });
    const emptySparkyTrace = (await emptySparkyTurn.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ifError(failure);
    assert.equal(emptySparkyTrace.at(-1).type, "done");
    const emptySparkyDetails: ProtectedTurnDiagnostics = emptySparkyTrace.at(-1).diagnostics;
    assert.deepEqual(
      emptySparkyDetails.attempts.map((attempt) => [
        attempt.provider,
        attempt.model,
        attempt.issue?.reason,
      ]),
      [
        ["sparky", model.id, "no_response"],
        ["github-copilot", copilotModel, undefined],
      ],
    );
    assert.equal(
      emptySparkyDetails.attempts[0]?.issue?.summary,
      "Sparky reached its response limit without giving a final answer.",
    );
    const emptyRequests = readSparkyRequestOutcomes(
      timingRecords.find(({ requestId }) => requestId === emptySparkyRequestId)
        ?.sparkyRequestOutcomes,
    );
    assert.ok(emptyRequests);
    assert.equal(emptyRequests.truncated, false);
    assert.equal(emptyRequests.requests.length, 1);
    const requestOutcome = emptyRequests.requests[0];
    assert.ok(requestOutcome);
    const { openedMs, headersMs, closedMs, ...response } = requestOutcome;
    assert.deepEqual(response, {
      finishReason: "length",
      promptTokens: 128,
      completionTokens: 8192,
      reasoningTokens: 8192,
    });
    assert.ok(
      openedMs !== undefined &&
        headersMs !== undefined &&
        closedMs !== undefined &&
        openedMs <= headersMs &&
        headersMs <= closedMs,
    );
    const emptySparkyStart = emptySparkyTrace.find(({ type }) => type === "start");
    await waitForTelemetry(stateDir, emptySparkyStart.runId, "turn.timing");
    const emptySparkyHealth = await ok(
      await call("admin", `/admin/health/runs/${emptySparkyStart.runId}`),
    );
    const modelEvents = emptySparkyHealth.events as {
      type: string;
      facts: { provider?: string; output_limit_stops?: number | null };
    }[];
    assert.ok(
      modelEvents.some(
        ({ type, facts }) => type === "model.attempt" && facts.provider === "github-copilot",
      ),
    );
    assert.deepEqual(
      modelEvents.flatMap(({ type, facts }) =>
        type === "model.request" && (facts.output_limit_stops ?? 0) > 0
          ? [{ provider: facts.provider, stops: facts.output_limit_stops }]
          : [],
      ),
      [{ provider: "sparky", stops: 1 }],
    );
    const emptySparkyChatId = emptySparkyStart.chatId;
    const { chat: recoveredEmptySparky } = await ok(
      await call("recipient", `/chats/${emptySparkyChatId}`),
    );
    assert.equal(
      recoveredEmptySparky.messages.filter(({ role }: { role: string }) => role === "user").length,
      1,
    );
    await setPlatformFallback(true, otherCopilotModel);
    const unavailableContinuationRequestId = randomUUID();
    const unavailableContinuation = await call("recipient", "/first-turns", {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: emptySparkyPrompt,
        requestId: unavailableContinuationRequestId,
      },
    });
    const unavailableDetails = (await unavailableContinuation.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .at(-1);
    assert.match(
      String(failure),
      /Sparky reached its response limit without giving a final answer/u,
    );
    failure = undefined;
    assert.equal(unavailableDetails.type, "error");
    assert.deepEqual(
      unavailableDetails.diagnostics.attempts.map(
        ({ model: attempted }: { model: string }) => attempted,
      ),
      [model.id],
    );
    await setPlatformFallback(true);
    const settledSparkyRequestId = randomUUID();
    const recoveredAfterTools = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: settledSparkyPrompt,
        requestId: settledSparkyRequestId,
      },
    });
    const settledTrace = (await recoveredAfterTools.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ifError(failure);
    assert.equal(settledTrace.at(-1).type, "done");
    assert.equal(settledTrace.at(-1).diagnostics.attempts[0].issue.reason, "timeout");
    assert.equal(
      timingRecords.find(({ requestId }) => requestId === settledSparkyRequestId)
        ?.sparkyWatchdogExchangeInFlight,
      false,
    );
    assert.deepEqual(
      settledTrace
        .filter(({ type }) => type === "delta" || type === "answer-reset")
        .map(({ type, text }) => (type === "delta" ? text : type)),
      [provisionalSparkyText, "answer-reset", finishedByLuna],
    );
    assert.deepEqual(
      settledTrace
        .at(-1)
        .diagnostics.attempts.map(({ model: attempted }: { model: string }) => attempted),
      [model.id, copilotModel],
    );
    const { chat: recoveredWithTools } = await ok(await call("admin", `/chats/${chat.id}`));
    assert.deepEqual(
      recoveredWithTools.messages.slice(-2).map(({ text }: { text: string }) => text),
      [settledSparkyPrompt, finishedByLuna],
    );
    assert.equal(recoveredWithTools.messages.at(-1)?.reasoning, `${provisionalSparkyText}\n\n`);
    const { answeringModel, fallbackReason, requestedModel } = recoveredWithTools.messages.at(-1);
    assert.deepEqual(
      { answeringModel, fallbackReason, requestedModel },
      {
        answeringModel: { provider: "github-copilot", id: copilotModel },
        fallbackReason: "timeout",
        requestedModel: { provider: model.provider, id: model.id },
      },
    );
    assert.equal(settledToolResults, 1);
    const failedSdkContinuationRequestId = randomUUID();
    for (const kind of ["sdk", "journal"] as const) {
      failSettledContinuation = kind;
      const previousToolResults: number = settledToolResults;
      const failedContinuation = await call("admin", `/chats/${chat.id}/turns`, {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text: settledSparkyPrompt,
          requestId: kind === "sdk" ? failedSdkContinuationRequestId : randomUUID(),
        },
      });
      const failedStream = await failedContinuation.text();
      assert.ok(!failedStream.includes(privateContinuationDetail));
      const failedTrace = failedStream
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(failedTrace.at(-1).type, "error");
      const failedDetails: ProtectedTurnDiagnostics = failedTrace.at(-1).diagnostics;
      if (kind === "sdk") {
        assert.equal(failedDetails.issue?.reason, "sdk_error");
        assert.match(failedDetails.issue?.summary ?? "", /attempt to recover the answer failed/u);
        assert.deepEqual(
          failedDetails.attempts.map(({ issue }) => issue?.reason),
          ["timeout", "sdk_error"],
        );
      }
      assert.equal(
        settledToolResults,
        previousToolResults + 1,
        "the failed continuation did not replay the tool",
      );
      const runEvidence = await readProtectedTurnToolEvidence(stateDir, failedDetails.runId);
      const diagnostic = runEvidence?.sdkErrorDiagnostic;
      assert.ok(diagnostic, `${kind}: expected an exact-run receipt`);
      assert.match(diagnostic, /^native-sdk:/u);
      assert.ok(!diagnostic.includes(privateContinuationDetail));
      assert.partialDeepStrictEqual(JSON.parse(diagnostic.slice("native-sdk:".length)), {
        provider: "github-copilot",
        model: copilotModel,
        ...(kind === "sdk"
          ? {
              phase: "sdk_session",
              code: "ERR_INVALID_STATE",
              httpStatus: 502,
              message: "Tool-related SDK message withheld.",
            }
          : {
              journal: {
                phase: "journal_publish",
                reason: "projection_mismatch",
                mismatch: "terminal_text",
              },
            }),
      });
    }
    failure = undefined;
    const failedOpen = await call("recipient", `${fallbackPath}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: failedFallbackOpenPrompt,
        requestId: randomUUID(),
      },
    });
    const failedOpenEvents = (await failedOpen.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(failedOpenEvents.at(-1).type, "error");
    const failedOpenRunId = failedOpenEvents.find(({ type }) => type === "start")?.runId;
    assert.ok(failedOpenRunId);
    const failedOpenEvidence = await readProtectedTurnToolEvidence(stateDir, failedOpenRunId);
    const failedOpenDiagnostic = failedOpenEvidence?.sdkErrorDiagnostic;
    assert.ok(failedOpenDiagnostic);
    assert.partialDeepStrictEqual(JSON.parse(failedOpenDiagnostic.slice("native-sdk:".length)), {
      provider: "github-copilot",
      model: copilotModel,
      code: "ERR_INVALID_STATE",
      message: "Exception message withheld.",
    });
    failure = undefined;
    const fallbackRequestId = randomUUID();
    const fallbackTurn = await call("recipient", `${fallbackPath}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: fallbackPrompt,
        requestId: fallbackRequestId,
      },
    });
    const fallbackTrace = await fallbackTurn.text();
    assert.ifError(failure);
    assert.match(fallbackTrace, /"type":"done"/u);
    assert.equal(chatFallbackSparkyRequests, 1, "The first chat 502 must not be retried.");
    assert.equal((await ok(await call("recipient", "/model-fallback"))).sparkyHealth, "down");
    const fallbackDetails: ProtectedTurnDiagnostics = fallbackTrace
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .at(-1).diagnostics;
    assert.equal(fallbackDetails.outcome, "degraded");
    assert.deepEqual(
      fallbackDetails.attempts.map((attempt) => [
        attempt.provider,
        attempt.model,
        attempt.issue?.httpStatus,
      ]),
      [
        ["sparky", model.id, 502],
        ["github-copilot", copilotModel, undefined],
      ],
    );
    assert.notEqual(
      fallbackDetails.attempts[0]?.issue?.summary,
      "Sparky stayed unavailable for one minute.",
    );
    const cachedFallbackRequestId = randomUUID();
    const timedOut = await call("recipient", `${fallbackPath}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: sdkTimeoutPrompt,
        requestId: cachedFallbackRequestId,
      },
    });
    assert.equal(timedOut.status, 200, await timedOut.clone().text());
    const timeoutStream = await timedOut.text();
    assert.ok(!timeoutStream.includes(sdkTimeoutDetail));
    const timeoutEvents = timeoutStream
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const timeoutError = timeoutEvents.find(({ type }) => type === "error");
    assert.equal(timeoutError.code, "model_fallback_unavailable");
    assert.match(
      timeoutError.message,
      /Sparky is unavailable and the replacement model could not answer/u,
    );
    assert.deepEqual(timeoutError.diagnostics.issue, {
      phase: "sdk_session",
      reason: "timeout",
      timeoutMs: 60_000,
      summary: "Stopped: worker timed out after 60 s.",
    });
    assert.deepEqual(
      (timeoutError.diagnostics as ProtectedTurnDiagnostics).attempts.map((attempt) => [
        attempt.provider,
        attempt.model,
        attempt.issue?.reason,
        attempt.issue?.httpStatus,
      ]),
      [["github-copilot", copilotModel, "timeout", undefined]],
    );
    assert.deepEqual(
      (await ok(await call("recipient", `${fallbackPath}/turn-diagnostics`))).diagnostics,
      [timeoutError.diagnostics, fallbackDetails, failedOpenEvents.at(-1).diagnostics],
    );
    failure = undefined;
    const browserDiscoveryReply = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: "github-copilot",
        model: copilotModel,
        text: browserDiscoveryPrompt,
        requestId: randomUUID(),
        account: "server",
      },
    });
    const browserDone = (await browserDiscoveryReply.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .at(-1);
    assert.equal(browserDone.type, "done");
    assert.equal(browserDone.diagnostics.outcome, "complete");
    assert.equal(browserDone.diagnostics.issue, undefined);
    assert.deepEqual(browserDone.diagnostics.browserPreparationFailure, browserPreparationFailure);
    const savedBrowser = await ok(await call("admin", `/chats/${chat.id}/turn-diagnostics`));
    assert.deepEqual(savedBrowser.diagnostics[0], browserDone.diagnostics);
    const timeoutRunId = timeoutEvents.find(({ type }) => type === "start")?.runId;
    assert.ok(timeoutRunId);
    const timeoutEvidence = await readProtectedTurnToolEvidence(stateDir, timeoutRunId);
    assert.match(timeoutEvidence?.sdkErrorDiagnostic ?? "", /Tool-related SDK message withheld/u);
    assert.ok(!timeoutEvidence?.sdkErrorDiagnostic?.includes(sdkTimeoutDetail));
    const catalog = await ok(
      await call("recipient", "/providers/github-copilot/models", {
        method: "POST",
        body: { account: "server" },
      }),
    );
    assert.ok(
      catalog.models.some(
        (choice: { accountGrantId?: string; limitReached?: boolean; resetsAt?: number }) =>
          choice.accountGrantId === grant.id &&
          choice.limitReached &&
          choice.resetsAt === error.resetsAt,
      ),
    );
    assert.ok(
      catalog.models.some(
        (choice: { accountGrantId?: string; limitReached?: boolean }) =>
          !choice.accountGrantId && choice.limitReached === undefined,
      ),
    );
    const grouped = await ok(await call("admin", groupedPath, {}));
    assert.deepEqual(grouped, {
      groups: [
        {
          recipient: grant.recipient,
          grants: [{ ...grant, limits, usage: { uncachedInput: 70, output: 10 } }],
        },
      ],
    });
    await fixture.restart(connectors);
    assert.deepEqual(await ok(await call("admin", groupedPath, {})), grouped);
    await ok(
      await call("admin", limitPath, limitRequest({ uncachedInput24h: null, output24h: null })),
    );
    assert.match(
      await (await copilotTurn("recipient", member.chat.id, grant.id)).text(),
      /Synthetic Copilot reply/u,
    );

    const { automation } = await ok(
      await call("admin", "/automations", {
        method: "POST",
        body: {
          name: "Scheduled native Messages read",
          instructions: "Request the synthetic Messages read.",
          whenToNotify: "Notify for a verified fixture update.",
          agentId: "grogu",
          model: { provider: model.provider, id: model.id },
          contextAccess: "member",
          schedule: { kind: "every", everyMs: 3_600_000 },
        },
      }),
      201,
    );
    const { automation: isolated } = await ok(
      await call("admin", "/automations", {
        method: "POST",
        body: {
          name: "Isolated native catalog proof",
          instructions: "Reply with the isolated result.",
          whenToNotify: "Never",
          agentId: "grogu",
          model: { provider: model.provider, id: model.id },
          contextAccess: "isolated",
          schedule: { kind: "every", everyMs: 3_600_000 },
        },
      }),
      201,
    );
    const scheduled = new Map<string, Parameters<GatewayScheduler["schedule"]>[0]>();
    const researchId = managedResearchId(fixture.id("admin"));
    const originalSchedule = GatewayScheduler.prototype.schedule;
    t.mock.method(
      GatewayScheduler.prototype,
      "schedule",
      function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
        if (
          ![automation.id, isolated.id, researchId].some(
            (id) => input.id === `protected-automation:${id}`,
          )
        ) {
          return originalSchedule.call(this, input);
        }
        scheduled.set(input.id, input);
        return { cancel() {}, async stop() {} };
      },
    );
    await fixture.app.startAutomations(() => {});
    await ok(
      await call("admin", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: { enabled: true },
      }),
    );
    scheduleMessagesRead = true;
    const readsBeforeScheduledRun = messagesReads;
    failure = undefined;
    const scheduledRun = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(scheduledRun && "atMs" in scheduledRun);
    await scheduledRun.run();
    assert.ifError(failure);
    assert.equal(scheduledMessagesRead, true);
    assert.equal(messagesReads, readsBeforeScheduledRun + 1);
    assert.ok(scheduledWorkspaceClosed);
    const { runs: researchRuns } = await ok(
      await call("admin", `/automations/${automation.id}/run-history`, {}),
    );
    const { chat: researchChat } = await ok(
      await call("admin", `/chats/${researchRuns[0].runChatId}`, {}),
    );
    const researchActivity = researchChat.messages
      .flatMap((message: { activity?: { id: string; status: string }[] }) => message.activity ?? [])
      .find(({ id }: { id: string }) => id === "scheduled-research-long-notes");
    assert.equal(researchActivity?.status, "failed");

    scheduleMessagesRead = false;
    finalAnswerOnlyAvailable = true;
    await ok(
      await call("admin", `/automations/${isolated.id}`, {
        method: "PATCH",
        headers: { "if-match": isolated.version },
        body: { enabled: true },
      }),
    );
    const isolatedRun = scheduled.get(`protected-automation:${isolated.id}`);
    assert.ok(isolatedRun && "atMs" in isolatedRun);
    const beforeAutomationClaims = claimedJobs.size;
    assert.equal(
      (
        await call("admin", "/chat-warm", {
          method: "POST",
          body: { provider: model.provider, model: model.id, chatId: chat.id },
        })
      ).status,
      204,
    );
    const timingBeforeIsolated = timingRecords.length;
    await isolatedRun.run();
    assert.ifError(failure);
    const isolatedTiming = timingRecords.slice(timingBeforeIsolated);
    const [isolatedRecord] = isolatedTiming;
    assert.ok(isolatedTiming.length === 1 && isolatedRecord);
    const isolatedMarks = isolatedRecord.marks as Record<string, number>;
    assert.ok(isolatedMarks.replyLastDelta !== undefined && isolatedMarks.doneSent !== undefined);
    assert.equal(protectedWorkerOutcome(isolatedMarks), "cold:NoLookup");
    assert.equal(sawIsolatedTurn, true);
    assert.equal(claimedJobs.size, beforeAutomationClaims, "Scheduled runs never claim a spare.");
    assert.deepEqual(parityLanes, new Set(["owner", "guest", "isolated"]));
    assert.deepEqual(relayValidatedLanes, new Set(["chat", "automation"]));
    const nextIsolated = () => {
      const job = scheduled.get(`protected-automation:${isolated.id}`);
      assert.ok(job && "atMs" in job);
      return job;
    };
    const lastIsolated = async () =>
      (await ok(await call("admin", `/automations/${isolated.id}/run-history`, {}))).runs[0];
    for (const retrySucceeds of [true, false]) {
      const occurrence = nextIsolated();
      disconnectBeforeWorkspaceDispatch = true;
      await occurrence.run();
      const failed = await lastIsolated();
      assert.equal(failed.errorCode, "turn_failed");
      const retry = nextIsolated();
      assert.equal(retry.atMs, failed.finishedAtMs + 1);
      if (retrySucceeds) {
        disconnectBeforeWorkspaceDispatch = false;
      }
      await retry.run();
      disconnectBeforeWorkspaceDispatch = false;
      assert.equal((await lastIsolated()).status, retrySucceeds ? "succeeded" : "failed");
      assert.ok(nextIsolated().atMs - retry.atMs >= 60_000, "Do not queue a third attempt.");
    }
    const dispatched = nextIsolated();
    failIsolatedAfterSend = true;
    await dispatched.run();
    failIsolatedAfterSend = false;
    assert.equal((await lastIsolated()).status, "failed");
    assert.ok(
      nextIsolated().atMs - dispatched.atMs >= 3_600_000,
      "Do not retry after model dispatch.",
    );
    failure = undefined;
    const cutoffRun = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(cutoffRun && "atMs" in cutoffRun);
    const toolsBeforeCutoff = settledToolResults;
    const previousContinuationFailure = failSettledContinuation;
    failSettledContinuation = undefined;
    simulateAutomationOutage = "after-tool";
    settledSparkyFailure = "length";
    await cutoffRun.run();
    simulateAutomationOutage = undefined;
    settledSparkyFailure = undefined;
    failSettledContinuation = previousContinuationFailure;
    const { runs: cutoffRuns } = await ok(
      await call("admin", `/automations/${automation.id}/run-history`, {}),
    );
    assert.ifError(failure);
    assert.equal(settledToolResults, toolsBeforeCutoff + 1);
    assert.equal(stagedCutoffPosts, 1);
    assert.equal(
      cutoffRuns[0]?.status,
      "succeeded",
      "An implicit Luna continuation must finish the run.",
    );
    const { chat: cutoffChat }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${cutoffRuns[0].runChatId}`, {}),
    );
    const cutoffReply = cutoffChat.messages.find(({ role }) => role === "assistant");
    assert.equal(cutoffReply?.text, finishedByLuna);
    assert.equal(cutoffReply?.reasoning, "Checking the saved messages.\n\n");
    const cutoffRunId = cutoffChat.messages.find(({ role }) => role === "assistant")?.runId;
    assert.ok(cutoffRunId);
    await waitForTelemetry(stateDir, cutoffRunId);
    {
      using telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
        readOnly: true,
      });
      const repeats = telemetry
        .prepare(
          `SELECT json_extract(facts_json, '$.earlier_identical_calls') AS earlier
           FROM events WHERE trace_id = ? AND type = 'tool.call'
             AND json_extract(facts_json, '$.tool') = 'search_messages'
           ORDER BY at_ms, earlier`,
        )
        .all(cutoffRunId);
      assert.deepEqual(
        repeats.map(({ earlier }) => earlier),
        [0, 1, 2, 3],
      );
    }
    const { diagnostics: cutoffDiagnostics }: { diagnostics: ProtectedTurnDiagnostics[] } =
      await ok(await call("admin", `/chats/${cutoffChat.id}/turn-diagnostics`));
    assert.deepEqual(
      cutoffDiagnostics[0]?.attempts.map(({ provider: attemptedProvider, issue }) => [
        attemptedProvider,
        issue?.reason,
      ]),
      [
        ["sparky", "no_response"],
        ["github-copilot", undefined],
      ],
    );
    const { chatId: cutoffMainId } = await ok(await call("admin", "/conversations/main", {}));
    const { chat: cutoffMain }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${cutoffMainId}`, {}),
    );
    assert.equal(
      cutoffMain.messages.filter(
        ({ text, automationAlert }) =>
          automationAlert?.runId === cutoffRuns[0].id && text.includes(cutoffPost),
      ).length,
      1,
    );
    const sdkOutageRun = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(sdkOutageRun && "atMs" in sdkOutageRun);
    simulateAutomationOutage = "implicit-first-request";
    await sdkOutageRun.run();
    simulateAutomationOutage = undefined;
    const { runs: implicitOutageRuns } = await ok(
      await call("admin", `/automations/${automation.id}/run-history`, {}),
    );
    assert.equal(
      implicitOutageRuns[0]?.status,
      "succeeded",
      "An automation without a saved fallback must continue on Luna after the outage budget.",
    );
    const requestsBeforeExplicitFallback = automationSparkyRequests;
    failure = undefined;
    const fallbackModel = { provider: "github-copilot", id: otherCopilotModel };
    const { automation: beforeFallback } = await ok(
      await call("admin", `/automations/${automation.id}`, {}),
    );
    await ok(
      await call("admin", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": beforeFallback.version },
        body: { fallbackModel },
      }),
    );
    const { automation: withFallback } = await ok(
      await call("admin", `/automations/${automation.id}`, {}),
    );
    assert.deepEqual(withFallback.fallbackModel, fallbackModel);
    const { automations: listed } = await ok(await call("admin", "/automations", {}));
    assert.deepEqual(
      listed.find(({ id }: { id: string }) => id === automation.id)?.fallbackModel,
      fallbackModel,
    );
    const outageRun = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(outageRun && "atMs" in outageRun);
    simulateAutomationOutage = "first-request";
    await outageRun.run();
    simulateAutomationOutage = undefined;
    assert.ifError(failure);
    assert.equal(automationSparkyRequests, requestsBeforeExplicitFallback + 1);
    const { runs: outageRuns } = await ok(
      await call("admin", `/automations/${automation.id}/run-history`, {}),
    );
    assert.notEqual(outageRuns[0].runChatId, researchRuns[0].runChatId);
    const { chat: outageChat }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${outageRuns[0].runChatId}`, {}),
    );
    assert.ok(
      outageChat.messages.some(
        ({ role, text, status }) =>
          role === "assistant" &&
          status === "complete" &&
          text.includes("Synthetic Copilot reply."),
      ),
      "The first automation 502 must fall back to the saved model without waiting for retries.",
    );
    const { diagnostics: outageDiagnostics }: { diagnostics: ProtectedTurnDiagnostics[] } =
      await ok(await call("admin", `/chats/${outageChat.id}/turn-diagnostics`));
    assert.deepEqual(
      outageDiagnostics[0]?.attempts.map(
        ({ provider: attemptedProvider, model: attempted, issue }) => [
          attemptedProvider,
          attempted,
          issue?.reason,
          issue?.httpStatus,
        ],
      ),
      [
        ["sparky", model.id, "server_error", 502],
        ["github-copilot", otherCopilotModel, undefined, undefined],
      ],
    );
    assert.notEqual(
      outageDiagnostics[0]?.attempts[0]?.issue?.summary,
      "Sparky stayed unavailable for one minute.",
    );
    const laterOutageRun = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(laterOutageRun && "atMs" in laterOutageRun);
    simulateAutomationOutage = "after-output";
    await laterOutageRun.run();
    simulateAutomationOutage = undefined;
    assert.ifError(failure);
    assert.equal(automationSparkyRequests, requestsBeforeExplicitFallback + 3);
    const { runs: laterOutageRuns } = await ok(
      await call("admin", `/automations/${automation.id}/run-history`, {}),
    );
    assert.notEqual(laterOutageRuns[0].runChatId, outageChat.id);
    const { chat: laterOutageChat }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${laterOutageRuns[0].runChatId}`, {}),
    );
    assert.ok(
      laterOutageChat.messages.some(
        ({ status, text }) => status === "complete" && text === "Sparky started. Sparky recovered.",
      ),
      "A short outage after visible output must stay on Sparky.",
    );
    const afterToolRun = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(afterToolRun && "atMs" in afterToolRun);
    const toolsBeforeAutomationOutage = settledToolResults;
    const settledContinuationFailure = failSettledContinuation;
    failSettledContinuation = undefined;
    simulateAutomationOutage = "after-tool";
    settledSparkyFailure = 502;
    await afterToolRun.run();
    simulateAutomationOutage = undefined;
    settledSparkyFailure = undefined;
    failSettledContinuation = settledContinuationFailure;
    assert.ifError(failure);
    assert.equal(settledToolResults, toolsBeforeAutomationOutage + 1);
    const { runs: afterToolRuns } = await ok(
      await call("admin", `/automations/${automation.id}/run-history`, {}),
    );
    assert.notEqual(afterToolRuns[0].runChatId, laterOutageChat.id);
    const { chat: afterToolChat }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${afterToolRuns[0].runChatId}`, {}),
    );
    assert.ok(
      afterToolChat.messages.some(
        ({ status, text }) => status === "complete" && text === finishedByLuna,
      ),
      "A Sparky 502 after a settled tool must continue the same session on the saved fallback.",
    );
    const { diagnostics: afterToolDiagnostics }: { diagnostics: ProtectedTurnDiagnostics[] } =
      await ok(await call("admin", `/chats/${afterToolChat.id}/turn-diagnostics`));
    assert.deepEqual(
      afterToolDiagnostics[0]?.attempts.map(
        ({ provider: attemptedProvider, model: attempted, issue }) => [
          attemptedProvider,
          attempted,
          issue?.reason,
          issue?.httpStatus,
        ],
      ),
      [
        ["sparky", model.id, "server_error", 502],
        ["github-copilot", otherCopilotModel, undefined, undefined],
      ],
    );
    assert.equal(
      afterToolDiagnostics[0]?.attempts[0]?.issue?.summary,
      "Sparky stayed unavailable for one minute.",
    );
    const failedAfterTool = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(failedAfterTool && "atMs" in failedAfterTool);
    const toolsBeforeFailure = settledToolResults;
    simulateAutomationOutage = "after-tool";
    settledSparkyFailure = 502;
    failSettledContinuation = "sdk";
    await failedAfterTool.run();
    simulateAutomationOutage = undefined;
    settledSparkyFailure = undefined;
    failSettledContinuation = undefined;
    failure = undefined;
    const { runs: failedAfterToolRuns } = await ok(
      await call("admin", `/automations/${automation.id}/run-history`, {}),
    );
    assert.equal(failedAfterToolRuns[0]?.status, "failed");
    assert.equal(settledToolResults, toolsBeforeFailure + 1);
    const nextAfterTool = scheduled.get(`protected-automation:${automation.id}`);
    assert.ok(nextAfterTool && "atMs" in nextAfterTool);
    assert.ok(nextAfterTool.atMs - failedAfterTool.atMs >= 3_600_000);
    const { chat: researchSide } = await ok(
      await call("admin", `/chats/${chat.id}/side`, {
        method: "POST",
        body: { requestId: randomUUID() },
      }),
      201,
    );
    const sideRequestId = randomUUID();
    assert.equal(
      (
        await call("admin", "/chat-warm", {
          method: "POST",
          body: { provider: model.provider, model: model.id, chatId: researchSide.id },
        })
      ).status,
      204,
    );
    const sideTurn = await call("admin", `/chats/${researchSide.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "Add a research topic in this side chat.",
        requestId: sideRequestId,
      },
    });
    assert.equal(sideTurn.status, 200);
    const sideStream = await sideTurn.text();
    assert.ifError(failure);
    assert.match(sideStream, /"type":"done"/u);
    assert.ok(claimedRequests.has(sideRequestId), "Side chat must claim its restored worker.");
    assert.ok(turnsOnClaimedJobs.has(sideRequestId), "Side chat must use the claimed job.");
    const { chat: savedSide }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${researchSide.id}`, {}),
    );
    const sideReply = savedSide.messages.findLast(
      ({ role, status }) => role === "assistant" && status === "complete",
    );
    assert.ok(sideReply);
    const returnInput = { requestId: randomUUID(), messageIds: [sideReply.id] };
    const returnSide = async (): Promise<ProtectedReturnSideChatResponse> =>
      ok(
        await call("admin", `/chats/${researchSide.id}/side/return`, {
          method: "POST",
          body: returnInput,
        }),
      );
    const returned = await returnSide();
    assert.equal(returned.parent.id, chat.id);
    assert.equal(returned.message.sideNote?.chatId, researchSide.id);
    assert.equal(returned.message.text, sideReply.text.trim());
    assert.deepEqual(await returnSide(), returned);
    const { chat: savedParent }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${chat.id}`, {}),
    );
    assert.deepEqual(
      savedParent.messages.filter(({ sideNote }) => sideNote?.chatId === researchSide.id),
      [returned.message],
    );
    const {
      automationId,
      version: researchVersion,
      enabled: researchEnabled,
    } = await ok(await call("admin", "/research", {}));
    assert.equal(automationId, researchId);
    const patchResearch = (version: string, enabled: boolean) =>
      call("admin", `/automations/${researchId}`, {
        method: "PATCH",
        headers: { "if-match": version },
        body: { enabled },
      }).then(ok);
    const pausedVersion = researchEnabled
      ? (await patchResearch(researchVersion, false)).automation.version
      : researchVersion;
    await patchResearch(pausedVersion, true);
    const researchRun = scheduled.get(`protected-automation:${researchId}`);
    assert.ok(researchRun && "atMs" in researchRun);
    workspaceOpenError = new MemberWorkerFailure("not-ready", "workspace.open");
    await researchRun.run();
    workspaceOpenError = undefined;
    failure = undefined;
    const { runs: unavailableResearch } = await ok(
      await call("admin", `/automations/${researchId}/run-history`, {}),
    );
    assert.equal(unavailableResearch[0]?.status, "failed");
    const researchRetry = scheduled.get(`protected-automation:${researchId}`);
    assert.ok(researchRetry && "atMs" in researchRetry);
    assert.equal(researchRetry.atMs, unavailableResearch[0].finishedAtMs + 60_000);
    await researchRetry.run();
    assert.ifError(failure);
    if (!sawManagedResearchTurn) {
      const { runs } = await ok(await call("admin", `/automations/${researchId}/run-history`, {}));
      assert.fail(`Research did not reach the worker: ${JSON.stringify(runs)}`);
    }
    const dueCall = managedResearchCalls?.calls.find(({ operation }) => operation === "due");
    assert.notEqual(managedResearchDueCount, undefined);
    assert.equal(dueCall?.requestedLimit, 3);
    assert.equal(dueCall?.returnedCount, managedResearchDueCount);
    assert.equal(dueCall?.status, "done");
    assert.doesNotMatch(JSON.stringify(dueCall), /native-research|Synthetic native research/u);
    assert.deepEqual(
      managedResearchCalls?.calls
        .filter(({ operation }) => operation === "record_check")
        .map(({ status }) => status),
      ["done", "done"],
    );
    for (let turn = 0; turn < 2; turn++) {
      const checkResponse = await call("admin", `/chats/${researchSide.id}/turns`, {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text: "Record a check in this side chat.",
          requestId: randomUUID(),
        },
      });
      assert.match(await checkResponse.text(), /Synthetic research reply/u);
      assert.ifError(failure);
    }

    for (const disconnected of [false, true]) {
      disconnectAfterPartialOutput = disconnected;
      const partialRequestId = randomUUID();
      const { chat: partialChat } = await ok(
        await call("admin", "/chats", { method: "POST", body: {} }),
      );
      const partial = await call("admin", `/chats/${partialChat.id}/turns`, {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text: partialFailurePrompt,
          requestId: partialRequestId,
        },
      });
      assert.equal(partial.status, 200);
      const partialBody = await partial.text();
      failure = undefined;
      assert.match(partialBody, /Synthetic partial response\./u);
      assert.doesNotMatch(partialBody, /private transport detail/u);
      const partialEvents = partialBody
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const partialStart = partialEvents.find(({ type }) => type === "start");
      const partialError = partialEvents.find(({ type }) => type === "error");
      assert.equal(
        partialError.code,
        disconnected ? "script_worker_failed" : "model_fallback_unavailable",
      );
      assert.equal(partialError.diagnostics.runId, partialStart.runId);
      assert.notEqual(partialStart.runId, partialRequestId);
      const expectedIssue = disconnected
        ? { phase: "worker", reason: "worker_died", summary: "The private worker disconnected." }
        : {
            phase: "stream",
            reason: "stream_error",
            summary: "The response stopped after the model began answering.",
          };
      assert.deepEqual(partialError.diagnostics.issue, expectedIssue);
      const attempts = (partialError.diagnostics as ProtectedTurnDiagnostics).attempts;
      assert.deepEqual(
        attempts
          .slice(disconnected ? -1 : 0)
          .map((attempt) => [attempt.provider, attempt.issue?.reason]),
        disconnected
          ? [["github-copilot", "worker_died"]]
          : [
              ["sparky", "overloaded"],
              ["github-copilot", "stream_error"],
            ],
      );
    }
    await setPlatformFallback(false);

    await accounts.revoke({
      profileId: fixture.id("recipient"),
      assertCurrent() {},
      async revalidate() {},
    });
    assert.equal(
      (await call("admin", `/model-accounts/grants/${grant.id}`, { method: "DELETE" })).status,
      204,
    );
    const revokedLuna = await copilotTurn("recipient", member.chat.id, grant.id);
    assert.equal(revokedLuna.status, 403);
    assert.equal(await fixture.errorCode(revokedLuna), "model_account_grant_revoked");
    expectDelegatedGithub = true;
    const delegatedSparky = await call("recipient", `/chats/${member.chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "Synthetic member question.",
        requestId: randomUUID(),
      },
    });
    assert.match(await delegatedSparky.text(), /Synthetic member reply/u);
    assert.ifError(failure);
    const restartedGrant = await ok(
      await call("admin", "/model-accounts/grants", {
        method: "POST",
        body: {
          recipientPersonId: fixture.id("recipient"),
          provider: "github-copilot",
          modelId: copilotModel,
          regrantId: grant.id,
        },
      }),
    );
    assert.equal(restartedGrant.grant.id, grant.id);

    async function checkSharedModel() {
      const patch = {
        method: "PUT",
        body: { defaultModel: { provider: "github-copilot", id: copilotModel } },
      };
      assert.equal((await call("second", "/model-fallback", patch)).status, 403);
      const sharedStatus = await ok(await call("admin", "/model-fallback", patch));
      assert.equal(sharedStatus.defaultModel.provider, patch.body.defaultModel.provider);
      assert.equal(sharedStatus.defaultModel.id, copilotModel);
      assert.equal(sharedStatus.defaultModel.label, copilotModel);
      assert.ok(sharedStatus.defaultModel.attachments);
      assert.ok(sharedStatus.defaultModel.thinking?.levels.length);
      assert.equal(sharedStatus.defaultModel.thinking?.default, "medium");
      assert.equal(sharedStatus.defaultModel.contextSizes?.default, 128_000);
      assert.equal(sharedStatus.enabled, false);
      const defaults = await ok(await call("second", "/account/model-defaults"));
      assert.deepEqual(defaults, {
        chat: null,
        automation: null,
        sharedChat: null,
        sharedChatModel: sharedStatus.defaultModel,
      });
      const sharedModel = {
        provider: defaults.sharedChatModel.provider,
        model: defaults.sharedChatModel.id,
        account: "server",
        accountGrantId: PROTECTED_SHARED_CHAT_ACCOUNT_ID,
      };
      const sharedInput = () => ({
        ...sharedModel,
        text: "Synthetic quota question.",
        requestId: randomUUID(),
      });
      expectSharedWarm = true;
      await ok(await call("second", "/me", {}));
      await sharedPreparedOpen.promise;
      const firstShared = sharedInput();
      const lookupsBeforeSharedSend = catalogLookups;
      const sharedTurn = await call("second", "/first-turns", {
        method: "POST",
        body: firstShared,
      });
      assert.equal(sharedTurn.status, 200);
      const sharedStream = await sharedTurn.text();
      assert.match(sharedStream, /Synthetic Copilot reply/u);
      assert.ifError(failure);
      assert.deepEqual(sentSharedSettings.get(firstShared.requestId), {
        reasoningEffort: "medium",
        contextTier: "default",
      });
      assert.ok(
        claimedRequests.has(firstShared.requestId),
        "Fresh Send must claim the shared spare.",
      );
      assert.equal(
        catalogLookups,
        lookupsBeforeSharedSend,
        "Fresh Send must not resolve the catalog.",
      );
      const sharedChatId = sharedStream
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find(({ type }) => type === "start")?.chatId;
      assert.ok(sharedChatId);
      await sharedPreparedRestore.promise;
      const memberChoices = { thinking: "high", contextSize: 256_000 };
      const updateSharedChoices = async (sharedChat: typeof memberChoices | null) =>
        ok(
          await call("second", "/account/model-defaults", { method: "PUT", body: { sharedChat } }),
        );
      assert.deepEqual(await updateSharedChoices(memberChoices), {
        ...defaults,
        sharedChat: memberChoices,
      });
      const nextShared = sharedInput();
      const lookupsBeforeReopenedSend = catalogLookups;
      const reopenedShared = await call("second", `/chats/${sharedChatId}/turns`, {
        method: "POST",
        body: nextShared,
      });
      assert.match(await reopenedShared.text(), /Synthetic Copilot reply/u);
      assert.ifError(failure);
      assert.deepEqual(sentSharedSettings.get(nextShared.requestId), {
        reasoningEffort: "high",
        contextTier: "long_context",
      });
      assert.ok(
        claimedRequests.has(nextShared.requestId),
        "The next Send must claim the shared worker prepared after settlement.",
      );
      assert.equal(
        catalogLookups,
        lookupsBeforeReopenedSend,
        "Reopened Send must not resolve the catalog.",
      );
      const grantsBeforeSharedTurn = await ok(await call("admin", groupedPath, {}));
      const recipientSharedTurn = await call("recipient", "/first-turns", {
        method: "POST",
        body: sharedInput(),
      });
      assert.match(await recipientSharedTurn.text(), /Synthetic Copilot reply/u);
      assert.ifError(failure);
      assert.deepEqual(await ok(await call("admin", groupedPath, {})), grantsBeforeSharedTurn);
      const overridden = { ...sharedInput(), thinking: "low", contextSize: 128_000 };
      assert.match(
        await (
          await call("second", `/chats/${sharedChatId}/turns`, {
            method: "POST",
            body: overridden,
          })
        ).text(),
        /Synthetic Copilot reply/u,
      );
      assert.deepEqual(sentSharedSettings.get(overridden.requestId), {
        reasoningEffort: "low",
        contextTier: "default",
      });
      await ok(
        await call("admin", "/model-fallback", {
          method: "PUT",
          body: { defaultModel: { provider: "github-copilot", id: otherCopilotModel } },
        }),
      );
      const switched = await ok(await call("second", "/account/model-defaults"));
      assert.equal(switched.sharedChatModel.id, otherCopilotModel);
      assert.equal(switched.sharedChat, null);
      const switchedTurn = { ...sharedInput(), model: otherCopilotModel };
      assert.match(
        await (
          await call("second", `/chats/${sharedChatId}/turns`, {
            method: "POST",
            body: switchedTurn,
          })
        ).text(),
        /Synthetic Copilot reply/u,
      );
      assert.deepEqual(sentSharedSettings.get(switchedTurn.requestId), {
        reasoningEffort: "medium",
        contextTier: undefined,
      });
      const automationCatalog = await ok(await call("second", "/automations/catalog"));
      assert.ok(
        automationCatalog.models.every(
          ({ accountGrantId }: { accountGrantId?: string }) =>
            accountGrantId !== PROTECTED_SHARED_CHAT_ACCOUNT_ID,
        ),
      );
      await ok(
        await call("admin", "/model-fallback", { method: "PUT", body: { defaultModel: null } }),
      );
      const clearedInput = sharedInput();
      const cleared = await call("second", "/first-turns", {
        method: "POST",
        body: clearedInput,
      });
      assert.equal(cleared.status, 403);
      assert.equal(await fixture.errorCode(cleared), "model_account_grant_unavailable");

      await waitForTelemetry(stateDir, { requestId: clearedInput.requestId });
      {
        using telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
          readOnly: true,
        });
        const grantRefusal = telemetry
          .prepare(`
          SELECT traces.outcome, events.phase, events.reason, events.http_status
          FROM traces JOIN events USING (trace_id)
          WHERE traces.request_id = ? AND events.type = 'send.failed'
        `)
          .get(clearedInput.requestId);
        assert.deepEqual(grantRefusal && { ...grantRefusal }, {
          outcome: "refused",
          phase: "provider_request",
          reason: "model_unavailable",
          http_status: 403,
        });
      }

      // An existing owner preference still supplies the smaller default when startup refresh fails.
      assert.equal(
        (
          await setCanonicalUserPreferences(
            fixture.id("admin"),
            {
              [sharedChatModelDefaultPreference]: {
                ...sharedStatus.defaultModel,
                contextSizes: { ...sharedStatus.defaultModel.contextSizes, default: 256_000 },
              },
            },
            { env: fixture.chats.env, requireExactProfile: true },
          )
        )?.ok,
        true,
      );
      const startupCatalogFailed = Promise.withResolvers<void>();
      rejectNextCatalog = startupCatalogFailed.resolve;
      await fixture.restart({ startAutomations: false });
      await startupCatalogFailed.promise;
      const recovered = await ok(await call("second", "/account/model-defaults"));
      assert.equal(recovered.sharedChatModel.contextSizes.default, 128_000);
      assert.deepEqual(recovered.sharedChat, memberChoices);
      contextSizes = { ...contextSizes, options: [192_000, 384_000], default: 384_000 };
      const recoveredTurn = sharedInput();
      assert.match(
        await (
          await call("second", `/chats/${sharedChatId}/turns`, {
            method: "POST",
            body: recoveredTurn,
          })
        ).text(),
        /Synthetic Copilot reply/u,
      );
      assert.deepEqual(sentSharedSettings.get(recoveredTurn.requestId), {
        reasoningEffort: "high",
        contextTier: "default",
      });
      const refreshed = await ok(await call("second", "/account/model-defaults"));
      assert.equal(refreshed.sharedChatModel.contextSizes.default, 192_000);
      assert.deepEqual(refreshed.sharedChat, { thinking: "high" });
      assert.equal((await updateSharedChoices(null)).sharedChat, null);
    }

    const { chatId: ownerMainId } = await ok(await call("admin", "/conversations/main", {}));
    const booked = await call("admin", `/chats/${ownerMainId}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: bookingConfirmation,
        requestId: randomUUID(),
      },
    });
    const bookedStream = await booked.text();
    assert.ifError(failure);
    assert.equal(booked.status, 200);
    assert.match(bookedStream, /the seat watch has stopped/u);
    assert.equal(
      (await call("admin", "/research/topics/native-research?lane=member", {})).status,
      404,
    );
    const { outcomes }: { outcomes: ProtectedTopicOutcome[] } = await ok(
      await call("admin", "/research/outcomes", {}),
    );
    const bookingOutcome = outcomes.find(({ topicId }) => topicId === "native-research");
    assert.ok(bookingOutcome);
    assert.equal(bookingOutcome.outcome, "evidence-completed");
    assert.equal(bookingOutcome.summary, bookingConfirmation);

    const toolValidationRequestId = randomUUID();
    const toolValidationTurn = await call("admin", `/chats/${ownerMainId}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: invalidToolPrompt,
        requestId: toolValidationRequestId,
      },
    });
    assert.match(await toolValidationTurn.text(), /The test tools rejected their input\./u);
    assert.ifError(failure);
    const afterFileFailure = await ok(await call("admin", `/chats/${ownerMainId}`, {}));
    // Main also receives automation alerts, so select the reply by this turn's run.
    const mainMessages = afterFileFailure.chat.messages as ProtectedMessage[];
    const toolValidationRunId = mainMessages.find(
      ({ requestId }) => requestId === toolValidationRequestId,
    )?.runId;
    assert.ok(toolValidationRunId);
    const fileFailureReply = mainMessages.find(
      ({ role, runId }) => role === "assistant" && runId === toolValidationRunId,
    );
    assert.partialDeepStrictEqual(
      fileFailureReply?.activity?.find(({ id }) => id === missingFileCallId),
      { status: "failed", detail: { reason: "path_not_found", action: "read" } },
    );
    const enabledVersion = (await ok(await call("admin", "/research", {}))).version;
    const disabled = await patchResearch(enabledVersion, false);
    await patchResearch(disabled.automation.version, true);
    const releaseRun = scheduled.get(`protected-automation:${researchId}`);
    assert.ok(releaseRun && "atMs" in releaseRun);
    releaseDuringResearch = true;
    const running = Promise.resolve(releaseRun.run());
    await Promise.race([
      releaseStreamEntered.promise,
      running.then(() => assert.fail("Research never entered the in-flight provider exchange.")),
    ]);
    await Promise.all([fixture.app.drainUserRequests(undefined, "release"), running]);
    await fixture.restart({ ...connectors, startAutomations: false });
    using telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
      readOnly: true,
    });
    const continuationBlock = telemetry
      .prepare(`
        SELECT json_extract(facts_json, '$.model') AS model,
               json_extract(facts_json, '$.sparky_continuation_blocked') AS gate
        FROM traces JOIN events USING (trace_id)
        WHERE traces.request_id = ? AND events.type = 'model.request' AND gate IS NOT NULL
      `)
      .all(failedSdkContinuationRequestId);
    assert.deepEqual(
      continuationBlock.map(({ model: recordedModel, gate }) => ({ model: recordedModel, gate })),
      [{ model: copilotModel, gate: "recovery_failed" }],
    );
    const readToolEvents = telemetry.prepare(`
      SELECT events.*, json_extract(facts_json, '$.tool') AS tool,
             json_extract(facts_json, '$.status') AS status
      FROM traces JOIN events USING (trace_id)
      WHERE traces.request_id = ? AND events.type = 'tool.call'
    `);
    const settledToolEvents = readToolEvents.all(settledSparkyRequestId);
    assert.ok(setupProposalRequestId);
    const invalidProposalEvents = readToolEvents
      .all(setupProposalRequestId)
      .filter(({ tool, status }) => tool === "automations_propose" && status === "failed");
    assert.partialDeepStrictEqual(
      invalidProposalEvents.map(({ facts_json }) => JSON.parse(String(facts_json))),
      [
        { action: "edit", argument_code: "type", argument_location: "edit.model" },
        { action: "create", argument_code: "required", argument_location: "create.howToCheck" },
        {
          action: "create",
          outcome: "refused",
          argument_code: "invalid_value",
          argument_field: "expr",
          argument_location: "schedule.expr",
        },
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(invalidProposalEvents),
      /synthetic-private-model-value|synthetic-private-invalid-cron/u,
    );
    const invalidToolEvents = readToolEvents.all(toolValidationRequestId);
    const failedMessagesRead = invalidToolEvents
      .map(({ facts_json }) => JSON.parse(String(facts_json)))
      .find(({ cause_code }) => cause_code === "read-failed");
    assert.partialDeepStrictEqual(failedMessagesRead, {
      tool: "search_messages",
      status: "failed",
      failure_stage: "host",
      cause_code: "read-failed",
    });
    assert.doesNotMatch(
      JSON.stringify(invalidToolEvents),
      /Synthetic private reader exception|synthetic failed Messages query/u,
    );
    const futureWindow = invalidToolEvents
      .map(({ facts_json }) => JSON.parse(String(facts_json)))
      .find(({ argument_code }) => argument_code === "future_window");
    assert.partialDeepStrictEqual(futureWindow, {
      cause_code: "future_window",
      argument_field: "since",
      outcome: "refused",
      failure_stage: "host",
    });
    assert.deepEqual(
      invalidToolEvents
        .filter(
          ({ tool, status }) =>
            status === "failed" && tool !== "file" && tool !== "research_topics",
        )
        .map(({ facts_json }) => {
          const facts = JSON.parse(String(facts_json));
          return [facts.tool, facts.argument_code, facts.argument_field, facts.argument_count];
        })
        .filter(([, code]) => code !== undefined),
      [
        ["search_messages", "pattern", "day", undefined],
        ["search_messages", "future_window", "since", undefined],
        ["calendar_list_events", "additionalProperties", "unknown_field", 2],
      ],
    );
    const researchValidationEvent = invalidToolEvents.find(
      ({ tool }) => tool === "research_topics",
    );
    assert.partialDeepStrictEqual(JSON.parse(String(researchValidationEvent?.facts_json)), {
      action: "lookup",
      failure_stage: "host",
      argument_code: "additionalProperties",
      argument_field: "unknown_field",
      argument_location: "root",
    });
    const fileEvents = invalidToolEvents
      .filter(({ tool }) => tool === "file")
      .map(({ facts_json }) => JSON.parse(String(facts_json)));
    assert.partialDeepStrictEqual(fileEvents, [
      {
        action: "create",
        status: "failed",
        argument_code: "pattern",
        argument_field: "filename",
        argument_location: "filename",
      },
      {
        action: "create",
        status: "failed",
        argument_code: "additionalProperties",
        argument_field: "unknown_field",
      },
      { action: "create", status: "done" },
      { action: "update", status: "failed" },
      { operation: "read", status: "failed" },
    ]);
    const fileFailureEvent = invalidToolEvents.find(({ reason }) => reason === "path_not_found");
    assert.equal(fileFailureEvent?.reason, "path_not_found");
    assert.partialDeepStrictEqual(JSON.parse(String(fileFailureEvent?.facts_json)), {
      operation: "read",
      status: "failed",
      failure_stage: "host",
      host_failure_code: "not_found",
    });
    assert.doesNotMatch(JSON.stringify(fileFailureEvent), new RegExp(missingFileId, "u"));
    assert.doesNotMatch(
      JSON.stringify(invalidToolEvents),
      /synthetic bad day|2999-12-30|privateTestField|secondTestField|privateResearchField|synthetic private value|synthetic invalid name|unsupportedFixtureField/u,
    );
    const browserToolEvent = readToolEvents
      .all(browserEvidenceRequestId)
      .find(({ tool }) => tool === "browser_click");
    assert.ok(browserToolEvent);
    assert.partialDeepStrictEqual(JSON.parse(String(browserToolEvent.facts_json)), {
      browser_stage: "click",
      browser_cause: "navigation-timeout",
    });
    assert.doesNotMatch(String(browserToolEvent.facts_json), /example\.com|Log in/u);
    assert.deepEqual(
      settledToolEvents.map((event) => [event.tool, event.status]),
      [["search_messages", "done"]],
    );
    const searchEvent = invalidToolEvents.find(
      ({ tool, status }) => tool === "search_messages" && status === "done",
    );
    assert.partialDeepStrictEqual(JSON.parse(String(searchEvent?.facts_json)), {
      messages_mode: "search",
      messages_explicit_dates: false,
      messages_truncated: true,
      outcome: "truncated",
    });
    assert.doesNotMatch(String(searchEvent?.facts_json), /synthetic private query/u);
    assert.partialDeepStrictEqual(JSON.parse(String(settledToolEvents[0]?.facts_json)), {
      messages_mode: "list",
      messages_explicit_dates: true,
      messages_truncated: false,
    });
    assert.doesNotMatch(
      JSON.stringify(settledToolEvents),
      /Synthetic message body|synthetic@example\.invalid|today/u,
    );
    const fallbackModelEvents = telemetry
      .prepare(`
        SELECT json_extract(facts_json, '$.provider') AS provider,
               json_extract(facts_json, '$.model') AS model,
               json_extract(facts_json, '$.observation') AS observation,
               json_extract(facts_json, '$.wire_link') AS wire_link,
               json_extract(facts_json, '$.failure_kind') AS failure_kind,
               json_extract(facts_json, '$.attempt_id') AS attempt_id,
               json_extract(facts_json, '$.request_id') AS request_id,
               http_status
        FROM traces JOIN events USING (trace_id)
        WHERE traces.request_id = ? AND events.type = 'model.request'
        ORDER BY provider, observation
      `)
      .all(fallbackRequestId);
    assert.deepEqual(
      fallbackModelEvents.map((event) => [
        event.provider,
        event.model,
        event.http_status,
        event.observation,
        event.wire_link,
        event.failure_kind,
      ]),
      [
        ["github-copilot", copilotModel, null, "attempt_summary", null, null],
        ["sparky", model.id, 502, "attempt_summary", "unavailable", null],
        ["sparky", model.id, null, "guest_model_call", "unavailable", "transport"],
      ],
    );
    const readAttempts = telemetry.prepare(`
      SELECT event_id, facts_json, events.reason
      FROM traces JOIN events USING (trace_id)
      WHERE traces.request_id = ? AND events.type = 'model.attempt'
      ORDER BY json_extract(facts_json, '$.decision_order')
    `);
    const attempts = readAttempts.all(fallbackRequestId);
    assert.deepEqual(
      attempts.map(({ facts_json }) => {
        const facts = JSON.parse(String(facts_json));
        return [facts.kind, facts.attempt_number, facts.report_status, facts.outcome];
      }),
      [
        ["primary", 1, "reported", "failed"],
        ["fallback", 2, "reported", "completed"],
      ],
    );
    const [primaryAttempt, replacementAttempt] = attempts;
    assert.ok(primaryAttempt && replacementAttempt);
    assert.deepEqual(
      fallbackModelEvents.map(({ attempt_id }) => attempt_id),
      [replacementAttempt.event_id, primaryAttempt.event_id, primaryAttempt.event_id],
    );
    assert.equal(
      fallbackModelEvents.find(({ observation }) => observation === "guest_model_call")?.request_id,
      null,
    );
    const attemptSummary = (requestId: string) =>
      readAttempts.all(requestId).map(({ facts_json, reason }) => {
        const facts = JSON.parse(String(facts_json));
        return [facts.kind, facts.attempt_number, facts.report_status, facts.outcome, reason];
      });
    assert.deepEqual(attemptSummary(settledSparkyRequestId), [
      ["primary", 1, "reported", "failed", "timeout"],
      ["continuation", 2, "reported", "completed", null],
    ]);
    assert.equal(
      JSON.parse(String(settledToolEvents[0]?.facts_json)).attempt_id,
      readAttempts.all(settledSparkyRequestId)[0]?.event_id,
    );
    assert.deepEqual(attemptSummary(cachedFallbackRequestId), [
      ["primary", null, "skipped", null, "cached_outage"],
      ["fallback", 1, "reported", "failed", "timeout"],
    ]);
    assert.deepEqual(attemptSummary(unavailableContinuationRequestId), [
      ["primary", 1, "reported", "failed", "no_response"],
      ["continuation", null, "skipped", null, "fallback_not_started"],
    ]);
    const { runs: releasedRuns } = await ok(
      await call("admin", `/automations/${researchId}/run-history`, {}),
    );
    const released = releasedRuns.find(
      ({ diagnostics }: { diagnostics?: ProtectedTurnDiagnostics }) =>
        diagnostics?.issue?.summary ===
        "Stopped by an Alcove update before the automation could finish.",
    );
    assert.ok(released);
    assert.deepEqual(
      (released.diagnostics as ProtectedTurnDiagnostics).attempts.map(({ issue }) => [
        issue?.reason,
        issue?.summary,
      ]),
      [["interrupted", "Stopped by an Alcove update before the automation could finish."]],
    );

    await setPlatformFallback(true);
    releaseDuringResearch = false;
    failure = undefined;
    failSettledContinuation = undefined;
    settledSparkyFailure = 400;
    const toolsBeforeInvalidRequest = settledToolResults;
    const invalidRequest = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: settledSparkyPrompt,
        requestId: randomUUID(),
      },
    });
    const invalidStream = await invalidRequest.text();
    assert.ok(!invalidStream.includes(providerInvalidArguments));
    const invalidResult = JSON.parse(invalidStream.trim().split("\n").at(-1) ?? "{}");
    assert.equal(invalidResult.type, "done", JSON.stringify(invalidResult));
    assert.equal(invalidResult.diagnostics.attempts[0].issue.reason, "http_error");
    {
      // The exact-run evidence reader only exposes diagnostics for failed turns.
      using database = new DatabaseSync(fixture.databasePath, { readOnly: true });
      const saved = database
        .prepare("SELECT error_diagnostic FROM protected_feedback_runs WHERE id = ?")
        .get(invalidResult.diagnostics.runId);
      const diagnostic = String(saved?.error_diagnostic);
      assert.match(diagnostic, /^native-sdk:/u);
      assert.partialDeepStrictEqual(JSON.parse(diagnostic.slice("native-sdk:".length)), {
        code: "invalid_request_error",
        httpStatus: 400,
        message: "Tool-related SDK message withheld.",
      });
      assert.ok(!diagnostic.includes("synthetic private address"));
    }
    assert.equal(settledToolResults, toolsBeforeInvalidRequest + 1);

    settledSparkyFailure = 503;
    const toolsBeforeOverload = settledToolResults;
    const overload = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: settledSparkyPrompt,
        requestId: randomUUID(),
      },
    });
    const overloadTrace = (await overload.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ifError(failure);
    assert.equal(overloadTrace.at(-1).type, "done");
    const overloadDetails: ProtectedTurnDiagnostics = overloadTrace.at(-1).diagnostics;
    assert.deepEqual(
      overloadDetails.attempts.map(({ model: attempted, issue }) => [
        attempted,
        issue?.reason,
        issue?.httpStatus,
      ]),
      [
        [model.id, "overloaded", 503],
        [copilotModel, undefined, undefined],
      ],
    );
    const { chat: recoveredFromOverload } = await ok(await call("admin", `/chats/${chat.id}`));
    assert.partialDeepStrictEqual(recoveredFromOverload.messages.at(-1), {
      text: finishedByLuna,
      answeringModel: { provider: "github-copilot", id: copilotModel },
      fallbackReason: "overloaded",
    });
    assert.equal(settledToolResults, toolsBeforeOverload + 1);
    settledSparkyFailure = undefined;

    await setPlatformFallback(false);
    await fixture.stop();
    journalJobs.clear();
    claimedJobs.clear();
    bootGeneration = randomUUID();
    await fixture.restart({ ...connectors, startAutomations: false });
    const catalogStarted = Promise.withResolvers<void>();
    const releaseCatalog = Promise.withResolvers<void>();
    cleanup.defer(releaseCatalog.resolve);
    pauseNextCatalog = () => {
      catalogStarted.resolve();
      return releaseCatalog.promise;
    };
    try {
      await ok(await call("admin", `/chats/${chat.id}`));
      await catalogStarted.promise;
      const coldSend = call("admin", `/chats/${chat.id}/turns`, {
        method: "POST",
        body: {
          provider: model.provider,
          model: model.id,
          text: "What was the first question?",
          requestId: randomUUID(),
        },
      });
      const coldResponse = await coldSend;
      const coldStream = await coldResponse.text();
      assert.equal(coldResponse.status, 200, coldStream);
      assert.match(coldStream, /"type":"done"/u);
      assert.ifError(failure);
    } finally {
      releaseCatalog.resolve();
    }
    await prepareProposalModels();
    catalogModelIds = [copilotModel];
    const now = Date.now.bind(Date);
    const refreshClock = t.mock.method(Date, "now", () => now() + 61_000);
    try {
      const { models } = await ok(await call("admin", "/automations/catalog"));
      assert.ok(!models.some(({ id }: { id: string }) => id === otherCopilotModel));
    } finally {
      refreshClock.mock.restore();
    }
    scheduledModelIds = [copilotModel, model.id];
    const refreshed = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: {
        provider: model.provider,
        model: model.id,
        text: "What was the first question?",
        requestId: randomUUID(),
      },
    });
    const refreshedStream = await refreshed.text();
    scheduledModelIds = undefined;
    assert.equal(refreshed.status, 200, refreshedStream);
    assert.match(refreshedStream, /"type":"done"/u);
    assert.equal(proposalToolLists.length, 3);
    assert.notEqual(proposalToolLists[2], proposalToolLists[1]);
    assert.ifError(failure);
  };
}
