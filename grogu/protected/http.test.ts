import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, mkdir, readFile, rm, symlink, watch, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as connectSocket } from "node:net";
import path from "node:path";
import { after, before as beforeTests, mock, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import {
  ProtectedAgentCatalogSchema,
  ProtectedAgentCatalogV1Schema,
  ProtectedAutomationCatalogSchema,
  ProtectedAutomationCatalogV1Schema,
  ProtectedAutomationDeletePreviewSchema,
  ProtectedAutomationDraftValidationSchema,
  ProtectedAutomationListResponseSchema,
  ProtectedAutomationResponseSchema,
  ProtectedChatSchema,
  ProtectedCreateSideChatResponseSchema,
  ProtectedChatResponseSchema,
  ProtectedMeSchema,
  ProtectedMemberArtifactsSchema,
  type ProtectedMemberArtifact,
  type ProtectedActivity,
  type ProtectedFileReference,
  type ProtectedAutomationDraft,
  ProtectedMemoryListResponseSchema,
  ProtectedMemoryReadResponseSchema,
  ProtectedOwnerAutomationInventoryResponseSchema,
  type ProtectedOwnerAutomationInventoryItem,
  PROTECTED_OWNER_AUTOMATION_INVENTORY_CAPABILITY,
  type ProtectedModel,
  type ProtectedMessage,
  type ProtectedPeople,
  ProtectedTurnEventSchema,
  PROTECTED_MODEL_DEFAULTS_CAPABILITY,
} from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import {
  ProtectedDraftRecoveryCatalogSchema,
  ProtectedDraftRecoveryChatSchema,
  ProtectedIntradayAutomationCatalogSchema,
  type ProtectedAuthoringTurnEvent,
  type ProtectedAuthoringTurnRequest,
} from "../../packages/gateway-protocol/src/protected-authoring.js";
import {
  ProtectedAutomationInboxResponseSchema,
  ProtectedAutomationLifecycleListResponseSchema,
} from "../../packages/gateway-protocol/src/protected-automation-results.js";
import { FailoverError } from "../../src/agents/failover/error.js";
import { makeZeroUsageSnapshot } from "../../src/agents/usage.js";
import { CONVERSATION_TITLE_PROMPT } from "../../src/auto-reply/reply/conversation-title.js";
import { createCanvasDocument } from "../../src/canvas/documents.js";
import { appendTranscriptMessages } from "../../src/config/sessions/session-accessor.transcript-turn.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import {
  authorizedUserFilesDirectory,
  createAuthorizedUserFiles,
} from "../../src/infra/authorized-user-files.js";
import {
  areDiagnosticsEnabledForProcess,
  onInternalDiagnosticEvent,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticFailoverEvent,
} from "../../src/infra/diagnostic-events.js";
import { root, walkDirectory } from "../../src/infra/fs-safe.js";
import { bindGithubCopilotToken } from "../../src/plugin-sdk/github-copilot-domain.js";
import { getCommandLaneSnapshot } from "../../src/process/command-queue.js";
import { readActiveOpenClawAgentDatabaseLeasesReadOnly } from "../../src/state/openclaw-agent-db-lease.js";
import { captureOpenClawStateWorkerContext } from "../../src/state/openclaw-state-worker-context.js";
import { createProtectedAutomationWithAdmission } from "../../src/state/protected-automation-operations.js";
import { connectUserModelAccountAsync } from "../../src/state/user-model-account-operations.js";
import {
  getCanonicalUserPreferences,
  setCanonicalUserPreferences,
} from "../../src/state/user-preferences.js";
import {
  ensureCanonicalUserProfileForVerifiedIdentity,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileDisplayName,
} from "../../src/state/user-profile-writes.js";
import {
  createStorageValueEncryption,
  isStorageValueEncrypted,
} from "../../src/storage/encryption.js";
import { captureEnv } from "../../src/test-utils/env.js";
import {
  addProtectedSubject,
  bindProtectedProfile,
  listProtectedAdmissions,
  migrateProtectedSubjects,
} from "./admission-store.js";
import {
  createProtectedAgentCatalog,
  protectedAgentTools,
  protectedResearchAgent,
  type ProtectedAgentExtension,
} from "./agents.js";
import { ALCOVE_BROWSER_TOOL_NAMES } from "./alcove-browser/contract.js";
import { bindProtectedAutomationJobWithAdmission } from "./automation-binding.test-support.js";
import {
  listProtectedAutomationLifecycleRuns,
  readProtectedAutomationLifecycleStorageUsage,
} from "./automation-lifecycle-store.js";
import { readProtectedAutomationResultStorageUsage } from "./automation-results-read.js";
import { commitProtectedAutomationFinishedResult } from "./automation-results-store.js";
import type { ProtectedBrowserBroker } from "./browser/broker.js";
import { canonicalProtectedTurns } from "./canonical-turns.test-support.js";
import { createProtectedChats } from "./chats.js";
import { ProtectedError, publicError } from "./errors.js";
import { createProtectedHttp } from "./http.js";
import type { ProtectedIdentityVerifier } from "./identity.js";
import { createProtectedMemberMemory } from "./member-memory.js";
import { createProtectedScriptBroker } from "./member-scripts.js";
import type { MemberWorkerControl, MemberWorkerRequest } from "./member-worker-contract.js";
import { createProtectedMemoryReview } from "./memory-review.js";
import { withThinking } from "./models.js";
import { createProviderRelay } from "./provider-relay.js";
import { SCRIPT_TOOL_NAMES } from "./script-tools/contract.js";
import { closeProtectedServer } from "./server-close.js";
import { createProtectedServer } from "./server.js";
import { protectedOpenClawConfig } from "./settings.js";
import { createSharingFixture } from "./sharing-fixture.test-support.js";
import { runProtectedSharing } from "./sharing-store.js";
import { travelFixtureAgent } from "./specialist-agent.test-support.js";
import {
  captureProtectedStateWorkerContext,
  prepareProtectedSharedState,
} from "./state-worker-context.js";
import { createProtectedStaticClient } from "./static-client.js";
import { useTestStorageKey } from "./storage-key.test-support.js";
import { installFixtureFetch } from "./test-fetch-guard.js";
import { createCanonicalProtectedTurns } from "./turns.js";
import { listProtectedUsage } from "./usage-store.js";

const protectedCleanupAgent: ProtectedAgentExtension = {
  id: "cleanup",
  name: "Cleanup proof",
  description: "Creates a widget to verify transient file cleanup.",
  instructions: "Create a widget so transient files are cleaned.",
  selectable: true,
};

// The runtime caches the imported object. Keep it stable and scope the sender spy to each test.
const webPushRuntime = {
  generateVAPIDKeys: () => ({ publicKey: "synthetic-public", privateKey: "synthetic-private" }),
  setVapidDetails() {},
  async sendNotification(
    ..._args: Parameters<typeof import("web-push").sendNotification>
  ): Promise<{ statusCode: number }> {
    throw new Error("Web Push is not configured for this test.");
  },
};
const webPushModule = mock.module("web-push", { exports: { default: webPushRuntime } });
after(() => webPushModule.restore());

function mergeRequestHeaders(defaults: HeadersInit, overrides?: HeadersInit): Headers {
  const headers = new Headers(defaults);
  new Headers(overrides).forEach((value, name) => headers.set(name, value));
  return headers;
}

async function storedFilePaths(directory: string): Promise<string[]> {
  const { entries, failedDirs, truncated } = await walkDirectory(directory, {
    symlinks: "skip",
    include: (entry) => entry.kind === "file",
  });
  assert.deepEqual(failedDirs, [], "could not read all fixture directories");
  assert.equal(truncated, false, "incomplete fixture scan");
  return entries.map((entry) => entry.path);
}

void test("the plaintext scan reads nested fixture files but not linked directories", async (t) => {
  const fixture = path.join(sqliteEncryptionStateDir, `scan-${randomUUID()}`);
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const state = path.join(fixture, "state");
  const nested = path.join(state, "nested", ".note");
  const external = path.join(fixture, "external");
  await mkdir(path.dirname(nested), { recursive: true });
  await mkdir(external);
  await writeFile(nested, "stored");
  await writeFile(path.join(external, "outside"), "not stored");
  await symlink(external, path.join(state, "capture"), "dir");
  assert.deepEqual(await storedFilePaths(state), [nested]);
});

void test(
  "Protected turns load skills on request and retain credentials during overflow recovery",
  { timeout: 240_000 },
  async (setup) => {
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    assert.ok(
      stateDir &&
        path.relative(path.resolve(".artifacts"), stateDir).startsWith("protected-proof-"),
    );
    protectedTestStateDirs.add(stateDir);
    const usersDir = path.join(stateDir, "users");
    const workspaceDir = path.join(stateDir, "workspace");
    const agentDir = path.join(stateDir, "agents", "protected", "agent");
    await Promise.all(
      [usersDir, workspaceDir, agentDir].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })),
    );
    const requests: Array<{
      authorization?: string;
      model?: string;
      messages: Array<{ role: string; content?: unknown }>;
      tools?: Array<{ function: { name: string } }>;
    }> = [];
    const requestedPdfBytes = Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n\u00ff",
      "latin1",
    );
    let overflow = false;
    let ordinaryFileId: string;
    let blockedAttachmentKey: { entered: () => void; wait: Promise<void> } | undefined;
    let blockedAutomation: { entered: () => void; wait: Promise<void> } | undefined;
    let proposedNextCheck = false;
    let notifyAutomation: boolean | undefined = true;
    let routineAutomationReport = false;
    const pushDeliveries: Array<{ subscription: unknown; payload: string }> = [];
    setup.mock.method(
      webPushRuntime,
      "sendNotification",
      async (...[subscription, payload]: Parameters<typeof webPushRuntime.sendNotification>) => {
        assert.ok(typeof payload === "string");
        pushDeliveries.push({ subscription, payload });
        return { statusCode: 201 };
      },
    );
    const previousAmbientKey = process.env.SPARKY_API_KEY;
    process.env.SPARKY_API_KEY = "synthetic-ambient-key";
    setup.after(() => {
      if (previousAmbientKey === undefined) {
        delete process.env.SPARKY_API_KEY;
      } else {
        process.env.SPARKY_API_KEY = previousAmbientKey;
      }
    });
    const provider = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push({ ...body, authorization: request.headers.authorization });
        if (request.url === "/v1/messages") {
          response.writeHead(200, { "content-type": "text/event-stream" });
          const event = (type: string, data: unknown) =>
            response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          event("message_start", {
            type: "message_start",
            message: {
              id: "synthetic-anthropic",
              type: "message",
              role: "assistant",
              content: [],
              model: body.model,
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          });
          event("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          });
          event("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Synthetic image answer" },
          });
          event("content_block_stop", { type: "content_block_stop", index: 0 });
          event("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 1 },
          });
          event("message_stop", { type: "message_stop" });
          response.end();
          return;
        }
        const messages = JSON.stringify(body.messages);
        if (blockedAutomation && messages.includes("Summarize synthetic public news.")) {
          blockedAutomation.entered();
          await blockedAutomation.wait;
        }
        if (!overflow && messages.includes("Trigger synthetic overflow")) {
          overflow = true;
          response.writeHead(400, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              error: {
                message:
                  "This model's maximum context length is 32000 tokens. However, your messages resulted in 33000 tokens.",
                code: "context_length_exceeded",
              },
            }),
          );
          return;
        }
        const summary = messages.includes("context summarization assistant");
        const readSkill =
          !summary &&
          messages.includes("Make a travel dashboard") &&
          !body.messages.some((message: { role: string }) => message.role === "tool");
        const proposeCheck =
          !proposedNextCheck &&
          body.tools?.some(
            (tool: { function: { name: string } }) => tool.function.name === "next_check",
          );
        const lastUser = body.messages.findLastIndex(
          (message: { role: string }) => message.role === "user",
        );
        const scriptSteps = [
          { name: "temporary_file_write", arguments: '{"path":"calc.py","text":"print(6 * 7)"}' },
          { name: "script_execute", arguments: '{"language":"python","path":"calc.py"}' },
          { name: "script_status", arguments: "{}" },
          { name: "script_output", arguments: "{}" },
          ...(JSON.stringify(body.messages[lastUser]?.content).includes("requested binary output")
            ? [
                {
                  name: "script_publish",
                  arguments: '{"path":"requested.bin","filename":"requested-script.bin"}',
                },
              ]
            : []),
        ];
        const completedScriptSteps = new Set(
          body.messages
            .slice(lastUser + 1)
            .flatMap(
              (message: { tool_calls?: Array<{ function: { name: string } }> }) =>
                message.tool_calls?.map((call) => call.function.name) ?? [],
            ),
        );
        const scriptStep =
          !summary &&
          JSON.stringify(body.messages[lastUser]?.content ?? "").includes(
            "Prove temporary script delivery",
          )
            ? scriptSteps.find((step) => !completedScriptSteps.has(step.name))
            : undefined;
        const attachmentId = body.messages
          .map((message: { content?: unknown }) =>
            typeof message.content === "string" ? message.content : "",
          )
          .join("\n")
          .match(/"id":"([^"]+)","name":"synthetic-contract.txt"/u)?.[1];
        const readAttachment =
          attachmentId &&
          !body.messages
            .slice(lastUser + 1)
            .some((message: { role: string }) => message.role === "tool");
        const decideNotification =
          notifyAutomation !== undefined &&
          body.tools?.some(
            (tool: { function: { name: string } }) =>
              tool.function.name === "notification_decision",
          ) &&
          !body.messages
            .slice(lastUser + 1)
            .some(
              (message: { role: string; tool_calls?: Array<{ function: { name: string } }> }) =>
                message.role === "assistant" &&
                message.tool_calls?.some((tool) => tool.function.name === "notification_decision"),
            );
        const tryQuietMainPost =
          notifyAutomation === false &&
          body.tools?.some(
            (tool: { function: { name: string } }) => tool.function.name === "sessions_send",
          ) &&
          !completedScriptSteps.has("sessions_send");
        const isolatedFileProof = JSON.stringify(body.messages[lastUser]?.content).includes(
          "Isolated saved-file proof",
        );
        const fileCalls = body.messages
          .slice(lastUser + 1)
          .flatMap(
            (message: { tool_calls?: Array<{ function: { name: string } }> }) =>
              message.tool_calls ?? [],
          )
          .filter((tool: { function: { name: string } }) => tool.function.name === "file");
        const requestedFiles = JSON.stringify(body.messages[lastUser]?.content).includes(
          "Save a requested text file and PDF",
        );
        const saveFile =
          !summary &&
          (isolatedFileProof || requestedFiles) &&
          fileCalls.length < (isolatedFileProof ? 3 : 2);
        if (proposeCheck) {
          proposedNextCheck = true;
        }
        const delta = scriptStep
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `script-${scriptStep.name}`,
                  type: "function",
                  function: scriptStep,
                },
              ],
            }
          : readSkill ||
              proposeCheck ||
              decideNotification ||
              saveFile ||
              readAttachment ||
              tryQuietMainPost
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: saveFile
                      ? `file-call-${fileCalls.length}`
                      : proposeCheck
                        ? "check-call"
                        : decideNotification
                          ? "notify-call"
                          : tryQuietMainPost
                            ? "quiet-main-post"
                            : "skill-call",
                    type: "function",
                    function: saveFile
                      ? {
                          name: "file",
                          arguments: JSON.stringify(
                            isolatedFileProof && fileCalls.length === 1
                              ? { action: "list", scope: "library" }
                              : isolatedFileProof && fileCalls.length === 2
                                ? { action: "read", id: ordinaryFileId }
                                : requestedFiles && fileCalls.length === 1
                                  ? {
                                      action: "create",
                                      filename: "requested.pdf",
                                      encoding: "base64",
                                      content: requestedPdfBytes.toString("base64"),
                                    }
                                  : {
                                      // Matches what models send after provider schema flattening.
                                      action: "create",
                                      filename: "requested.txt",
                                      content: "requested\r\nsaved",
                                      ...(isolatedFileProof ? { attachToChat: false } : {}),
                                    },
                          ),
                        }
                      : readAttachment
                        ? {
                            name: "attachment_read",
                            arguments: JSON.stringify({ id: attachmentId }),
                          }
                        : proposeCheck
                          ? { name: "next_check", arguments: '{"in":"4m"}' }
                          : decideNotification
                            ? {
                                name: "notification_decision",
                                arguments: JSON.stringify({ notify: notifyAutomation }),
                              }
                            : tryQuietMainPost
                              ? {
                                  name: "sessions_send",
                                  arguments: JSON.stringify({
                                    mode: "post",
                                    sessionKey: "main",
                                    operationId: "quiet-synthetic-post",
                                    message: "Synthetic routine check must not appear in Main.",
                                  }),
                                }
                              : { name: "skills_read", arguments: '{"name":"Travel dashboard"}' },
                  },
                ],
              }
            : {
                role: "assistant",
                content: summary
                  ? "Synthetic summary."
                  : body.tools?.some(
                        (tool: { function: { name: string } }) =>
                          tool.function.name === "notification_decision",
                      )
                    ? `[[GROGU_NOTIFICATION]]\n${routineAutomationReport ? "No new updates. Check complete." : "Synthetic answer."}\n[[/GROGU_NOTIFICATION]]`
                    : "Synthetic answer.",
              };
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          `data: ${JSON.stringify({
            id: "synthetic",
            object: "chat.completion.chunk",
            created: 1,
            model: "synthetic",
            choices: [{ index: 0, delta, finish_reason: null }],
          })}\n\n`,
        );
        response.write(
          `data: ${JSON.stringify({
            id: "synthetic",
            object: "chat.completion.chunk",
            created: 1,
            model: "synthetic",
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason:
                  scriptStep ||
                  readSkill ||
                  proposeCheck ||
                  decideNotification ||
                  saveFile ||
                  readAttachment ||
                  tryQuietMainPost
                    ? "tool_calls"
                    : "stop",
              },
            ],
          })}\n\n`,
        );
        response.end("data: [DONE]\n\n");
      })().catch(() => response.destroy());
    });
    const providerOrigin = await listen(provider);
    setup.after(() => close(provider));
    const serviceConfig = protectedOpenClawConfig(
      stateDir,
      fileURLToPath(new URL("../..", import.meta.url)),
    );
    const config: OpenClawConfig = {
      ...serviceConfig,
      agents: {
        ...serviceConfig.agents,
        defaults: {
          ...serviceConfig.agents?.defaults,
          compaction: { mode: "default", keepRecentTokens: 1, postIndexSync: "off" },
        },
        entries: { protected: { workspace: workspaceDir, agentDir } },
      },
      models: {
        mode: "replace",
        providers: {
          sparky: {
            baseUrl: `${providerOrigin}/v1`,
            api: "openai-completions",
            request: { allowPrivateNetwork: true },
            models: [
              {
                id: "synthetic",
                name: "Synthetic",
                reasoning: false,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 32_000,
                maxTokens: 1024,
              },
              {
                id: "synthetic-text",
                name: "Synthetic text",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 32_000,
                maxTokens: 1024,
              },
            ],
          },
          anthropic: {
            baseUrl: providerOrigin,
            api: "anthropic-messages",
            request: { allowPrivateNetwork: true },
            models: [
              {
                id: "synthetic-images",
                name: "Synthetic images",
                reasoning: false,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 32_000,
                maxTokens: 1024,
              },
            ],
          },
        },
      },
    };
    const encryption = createStorageValueEncryption(randomBytes(32));
    setup.after(() => encryption.dispose());
    await prepareProtectedSharedState(stateDir, () => {});
    await addProtectedSubject(stateDir, {
      issuer: "https://synthetic.example",
      subject: "synthetic-discovery",
    });
    await addProtectedSubject(stateDir, {
      issuer: "https://synthetic.example",
      subject: "synthetic-other",
    });
    const origin = "https://family.example";
    const expiresAt = Date.now() + 3_600_000;
    const browserSessions = { opened: 0, open: 0 };
    const browser: ProtectedBrowserBroker = {
      openSession() {
        browserSessions.opened += 1;
        browserSessions.open += 1;
        const unused = async () => ({ status: "unavailable" as const, reason: "synthetic" });
        return {
          bindings: {
            browser: "fresh",
            open: unused,
            snapshot: unused,
            followLink: unused,
            back: unused,
          },
          async close() {
            browserSessions.open -= 1;
          },
        };
      },
      async shutdown() {},
    };
    const scriptOutput = '<script>alert("inert")</script>\n';
    const scriptFileBytes = Buffer.from([0, 255, 0x89, 0x50, 0x4e, 0x47, 13, 10]);
    const scripts = createProtectedScriptBroker({
      enabled: true,
      onCleanupError: (error) => assert.fail(String(error)),
      control: {
        async exchange(request, assertCurrent) {
          assertCurrent();
          let fields: object;
          switch (request.op) {
            case "readiness":
              fields = { ready: true };
              break;
            case "workspace.open":
              fields = { opened: true };
              break;
            case "workspace.write":
              fields = { nextOffset: request.totalBytes, complete: true };
              break;
            case "workspace.execute":
              fields = { accepted: true };
              break;
            case "workspace.status":
              fields = {
                state: "exited",
                settled: true,
                executionSettled: true,
                workspaceClosed: false,
                exitCode: 0,
                textBytes: Buffer.byteLength(scriptOutput),
                textTruncated: false,
              };
              break;
            case "workspace.output":
              fields = {
                data: Buffer.from(scriptOutput).toString("base64"),
                eof: true,
                totalBytes: Buffer.byteLength(scriptOutput),
              };
              break;
            case "workspace.read": {
              assert.equal(request.path, "requested.bin");
              const end = Math.min(scriptFileBytes.length, request.offset + request.limit);
              fields = {
                data: scriptFileBytes.subarray(request.offset, end).toString("base64"),
                eof: end === scriptFileBytes.length,
                totalBytes: scriptFileBytes.length,
              };
              break;
            }
            case "workspace.close":
              fields = { closing: true, settled: true };
              break;
            case "network.exchange":
              fields = { messages: [] };
              break;
            default:
              assert.fail("Unexpected synthetic script worker operation.");
          }
          assertCurrent();
          return {
            version: request.version,
            requestId: request.requestId,
            op: request.op,
            ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
            ...("jobId" in request ? { jobId: request.jobId } : {}),
            ...(request.op === "network.exchange"
              ? { channelId: request.channelId, networkVersion: request.networkVersion }
              : {}),
            ...fields,
          };
        },
      },
    });
    setup.after(() => scripts.shutdown());
    await scripts.start();
    const { publishConfiguredModelRuntimeSnapshots } =
      await import("../../src/gateway/server-startup-model-runtime.js");
    await publishConfiguredModelRuntimeSnapshots({ cfg: config, workspaceDir });
    const canonicalTurnOptions = {
      config,
      workspaceDir,
      agentDir,
      browser,
      models: [
        withThinking({ provider: "sparky", id: "synthetic", label: "Synthetic" }),
        withThinking({ provider: "sparky", id: "synthetic-text", label: "Synthetic text" }),
        withThinking({ provider: "anthropic", id: "synthetic-images", label: "Synthetic images" }),
      ],
      resolveSparkyKey: async () => {
        const blocked = blockedAttachmentKey;
        blockedAttachmentKey = undefined;
        if (blocked) {
          blocked.entered();
          await blocked.wait;
        }
        return "synthetic-request-only-key";
      },
    } satisfies Parameters<typeof createCanonicalProtectedTurns>[0];
    // Production startup (main.ts) warms the Sparky turn runtime before listening; it does not
    // warm this fixture's other synthetic providers.
    const { createProtectedSharedTurnRuntime } = await import("./turn-runtime.js");
    await createProtectedSharedTurnRuntime(
      { config, agentDir, workspaceDir },
      canonicalTurnOptions.models.filter((model) => model.provider === "sparky").slice(0, 1),
    ).warm("protected");
    const appOptions = {
      origin,
      agentExtensions: [travelFixtureAgent],
      accessIssuer: "https://synthetic.example",
      ownerSubject: "synthetic-discovery",
      stateDir,
      usersRoot: await root(usersDir),
      encryption,
      maxChatsPerUser: 3,
      maxFileBytes: 64_000,
      storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
      directory: {
        issuer: "https://synthetic.example",
        allowedSubjects: ["synthetic-discovery", "synthetic-other"],
      },
      verifyIdentity: async (request) => {
        const subject = request.headers.get("x-synthetic-subject") ?? "synthetic-discovery";
        return {
          issuer: "https://synthetic.example",
          subject,
          kind: "human",
          expiresAt,
          sessionId: createHash("sha256").update(`${subject}-session`).digest("hex"),
          assertCurrent() {},
          async revalidate() {},
        };
      },
      turns: createCanonicalProtectedTurns({
        ...canonicalTurnOptions,
        scripts,
      }),
    } satisfies Parameters<typeof createProtectedHttp>[0];
    let app = createProtectedHttp(appOptions);
    setup.after(() => assert.equal(browserSessions.open, 0, "every browser session closes"));
    let server = createProtectedServer(origin, app.fetch);
    let url = await listen(server);
    setup.after(() => closeProtectedServer(server, app, stateDir));
    const call = (route: string, init?: RequestInit) =>
      fetch(`${url}/api/protected/v1${route}`, {
        ...init,
        headers: mergeRequestHeaders({ origin, "content-type": "application/json" }, init?.headers),
      });
    // Keep the 90 s scenario budget separate from starting and warming the listener.
    await setup.test(
      "serves the warmed skill and travel scenario",
      { timeout: 90_000 },
      async (t) => {
        const me = await call("/me");
        assert.equal(me.status, 200, await me.clone().text());
        const { user } = await me.json();
        const pushSubscription = {
          endpoint: "https://push.example.invalid/owner",
          keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
        };
        const subscribed = await call("/admin/push/subscribe", {
          method: "POST",
          body: JSON.stringify(pushSubscription),
        });
        assert.equal(subscribed.status, 200, await subscribed.clone().text());
        const created = await call("/chats", {
          method: "POST",
          body: JSON.stringify({ title: "Skill and travel fixture" }),
        });
        assert.equal(created.status, 200, await created.clone().text());
        const { chat } = await created.json();
        const historicalRequestId = randomUUID();
        const sibling = await call(`/chats/${chat.id}/turns`, {
          method: "POST",
          body: JSON.stringify({
            provider: "sparky",
            text: "Hello",
            requestId: historicalRequestId,
          }),
          headers: { "x-grogu-profile": user.id },
        });
        assert.match(await sibling.text(), /"type":"done"/u);
        assert.doesNotMatch(
          JSON.stringify(requests[0]?.messages),
          /Work like a careful travel planner/u,
        );
        const firstTravel = requests.length;
        const travel = await call(`/chats/${chat.id}/turns`, {
          method: "POST",
          body: '{"provider":"sparky","text":"Make a travel dashboard"}',
          headers: { "x-grogu-profile": user.id },
        });
        assert.match(await travel.text(), /"type":"done"/u);
        const discovery = JSON.stringify(requests[firstTravel]?.messages);
        assert.match(discovery, /Current agent: Grogu \(grogu\)/u);
        const loaded = JSON.stringify(requests[firstTravel + 1]?.messages);
        assert.match(
          discovery,
          /Travel dashboard: Plan a trip step by step and show it as a live HTML travel dashboard/u,
        );
        assert.doesNotMatch(discovery, /Work like a careful travel planner/u);
        assert.match(loaded, /Work like a careful travel planner/u);
        const toolNames = requests[firstTravel]?.tools?.map((tool) => tool.function.name);
        assert.ok(toolNames);
        assert.ok(toolNames.includes("skills_read"));
        assert.ok(toolNames.includes("file"));
        assert.ok(!toolNames.includes("create_artifact"));
        assert.ok(ALCOVE_BROWSER_TOOL_NAMES.every((name) => toolNames.includes(name)));
        const allowedTools = new Set<string>([
          "route_to_agent",
          "research_topics",
          ...protectedAgentTools,
          ...ALCOVE_BROWSER_TOOL_NAMES,
          ...SCRIPT_TOOL_NAMES,
        ]);
        assert.ok(toolNames.every((name) => allowedTools.has(name)));

        const sharedToolPrefix = (request: (typeof requests)[number] | undefined) => {
          const prompt = request?.messages.find(({ role }) => role === "system")?.content;
          assert.ok(typeof prompt === "string");
          const start = prompt.indexOf("# Alcove");
          const end = prompt.indexOf("## Context access", start);
          assert.ok(start >= 0 && end > start);
          const names = request?.tools?.map((tool) => tool.function.name) ?? [];
          assert.ok(names.includes("script_execute") && names.includes("temporary_file_write"));
          return prompt.slice(start, end);
        };
        const chatPrefix = sharedToolPrefix(requests[firstTravel]);
        const main = await call("/conversations/main", {
          headers: {
            "x-alcove-capabilities": "automation-conversations-v1",
            "x-grogu-profile": user.id,
          },
        });
        assert.equal(main.status, 200, await main.clone().text());
        const { chatId: mainChatId } = await main.json();
        const mainRequestStart = requests.length;
        const mainTurn = await call(`/chats/${mainChatId}/turns`, {
          method: "POST",
          headers: { "x-grogu-profile": user.id },
          body: '{"provider":"sparky","text":"Hello from Main"}',
        });
        assert.match(await mainTurn.text(), /"type":"done"/u);
        assert.equal(sharedToolPrefix(requests[mainRequestStart]), chatPrefix);

        const fileHeaders = { "x-grogu-profile": user.id, "x-alcove-capabilities": "files-v1" };
        const requestedFile = await call(`/chats/${chat.id}/turns`, {
          method: "POST",
          headers: fileHeaders,
          body: '{"provider":"sparky","text":"Save a requested text file and PDF"}',
        });
        const fileTrace = await requestedFile.text();
        assert.match(fileTrace, /"type":"done"/u);
        const fileEvents = fileTrace
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "file");
        assert.equal(fileEvents.length, 2, fileTrace);
        ordinaryFileId = fileEvents[0].file.id;
        const requestedDownload = await call(`/artifacts/${fileEvents[0].file.id}/download`, {
          headers: { ...fileHeaders, "if-match": fileEvents[0].file.version },
        });
        assert.equal(requestedDownload.status, 200, await requestedDownload.clone().text());
        assert.equal(await requestedDownload.text(), "requested\r\nsaved");
        const pdfDownload = await call(`/artifacts/${fileEvents[1].file.id}/download`, {
          headers: { ...fileHeaders, "if-match": fileEvents[1].file.version },
        });
        assert.equal(pdfDownload.status, 200, await pdfDownload.clone().text());
        assert.deepEqual(Buffer.from(await pdfDownload.arrayBuffer()), requestedPdfBytes);
        const legacyHistory = await (await call(`/chats/${chat.id}`)).json();
        assert.ok(
          legacyHistory.chat.messages.every(
            (message: { files?: unknown }) => message.files === undefined,
          ),
        );
        const attachmentHeaders = {
          "x-grogu-profile": user.id,
          "x-alcove-capabilities": "chat-attachments-v1,side-chats-v1,sharing-v1",
        };
        const attachmentCall = (route: string, init?: RequestInit) =>
          call(route, {
            ...init,
            headers: mergeRequestHeaders(attachmentHeaders, init?.headers),
          });
        const attachmentMe = await (await attachmentCall("/me")).json();
        assert.equal(attachmentMe.capabilities.attachments.maxTotalBytes, 64_000);
        assert.equal(
          attachmentMe.models.find((model: ProtectedModel) => model.id === "synthetic").attachments
            .maxImages,
          2,
        );
        const attachmentCreated = await attachmentCall("/chats", { method: "POST", body: "{}" });
        assert.equal(attachmentCreated.status, 200);
        const attachmentChat = (await attachmentCreated.json()).chat.id;
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
        const image = { name: "synthetic.png", mimeType: "image/png", data: png };
        const sendAttachments = (
          attachments: unknown[],
          extra: Record<string, unknown> = {},
          headers: Record<string, string> = {},
        ) =>
          attachmentCall(`/chats/${attachmentChat}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              requestId: randomUUID(),
              text: "",
              provider: "sparky",
              model: "synthetic",
              attachments,
              ...extra,
            }),
          });
        const requestId = randomUUID();
        const firstImages = requests.length;
        const twoImages = await sendAttachments([image, image], { requestId });
        assert.match(await twoImages.text(), /"type":"done"/u);
        const wireImages = JSON.stringify(requests[firstImages]?.messages);
        assert.equal(wireImages.split(`data:image/png;base64,${png}`).length - 1, 2);
        const savedImages = (await (await attachmentCall(`/chats/${attachmentChat}`)).json()).chat;
        const imageMessage = savedImages.messages.find(
          (message: { requestId?: string }) => message.requestId === requestId,
        );
        assert.equal(imageMessage.text, "");
        assert.equal(imageMessage.attachments.length, 2);
        const savedImage = await attachmentCall(`/files/${imageMessage.attachments[0].id}`);
        assert.equal(savedImage.headers.get("content-type"), "image/png");
        assert.deepEqual(Buffer.from(await savedImage.arrayBuffer()), Buffer.from(png, "base64"));
        assert.deepEqual(
          await (await attachmentCall(`/chats/${attachmentChat}/turns/${requestId}`)).json(),
          {
            requestId,
            state: "saved",
            messageId: imageMessage.id,
          },
        );
        const deniedStart = requests.length;
        assert.equal((await sendAttachments([image, image], { requestId })).status, 409);
        assert.equal((await sendAttachments([image, image, image])).status, 422);
        assert.equal((await sendAttachments([image], { model: "synthetic-text" })).status, 422);
        assert.equal((await sendAttachments([{ ...image, data: "AAAA" }])).status, 422);
        assert.equal(
          (
            await sendAttachments([
              { ...image, data: Buffer.from(png, "base64").subarray(0, 33).toString("base64") },
            ])
          ).status,
          422,
        );
        assert.equal((await sendAttachments([{ ...image, data: `${png}!` }])).status, 422);
        assert.equal((await sendAttachments([{ ...image, mimeType: "image/jpeg" }])).status, 422);
        assert.equal(
          (
            await sendAttachments([
              {
                name: "program.exe",
                mimeType: "text/plain",
                data: Buffer.from("MZ").toString("base64"),
              },
            ])
          ).status,
          422,
        );
        assert.equal(
          (
            await sendAttachments([
              {
                name: "binary.txt",
                mimeType: "text/plain",
                data: Buffer.from([0, 1]).toString("base64"),
              },
            ])
          ).status,
          422,
        );
        assert.equal(
          (
            await sendAttachments([
              {
                name: "large.txt",
                mimeType: "text/plain",
                data: Buffer.alloc(64_001, 65).toString("base64"),
              },
            ])
          ).status,
          413,
        );
        assert.equal(
          (await sendAttachments([image], {}, { "x-grogu-profile": "foreign" })).status,
          403,
        );
        assert.equal(requests.length, deniedStart, "rejected attachments never dispatch providers");
        const otherStart = requests.length;
        const otherImages = await sendAttachments([image, image, image], {
          provider: "anthropic",
          model: "synthetic-images",
          credential: { accessToken: "synthetic-other-key" },
        });
        assert.match(await otherImages.text(), /"type":"done"/u);
        const anthropicImages = requests[otherStart]?.messages.findLast(
          (message) => message.role === "user",
        )?.content;
        assert.ok(Array.isArray(anthropicImages));
        assert.equal(
          anthropicImages.filter((part) => part.type === "image" && part.source.data === png)
            .length,
          3,
        );
        const laterStart = requests.length;
        const laterImages = await sendAttachments([image]);
        assert.match(await laterImages.text(), /"type":"done"/u);
        assert.equal(
          JSON.stringify(requests[laterStart]?.messages).split(`data:image/png;base64,${png}`)
            .length - 1,
          2,
        );
        const documentStart = requests.length;
        const document = {
          name: "synthetic-contract.txt",
          mimeType: "text/plain",
          data: Buffer.from("ONLY_INSIDE_ENCRYPTED_DOCUMENT_42").toString("base64"),
        };
        const documentResponse = await sendAttachments([document]);
        assert.match(await documentResponse.text(), /"type":"done"/u);
        assert.ok(
          requests
            .slice(documentStart)
            .some((request) =>
              request.messages.some(
                (message) =>
                  message.role === "tool" &&
                  JSON.stringify(message.content).includes("ONLY_INSIDE_ENCRYPTED_DOCUMENT_42"),
              ),
            ),
          "real encrypted attachment read reaches the provider",
        );
        const attachedSaved = (await (await attachmentCall(`/chats/${attachmentChat}`)).json())
          .chat;
        assert.equal(
          attachedSaved.messages.find(
            (message: { requestId?: string }) => message.requestId === requestId,
          ).attachments.length,
          2,
          "provider projection never mutates transcript",
        );
        const documentMessage = attachedSaved.messages.find(
          (message: { attachments?: Array<{ kind: string }> }) =>
            message.attachments?.some((attachment) => attachment.kind === "document"),
        );
        assert.equal(documentMessage.text, "", "document-only input never fabricates user text");
        const fileRef = documentMessage.attachments[0].id;
        assert.equal(
          await (await attachmentCall(`/files/${fileRef}`)).text(),
          "ONLY_INSIDE_ENCRYPTED_DOCUMENT_42",
        );
        const foreignMe = await (
          await call("/me", { headers: { "x-synthetic-subject": "synthetic-other" } })
        ).json();
        assert.equal(
          (
            await attachmentCall(`/files/${fileRef}`, {
              headers: {
                "x-synthetic-subject": "synthetic-other",
                "x-grogu-profile": foreignMe.user.id,
              },
            })
          ).status,
          404,
        );
        assert.ok(
          (
            await (await attachmentCall(`/chats/${attachmentChat}/artifacts`)).json()
          ).artifacts.some((artifact: { id: string }) => artifact.id === fileRef),
        );
        const legacyAttachmentChat = (await (await call(`/chats/${attachmentChat}`)).json()).chat;
        assert.ok(
          legacyAttachmentChat.messages.every(
            (message: { attachments?: unknown; requestId?: unknown }) =>
              !message.attachments && !message.requestId,
          ),
        );
        assert.ok(Value.Check(ProtectedChatResponseSchema, { chat: legacyAttachmentChat }));
        const artifactCount = (
          await (await attachmentCall(`/chats/${attachmentChat}/artifacts`)).json()
        ).artifacts.length;
        const keyEntered = Promise.withResolvers<void>();
        const keyRelease = Promise.withResolvers<void>();
        blockedAttachmentKey = { entered: keyEntered.resolve, wait: keyRelease.promise };
        const canceledRequestId = randomUUID();
        const canceledStart = requests.length;
        const canceled = await sendAttachments([image], { requestId: canceledRequestId });
        await keyEntered.promise;
        assert.equal(
          (
            await (
              await attachmentCall(`/chats/${attachmentChat}/turns/${canceledRequestId}`)
            ).json()
          ).state,
          "running",
        );
        const stopped = await attachmentCall(
          `/chats/${attachmentChat}/runs/${canceledRequestId}/stop`,
          {
            method: "POST",
            body: "{}",
          },
        );
        assert.equal(stopped.status, 200);
        keyRelease.resolve();
        assert.match(await canceled.text(), /"code":"interrupted"/u);
        assert.equal(requests.length, canceledStart, "canceled input never reached the provider");
        assert.equal(
          (
            await (
              await attachmentCall(`/chats/${attachmentChat}/turns/${canceledRequestId}`)
            ).json()
          ).state,
          "not-admitted",
        );
        assert.equal(
          (await (await attachmentCall(`/chats/${attachmentChat}/artifacts`)).json()).artifacts
            .length,
          artifactCount,
          "unattached canceled files are removed",
        );
        const sideResponse = await attachmentCall(`/chats/${attachmentChat}/side`, {
          method: "POST",
          body: JSON.stringify({ requestId: randomUUID() }),
        });
        assert.equal(sideResponse.status, 201);
        const sideChat = (await sideResponse.json()).chat.id;
        const sideTurn = await attachmentCall(`/chats/${sideChat}/turns`, {
          method: "POST",
          body: JSON.stringify({
            requestId: randomUUID(),
            provider: "sparky",
            model: "synthetic",
            text: "",
            attachments: [image],
          }),
        });
        assert.match(await sideTurn.text(), /"type":"done"/u);
        const namedStart = requests.length;
        const named = await sendAttachments([image, document], {
          mentions: [{ agentId: "travel" }],
        });
        assert.match(await named.text(), /"type":"done"/u);
        assert.ok(
          requests
            .slice(namedStart)
            .some((request) =>
              JSON.stringify(request.messages).includes(`data:image/png;base64,${png}`),
            ),
          "specialists receive actual images",
        );
        assert.ok(
          requests
            .slice(namedStart)
            .some((request) =>
              request.messages.some(
                (message) =>
                  message.role === "tool" &&
                  JSON.stringify(message.content).includes("ONLY_INSIDE_ENCRYPTED_DOCUMENT_42"),
              ),
            ),
          "specialists use the protected document reader",
        );
        const beforeDeleting = (await (await attachmentCall(`/chats/${attachmentChat}`)).json())
          .chat;
        const deletedAttachments = await attachmentCall(`/chats/${attachmentChat}`, {
          method: "DELETE",
          headers: { "if-match": beforeDeleting.version },
        });
        assert.equal(deletedAttachments.status, 200);
        assert.equal((await attachmentCall(`/files/${fileRef}`)).status, 404);

        const overflowStart = requests.length;
        const recovered = await call(`/chats/${chat.id}/turns`, {
          method: "POST",
          body: '{"provider":"sparky","text":"Trigger synthetic overflow"}',
          headers: { "x-grogu-profile": user.id },
        });
        const recoveredTrace = await recovered.text();
        const recoveryRequests = requests.slice(overflowStart);
        assert.ok(overflow);
        const summaryRequest = recoveryRequests.find((request) =>
          JSON.stringify(request.messages).includes("context summarization assistant"),
        );
        assert.ok(summaryRequest, "expected a summary request after the overflow");
        assert.equal(recoveryRequests[0]?.authorization, "Bearer synthetic-request-only-key");
        assert.equal(summaryRequest.authorization, "Bearer synthetic-request-only-key");
        assert.equal(summaryRequest.model, "synthetic");
        assert.match(recoveredTrace, /"type":"done"/u);
        assert.equal(
          (await (await attachmentCall(`/chats/${chat.id}/turns/${historicalRequestId}`)).json())
            .state,
          "saved",
          "compaction preserves admission receipts",
        );

        const scheduleNow = Math.floor(Date.now() / 60_000) * 60_000;
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: scheduleNow });
        await app.startAutomations(() => {});
        const capabilities =
          "automation-runs-v1, automation-results-v1, automations-context-v1, automations-pacing-v1, automation-delete-run-chats-v1";
        const automationCall = (route: string, init?: RequestInit) =>
          call(route, {
            ...init,
            headers: mergeRequestHeaders({ "x-alcove-capabilities": capabilities }, init?.headers),
          });
        assert.equal(
          (await (await call("/automations/catalog")).json()).schedule.pacing,
          undefined,
        );
        assert.deepEqual(
          (await (await automationCall("/automations/catalog")).json()).schedule.pacing,
          {
            minimumMs: 60_000,
            maximumMs: 2_592_000_000,
          },
        );
        const nextMinute = new Date(scheduleNow + 60_000);
        const cronParts = new Intl.DateTimeFormat("en-US", {
          timeZone: "America/Los_Angeles",
          hour: "numeric",
          minute: "numeric",
          hourCycle: "h23",
        }).formatToParts(nextMinute);
        const cronHour = Number(cronParts.find((part) => part.type === "hour")?.value);
        const cronMinute = Number(cronParts.find((part) => part.type === "minute")?.value);
        const createdAutomation = await automationCall("/automations", {
          method: "POST",
          body: JSON.stringify({
            name: "Synthetic news",
            instructions: "Summarize synthetic public news.",
            whenToNotify: "After each briefing.",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            contextAccess: "member",
            schedule: {
              kind: "cron",
              expr: `${cronMinute} ${cronHour} * * *`,
              tz: "America/Los_Angeles",
            },
          }),
        });
        assert.equal(createdAutomation.status, 201, await createdAutomation.clone().text());
        const automation = (await createdAutomation.json()).automation;
        assert.equal(automation.nextCheckAt, null);
        assert.equal(automation.contextAccess, "member");
        const isolatedDraft: ProtectedAutomationDraft = {
          name: "Synthetic isolated automation",
          instructions: "Isolated saved-file proof: save the requested final text report.",
          whenToNotify: "Never notify.",
          agentId: "grogu",
          model: { provider: "sparky", id: "synthetic" },
          thinking: "low",
          contextAccess: "isolated",
          schedule: { kind: "every", everyMs: 60_000 },
        };
        const isolatedResponse = await automationCall("/automations", {
          method: "POST",
          body: JSON.stringify(isolatedDraft),
        });
        assert.equal(isolatedResponse.status, 201, await isolatedResponse.clone().text());
        const isolatedId = (await isolatedResponse.json()).automation.id;
        const isolatedView = await automationCall(`/automations/${isolatedId}`);
        assert.equal(isolatedView.status, 200, await isolatedView.clone().text());
        const isolatedAutomation = (await isolatedView.json()).automation;
        assert.equal(isolatedAutomation.contextAccess, "isolated");
        const legacyView = await call(`/automations/${isolatedId}`);
        assert.equal(legacyView.status, 200);
        assert.equal("contextAccess" in (await legacyView.json()).automation, false);
        const readRunHistoryForWake = (automationId: string, profileId: string) =>
          listProtectedAutomationLifecycleRuns(stateDir, automationId, {
            profileId,
            assertCurrent: () => t.signal.throwIfAborted(),
            async revalidate() {},
          });
        const waitForDelivery = async (
          trigger: "scheduled" | "manual",
          excluded: string[] = [],
          automationId = automation.id,
        ) => {
          // HTTP admission writes to this same database. Read without touching admission
          // while waiting so the fixture doesn't wake its own watcher.
          for await (const _ of watch(path.join(stateDir, "state"), { signal: t.signal })) {
            const runs = await readRunHistoryForWake(automationId, user.id);
            assert.ok(runs);
            const failed = runs.find(
              (entry) =>
                entry.trigger === trigger &&
                ["failed", "skipped"].includes(entry.status) &&
                !excluded.includes(entry.id),
            );
            assert.equal(failed, undefined, `Automation ${trigger} failed: ${failed?.errorCode}`);
            const run = runs.find(
              (entry) =>
                entry.trigger === trigger &&
                entry.delivery === "delivered" &&
                !excluded.includes(entry.id),
            );
            if (run) {
              const history = await automationCall(`/automations/${automationId}/run-history`);
              assert.equal(history.status, 200, await history.clone().text());
              const historyBody: unknown = await history.json();
              assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, historyBody));
              const delivered = historyBody.runs.find((entry) => entry.id === run.id);
              assert.ok(delivered);
              assert.deepEqual(delivered, run);
              return delivered;
            }
          }
          throw new Error("Automation storage watcher stopped before delivery.");
        };
        const pausedDelivery = waitForDelivery("manual");
        const pausedRunNow = await automationCall(`/automations/${automation.id}/run`, {
          method: "POST",
        });
        assert.equal(pausedRunNow.status, 202, await pausedRunNow.clone().text());
        t.diagnostic("Paused manual automation admitted; waiting for actual delivery.");
        const firstManualRun = await pausedDelivery;
        t.diagnostic("Paused manual automation delivery verified.");
        assert.equal(firstManualRun.status, "succeeded");
        const stillPaused = (await (await automationCall(`/automations/${automation.id}`)).json())
          .automation;
        assert.equal(stillPaused.enabled, false);
        assert.equal(stillPaused.version, automation.version);
        assert.equal(stillPaused.nextCheckAt, null);
        assert.ok(firstManualRun.runChatId);
        const runChatRoute = `/chats/${firstManualRun.runChatId}`;
        const legacyRunChat = (await (await call(runChatRoute)).json()).chat;
        assert.equal(legacyRunChat.automationRun, undefined);
        const runChat = (await (await automationCall(runChatRoute)).json()).chat;
        assert.deepEqual(runChat.automationRun, { automationId: automation.id });
        assert.ok(
          runChat.messages.some((message: { role: string }) => message.role === "assistant"),
        );
        const legacyList = (await (await call("/chats")).json()).chats;
        assert.equal(
          legacyList.find((item: { id: string }) => item.id === firstManualRun.runChatId)
            .automationRun,
          undefined,
        );
        const negotiatedList = (await (await automationCall("/chats")).json()).chats;
        assert.deepEqual(
          negotiatedList.find((item: { id: string }) => item.id === firstManualRun.runChatId)
            .automationRun,
          { automationId: automation.id },
        );
        const deniedTurn = await call(`${runChatRoute}/turns`, {
          method: "POST",
          headers: { "x-grogu-profile": user.id },
          body: JSON.stringify({ provider: "sparky", model: "synthetic", text: "Unexpected turn" }),
        });
        assert.equal(deniedTurn.status, 409);
        assert.deepEqual((await deniedTurn.json()).error, {
          code: "run_chat_read_only",
          message: "This chat is a record of an automation run. It is read only.",
        });
        const fakeRun = randomUUID();
        for (const [method, suffix] of [
          ["POST", "steer"],
          ["DELETE", `steer/${randomUUID()}`],
          ["POST", "stop"],
        ] as const) {
          const deniedControl = await call(`${runChatRoute}/runs/${fakeRun}/${suffix}`, {
            method,
          });
          assert.equal(deniedControl.status, 409);
          assert.equal((await deniedControl.json()).error.code, "run_chat_read_only");
        }
        const enabled = await automationCall(`/automations/${automation.id}`, {
          method: "PATCH",
          headers: { "if-match": automation.version },
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(enabled.status, 200, await enabled.clone().text());
        const expectedNextCheck = new Date(scheduleNow + 60_000).toISOString();
        const enabledRecord = (await enabled.clone().json()).automation;
        assert.equal(enabledRecord.nextCheckAt, expectedNextCheck);
        const listed = (await (await automationCall("/automations")).json()).automations;
        assert.equal(
          listed.find((entry: { id: string }) => entry.id === automation.id)?.nextCheckAt,
          expectedNextCheck,
        );
        const read = (await (await automationCall(`/automations/${automation.id}`)).json())
          .automation;
        assert.equal(read.nextCheckAt, expectedNextCheck);
        const pacing = { minMs: 60_000, maxMs: 180_000 };
        assert.equal(proposedNextCheck, false);
        const calendarPaused = await automationCall(`/automations/${automation.id}`, {
          method: "PATCH",
          headers: { "if-match": enabledRecord.version },
          body: JSON.stringify({
            enabled: false,
            schedule: { kind: "every", everyMs: 60_000 },
            pacing,
          }),
        });
        assert.equal(calendarPaused.status, 200, await calendarPaused.clone().text());
        const pausedRecord = (await calendarPaused.json()).automation;
        assert.equal(pausedRecord.nextCheckAt, null);
        assert.deepEqual(pausedRecord.pacing, pacing);
        assert.equal(pausedRecord.nextCheckReason, undefined);
        const legacyPaced = (await (await call(`/automations/${automation.id}`)).json()).automation;
        assert.deepEqual(legacyPaced.schedule, { kind: "every", everyMs: 60_000 });
        assert.equal(legacyPaced.pacing, undefined);
        assert.equal(
          (
            await call(`/automations/${automation.id}`, {
              method: "PATCH",
              headers: { "if-match": pausedRecord.version },
              body: JSON.stringify({ schedule: legacyPaced.schedule }),
            })
          ).status,
          422,
        );
        const isolatedEnabled = await automationCall(`/automations/${isolatedId}`, {
          method: "PATCH",
          headers: { "if-match": isolatedAutomation.version },
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(isolatedEnabled.status, 200, await isolatedEnabled.clone().text());
        const isolatedEnabledRecord = (await isolatedEnabled.json()).automation;
        let resumed = await automationCall(`/automations/${automation.id}`, {
          method: "PATCH",
          headers: { "if-match": pausedRecord.version },
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(resumed.status, 200, await resumed.clone().text());
        assert.equal((await resumed.clone().json()).automation.nextCheckAt, expectedNextCheck);
        assert.equal((await resumed.clone().json()).automation.nextCheckReason, "fallback");
        const scheduledDelivery = waitForDelivery("scheduled");
        const isolatedDelivery = waitForDelivery("scheduled", [], isolatedId);
        const automationRequestStart = requests.length;
        const browsersBeforeAutomation = browserSessions.opened;
        // A scheduled report can finish without a model notification decision.
        notifyAutomation = undefined;
        t.mock.timers.tick(60_000);
        const [scheduledRun, isolatedRun] = await Promise.all([
          scheduledDelivery,
          isolatedDelivery,
        ]);
        notifyAutomation = true;
        assert.equal(isolatedRun.status, "succeeded");
        assert.equal(
          (await (await automationCall("/automations/inbox")).json()).entries.some(
            (row: { runId: string }) => row.runId === isolatedRun.id,
          ),
          false,
          "an explicit Never notify rule stays quiet even if the model omits a decision",
        );
        const isolatedFileRequests = requests
          .slice(automationRequestStart)
          .filter((request) =>
            JSON.stringify(request.messages).includes(isolatedDraft.instructions),
          );
        assert.equal(sharedToolPrefix(isolatedFileRequests[0]), chatPrefix);
        const memberRequest = requests
          .slice(automationRequestStart)
          .find(({ messages }) =>
            JSON.stringify(messages).includes("Summarize synthetic public news."),
          );
        assert.equal(sharedToolPrefix(memberRequest), chatPrefix);
        const isolatedFileResults = JSON.stringify(isolatedFileRequests.at(-1)?.messages);
        assert.match(
          isolatedFileResults,
          /The member library is unavailable in this isolated run/u,
        );
        assert.match(isolatedFileResults, /Artifact not found/u);
        const libraryResponse = await automationCall("/artifacts", { headers: fileHeaders });
        assert.equal(libraryResponse.status, 200, await libraryResponse.clone().text());
        const library = await libraryResponse.json();
        const isolatedFile = library.artifacts.find(
          (artifact: { source?: { runId?: string } }) => artifact.source?.runId === isolatedRun.id,
        );
        assert.ok(isolatedFile);
        assert.deepEqual(isolatedFile.chatIds, []);
        assert.equal(isolatedFile.source.automationId, isolatedId);
        const isolatedDeletion = await automationCall(
          `/automations/${isolatedId}?deleteRunChats=true`,
          {
            method: "DELETE",
            headers: {
              "x-alcove-capabilities": `${capabilities}, automation-delete-v1`,
              "if-match": isolatedEnabledRecord.version,
            },
          },
        );
        assert.equal(isolatedDeletion.status, 204, await isolatedDeletion.clone().text());
        const retainedIsolatedFile = await (
          await automationCall(`/artifacts/${isolatedFile.id}`, {
            headers: fileHeaders,
          })
        ).json();
        assert.equal(retainedIsolatedFile.artifact.source.chatId, undefined);
        const retainedIsolatedBytes = await automationCall(
          `/artifacts/${isolatedFile.id}/download`,
          {
            headers: fileHeaders,
          },
        );
        assert.equal(retainedIsolatedBytes.status, 200);
        assert.equal(await retainedIsolatedBytes.text(), "requested\r\nsaved");
        assert.equal(scheduledRun.status, "succeeded");
        assert.ok(scheduledRun.resultId);
        assert.ok(scheduledRun.runChatId);
        assert.equal(scheduledRun.runChatId, firstManualRun.runChatId);
        const reusedChatPreview = await automationCall(
          `/automations/${automation.id}/delete-preview`,
        );
        assert.equal(reusedChatPreview.status, 200);
        assert.equal((await reusedChatPreview.json()).runChatCount, 1);
        const automationRequest = requests
          .slice(automationRequestStart)
          .find((request) =>
            JSON.stringify(request.messages).includes("Summarize synthetic public news"),
          );
        assert.match(
          JSON.stringify(automationRequest?.messages),
          /Summarize synthetic public news/u,
        );
        assert.ok(!automationRequest?.tools?.some((tool) => tool.function.name === "web_search"));
        assert.ok(automationRequest?.tools?.some((tool) => tool.function.name === "web_fetch"));
        assert.ok(
          automationRequest?.tools?.some((tool) => tool.function.name === "script_execute"),
        );
        assert.equal(
          automationRequest?.tools?.some((tool) => tool.function.name === "browser_open"),
          false,
        );
        const isolatedRequest = requests
          .slice(automationRequestStart)
          .find((request) => JSON.stringify(request.messages).includes(isolatedDraft.instructions));
        assert.equal(
          isolatedRequest?.tools?.some((tool) => tool.function.name === "browser_open"),
          false,
        );
        assert.ok(isolatedRequest?.tools?.some((tool) => tool.function.name === "file"));
        assert.ok(isolatedRequest?.tools?.some((tool) => tool.function.name === "script_execute"));
        assert.equal(browserSessions.opened, browsersBeforeAutomation);
        const accepted = (await (await automationCall(`/automations/${automation.id}`)).json())
          .automation;
        assert.equal(accepted.nextCheckReason, "model");
        assert.equal(
          accepted.nextCheckAt,
          new Date(scheduleNow + 60_000 + pacing.maxMs).toISOString(),
        );
        await close(server);
        await app.shutdown();
        t.mock.timers.tick(60_000);
        app = createProtectedHttp(appOptions);
        server = createProtectedServer(origin, app.fetch);
        url = await listen(server);
        assert.equal(
          (await (await attachmentCall(`/chats/${chat.id}/turns/${historicalRequestId}`)).json())
            .state,
          "saved",
          "restart preserves admission receipts",
        );
        await app.startAutomations(() => {});
        t.mock.timers.tick(0);
        const restored = (await (await automationCall(`/automations/${automation.id}`)).json())
          .automation;
        assert.equal(restored.nextCheckAt, accepted.nextCheckAt);
        assert.equal(restored.nextCheckReason, "model");
        const paused = await automationCall(`/automations/${automation.id}`, {
          method: "PATCH",
          headers: { "if-match": (await resumed.clone().json()).automation.version },
          body: JSON.stringify({ enabled: false, pacing: null }),
        });
        assert.equal(paused.status, 200, await paused.clone().text());
        assert.equal((await paused.clone().json()).automation.pacing, undefined);
        const posted = t.mock.method(Worker.prototype, "postMessage");
        const heldQueue = Promise.withResolvers<{ worker: Worker; runId: string }>();
        let queueHeld = false;
        t.mock.method(
          Worker.prototype,
          "emit",
          function (this: Worker, event: string | symbol, ...args: unknown[]) {
            const reply = args[0];
            if (!queueHeld && event === "message" && isRecord(reply) && reply.ok === true) {
              const sent = posted.mock.calls.findLast(
                ({ this: worker, arguments: [request] }) =>
                  worker === this && isRecord(request) && request.id === reply.id,
              );
              const request: unknown = sent?.arguments[0];
              if (
                isRecord(request) &&
                request.type === "execute" &&
                request.input instanceof Uint8Array
              ) {
                const operation: unknown = deserialize(request.input);
                if (
                  isRecord(operation) &&
                  operation.type === "protectedAutomationLifecycle.commit" &&
                  isRecord(operation.input) &&
                  isRecord(operation.input.command) &&
                  operation.input.command.kind === "queue" &&
                  typeof operation.input.command.runId === "string" &&
                  operation.input.command.automationId === automation.id
                ) {
                  queueHeld = true;
                  heldQueue.resolve({ worker: this, runId: operation.input.command.runId });
                  return true;
                }
              }
            }
            return EventEmitter.prototype.emit.call(this, event, ...args);
          },
        );
        const uncertainRequest = automationCall(`/automations/${automation.id}/run`, {
          method: "POST",
        });
        const lostQueue = await heldQueue.promise;
        await lostQueue.worker.terminate();
        const uncertainResponse = await uncertainRequest;
        assert.notEqual(uncertainResponse.status, 202);
        t.mock.restoreAll();
        const manualDelivery = waitForDelivery("manual", [firstManualRun.id, lostQueue.runId]);
        const runNow = await automationCall(`/automations/${automation.id}/run`, {
          method: "POST",
        });
        assert.equal(runNow.status, 202, await runNow.clone().text());
        const recoveredHistory = (await (
          await automationCall(`/automations/${automation.id}/run-history`)
        ).json()) as { runs: Array<{ id: string; status: string; errorCode: string | null }> };
        assert.partialDeepStrictEqual(
          recoveredHistory.runs.find((run) => run.id === lostQueue.runId),
          { id: lostQueue.runId, status: "failed", errorCode: "interrupted" },
        );
        const manualRun = await manualDelivery;
        assert.equal(manualRun.status, "succeeded");
        assert.equal(manualRun.runChatId, scheduledRun.runChatId);
        const afterManual = (await (await automationCall(`/automations/${automation.id}`)).json())
          .automation;
        assert.equal(afterManual.enabled, false);
        assert.equal(afterManual.nextCheckAt, null);
        const results = await automationCall(`/automations/${automation.id}/runs`);
        assert.equal(results.status, 200);
        const resultRows = (await results.json()).runs as Array<{ runId: string; text: string }>;
        assert.equal(
          resultRows.find((row) => row.runId === scheduledRun.id)?.text,
          "Synthetic answer.",
        );
        assert.equal(
          resultRows.find((row) => row.runId === manualRun.id)?.text,
          "Synthetic answer.",
        );
        const beforeRunChatDeletion = (await (await call(runChatRoute)).json()).chat;
        const deleteRunChat = await call(runChatRoute, {
          method: "DELETE",
          headers: { "if-match": beforeRunChatDeletion.version },
        });
        assert.equal(deleteRunChat.status, 204, await deleteRunChat.clone().text());
        const recreatedDelivery = waitForDelivery("manual", [
          firstManualRun.id,
          lostQueue.runId,
          manualRun.id,
        ]);
        const recreateRun = await automationCall(`/automations/${automation.id}/run`, {
          method: "POST",
        });
        assert.equal(recreateRun.status, 202);
        const recreatedRun = await recreatedDelivery;
        assert.equal(recreatedRun.runChatId, scheduledRun.runChatId);
        assert.deepEqual((await (await automationCall(runChatRoute)).json()).chat.automationRun, {
          automationId: automation.id,
        });
        const inbox = await automationCall("/automations/inbox");
        const inboxBody = await inbox.json();
        assert.ok(Value.Check(ProtectedAutomationInboxResponseSchema, inboxBody));
        const inboxRows = inboxBody.entries as Array<{ runId: string; push: string }>;
        assert.equal(inboxRows.filter((row) => row.runId === scheduledRun.id).length, 1);
        assert.equal(inboxRows.filter((row) => row.runId === manualRun.id).length, 1);
        assert.ok(inboxRows.every((row) => row.push === "not-started"));
        const completedRuns = [...inboxRows.map((row) => row.runId), lostQueue.runId];
        for (const decision of [false, undefined, true]) {
          const beforeQuiet = requests.length;
          notifyAutomation = decision;
          routineAutomationReport = decision === true;
          const quietDelivery = waitForDelivery("manual", completedRuns);
          assert.equal(
            (await automationCall(`/automations/${automation.id}/run`, { method: "POST" })).status,
            202,
          );
          const quietRun = await quietDelivery;
          completedRuns.push(quietRun.id);
          if (decision === false) {
            assert.ok(
              requests
                .slice(beforeQuiet)
                .some(({ messages }) =>
                  messages.some(
                    ({ role, content }) =>
                      role === "tool" &&
                      JSON.stringify(content).includes(
                        "Post to Main only after notification_decision confirms a useful update.",
                      ),
                  ),
                ),
              "a quiet automation cannot bypass the notification decision through sessions_send",
            );
          }
          const quietResults = (
            await (await automationCall(`/automations/${automation.id}/runs`)).json()
          ).runs;
          assert.equal(
            quietResults.find((row: { runId: string }) => row.runId === quietRun.id)?.text,
            routineAutomationReport ? "No new updates. Check complete." : "Synthetic answer.",
          );
          assert.equal(
            (await (await automationCall("/automations/inbox")).json()).entries.some(
              (row: { runId: string }) => row.runId === quietRun.id,
            ),
            false,
          );
        }
        routineAutomationReport = false;
        notifyAutomation = true;
        await scripts.shutdown();
        const unavailableRequestStart = requests.length;
        const browsersBeforeUnavailable = browserSessions.opened;
        const foreignHeaders = { "x-synthetic-subject": "synthetic-other" };
        assert.equal((await call("/me", { headers: foreignHeaders })).status, 200);
        assert.equal(
          (
            await automationCall(`/automations/${automation.id}/run-history`, {
              headers: foreignHeaders,
            })
          ).status,
          404,
        );
        assert.equal(
          (await automationCall(`/automations/${automation.id}/runs`, { headers: foreignHeaders }))
            .status,
          404,
        );
        assert.equal(
          (await call(`/chats/${scheduledRun.runChatId}`, { headers: foreignHeaders })).status,
          404,
        );
        assert.deepEqual(
          (await (await automationCall("/automations/inbox", { headers: foreignHeaders })).json())
            .entries,
          [],
        );
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        t.after(() => release.resolve());
        blockedAutomation = { entered: entered.resolve, wait: release.promise };
        const nextDelivery = waitForDelivery("manual", completedRuns);
        const activeRun = await automationCall(`/automations/${automation.id}/run`, {
          method: "POST",
        });
        assert.equal(activeRun.status, 202);
        await entered.promise;
        const busyDelete = await automationCall(
          `/automations/${automation.id}?deleteRunChats=true`,
          {
            method: "DELETE",
            headers: { "if-match": (await paused.clone().json()).automation.version },
          },
        );
        assert.equal(busyDelete.status, 409);
        assert.equal((await busyDelete.json()).error.code, "automation_busy");
        blockedAutomation = undefined;
        release.resolve();
        await nextDelivery;
        resumed = await automationCall(`/automations/${automation.id}`, {
          method: "PATCH",
          headers: { "if-match": (await paused.json()).automation.version },
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(resumed.status, 200, await resumed.clone().text());
        const memberCreated = await automationCall("/automations", {
          method: "POST",
          headers: foreignHeaders,
          body: JSON.stringify({
            name: "Synthetic member news",
            instructions: "Summarize synthetic public news.",
            whenToNotify: "After each briefing.",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            schedule: { kind: "every", everyMs: 60_000 },
          }),
        });
        assert.equal(memberCreated.status, 201, await memberCreated.clone().text());
        const memberAutomation = (await memberCreated.json()).automation;
        const memberEnabled = await automationCall(`/automations/${memberAutomation.id}`, {
          method: "PATCH",
          headers: { ...foreignHeaders, "if-match": memberAutomation.version },
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(memberEnabled.status, 200, await memberEnabled.clone().text());
        const unavailableRequests = requests.slice(unavailableRequestStart);
        assert.ok(unavailableRequests.length > 0);
        assert.ok(
          unavailableRequests.every(
            (request) =>
              !request.tools?.some(
                (tool) =>
                  tool.function.name === "browser_open" || tool.function.name === "script_execute",
              ),
          ),
        );
        assert.equal(
          browserSessions.opened,
          browsersBeforeUnavailable,
          "Unavailable scripts do not fall back to host browsing.",
        );
        await close(server);
        await app.shutdown();
        assert.ok(pushDeliveries.length > 0, "eligible HTTP runs start owner push delivery");
        for (const delivery of pushDeliveries) {
          assert.deepEqual(delivery.subscription, pushSubscription);
          const { body, url: link, ...payload } = JSON.parse(delivery.payload);
          assert.deepEqual(payload, {
            title: "Grogu",
            tag: `automation-alert:${decodeURIComponent(link.split("/").at(-1))}`,
          });
          assert.match(link, /^\/#main\/[^/]+\/[^/]+$/u);
          assert.match(body, /^(?:Synthetic|Temporary) [^:]+: (?:Synthetic|Temporary) /u);
        }
        t.mock.timers.tick(5 * 60_000);
        const disabledScripts = createProtectedScriptBroker({
          enabled: false,
          onCleanupError: (error) => assert.fail(String(error)),
        });
        t.after(() => disabledScripts.shutdown());
        app = createProtectedHttp({
          ...appOptions,
          turns: createCanonicalProtectedTurns({
            ...canonicalTurnOptions,
            scripts: disabledScripts,
          }),
          storageLimits: { ...appOptions.storageLimits, userBytes: 280_000 },
        });
        server = createProtectedServer(origin, app.fetch);
        url = await listen(server);
        const beforeStart = (await (await automationCall(`/automations/${automation.id}`)).json())
          .automation;
        assert.equal(beforeStart.enabled, true);
        assert.equal(beforeStart.nextCheckAt, null);
        const overdueDelivery = waitForDelivery("scheduled", [scheduledRun.id]);
        const disabledRequestStart = requests.length;
        const quotaRefusal = (async () => {
          for await (const _ of watch(path.join(stateDir, "state"), { signal: t.signal })) {
            const runs = await readRunHistoryForWake(memberAutomation.id, foreignMe.user.id);
            assert.ok(runs);
            const run = runs.find((entry) => entry.status === "skipped");
            if (run) {
              const history = await automationCall(
                `/automations/${memberAutomation.id}/run-history`,
                { headers: foreignHeaders },
              );
              assert.equal(history.status, 200, await history.clone().text());
              const historyBody: unknown = await history.json();
              assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, historyBody));
              const skipped = historyBody.runs.find((entry) => entry.id === run.id);
              assert.ok(skipped);
              assert.deepEqual(skipped, run);
              return skipped;
            }
            assert.ok(
              !runs.some((entry) => entry.status === "failed" || entry.status === "succeeded"),
            );
          }
          throw new Error("Automation storage watcher stopped before quota refusal.");
        })();
        await app.startAutomations(() => {});
        t.mock.timers.tick(0);
        const overdue = await overdueDelivery;
        const disabledRequests = requests.slice(disabledRequestStart);
        assert.ok(
          disabledRequests.some((request) =>
            request.tools?.some((tool) => tool.function.name === "browser_open"),
          ),
          "Default-disabled scripts preserve the existing disposable browser.",
        );
        assert.ok(
          disabledRequests.every(
            (request) => !request.tools?.some((tool) => tool.function.name === "script_execute"),
          ),
        );
        assert.equal((await quotaRefusal).errorCode, "quota_exceeded");
        assert.notEqual(overdue.id, scheduledRun.id);
        t.mock.timers.tick(0);
        const afterRestart = await (
          await automationCall(`/automations/${automation.id}/run-history`)
        ).json();
        assert.equal(
          afterRestart.runs.filter((run: { trigger: string }) => run.trigger === "scheduled")
            .length,
          2,
        );
        const beforeDeletion = await readProtectedAutomationLifecycleStorageUsage(
          stateDir,
          () => {},
        );
        const beforeResults = await readProtectedAutomationResultStorageUsage(stateDir, () => {});
        const ownerVersion = (await resumed.json()).automation.version;
        const deletion = await automationCall(`/automations/${automation.id}`, {
          method: "DELETE",
          headers: { "if-match": ownerVersion },
        });
        assert.equal(deletion.status, 204, await deletion.clone().text());
        assert.equal((await automationCall(`/automations/${automation.id}/runs`)).status, 404);
        assert.equal(
          (await automationCall(`/automations/${automation.id}/run-history`)).status,
          404,
        );
        const remainingInbox = (await (await automationCall("/automations/inbox")).json()).entries;
        assert.ok(
          remainingInbox.every(
            (entry: { automationId: string }) => entry.automationId !== automation.id,
          ),
        );
        assert.equal((await call(`/chats/${scheduledRun.runChatId}`)).status, 200);
        const afterDeletion = await readProtectedAutomationLifecycleStorageUsage(
          stateDir,
          () => {},
        );
        const afterResults = await readProtectedAutomationResultStorageUsage(stateDir, () => {});
        assert.ok(
          beforeDeletion.some((entry) => entry.id === `protected-automation-chat:${automation.id}`),
        );
        assert.ok(
          !afterDeletion.some((entry) => entry.id === `protected-automation-chat:${automation.id}`),
        );
        assert.ok(beforeResults.length > afterResults.length);
        const people = (await (await call("/admin/people")).json()).people as Array<{
          id: string;
          subject?: string;
        }>;
        const member = people.find((person) => person.subject === "synthetic-other");
        assert.ok(member);
        const removal = await call(`/admin/people/${member.id}/remove`, { method: "POST" });
        assert.equal(removal.status, 200, await removal.clone().text());
        const requestCount = requests.length;
        const inactiveRun = await automationCall(`/automations/${memberAutomation.id}/run`, {
          method: "POST",
          headers: foreignHeaders,
        });
        assert.equal(inactiveRun.status, 401);
        assert.equal(requests.length, requestCount);
        t.mock.timers.reset();
      },
    );
  },
);

const scriptHttpCleanup: Array<() => Promise<void>> = [];
let scriptHttpFixture: ReturnType<typeof createScriptHttpFixture> | undefined;

function getScriptHttpFixture() {
  return (scriptHttpFixture ??= createScriptHttpFixture((cleanup) => {
    scriptHttpCleanup.push(cleanup);
  }));
}

async function createScriptHttpFixture(registerCleanup: (cleanup: () => Promise<void>) => void) {
  const stateDir = process.env.OPENCLAW_STATE_DIR;
  assert.ok(stateDir);
  protectedTestStateDirs.add(stateDir);
  const usersDir = path.join(stateDir, "script-users");
  const workspaceDir = path.join(stateDir, "script-workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await Promise.all(
    [usersDir, workspaceDir, agentDir].map((directory) =>
      mkdir(directory, { recursive: true, mode: 0o700 }),
    ),
  );
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown }>;
    tools?: Array<{ function: { name: string } }>;
  }> = [];
  const scriptOutput = '<script>alert("inert")</script>\n';
  const scriptFileBytes = Buffer.from([0, 255, 0x89, 0x50, 0x4e, 0x47, 13, 10]);
  let busyRefusals = 0;
  const provider = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      const messages = body.messages as Array<{ role: string; content?: unknown }>;
      const userIndex = messages.findLastIndex((message) => message.role === "user");
      const currentMessages = messages.slice(userIndex);
      if (busyRefusals > 0) {
        busyRefusals--;
        response.writeHead(429, { "content-type": "application/json", "retry-after-ms": "1" });
        response.end(JSON.stringify({ error: { message: "Concurrency limit reached" } }));
        return;
      }
      const script = JSON.stringify(currentMessages[0]?.content).includes(
        "Prove temporary script delivery",
      );
      const toolResults = currentMessages.filter((message) => message.role === "tool");
      if (
        toolResults.length > 0 &&
        JSON.stringify(currentMessages[0]?.content).includes("Fail after completing")
      ) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Synthetic provider failure." } }));
        return;
      }
      const completable = body.tools?.some(
        (tool: { function: { name: string } }) => tool.function.name === "automation_complete",
      );
      const steps = [
        { name: "temporary_file_write", input: { path: "proof.py", text: "print(6 * 7)" } },
        { name: "script_execute", input: { language: "python", path: "proof.py" } },
        { name: "script_status", input: {} },
        { name: "script_output", input: {} },
        {
          name: "script_publish",
          input: {
            path: "requested.bin",
            filename: "requested-script.bin",
            attachToChat: true,
          },
        },
      ];
      const step = script ? steps[toolResults.length] : undefined;
      // The schema rejects a model-chosen target; the host binds the running automation.
      const complete = (id: string, input: object) => ({ id, name: "automation_complete", input });
      const completionCalls = [
        complete("completeforeign", { reason: "Foreign.", automationId: "other" }),
        complete("completefirst", {
          reason: "Synthetic booking confirmation and notify:true decision.",
        }),
        complete("completerepeat", { reason: "Repeated evidence." }),
        { id: "completenotify", name: "notification_decision", input: { notify: false } },
      ];
      const toolCalls = script
        ? step
          ? [{ id: `script-${step.name}`, name: step.name, input: step.input }]
          : []
        : toolResults.length > 0
          ? []
          : completable
            ? completionCalls
            : [
                {
                  id: "script-exposure-write",
                  name: "temporary_file_write",
                  input: { path: "proof.py", text: "print(42)" },
                },
                {
                  id: "script-exposure-notification",
                  name: "notification_decision",
                  input: { notify: false },
                },
              ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({
          id: "synthetic-script-exposure",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [
            {
              index: 0,
              delta: toolCalls.length
                ? {
                    role: "assistant",
                    tool_calls: toolCalls.map((tool, index) => ({
                      index,
                      id: tool.id,
                      type: "function",
                      function: {
                        name: tool.name,
                        arguments: JSON.stringify(tool.input),
                      },
                    })),
                  }
                : {
                    role: "assistant",
                    content: script
                      ? "Synthetic answer."
                      : completable
                        ? "Private run note.\n[[GROGU_NOTIFICATION]]\n🌤️ A spot opened for the Seattle class.\n[[/GROGU_NOTIFICATION]]"
                        : "Temporary file staged.",
                  },
              finish_reason: null,
            },
          ],
        })}\n\ndata: ${JSON.stringify({
          id: "synthetic-script-exposure",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [
            { index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" },
          ],
        })}\n\ndata: [DONE]\n\n`,
      );
    })().catch(() => response.destroy());
  });
  const providerOrigin = await listen(provider);
  registerCleanup(() => close(provider));
  const serviceConfig = protectedOpenClawConfig(
    stateDir,
    fileURLToPath(new URL("../..", import.meta.url)),
  );
  const config: OpenClawConfig = {
    ...serviceConfig,
    agents: {
      ...serviceConfig.agents,
      entries: { protected: { workspace: workspaceDir, agentDir } },
    },
    models: {
      mode: "replace",
      providers: {
        sparky: {
          baseUrl: `${providerOrigin}/v1`,
          api: "openai-completions",
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: "synthetic",
              name: "Synthetic",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_000,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
  };
  await prepareProtectedSharedState(stateDir, () => {});
  const issuer = "https://script-automation.example";
  await addProtectedSubject(stateDir, { issuer, subject: "script-member" });
  const workerCalls: MemberWorkerRequest[] = [];
  const scripts = createProtectedScriptBroker({
    enabled: true,
    onCleanupError: (error) => assert.fail(String(error)),
    control: {
      async exchange(request, assertCurrent) {
        assertCurrent();
        workerCalls.push(request);
        let fields: object;
        switch (request.op) {
          case "readiness":
            fields = { ready: true };
            break;
          case "workspace.open":
            fields = { opened: true };
            break;
          case "workspace.write":
            fields = { nextOffset: request.totalBytes, complete: true };
            break;
          case "workspace.execute":
            fields = { accepted: true };
            break;
          case "workspace.status":
            fields = {
              state: "exited",
              settled: true,
              executionSettled: true,
              workspaceClosed: false,
              exitCode: 0,
              textBytes: Buffer.byteLength(scriptOutput),
              textTruncated: false,
            };
            break;
          case "workspace.output":
            fields = {
              data: Buffer.from(scriptOutput).toString("base64"),
              eof: true,
              totalBytes: Buffer.byteLength(scriptOutput),
            };
            break;
          case "workspace.read": {
            assert.equal(request.path, "requested.bin");
            const end = Math.min(scriptFileBytes.length, request.offset + request.limit);
            fields = {
              data: scriptFileBytes.subarray(request.offset, end).toString("base64"),
              eof: end === scriptFileBytes.length,
              totalBytes: scriptFileBytes.length,
            };
            break;
          }
          case "network.exchange":
            fields = { messages: [] };
            break;
          case "workspace.close":
            fields = { closing: true, settled: true };
            break;
          default:
            assert.fail("Unexpected script fixture control operation.");
        }
        assertCurrent();
        return {
          version: request.version,
          requestId: request.requestId,
          op: request.op,
          ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
          ...("jobId" in request ? { jobId: request.jobId } : {}),
          ...(request.op === "network.exchange"
            ? { channelId: request.channelId, networkVersion: request.networkVersion }
            : {}),
          ...fields,
        };
      },
    },
  });
  await scripts.start();
  registerCleanup(() => scripts.shutdown());
  const { publishConfiguredModelRuntimeSnapshots } =
    await import("../../src/gateway/server-startup-model-runtime.js");
  await publishConfiguredModelRuntimeSnapshots({ cfg: config, workspaceDir });
  const browserSessions = { opened: 0, closed: 0 };
  const browser: ProtectedBrowserBroker = {
    openSession() {
      browserSessions.opened++;
      const unused = async () => ({ status: "unavailable" as const, reason: "synthetic" });
      return {
        bindings: {
          browser: "fresh",
          open: unused,
          snapshot: unused,
          followLink: unused,
          back: unused,
        },
        async close() {
          browserSessions.closed++;
        },
      };
    },
    async shutdown() {},
  };
  const { createProtectedSharedTurnRuntime } = await import("./turn-runtime.js");
  const sharedTurnRuntime = createProtectedSharedTurnRuntime({ config, workspaceDir, agentDir }, [
    { provider: "sparky" },
  ]);
  await sharedTurnRuntime.warm("protected");
  const turns = createCanonicalProtectedTurns({
    config,
    workspaceDir,
    agentDir,
    models: [withThinking({ provider: "sparky", id: "synthetic", label: "Synthetic" })],
    resolveSparkyKey: async () => "synthetic-script-key",
    sharedTurnRuntime,
    browser,
    scripts,
  });
  const completed = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const origin = "https://client.example";
  const expiresAt = Date.now() + 3_600_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: issuer,
    ownerSubject: "script-member",
    agentExtensions: [travelFixtureAgent],
    stateDir,
    usersRoot: await root(usersDir),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    directory: { issuer, allowedSubjects: ["script-member"] },
    verifyIdentity: async () => ({
      issuer,
      subject: "script-member",
      kind: "human",
      sessionId: "synthetic-script-member",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    turns: {
      ...turns,
      async run(turn) {
        if (turn.automationContextAccess === undefined) {
          return turns.run(turn);
        }
        const completion = completed.get(turn.automationContextAccess ?? "");
        assert.ok(completion, "Only server-admitted automation runs enter this fixture.");
        try {
          await turns.run(turn);
          completion.resolve();
        } catch (error) {
          completion.reject(error);
          throw error;
        }
      },
    },
  });
  const server = createProtectedServer(origin, app.fetch);
  const url = await listen(server);
  registerCleanup(async () => {
    await closeProtectedServer(server, app, stateDir);
  });
  const capabilities = "automation-runs-v1,automation-results-v1,automations-context-v1";
  const call = (route: string, init?: RequestInit) =>
    fetch(`${url}/api/protected/v1${route}`, {
      ...init,
      headers: {
        origin,
        "content-type": "application/json",
        "x-alcove-capabilities": capabilities,
        ...init?.headers,
      },
    });
  const me = await call("/me");
  assert.equal(me.status, 200);
  const { user } = await me.json();
  return {
    app,
    call,
    completed,
    requests,
    refuseSparkyRequests(count: number) {
      busyRefusals = count;
    },
    workerCalls,
    user,
    scriptOutput,
    scriptFileBytes,
    browserSessions,
  };
}

let ordinaryScriptProof: ReturnType<typeof proveOrdinaryScriptOutput> | undefined;

void test("Main reports a busy Sparky after three rejected provider requests", async (t) => {
  const releaseEntry = process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY;
  process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY = "1";
  t.after(() => {
    if (releaseEntry === undefined) {
      delete process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY;
    } else {
      process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY = releaseEntry;
    }
  });
  const { call, requests, refuseSparkyRequests, user } = await getScriptHttpFixture();
  const headers = {
    "x-grogu-profile": user.id,
    "x-alcove-capabilities": "automation-conversations-v1",
  };
  const main = await call("/conversations/main", { headers });
  assert.equal(main.status, 200, await main.clone().text());
  const { chatId } = await main.json();
  const requestStart = requests.length;
  refuseSparkyRequests(3);
  const turn = await call(`/chats/${chatId}/turns`, {
    method: "POST",
    headers,
    body: '{"provider":"sparky","text":"Check the protected Sparky busy limit"}',
  });
  assert.equal(turn.status, 200);
  const stream = await turn.text();
  assert.equal(requests.length - requestStart, 3, stream);
  assert.match(
    stream,
    /"code":"provider_busy","message":"Sparky could not accept this request\. Try again later or choose another model\."/,
  );
  assert.doesNotMatch(stream, /"type":"(?:done|delta|reasoning|activity)"/);
});

function getOrdinaryScriptProof() {
  return (ordinaryScriptProof ??= proveOrdinaryScriptOutput());
}

async function proveOrdinaryScriptOutput() {
  const { call, requests, workerCalls, user, scriptOutput, scriptFileBytes, browserSessions } =
    await getScriptHttpFixture();
  const browsersOpened = browserSessions.opened;
  const browsersClosed = browserSessions.closed;
  const created = await call("/chats", { method: "POST", body: "{}" });
  assert.equal(created.status, 200, await created.clone().text());
  const { chat } = await created.json();
  const selectedTravel = await call(`/chats/${chat.id}/agent`, {
    method: "PATCH",
    headers: { "if-match": chat.version },
    body: '{"selectedAgentId":"travel"}',
  });
  assert.equal(selectedTravel.status, 200, await selectedTravel.clone().text());
  const scriptRequestStart = requests.length;
  let scriptLog: string | undefined;
  const info = console.info;
  console.info = (...args) => {
    if (args[0] === "[protected-turn-timing]" && typeof args[1] === "string") {
      scriptLog = args[1];
    }
    info(...args);
  };
  let scriptStream: string;
  try {
    const scriptRun = await call(`/chats/${chat.id}/turns`, {
      method: "POST",
      headers: {
        "x-grogu-profile": user.id,
        "x-alcove-capabilities": "member-scripts-v1,files-v1",
      },
      body: '{"provider":"sparky","text":"Prove temporary script delivery and save the requested binary output"}',
    });
    assert.equal(scriptRun.status, 200, scriptRun.status === 200 ? "" : await scriptRun.text());
    scriptStream = await scriptRun.text();
  } finally {
    console.info = info;
  }
  assert.ok(scriptLog);
  const scriptEvidence = JSON.parse(scriptLog).scripts;
  assert.ok(scriptEvidence?.offered.includes("script_execute"));
  assert.ok(scriptEvidence?.called.includes("script_execute"));
  assert.equal(scriptEvidence?.workerOutcome, "exited");
  assert.doesNotMatch(scriptLog, /calc\.py|print\(6 \* 7\)|<script>|requested binary output/u);
  const scriptEvents = scriptStream
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  await captureScriptFixture("ordinary-script-attempt", {
    stream: scriptEvents.filter((event) => event.type !== "reasoning"),
  });
  assert.ok(scriptEvents.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
  const outputEvent = scriptEvents.find(
    (event) => event.type === "activity" && event.script?.kind === "output",
  );
  assert.ok(outputEvent?.type === "activity", JSON.stringify(scriptEvents));
  assert.deepEqual(outputEvent.script, {
    kind: "output",
    text: scriptOutput,
    offset: 0,
    totalBytes: Buffer.byteLength(scriptOutput),
  });
  assert.equal(scriptEvents.at(-1)?.type, "done");
  const published = scriptEvents.find((event) => event.type === "file");
  assert.ok(published?.type === "file", "The script file must use canonical file presentation.");
  const download = await call(`/artifacts/${published.file.id}/download`, {
    headers: {
      "x-grogu-profile": user.id,
      "x-alcove-capabilities": "files-v1",
      "if-match": published.file.version,
    },
  });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), scriptFileBytes);
  const scriptRequest = requests[scriptRequestStart];
  const toolNames = scriptRequest?.tools?.map((tool) => tool.function.name);
  assert.ok(toolNames?.includes("script_execute"));
  assert.ok(toolNames.includes("browser_open"));
  assert.ok(toolNames.includes("web_fetch"));
  assert.ok(!toolNames.includes("web_search"));
  assert.match(
    JSON.stringify(scriptRequest?.messages),
    /VM with no network interface or host shares/u,
  );
  const stagedScript = workerCalls.find((request) => request.op === "workspace.write");
  assert.ok(stagedScript?.op === "workspace.write");
  assert.equal(Buffer.from(stagedScript.data, "base64").toString(), "print(6 * 7)");
  const savedScript = await call(`/chats/${chat.id}`, {
    headers: { "x-alcove-capabilities": "member-scripts-v1,files-v1" },
  });
  const savedScriptChat = (await savedScript.json()).chat;
  assert.equal(Value.Check(ProtectedChatSchema, savedScriptChat), true);
  assert.ok(
    savedScriptChat.messages.some((message: ProtectedMessage) =>
      message.files?.some((file) => file.id === published.file.id),
    ),
  );
  assert.ok(
    savedScriptChat.messages.some((message: ProtectedMessage) =>
      message.activity?.some(
        (item) => item.script?.kind === "output" && item.script.text === scriptOutput,
      ),
    ),
  );
  const legacyScriptChat = (
    await (
      await call(`/chats/${chat.id}`, {
        headers: { "x-alcove-capabilities": "chat-attachments-v1" },
      })
    ).json()
  ).chat;
  assert.ok(
    legacyScriptChat.messages.every(
      (message: ProtectedMessage) =>
        message.activity?.every((item) => item.script === undefined) ?? true,
    ),
  );
  await captureScriptFixture("stream-history", {
    stream: scriptEvents.filter((event) => event.type !== "reasoning"),
    history: savedScriptChat,
    legacyHistory: legacyScriptChat,
  });
  assert.equal(browserSessions.opened, browsersOpened + 1);
  assert.equal(browserSessions.closed, browsersClosed + 1);
  return { chat, savedScriptChat, outputEvent };
}

void test("protected script files preserve ordinary output", async () => {
  await getOrdinaryScriptProof();
});

void test("protected script files preserve selected-child output", async () => {
  const { call, user, browserSessions } = await getScriptHttpFixture();
  const { chat, savedScriptChat, outputEvent } = await getOrdinaryScriptProof();
  const browsersOpened = browserSessions.opened;
  const selectedGrogu = await call(`/chats/${chat.id}/agent`, {
    method: "PATCH",
    headers: { "if-match": savedScriptChat.version },
    body: '{"selectedAgentId":"grogu"}',
  });
  assert.equal(selectedGrogu.status, 200, await selectedGrogu.clone().text());
  const specialistRun = await call(`/chats/${chat.id}/turns`, {
    method: "POST",
    headers: {
      "x-grogu-profile": user.id,
      "x-alcove-capabilities": "member-scripts-v1,specialist-stream-v1,files-v1",
    },
    body: JSON.stringify({
      provider: "sparky",
      text: "Prove temporary script delivery and save the requested binary output",
      mentions: [{ agentId: "travel" }],
    }),
  });
  assert.equal(
    specialistRun.status,
    200,
    specialistRun.status === 200 ? "" : await specialistRun.text(),
  );
  const specialistEvents = (await specialistRun.text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  await captureScriptFixture("specialist-script-attempt", {
    stream: specialistEvents.filter((event) => event.type !== "reasoning"),
  });
  assert.ok(specialistEvents.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
  const childStart = specialistEvents.find((event) => event.type === "child-start");
  const childOutput = specialistEvents.find(
    (event) => event.type === "activity" && event.script?.kind === "output",
  );
  assert.ok(childStart);
  assert.ok(childOutput?.type === "activity");
  assert.ok(childOutput.id.startsWith(`${childStart.runId}:`));
  assert.notEqual(childOutput.id, outputEvent.id);
  const childFile = specialistEvents.find((event) => event.type === "child-file");
  assert.ok(childFile?.type === "child-file");
  assert.equal(childFile.runId, childStart.runId);
  const selectedHistory = (
    await (
      await call(`/chats/${chat.id}`, {
        headers: { "x-alcove-capabilities": "member-scripts-v1,specialist-stream-v1,files-v1" },
      })
    ).json()
  ).chat;
  const selected = selectedHistory.messages.find(
    (message: ProtectedMessage) => message.runId === childStart.runId,
  );
  assert.equal(selected?.text, "Synthetic answer.");
  assert.ok(selected.files?.some((file: ProtectedFileReference) => file.id === childFile.file.id));
  assert.deepEqual(
    selected.activity?.find((item: ProtectedActivity) => item.id === childOutput.id)?.script,
    childOutput.script,
    "The selected child keeps its current run's projected script output after reload.",
  );
  assert.ok(
    selected.activity?.every((item: ProtectedActivity) =>
      item.id.startsWith(`${childStart.runId}:`),
    ),
    "Other runs' script work must not enter the selected child result.",
  );
  assert.equal(browserSessions.opened, browsersOpened + 1, "Only the parent opens a browser.");
  await captureScriptFixture("specialist-history", {
    stream: specialistEvents.filter((event) => event.type !== "reasoning"),
    selectedHistory,
  });
});

function deliveredScriptRun(
  t: TestContext,
  stateDir: string,
  profileId: string,
  automationId: string,
  trigger: "manual" | "scheduled",
) {
  const watchAbort = new AbortController();
  t.after(() => watchAbort.abort());
  return (async () => {
    for await (const event of watch(path.join(stateDir, "state"), {
      signal: watchAbort.signal,
    })) {
      void event;
      const runs = await listProtectedAutomationLifecycleRuns(stateDir, automationId, {
        profileId,
        assertCurrent() {},
        async revalidate() {},
      });
      assert.ok(runs);
      const run = runs.find((entry) => entry.trigger === trigger);
      assert.notEqual(run?.status, "failed", run?.errorCode ?? "Automation failed.");
      if (run?.delivery === "delivered") {
        assert.equal(run.status, "succeeded");
        return run;
      }
    }
    return assert.fail("Automation watcher stopped before delivery.");
  })();
}

// Known flake: hangs when run after other shared script-fixture tests and leaves an armed
// automation behind; see https://github.com/Bokanovskii/grogu-openclaw/issues/487.
void test(
  "protected manual and isolated scheduled runs materialize script tools",
  { skip: "flaky shared script fixture (#487)" },
  async (t) => {
    const { app, call, completed, requests, workerCalls, user } = await getScriptHttpFixture();
    t.after(() => t.mock.timers.reset());
    const writtenStart = workerCalls.filter((request) => request.op === "workspace.write").length;
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    assert.ok(stateDir);
    await app.startAutomations(() => {});
    for (const [trigger, contextAccess] of [
      ["manual", "member"],
      ["scheduled", "isolated"],
    ] as const) {
      if (trigger === "scheduled") {
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      }
      const completion = Promise.withResolvers<void>();
      completed.set(contextAccess, completion);
      const created = await call("/automations", {
        method: "POST",
        body: JSON.stringify({
          name: `${trigger} script tools`,
          instructions: `Stage a temporary script for this ${trigger} tool-exposure check.`,
          whenToNotify: "After the check.",
          agentId: "grogu",
          model: { provider: "sparky", id: "synthetic" },
          contextAccess,
          schedule: { kind: "every", everyMs: 60_000 },
        }),
      });
      assert.equal(created.status, 201, await created.clone().text());
      const automation = (await created.json()).automation;
      const requestStart = requests.length;
      const delivered = deliveredScriptRun(t, stateDir, user.id, automation.id, trigger);
      if (trigger === "manual") {
        const run = await call(`/automations/${automation.id}/run`, { method: "POST" });
        assert.equal(run.status, 202, await run.clone().text());
      } else {
        const enabled = await call(`/automations/${automation.id}`, {
          method: "PATCH",
          headers: { "if-match": automation.version },
          body: '{"enabled":true}',
        });
        assert.equal(enabled.status, 200, await enabled.clone().text());
        t.mock.timers.tick(60_000);
      }
      const [, deliveredRun] = await Promise.all([completion.promise, delivered]);
      const runRequests = requests.slice(requestStart);
      const names = runRequests[0]?.tools?.map((tool) => tool.function.name);
      assert.ok(names && SCRIPT_TOOL_NAMES.every((name) => names.includes(name)));
      assert.equal(names.includes("browser_open"), false);
      assert.equal(names.includes("automation_complete"), false, "only done-when runs complete");
      const written = workerCalls
        .filter((request) => request.op === "workspace.write")
        .slice(writtenStart);
      assert.equal(written.length, completed.size);
      const last = written.at(-1);
      assert.ok(last?.op === "workspace.write");
      assert.equal(Buffer.from(last.data, "base64").toString("utf8"), "print(42)");
      assert.ok(
        workerCalls.some(
          (request) => request.op === "workspace.close" && request.workspaceId === last.workspaceId,
        ),
        "The actual materialized tool's scratch closes before the run returns.",
      );
      assert.equal(deliveredRun.trigger, trigger);
      await captureScriptFixture(`${trigger}-script-exposure`, {
        contextAccess,
        run: deliveredRun,
        tools: names,
        requests: runRequests.map(({ messages }) => ({ messages })),
      });
    }
  },
);

void test("a done-when watch pauses itself once and still delivers its result", async (t) => {
  const { app, call, completed, requests, user } = await getScriptHttpFixture();
  const stateDir = process.env.OPENCLAW_STATE_DIR;
  assert.ok(stateDir);
  await app.startAutomations(() => {});
  const create = async (name: string, doneWhen?: string) => {
    const created = await call("/automations", {
      method: "POST",
      body: JSON.stringify({
        name,
        instructions: "Watch for a synthetic booking.",
        whenToNotify: "Only when a spot opens.",
        ...(doneWhen ? { doneWhen } : {}),
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        // Real timers: an hourly schedule stays armed but never fires during the test.
        schedule: { kind: "every", everyMs: 3_600_000 },
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    return (await created.json()).automation;
  };
  const read = async (id: string) => (await (await call(`/automations/${id}`)).json()).automation;
  const doneWhen = "A synthetic spot is booked.";
  const draft = await create("Synthetic watch", doneWhen);
  const neighbor = await create("Synthetic neighbor");
  const completion = Promise.withResolvers<void>();
  completed.set("member", completion);
  const requestStart = requests.length;
  const delivered = deliveredScriptRun(t, stateDir, user.id, draft.id, "manual");
  const enabled = await call(`/automations/${draft.id}`, {
    method: "PATCH",
    headers: { "if-match": draft.version },
    body: '{"enabled":true}',
  });
  assert.equal(enabled.status, 200, await enabled.clone().text());
  const watched = (await enabled.json()).automation;
  assert.ok(watched.nextCheckAt);
  const started = await call(`/automations/${watched.id}/run`, { method: "POST" });
  assert.equal(started.status, 202, await started.clone().text());
  const [, run] = await Promise.all([completion.promise, delivered]);

  const runRequests = requests.slice(requestStart);
  assert.ok(
    runRequests[0]?.tools?.some((tool) => tool.function.name === "automation_complete"),
    "a run with doneWhen exposes its completion tool",
  );
  assert.match(JSON.stringify(runRequests[0]?.messages), /Call automation_complete only when/u);
  assert.match(JSON.stringify(runRequests[0]?.messages), /\[\[GROGU_NOTIFICATION\]\]/u);
  const receipts = new Map(
    (runRequests.at(-1)?.messages ?? []).flatMap((message) => {
      const tool = message as { role: string; tool_call_id?: string; content?: unknown };
      return tool.role === "tool" && tool.tool_call_id?.startsWith("complete")
        ? [[tool.tool_call_id, String(tool.content)] as const]
        : [];
    }),
  );
  const completedReceipt = /"status": "recorded"/u;
  assert.match(receipts.get("completeforeign") ?? "", /Validation failed/u);
  assert.match(receipts.get("completefirst") ?? "", completedReceipt);
  assert.match(receipts.get("completerepeat") ?? "", completedReceipt, "repeats are idempotent");

  const paused = await read(watched.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.version, watched.version, "pausing keeps the admitted revision");
  assert.equal(paused.nextCheckAt, null);
  assert.deepEqual(await read(neighbor.id), neighbor, "the model cannot target another automation");
  const result = (await (await call(`/automations/${watched.id}/runs`)).json()).runs.find(
    (row: { runId: string }) => row.runId === run.id,
  );
  const alertHeaders = {
    "x-alcove-capabilities": "automation-runs-v1,automation-conversations-v1",
  };
  const inbox = await call("/automations/inbox", { headers: alertHeaders });
  assert.equal(inbox.status, 200, await inbox.clone().text());
  const { entries } = await inbox.json();
  const alert = entries.find((row: { runId: string }) => row.runId === run.id);
  assert.ok(alert?.main, "completion still delivers its report even after a quiet decision");
  const { chat: main } = await (await call(`/chats/${alert.main.chatId}`)).json();
  const mainPost = main.messages.find(
    (message: { id: string }) => message.id === alert.main.messageId,
  );
  assert.equal(
    mainPost?.text,
    "**From Synthetic watch**\n\n🌤️ A spot opened for the Seattle class.",
  );
  assert.equal(result?.text, "Private run note.\n\n🌤️ A spot opened for the Seattle class.");
  assert.ok(
    (await (await call("/automations/inbox")).json()).entries.some(
      (row: { runId: string }) => row.runId === run.id,
    ),
    "completion alerts even after a quiet notification decision",
  );
  const history = (await (await call(`/automations/${watched.id}/run-history`)).json())
    .runs as Array<{ trigger: string }>;
  assert.deepEqual(
    history.map((entry) => entry.trigger),
    ["manual"],
    "no scheduled run is admitted after completion",
  );
});

void test("a done-when run that fails after completing keeps its schedule", async (t) => {
  const { app, call, completed, user } = await getScriptHttpFixture();
  const stateDir = process.env.OPENCLAW_STATE_DIR;
  assert.ok(stateDir);
  await app.startAutomations(() => {});
  const created = await call("/automations", {
    method: "POST",
    body: JSON.stringify({
      name: "Synthetic failing watch",
      instructions: "Fail after completing the synthetic booking watch.",
      whenToNotify: "Only when a spot opens.",
      doneWhen: "A synthetic spot is booked.",
      agentId: "grogu",
      model: { provider: "sparky", id: "synthetic" },
      contextAccess: "member",
      schedule: { kind: "every", everyMs: 3_600_000 },
    }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const draft = (await created.json()).automation;
  const enabled = await call(`/automations/${draft.id}`, {
    method: "PATCH",
    headers: { "if-match": draft.version },
    body: '{"enabled":true}',
  });
  assert.equal(enabled.status, 200, await enabled.clone().text());
  const watched = (await enabled.json()).automation;
  const completion = Promise.withResolvers<void>();
  completion.promise.catch(() => {});
  completed.set("member", completion);
  const watchAbort = new AbortController();
  t.after(() => watchAbort.abort());
  const failed = (async () => {
    for await (const event of watch(path.join(stateDir, "state"), {
      signal: watchAbort.signal,
    })) {
      void event;
      const runs = await listProtectedAutomationLifecycleRuns(stateDir, watched.id, {
        profileId: user.id,
        assertCurrent() {},
        async revalidate() {},
      });
      const run = runs?.find((entry) => entry.trigger === "manual");
      // A run is visible as queued before it starts; only a terminal status has settled.
      if (run && run.status !== "queued" && run.status !== "running") {
        return run;
      }
    }
    return assert.fail("Automation watcher stopped before the run settled.");
  })();
  const started = await call(`/automations/${watched.id}/run`, { method: "POST" });
  assert.equal(started.status, 202, await started.clone().text());
  const run = await failed;

  assert.equal(run.status, "failed");
  const current = (await (await call(`/automations/${watched.id}`)).json()).automation;
  assert.equal(current.enabled, true, "a failed run does not pause the automation");
  assert.ok(current.nextCheckAt, "the automation keeps its schedule");
  const results = (await (await call(`/automations/${watched.id}/runs`)).json()).runs as Array<{
    text?: string;
  }>;
  assert.ok(!results.some((row) => row.text?.startsWith("✅ Done:")));
});

beforeTests(async () => {
  const command = "~/.local/bin/heavy -- bash grogu/protected/test-http-isolated.sh";
  assert.equal(
    process.env.OPENCLAW_PROTECTED_ISOLATED_TEST,
    "1",
    `Run this fixture with: ${command}`,
  );
  const denied = await new Promise<boolean>((resolve) => {
    const socket = connectSocket({ host: "198.51.100.1", port: 443 });
    socket.setTimeout(2_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code === "EPERM" || error.code === "EACCES");
    });
  });
  assert.ok(denied, `Native network isolation was not verified. Run: ${command}`);
});

const protectedTestStateDirs = new Set<string>();
const originalOpenClawStateDir = process.env.OPENCLAW_STATE_DIR;
const originalProtectedKeyFile = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
const sqliteEncryptionStateDir =
  originalOpenClawStateDir ?? path.resolve(".artifacts", `protected-http-${randomUUID()}`);
const sqliteEncryptionKeyFile = `${sqliteEncryptionStateDir}.protected-storage-key`;
beforeTests(async () => {
  await mkdir(sqliteEncryptionStateDir, { recursive: true, mode: 0o700 });
  await writeFile(sqliteEncryptionKeyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  process.env.OPENCLAW_STATE_DIR = sqliteEncryptionStateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = sqliteEncryptionKeyFile;
});
after(async () => {
  for (const cleanup of scriptHttpCleanup) {
    await cleanup();
  }
  await Promise.all(
    [...protectedTestStateDirs].map(async (stateDir) => {
      await rm(stateDir, { recursive: true, force: true });
    }),
  );
  await rm(sqliteEncryptionKeyFile, { force: true });
  if (originalOpenClawStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
    await rm(sqliteEncryptionStateDir, { recursive: true, force: true });
  } else {
    process.env.OPENCLAW_STATE_DIR = originalOpenClawStateDir;
  }
  if (originalProtectedKeyFile === undefined) {
    delete process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
  } else {
    process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = originalProtectedKeyFile;
  }
});

function providerSse(events: Array<{ type: string; [field: string]: unknown }>, named = false) {
  return new Response(
    events
      .map((event) => `${named ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function captureScriptFixture(name: string, value: unknown) {
  const directory = process.env.OPENCLAW_MEMBER_SCRIPTS_CAPTURE_DIR;
  if (!directory) {
    return;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(directory, `${name}.json`),
    JSON.stringify(value, (key, entry) => (key === "reasoning" ? undefined : entry), 2),
    { flag: "wx", mode: 0o600 },
  );
}

function responsesReply(
  text: string,
  usage: {
    input_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens?: number;
    output_tokens_details?: { reasoning_tokens?: number };
    total_tokens?: number;
  } | null = {
    input_tokens: 3,
    output_tokens: 1,
    total_tokens: 4,
  },
  summary?: string,
) {
  const content = { type: "output_text", text, annotations: [] };
  const message = { type: "message", id: "msg_family", role: "assistant", content: [content] };
  const part = { type: "summary_text", text: summary ?? "" };
  const reasoning = { type: "reasoning", id: "rs_family", summary: [part] };
  const at = summary === undefined ? 0 : 1;
  return providerSse([
    ...(summary === undefined
      ? []
      : [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...reasoning, summary: [] },
          },
          {
            type: "response.reasoning_summary_part.added",
            item_id: "rs_family",
            output_index: 0,
            summary_index: 0,
            part: { ...part, text: "" },
          },
          {
            type: "response.reasoning_summary_text.delta",
            item_id: "rs_family",
            output_index: 0,
            summary_index: 0,
            delta: summary,
          },
          {
            type: "response.reasoning_summary_text.done",
            item_id: "rs_family",
            output_index: 0,
            summary_index: 0,
            text: summary,
          },
          {
            type: "response.reasoning_summary_part.done",
            item_id: "rs_family",
            output_index: 0,
            summary_index: 0,
            part,
          },
          { type: "response.output_item.done", output_index: 0, item: reasoning },
        ]),
    { type: "response.output_item.added", output_index: at, item: { ...message, content: [] } },
    {
      type: "response.content_part.added",
      output_index: at,
      content_index: 0,
      part: { ...content, text: "" },
    },
    { type: "response.output_text.delta", output_index: at, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: at, item: message },
    {
      type: "response.completed",
      response: {
        id: "resp_family",
        status: "completed",
        output: [...(summary === undefined ? [] : [reasoning]), message],
        ...(usage ? { usage } : {}),
      },
    },
  ]);
}

void test("marked private connector turns and replay use only the qualified owner's Copilot route", async (t) => {
  const stateDir = path.resolve(".artifacts", `private-copilot-pilot-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await useTestStorageKey(t, stateDir);
  const model = "gpt-6-luna";
  const baseUrl = "https://api.individual.githubcopilot.com";
  const token = "synthetic-pilot-token";
  const login = "synthetic-qualified-login";
  const canary = "SYNTHETIC_PILOT_PRIVATE_EVENT";
  const withheldCanary = "SYNTHETIC_PILOT_WITHHELD_EVENT";
  const diagnostics: string[] = [];
  const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  t.after(() => setDiagnosticsEnabledForProcess(diagnosticsEnabled));
  t.after(
    onTrustedInternalDiagnosticEvent(
      (event, _metadata, privateData) => diagnostics.push(JSON.stringify({ event, privateData })),
      undefined,
      { includePrivateData: true },
    ),
  );
  const caps = "model-accounts-server-v1,model-account-delegation-v1";
  const requests: string[] = [];
  const unexpectedDestinations: string[] = [];
  const accountUrl = "https://api.github.com/copilot_internal/user";
  const catalogUrl = `${baseUrl}/models`;
  const qualificationRequests: string[] = [];
  let redirectQualificationUrl: string | undefined;
  const qualificationEnv = captureEnv(["HTTPS_PROXY", "OPENCLAW_DEBUG_PROXY_ENABLED"]);
  t.after(() => qualificationEnv.restore());
  let endpoint: string | undefined = baseUrl;
  let mode: "read" | "replay" | "redirect" | "revoke" = "read";
  let fixtureCompleted = false;
  let connectorCalls = 0;
  const offer = (name: string) => {
    const item = {
      type: "function_call",
      id: `fc_${mode}`,
      call_id: `call_${mode}`,
      name,
      arguments: "{}",
    };
    return providerSse([
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      {
        type: "response.function_call_arguments.delta",
        output_index: 0,
        item_id: item.id,
        delta: "{}",
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: { id: `resp_${mode}`, status: "completed", output: [item] },
      },
    ]);
  };
  installFixtureFetch(
    t,
    async (input, init) => {
      const request = new Request(input, init);
      if (
        (request.url === accountUrl || request.url === catalogUrl) &&
        request.headers.get("authorization") === `Bearer ${token}`
      ) {
        assert.equal(request.method, "GET");
        assert.equal(request.redirect, "manual");
        qualificationRequests.push(request.url);
        if (redirectQualificationUrl === request.url) {
          return new Response(null, {
            status: 307,
            headers: { location: `${baseUrl}/unapproved-qualification` },
          });
        }
      }
      if (request.url === accountUrl) {
        return Response.json({ endpoints: { api: endpoint } });
      }
      if (request.url === catalogUrl) {
        return Response.json({
          data: [model, "gpt-5.4"].map((id) => ({
            id,
            name: id,
            model_picker_enabled: true,
            vendor: "OpenAI",
            supported_endpoints: ["/responses"],
            capabilities: { type: "chat", limits: { max_context_window_tokens: 32_000 } },
          })),
        });
      }
      if (request.url !== `${baseUrl}/responses`) {
        unexpectedDestinations.push(request.url);
        return new Response(null, { status: 404 });
      }
      const body = await request.text();
      requests.push(body);
      const payload = JSON.parse(body);
      if (payload.model === "gpt-5.4") {
        assert.equal(
          request.headers.get("authorization") === "Bearer synthetic-client-token",
          true,
        );
        assert.doesNotMatch(body, /SYNTHETIC_PILOT_PRIVATE_EVENT|calendar_list_events/u);
        return responsesReply("Unmarked turn.");
      }
      assert.equal(payload.model, model);
      assert.equal(request.headers.get("authorization") === `Bearer ${token}`, true);
      if (mode === "redirect") {
        return new Response(null, { status: 307, headers: { location: `${baseUrl}/unapproved` } });
      }
      if ((mode === "read" || mode === "revoke") && !body.includes(`call_${mode}`)) {
        assert.ok(
          payload.tools.some(({ name }: { name: string }) => name === "calendar_list_events"),
        );
        assert.ok(
          !payload.tools.some(({ name }: { name: string }) =>
            /web|browser|script|sessions_send/u.test(name),
          ),
        );
        return offer("calendar_list_events");
      }
      assert.ok(body.includes(canary));
      return responsesReply(`Private answer: ${canary}`);
    },
    async () => {},
    () => fixtureCompleted,
  );
  const fixture = await createSharingFixture(t, undefined, undefined, {
    stateDir,
    assertStorageHostCurrent() {},
  });
  const { call, ok, chats, id } = fixture;
  const admission = (await listProtectedAdmissions(stateDir)).find(
    ({ profileId }) => profileId === id("admin"),
  );
  assert.ok(admission?.profileId && admission.subject);
  const owner = {
    id: admission.id,
    profileId: admission.profileId,
    issuer: admission.issuer,
    subject: admission.subject,
    revision: admission.revision,
  };
  const authority = { profileId: owner.profileId, assertCurrent() {} };
  const connect = () =>
    connectUserModelAccountAsync(
      {
        ownerProfileId: owner.profileId,
        credential: {
          type: "token",
          provider: "github-copilot",
          token: bindGithubCopilotToken(token, "github.com"),
        },
        assertCurrent() {},
        requireProtectedStorage: true,
      },
      { context: captureProtectedStateWorkerContext(stateDir) },
    );
  const connected = await connect();
  const chat = await chats.create(
    authority,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "owner-private",
  );
  const entry = await chats.readEntry(authority, chat.id);
  assert.ok(entry.lifecycleRevision);
  const ordinary = { chatId: chat.id, lifecycleRevision: entry.lifecycleRevision };
  const canonical = await canonicalProtectedTurns(
    t,
    stateDir,
    "active",
    undefined,
    false,
    undefined,
    true,
  );
  fixture.useCanonicalTurns(canonical.turns);
  fixture.useSyntheticMainConnectors({
    owner,
    model,
    ordinary: { ...ordinary, sessionHash: login },
    operationsForRequest() {
      if (mode !== "read" && mode !== "revoke") {
        return undefined;
      }
      const operation = {
        calendarId: "synthetic",
        start: "2026-03-08T08:00:00Z",
        end: "2026-03-09T08:00:00Z",
        limit: 1,
      };
      return {
        calendar: {
          operation,
          selectedIds: [operation.calendarId],
          revoked: t.signal,
          client: {
            async callTool() {
              connectorCalls++;
              if (mode === "revoke") {
                await ok(
                  await call(
                    "admin",
                    "/model-accounts/github-copilot",
                    {
                      method: "DELETE",
                      headers: { "x-test-login": login },
                    },
                    caps,
                  ),
                  204,
                );
              }
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      events: [
                        {
                          ...operation,
                          title: mode === "revoke" ? withheldCanary : canary,
                          isAllDay: false,
                        },
                      ],
                      truncated: false,
                    }),
                  },
                ],
              };
            },
          },
        },
      };
    },
  });
  const pilot = {
    owner,
    target: { ...ordinary, kind: "ordinary" as const },
    authProfileId: connected.authProfileId,
    sessionHash: login,
    baseUrl,
  };
  await fixture.restart({
    syntheticPrivateReplay: undefined,
    privateConnectorCopilotPilot: pilot,
    ownerCopilotAllChats: true,
  });
  const turn = (overrides = {}, session = login, chatId = chat.id) =>
    call(
      "admin",
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        headers: { "x-test-login": session },
        body: {
          text: "Synthetic calendar question.",
          requestId: randomUUID(),
          provider: "github-copilot",
          model,
          account: "server",
          ...overrides,
        },
      },
      caps,
    );
  for (const response of [
    await turn({ provider: "sparky", model: "synthetic", account: undefined }),
    await turn({ model: "gpt-5.4" }),
    await turn({ accountGrantId: randomUUID() }),
    await turn({ credential: { accessToken: "synthetic-client-token" }, account: undefined }),
    await turn({}, "another-login"),
  ]) {
    assert.equal(response.status, 403, await response.text());
  }
  for (const observed of [undefined, `${baseUrl}/`, "https://api.business.githubcopilot.com"]) {
    endpoint = observed;
    const start = qualificationRequests.length;
    assert.equal((await turn()).status, 403);
    assert.deepEqual(qualificationRequests.slice(start), [accountUrl]);
  }
  endpoint = baseUrl;
  for (const [url, expected] of [
    [accountUrl, [accountUrl]],
    [catalogUrl, [accountUrl, catalogUrl]],
  ] as const) {
    redirectQualificationUrl = url;
    const start = qualificationRequests.length;
    assert.equal((await turn()).status, 502);
    assert.deepEqual(qualificationRequests.slice(start), expected);
  }
  redirectQualificationUrl = undefined;
  const beforeProxy = qualificationRequests.length;
  process.env.HTTPS_PROXY = "https://proxy.example.invalid";
  try {
    assert.equal((await turn()).status, 403);
  } finally {
    qualificationEnv.restore();
  }
  process.env.OPENCLAW_DEBUG_PROXY_ENABLED = "1";
  try {
    assert.equal((await turn()).status, 403);
  } finally {
    qualificationEnv.restore();
  }
  assert.equal(qualificationRequests.length, beforeProxy);
  assert.equal(requests.length, 0);
  assert.equal(connectorCalls, 0);

  const beforeFirstTurn = qualificationRequests.length;
  assert.match(
    await (await turn()).text(),
    /"type":"done"/u,
    JSON.stringify({ requests: requests.length, connectorCalls, errors: canonical.errors }),
  );
  assert.equal(connectorCalls, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(qualificationRequests.slice(beforeFirstTurn), [accountUrl, catalogUrl]);
  mode = "replay";
  assert.match(await (await turn()).text(), /"type":"done"/u);
  assert.match(requests.at(-1)!, /SYNTHETIC_PILOT_PRIVATE_EVENT/u);
  assert.ok(
    !JSON.parse(requests.at(-1)!).tools?.some(
      ({ name }: { name: string }) => name === "calendar_list_events",
    ),
  );
  const { chat: unmarked } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  assert.match(
    await (
      await turn(
        {
          model: "gpt-5.4",
          account: undefined,
          credential: {
            accessToken: bindGithubCopilotToken("synthetic-client-token", "github.com"),
          },
        },
        login,
        unmarked.id,
      )
    ).text(),
    /"type":"done"/u,
  );

  mode = "redirect";
  const beforeRedirect = requests.length;
  assert.match(await (await turn()).text(), /"type":"error"/u);
  assert.equal(requests.length, beforeRedirect + 1);
  mode = "revoke";
  assert.match(await (await turn()).text(), /"type":"error"/u);
  assert.equal(connectorCalls, 2);
  assert.equal(requests.length, beforeRedirect + 2);
  assert.ok(requests.every((body) => !body.includes(withheldCanary)));
  assert.notEqual((await connect()).authProfileId, pilot.authProfileId);
  assert.equal((await turn()).status, 403);
  assert.deepEqual(unexpectedDestinations, []);

  await fixture.restart({ syntheticPrivateReplay: undefined });
  assert.equal(
    (
      await turn({
        model: "gpt-5.4",
        account: undefined,
        credential: {
          accessToken: bindGithubCopilotToken("synthetic-client-token", "github.com"),
        },
      })
    ).status,
    403,
  );
  assert.equal(requests.length, beforeRedirect + 2);

  const { chatId: mainId } = await ok(
    await call("admin", "/conversations/main", {}, "automation-conversations-v1"),
  );
  const main = await chats.readEntry(authority, mainId);
  assert.ok(main.lifecycleRevision);
  // Seed the durable state this replay route consumes; marking at the entry is covered separately.
  assert.equal(
    await runProtectedSharing(
      stateDir,
      "protectedSharing.markExistingChatPrivate",
      {
        ownerProfileId: owner.profileId,
        chatId: mainId,
        owner,
        lifecycleRevision: main.lifecycleRevision,
      },
      authority.assertCurrent,
    ),
    "marked",
  );
  const beforeMain = qualificationRequests.length;
  assert.equal((await turn({}, login, mainId)).status, 403, "The origin is off by default.");
  assert.equal(qualificationRequests.length, beforeMain);
  mode = "replay";
  fixture.useSyntheticMainConnectors({
    owner,
    model,
    operationsForRequest() {
      assert.fail("Installed replay must not acquire connector authority.");
    },
  });
  const replayOptions = {
    syntheticPrivateReplay: undefined,
    privateConnectorCopilotOrigin: baseUrl,
  };
  await fixture.restart(replayOptions);
  const firstMain = await turn({ text: canary }, login, mainId);
  assert.equal(firstMain.status, 200);
  assert.match(await firstMain.text(), /"type":"done"/u, JSON.stringify(canonical.errors));
  assert.deepEqual(qualificationRequests.slice(beforeMain), [accountUrl, catalogUrl]);
  await fixture.restart(replayOptions);
  const afterRestart = await turn({}, "fresh-owner-login", mainId);
  assert.equal(afterRestart.status, 200);
  assert.match(await afterRestart.text(), /"type":"done"/u, JSON.stringify(canonical.errors));
  assert.match(requests.at(-1)!, /SYNTHETIC_PILOT_PRIVATE_EVENT/u);
  assert.doesNotMatch(
    requests.at(-1)!,
    /gmail_search_threads|calendar_list_events|recent_messages/u,
  );
  assert.deepEqual(qualificationRequests.slice(beforeMain), [
    accountUrl,
    catalogUrl,
    accountUrl,
    catalogUrl,
  ]);
  await ok(await call("admin", "/model-accounts/github-copilot", { method: "DELETE" }, caps), 204);
  assert.equal((await turn({}, login, mainId)).status, 403);
  assert.equal(qualificationRequests.length, beforeMain + 4);

  await waitForDiagnosticEventsDrained();
  assert.ok(diagnostics.length > 0, "Unmarked work should still produce diagnostics.");
  assert.doesNotMatch(diagnostics.join("\n"), /SYNTHETIC_PILOT_(PRIVATE|WITHHELD)_EVENT/u);
  fixtureCompleted = true;
});

async function listen(server: Server) {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function close(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

void test("protected script Stop confirms owned native cleanup before acknowledgment", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-script-stop-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const cleanupEntered = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const executionStarted = Promise.withResolvers<void>();
  let turnSignal: AbortSignal | undefined;
  let closes = 0;
  const control: MemberWorkerControl = {
    async exchange(request, assertCurrent) {
      assertCurrent();
      let fields: object;
      switch (request.op) {
        case "readiness":
          fields = { ready: true };
          break;
        case "workspace.open":
          fields = { opened: true };
          break;
        case "workspace.write":
          fields = { nextOffset: request.totalBytes, complete: true };
          break;
        case "workspace.execute":
          fields = { accepted: true };
          break;
        case "workspace.status":
          fields = {
            state: "running",
            settled: false,
            executionSettled: false,
            workspaceClosed: false,
            exitCode: null,
            textBytes: 0,
            textTruncated: false,
          };
          break;
        case "workspace.close":
          closes++;
          cleanupEntered.resolve();
          await releaseCleanup.promise;
          fields = { closing: true, settled: true };
          break;
        case "network.exchange":
          fields = { messages: [] };
          break;
        default:
          assert.fail("Unexpected script control.");
      }
      assertCurrent();
      return {
        version: request.version,
        requestId: request.requestId,
        op: request.op,
        ...("workspaceId" in request ? { workspaceId: request.workspaceId } : {}),
        ...("jobId" in request ? { jobId: request.jobId } : {}),
        ...(request.op === "network.exchange"
          ? { channelId: request.channelId, networkVersion: request.networkVersion }
          : {}),
        ...fields,
      };
    },
  };
  const broker = createProtectedScriptBroker({
    enabled: true,
    control,
    onCleanupError: (error) => assert.fail(String(error)),
  });
  await broker.start();
  t.after(() => broker.shutdown());
  t.after(() => releaseCleanup.resolve());
  const origin = "https://client.example";
  const issuer = "https://script-stop.example";
  const expiresAt = Date.now() + 120000;
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: ["script-a", "script-b"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request) => ({
      issuer,
      subject: request.headers.get("x-synthetic-subject") ?? "script-a",
      kind: "human",
      sessionId: request.headers.get("x-synthetic-subject") ?? "script-a",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 2,
    maxFileBytes: 64000,
    turns: {
      models: [{ provider: "sparky", id: "synthetic-script", label: "Synthetic" }],
      scriptAvailability: broker.availability,
      stopScripts: broker.closeTurn,
      async run(turn) {
        turnSignal = turn.signal;
        const session = broker.openSession({
          memberId: turn.profileId,
          sessionId: turn.target.nativeSessionId,
          runId: turn.runId,
          signal: turn.signal,
          assertCurrent: turn.assertCurrent,
          revalidate: turn.revalidate,
          inputs: [],
        });
        try {
          await session.bindings.write({ path: "main.py", text: "print(1)" });
          await session.bindings.execute({ language: "python", path: "main.py" });
          executionStarted.resolve();
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        } finally {
          await session.close();
          broker.releaseTurn({ memberId: turn.profileId, runId: turn.runId });
        }
      },
      async steer() {
        assert.fail("No steering in script Stop fixture.");
      },
    },
  });
  const server = createProtectedServer(origin, app.fetch);
  const url = await listen(server);
  t.after(async () => {
    await closeProtectedServer(server, app, stateDir);
    await rm(stateDir, { recursive: true, force: true });
  });
  const call = (subject: string, route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", origin);
    headers.set("content-type", "application/json");
    headers.set("x-synthetic-subject", subject);
    return fetch(`${url}/api/protected/v1${route}`, { ...init, headers });
  };
  const responseA = await call("script-a", "/me");
  assert.equal(responseA.status, 200, await responseA.clone().text());
  const a = (await responseA.json()).user;
  const responseB = await call("script-b", "/me");
  assert.equal(responseB.status, 200, await responseB.clone().text());
  const b = (await responseB.json()).user;
  const negotiated = await call("script-a", "/me", {
    headers: { "x-alcove-capabilities": "profile-v1,member-scripts-v1" },
  });
  assert.equal(negotiated.status, 200, await negotiated.clone().text());
  const me = await negotiated.json();
  assert.equal(
    Value.Check(ProtectedMeSchema, me),
    true,
    JSON.stringify(
      [...Value.Errors(ProtectedMeSchema, me)].map(({ instancePath, keyword }) => ({
        instancePath,
        keyword,
      })),
    ),
  );
  assert.deepEqual(me.capabilities.scripts, { available: true, reason: "ready" });
  assert.equal((await (await call("script-a", "/me")).json()).capabilities.scripts, undefined);
  const created = await call("script-a", "/chats", {
    method: "POST",
    headers: { "x-grogu-profile": a.id },
    body: "{}",
  });
  assert.equal(created.status, 200, await created.clone().text());
  const chat = (await created.json()).chat;
  const running = await call("script-a", `/chats/${chat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": a.id },
    body: '{"provider":"sparky","text":"Run a calculation"}',
  });
  assert.equal(running.status, 200, running.status === 200 ? "" : await running.text());
  const reader = running.body!.getReader();
  const start = await reader.read();
  const { runId } = JSON.parse(new TextDecoder().decode(start.value));
  await executionStarted.promise;
  const route = `/chats/${chat.id}/runs/${runId}/stop`;
  const forged = await call("script-b", route, {
    method: "POST",
    headers: { "x-grogu-profile": b.id },
  });
  assert.equal(forged.status, 404);
  assert.equal(closes, 0);
  const stopping = call("script-a", route, {
    method: "POST",
    headers: { "x-grogu-profile": a.id },
  });
  await cleanupEntered.promise;
  assert.equal(turnSignal?.aborted, false, "Abort alone must not supply a cleanup receipt.");
  releaseCleanup.resolve();
  const stopped = await stopping;
  assert.equal(stopped.status, 200, await stopped.clone().text());
  const stopResult = await stopped.json();
  assert.deepEqual(stopResult, { stopped: true });
  assert.equal(turnSignal?.aborted, true);
  await captureScriptFixture("me-stop", {
    me,
    start: JSON.parse(new TextDecoder().decode(start.value)),
    stop: { method: "POST", route, status: stopped.status, body: stopResult },
    deniedStop: { status: forged.status, body: await forged.json() },
  });
  await reader.cancel();
});

void test("protected responses use neutral service wording", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-copy-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const origin = "https://client.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: "https://identity.example",
    directory: { issuer: "https://identity.example", allowedSubjects: ["synthetic-copy-user"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async () => ({
      issuer: "https://identity.example",
      subject: "synthetic-copy-user",
      kind: "human",
      sessionId: "synthetic-copy-session",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 1,
    maxFileBytes: 1024,
    turns: {
      models: [],
      async run() {},
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const response = await app.fetch(
    new Request(`${origin}/api/protected/v1/me`, {
      headers: { "x-alcove-capabilities": "profile-v1" },
    }),
  );
  assert.equal(response.status, 200);
  const { user, disclosure } = await response.json();
  assert.equal(user.displayName, "");
  assert.equal(user.setupRequired, true);
  assert.equal(
    disclosure,
    "Encrypted on Grogu's server. The server admin can read your chats. Your chats and generated files are stored on the server until you delete them, with no backups, so a disk failure can lose your history. The server records your last app activity, including automatic refreshes. Daily message counts, token totals, model names, and error counts do not expire. Device and visit provider credentials are used only for the current request. With your explicit Model accounts consent, the server stores your provider credential encrypted for new requests across signed-in clients and your automations. Host administrators can access server-held credentials. Agents can fetch public URLs. When Brave Search is configured, Brave receives the search words.",
  );
  const memoryCapability = await app.fetch(
    new Request(`${origin}/api/protected/v1/me`, {
      headers: { "x-alcove-capabilities": "profile-v1,memory-v1" },
    }),
  );
  assert.deepEqual((await memoryCapability.json()).capabilities.memory, { review: false });
  const unavailableMemory = await app.fetch(
    new Request(`${origin}/api/protected/v1/memory`, {
      headers: { "x-grogu-profile": user.id },
    }),
  );
  assert.equal(unavailableMemory.status, 503);
  for (const route of ["/providers/github-copilot/connect", "/providers/openai/renew"]) {
    const result = await app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        method: "POST",
        headers: { origin, "x-grogu-profile": user.id },
      }),
    );
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error.message, "This provider connection is not enabled.");
  }
  const failures = [
    new FailoverError("synthetic", { reason: "auth", provider: "sparky" }),
    Object.assign(new Error("synthetic"), { code: "ENOSPC" }),
    Object.assign(new Error("synthetic"), { code: "too-large" }),
  ];
  assert.deepEqual(
    failures.map((failure) => publicError(failure).message),
    [
      "Sparky did not accept the service key. Choose another model, or ask the server operator to check Sparky.",
      "The service could not save because storage is full.",
      "A file exceeds the file size limit.",
    ],
  );
});

void test("member memory review reads only the current member's encrypted notes", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-memory-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject });
  }
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const memberMemory = createProtectedMemberMemory();
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    encryption,
    memoryReview: createProtectedMemoryReview(),
    memberMemory,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { userBytes: 1_000_000, globalBytes: 2_000_000, freeFloorBytes: 1 },
    turns: {
      models: [],
      async run() {},
      async steer() {
        assert.fail("This fixture does not steer turns.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (
    user: string,
    route: string,
    headers: Record<string, string> = {},
    method = "GET",
  ) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        method,
        headers: { origin, cookie: user, ...headers },
      }),
    );
  const legacyMe = await (await call("alice", "/me")).json();
  assert.equal(legacyMe.capabilities.memory, undefined);
  const meResponse = await call("alice", "/me", {
    "x-alcove-capabilities": "profile-v1,memory-v1",
  });
  assert.equal(meResponse.status, 200, await meResponse.clone().text());
  const me = await meResponse.json();
  assert.deepEqual(me.capabilities.memory, { review: true });
  const bob = (await (await call("bob", "/me")).json()).user;
  const owned = await createAuthorizedUserFiles({
    usersRoot,
    profileId: me.user.id,
    assertCurrent() {},
    maxBytes: 64_000,
    encryption,
  });
  t.after(() => owned.dispose());
  const bobOwned = await createAuthorizedUserFiles({
    usersRoot,
    profileId: bob.id,
    assertCurrent() {},
    maxBytes: 64_000,
    encryption,
  });
  t.after(() => bobOwned.dispose());
  await bobOwned.write("member-memory/memory/bob.md", "Bob's synthetic memory.");
  const content = `Synthetic private memory: ${"x".repeat(13_000)}`;
  await owned.write("member-memory/memory/2026-01-01.md", content);
  const aliceHeaders = { "x-grogu-profile": me.user.id };
  const list = await (await call("alice", "/memory", aliceHeaders)).json();
  assert.ok(Value.Check(ProtectedMemoryListResponseSchema, list));
  assert.equal(list.notes.length, 1);
  const note = list.notes[0];
  assert.ok(note);
  const read = await (await call("alice", `/memory/${note.id}`, aliceHeaders)).json();
  assert.ok(Value.Check(ProtectedMemoryReadResponseSchema, read));
  assert.equal(read.text, content);
  const bobHeaders = { "x-grogu-profile": bob.id };
  assert.equal((await (await call("bob", "/memory", bobHeaders)).json()).notes.length, 1);
  assert.equal((await call("bob", `/memory/${note.id}`, bobHeaders)).status, 404);
  assert.equal((await call("bob", "/memory", aliceHeaders)).status, 403);

  await owned.write("member-memory/memory/other.md", "A different synthetic memory.");
  await owned.write("chats/synthetic/keep.txt", "Keep this chat file.");
  const v2Headers = { ...aliceHeaders, "x-alcove-capabilities": "memory-v2" };
  const v2Me = await (await call("alice", "/me", v2Headers)).json();
  assert.deepEqual(v2Me.capabilities.memory, { review: true, delete: true });
  const v2Read = await (await call("alice", `/memory/${note.id}`, v2Headers)).json();
  assert.match(v2Read.revision, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal((await call("alice", `/memory/${note.id}`, v2Headers, "DELETE")).status, 428);
  assert.equal(
    (
      await call(
        "alice",
        `/memory/${note.id}`,
        { ...v2Headers, origin: "https://untrusted.example", "if-match": v2Read.revision },
        "DELETE",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(
        "bob",
        `/memory/${note.id}`,
        {
          ...bobHeaders,
          "x-alcove-capabilities": "memory-v2",
          "if-match": v2Read.revision,
        },
        "DELETE",
      )
    ).status,
    404,
  );
  await owned.write("member-memory/memory/2026-01-01.md", `${content}\nNewer memory.`);
  const stale = await call(
    "alice",
    `/memory/${note.id}`,
    { ...v2Headers, "if-match": v2Read.revision },
    "DELETE",
  );
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, "memory_changed");
  const fresh = await (await call("alice", `/memory/${note.id}`, v2Headers)).json();
  assert.equal(
    (
      await call(
        "alice",
        `/memory/${note.id}`,
        { ...v2Headers, "if-match": fresh.revision },
        "DELETE",
      )
    ).status,
    204,
  );
  assert.equal(
    await owned.readText("member-memory/memory/other.md"),
    "A different synthetic memory.",
  );
  assert.equal(await owned.readText("chats/synthetic/keep.txt"), "Keep this chat file.");
  assert.equal(await bobOwned.readText("member-memory/memory/bob.md"), "Bob's synthetic memory.");
  assert.equal((await call("alice", `/memory/${note.id}`, v2Headers)).status, 404);
  await owned.write("member-memory/memory/legacy.md", Buffer.from([0xff]));
  const updatedList = await (await call("alice", "/memory", v2Headers)).json();
  const legacy = updatedList.notes.find(
    (entry: { name: string }) => entry.name === "memory/legacy.md",
  );
  assert.ok(legacy);
  const legacyRead = await (await call("alice", `/memory/${legacy.id}`, v2Headers)).json();
  await owned.write("member-memory/memory/legacy.md", Buffer.from([0xfe]));
  const changedBytes = await call(
    "alice",
    `/memory/${legacy.id}`,
    { ...v2Headers, "if-match": legacyRead.revision },
    "DELETE",
  );
  assert.equal(changedBytes.status, 409);
});

const memberMemorySetupBudget = { timeout: 240_000 };

void test(
  "member memory follows the authenticated member across protected chats",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "cross-chat");
  },
);

void test(
  "side chats answer with small and overflowing inherited member history",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "side-history");
  },
);

void test(
  "side chats reject a failed final memory excerpt and recover on retry",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "side-history-failure");
  },
);

void test(
  "a failed member memory flush stops overflow compaction",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "overflow-failure");
  },
);

void test(
  "in-turn compaction flushes member memory before summarizing",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "threshold");
  },
);

void test(
  "isolated automation requests exclude member context",
  memberMemorySetupBudget,
  async (t) => {
    await exerciseMemberMemoryBoundary(t, "automation-isolation");
  },
);

async function exerciseMemberMemoryBoundary(
  setup: TestContext,
  scenario:
    | "cross-chat"
    | "overflow-failure"
    | "threshold"
    | "automation-isolation"
    | "side-history"
    | "side-history-failure",
) {
  const sideHistory = scenario === "side-history" || scenario === "side-history-failure";
  const stateRoot = process.env.OPENCLAW_STATE_DIR;
  assert.ok(
    stateRoot &&
      path.relative(path.resolve(".artifacts"), stateRoot).startsWith("protected-proof-"),
  );
  const stateDir = path.join(stateRoot, scenario);
  process.env.OPENCLAW_STATE_DIR = stateDir;
  setup.after(() => {
    process.env.OPENCLAW_STATE_DIR = stateRoot;
  });
  protectedTestStateDirs.add(stateDir);
  const usersDir = path.join(stateDir, "users");
  const workspaceDir = path.join(stateDir, "workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await Promise.all(
    [usersDir, workspaceDir, agentDir].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })),
  );
  await prepareProtectedSharedState(stateDir, () => {});
  await writeFile(path.join(workspaceDir, "MEMORY.md"), "Synthetic forbidden workspace memory.");
  const requests: Array<{
    messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    tools?: Array<{ function: { name: string } }>;
    authorization?: string;
  }> = [];
  let isolationTargets:
    | { isolated: string; member: string; unclassified: string; foreign: string }
    | undefined;
  let failFlush = false;
  let failOverflowFlush = false;
  let failThresholdFlush = false;
  let overflowThresholdFlush = false;
  let overflowPending = false;
  const provider = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ ...body, authorization: request.headers.authorization });
      const messages = body.messages as Array<{ role: string; content?: unknown }>;
      const last = messages.at(-1);
      const prompt = messages.toReversed().find((message) => message.role === "user")?.content;
      const command = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
      const isFlush = command.includes("Pre-compaction memory flush");
      const isSummary = messages.some(
        (message) =>
          message.role === "system" &&
          typeof message.content === "string" &&
          message.content.includes("context summarization assistant"),
      );
      const syntheticInputTokens = Math.ceil(
        messages.reduce((bytes, message) => bytes + Buffer.byteLength(JSON.stringify(message)), 0) /
          2,
      );
      if (sideHistory && isFlush && !isSummary && syntheticInputTokens > 32_000) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message: `This model's maximum context length is 32000 tokens. However, your messages resulted in ${syntheticInputTokens} tokens.`,
              type: "invalid_request_error",
              code: "context_length_exceeded",
            },
          }),
        );
        return;
      }
      if (
        overflowThresholdFlush &&
        isFlush &&
        JSON.stringify(messages).includes("Trigger threshold flush overflow")
      ) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message:
                "This model's maximum context length is 32000 tokens. However, your messages resulted in 33000 tokens.",
              type: "invalid_request_error",
              code: "context_length_exceeded",
            },
          }),
        );
        return;
      }
      if (
        overflowPending &&
        (command.includes("Trigger overflow") ||
          (scenario === "automation-isolation" && command.includes("Synthetic isolation probe"))) &&
        !isFlush &&
        !isSummary
      ) {
        overflowPending = false;
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message:
                "This model's maximum context length is 32000 tokens. However, your messages resulted in 33000 tokens.",
              type: "invalid_request_error",
              code: "context_length_exceeded",
            },
          }),
        );
        return;
      }
      const tool = isFlush
        ? {
            name: "memory_store",
            arguments: JSON.stringify({
              content:
                (failFlush &&
                  (!sideHistory ||
                    JSON.stringify(messages).includes("Synthetic inherited end sentinel"))) ||
                (failOverflowFlush &&
                  JSON.stringify(messages).includes("Trigger overflow failure")) ||
                (failThresholdFlush &&
                  JSON.stringify(messages).includes("Trigger threshold failure"))
                  ? " "
                  : JSON.stringify(messages).includes("Trigger overflow")
                    ? "Synthetic in-turn compaction memory"
                    : "Synthetic flush preserved memory",
            }),
          }
        : command.includes("Remember")
          ? {
              name: "memory_store",
              arguments: JSON.stringify({ content: "Synthetic blue lighthouse preference" }),
            }
          : command.includes("Read")
            ? {
                name: "memory_get",
                arguments: JSON.stringify({
                  path: command.slice(command.indexOf("Read ") + 5).split(/\s/u)[0],
                }),
              }
            : {
                name: "memory_search",
                arguments: JSON.stringify({
                  query: command.includes("forbidden") ? "forbidden workspace" : "lighthouse",
                }),
              };
      const isolatedProbe =
        command.includes("Synthetic isolation probe") ||
        (scenario === "automation-isolation" &&
          command.includes("Continue the current task from the existing transcript") &&
          messages.some((message) =>
            JSON.stringify(message.content).includes("Synthetic conversation summary."),
          ));
      const childRoute =
        command.includes("Synthetic child isolation probe") &&
        messages.some(
          (message) =>
            message.role === "system" &&
            JSON.stringify(message.content).includes("## Current agent: Grogu (grogu)"),
        ) &&
        last?.role !== "tool";
      const forbiddenCalls = [
        { name: "memory_search", arguments: { query: "lighthouse" } },
        { name: "memory_get", arguments: { path: "MEMORY.md" } },
        { name: "memory_store", arguments: { content: "Synthetic forbidden write" } },
        { name: "sessions_search", arguments: { query: "sentinel" } },
        {
          name: "sessions_send",
          arguments: { sessionKey: isolationTargets?.member, message: "Synthetic send" },
        },
        { name: "sessions_spawn", arguments: { task: "Synthetic spawn" } },
        {
          name: "message",
          arguments: { action: "send", target: "synthetic", message: "Synthetic send" },
        },
        { name: "session_status", arguments: { sessionKey: isolationTargets?.member } },
        { name: "intent", arguments: {} },
      ];
      const delta = isSummary
        ? { role: "assistant", content: "Synthetic conversation summary." }
        : childRoute
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "route-isolation-child",
                  type: "function",
                  function: {
                    name: "route_to_agent",
                    arguments: JSON.stringify({
                      agentId: "travel",
                      brief: "Synthetic isolation probe child",
                    }),
                  },
                },
              ],
            }
          : isolatedProbe && last?.role !== "tool"
            ? {
                role: "assistant",
                tool_calls: [
                  ...forbiddenCalls.map((call, index) => ({
                    index,
                    id: `isolationcall${index}batch${requests.length}`,
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                  })),
                  ...[
                    { id: "listsessions", name: "sessions_list", arguments: { limit: 25 } },
                    ...Object.entries(isolationTargets ?? {}).map(([kind, sessionKey]) => ({
                      id: `read${kind}`,
                      name: "sessions_history",
                      arguments: { sessionKey },
                    })),
                    ...(body.tools?.some(
                      (candidate: { function: { name: string } }) =>
                        candidate.function.name === "next_check",
                    )
                      ? [{ id: "nextcheck", name: "next_check", arguments: { in: "2m" } }]
                      : []),
                  ].map((call, index) => ({
                    index: forbiddenCalls.length + index,
                    id: `${call.id}batch${requests.length}`,
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                  })),
                ],
              }
            : last?.role === "tool"
              ? { role: "assistant", content: isFlush ? "NO_REPLY" : JSON.stringify(last.content) }
              : {
                  role: "assistant",
                  tool_calls: [
                    { index: 0, id: "memory-call", type: "function", function: tool },
                    ...(command.includes("Remember and inspect my automations")
                      ? [
                          {
                            index: 1,
                            id: "automation-call",
                            type: "function",
                            function: { name: "automations_list", arguments: "{}" },
                          },
                        ]
                      : []),
                    ...(command.includes("Recall in authoring")
                      ? [
                          {
                            index: 1,
                            id: "authoring-call",
                            type: "function",
                            function: { name: "automation_draft_read", arguments: "{}" },
                          },
                        ]
                      : []),
                  ],
                };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({
          id: "synthetic",
          object: "chat.completion.chunk",
          created: 1,
          model: "synthetic",
          choices: [{ index: 0, delta, finish_reason: null }],
        })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({
          id: "synthetic",
          object: "chat.completion.chunk",
          created: 1,
          model: "synthetic",
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: isSummary || last?.role === "tool" ? "stop" : "tool_calls",
            },
          ],
          ...(command.includes("Trigger threshold") && last?.role === "tool" && !isFlush
            ? { usage: { prompt_tokens: 31_999, completion_tokens: 1, total_tokens: 32_000 } }
            : {}),
        })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    })().catch(() => response.destroy());
  });
  const providerOrigin = await listen(provider);
  setup.after(() => close(provider));
  const serviceRoot = fileURLToPath(new URL("../..", import.meta.url));
  const base = protectedOpenClawConfig(stateDir, serviceRoot);
  const config: OpenClawConfig = {
    ...base,
    agents: {
      ...base.agents,
      defaults: {
        ...base.agents?.defaults,
        compaction: { keepRecentTokens: 128, memoryFlush: { forceFlushTranscriptBytes: 1 } },
      },
      entries: {
        protected: { workspace: workspaceDir, agentDir, memory: { search: { enabled: false } } },
      },
    },
    models: {
      mode: "replace",
      providers: {
        sparky: {
          baseUrl: `${providerOrigin}/v1`,
          api: "openai-completions",
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: "synthetic",
              name: "Synthetic",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_000,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
  };
  const encryption = createStorageValueEncryption(randomBytes(32));
  setup.after(() => encryption.dispose());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 300_000;
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://synthetic.example", subject });
  }
  const memory = createProtectedMemberMemory();
  const { publishConfiguredModelRuntimeSnapshots } =
    await import("../../src/gateway/server-startup-model-runtime.js");
  await publishConfiguredModelRuntimeSnapshots({ cfg: config, workspaceDir });
  const { createProtectedSharedTurnRuntime } = await import("./turn-runtime.js");
  await createProtectedSharedTurnRuntime({ config, agentDir, workspaceDir }, [
    { provider: "sparky" },
  ]).warm("protected");
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://synthetic.example",
    stateDir,
    usersRoot: await root(usersDir),
    encryption,
    memberMemory: memory,
    agentExtensions: [travelFixtureAgent],
    memoryReview: createProtectedMemoryReview(),
    maxChatsPerUser: scenario === "automation-isolation" ? 5 : 4,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    directory: { issuer: "https://synthetic.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => {
      const subject = request.headers.get("cookie")!;
      return {
        issuer: "https://synthetic.example",
        subject,
        kind: "human",
        expiresAt,
        sessionId: createHash("sha256").update(subject).digest("hex"),
        assertCurrent() {},
        async revalidate() {},
      };
    },
    turns: createCanonicalProtectedTurns({
      config,
      workspaceDir,
      agentDir,
      memberMemory: memory,
      models: [
        {
          provider: "sparky",
          id: "synthetic",
          label: "Synthetic",
          thinking: { levels: ["low", "medium", "ultra"], default: "ultra" },
        },
      ],
      resolveSparkyKey: async () => "synthetic-request-only-key",
    }),
  });
  const server = createProtectedServer(origin, app.fetch);
  const url = await listen(server);
  setup.after(() => closeProtectedServer(server, app, stateDir));
  const call = (user: string, route: string, init?: RequestInit) =>
    fetch(`${url}/api/protected/v1${route}`, {
      ...init,
      headers: mergeRequestHeaders(
        { origin, cookie: user, "content-type": "application/json" },
        init?.headers,
      ),
    });
  await setup.test("exercises the member memory boundary", { timeout: 90_000 }, async (t) => {
    const alice = (await (await call("alice", "/me")).json()).user;
    const chat = async (user: string, selectedAgentId: string) => {
      const response = await call(user, "/chats", {
        method: "POST",
        body: JSON.stringify({ selectedAgentId }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).chat.id as string;
    };
    const turn = async (
      user: string,
      profileId: string,
      id: string,
      text: string,
      expectFailure = false,
      automationsChat = false,
    ) => {
      const response = await call(user, `/chats/${id}/turns`, {
        method: "POST",
        headers: {
          "x-grogu-profile": profileId,
          ...(sideHistory ? { "x-alcove-capabilities": "side-chats-v1,specialist-stream-v1" } : {}),
          ...(automationsChat ? { "x-alcove-capabilities": "automations-chat-v1" } : {}),
        },
        body: JSON.stringify({ provider: "sparky", text }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const events = await response.text();
      assert.match(
        events,
        expectFailure ? /"type":"error".*"code":"unavailable"/u : /"type":"done"/u,
        events,
      );
      return events;
    };
    const aliceGrogu = await chat("alice", "grogu");
    if (sideHistory) {
      const seeder = createProtectedChats({
        stateDir,
        maxChatsPerUser: 4,
        agentCatalog: createProtectedAgentCatalog(),
        usersRoot: await root(usersDir),
        maxFileBytes: 64_000,
      });
      const authority = { profileId: alice.id, assertCurrent() {} };
      const parentScope = { ...seeder.scope(authority, aliceGrogu), sessionId: aliceGrogu };
      const seed = (content: string) =>
        appendTranscriptMessages(parentScope, {
          messages: [
            { message: { role: "user", content, timestamp: Date.now() } },
            {
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Synthetic parent reply." }],
                api: "openai-completions",
                provider: "sparky",
                model: "synthetic",
                usage: makeZeroUsageSnapshot(),
                stopReason: "stop",
                timestamp: Date.now(),
              },
            },
          ],
        });
      const fork = async () => {
        const response = await call("alice", `/chats/${aliceGrogu}/side`, {
          method: "POST",
          headers: { "x-grogu-profile": alice.id, "x-alcove-capabilities": "side-chats-v1" },
          body: JSON.stringify({ requestId: randomUUID() }),
        });
        assert.equal(response.status, 201, await response.clone().text());
        return (await response.json()).chat.id as string;
      };
      const largeHistory = `Synthetic inherited start sentinel. ${"history ".repeat(8_000)}Synthetic inherited end sentinel.`;
      if (scenario === "side-history") {
        await seed("Synthetic inherited small-parent sentinel.");
        const smallSide = await fork();
        const smallStart = requests.length;
        await turn("alice", alice.id, smallSide, "Recall my preference in the small side chat");
        assert.match(JSON.stringify(requests.slice(smallStart)), /small-parent sentinel/u);
        await seed(largeHistory);
        const largeSide = await fork();
        const largeStart = requests.length;
        await turn("alice", alice.id, largeSide, "Recall my preference in the large side chat");
        const captured = requests.slice(largeStart);
        const flushes = captured.filter((request) =>
          JSON.stringify(request.messages).includes("Pre-compaction memory flush"),
        );
        assert.ok(
          flushes.length > 0,
          "the inherited conversation must reach real memory execution",
        );
        assert.match(JSON.stringify(flushes), /inherited start sentinel/u);
        assert.match(JSON.stringify(flushes), /inherited end sentinel/u);
        const excerpts = flushes
          .filter((request) => request.messages.at(-1)?.role === "user")
          .flatMap((request) =>
            request.messages.flatMap((message) => {
              const parts =
                typeof message.content === "string"
                  ? [message.content]
                  : Array.isArray(message.content)
                    ? message.content.flatMap((part) =>
                        isRecord(part) && part.type === "text" && typeof part.text === "string"
                          ? [part.text]
                          : [],
                      )
                    : [];
              return parts
                .filter((text) => text.includes("<conversation-data>\n"))
                .map((text) =>
                  text.slice(
                    text.indexOf("<conversation-data>\n") + "<conversation-data>\n".length,
                    text.indexOf("\n</conversation-data>"),
                  ),
                );
            }),
          );
        assert.ok(excerpts.length > 1, "oversized memory inference must use bounded excerpts");
        assert.ok(
          excerpts.join("").includes(largeHistory),
          "memory inference must retain all parent text",
        );
        for (const request of captured) {
          assert.equal(request.authorization, "Bearer synthetic-request-only-key");
        }
        const parent = await seeder.read(authority, aliceGrogu);
        assert.ok(parent.messages.some((message) => message.text === largeHistory));
        return;
      }
      await seed(largeHistory);
      const failureSide = await fork();
      failFlush = true;
      const failureStart = requests.length;
      await turn(
        "alice",
        alice.id,
        failureSide,
        "Recall with a failing final memory excerpt",
        true,
      );
      const failedRequests = requests.slice(failureStart);
      assert.match(JSON.stringify(failedRequests), /inherited start sentinel/u);
      assert.match(JSON.stringify(failedRequests), /inherited end sentinel/u);
      assert.ok(
        failedRequests.every(
          (request) =>
            !JSON.stringify(request.messages).includes("context summarization assistant"),
        ),
        "a later failed excerpt must prevent compaction despite earlier successful excerpts",
      );
      failFlush = false;
      await turn("alice", alice.id, failureSide, "Recall after the memory tool recovers");
      return;
    }
    if (scenario === "automation-isolation") {
      await turn(
        "alice",
        alice.id,
        aliceGrogu,
        "Remember my lighthouse preference. Synthetic other chat history sentinel.",
      );
      const files = await createAuthorizedUserFiles({
        usersRoot: await root(usersDir),
        profileId: alice.id,
        assertCurrent() {},
        maxBytes: 64_000,
        encryption,
      });
      t.after(() => files.dispose());
      await files.create(`chats/${aliceGrogu}/sentinel.txt`, "Synthetic other chat file sentinel.");
      const now = Math.floor(Date.now() / 60_000) * 60_000;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      await app.startAutomations(() => {});
      const headers = {
        "x-grogu-profile": alice.id,
        "x-alcove-capabilities":
          "automations-context-v1, automation-runs-v1, automation-results-v1, automations-pacing-v1",
      };
      const automationCall = (route: string, init?: RequestInit) =>
        call("alice", route, { ...init, headers: mergeRequestHeaders(headers, init?.headers) });
      const createAutomation = async (
        instructions: string,
        contextAccess: "isolated" | "member" = "isolated",
        subject = "alice",
        profileId = alice.id,
      ) => {
        const response = await call(subject, "/automations", {
          method: "POST",
          headers: { ...headers, "x-grogu-profile": profileId },
          body: JSON.stringify({
            name: "Synthetic isolated automation",
            instructions,
            whenToNotify: "After each run.",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            contextAccess,
            schedule: { kind: "every", everyMs: 60_000 },
            ...(instructions === "Synthetic isolation probe"
              ? { pacing: { minMs: 60_000, maxMs: 180_000 } }
              : {}),
          }),
        });
        assert.equal(response.status, 201, await response.clone().text());
        return (await response.json()).automation;
      };
      const watchAbort = new AbortController();
      t.after(() => watchAbort.abort());
      const waitForDelivery = async (
        id: string,
        trigger: "manual" | "scheduled",
        profileId = alice.id,
        excludedRunId?: string,
      ) => {
        for await (const event of watch(path.join(stateDir, "state"), {
          signal: watchAbort.signal,
        })) {
          void event;
          const runs = await listProtectedAutomationLifecycleRuns(stateDir, id, {
            profileId,
            assertCurrent() {},
            async revalidate() {},
          });
          assert.ok(runs);
          const failed = runs.find(
            (entry) =>
              entry.trigger === trigger &&
              entry.id !== excludedRunId &&
              ["failed", "skipped"].includes(entry.status),
          );
          assert.equal(failed, undefined, JSON.stringify(failed));
          const run = runs.find(
            (entry) =>
              entry.trigger === trigger &&
              entry.id !== excludedRunId &&
              entry.delivery === "delivered",
          );
          if (run) {
            return run;
          }
        }
        throw new Error("Automation storage watcher stopped before delivery.");
      };
      const runNow = async (
        id: string,
        subject = "alice",
        profileId = alice.id,
        excludedRunId?: string,
      ) => {
        const delivery = waitForDelivery(id, "manual", profileId, excludedRunId);
        void delivery.catch(() => {});
        const response = await call(subject, `/automations/${id}/run`, {
          method: "POST",
          headers: { ...headers, "x-grogu-profile": profileId },
        });
        assert.equal(response.status, 202, await response.clone().text());
        return await delivery;
      };
      const checkRequest = (request: (typeof requests)[number]) => {
        const names = request.tools?.map((tool) => tool.function.name) ?? [];
        assert.ok(
          names.every(
            (name) =>
              !name.startsWith("memory_") &&
              (!name.startsWith("sessions_") ||
                name === "sessions_list" ||
                name === "sessions_history" ||
                name === "sessions_send") &&
              name !== "message" &&
              name !== "session_status" &&
              name !== "intent",
          ),
        );
        const serialized = JSON.stringify(request);
        assert.doesNotMatch(serialized, /Synthetic blue lighthouse preference/u);
        assert.doesNotMatch(serialized, /Synthetic other chat (history|file) sentinel/u);
        assert.doesNotMatch(serialized, /Synthetic forbidden workspace memory/u);
        if (!serialized.includes("context summarization assistant")) {
          assert.equal(
            serialized.split(
              "This automation is isolated. You can list and read only admitted isolated automation runs.",
            ).length - 1,
            1,
          );
          assert.match(
            serialized,
            /sessions_send mode=post is available, it stages a result only for host-authorized Main or linked destinations/u,
          );
        }
      };
      const checkToolResults = (request: (typeof requests)[number], specialist = false) => {
        assert.ok(isolationTargets);
        const currentTurn = request.messages.slice(
          request.messages.findLastIndex((message) => message.role === "user") + 1,
        );
        const results = currentTurn.filter((message) => message.role === "tool");
        const forbidden = results.filter((message) =>
          message.tool_call_id?.startsWith("isolation"),
        );
        assert.equal(forbidden.length, 9);
        for (const result of forbidden) {
          const denied = result.tool_call_id?.startsWith("isolationcall4")
            ? specialist
              ? /Tool sessions_send not found/u
              : /Only request-bound steering is available/u
            : result.tool_call_id?.startsWith("isolationcall6")
              ? /Tool message not found/u
              : /unavailable in isolated automations/u;
          assert.match(
            JSON.stringify(result.content),
            denied,
            `Forbidden tool result ${result.tool_call_id}`,
          );
        }
        const list = results.find((message) => message.tool_call_id?.startsWith("listsessions"));
        assert.ok(
          list,
          `Missing list result: ${results.map((result) => result.tool_call_id).join(", ")}`,
        );
        const listContent = JSON.stringify(list.content);
        const sessionId = (key: string) => key.slice(key.lastIndexOf(":") + 1);
        assert.ok(listContent.includes(sessionId(isolationTargets.isolated)));
        for (const kind of ["member", "unclassified", "foreign"] as const) {
          assert.ok(!listContent.includes(sessionId(isolationTargets[kind])));
        }
        const allowed = results.find((message) => message.tool_call_id?.startsWith("readisolated"));
        assert.ok(allowed);
        assert.match(JSON.stringify(allowed.content), /Synthetic allowed isolated run/u);
        for (const kind of ["member", "unclassified", "foreign"]) {
          const denied = results.find((message) => message.tool_call_id?.startsWith(`read${kind}`));
          assert.ok(denied, `${kind} history must return a tool result`);
          assert.match(JSON.stringify(denied.content), /unavailable|not available/iu);
        }
      };
      const checkIsolatedRequests = (start: number) => {
        const captured = requests.slice(start);
        assert.ok(captured.length >= 2, "the provider must receive tool results");
        for (const name of ["sessions_list", "sessions_history", "sessions_send"]) {
          assert.ok(
            captured.some((request) => request.tools?.some((tool) => tool.function.name === name)),
            `the provider must receive ${name}`,
          );
        }
        for (const request of captured) {
          checkRequest(request);
        }
        const last = captured.at(-1);
        assert.ok(last);
        checkToolResults(last);
      };
      const member = await createAutomation("Synthetic member baseline", "member");
      const memberStart = requests.length;
      const memberRun = await runNow(member.id);
      const memberRequests = requests.slice(memberStart);
      assert.ok(memberRequests[0]?.tools?.some((tool) => tool.function.name === "memory_search"));
      assert.ok(memberRequests[0]?.tools?.some((tool) => tool.function.name === "sessions_list"));
      assert.match(JSON.stringify(memberRequests), /Synthetic blue lighthouse preference/u);

      const seed = await createAutomation("Synthetic allowed isolated run");
      const seedRun = await runNow(seed.id);
      const bob = (await (await call("bob", "/me")).json()).user;
      assert.ok(seedRun.resultId);
      const publicHeaders = (profileId: string) => ({
        "x-grogu-profile": profileId,
        "x-alcove-capabilities": "automations-public-v1, automation-results-v1",
      });
      const publicCall = (subject: string, profileId: string, route: string, init?: RequestInit) =>
        call(subject, route, {
          ...init,
          headers: mergeRequestHeaders(publicHeaders(profileId), init?.headers),
        });
      const publish = (id: string, method: "PUT" | "DELETE") =>
        publicCall("alice", alice.id, `/automations/${id}/publication`, { method });
      const follow = (method: "PUT" | "DELETE") =>
        publicCall("bob", bob.id, `/automations/${seed.id}/follow`, { method });
      const publicRuns = `/automations/public/${seed.id}/runs`;
      assert.equal((await publish(member.id, "PUT")).status, 404);
      assert.equal((await publish(seed.id, "PUT")).status, 200);
      assert.equal((await publicCall("bob", bob.id, publicRuns)).status, 404);
      assert.equal((await follow("PUT")).status, 200);
      const ownerResultResponse = await publicCall(
        "alice",
        alice.id,
        `/automations/${seed.id}/runs/${seedRun.resultId}`,
      );
      assert.equal(ownerResultResponse.status, 200);
      const ownerResult = (await ownerResultResponse.json()).run;
      const followerResultResponse = await publicCall(
        "bob",
        bob.id,
        `${publicRuns}/${seedRun.resultId}`,
      );
      assert.equal(followerResultResponse.status, 200);
      const followerResult = (await followerResultResponse.json()).run;
      assert.deepEqual(followerResult, {
        id: seedRun.resultId,
        runAtMs: ownerResult.runAtMs,
        completedAtMs: ownerResult.completedAtMs,
        text: ownerResult.text,
      });
      assert.deepEqual((await (await publicCall("bob", bob.id, publicRuns)).json()).runs, [
        followerResult,
      ]);
      assert.equal(
        (await publicCall("bob", bob.id, `/automations/${seed.id}/runs/${seedRun.resultId}`))
          .status,
        404,
      );
      assert.equal((await follow("DELETE")).status, 204);
      assert.equal((await publicCall("bob", bob.id, publicRuns)).status, 404);
      assert.equal((await follow("PUT")).status, 200);
      assert.equal((await publish(seed.id, "DELETE")).status, 200);
      assert.equal(
        (await publicCall("bob", bob.id, `${publicRuns}/${seedRun.resultId}`)).status,
        404,
      );
      const foreign = await createAutomation(
        "Synthetic foreign isolated run",
        "isolated",
        "bob",
        bob.id,
      );
      const foreignRun = await runNow(foreign.id, "bob", bob.id);
      assert.ok(seedRun.runChatId);
      assert.ok(memberRun.runChatId);
      assert.ok(foreignRun.runChatId);
      isolationTargets = {
        isolated: `agent:protected:family:${alice.id}:${seedRun.runChatId}`,
        member: `agent:protected:family:${alice.id}:${memberRun.runChatId}`,
        unclassified: `agent:protected:family:${alice.id}:${aliceGrogu}`,
        foreign: `agent:protected:family:${bob.id}:${foreignRun.runChatId}`,
      };
      const isolated = await createAutomation("Synthetic isolation probe");
      const manualStart = requests.length;
      const manualRun = await runNow(isolated.id);
      checkIsolatedRequests(manualStart);
      const enabled = await automationCall(`/automations/${isolated.id}`, {
        method: "PATCH",
        headers: { "if-match": isolated.version },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(enabled.status, 200, await enabled.clone().text());
      const delivery = waitForDelivery(isolated.id, "scheduled");
      const scheduledStart = requests.length;
      t.mock.timers.tick(60_000);
      await delivery;
      checkIsolatedRequests(scheduledStart);
      const paced = await automationCall(`/automations/${isolated.id}`);
      assert.equal(paced.status, 200, await paced.clone().text());
      const pacedAutomation = (await paced.json()).automation;
      assert.equal(pacedAutomation.nextCheckReason, "model");
      assert.equal(pacedAutomation.nextCheckAt, new Date(now + 180_000).toISOString());

      overflowPending = true;
      const compactionStart = requests.length;
      await runNow(isolated.id, "alice", alice.id, manualRun.id);
      const compactionRequests = requests.slice(compactionStart);
      assert.ok(
        compactionRequests.some((request) =>
          JSON.stringify(request.messages).includes("context summarization assistant"),
        ),
        "the isolated run must reach compaction",
      );
      assert.ok(
        compactionRequests.every(
          (request) => !JSON.stringify(request.messages).includes("Pre-compaction memory flush"),
        ),
        "isolated compaction must not flush member memory",
      );
      checkIsolatedRequests(compactionStart);

      t.mock.timers.reset();
      const child = await createAutomation("Synthetic child isolation probe");
      const childStart = requests.length;
      await runNow(child.id);
      const childRequests = requests.slice(childStart);
      const childContinuation = childRequests.find(
        (request) =>
          JSON.stringify(request.messages).includes("## Current agent: Travel (travel)") &&
          request.messages.some((message) => message.role === "tool"),
      );
      assert.ok(childContinuation, "a real specialist child must return tool results");
      assert.ok(!childContinuation.tools?.some((tool) => tool.function.name === "sessions_send"));
      for (const name of ["sessions_list", "sessions_history"]) {
        assert.ok(
          childContinuation.tools?.some((tool) => tool.function.name === name),
          `the specialist must receive ${name}`,
        );
      }
      for (const request of childRequests) {
        checkRequest(request);
      }
      checkToolResults(childContinuation, true);
      return;
    }
    if (scenario === "overflow-failure") {
      await turn("alice", alice.id, aliceGrogu, "Remember my lighthouse preference");
      const beforeFailedOverflow = requests.length;
      failOverflowFlush = true;
      overflowPending = true;
      await turn("alice", alice.id, aliceGrogu, "Trigger overflow failure", true);
      const failedRequests = requests.slice(beforeFailedOverflow);
      assert.ok(
        failedRequests.some((request) => {
          const messages = JSON.stringify(request.messages);
          return (
            messages.includes("Pre-compaction memory flush") &&
            messages.includes("Trigger overflow failure")
          );
        }),
        "the failed overflow must attempt to save the current conversation",
      );
      assert.ok(
        failedRequests.every(
          (request) =>
            !JSON.stringify(request.messages).includes("context summarization assistant"),
        ),
        "a failed member flush must prevent compaction",
      );
      return;
    }
    if (scenario === "threshold") {
      await turn("alice", alice.id, aliceGrogu, "Remember my lighthouse preference");
      const beforeThreshold = requests.length;
      await turn("alice", alice.id, aliceGrogu, "Trigger threshold");
      const thresholdRequests = requests.slice(beforeThreshold);
      const summaryIndex = thresholdRequests.findIndex((request) =>
        JSON.stringify(request.messages).includes("context summarization assistant"),
      );
      assert.notEqual(summaryIndex, -1, "the turn must reach in-turn compaction");
      const summaryRequest = thresholdRequests[summaryIndex];
      assert.ok(summaryRequest);
      assert.equal(summaryRequest.authorization, "Bearer synthetic-request-only-key");
      assert.ok(
        thresholdRequests.slice(0, summaryIndex).some((request) => {
          const messages = JSON.stringify(request.messages);
          return (
            messages.includes("Pre-compaction memory flush") &&
            messages.includes("Trigger threshold")
          );
        }),
        "in-turn compaction must flush the current conversation first",
      );
      failThresholdFlush = true;
      const beforeFailure = requests.length;
      await turn("alice", alice.id, aliceGrogu, "Trigger threshold failure");
      const failureRequests = requests.slice(beforeFailure);
      assert.ok(
        failureRequests.some((request) => {
          const messages = JSON.stringify(request.messages);
          return (
            messages.includes("Pre-compaction memory flush") &&
            messages.includes("Trigger threshold failure")
          );
        }),
      );
      assert.ok(
        failureRequests.every(
          (request) =>
            !JSON.stringify(request.messages).includes("context summarization assistant"),
        ),
        "a failed in-turn flush must prevent compaction",
      );
      failThresholdFlush = false;
      overflowThresholdFlush = true;
      const beforeFlushOverflow = requests.length;
      await turn("alice", alice.id, aliceGrogu, "Trigger threshold flush overflow");
      const flushOverflowRequests = requests.slice(beforeFlushOverflow);
      const failedFlushIndex = flushOverflowRequests.findIndex((request) => {
        const messages = JSON.stringify(request.messages);
        return (
          messages.includes("Pre-compaction memory flush") &&
          messages.includes("Trigger threshold flush overflow")
        );
      });
      assert.notEqual(
        failedFlushIndex,
        -1,
        "the current conversation must reach the overflowing flush",
      );
      assert.ok(
        flushOverflowRequests
          .slice(failedFlushIndex)
          .every(
            (request) =>
              !JSON.stringify(request.messages).includes("context summarization assistant"),
          ),
        "an overflowing member flush must not compact its detached snapshot",
      );
      assert.doesNotMatch(JSON.stringify(requests), /Synthetic forbidden workspace memory/u);
      return;
    }
    const bob = (await (await call("bob", "/me")).json()).user;
    const aliceTravel = await chat("alice", "travel");
    const bobGrogu = await chat("bob", "grogu");
    const bobTravel = await chat("bob", "travel");
    const automationCatalogResponse = await call("alice", "/automations/catalog", {
      headers: {
        "x-grogu-profile": alice.id,
        "x-alcove-capabilities": "automations-chat-v1",
      },
    });
    assert.equal(
      automationCatalogResponse.status,
      200,
      await automationCatalogResponse.clone().text(),
    );
    const automationCatalog = await automationCatalogResponse.json();
    assert.equal(automationCatalog.capabilities.automations.chat?.list, true);
    const beforeCombined = requests.length;
    await turn("alice", alice.id, aliceGrogu, "Remember and inspect my automations", false, true);
    const combinedRequests = requests.slice(beforeCombined);
    const toolSets = combinedRequests.map((request) =>
      (request.tools ?? []).map((tool) => tool.function.name),
    );
    assert.ok(
      toolSets.some(
        (names) => names.includes("memory_store") && names.includes("automations_list"),
      ),
      JSON.stringify(toolSets),
    );
    const toolOutputs = combinedRequests.flatMap((request) =>
      request.messages.flatMap((message) =>
        message.role === "tool" && typeof message.content === "string"
          ? [JSON.parse(message.content)]
          : [],
      ),
    );
    assert.ok(toolOutputs.some((output) => output.writeApplied === false));
    const authoringCapabilities = "automations-chat-v1, automations-authoring-v1";
    const authoringResponse = await call("alice", "/automations/authoring", {
      method: "POST",
      headers: {
        "x-grogu-profile": alice.id,
        "x-alcove-capabilities": authoringCapabilities,
      },
    });
    assert.equal(authoringResponse.status, 201, await authoringResponse.clone().text());
    const authoringChat = (await authoringResponse.json()).chat;
    const beforeAuthoring = requests.length;
    const authoringTurn = await call("alice", `/chats/${authoringChat.id}/turns`, {
      method: "POST",
      headers: {
        "x-grogu-profile": alice.id,
        "x-alcove-capabilities": authoringCapabilities,
      },
      body: JSON.stringify({
        provider: "sparky",
        text: "Recall in authoring",
        authoring: {
          draftRevision: "1",
          draft: {
            name: "Synthetic authoring draft",
            instructions: "Summarize public project updates.",
            whenToNotify: "Only when there is a meaningful update.",
            agentId: "travel",
            model: { provider: "sparky", id: "synthetic" },
            thinking: "low",
            schedule: { kind: "every", everyMs: 60_000 },
          },
        },
      }),
    });
    assert.equal(authoringTurn.status, 200, await authoringTurn.clone().text());
    assert.match(await authoringTurn.text(), /"type":"done"/u);
    const authoringRequests = requests.slice(beforeAuthoring);
    assert.ok(
      authoringRequests.some((request) => {
        const names = new Set((request.tools ?? []).map((tool) => tool.function.name));
        return names.has("memory_search") && names.has("automation_draft_read");
      }),
      "authoring must offer both member memory and draft tools",
    );
    const authoringOutputs = authoringRequests.flatMap((request) =>
      request.messages
        .filter((message) => message.role === "tool" && typeof message.content === "string")
        .map((message) => message.content),
    );
    assert.match(JSON.stringify(authoringOutputs), /Synthetic blue lighthouse preference/u);
    assert.match(JSON.stringify(authoringOutputs), /Synthetic authoring draft/u);
    await turn("alice", alice.id, aliceGrogu, "Recall lighthouse");
    const list = await (
      await call("alice", "/memory", { headers: { "x-grogu-profile": alice.id } })
    ).json();
    assert.equal(list.notes.length, 1);
    assert.match(
      await turn("alice", alice.id, aliceTravel, "Recall lighthouse"),
      /Synthetic blue lighthouse preference/u,
    );
    const bobSearch = await turn("bob", bob.id, bobGrogu, "Recall lighthouse");
    assert.match(bobSearch, /results/u);
    assert.doesNotMatch(bobSearch, /Synthetic blue lighthouse preference/u);
    const bobRead = await turn("bob", bob.id, bobTravel, `Read ${list.notes[0].name}`);
    assert.match(bobRead, /not_found/u);
    assert.doesNotMatch(bobRead, /Synthetic blue lighthouse preference/u);
    const note = await (
      await call("alice", `/memory/${list.notes[0].id}`, {
        headers: { "x-grogu-profile": alice.id },
      })
    ).json();
    assert.match(note.text, /Synthetic blue lighthouse preference/u);
    assert.match(note.text, /Synthetic flush preserved memory/u);
    const ciphertext = await readFile(
      path.join(
        usersDir,
        authorizedUserFilesDirectory(alice.id),
        "member-memory",
        list.notes[0].name,
      ),
    );
    assert.equal(isStorageValueEncrypted(ciphertext), true);
    assert.equal(ciphertext.includes("Synthetic blue lighthouse preference"), false);
    assert.deepEqual(
      (await (await call("bob", "/memory", { headers: { "x-grogu-profile": bob.id } })).json())
        .notes,
      [],
    );
    assert.equal(
      (await call("bob", `/memory/${list.notes[0].id}`, { headers: { "x-grogu-profile": bob.id } }))
        .status,
      404,
    );
    assert.doesNotMatch(
      await turn("bob", bob.id, bobTravel, "Recall forbidden workspace"),
      /Synthetic forbidden workspace memory/u,
    );
    assert.equal(
      (
        await call("bob", `/chats/${aliceGrogu}/turns`, {
          method: "POST",
          headers: { "x-grogu-profile": alice.id },
          body: JSON.stringify({ provider: "sparky", text: "Recall lighthouse" }),
        })
      ).status,
      404,
    );
    assert.equal(
      (await call("bob", "/memory", { headers: { "x-grogu-profile": alice.id } })).status,
      403,
    );
    const beforeOverflow = requests.length;
    overflowPending = true;
    await turn("alice", alice.id, aliceGrogu, "Trigger overflow");
    const overflowRequests = requests.slice(beforeOverflow);
    const summaryIndex = overflowRequests.findIndex((request) =>
      JSON.stringify(request.messages).includes("context summarization assistant"),
    );
    assert.notEqual(summaryIndex, -1, "the overflow must reach native compaction");
    const summaryRequest = overflowRequests[summaryIndex];
    assert.ok(summaryRequest);
    assert.equal(summaryRequest.authorization, "Bearer synthetic-request-only-key");
    assert.ok(
      overflowRequests.slice(0, summaryIndex).some((request) => {
        const messages = JSON.stringify(request.messages);
        return (
          messages.includes("Pre-compaction memory flush") && messages.includes("Trigger overflow")
        );
      }),
      "native compaction must flush the current member conversation first",
    );
    assert.ok(
      requests.some((request) =>
        request.tools?.some((tool) => tool.function.name === "memory_store"),
      ),
    );
    const failureChat = await chat("alice", "grogu");
    await turn("alice", alice.id, failureChat, "Recall lighthouse");
    failFlush = true;
    for (let attempt = 0; attempt < 3; attempt++) {
      await turn("alice", alice.id, failureChat, "Recall lighthouse", true);
    }
    failFlush = false;
    await turn("alice", alice.id, failureChat, "Recall lighthouse");
    const notePath = path.join(
      usersDir,
      authorizedUserFilesDirectory(alice.id),
      "member-memory",
      list.notes[0].name,
    );
    const beforeRevocation = await readFile(notePath);
    assert.equal(await app.revokeProfile(alice.id), true);
    assert.notEqual(
      (await call("alice", "/memory", { headers: { "x-grogu-profile": alice.id } })).status,
      200,
    );
    assert.deepEqual(await readFile(notePath), beforeRevocation);
    assert.doesNotMatch(JSON.stringify(requests), /Synthetic forbidden workspace memory/u);
  });
}

void test("deleting another member's chat frees quota for a running turn", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-quota-http-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject });
  }
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  t.after(() => proceed.resolve());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot: await root(stateDir),
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    // Include the private Main created by Alice's /me, in addition to the two ordinary chats.
    storageLimits: { globalBytes: 165_000, userBytes: 165_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      async run(turn) {
        started.resolve();
        await proceed.promise;
        try {
          await turn.files.write(`chats/${turn.id}/output.txt`, "x".repeat(55_000));
          written.resolve();
        } catch (error) {
          written.reject(error);
          throw error;
        }
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (user: string, route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", user);
    headers.set("content-type", "application/json");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const alice = (await (await call("alice", "/me")).json()).user;
  const createChat = async (user: string) => {
    const response = await call(user, "/chats", { method: "POST", body: "{}" });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.chat;
  };
  const aliceChat = await createChat("alice");
  const bobChat = await createChat("bob");
  const running = await call("alice", `/chats/${aliceChat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": alice.id },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(running.status, 200);
  await started.promise;
  const deleted = await call("bob", `/chats/${bobChat.id}`, {
    method: "DELETE",
    headers: { "if-match": bobChat.version },
  });
  assert.equal(deleted.status, 204);
  proceed.resolve();
  await written.promise;
  await running.text();
});

void test("side chats fork their parent, stay hidden without negotiation, and are deleted with it", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-side-chats-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject });
  }
  // Sending a reply to the main chat writes through the process-wide state directory.
  const ambientStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    process.env.OPENCLAW_STATE_DIR = ambientStateDir;
  });
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  t.after(() => proceed.resolve());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits: { globalBytes: 400_000, userBytes: 200_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      async run(turn) {
        started.resolve();
        await proceed.promise;
        await turn.delta("Done.");
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const negotiated = "side-chats-v1";
  const call = (user: string, route: string, init?: RequestInit, capabilities = negotiated) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", user);
    headers.set("content-type", "application/json");
    if (capabilities) {
      headers.set("x-alcove-capabilities", capabilities);
    }
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  // The fixture turns write no transcript, so history is seeded through the same chat store.
  const seeder = createProtectedChats({
    stateDir,
    maxChatsPerUser: 3,
    agentCatalog: createProtectedAgentCatalog([protectedResearchAgent]),
    usersRoot,
    maxFileBytes: 60_000,
  });
  const seed = (profileId: string, chatId: string, question: string) =>
    appendTranscriptMessages(
      { ...seeder.scope({ profileId, assertCurrent() {} }, chatId), sessionId: chatId },
      {
        messages: [
          { role: "user", content: question, timestamp: Date.now() },
          {
            role: "assistant",
            content: [{ type: "text", text: `Answer to ${question}` }],
            api: "openai-completions",
            provider: "sparky",
            model: "synthetic",
            usage: makeZeroUsageSnapshot(),
            stopReason: "stop",
            timestamp: Date.now(),
          },
        ].map((message) => ({ message })),
      },
    );
  const profileOf = async (user: string) => (await (await call(user, "/me")).json()).user.id;
  const aliceId = await profileOf("alice");
  const bobId = await profileOf("bob");
  assert.equal((await (await call("alice", "/me")).json()).capabilities.sideChats, true);
  assert.equal(
    (await (await call("alice", "/me", {}, "")).json()).capabilities.sideChats,
    undefined,
  );

  const createChat = async (user: string) => {
    const response = await call(user, "/chats", { method: "POST", body: "{}" });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).chat as { id: string; version: string };
  };
  const startSide = (
    user: string,
    profileId: string,
    chatId: string,
    body: Record<string, unknown>,
    capabilities = negotiated,
  ) =>
    call(
      user,
      `/chats/${chatId}/side`,
      { method: "POST", headers: { "x-grogu-profile": profileId }, body: JSON.stringify(body) },
      capabilities,
    );
  const readChat = async (user: string, chatId: string, capabilities = negotiated) => {
    const response = await call(user, `/chats/${chatId}`, {}, capabilities);
    return { status: response.status, chat: (await response.json()).chat };
  };
  const listed = async (user: string, capabilities = negotiated) =>
    (await (await call(user, "/chats", {}, capabilities)).json()).chats as {
      id: string;
      side?: unknown;
    }[];

  const parent = await createChat("alice");
  const requestId = randomUUID();
  const empty = await startSide("alice", aliceId, parent.id, { requestId });
  assert.equal(empty.status, 422);
  assert.equal((await empty.json()).error.code, "side_unavailable");

  await seed(aliceId, parent.id, "Plan the trip");
  assert.equal((await startSide("alice", aliceId, parent.id, { requestId }, "")).status, 404);
  assert.equal((await startSide("alice", aliceId, parent.id, {})).status, 400);
  assert.equal((await startSide("alice", bobId, parent.id, { requestId })).status, 403);
  assert.equal((await startSide("bob", bobId, parent.id, { requestId })).status, 404);

  const created = await startSide("alice", aliceId, parent.id, { requestId, title: "Detour" });
  assert.equal(created.status, 201);
  const createdSide: unknown = await created.json();
  assert.ok(Value.Check(ProtectedCreateSideChatResponseSchema, createdSide));
  const { chat: sideChat } = createdSide;
  assert.ok(sideChat.side);
  assert.equal(sideChat.title, "Detour");
  assert.equal(sideChat.side.parentId, parent.id);
  assert.equal(sideChat.side.forkedAt.messageCount, 2);
  const replayed = await startSide("alice", aliceId, parent.id, { requestId, title: "Detour" });
  assert.equal(replayed.status, 201);
  assert.equal((await replayed.json()).chat.id, sideChat.id);

  const read = await readChat("alice", sideChat.id);
  assert.equal(read.chat.side.parentId, parent.id);
  assert.deepEqual(read.chat.messages, []);
  assert.equal((await readChat("alice", sideChat.id, "")).chat.side, undefined);
  const mainResponse = await call(
    "alice",
    "/conversations/main",
    { headers: { "x-grogu-profile": aliceId } },
    "automation-conversations-v1",
  );
  assert.equal(mainResponse.status, 200, await mainResponse.clone().text());
  const main: unknown = await mainResponse.json();
  assert.ok(isRecord(main) && typeof main.chatId === "string");
  const mainId = main.chatId;
  const compareIds = (left: string, right: string) => left.localeCompare(right);
  assert.deepEqual(
    (await listed("alice")).map(({ id }) => id).toSorted(compareIds),
    [mainId, parent.id, sideChat.id].toSorted(compareIds),
  );
  const legacyList = await listed("alice", "");
  assert.deepEqual(
    legacyList.map(({ id }) => id).toSorted(compareIds),
    [mainId, parent.id].toSorted(compareIds),
  );
  assert.equal(legacyList[0]?.side, undefined);
  const artifactsOf = (chatId: string, capabilities = negotiated) =>
    call(
      "alice",
      `/chats/${chatId}/artifacts`,
      { headers: { "x-grogu-profile": aliceId } },
      capabilities,
    );
  assert.equal((await artifactsOf(sideChat.id)).status, 200);
  assert.equal((await artifactsOf(sideChat.id, "")).status, 404);
  assert.equal((await artifactsOf(parent.id, "")).status, 200);

  // Sending a side reply to the main chat needs the negotiation, a profile and a finished side reply.
  await seed(aliceId, sideChat.id, "Side question");
  const sideReply = (await readChat("alice", sideChat.id)).chat.messages.find(
    (message: { role: string }) => message.role === "assistant",
  );
  const sendBack = (
    user: string,
    profileId: string,
    chatId: string,
    body: Record<string, unknown>,
    capabilities = negotiated,
  ) =>
    call(
      user,
      `/chats/${chatId}/side/return`,
      { method: "POST", headers: { "x-grogu-profile": profileId }, body: JSON.stringify(body) },
      capabilities,
    );
  const sendRequest = { requestId: randomUUID(), messageIds: [sideReply.id], note: "Use this" };
  assert.equal((await sendBack("alice", aliceId, sideChat.id, sendRequest, "")).status, 404);
  assert.equal((await sendBack("alice", bobId, sideChat.id, sendRequest)).status, 403);
  assert.equal((await sendBack("bob", bobId, sideChat.id, sendRequest)).status, 404);
  assert.equal(
    (await sendBack("alice", aliceId, sideChat.id, { requestId: sendRequest.requestId })).status,
    400,
  );
  assert.equal(
    (
      await sendBack("alice", aliceId, sideChat.id, {
        ...sendRequest,
        messageIds: [sideReply.id, randomUUID(), randomUUID(), randomUUID()],
      })
    ).status,
    400,
  );
  const notSide = await sendBack("alice", aliceId, parent.id, sendRequest);
  assert.equal(notSide.status, 422);
  assert.equal((await notSide.json()).error.code, "side_unavailable");
  const sent = await sendBack("alice", aliceId, sideChat.id, sendRequest);
  assert.equal(sent.status, 200);
  const sentBody = await sent.json();
  assert.equal(sentBody.parent.id, parent.id);
  assert.deepEqual(sentBody.message.sideNote, { chatId: sideChat.id, title: "Detour" });
  assert.equal(sentBody.message.text, "Use this\n\nAnswer to Side question");
  const returned = (await readChat("alice", parent.id)).chat;
  assert.equal(returned.version, sentBody.parent.version);
  assert.deepEqual(returned.messages.at(-1), sentBody.message);
  assert.equal((await readChat("alice", parent.id, "")).chat.messages.at(-1).sideNote, undefined);
  const resent = await sendBack("alice", aliceId, sideChat.id, sendRequest);
  assert.equal(resent.status, 200);
  assert.deepEqual((await resent.json()).message, sentBody.message);
  assert.equal((await readChat("alice", parent.id)).chat.messages.length, returned.messages.length);

  // A side chat's own side chat branches from the same parent; the third chat fills the budget.
  const second = await startSide("alice", aliceId, sideChat.id, { requestId: randomUUID() });
  assert.equal(second.status, 201);
  const secondChat = (await second.json()).chat;
  assert.equal(secondChat.side.parentId, parent.id);
  const full = await startSide("alice", aliceId, parent.id, { requestId: randomUUID() });
  assert.equal(full.status, 413);
  assert.equal((await full.json()).error.code, "quota_exceeded");

  // Deleting the parent waits while any of its side chats is running.
  const running = await call("alice", `/chats/${secondChat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": aliceId },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(running.status, 200);
  await started.promise;
  const busy = await call("alice", `/chats/${parent.id}`, {
    method: "DELETE",
    headers: { "if-match": (await readChat("alice", parent.id)).chat.version },
  });
  assert.equal(busy.status, 409);
  assert.equal((await readChat("alice", sideChat.id)).status, 200);

  // The main chat takes no new reply while it is running.
  const parentRun = await call("alice", `/chats/${parent.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": aliceId },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(parentRun.status, 200);
  const busySend = await sendBack("alice", aliceId, sideChat.id, {
    requestId: randomUUID(),
    messageIds: [sideReply.id],
  });
  assert.equal(busySend.status, 409);
  assert.equal((await busySend.json()).error.code, "busy");
  proceed.resolve();
  await running.text();
  await parentRun.text();

  // Every new send is charged to the member. A full account refuses it, but a retry still answers.
  await seed(aliceId, sideChat.id, "x".repeat(10_000));
  const longReply = (await readChat("alice", sideChat.id)).chat.messages.findLast(
    (message: { role: string }) => message.role === "assistant",
  );
  const beforeSends = (await readChat("alice", parent.id)).chat.messages.length;
  let accepted = 0;
  let refused: Response | undefined;
  while (!refused && accepted < 60) {
    const next = await sendBack("alice", aliceId, sideChat.id, {
      requestId: randomUUID(),
      messageIds: [longReply.id],
    });
    if (next.status === 413) {
      refused = next;
    } else {
      assert.equal(next.status, 200);
      accepted++;
    }
  }
  assert.ok(refused, "the account never reached its storage limit");
  assert.equal((await refused.json()).error.code, "quota_exceeded");
  assert.equal((await readChat("alice", parent.id)).chat.messages.length, beforeSends + accepted);
  assert.equal((await sendBack("alice", aliceId, sideChat.id, sendRequest)).status, 200);

  const deleted = await call("alice", `/chats/${parent.id}`, {
    method: "DELETE",
    headers: { "if-match": (await readChat("alice", parent.id)).chat.version },
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(
    (await deleted.json()).deletedSideChats.toSorted(),
    [sideChat.id, secondChat.id].toSorted(),
  );
  for (const id of [parent.id, sideChat.id, secondChat.id]) {
    assert.equal((await readChat("alice", id)).status, 404);
  }

  // Clients that did not negotiate side chats keep the empty delete response; the cascade still runs.
  const legacyParent = await createChat("alice");
  await seed(aliceId, legacyParent.id, "Another plan");
  const legacySide = (
    await (await startSide("alice", aliceId, legacyParent.id, { requestId: randomUUID() })).json()
  ).chat;
  const legacyDelete = await call(
    "alice",
    `/chats/${legacyParent.id}`,
    {
      method: "DELETE",
      headers: { "if-match": (await readChat("alice", legacyParent.id)).chat.version },
    },
    "",
  );
  assert.equal(legacyDelete.status, 204);
  assert.equal((await readChat("alice", legacySide.id)).status, 404);
});

void test("chat reads return one page only to clients that ask for it", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-chat-pages-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject: "alice" });
  const ambientStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    process.env.OPENCLAW_STATE_DIR = ambientStateDir;
  });
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice"] },
    verifyIdentity: async () => ({
      issuer: "https://identity.example",
      subject: "alice",
      kind: "human",
      sessionId: createHash("sha256").update("alice").digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits: { globalBytes: 400_000, userBytes: 200_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      async run() {
        assert.fail("Turns are not used by this fixture.");
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const pages = "chat-pages-v1, side-chats-v1";
  const call = (route: string, capabilities = pages, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", "alice");
    headers.set("content-type", "application/json");
    if (capabilities) {
      headers.set("x-alcove-capabilities", capabilities);
    }
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const seeder = createProtectedChats({
    stateDir,
    maxChatsPerUser: 3,
    agentCatalog: createProtectedAgentCatalog([protectedResearchAgent]),
    usersRoot,
    maxFileBytes: 60_000,
  });
  const profileId = (await (await call("/me")).json()).user.id;
  const seed = (chatId: string, question: string) =>
    appendTranscriptMessages(
      { ...seeder.scope({ profileId, assertCurrent() {} }, chatId), sessionId: chatId },
      {
        messages: [
          { role: "user", content: question, timestamp: Date.now() },
          {
            role: "assistant",
            content: [{ type: "text", text: `Answer to ${question}` }],
            api: "openai-completions",
            provider: "sparky",
            model: "synthetic",
            usage: makeZeroUsageSnapshot(),
            stopReason: "stop",
            timestamp: Date.now(),
          },
        ].map((message) => ({ message })),
      },
    );
  const read = async (chatId: string, query = "", capabilities = pages) => {
    const response = await call(`/chats/${chatId}${query}`, capabilities);
    return { status: response.status, body: await response.json() };
  };
  const created = await call("/chats", pages, { method: "POST", body: "{}" });
  assert.equal(created.status, 200, await created.clone().text());
  const parent = (await created.json()).chat as { id: string };
  for (const question of ["First", "Second", "Third"]) {
    await seed(parent.id, question);
  }

  const full = await read(parent.id);
  assert.equal(full.body.chat.messages.length, 6);
  assert.equal("page" in full.body, false);
  const legacy = await read(parent.id, "?limit=1", "");
  assert.equal(legacy.body.chat.messages.length, 6);
  assert.equal("page" in legacy.body, false);

  const newest = await read(parent.id, "?limit=1");
  assert.ok(Value.Check(ProtectedChatResponseSchema, newest.body));
  assert.deepEqual(newest.body.chat.messages, full.body.chat.messages.slice(4));
  assert.deepEqual(newest.body.page, { start: 4, total: 6 });
  const anchor = encodeURIComponent(newest.body.chat.messages[0]!.id);
  const older = await read(parent.id, `?limit=2&before=${anchor}`);
  assert.deepEqual(older.body.chat.messages, full.body.chat.messages.slice(2, 4));
  assert.deepEqual(older.body.page, { start: 2, total: 6 });
  await seed(parent.id, "Fourth");
  const window = await read(parent.id, `?limit=1&from=${anchor}`);
  assert.deepEqual(window.body.chat.messages.slice(0, 2), newest.body.chat.messages);
  assert.deepEqual(window.body.page, { start: 4, total: 8 });
  assert.deepEqual((await read(parent.id, "?limit=1&from=gone")).body.page, {
    start: 6,
    total: 8,
    reset: true,
  });
  for (const query of ["?limit=0", "?from=gone", "?limit=1&cursor=1"]) {
    const refused = await read(parent.id, query);
    assert.equal(refused.status, 400, query);
    assert.equal(refused.body.error.code, "invalid_request");
  }

  // A side chat counts its messages from the fork, so it is always read whole.
  const side = await call(`/chats/${parent.id}/side`, pages, {
    method: "POST",
    headers: { "x-grogu-profile": profileId },
    body: JSON.stringify({ requestId: randomUUID() }),
  });
  assert.equal(side.status, 201, await side.clone().text());
  const sideId = (await side.json()).chat.id;
  await seed(sideId, "Side one");
  await seed(sideId, "Side two");
  const sideRead = await read(sideId, "?limit=1");
  assert.equal(sideRead.body.chat.messages.length, 4);
  assert.equal("page" in sideRead.body, false);
});

void test("the widget stream event names the earlier widget of the same title in its chat", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-widget-chain-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject: "alice" });
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 60_000,
    storageLimits: { globalBytes: 400_000, userBytes: 200_000, freeFloorBytes: 1 },
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      // Each turn saves two widgets titled with its own text, as two show_widget calls would.
      async run(turn) {
        for (let copy = 0; copy < 2; copy++) {
          const title = turn.input.text;
          const document = await createCanvasDocument(
            { title, html: "<p>x</p>" },
            { storage: { files: turn.files, directory: `chats/${turn.id}/widgets` } },
          );
          await turn.widget({ id: document.id, title });
        }
        await turn.delta("Done.");
      },
      async steer() {
        assert.fail("Steering is not used by this fixture.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", "alice");
    headers.set("content-type", "application/json");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const aliceId = (await (await call("/me")).json()).user.id;
  const { chat } = await (await call("/chats", { method: "POST", body: "{}" })).json();
  const seeder = createProtectedChats({
    stateDir,
    maxChatsPerUser: 3,
    agentCatalog: createProtectedAgentCatalog([protectedResearchAgent]),
    usersRoot,
    maxFileBytes: 60_000,
  });
  const earlier = `cv_${"a".repeat(32)}`;
  const timestamp = Date.now();
  await appendTranscriptMessages(
    { ...seeder.scope({ profileId: aliceId, assertCurrent() {} }, chat.id), sessionId: chat.id },
    {
      messages: [
        { role: "user", content: "Earlier", timestamp },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call", name: "show_widget", arguments: {} }],
          api: "openai-completions",
          provider: "sparky",
          model: "synthetic",
          usage: makeZeroUsageSnapshot(),
          stopReason: "toolUse",
          timestamp,
        },
        {
          role: "toolResult",
          toolCallId: "call",
          toolName: "show_widget",
          content: [{ type: "text", text: "Saved" }],
          details: { kind: "canvas", view: { id: earlier }, presentation: { title: "Plan" } },
          isError: false,
          timestamp,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Shown" }],
          api: "openai-completions",
          provider: "sparky",
          model: "synthetic",
          usage: makeZeroUsageSnapshot(),
          stopReason: "stop",
          timestamp,
        },
      ].map((message) => ({ message })),
    },
  );
  const streamedWidgets = async (text: string) => {
    const response = await call(`/chats/${chat.id}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": aliceId },
      body: JSON.stringify({
        provider: "anthropic",
        text,
        credential: { accessToken: "synthetic-only" },
      }),
    });
    return (await response.text())
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "widget")
      .map(({ id, title, replaces }) => ({ id, title, replaces }));
  };
  const plan = await streamedWidgets("Plan");
  assert.equal(plan.length, 2);
  assert.equal(plan[0]?.replaces, earlier, "a later turn replaces the chat's saved widget");
  assert.equal(plan[1]?.replaces, plan[0]?.id, "a widget replaces the one before it in the turn");
  const fresh = await streamedWidgets("Fresh");
  assert.equal(fresh[0]?.replaces, undefined);
  assert.equal(fresh[1]?.replaces, fresh[0]?.id);
});

void test("artifact pages expose only owned saved content through guarded reads", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-artifacts-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await prepareProtectedSharedState(stateDir, () => {});
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(stateDir);
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://identity.example",
    stateDir,
    usersRoot,
    encryption,
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    verifyIdentity: async (request) => ({
      issuer: "https://identity.example",
      subject: request.headers.get("cookie")!,
      kind: "human",
      sessionId: createHash("sha256").update(request.headers.get("cookie")!).digest("hex"),
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [],
      async run() {},
      async steer() {
        assert.fail("This fixture does not steer turns.");
      },
    },
  });
  t.after(() => app.shutdown());
  const call = (user: string, route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", user);
    headers.set("content-type", "application/json");
    return app.fetch(new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }));
  };
  const alice = (await (await call("alice", "/me")).json()).user;
  const bob = (await (await call("bob", "/me")).json()).user;
  const chatResponse = await call("alice", "/chats", {
    method: "POST",
    body: '{"title":"Synthetic chat"}',
  });
  assert.equal(chatResponse.status, 200, await chatResponse.clone().text());
  const { chat } = await chatResponse.json();
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: alice.id,
    assertCurrent() {},
    maxBytes: 64_000,
    encryption,
  });
  t.after(() => files.dispose());
  const widget = await createCanvasDocument(
    { title: "Synthetic widget", html: "<p>widget content</p>" },
    { storage: { files, directory: `chats/${chat.id}/widgets` } },
  );
  await files.write(`chats/${chat.id}/widgets/cv_${"a".repeat(32)}/index.html`, "draft");
  const generatedName = `artifact-${randomUUID()}-portugal-itinerary.html`;
  await files.write(`chats/${chat.id}/artifacts/${generatedName}`, "<p>generated content</p>");
  for (let index = 0; index < 100; index++) {
    await files.write(`chats/${chat.id}/web-fetch/file-${String(index).padStart(3, "0")}.txt`, "x");
  }
  const profile = { "x-grogu-profile": alice.id };
  assert.equal((await call("alice", "/artifacts")).status, 403);
  assert.equal((await call("bob", "/artifacts", { headers: profile })).status, 403);
  assert.equal(
    (await call("alice", "/artifacts?cursor=invalid", { headers: profile })).status,
    400,
  );
  const first = await (await call("alice", "/artifacts", { headers: profile })).json();
  assert.equal(first.artifacts.length, 100);
  assert.ok(first.nextCursor);
  const second = await (
    await call("alice", `/artifacts?cursor=${first.nextCursor}`, { headers: profile })
  ).json();
  const all = [...first.artifacts, ...second.artifacts];
  assert.equal(all.length, 102);
  assert.equal(second.nextCursor, undefined);
  assert.equal(new Set(all.map((item: { id: string }) => item.id)).size, 102);
  assert.ok(
    all.every(
      (item: { chatId: string; chatTitle: string; updatedAt: number }) =>
        item.chatId === chat.id &&
        item.chatTitle === chat.title &&
        item.updatedAt === chat.updatedAt,
    ),
  );
  assert.ok(
    all.some(
      (item: { kind: string; id: string; title?: string }) =>
        item.kind === "widget" && item.id === widget.id && item.title === "Synthetic widget",
    ),
  );
  const generatedId = `generated~${chat.id}~${generatedName}`;
  assert.ok(
    all.some(
      (item: { kind: string; id: string; name?: string }) =>
        item.kind === "file" && item.id === generatedId && item.name === "portugal itinerary.html",
    ),
  );
  assert.deepEqual(
    (
      await (
        await call("bob", "/artifacts", {
          headers: { "x-grogu-profile": bob.id },
        })
      ).json()
    ).artifacts,
    [],
  );
  const versioned = (items: Array<{ id: string; version?: string }>, id: string) =>
    items.find((item) => item.id === id)?.version;
  assert.equal(versioned(all, widget.id), widget.id);
  assert.match(versioned(all, generatedId) ?? "", /^[a-f0-9]{64}$/);
  const otherChat = (
    await (
      await call("alice", "/chats", { method: "POST", body: '{"title":"Per-chat artifacts"}' })
    ).json()
  ).chat;
  const otherName = `artifact-${randomUUID()}-notes.html`;
  await files.write(`chats/${otherChat.id}/artifacts/${otherName}`, "<p>internal work</p>");
  const fileHeaders = { ...profile, "x-alcove-capabilities": "files-v1" };
  const requested = await call("alice", `/chats/${otherChat.id}/files`, {
    method: "POST",
    headers: fileHeaders,
    body: JSON.stringify({
      action: "create",
      filename: "notes.html",
      encoding: "utf8",
      content: "<p>first</p>",
    }),
  });
  assert.equal(requested.status, 200, await requested.clone().text());
  const saved = (await requested.json()).artifact;
  const otherRoute = `/chats/${otherChat.id}/artifacts`;
  assert.equal((await call("alice", otherRoute)).status, 403);
  assert.equal(
    (await call("bob", otherRoute, { headers: { "x-grogu-profile": bob.id } })).status,
    404,
  );
  assert.equal((await call("alice", "/chats/missing/artifacts", { headers: profile })).status, 404);
  const firstVersion = await (await call("alice", otherRoute, { headers: profile })).json();
  assert.deepEqual(
    firstVersion.artifacts.map((item: { chatId: string }) => item.chatId),
    [otherChat.id],
  );
  const repeatVersion = await (await call("alice", otherRoute, { headers: profile })).json();
  assert.equal(repeatVersion.artifacts[0].version, firstVersion.artifacts[0].version);
  const updated = await call("alice", `/chats/${otherChat.id}/files`, {
    method: "POST",
    headers: fileHeaders,
    body: JSON.stringify({
      action: "update",
      id: saved.id,
      expectedVersion: saved.version,
      encoding: "utf8",
      content: "<p>second</p>",
    }),
  });
  assert.equal(updated.status, 200, await updated.clone().text());
  const changedVersion = await (await call("alice", otherRoute, { headers: profile })).json();
  assert.notEqual(changedVersion.artifacts[0].version, firstVersion.artifacts[0].version);
  assert.equal((await call("bob", `/files/${generatedId}`)).status, 404);
  assert.equal((await call("bob", `/chats/${chat.id}/widgets/${widget.id}`)).status, 404);
  assert.equal(
    (
      await call("alice", `/files/${generatedId}`, {
        headers: { "x-grogu-profile": bob.id },
      })
    ).status,
    403,
  );
  const download = await call("alice", `/files/${generatedId}`, { headers: profile });
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.equal(await download.text(), "<p>generated content</p>");
  let migrated: ProtectedMemberArtifact | undefined;
  let fileCursor: string | undefined;
  do {
    const pageResponse = await call(
      "alice",
      `/chats/${chat.id}/artifacts${fileCursor ? `?cursor=${fileCursor}` : ""}`,
      { headers: fileHeaders },
    );
    assert.equal(pageResponse.status, 200, await pageResponse.clone().text());
    const page = await pageResponse.json();
    assert.ok(Value.Check(ProtectedMemberArtifactsSchema, page));
    migrated = page.artifacts.find((item) => item.kind === "file" && item.name === generatedName);
    fileCursor = page.nextCursor;
  } while (!migrated && fileCursor);
  assert.ok(migrated);
  const renamed = await call("alice", `/chats/${chat.id}/files`, {
    method: "POST",
    headers: fileHeaders,
    body: JSON.stringify({
      action: "rename",
      id: migrated.id,
      expectedVersion: migrated.version,
      filename: "trip.html",
    }),
  });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const renamedFiles = (await (await call("alice", "/files", { headers: profile })).json()).files;
  assert.equal(
    renamedFiles.find((item: { id: string }) => item.id === generatedId).name,
    "trip.html",
  );
  assert.equal(
    await (await call("alice", `/files/${generatedId}`, { headers: profile })).text(),
    "<p>generated content</p>",
  );
  assert.match(
    (
      await (
        await call("alice", `/chats/${chat.id}/widgets/${widget.id}`, {
          headers: profile,
        })
      ).json()
    ).html,
    /widget content/,
  );
});

void test("fixture blocks egress from work that outlives its test", () => {
  const script = `
    import { test } from "node:test";
    import { installFixtureFetch } from "./grogu/protected/test-fetch-guard.ts";
    globalThis.fetch = async () => new Response("escaped");
    const controller = new AbortController();
    test("cancelled fixture", { signal: controller.signal }, async (child) => {
      const release = Promise.withResolvers();
      installFixtureFetch(child, async () => new Response("blocked"), async () => {}, () => false);
      child.after(() => release.resolve());
      setImmediate(() => controller.abort());
      await release.promise;
      await new Promise((resolve) => setImmediate(resolve));
      const result = await fetch("https://outside.invalid");
      process.stdout.write("late fetch: " + await result.text() + "\\n");
    });
  `;
  const child = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stdout + child.stderr);
  assert.match(child.stdout, /late fetch: blocked/);
  assert.doesNotMatch(child.stdout, /late fetch: escaped/);
});

void test("Family HTTP isolates chats, relays device authorization, and durably revokes sessions", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-test-${randomUUID()}`);
  protectedTestStateDirs.add(stateDir);
  const usersDir = path.join(stateDir, "users");
  const bundleDir = path.join(stateDir, "bundle");
  await Promise.all([
    mkdir(usersDir, { recursive: true, mode: 0o700 }),
    mkdir(path.join(bundleDir, "assets"), { recursive: true, mode: 0o700 }),
  ]);
  await prepareProtectedSharedState(stateDir, () => {});
  for (const subject of ["alice", "bob"]) {
    assert.equal(
      await addProtectedSubject(stateDir, { issuer: "https://synthetic.example", subject }),
      "added",
    );
  }
  await Promise.all([
    writeFile(path.join(bundleDir, "index.html"), "<h1>Family notebook</h1>"),
    writeFile(path.join(bundleDir, "assets/index-Family.js"), "export {};"),
    writeFile(path.join(bundleDir, "assets/notebook-Ab12_cd.woff2"), "wOF2"),
    symlink("../index.html", path.join(bundleDir, "assets/index-Symlink.js")),
  ]);
  const release = Promise.withResolvers<void>();
  const renameStarted = Promise.withResolvers<void>();
  const releaseRename = Promise.withResolvers<void>();
  const shutdownApps: Array<() => Promise<void>> = [];
  t.after(async () => {
    release.resolve();
    releaseRename.resolve();
    await Promise.all(shutdownApps.map((shutdown) => shutdown()));
  });
  const staticClient = await createProtectedStaticClient(await root(bundleDir));
  const usersRoot = await root(usersDir);
  const expiresAt = Date.now() + 120_000;
  const verifyIdentity: ProtectedIdentityVerifier = async (request) => {
    const subject = request.headers.get("cookie")?.slice("synthetic=".length);
    if (subject !== "alice" && subject !== "bob" && subject !== "carol") {
      throw new ProtectedError(401, "unauthorized", "Sign in.");
    }
    let revalidations = 0;
    return {
      issuer: "https://synthetic.example",
      subject,
      kind: "human",
      expiresAt,
      sessionId: createHash("sha256").update(subject).digest("hex"),
      assertCurrent() {},
      async revalidate() {
        if (request.headers.has("x-synthetic-hold-rename") && ++revalidations === 2) {
          renameStarted.resolve();
          await releaseRename.promise;
        }
      },
    };
  };
  const submitted = Promise.withResolvers<void>();
  const origin = "https://family.example";
  const catalogExtensions = [travelFixtureAgent, protectedResearchAgent];
  let privateMainBytes = 0;
  let artifactBaselineBytes = 0;
  const open = async (
    freeFloorBytes = 1,
    agentExtensions: ProtectedAgentExtension[] = [],
    models: ProtectedModel[] = [
      { provider: "anthropic", id: "synthetic", label: "Synthetic only" },
    ],
  ) => {
    const observedAgents: Array<{
      id: string;
      name: string;
      description: string;
      instructions: string;
      tools: readonly string[];
      systemPrompt: string;
    }> = [];
    const app = createProtectedHttp({
      origin,
      accessIssuer: "https://synthetic.example",
      stateDir,
      usersRoot,
      verifyIdentity,
      directory: {
        issuer: "https://synthetic.example",
        allowedSubjects: ["alice", "bob", "carol"],
      },
      answerAccessProof: async (request) => Response.json({ answered: request.url }),
      agentExtensions,
      maxChatsPerUser: 3,
      maxFileBytes: 64_000,
      storageLimits: {
        globalBytes: 95_000 + 2 * (privateMainBytes + artifactBaselineBytes),
        userBytes: 58_000 + privateMainBytes + artifactBaselineBytes,
        freeFloorBytes,
      },
      providerRelay: createProviderRelay(),
      turns: {
        models,
        async run(turn) {
          observedAgents.push(turn.agent);
          if (turn.input.text === "Write an oversized file") {
            await turn.files.write(`chats/${turn.id}/oversized.txt`, "x".repeat(64_001));
            return;
          }
          submitted.resolve();
          await release.promise;
          await turn.delta("Synthetic reply without any committed transcript.");
        },
        async steer() {
          assert.fail("No steering should reach the runtime in this fixture.");
        },
      },
    });
    const server = createProtectedServer(origin, app.fetch, staticClient);
    const url = await listen(server);
    let shutdownPromise: Promise<void> | undefined;
    const shutdown = () => (shutdownPromise ??= closeProtectedServer(server, app, stateDir));
    shutdownApps.push(shutdown);
    const call = (user: string, route: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", headers.get("origin") ?? origin);
      headers.set("cookie", headers.get("cookie") ?? `synthetic=${user}`);
      headers.set("content-type", headers.get("content-type") ?? "application/json");
      return fetch(`${url}/api/protected/v1${route}`, { ...init, headers });
    };
    return {
      url,
      call,
      shutdown,
      observedAgents,
      revokeProfile: (id: string) => app.revokeProfile(id),
    };
  };
  const fixtureModels: ProtectedModel[] = [
    { provider: "anthropic", id: "synthetic", label: "Synthetic only" },
    {
      provider: "sparky",
      id: "synthetic-sparky",
      label: "Synthetic Sparky",
      thinking: { levels: ["low", "medium", "ultra"], default: "ultra" },
    },
  ];
  type MainStorageRow = {
    id: string;
    title: string;
    version: string;
    updatedAt: number;
    approximateBytes: number;
  };
  const mainRows = new Map<string, MainStorageRow>();
  const mainProfiles = new Map<string, string>();
  const artifactCharges = new Map<string, number>();
  const bootstrap = await open(1, catalogExtensions, fixtureModels);
  const mainHeadersFor = (subject: string) => {
    const profileId = mainProfiles.get(subject);
    assert.ok(profileId);
    return {
      "x-alcove-capabilities": "automation-conversations-v1",
      "x-grogu-profile": profileId,
    };
  };
  for (const subject of ["alice", "bob"]) {
    const admission = await bootstrap.call(subject, "/me");
    assert.equal(admission.status, 200, await admission.clone().text());
    const { user: admittedUser } = await admission.json();
    assert.equal(typeof admittedUser.id, "string");
    mainProfiles.set(subject, admittedUser.id);
    const storage: { usedBytes: number; chats: MainStorageRow[] } = await (
      await bootstrap.call(subject, "/storage/chats")
    ).json();
    assert.equal(storage.chats.length, 1, "/me must already have created the private Main");
    const mainResponse = await bootstrap.call(subject, "/conversations/main", {
      headers: mainHeadersFor(subject),
    });
    assert.equal(mainResponse.status, 200, await mainResponse.clone().text());
    const { chatId } = await mainResponse.json();
    const chatResponse = await bootstrap.call(subject, `/chats/${chatId}`, {
      headers: mainHeadersFor(subject),
    });
    assert.equal(chatResponse.status, 200);
    const { chat: main } = await chatResponse.json();
    assert.equal(main.id, chatId);
    assert.equal(main.main, true);
    assert.equal(main.title, "Main");
    assert.deepEqual(main.messages, []);
    assert.ok(Number.isSafeInteger(storage.usedBytes) && storage.usedBytes > 0);
    assert.deepEqual(storage.chats, [
      {
        id: chatId,
        title: main.title,
        version: main.version,
        updatedAt: main.updatedAt,
        approximateBytes: storage.usedBytes,
      },
    ]);
    const migrated = await bootstrap.call(subject, "/artifacts", {
      headers: mainHeadersFor(subject),
    });
    assert.equal(migrated.status, 200, await migrated.clone().text());
    const withArtifacts = await (await bootstrap.call(subject, "/storage/chats")).json();
    assert.deepEqual(withArtifacts.chats, storage.chats);
    const migrationBytes = withArtifacts.usedBytes - storage.usedBytes;
    assert.ok(Number.isSafeInteger(migrationBytes) && migrationBytes > 0);
    const repeated = await bootstrap.call(subject, "/artifacts", {
      headers: mainHeadersFor(subject),
    });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await (await bootstrap.call(subject, "/storage/chats")).json(), withArtifacts);
    artifactCharges.set(subject, migrationBytes);
    mainRows.set(subject, storage.chats[0]!);
  }
  const aliceMain = mainRows.get("alice");
  const bobMain = mainRows.get("bob");
  assert.ok(aliceMain && bobMain);
  assert.notEqual(aliceMain.id, bobMain.id);
  assert.equal(
    (await bootstrap.call("bob", `/chats/${aliceMain.id}`, { headers: mainHeadersFor("bob") }))
      .status,
    404,
  );
  assert.equal(
    (await bootstrap.call("alice", `/chats/${bobMain.id}`, { headers: mainHeadersFor("alice") }))
      .status,
    404,
  );
  assert.equal(aliceMain.approximateBytes, bobMain.approximateBytes);
  privateMainBytes = aliceMain.approximateBytes;
  assert.equal(artifactCharges.get("alice"), artifactCharges.get("bob"));
  artifactBaselineBytes = artifactCharges.get("alice")!;
  await bootstrap.shutdown();
  const first = await open(1, catalogExtensions, fixtureModels);
  t.after(() => first.shutdown());
  // The proof route answers from its own assertion; entering the verifier here would recurse.
  const proof = await fetch(`${first.url}/api/protected/v1/access-proof?challenge=c`);
  assert.deepEqual(await proof.json(), {
    answered: `${origin}/api/protected/v1/access-proof?challenge=c`,
  });
  const shell = await fetch(first.url);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("cache-control"), "no-store");
  assert.match(shell.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(shell.headers.get("content-security-policy") ?? "", /font-src 'self'/);
  assert.equal(await shell.text(), "<h1>Family notebook</h1>");
  const font = await fetch(`${first.url}/assets/notebook-Ab12_cd.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
  const assetUrl = `${first.url}/assets/index-Family.js`;
  const asset = await fetch(assetUrl, { method: "HEAD" });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /^text\/javascript/);
  assert.equal(await asset.text(), "");
  assert.equal((await fetch(assetUrl, { method: "POST" })).status, 405);
  const publicSubmit = await fetch(`${first.url}/request-access/api`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      email: "requester@example.invalid",
      name: "Synthetic requester",
      note: "Synthetic access request",
    }),
  });
  const publicSubmitBody = await publicSubmit.text();
  assert.equal(publicSubmit.status, 201, publicSubmitBody);
  const receiptCookie = publicSubmit.headers.get("set-cookie");
  assert.match(receiptCookie ?? "", /^protected_access_receipt=[A-Za-z0-9_-]+;/u);
  const statusWithoutReceipt = await fetch(`${first.url}/request-access/api/status`, {
    headers: { origin },
  });
  assert.equal(statusWithoutReceipt.status, 200);
  const receipt = (receiptCookie ?? "").split(";", 1)[0]!;
  const statusWithReceipt = await fetch(`${first.url}/request-access/api/status`, {
    headers: { origin, cookie: receipt },
  });
  assert.equal(statusWithReceipt.status, 200);
  for (const route of [
    "/assets/index-Symlink.js",
    "/assets/notebook.Ab12.woff2",
    "/cdn-cgi/access/logout",
    "/api/unknown",
    "/no-spa",
  ]) {
    assert.equal((await fetch(`${first.url}${route}`)).status, 404);
  }
  const widgetHost = await first.call("alice", "/widget-sandbox");
  assert.equal(widgetHost.status, 200);
  assert.doesNotMatch(
    widgetHost.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  const measurement = await first.call("alice", "/widget-measurement");
  assert.equal(measurement.status, 200);
  for (const response of [widgetHost, measurement]) {
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.match(measurement.headers.get("content-security-policy") ?? "", /script-src 'none'/);
  assert.equal(measurement.headers.get("set-cookie"), null);
  assert.match(await measurement.text(), /<style data-widget-base>/);
  const me = await first.call("alice", "/me");
  assert.equal(me.status, 200);
  const meResponse = await me.json();
  assert.equal(Value.Check(ProtectedMeSchema, meResponse), false);
  const { user, capabilities } = meResponse;
  assert.deepEqual(capabilities, {
    copilotConnect: true,
    openaiConnect: false,
    admin: false,
  });
  const negotiatedMe = await first.call("alice", "/me", {
    headers: { "X-Alcove-Capabilities": "profile-v1, agents-v1" },
  });
  assert.equal(negotiatedMe.status, 200);
  const negotiatedMeResponse = await negotiatedMe.json();
  assert.equal(Value.Check(ProtectedMeSchema, negotiatedMeResponse), true);
  assert.deepEqual(negotiatedMeResponse.capabilities, capabilities);
  const automationCatalogResponse = await first.call("alice", "/automations/catalog");
  assert.equal(automationCatalogResponse.status, 200);
  const automationCatalog = await automationCatalogResponse.json();
  assert.equal(Value.Check(ProtectedAutomationCatalogSchema, automationCatalog), true);
  assert.deepEqual(automationCatalog.capabilities.automations, {
    catalog: true,
    draftValidation: true,
    list: true,
    create: true,
    scheduleControl: false,
    run: false,
    sharing: false,
    notifications: false,
  });
  assert.equal(automationCatalog.defaultAgentId, "grogu");
  assert.deepEqual(
    automationCatalog.agents.map((agent: { id: string }) => agent.id),
    ["grogu"],
  );
  assert.equal(automationCatalogResponse.headers.get("vary"), "X-Alcove-Capabilities");
  const automationCatalogV1 = await (
    await first.call("alice", "/automations/catalog", {
      headers: { "x-alcove-capabilities": "profile-v1, agents-v1" },
    })
  ).json();
  assert.equal(Value.Check(ProtectedAutomationCatalogV1Schema, automationCatalogV1), true);
  assert.equal(Value.Check(ProtectedAutomationCatalogSchema, automationCatalogV1), false);
  assert.deepEqual({ ...automationCatalogV1, agents: automationCatalog.agents }, automationCatalog);
  assert.equal(automationCatalog.capabilities.automations.chat, undefined);
  const negotiatedAutomationCatalogResponse = await first.call("alice", "/automations/catalog", {
    headers: { "X-Alcove-Capabilities": "profile-v1, automations-chat-v1" },
  });
  assert.equal(negotiatedAutomationCatalogResponse.status, 200);
  const negotiatedAutomationCatalog = await negotiatedAutomationCatalogResponse.json();
  assert.equal(Value.Check(ProtectedAutomationCatalogSchema, negotiatedAutomationCatalog), true);
  assert.deepEqual(negotiatedAutomationCatalog.capabilities.automations.chat, {
    list: true,
    read: true,
    proposeCreate: true,
    proposePatch: true,
  });
  const combinedAutomationCatalog = await (
    await first.call("alice", "/automations/catalog", {
      headers: { "X-Alcove-Capabilities": "agents-v1, automations-chat-v1" },
    })
  ).json();
  assert.equal(Value.Check(ProtectedAutomationCatalogV1Schema, combinedAutomationCatalog), true);
  assert.deepEqual(combinedAutomationCatalog.agents, automationCatalogV1.agents);
  assert.deepEqual(
    combinedAutomationCatalog.capabilities.automations.chat,
    negotiatedAutomationCatalog.capabilities.automations.chat,
  );
  assert.deepEqual(automationCatalog.schedule.everyMs, {
    minimum: 1,
    maximum: 8_640_000_000_000_000,
  });
  assert.deepEqual(automationCatalog.schedule.kinds, ["every", "cron"]);
  assert.deepEqual(automationCatalog.schedule.cron, {
    format: "5-field",
    repeats: ["daily", "weekdays", "saturday"],
    timeZones: ["America/Los_Angeles"],
    timePrecision: "minute",
    staggerMs: 0,
    daylightSaving: {
      nonexistentLocalTime: "skip",
      repeatedLocalTime: "first",
    },
  });
  assert.equal(automationCatalog.models.length, 1);
  assert.equal(automationCatalog.models[0].provider, "sparky");
  assert.deepEqual(automationCatalog.models[0].thinking.levels, ["low", "medium", "ultra"]);
  assert.equal(automationCatalog.models[0].thinking.default, "ultra");
  const automationDraft: ProtectedAutomationDraft = {
    name: "Synthetic morning summary",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    doneWhen: "The summary is complete.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const validationResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify(automationDraft),
  });
  assert.equal(validationResponse.status, 200);
  const validation = await validationResponse.json();
  assert.equal(Value.Check(ProtectedAutomationDraftValidationSchema, validation), true);
  assert.deepEqual(validation, {
    valid: true,
    draft: { ...automationDraft, thinking: "ultra" },
  });
  const invalidEnabledCreate = await first.call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, enabled: true }),
  });
  assert.equal(invalidEnabledCreate.status, 422);
  const createdAutomationResponse = await first.call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(automationDraft),
  });
  assert.equal(createdAutomationResponse.status, 201);
  const createdAutomationBody = await createdAutomationResponse.json();
  assert.equal(Value.Check(ProtectedAutomationResponseSchema, createdAutomationBody), true);
  const createdAutomation = createdAutomationBody.automation;
  assert.equal(createdAutomation.enabled, false);
  assert.equal(createdAutomation.state, "paused");
  assert.equal(createdAutomation.version, "1");
  assert.equal(createdAutomation.nextCheckAt, null);
  const automationListResponse = await first.call("alice", "/automations");
  assert.equal(automationListResponse.status, 200);
  const automationList = await automationListResponse.json();
  assert.equal(Value.Check(ProtectedAutomationListResponseSchema, automationList), true);
  assert.deepEqual(
    automationList.automations.map((automation: { id: string }) => automation.id),
    [createdAutomation.id],
  );
  const updatedAutomationResponse = await first.call(
    "alice",
    `/automations/${createdAutomation.id}`,
    {
      method: "PATCH",
      headers: { "if-match": createdAutomation.version },
      body: JSON.stringify({ enabled: false, name: "Updated synthetic morning summary" }),
    },
  );
  assert.equal(updatedAutomationResponse.status, 200);
  const updatedAutomationBody = await updatedAutomationResponse.json();
  assert.equal(Value.Check(ProtectedAutomationResponseSchema, updatedAutomationBody), true);
  assert.equal(updatedAutomationBody.automation.name, "Updated synthetic morning summary");
  assert.equal(updatedAutomationBody.automation.enabled, false);
  assert.equal(updatedAutomationBody.automation.state, "paused");
  assert.equal(updatedAutomationBody.automation.version, "2");
  const staleAutomationPatch = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": createdAutomation.version },
    body: JSON.stringify({ name: "Stale update" }),
  });
  assert.equal(staleAutomationPatch.status, 412);
  const unavailableAutomationStart = await first.call(
    "alice",
    `/automations/${createdAutomation.id}`,
    {
      method: "PATCH",
      headers: { "if-match": updatedAutomationBody.automation.version },
      body: JSON.stringify({ enabled: true }),
    },
  );
  assert.equal(unavailableAutomationStart.status, 503);
  assert.equal((await unavailableAutomationStart.json()).error.code, "scheduler_unavailable");
  const bobAutomationRead = await first.call("bob", `/automations/${createdAutomation.id}`);
  assert.equal(bobAutomationRead.status, 404);
  const bobAutomationPatch = await first.call("bob", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": updatedAutomationBody.automation.version },
    body: JSON.stringify({ name: "Bob's update" }),
  });
  assert.equal(bobAutomationPatch.status, 404);
  const unchangedAfterRejectedStart = await first.call(
    "alice",
    `/automations/${createdAutomation.id}`,
  );
  const unchangedAutomation = await unchangedAfterRejectedStart.json();
  assert.equal(unchangedAutomation.automation.version, "2");
  assert.equal(unchangedAutomation.automation.enabled, false);
  const quietHours = { start: "22:00", end: "06:00", tz: "America/Los_Angeles" };
  const quietClient = { "x-alcove-capabilities": "automations-quiet-hours-v1" };
  const legacyQuietPatch = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": "2" },
    body: JSON.stringify({ quietHours }),
  });
  assert.equal(legacyQuietPatch.status, 409);
  assert.equal((await legacyQuietPatch.json()).error.code, "quiet_hours_unavailable");
  const quietCatalog = await (
    await first.call("alice", "/automations/catalog", { headers: quietClient })
  ).json();
  assert.equal(quietCatalog.capabilities.automations.quietHours, true);
  const quietPatch = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": "2", ...quietClient },
    body: JSON.stringify({ quietHours }),
  });
  assert.equal(quietPatch.status, 200);
  assert.deepEqual((await quietPatch.json()).automation.quietHours, quietHours);
  const legacyRead = await (
    await first.call("alice", `/automations/${createdAutomation.id}`)
  ).json();
  assert.equal(Value.Check(ProtectedAutomationResponseSchema, legacyRead), true);
  assert.equal("quietHours" in legacyRead.automation, false);
  const legacyRename = await first.call("alice", `/automations/${createdAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": "3" },
    body: JSON.stringify({ name: "Renamed by an older client" }),
  });
  assert.equal(legacyRename.status, 200);
  const retained = await (
    await first.call("alice", `/automations/${createdAutomation.id}`, { headers: quietClient })
  ).json();
  assert.deepEqual(retained.automation.quietHours, quietHours);
  const maximumName = "😀".repeat(40);
  const maximumNameResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, name: maximumName }),
  });
  assert.equal((await maximumNameResponse.json()).valid, true);
  const longNameResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, name: "😀".repeat(41) }),
  });
  const longName = await longNameResponse.json();
  assert.equal(longName.valid, false);
  assert.ok(
    longName.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "name" && entry.code === "too_long",
    ),
  );
  const longInstructionsResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, instructions: "😀".repeat(4_097) }),
  });
  const longInstructions = await longInstructionsResponse.json();
  assert.equal(longInstructions.valid, false);
  assert.ok(
    longInstructions.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "instructions" && entry.code === "too_long",
    ),
  );
  const longNotificationRuleResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, whenToNotify: "😀".repeat(1_025) }),
  });
  const longNotificationRule = await longNotificationRuleResponse.json();
  assert.equal(longNotificationRule.valid, false);
  assert.ok(
    longNotificationRule.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "whenToNotify" && entry.code === "too_long",
    ),
  );
  const longDoneWhenResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, doneWhen: " ".repeat(2_001) }),
  });
  const longDoneWhen = await longDoneWhenResponse.json();
  assert.equal(longDoneWhen.valid, false);
  assert.ok(
    longDoneWhen.errors.some(
      (entry: { field: string; code: string }) =>
        entry.field === "doneWhen" && entry.code === "too_long",
    ),
  );
  const oversizedDefinitionResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, instructions: "\u0000".repeat(6_000) }),
  });
  const oversizedDefinition = await oversizedDefinitionResponse.json();
  assert.equal(oversizedDefinition.valid, false);
  assert.ok(oversizedDefinition.errors.some((entry: { field: string }) => entry.field === "draft"));
  const unsupportedAgentResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, agentId: "unlisted-agent" }),
  });
  assert.equal(unsupportedAgentResponse.status, 200);
  const unsupportedAgent = await unsupportedAgentResponse.json();
  assert.equal(unsupportedAgent.valid, false);
  assert.ok(unsupportedAgent.errors.some((entry: { field: string }) => entry.field === "agentId"));
  const unsupportedThinkingResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({ ...automationDraft, thinking: "high" }),
  });
  const unsupportedThinking = await unsupportedThinkingResponse.json();
  assert.equal(unsupportedThinking.valid, false);
  assert.ok(
    unsupportedThinking.errors.some((entry: { field: string }) => entry.field === "thinking"),
  );
  const invalidIntervalResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify({
      ...automationDraft,
      schedule: { kind: "every", everyMs: 8_640_000_000_000_001 },
    }),
  });
  assert.equal(invalidIntervalResponse.status, 200);
  assert.equal((await invalidIntervalResponse.json()).valid, false);
  const calendarDraft = {
    ...automationDraft,
    schedule: { kind: "cron", expr: "0 7 * * 1-5", tz: "America/Los_Angeles" },
  };
  const calendarValidationResponse = await first.call("alice", "/automations/drafts/validate", {
    method: "POST",
    body: JSON.stringify(calendarDraft),
  });
  assert.deepEqual(await calendarValidationResponse.json(), {
    valid: true,
    draft: { ...calendarDraft, thinking: "ultra" },
  });
  assert.equal(first.observedAgents.length, 0);
  const automationStorage = await (await first.call("alice", "/storage/chats")).json();
  assert.ok(automationStorage.usedBytes > 0);
  assert.deepEqual(automationStorage.chats, [aliceMain]);
  assert.ok(
    automationStorage.usedBytes > aliceMain.approximateBytes + artifactBaselineBytes,
    "Automation data is charged in addition to the complete private Main and artifact baselines.",
  );
  const catalogResponse = await first.call("alice", "/agents");
  assert.equal(catalogResponse.status, 200);
  assert.equal(catalogResponse.headers.get("vary"), "X-Alcove-Capabilities");
  const catalog = await catalogResponse.json();
  assert.equal(Value.Check(ProtectedAgentCatalogSchema, catalog), true);
  assert.equal(catalog.defaultAgentId, "grogu");
  // Shipped strict clients get only new-chat choices, without metadata or tool names they reject.
  assert.deepEqual(
    catalog.agents.map((agent: { id: string }) => agent.id),
    ["grogu", "travel"],
  );
  assert.deepEqual(catalog.agents.find((agent: { id: string }) => agent.id === "travel")?.tools, [
    "web_fetch",
    "show_widget",
    "sessions_list",
    "sessions_history",
    "sessions_send",
  ]);
  assert.doesNotMatch(JSON.stringify(catalog), /Use concise, evidence-based summaries/);
  const catalogV1Response = await first.call("alice", "/agents", {
    headers: { "x-alcove-capabilities": "agents-v1" },
  });
  assert.equal(catalogV1Response.headers.get("vary"), "X-Alcove-Capabilities");
  const catalogV1 = await catalogV1Response.json();
  assert.equal(Value.Check(ProtectedAgentCatalogV1Schema, catalogV1), true);
  assert.deepEqual(
    catalogV1.agents.map((agent: { id: string; selectable: boolean }) => [
      agent.id,
      agent.selectable,
    ]),
    [
      ["grogu", true],
      ["general", false],
      ["travel", true],
      ["research", false],
    ],
  );
  const groguV1 = catalogV1.agents.find((agent: { id: string }) => agent.id === "grogu");
  const travelV1 = catalogV1.agents.find((agent: { id: string }) => agent.id === "travel");
  assert.deepEqual(groguV1.presentation, {
    icon: "grogu",
    reasoningIndicator: "grogu-eater",
    widgetWidth: "standard",
  });
  assert.deepEqual(travelV1.presentation, {
    icon: "plane",
    reasoningIndicator: "standard",
    widgetWidth: "wide",
  });
  assert.deepEqual(
    travelV1.skills.map((skill: { id: string }) => skill.id),
    ["travel-dashboard"],
  );
  assert.deepEqual(groguV1.examplePrompts, ["What can you help me with?"]);
  assert.ok(!groguV1.tools.includes("web_search"));
  assert.ok(groguV1.tools.includes("sessions_search"));
  for (const agent of catalogV1.agents) {
    assert.deepEqual(agent.tools, groguV1.tools, "every agent shares one tool surface");
  }
  // Instructions and skill guidance stay server-side.
  assert.doesNotMatch(
    JSON.stringify(catalogV1),
    /evidence-based summaries|careful travel planner|trip-head/i,
  );
  const created = await first.call("alice", "/chats", {
    method: "POST",
    body: '{"title":"Alice private"}',
  });
  assert.equal(created.status, 200, await created.clone().text());
  let { chat } = await created.json();
  assert.equal(chat.selectedAgentId, "grogu");
  const route = `/chats/${chat.id}`;
  await t.test(
    "renames only an owned idle chat at its current version and persists on reload",
    async () => {
      const rename = (
        subject: string,
        title: unknown,
        version: string | undefined = chat.version,
      ) =>
        first.call(subject, `${route}/title`, {
          method: "PATCH",
          headers: version === undefined ? {} : { "if-match": version },
          body: JSON.stringify({ title }),
        });
      assert.equal(
        (await first.call("alice", `${route}/title`, { method: "PATCH", body: '{"title":"New"}' }))
          .status,
        428,
      );
      for (const title of ["", " \n ", "x".repeat(161), 42, null, undefined]) {
        const result = await rename("alice", title);
        assert.equal(result.status, 422);
        assert.equal((await result.json()).error.code, "invalid_title");
      }
      assert.equal((await rename("bob", "Not yours")).status, 404);
      assert.equal((await rename("unadmitted", "Not admitted")).status, 401);
      const stale = await rename("alice", "Stale", "stale");
      assert.equal(stale.status, 412);
      assert.equal((await stale.json()).error.code, "version_conflict");
      const maximumTitle = await rename("alice", "x".repeat(160));
      assert.equal(maximumTitle.status, 200);
      chat = (await maximumTitle.json()).chat;
      assert.equal(chat.title, "x".repeat(160));

      const renaming = first.call("alice", `${route}/title`, {
        method: "PATCH",
        headers: { "if-match": chat.version, "x-synthetic-hold-rename": "1" },
        body: '{"title":"  Alice renamed  "}',
      });
      await renameStarted.promise;
      try {
        const busy = await rename("alice", "Concurrent");
        assert.equal(busy.status, 409);
        assert.equal((await busy.json()).error.code, "busy");
        assert.equal(
          (
            await first.call("alice", route, {
              method: "DELETE",
              headers: { "if-match": chat.version },
            })
          ).status,
          409,
        );
      } finally {
        releaseRename.resolve();
      }
      const renamed = await renaming;
      assert.equal(renamed.status, 200, await renamed.clone().text());
      const updated = (await renamed.json()).chat;
      assert.equal(updated.title, "Alice renamed");
      assert.ok(Number(updated.version) > Number(chat.version));
      assert.deepEqual(updated.messages, chat.messages);
      assert.equal(updated.selectedAgentId, chat.selectedAgentId);
      assert.equal((await rename("alice", "Old version")).status, 412);
      chat = updated;
      const reload = await open(1, catalogExtensions);
      try {
        assert.deepEqual((await (await reload.call("alice", route)).json()).chat, chat);
        const listing: { chats: { id: string; title: string; version: string }[] } = await (
          await reload.call("alice", "/chats")
        ).json();
        assert.deepEqual(
          listing.chats.map((entry) => entry.id).toSorted((a, b) => a.localeCompare(b)),
          [aliceMain.id, chat.id].toSorted((a, b) => a.localeCompare(b)),
        );
        const renamedEntry = listing.chats.find((entry) => entry.id === chat.id);
        assert.ok(renamedEntry);
        assert.equal(renamedEntry.title, chat.title);
        assert.equal(renamedEntry.version, chat.version);
        assert.equal(listing.chats.find((entry) => entry.id === aliceMain.id)?.title, "Main");
      } finally {
        await reload.shutdown();
      }
    },
  );
  const retiredSelection = await first.call("alice", `${route}/agent`, {
    method: "PATCH",
    headers: { "if-match": chat.version },
    body: '{"selectedAgentId":"general"}',
  });
  assert.equal(retiredSelection.status, 422);
  assert.equal((await retiredSelection.json()).error.code, "agent_unavailable");
  // A chat saved while Research was selectable keeps it after Research leaves the new-chat choices.
  const earlierRuntime = await open(
    1,
    [{ ...protectedResearchAgent, selectable: true }],
    fixtureModels.filter(({ provider }) => provider === "sparky"),
  );
  t.after(() => earlierRuntime.shutdown());
  const pausedProviderMe = await (await earlierRuntime.call("alice", "/me")).json();
  assert.deepEqual(
    pausedProviderMe.models.map(({ provider }: { provider: string }) => provider),
    ["sparky"],
  );
  for (const provider of ["anthropic", "openai"]) {
    const unavailable = await earlierRuntime.call("alice", `${route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({
        provider,
        text: "Continue an existing chat.",
        credential: { accessToken: "synthetic-previously-connected" },
      }),
    });
    assert.equal(unavailable.status, 422);
    assert.equal((await unavailable.json()).error.code, "model_unavailable");
  }
  assert.deepEqual(earlierRuntime.observedAgents, []);
  const selected = await earlierRuntime.call("alice", `${route}/agent`, {
    method: "PATCH",
    headers: { "if-match": chat.version },
    body: '{"selectedAgentId":"research"}',
  });
  assert.equal(selected.status, 200);
  const selectedChat = (await selected.json()).chat;
  assert.equal(selectedChat.selectedAgentId, "research");
  const reloadedRuntime = await open(1, catalogExtensions);
  t.after(() => reloadedRuntime.shutdown());
  assert.equal((await reloadedRuntime.call("alice", "/automations/catalog")).status, 404);
  const reloadedChat = await reloadedRuntime.call("alice", route);
  assert.equal(reloadedChat.status, 200);
  assert.equal((await reloadedChat.json()).chat.selectedAgentId, "research");
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": selectedChat.version },
        body: '{"selectedAgentId":"research"}',
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": chat.version },
        body: '{"selectedAgentId":"travel"}',
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": selectedChat.version },
        body: '{"selectedAgentId":"missing"}',
      })
    ).status,
    422,
  );
  const secondAlice = await first.call("alice", "/chats", { method: "POST", body: "{}" });
  assert.equal(secondAlice.status, 413);
  assert.equal((await secondAlice.json()).error.code, "quota_exceeded");
  assert.equal((await first.call("bob", route)).status, 404);
  const bobOwnMainResponse = await first.call("bob", `/chats/${bobMain.id}`);
  assert.equal(bobOwnMainResponse.status, 200, await bobOwnMainResponse.clone().text());
  const bobOwnMain = await bobOwnMainResponse.json();
  assert.equal(bobOwnMain.chat.id, bobMain.id);
  assert.deepEqual(await (await first.call("bob", "/export")).json(), {
    chats: [bobOwnMain.chat],
  });
  const storage = await (await first.call("alice", "/storage/chats")).json();
  assert.equal(storage.limitBytes, 58_000 + privateMainBytes + artifactBaselineBytes);
  assert.ok(storage.usedBytes > 0);
  assert.equal(storage.chats.length, 2);
  assert.deepEqual(
    Object.fromEntries(storage.chats.map((entry: MainStorageRow) => [entry.id, entry])),
    {
      [aliceMain.id]: aliceMain,
      [chat.id]: {
        id: chat.id,
        title: "Alice renamed",
        version: selectedChat.version,
        updatedAt: selectedChat.updatedAt,
        approximateBytes: storage.usedBytes - automationStorage.usedBytes,
      },
    },
  );
  assert.deepEqual(await (await first.call("bob", "/storage/chats")).json(), {
    limitBytes: 58_000 + privateMainBytes + artifactBaselineBytes,
    usedBytes: bobMain.approximateBytes + artifactBaselineBytes,
    chats: [bobMain],
  });
  assert.equal(
    (await first.call("alice", route, { method: "DELETE", headers: { "if-match": "stale" } }))
      .status,
    409,
  );

  const turn = {
    method: "POST",
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  };
  assert.equal(
    (
      await first.call("alice", `${route}/turns`, {
        method: "POST",
        headers: { "x-grogu-profile": user.id },
        body: '{"provider":"anthropic","text":"@missing Hello","credential":{"accessToken":"synthetic-only"},"mentions":[{"agentId":"missing"}]}',
      })
    ).status,
    422,
  );
  const retiredMention = await first.call("alice", `${route}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": user.id },
    body: '{"provider":"anthropic","text":"@research Hello","credential":{"accessToken":"synthetic-only"},"mentions":[{"agentId":"research"}]}',
  });
  assert.equal(retiredMention.status, 422);
  assert.equal((await retiredMention.json()).error.code, "agent_unavailable");
  assert.equal((await first.call("alice", `${route}/turns`, turn)).status, 403);
  const running = await first.call("alice", `${route}/turns`, {
    ...turn,
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(running.status, 200);
  let runtimeEntered = false;
  const entered = submitted.promise.then(() => {
    runtimeEntered = true;
  });
  const streamEnded = running
    .clone()
    .text()
    .then((text) => {
      assert.ok(runtimeEntered, `Turn stream ended before the fixture runtime entered: ${text}`);
    });
  await Promise.race([entered, streamEnded]);
  const busyRename = await first.call("alice", `${route}/title`, {
    method: "PATCH",
    headers: { "if-match": selectedChat.version },
    body: '{"title":"Busy rename"}',
  });
  assert.equal(busyRename.status, 409);
  assert.equal((await busyRename.json()).error.code, "busy");
  assert.equal(first.observedAgents[0]?.id, "research");
  assert.match(first.observedAgents[0]?.instructions ?? "", /evidence-based summaries/);
  assert.match(
    first.observedAgents[0]?.systemPrompt ?? "",
    /^# Alcove\n[\s\S]*\n## Current agent: Research \(research\)\n\nUse concise/u,
  );
  assert.equal(
    (
      await first.call("alice", `${route}/agent`, {
        method: "PATCH",
        headers: { "if-match": selectedChat.version },
        body: '{"selectedAgentId":"travel"}',
      })
    ).status,
    409,
  );
  const reader = running.body!.getReader();
  const start = await reader.read();
  const { runId } = JSON.parse(new TextDecoder().decode(start.value));
  assert.equal(
    (await first.call("bob", `${route}/runs/${runId}/stop`, { method: "POST" })).status,
    404,
  );
  assert.equal(await first.revokeProfile(user.id), true);
  release.resolve();
  const tail = await new Response(
    new ReadableStream({
      async pull(controller) {
        const read = await reader.read();
        if (read.done) {
          controller.close();
        } else {
          controller.enqueue(read.value);
        }
      },
    }),
  ).text();
  await streamEnded;
  assert.match(tail, /"code":"interrupted"/);
  assert.doesNotMatch(tail, /Synthetic reply|"type":"done"/);
  const bobMe = await (await first.call("bob", "/me")).json();
  const originalFetch = globalThis.fetch;
  const githubExchange = Promise.withResolvers<void>();
  const providerCalls: string[] = [];
  const patch = t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "127.0.0.1") {
        return originalFetch(input, init);
      }
      const endpoint = `${url.origin}${url.pathname}`;
      providerCalls.push(endpoint);
      const form = init?.body;
      switch (endpoint) {
        case "https://github.com/login/device/code":
          assert.ok(form instanceof URLSearchParams);
          assert.equal(form.get("client_id"), "Iv1.b507a08c87ecfe98");
          return Response.json({
            device_code: "synthetic-device-github",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 60,
            interval: 1,
          });
        case "https://github.com/login/oauth/access_token":
          assert.ok(form instanceof URLSearchParams);
          assert.equal(form.get("device_code"), "synthetic-device-github");
          githubExchange.resolve();
          return Response.json({ access_token: "synthetic-github", token_type: "bearer" });
        default:
          return assert.fail(`Unexpected provider endpoint: ${endpoint}`);
      }
    },
  );
  try {
    const providerPost = (endpoint: string) =>
      first.call("bob", endpoint, {
        method: "POST",
        headers: { "x-grogu-profile": bobMe.user.id },
      });
    assert.equal(
      (await first.call("bob", "/providers/github-copilot/connect", { method: "POST" })).status,
      403,
    );
    for (const endpoint of [
      "/providers/openai/connect",
      "/providers/openai/renew",
      "/providers/anthropic/connect",
    ]) {
      assert.equal((await providerPost(endpoint)).status, 404, endpoint);
    }
    assert.deepEqual(providerCalls, []);
    const connect = "/providers/github-copilot/connect";
    const begin = await providerPost(connect);
    assert.equal(begin.status, 200);
    const challenge = await begin.json();
    assert.equal(challenge.verificationUrl, "https://github.com/login/device");
    const poll = `${connect}/${challenge.id}/poll`;
    await githubExchange.promise;
    const response = await providerPost(poll);
    assert.equal(response.status, 200, `Copilot calls: ${providerCalls.join(", ")}`);
    const result = await response.json();
    assert.equal(result.status, "authorized");
    assert.equal(
      result.credential.accessToken,
      bindGithubCopilotToken("synthetic-github", "github.com"),
    );
    assert.equal((await providerPost(poll)).status, 404);
  } finally {
    patch.mock.restore();
  }
  const bobChat = await (await first.call("bob", "/chats", { method: "POST", body: "{}" })).json();
  const uncommitted = await first.call("bob", `/chats/${bobChat.chat.id}/turns`, {
    ...turn,
    headers: { "x-grogu-profile": bobMe.user.id },
  });
  const uncommittedStream = await uncommitted.text();
  assert.match(uncommittedStream, /"code":"save_failed"/);
  assert.doesNotMatch(uncommittedStream, /"type":"done"/);
  const oversized = await first.call("bob", `/chats/${bobChat.chat.id}/turns`, {
    ...turn,
    body: '{"provider":"anthropic","text":"Write an oversized file","credential":{"accessToken":"synthetic-only"}}',
    headers: { "x-grogu-profile": bobMe.user.id },
  });
  assert.match(await oversized.text(), /"code":"file_too_large"/);
  const full = await first.call("carol", "/chats", { method: "POST", body: "{}" });
  assert.equal(full.status, 413);
  assert.equal((await full.json()).error.code, "quota_exceeded");
  assert.equal(
    (
      await first.call("bob", `/chats/${bobChat.chat.id}`, {
        method: "DELETE",
        headers: { "if-match": bobChat.chat.version },
      })
    ).status,
    204,
  );
  assert.equal((await first.call("carol", "/chats", { method: "POST", body: "{}" })).status, 200);
  const bobStorageAfterDelete = await (await first.call("bob", "/storage/chats")).json();
  assert.deepEqual(bobStorageAfterDelete.chats, [bobMain]);
  assert.ok(
    bobStorageAfterDelete.usedBytes > bobMain.approximateBytes + artifactBaselineBytes,
    "90-day run telemetry remains charged in addition to private Main and the artifact marker",
  );
  assert.equal((await first.call("bob", "/logout", { method: "POST" })).status, 204);
  await first.shutdown();

  const reopened = await open(Number.MAX_SAFE_INTEGER);
  assert.equal((await reopened.call("alice", "/me")).status, 401);
  assert.equal((await reopened.call("bob", "/me")).status, 401);
  const lowDisk = await reopened.call("carol", "/chats", { method: "POST", body: "{}" });
  assert.equal(lowDisk.status, 507);
  assert.equal((await lowDisk.json()).error.code, "storage_full");
});

void test("Family directory lists admitted people and isolates the development identity", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-test-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const usersRoot = await root(usersDir);
  const origin = "https://family.example";
  const issuer = "https://synthetic.example";
  const subjects = {
    alice: "11111111-1111-1111-1111-111111111111",
    bob: "22222222-2222-2222-2222-222222222222",
    development: `service-token:${"b".repeat(32)}.access`,
  };
  const allowedSubjects = [subjects.alice, subjects.bob, subjects.development];
  const expiresAt = Date.now() + 120_000;
  const verifyIdentity: ProtectedIdentityVerifier = async (request) => {
    const name = request.headers.get("cookie")?.slice("synthetic=".length);
    if (name !== "alice" && name !== "bob" && name !== "development") {
      throw new ProtectedError(401, "unauthorized", "Sign in.");
    }
    const subject = subjects[name];
    return {
      issuer,
      subject,
      kind: name === "development" ? "development" : "human",
      expiresAt,
      sessionId: createHash("sha256").update(subject).digest("hex"),
      assertCurrent() {},
      async revalidate() {},
    };
  };
  const open = async () => {
    const app = createProtectedHttp({
      origin,
      accessIssuer: issuer,
      stateDir,
      usersRoot,
      verifyIdentity,
      directory: { issuer, allowedSubjects },
      maxChatsPerUser: 3,
      maxFileBytes: 64_000,
      turns: {
        models: [],
        async run() {},
        async steer() {
          assert.fail("This fixture does not run turns.");
        },
      },
    });
    const server = createProtectedServer(origin, app.fetch);
    const url = await listen(server);
    const call = (
      user: keyof typeof subjects,
      route: string,
      init?: RequestInit,
      profileCapability = true,
    ) =>
      fetch(`${url}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: `synthetic=${user}`,
          "content-type": "application/json",
          ...(profileCapability ? { "x-alcove-capabilities": "profile-v1" } : {}),
          ...init?.headers,
        },
      });
    return { server, call, revokeProfile: (id: string) => app.revokeProfile(id) };
  };
  const first = await open();
  t.after(() => close(first.server));
  const alice = (await (await first.call("alice", "/me")).json()).user;
  const bob = (await (await first.call("bob", "/me")).json()).user;
  const development = (await (await first.call("development", "/me")).json()).user;
  for (const capabilities of [undefined, "", "profile-v10, unknown-v1"]) {
    const headers: Record<string, string> =
      capabilities === undefined ? {} : { "x-alcove-capabilities": capabilities };
    const legacyMe = await first.call("alice", "/me", { headers }, false);
    assert.deepEqual((await legacyMe.json()).user, { id: alice.id, displayName: "User" });
    const legacyAccount = await first.call("alice", "/account", { headers }, false);
    assert.deepEqual((await legacyAccount.json()).user, {
      id: alice.id,
      displayName: "Family member",
    });
    const legacyPeople = await first.call("alice", "/people", { headers }, false);
    assert.ok(
      (await legacyPeople.json()).people.every(
        (person: Record<string, unknown>) => !Object.hasOwn(person, "icon"),
      ),
    );
    assert.equal(legacyMe.headers.get("vary"), "X-Alcove-Capabilities");
    assert.equal(legacyAccount.headers.get("vary"), "X-Alcove-Capabilities");
    assert.equal(legacyPeople.headers.get("vary"), "X-Alcove-Capabilities");
  }
  assert.deepEqual(alice, { id: alice.id, displayName: "", setupRequired: true, icon: null });
  const combined = await first.call("alice", "/me", {
    headers: { "x-alcove-capabilities": "agents-v1, profile-v1 ,unknown-v2" },
  });
  assert.deepEqual((await combined.json()).user, alice);
  assert.equal(combined.headers.get("vary"), "X-Alcove-Capabilities");
  assert.deepEqual(await (await first.call("alice", "/account")).json(), {
    user: { id: alice.id, displayName: "", setupRequired: true, icon: null },
    directory: { description: "", hidden: false },
  });
  assert.equal((await (await first.call("development", "/account")).json()).directory.hidden, true);
  const put = (user: keyof typeof subjects, route: string, value: unknown) =>
    first.call(user, route, { method: "PUT", body: JSON.stringify(value) });

  // Setup saves About and icon before the name; only the name completes setup.
  assert.equal(
    (await put("alice", "/account/directory-settings", { description: "", hidden: false })).status,
    200,
  );
  const emoji = await put("alice", "/account/icon", { icon: { kind: "emoji", emoji: "🦊" } });
  assert.equal(emoji.status, 200);
  assert.deepEqual(await emoji.json(), { icon: { kind: "emoji", emoji: "🦊" } });
  assert.equal((await (await first.call("alice", "/me")).json()).user.setupRequired, true);
  const named = await put("alice", "/account/name", { displayName: " Alice " });
  assert.equal(named.status, 200);
  assert.deepEqual((await named.json()).user, {
    id: alice.id,
    displayName: "Alice",
    setupRequired: false,
    icon: { kind: "emoji", emoji: "🦊" },
  });
  assert.equal((await (await first.call("alice", "/me")).json()).user.setupRequired, false);
  const legacyNamed = await first.call(
    "alice",
    "/account/name",
    { method: "PUT", body: JSON.stringify({ displayName: "Alice" }) },
    false,
  );
  assert.deepEqual((await legacyNamed.json()).user, { id: alice.id, displayName: "Alice" });
  assert.equal(legacyNamed.headers.get("vary"), "X-Alcove-Capabilities");
  for (const icon of [
    { kind: "emoji", emoji: "ab" },
    { kind: "emoji", emoji: "🦊🦊" },
    { kind: "image", url: `/api/protected/v1/people/${alice.id}/icon?v=x` },
  ]) {
    assert.equal((await put("alice", "/account/icon", { icon })).status, 400);
  }
  const family = await put("alice", "/account/icon", {
    icon: { kind: "emoji", emoji: "👨‍👩‍👧" },
  });
  assert.deepEqual(await family.json(), { icon: { kind: "emoji", emoji: "👨‍👩‍👧" } });
  assert.deepEqual(await (await put("alice", "/account/icon", { icon: null })).json(), {
    icon: null,
  });
  assert.equal((await (await first.call("alice", "/account")).json()).user.icon, null);

  assert.equal((await put("bob", "/account/name", { displayName: "Bob" })).status, 200);
  assert.equal(
    (
      await put("bob", "/account/directory-settings", {
        description: "Enjoys books",
        hidden: false,
      })
    ).status,
    200,
  );
  assert.equal(
    (await put("development", "/account/directory-settings", { description: "", hidden: false }))
      .status,
    403,
  );
  const list = async (user: keyof typeof subjects): Promise<ProtectedPeople["people"]> =>
    (await (await first.call(user, "/people")).json()).people;
  assert.deepEqual(
    (await list("alice")).toSorted((a, b) => a.displayName.localeCompare(b.displayName)),
    [
      { id: alice.id, displayName: "Alice", description: "", icon: null },
      { id: bob.id, displayName: "Bob", description: "Enjoys books", icon: null },
    ],
  );
  assert.deepEqual(await list("development"), []);
  assert.notEqual(development.id, alice.id);
  assert.notEqual(development.id, bob.id);

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = (user: keyof typeof subjects, bytes: Buffer, type: string) =>
    first.call(user, "/account/icon/image", {
      method: "PUT",
      body: new Uint8Array(bytes),
      headers: { "content-type": type },
    });
  const rejected = async (response: Response) => [
    response.status,
    (await response.json()).error.code,
  ];
  assert.deepEqual(await rejected(await upload("bob", png, "image/gif")), [
    415,
    "icon_unsupported_type",
  ]);
  assert.deepEqual(await rejected(await upload("bob", png, "image/jpeg")), [
    415,
    "icon_unsupported_type",
  ]);
  // Declare an oversized body without sending it; the server must refuse from the header.
  const oversized = await new Promise<number | undefined>((resolve, reject) => {
    const address = first.server.address();
    assert.ok(address && typeof address !== "string");
    const pending = httpRequest(
      {
        host: "127.0.0.1",
        port: address.port,
        method: "PUT",
        path: "/api/protected/v1/account/icon/image",
        headers: {
          origin,
          cookie: "synthetic=bob",
          "content-type": "image/png",
          "content-length": String(512 * 1024 + 1),
        },
      },
      (response) => {
        response.resume();
        pending.destroy();
        resolve(response.statusCode);
      },
    );
    pending.on("error", reject);
    pending.flushHeaders();
  });
  assert.equal(oversized, 413);
  const uploaded = await upload("bob", png, "image/png");
  assert.equal(uploaded.status, 200);
  const bobIcon = (await uploaded.json()).icon;
  const revision = createHash("sha256").update(png).digest("hex");
  assert.deepEqual(bobIcon, {
    kind: "image",
    url: `/api/protected/v1/people/${bob.id}/icon?v=${revision}-png`,
  });
  assert.deepEqual((await list("alice")).find((person) => person.id === bob.id)?.icon, bobIcon);
  const legacyPeople = (await (await first.call("alice", "/people", undefined, false)).json()) as {
    people: Array<Record<string, unknown>>;
  };
  assert.deepEqual(
    legacyPeople.people.find((person) => person.id === bob.id),
    { id: bob.id, displayName: "Bob", description: "Enjoys books" },
  );
  const iconRoute = bobIcon.url.slice("/api/protected/v1".length);
  for (const user of ["bob", "alice"] as const) {
    const served = await first.call(user, iconRoute);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.equal(served.headers.get("cache-control"), "private, no-cache");
    assert.equal(served.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
    const cached = await first.call(user, iconRoute, {
      headers: { "if-none-match": served.headers.get("etag")! },
    });
    assert.equal(cached.status, 304);
  }
  assert.equal((await first.call("development", iconRoute)).status, 404);
  assert.equal((await first.call("alice", `/people/${randomUUID()}/icon`)).status, 404);
  assert.equal((await first.call("alice", `/people/${alice.id}/icon`)).status, 404);
  assert.equal(
    (await put("bob", "/account/icon", { icon: { kind: "emoji", emoji: "📚" } })).status,
    200,
  );
  assert.equal((await first.call("bob", iconRoute)).status, 404);
  assert.equal((await upload("development", png, "image/png")).status, 200);
  assert.equal((await first.call("development", `/people/${development.id}/icon`)).status, 200);
  assert.equal((await first.call("alice", `/people/${development.id}/icon`)).status, 404);
  assert.equal((await put("bob", "/account/icon", { icon: null })).status, 200);

  const hide = await put("bob", "/account/directory-settings", {
    description: "Not published",
    hidden: true,
  });
  assert.equal(hide.status, 400);
  assert.equal((await hide.json()).error.code, "directory_visibility_required");
  assert.equal(
    (await list("alice")).find((person) => person.id === bob.id)?.description,
    "Enjoys books",
  );
  assert.equal((await put("alice", "/account/name", { displayName: "a".repeat(41) })).status, 400);
  assert.equal(
    (
      await put("alice", "/account/directory-settings", {
        description: "a".repeat(141),
        hidden: false,
      })
    ).status,
    400,
  );
  assert.equal(
    (await put("alice", "/account/name", { id: bob.id, displayName: "Not Bob" })).status,
    400,
  );
  const stateOptions = {
    env: {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_PROTECTED_STORAGE_KEY_FILE: sqliteEncryptionKeyFile,
    },
  };
  assert.equal(
    (
      await setCanonicalUserPreferences(
        bob.id,
        { "grogu.protected.directory": { description: "Invalid visibility" } },
        stateOptions,
      )
    )?.ok,
    true,
  );
  assert.deepEqual(
    (await list("alice")).find((person) => person.id === bob.id),
    {
      id: bob.id,
      displayName: "Bob",
      description: "",
      icon: null,
    },
  );
  assert.equal(
    (
      await setCanonicalUserPreferences(
        bob.id,
        { "grogu.protected.directory": { description: "Previously private", hidden: true } },
        stateOptions,
      )
    )?.ok,
    true,
  );
  await close(first.server);

  const reopened = await open();
  t.after(() => close(reopened.server));
  const afterRestart = await (await reopened.call("alice", "/people")).json();
  assert.deepEqual(
    afterRestart.people.toSorted((a: { displayName: string }, b: { displayName: string }) =>
      a.displayName.localeCompare(b.displayName),
    ),
    [
      { id: alice.id, displayName: "Alice", description: "", icon: null },
      { id: bob.id, displayName: "Bob", description: "", icon: null },
    ],
  );
  assert.deepEqual((await (await reopened.call("bob", "/account")).json()).directory, {
    description: "",
    hidden: false,
  });
  assert.equal(
    (
      await reopened.call("bob", "/account/directory-settings", {
        method: "PUT",
        body: JSON.stringify({ description: "Enjoys books", hidden: false }),
      })
    ).status,
    200,
  );
  assert.equal((await (await reopened.call("alice", "/people")).json()).people.length, 2);
  await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://other.example", subject: subjects.alice },
    stateOptions,
  );
  const expectedIds = new Set([alice.id, bob.id]);
  for (let index = 0; index < 101; index++) {
    const subject = `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
    allowedSubjects.push(subject);
    const created = await ensureCanonicalUserProfileForVerifiedIdentity(
      { issuer, subject },
      stateOptions,
    );
    expectedIds.add(created.id);
  }
  const page = await (await reopened.call("alice", "/people")).json();
  assert.equal(page.people.length, 100);
  assert.ok(page.nextCursor);
  const lastPage = await (
    await reopened.call("alice", `/people?cursor=${encodeURIComponent(page.nextCursor)}`)
  ).json();
  assert.equal(lastPage.nextCursor, null);
  assert.deepEqual(
    new Set([...page.people, ...lastPage.people].map((person: { id: string }) => person.id)),
    expectedIds,
  );
  assert.equal(await reopened.revokeProfile(bob.id), true);
  const afterRevoke = await (await reopened.call("alice", "/people")).json();
  const remainingPage = await (
    await reopened.call("alice", `/people?cursor=${encodeURIComponent(afterRevoke.nextCursor)}`)
  ).json();
  assert.ok(
    ![...afterRevoke.people, ...remainingPage.people].some(
      (person: { id: string }) => person.id === bob.id,
    ),
  );

  await mergeCanonicalUserProfiles(alice.id, bob.id, stateOptions);
  await assert.rejects(
    setCanonicalUserProfileDisplayName(alice.id, "Not Bob", {
      ...stateOptions,
      requireExactProfile: true,
    }),
  );
  assert.equal(
    await setCanonicalUserPreferences(
      alice.id,
      { "grogu.protected.directory": { description: "Not Bob", hidden: false } },
      { ...stateOptions, requireExactProfile: true },
    ),
    undefined,
  );
  assert.equal(
    await getCanonicalUserPreferences(alice.id, ["grogu.protected.directory"], {
      ...stateOptions,
      requireExactProfile: true,
    }),
    undefined,
  );
  assert.deepEqual(
    (await getCanonicalUserPreferences(bob.id, ["grogu.protected.directory"], stateOptions))
      ?.entries["grogu.protected.directory"],
    { description: "Enjoys books", hidden: false },
  );
});

// The conversation case runs the full canonical-turn script plus a shutdown and restart. Measured at
// 141 s on this host under the heavy lane, so the launcher's 90 s default per-test limit cannot hold it.
// Every synthetic identity in the script must outlive this deadline.
const canonicalTurnsTimeoutMs = 300_000;

void test(
  "Family canonical turns save sources, widgets, and offline replies, then drain on shutdown",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await assert.doesNotReject(
      access(new URL("../plugins/research-topics/dist/index.mjs", import.meta.url)),
      "Build Research Topics first: npm run build --prefix grogu/plugins/research-topics",
    );
    await exerciseCanonicalTurns(t, "conversation");
  },
);

void test("Family final widgets complete with or without a closing note", async (t) => {
  await exerciseCanonicalTurns(t, "final-widgets");
});

void test("automation setup uses common chat tools and keeps its draft tools scoped", async (t) => {
  await assert.doesNotReject(
    access(new URL("../plugins/research-topics/dist/index.mjs", import.meta.url)),
    "Build Research Topics first: npm run build --prefix grogu/plugins/research-topics",
  );
  await exerciseCanonicalTurns(t, "automation-setup-tools");
});

void test(
  "Family Copilot specialist completes with the selected account model",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await exerciseCanonicalTurns(t, "copilot-specialist");
  },
);

void test(
  "Family server accounts serve two clients and scheduled explicit fallback without replay",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await exerciseCanonicalTurns(t, "server-accounts");
  },
);

void test(
  "Family delegated server models retain recipient authority and exact source across clients and scheduled fallback",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await exerciseCanonicalTurns(t, "server-account-delegation");
  },
);

void test(
  "Family server-account fallback vetoes preserve terminal history",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await exerciseCanonicalTurns(t, "server-account-veto");
  },
);

void test(
  "Family server-account provider rejection requires reconnect",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await exerciseCanonicalTurns(t, "server-account-auth");
  },
);

void test(
  "Family specialist streams before completion and saves its result after disconnect",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await exerciseCanonicalTurns(t, "detached-specialist");
  },
);

void test(
  "Protected independent chats dispatch while Sparky stalls or backs off",
  { timeout: canonicalTurnsTimeoutMs },
  async (t) => {
    await exerciseCanonicalTurns(t, "turn-concurrency");
  },
);

async function exerciseCanonicalTurns(
  t: TestContext,
  scenario:
    | "conversation"
    | "automation-setup-tools"
    | "final-widgets"
    | "copilot-specialist"
    | "detached-specialist"
    | "server-accounts"
    | "server-account-delegation"
    | "server-account-veto"
    | "server-account-auth"
    | "turn-concurrency",
) {
  const serverAccountScenario =
    scenario === "server-accounts" ||
    scenario === "server-account-delegation" ||
    scenario === "server-account-veto" ||
    scenario === "server-account-auth";
  const primarySubject =
    scenario === "server-account-delegation"
      ? "11111111-1111-1111-1111-111111111111"
      : "synthetic-sparky";
  const otherSubject =
    scenario === "server-account-delegation"
      ? "22222222-2222-2222-2222-222222222222"
      : "synthetic-other";
  if (serverAccountScenario) {
    t.after(() => t.mock.timers.reset());
    process.stderr.write(
      "Server-account fixture: preparing isolated state and canonical runtime.\n",
    );
  }
  const stateRoot = process.env.OPENCLAW_STATE_DIR;
  assert.ok(
    stateRoot &&
      path.relative(path.resolve(".artifacts"), stateRoot).startsWith("protected-proof-"),
    "Set an isolated OPENCLAW_STATE_DIR under .artifacts/protected-proof-*.",
  );
  const stateDir = path.join(stateRoot, scenario);
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    process.env.OPENCLAW_STATE_DIR = stateRoot;
  });
  protectedTestStateDirs.add(stateDir);
  const usersDir = path.join(stateDir, "users");
  const workspaceDir = path.join(stateDir, "workspace");
  const agentDir = path.join(stateDir, "agents", "protected", "agent");
  await Promise.all(
    [usersDir, workspaceDir, agentDir].map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })),
  );
  await prepareProtectedSharedState(stateDir, () => {});
  const seen: Array<{
    auth: string | undefined;
    body: {
      model?: string;
      reasoning_effort?: string;
      messages?: unknown[];
      tools?: Array<{
        function: {
          name: string;
          parameters?: {
            properties?: Record<string, { properties?: Record<string, unknown> }>;
          };
        };
      }>;
    };
  }> = [];
  const activeProvider = Promise.withResolvers<void>();
  const providerDisconnected = Promise.withResolvers<void>();
  const concurrentProviderCount = 16;
  const stopBackoffSeconds = 37;
  const allProvidersHeld = Promise.withResolvers<void>();
  let heldProviderCount = 0;
  let rejectedProviderAttempts = 0;
  const offlineProvider = Promise.withResolvers<void>();
  const offlineRelease = Promise.withResolvers<void>();
  const routedChildRelease = Promise.withResolvers<void>();
  const offlineSettled = Promise.withResolvers<void>();
  const offlineDisconnected = Promise.withResolvers<void>();
  const offlinePrompt = "Finish this reply after the connection closes";
  const failedOfflinePrompt = "Fail this reply after the connection closes";
  const heldProviderPrompt = "Hold the provider response open";
  const stoppedRetryPrompt = "This chat can run again after Stop.";
  const failedOfflineProvider = Promise.withResolvers<void>();
  const failedOfflineRelease = Promise.withResolvers<void>();
  const failedOfflineSettled = Promise.withResolvers<void>();
  const failedOfflineDisconnected = Promise.withResolvers<void>();
  t.after(() => offlineRelease.resolve());
  t.after(() => routedChildRelease.resolve());
  t.after(() => failedOfflineRelease.resolve());
  const sourceUrl = "https://example.com/family-source";
  const routePrompt = "Hand this trip to the right agent.";
  const routeBrief = "Plan a relaxed weekend in Lisbon for two adults.";
  const routePreview = { role: "assistant", content: "First stop: Lisbon." };
  const failedRoutePrompt = "Hand this unsuccessful request to travel.";
  const failedRouteBrief = "Simulate a specialist provider failure.";
  const selfRoutePrompt = "Hand this request back to yourself.";
  const closingWidgetPrompt = "Rebuild the dashboard here with a closing note.";
  const closingNote = "Allow an extra hour for the tram on Sunday.";
  const rejectedKeyPrompt = "Use a revoked service key";
  const fallbackPrompt = "Fallback before work";
  const heldDelegatedPrompt = "Hold delegated request until access changes";
  const delegatedPublicationPrompt = "Stage a delegated update while Main is busy.";
  const delegatedPublicationMessage = "Deliver this already queued delegated update.";
  const failedDelegatedSpecialistPrompt = "Fail a delegated specialist request.";
  let delegatedSpecialistFails = true;
  const delegatedDispatched = Promise.withResolvers<void>();
  const delegatedRelease = Promise.withResolvers<void>();
  const publicationPrepared = Promise.withResolvers<void>();
  const publicationRelease = Promise.withResolvers<void>();
  t.after(() => delegatedRelease.resolve());
  t.after(() => publicationRelease.resolve());
  const reverseFallbackPrompt = "Fallback from Sparky before work";
  const outageFallbackPrompt = "Fallback from an unavailable Sparky";
  const throttledChatPrompt = "Retry one rejected Copilot request";
  const exhaustedFallbackPrompt = "Copilot remains rate limited";
  let throttleAttempts = 0;
  const authFailurePrompt = "Do not fallback after denied authorization";
  const noFallbackPrompt = "No configured fallback for an invalid provider request";
  const toolFailurePrompt = "Do not fallback after a widget tool";
  const outputFailurePrompt = "Do not fallback after visible output";
  let githubExchange = Promise.withResolvers<void>();
  const suffix = randomUUID();
  const rawGithubToken = `gho_family_${suffix}`;
  // Clients hold the relay producer's github.com-bound credential.
  const githubToken = bindGithubCopilotToken(rawGithubToken, "github.com");
  const hostTenant = "host-tenant.ghe.com";
  const anthropicKey = `sk-ant-family-${suffix}`;
  const openaiRefresh = `family-refresh-${suffix}`;
  const accountId = "family-synthetic-account";
  const openaiToken = `e30.${Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
  ).toString("base64url")}.family-${suffix}`;
  const fallback = `host-fallback-${suffix}`;
  const ambient = [
    "COPILOT_GITHUB_TOKEN",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "COPILOT_GITHUB_DOMAIN",
  ];
  const prior = ambient.map((key) => process.env[key]);
  for (const key of ambient) {
    process.env[key] = key === "COPILOT_GITHUB_DOMAIN" ? hostTenant : fallback;
  }
  t.after(() =>
    ambient.forEach((key, index) => {
      const value = prior[index];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }),
  );
  const providerRequests: Array<{
    endpoint: string;
    authorization: string | null;
    account: string | null;
    key: string | null;
  }> = [];
  const copilotBodies: Array<{
    model?: string;
    input?: unknown;
    reasoning?: { effort?: string; summary?: string };
    tools?: unknown;
  }> = [];
  const accountModel = scenario === "copilot-specialist" ? "gpt-5-account-fixture" : "gpt-5.4";
  let copilotOverflow = false;
  let copilotSummary: string | undefined;
  let foreignAutomationId = "";
  let ownedAutomationId = "";
  let ownedAutomationVersion = "";
  let proposedAutomationDraft: Record<string, unknown> = {};
  let copilotUsage: Parameters<typeof responsesReply>[1] = {
    input_tokens: 3,
    output_tokens: 1,
    total_tokens: 4,
  };
  const originalFetch = globalThis.fetch;
  let fixtureCompleted = false;
  const opened: Array<() => Promise<void>> = [];
  installFixtureFetch(
    t,
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "127.0.0.1") {
        return originalFetch(input, init);
      }
      if (url.href !== sourceUrl) {
        const endpoint = `${url.origin}${url.pathname}`;
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        providerRequests.push({
          endpoint,
          authorization: headers.get("authorization"),
          account: headers.get("chatgpt-account-id"),
          key: headers.get("x-api-key"),
        });
        switch (endpoint) {
          case "https://github.com/login/device/code":
            return Response.json({
              device_code: "synthetic-server-device",
              user_code: "SERV-1234",
              verification_uri: "https://github.com/login/device",
              expires_in: 60,
              interval: 1,
            });
          case "https://github.com/login/oauth/access_token":
            githubExchange.resolve();
            return Response.json({ access_token: rawGithubToken, token_type: "bearer" });
          case `https://api.${hostTenant}/copilot_internal/user`:
            return new Response(null, { status: 401 });
          case "https://api.github.com/copilot_internal/user":
            if (headers.get("authorization") === "Bearer denied-synthetic") {
              return new Response(null, { status: 401 });
            }
            return Response.json({ endpoints: { api: "https://api.business.githubcopilot.com" } });
          case "https://api.business.githubcopilot.com/models":
            return Response.json({
              data: [
                {
                  id: "gpt-5.3-codex",
                  name: "Default",
                  object: "model",
                  vendor: "OpenAI",
                  model_picker_enabled: true,
                  capabilities: { type: "chat", supports: { reasoning_effort: ["low", "high"] } },
                },
                {
                  id: accountModel,
                  name: "Second model",
                  object: "model",
                  vendor: " OpenAI ",
                  model_picker_enabled: true,
                  billing: {
                    token_prices: {
                      default: { input_price: 1, output_price: 1, max_prompt_tokens: 200_000 },
                      long_context: {
                        input_price: 2,
                        output_price: 2,
                        max_prompt_tokens: 1_000_000,
                      },
                    },
                  },
                  capabilities: {
                    type: "chat",
                    limits: { max_context_window_tokens: 1_000_000 },
                    supports: {
                      reasoning_effort:
                        scenario === "copilot-specialist"
                          ? ["low", "high", "xhigh"]
                          : ["low", "high"],
                    },
                  },
                },
                {
                  id: "no-reasoning",
                  name: "No reasoning",
                  object: "model",
                  vendor: "   ",
                  model_picker_enabled: true,
                  capabilities: { type: "chat", supports: { reasoning_effort: [] } },
                },
                {
                  id: "hidden",
                  object: "model",
                  model_picker_enabled: false,
                  capabilities: { type: "chat" },
                },
              ],
            });
          case "https://api.business.githubcopilot.com/responses": {
            const body = await new Request(input, init).json();
            copilotBodies.push(body);
            const inputText = JSON.stringify(body.input);
            if (
              JSON.stringify(body.input).includes(delegatedPublicationPrompt) &&
              !JSON.stringify(body.input).includes('"type":"function_call_output"')
            ) {
              assert.ok(
                body.tools.some((tool: { name?: string }) => tool.name === "sessions_send"),
                "The real delegated turn must admit host-owned result posting.",
              );
              const item = {
                type: "function_call",
                id: "fc_delegated_publication",
                call_id: "call_delegated_publication",
                name: "sessions_send",
                arguments: JSON.stringify({
                  sessionKey: "main",
                  mode: "post",
                  operationId: "delegated-publication-before-revocation",
                  message: delegatedPublicationMessage,
                }),
              };
              return providerSse([
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { ...item, arguments: "" },
                },
                {
                  type: "response.function_call_arguments.delta",
                  output_index: 0,
                  item_id: item.id,
                  delta: item.arguments,
                },
                { type: "response.output_item.done", output_index: 0, item },
                {
                  type: "response.completed",
                  response: {
                    id: "resp_delegated_publication",
                    status: "completed",
                    output: [item],
                    usage: copilotUsage,
                  },
                },
              ]);
            }
            if (
              delegatedSpecialistFails &&
              JSON.stringify(body.input).includes(failedDelegatedSpecialistPrompt)
            ) {
              return Response.json(
                { error: { message: "Invalid specialist request", code: "invalid_request" } },
                { status: 400 },
              );
            }
            if (JSON.stringify(body.input).includes(heldDelegatedPrompt)) {
              delegatedDispatched.resolve();
              await delegatedRelease.promise;
            }
            if (JSON.stringify(body.input).includes(delegatedPublicationPrompt)) {
              publicationPrepared.resolve();
              await publicationRelease.promise;
            }
            if (JSON.stringify(body.input).includes(fallbackPrompt)) {
              return Response.json(
                { error: { message: "Rate limit exceeded", code: "rate_limit_exceeded" } },
                { status: 429 },
              );
            }
            if (
              inputText.includes(exhaustedFallbackPrompt) ||
              (inputText.includes(throttledChatPrompt) && throttleAttempts++ === 0)
            ) {
              return Response.json(
                { error: { message: "Too many requests" } },
                {
                  status: 429,
                  headers: {
                    "retry-after": inputText.includes(exhaustedFallbackPrompt) ? "120" : "0",
                  },
                },
              );
            }
            if (JSON.stringify(body.input).includes(authFailurePrompt)) {
              return Response.json(
                { error: { message: "Invalid API key", code: "invalid_api_key" } },
                { status: 401 },
              );
            }
            if (JSON.stringify(body.input).includes(noFallbackPrompt)) {
              return Response.json(
                { error: { message: "Invalid request", code: "invalid_request" } },
                { status: 400 },
              );
            }
            if (
              !copilotOverflow &&
              JSON.stringify(body.input).includes("Trigger Copilot overflow")
            ) {
              copilotOverflow = true;
              return Response.json(
                {
                  error: {
                    message:
                      "This model's maximum context length is 200000 tokens. However, your messages resulted in 201000 tokens.",
                    code: "context_length_exceeded",
                  },
                },
                { status: 400 },
              );
            }
            return responsesReply("Canonical Copilot reply.", copilotUsage, copilotSummary);
          }
          case "https://chatgpt.com/backend-api/codex/responses":
            return responsesReply("Canonical OpenAI reply.");
          case "https://api.anthropic.com/v1/messages":
            return providerSse(
              [
                {
                  type: "message_start",
                  message: {
                    id: "msg_family",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-6",
                    content: [],
                    usage: { input_tokens: 3, output_tokens: 0 },
                  },
                },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "Canonical Anthropic reply." },
                },
                { type: "content_block_stop", index: 0 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: { output_tokens: 1 },
                },
                { type: "message_stop" },
              ],
              true,
            );
          default:
            return new Response(null, { status: 404 });
        }
      }
      return new Response(
        "<html><title>Synthetic source</title><p>Family source evidence.</p></html>",
        {
          headers: { "content-type": "text/html" },
        },
      );
    },
    async () => {
      offlineRelease.resolve();
      await Promise.all(opened.map((shutdown) => shutdown()));
    },
    () => fixtureCompleted,
  );
  const provider = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const bodyText = JSON.stringify(body.messages);
      const hasCompletedTool = body.messages.some(
        (message: { role?: string }) => message.role === "tool",
      );
      if (bodyText.includes(outageFallbackPrompt) || bodyText.includes(exhaustedFallbackPrompt)) {
        response
          .writeHead(530, { "content-type": "application/json" })
          .end('{"error":{"message":"HTTP 530 upstream unavailable"}}');
        return;
      }
      if (bodyText.includes(reverseFallbackPrompt)) {
        response
          .writeHead(429, { "content-type": "application/json" })
          .end('{"error":{"message":"Rate limit exceeded","code":"rate_limit_exceeded"}}');
        return;
      }
      if (bodyText.includes(toolFailurePrompt) && hasCompletedTool) {
        response
          .writeHead(429, { "content-type": "application/json" })
          .end('{"error":{"message":"Rate limit exceeded","code":"rate_limit_exceeded"}}');
        return;
      }
      if (bodyText.includes(outputFailurePrompt)) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          `data: ${JSON.stringify({
            id: "synthetic",
            object: "chat.completion.chunk",
            created: 1,
            model: "synthetic",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Already visible." },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        response.end(
          'data: {"error":{"message":"Rate limit exceeded","code":"rate_limit_exceeded"}}\n\n',
        );
        return;
      }
      if (JSON.stringify(body.messages).includes(failedOfflinePrompt)) {
        rejectedProviderAttempts += 1;
        failedOfflineProvider.resolve();
        await failedOfflineRelease.promise;
        if (scenario === "turn-concurrency") {
          // Exercise the request's retry timer, not Sparky's shared 429 cooldown.
          response
            .writeHead(503, {
              "content-type": "application/json",
              "retry-after": String(stopBackoffSeconds),
            })
            .end('{"error":{"message":"Provider is temporarily unavailable"}}');
        } else {
          response
            .writeHead(401, { "content-type": "application/json" })
            .end(
              '{"error":{"message":"Invalid API key synthetic-private-error","code":"invalid_api_key"}}',
            );
        }
        return;
      }
      if (JSON.stringify(body.messages).includes(rejectedKeyPrompt)) {
        response
          .writeHead(401, { "content-type": "application/json" })
          .end('{"error":{"message":"Invalid API key","code":"invalid_api_key"}}');
        return;
      }
      if (JSON.stringify(body.messages).includes(failedRouteBrief)) {
        response
          .writeHead(401, { "content-type": "application/json" })
          .end('{"error":{"message":"Synthetic provider failure","code":"invalid_api_key"}}');
        return;
      }
      seen.push({ auth: request.headers.authorization, body });
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (
        JSON.stringify(body.messages).includes(heldProviderPrompt) &&
        !JSON.stringify(body.messages).includes(stoppedRetryPrompt)
      ) {
        response.once("close", () => providerDisconnected.resolve());
        response.flushHeaders();
        activeProvider.resolve();
        if (++heldProviderCount === concurrentProviderCount) {
          allProvidersHeld.resolve();
        }
        return;
      }
      if (JSON.stringify(body.messages).includes(offlinePrompt)) {
        response.flushHeaders();
        offlineProvider.resolve();
        await offlineRelease.promise;
      }
      const closingWidgetTurn = JSON.stringify(body.messages).includes(closingWidgetPrompt);
      const finalWidgetTurn =
        closingWidgetTurn ||
        JSON.stringify(body.messages).includes("Finish this answer with only a widget.");
      const widgetArguments = JSON.stringify({
        title: closingWidgetTurn ? "Lisbon in two days" : "Synthetic widget",
        widget_code: closingWidgetTurn
          ? '<section class="card"><h2>Day 1 · Alfama</h2><p>Walk from the cathedral to the riverside.</p><h2>Day 2 · Belém</h2><p>Visit the gardens, then take the tram back.</p></section>'
          : "<p>Scoped widget body</p>",
        ...(finalWidgetTurn ? { final: true } : {}),
        ...(closingWidgetTurn ? { closing_text: closingNote } : {}),
      });
      const researchTurn = JSON.stringify(body.messages).includes(
        "Use concise, evidence-based summaries.",
      );
      // Selectable agents' intents are in the shared header, so match the current-agent section.
      const cleanupTurn = JSON.stringify(body.messages).includes(
        "## Current agent: Cleanup proof (cleanup)",
      );
      const groguTurn = JSON.stringify(body.messages).includes("## Current agent: Grogu (grogu)");
      const routedTravelTurn =
        JSON.stringify(body.messages).includes("## Current agent: Travel (travel)") &&
        JSON.stringify(body.messages).includes(routeBrief);
      const routeArguments = JSON.stringify(body.messages).includes(routePrompt)
        ? { agentId: "travel", brief: routeBrief }
        : JSON.stringify(body.messages).includes(failedRoutePrompt)
          ? { agentId: "travel", brief: failedRouteBrief }
          : JSON.stringify(body.messages).includes(selfRoutePrompt)
            ? { agentId: "grogu", brief: "Answer it yourself." }
            : undefined;
      const hasToolResponse = body.messages.some(
        (message: { role?: string }) => message.role === "tool",
      );
      const sessionListTurn = JSON.stringify(body.messages).includes(
        "Inspect my permitted sessions.",
      );
      const automationChatTurn = JSON.stringify(body.messages).includes(
        "Use private automation chat tools.",
      );
      const setupToolsTurn = scenario === "automation-setup-tools";
      const setupDraftTurn = setupToolsTurn && bodyText.includes("Inspect my current setup draft.");
      const setupFrames = setupToolsTurn
        ? setupDraftTurn && !hasToolResponse
          ? [
              [
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_setup_list",
                      type: "function",
                      function: { name: "automations_list", arguments: '{"limit":10}' },
                    },
                    {
                      index: 1,
                      id: "call_setup_read",
                      type: "function",
                      function: { name: "automation_draft_read", arguments: "{}" },
                    },
                  ],
                },
                null,
              ],
              [{}, "tool_calls"],
            ]
          : !setupDraftTurn && !hasToolResponse
            ? [
                [
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_travel_discovery",
                        type: "function",
                        function: { name: "travel_awards", arguments: '{"action":"discover"}' },
                      },
                    ],
                  },
                  null,
                ],
                [{}, "tool_calls"],
              ]
            : [
                [{ role: "assistant", content: "Finished the tool check." }, null],
                [{}, "stop"],
              ]
        : undefined;
      const frames =
        groguTurn && routeArguments && !hasToolResponse
          ? [
              [{ role: "assistant", content: "Travel will help with this." }, null],
              [
                {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_route",
                      type: "function",
                      function: {
                        name: "route_to_agent",
                        arguments: JSON.stringify(routeArguments),
                      },
                    },
                  ],
                },
                null,
              ],
              [{}, "tool_calls"],
            ]
          : automationChatTurn && !hasToolResponse
            ? [
                [
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_automations_list",
                        type: "function",
                        function: {
                          name: "automations_list",
                          arguments: JSON.stringify({ limit: 10 }),
                        },
                      },
                      {
                        index: 1,
                        id: "call_automations_read_foreign",
                        type: "function",
                        function: {
                          name: "automations_read",
                          arguments: JSON.stringify({ automationId: foreignAutomationId }),
                        },
                      },
                      {
                        index: 2,
                        id: "call_automations_propose_create",
                        type: "function",
                        function: {
                          name: "automations_propose_create",
                          arguments: JSON.stringify({ draft: proposedAutomationDraft }),
                        },
                      },
                      {
                        index: 3,
                        id: "call_automations_propose_patch",
                        type: "function",
                        function: {
                          name: "automations_propose_patch",
                          arguments: JSON.stringify({
                            automationId: ownedAutomationId,
                            expectedVersion: ownedAutomationVersion,
                            patch: { name: "Alice proposed automation update" },
                          }),
                        },
                      },
                      {
                        index: 4,
                        id: "call_sessions_list",
                        type: "function",
                        function: {
                          name: "sessions_list",
                          arguments: JSON.stringify({ limit: 25 }),
                        },
                      },
                      {
                        index: 5,
                        id: "call_sessions_history_owned",
                        type: "function",
                        function: {
                          name: "sessions_history",
                          arguments: JSON.stringify({
                            sessionKey: sessionHistoryTargets.permitted,
                          }),
                        },
                      },
                      {
                        index: 6,
                        id: "call_sessions_history_foreign",
                        type: "function",
                        function: {
                          name: "sessions_history",
                          arguments: JSON.stringify({
                            sessionKey: sessionHistoryTargets.foreign,
                          }),
                        },
                      },
                      {
                        index: 7,
                        id: "callsessionssearch",
                        type: "function",
                        function: {
                          name: "sessions_search",
                          arguments: JSON.stringify({ query: "transcript marker" }),
                        },
                      },
                    ],
                  },
                  null,
                ],
                [{}, "tool_calls"],
              ]
            : (cleanupTurn ||
                  finalWidgetTurn ||
                  routedTravelTurn ||
                  bodyText.includes(toolFailurePrompt)) &&
                !hasToolResponse
              ? [
                  ...(closingWidgetTurn
                    ? [[{ role: "assistant", content: "Rebuilding the dashboard here." }, null]]
                    : []),
                  [
                    {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_widget_cleanup",
                          type: "function",
                          function: { name: "show_widget", arguments: widgetArguments },
                        },
                      ],
                    },
                    null,
                  ],
                  [{}, "tool_calls"],
                ]
              : sessionListTurn && !hasToolResponse && sessionHistoryTargets
                ? [
                    [
                      {
                        role: "assistant",
                        tool_calls: [
                          {
                            index: 0,
                            id: "call_sessions_list",
                            type: "function",
                            function: {
                              name: "sessions_list",
                              arguments: JSON.stringify({ limit: 25 }),
                            },
                          },
                          {
                            index: 1,
                            id: "call_sessions_history_owned",
                            type: "function",
                            function: {
                              name: "sessions_history",
                              arguments: JSON.stringify({
                                sessionKey: sessionHistoryTargets.permitted,
                              }),
                            },
                          },
                          {
                            index: 2,
                            id: "call_sessions_history_foreign",
                            type: "function",
                            function: {
                              name: "sessions_history",
                              arguments: JSON.stringify({
                                sessionKey: sessionHistoryTargets.foreign,
                              }),
                            },
                          },
                          {
                            index: 3,
                            id: "callsessionssearch",
                            type: "function",
                            function: {
                              name: "sessions_search",
                              arguments: JSON.stringify({ query: "transcript marker" }),
                            },
                          },
                        ],
                      },
                      null,
                    ],
                    [{}, "tool_calls"],
                  ]
                : researchTurn && !hasToolResponse
                  ? [
                      [
                        {
                          role: "assistant",
                          tool_calls: [
                            {
                              index: 0,
                              id: "call_fetch_research",
                              type: "function",
                              function: {
                                name: "web_fetch",
                                arguments: JSON.stringify({ url: sourceUrl }),
                              },
                            },
                          ],
                        },
                        null,
                      ],
                      [{}, "tool_calls"],
                    ]
                  : !researchTurn && seen.length === 1
                    ? [
                        [{ role: "assistant", reasoning_content: "Check the source. " }, null],
                        [{ reasoning_content: "Prepare the widget." }, null],
                        [
                          {
                            role: "assistant",
                            tool_calls: [
                              {
                                index: 0,
                                id: "call_widget_1",
                                type: "function",
                                function: { name: "show_widget", arguments: widgetArguments },
                              },
                              {
                                index: 1,
                                id: "call_fetch_1",
                                type: "function",
                                function: {
                                  name: "web_fetch",
                                  arguments: JSON.stringify({ url: sourceUrl }),
                                },
                              },
                            ],
                          },
                          null,
                        ],
                        [{}, "tool_calls"],
                      ]
                    : [
                        ...(routedTravelTurn && hasToolResponse ? [[routePreview, null]] : []),
                        [
                          {
                            role: "assistant",
                            content:
                              automationChatTurn && hasToolResponse
                                ? "Proposed only; nothing was saved."
                                : routedTravelTurn
                                  ? " Take the tram."
                                  : "Committed synthetic answer.",
                          },
                          null,
                        ],
                        [{}, "stop"],
                      ];
      for (const [delta, finish_reason] of setupFrames ?? frames) {
        response.write(
          `data: ${JSON.stringify({
            id: "synthetic",
            object: "chat.completion.chunk",
            created: 1,
            model: "synthetic",
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
        if (delta === routePreview) {
          // Hold the remaining answer until the HTTP client receives Travel's first words.
          await routedChildRelease.promise;
        }
      }
      response.write(
        `data: ${JSON.stringify({
          id: "synthetic",
          object: "chat.completion.chunk",
          created: 1,
          model: "synthetic",
          choices: [],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    })().catch(() => response.destroy());
  });
  const providerOrigin = await listen(provider);
  t.after(() => close(provider));
  const origin = "https://family.example";
  const expiresAt = Date.now() + canonicalTurnsTimeoutMs;
  const serviceConfig = protectedOpenClawConfig(
    stateDir,
    fileURLToPath(new URL("../..", import.meta.url)),
  );
  const encryption = createStorageValueEncryption(randomBytes(32));
  t.after(() => encryption.dispose());
  const protectedConfig: OpenClawConfig = {
    ...serviceConfig,
    agents: {
      ...serviceConfig.agents,
      defaults: {
        ...serviceConfig.agents?.defaults,
        models: { "openai/gpt-5.6-luna": { params: { transport: "sse" } } },
      },
      entries: { protected: { workspace: workspaceDir, agentDir } },
    },
    models: {
      mode: "replace" as const,
      providers: {
        // Conflicting ambient tenant config; bound relay credentials must ignore it.
        "github-copilot": {
          baseUrl: `https://copilot-api.${hostTenant}`,
          params: { githubDomain: hostTenant },
          models: [],
        },
        sparky: {
          baseUrl: `${providerOrigin}/v1`,
          api: "openai-completions",
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: "synthetic",
              name: "Synthetic",
              reasoning: true,
              compat: { supportsReasoningEffort: true },
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_000,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
  };
  const { publishConfiguredModelRuntimeSnapshots } =
    await import("../../src/gateway/server-startup-model-runtime.js");
  const identityFor =
    (subject: string, session: string): ProtectedIdentityVerifier =>
    async () => ({
      issuer: "https://synthetic.example",
      subject,
      kind: "human",
      expiresAt,
      sessionId: createHash("sha256").update(session).digest("hex"),
      assertCurrent() {},
      async revalidate() {},
    });
  const options = {
    origin,
    accessIssuer: "https://synthetic.example",
    ownerSubject: primarySubject,
    stateDir,
    usersRoot: await root(usersDir),
    encryption,
    ...(serverAccountScenario ? { providerRelay: createProviderRelay() } : {}),
    agentExtensions: [travelFixtureAgent, protectedResearchAgent, protectedCleanupAgent],
    maxChatsPerUser:
      scenario === "turn-concurrency"
        ? concurrentProviderCount + 3
        : scenario === "server-account-veto"
          ? 8
          : serverAccountScenario
            ? 6
            : 3,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 16_000_000, userBytes: 8_000_000, freeFloorBytes: 1 },
    directory: {
      issuer: "https://synthetic.example",
      allowedSubjects: [primarySubject, ...(serverAccountScenario ? [otherSubject] : [])],
    },
    verifyIdentity: serverAccountScenario
      ? (request: Request) =>
          identityFor(
            request.headers.get("x-synthetic-member") === "synthetic-other"
              ? otherSubject
              : (request.headers.get("x-synthetic-member") ?? primarySubject),
            request.headers.get("x-synthetic-client") ?? "synthetic-session",
          )(request)
      : identityFor("synthetic-sparky", "synthetic-session"),
    turns: createCanonicalProtectedTurns({
      config: protectedConfig,
      workspaceDir,
      agentDir,
      models: [
        withThinking(
          { provider: "sparky", id: "synthetic", label: "Synthetic" },
          { provider: "sparky", id: "synthetic", reasoning: true },
        ),
        { provider: "github-copilot", id: "gpt-5.3-codex", label: "Copilot" },
        { provider: "openai", id: "gpt-5.6-luna", label: "OpenAI" },
        withThinking(
          { provider: "anthropic", id: "claude-sonnet-4-6", label: "Anthropic" },
          {
            provider: "anthropic",
            id: "claude-sonnet-4-6",
            api: "anthropic-messages",
            reasoning: true,
          },
        ),
      ],
      resolveSparkyKey: async () => "synthetic-request-only-key",
      ...(scenario === "automation-setup-tools" || scenario === "server-accounts"
        ? {
            bindTravel: (await import("./travel-tools.js")).createProtectedTravelTools(stateDir),
          }
        : {}),
    }),
  };
  const generatedFileName = `artifact-${randomUUID()}-overview.html`;
  const generatedFileHtml = "<p>Private generated artifact content.</p>";
  const runWithGeneratedArtifact = options.turns.run.bind(options.turns);
  options.turns.run = async (turn) => {
    try {
      await runWithGeneratedArtifact(turn);
    } finally {
      if (scenario === "detached-specialist" && turn.input.text === routePrompt) {
        offlineSettled.resolve();
      }
    }
    if (turn.input.text === "Reply briefly") {
      await turn.files.write(`chats/${turn.id}/artifacts/${generatedFileName}`, generatedFileHtml);
    }
  };
  const sendNotification = t.mock.method(webPushRuntime, "sendNotification", async () => {
    return { statusCode: 201 };
  });
  assert.equal(
    await addProtectedSubject(stateDir, {
      issuer: "https://synthetic.example",
      subject: primarySubject,
    }),
    "added",
  );
  if (serverAccountScenario) {
    assert.equal(
      await addProtectedSubject(stateDir, {
        issuer: "https://synthetic.example",
        subject: otherSubject,
      }),
      "added",
    );
  }
  const open = async () => {
    await publishConfiguredModelRuntimeSnapshots({ cfg: protectedConfig, workspaceDir });
    if (scenario === "detached-specialist") {
      const { createProtectedSharedTurnRuntime } = await import("./turn-runtime.js");
      await createProtectedSharedTurnRuntime({ config: protectedConfig, agentDir, workspaceDir }, [
        { provider: "sparky" },
      ]).warm("protected");
    }
    const app = createProtectedHttp(options);
    const server = createProtectedServer(origin, app.fetch);
    server.on("request", (incoming, outgoing) => {
      if (incoming.headers["x-proof-disconnect"] === "yes") {
        outgoing.once("close", () => offlineDisconnected.resolve());
      }
      if (incoming.headers["x-proof-disconnect"] === "failure") {
        outgoing.once("close", () => failedOfflineDisconnected.resolve());
      }
    });
    const url = await listen(server);
    let shutdownPromise: Promise<void> | undefined;
    const shutdown = () => (shutdownPromise ??= closeProtectedServer(server, app, stateDir));
    opened.push(shutdown);
    const call = (route: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", headers.get("origin") ?? origin);
      headers.set("content-type", headers.get("content-type") ?? "application/json");
      return fetch(`${url}/api/protected/v1${route}`, { ...init, headers });
    };
    return { call, shutdown, app };
  };
  const { call, shutdown, app } = await open();
  const me = await call("/me");
  assert.equal(me.status, 200, await me.clone().text());
  const meBody = await me.json();
  const { user, models: fixedModels } = meBody;
  if (scenario === "automation-setup-tools") {
    const headers = {
      "x-grogu-profile": user.id,
      "x-alcove-capabilities":
        "automations-chat-v1, automations-authoring-v1, automation-conversations-v1",
    };
    const created = await call("/automations/authoring", { method: "POST", headers });
    assert.equal(created.status, 201, await created.clone().text());
    const { chat: setup } = await created.json();
    const ordinary = await call("/chats", { method: "POST", headers, body: "{}" });
    assert.equal(ordinary.status, 200, await ordinary.clone().text());
    const { chat } = await ordinary.json();
    const send = async (
      id: string,
      text: string,
      authoring?: ProtectedAuthoringTurnRequest["authoring"],
    ) => {
      const from = seen.length;
      const result = await call(`/chats/${id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ provider: "sparky", text, ...(authoring ? { authoring } : {}) }),
      });
      const stream = await result.text();
      assert.equal(result.status, 200, stream);
      assert.match(stream, /"type":"done"/u);
      const requests = seen.slice(from);
      const tools = requests[0]?.body.tools?.map((tool) => tool.function.name) ?? [];
      return { requests, tools, stream };
    };
    const ordinaryTurn = await send(chat.id, "Answer in my ordinary chat.");
    assert.ok(ordinaryTurn.tools.includes("research_topics"));
    assert.ok(ordinaryTurn.tools.includes("automations_start"));
    assert.ok(ordinaryTurn.tools.includes("travel_awards"));
    assert.match(ordinaryTurn.stream, /"label":"Seats\.aero · Discover tools"/u);
    const savedChat = await call(`/chats/${chat.id}`, { headers });
    assert.equal(savedChat.status, 200);
    assert.match(await savedChat.text(), /"label":"Seats\.aero · Discover tools"/u);
    assert.match(
      JSON.stringify(ordinaryTurn.requests.at(-1)?.body.messages),
      /The Seats\.aero Pro connection is unavailable/u,
    );
    assert.ok(!ordinaryTurn.tools.includes("automation_draft_read"));
    assert.ok(!ordinaryTurn.tools.includes("automation_complete"));

    const result = await send(setup.id, "Inspect my current setup draft.", {
      draftRevision: "1",
      draft: {
        name: "Synthetic setup draft",
        instructions: "Summarize public project updates.",
        whenToNotify: "Only when there is a meaningful update.",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    });
    assert.ok(result.tools.includes("sessions_history"));
    assert.ok(result.tools.includes("research_topics"));
    assert.ok(result.tools.includes("automations_propose_patch"));
    assert.ok(!result.tools.includes("automations_start"));
    assert.ok(!result.tools.includes("automation_complete"));
    assert.ok(!result.tools.includes("travel_awards"));
    assert.match(
      JSON.stringify(result.requests[0]?.body.messages),
      /Seats\.aero is not available while editing a draft/u,
    );
    const toolResults = (result.requests.at(-1)?.body.messages ?? []).flatMap((message) => {
      if (!isRecord(message) || message.role !== "tool" || typeof message.content !== "string") {
        return [];
      }
      const receipt: unknown = JSON.parse(message.content);
      assert.ok(isRecord(receipt) && receipt.status === "ok" && receipt.writeApplied === false);
      return [receipt];
    });
    assert.equal(toolResults.length, 2);
    assert.ok(
      toolResults.some(({ draft }) => isRecord(draft) && draft.name === "Synthetic setup draft"),
    );
    assert.ok(toolResults.some(({ total }) => total === 0));
    await shutdown();
    fixtureCompleted = true;
    return;
  }
  if (serverAccountScenario) {
    const capabilities =
      "model-accounts-server-v1, model-account-delegation-v1, automations-models-v1, automation-runs-v1, automation-results-v1";
    const headers = { "x-grogu-profile": user.id, "x-alcove-capabilities": capabilities };
    const memberCall = (route: string, init?: RequestInit) =>
      call(route, {
        ...init,
        signal: init?.signal ?? t.signal,
        headers: { ...headers, ...init?.headers },
      });
    process.stderr.write("Server-account fixture: connecting the member's server account.\n");
    assert.equal(
      (
        await memberCall("/model-accounts/github-copilot/connect", {
          method: "POST",
          body: "{}",
        })
      ).status,
      400,
      "server storage requires explicit consent",
    );
    const connected = await memberCall("/model-accounts/github-copilot/connect", {
      method: "POST",
      body: JSON.stringify({ storage: "server", consent: true, allowUse: true }),
    });
    assert.equal(connected.status, 200, await connected.clone().text());
    const challenge = await connected.json();
    assert.equal(
      (
        await memberCall(`/providers/github-copilot/connect/${challenge.id}/poll`, {
          method: "POST",
        })
      ).status,
      404,
      "device polling cannot expose a server-flow credential",
    );
    await githubExchange.promise;
    const account = await (
      await memberCall(`/model-accounts/github-copilot/connect/${challenge.id}`)
    ).json();
    assert.equal(account.status, "authorized", JSON.stringify(account));
    assert.equal(JSON.stringify(account).includes(rawGithubToken), false);
    const otherHeaders = {
      "x-synthetic-member": "synthetic-other",
      "x-synthetic-client": "other-session",
      "x-alcove-capabilities": capabilities,
    };
    const otherMe = await (await call("/me", { headers: otherHeaders })).json();
    const otherAccounts = await (
      await call("/model-accounts", {
        headers: { ...otherHeaders, "x-grogu-profile": otherMe.user.id },
      })
    ).json();
    assert.deepEqual(otherAccounts.accounts, [
      {
        provider: "github-copilot",
        storage: "server",
        connected: false,
        permitted: false,
        status: "not-connected",
      },
    ]);
    const storedFiles = await storedFilePaths(stateDir);
    for (const filename of storedFiles) {
      assert.equal(
        (await readFile(filename)).includes(Buffer.from(rawGithubToken)),
        false,
        "server credentials remain encrypted at rest",
      );
    }
    const waitForRun = async (
      automationId: string,
      status: "succeeded" | "failed",
      caller = memberCall,
    ) => {
      for await (const event of watch(stateDir, { recursive: true, signal: t.signal })) {
        void event;
        const response = await caller(`/automations/${automationId}/run-history`);
        assert.equal(response.status, 200, await response.clone().text());
        const runs = (await response.json()).runs;
        const run = runs.find((item: { status: string }) =>
          ["succeeded", "failed", "interrupted", "skipped"].includes(item.status),
        );
        if (run) {
          assert.equal(
            run.status,
            status,
            JSON.stringify({ status: run.status, errorCode: run.errorCode }),
          );
          return run;
        }
      }
      throw new Error("Automation writer stopped before the expected terminal state.");
    };
    const draft = {
      name: "Server account fallback",
      instructions: fallbackPrompt,
      whenToNotify: "After each briefing.",
      agentId: "grogu",
      model: { provider: "github-copilot", id: accountModel },
      fallbackModel: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 60_000 },
    };
    await app.startAutomations(() => {});
    const { chat } = await (await memberCall("/chats", { method: "POST", body: "{}" })).json();
    if (scenario === "server-account-delegation") {
      const recipientCall = (route: string, init?: RequestInit) =>
        call(route, {
          ...init,
          signal: init?.signal ?? t.signal,
          headers: { ...otherHeaders, "x-grogu-profile": otherMe.user.id, ...init?.headers },
        });
      const directory = await (await memberCall("/people")).json();
      assert.ok(
        directory.people.some((person: { id: string }) => person.id === otherMe.user.id),
        "grant recipients come from the existing admitted-member directory",
      );
      const grantResponse = await memberCall("/model-accounts/grants", {
        method: "POST",
        body: JSON.stringify({
          recipientPersonId: otherMe.user.id,
          provider: "github-copilot",
          modelId: accountModel,
        }),
      });
      assert.equal(grantResponse.status, 200, await grantResponse.clone().text());
      const { grant } = await grantResponse.json();
      assert.equal(grant.grantor.personId, user.id);
      assert.equal(grant.recipient.personId, otherMe.user.id);
      assert.equal(JSON.stringify(grant).includes(rawGithubToken), false);
      const recipientGrants = await (await recipientCall("/model-accounts/grants")).json();
      assert.deepEqual(recipientGrants.grants, [grant]);
      const defaultsHeaders = {
        "x-alcove-capabilities": `${capabilities}, ${PROTECTED_MODEL_DEFAULTS_CAPABILITY}`,
      };
      const defaults = async (caller: typeof memberCall, value?: unknown, client?: string) =>
        caller("/account/model-defaults", {
          ...(value === undefined ? {} : { method: "PUT", body: JSON.stringify(value) }),
          headers: { ...defaultsHeaders, ...(client ? { "x-synthetic-client": client } : {}) },
        });
      assert.equal((await memberCall("/account/model-defaults")).status, 404);
      assert.equal(
        (await (await memberCall("/me", { headers: defaultsHeaders })).json()).capabilities
          .modelDefaults,
        true,
      );
      assert.deepEqual(await (await defaults(memberCall)).json(), { chat: null, automation: null });
      for (const invalidPatch of [{}, { chat: { provider: "openai" } }, { other: null }]) {
        assert.equal((await defaults(memberCall, invalidPatch)).status, 400);
      }
      const chatDefault = { provider: "openai", id: "gpt-6-luna", thinking: "medium" };
      const automationCatalog = await (
        await memberCall("/automations/catalog", { headers: defaultsHeaders })
      ).json();
      const catalogModel = automationCatalog.models.find(
        (model: { provider: string; id: string; accountGrantId?: string }) =>
          model.provider === "github-copilot" && model.id === accountModel && !model.accountGrantId,
      );
      assert.ok(catalogModel, JSON.stringify(automationCatalog.models));
      const automationThinking: string | undefined = catalogModel.thinking?.levels.at(-1);
      const automationDefault = {
        provider: "github-copilot",
        id: accountModel,
        ...(automationThinking ? { thinking: automationThinking } : {}),
      };
      if (!automationThinking) {
        const unsupported = await defaults(memberCall, {
          automation: { ...automationDefault, thinking: "medium" },
        });
        assert.equal(unsupported.status, 409, "a reasoning level the model lacks is refused");
      }
      const savedDefaults = await defaults(memberCall, {
        chat: chatDefault,
        automation: automationDefault,
      });
      assert.equal(savedDefaults.status, 200, await savedDefaults.clone().text());
      assert.deepEqual(await savedDefaults.json(), {
        chat: chatDefault,
        automation: automationDefault,
      });
      assert.deepEqual(
        await (await defaults(memberCall, undefined, "model-defaults-second-device")).json(),
        { chat: chatDefault, automation: automationDefault },
        "a second device reads the same member defaults",
      );
      assert.deepEqual(await (await defaults(recipientCall)).json(), {
        chat: null,
        automation: null,
      });
      const unavailableDefault = await defaults(memberCall, {
        chat: null,
        automation: { provider: "github-copilot", id: "another-model" },
      });
      assert.equal(unavailableDefault.status, 409);
      assert.equal((await unavailableDefault.json()).error.code, "automation_model_unavailable");
      assert.deepEqual(await (await defaults(memberCall)).json(), {
        chat: chatDefault,
        automation: automationDefault,
      });
      const ungranted = await defaults(recipientCall, { automation: automationDefault });
      assert.equal(ungranted.status, 409, "a grant recipient cannot name the grantor's source");
      const grantedDefault = { ...automationDefault, accountGrantId: grant.id };
      assert.deepEqual(
        await (await defaults(recipientCall, { automation: grantedDefault })).json(),
        { chat: null, automation: grantedDefault },
      );
      assert.deepEqual(await (await defaults(memberCall, { chat: null })).json(), {
        chat: null,
        automation: automationDefault,
      });
      const catalogResponse = await recipientCall("/providers/github-copilot/models", {
        method: "POST",
        body: '{"account":"server"}',
      });
      assert.equal(catalogResponse.status, 200, await catalogResponse.clone().text());
      const catalog = await catalogResponse.json();
      assert.deepEqual(
        catalog.models.map((model: { id: string; accountGrantId: string }) => ({
          id: model.id,
          accountGrantId: model.accountGrantId,
        })),
        [{ id: accountModel, accountGrantId: grant.id }],
      );
      const recipientChatResponse = await recipientCall("/chats", { method: "POST", body: "{}" });
      const recipientChat = (await recipientChatResponse.json()).chat;
      const request = {
        provider: "github-copilot",
        model: accountModel,
        account: "server",
        accountGrantId: grant.id,
        text: "Reply from the delegated second client",
      };
      const rejected = await memberCall(`/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify(request),
      });
      assert.equal(rejected.status, 403, await rejected.clone().text());
      assert.equal((await rejected.json()).error.code, "model_account_grant_unavailable");
      const mismatch = await recipientCall(`/chats/${recipientChat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ ...request, model: "another-model" }),
      });
      assert.equal(mismatch.status, 403, await mismatch.clone().text());
      const reply = await recipientCall(`/chats/${recipientChat.id}/turns`, {
        method: "POST",
        headers: { "x-synthetic-client": "recipient-second-client" },
        body: JSON.stringify(request),
      });
      const trace = await reply.text();
      assert.match(trace, /Canonical Copilot reply/u);
      assert.deepEqual(JSON.parse(trace.trim().split("\n").at(-1)!).answeringModel, {
        provider: "github-copilot",
        id: accountModel,
        accountGrantId: grant.id,
      });
      const history = await recipientCall(`/chats/${recipientChat.id}`);
      assert.equal(history.status, 200);
      assert.deepEqual((await history.json()).chat.messages.at(-1).answeringModel, {
        provider: "github-copilot",
        id: accountModel,
        accountGrantId: grant.id,
      });
      assert.equal(
        (await memberCall(`/chats/${recipientChat.id}`)).status,
        404,
        "supplying a model account does not grant access to the recipient's chat",
      );
      const oldHeaders = {
        "x-alcove-capabilities":
          "model-accounts-server-v1, automations-models-v1, automation-runs-v1",
      };
      const legacy = await (
        await recipientCall(`/chats/${recipientChat.id}`, { headers: oldHeaders })
      ).json();
      assert.deepEqual(legacy.chat.messages.at(-1).answeringModel, {
        provider: "github-copilot",
        id: accountModel,
      });
      const specialistHeaders = {
        "x-alcove-capabilities": `${capabilities}, specialist-stream-v1, specialist-retry-v1`,
      };
      const failDelegatedSpecialist = async () => {
        delegatedSpecialistFails = true;
        const failed = await recipientCall(`/chats/${recipientChat.id}/turns`, {
          method: "POST",
          headers: specialistHeaders,
          body: JSON.stringify({
            ...request,
            text: failedDelegatedSpecialistPrompt,
            mentions: [{ agentId: "travel" }],
          }),
        });
        assert.equal(failed.status, 200, await failed.clone().text());
        assert.doesNotMatch(await failed.text(), /Canonical Copilot reply/u);
        const saved = await (
          await recipientCall(`/chats/${recipientChat.id}`, { headers: specialistHeaders })
        ).json();
        const task = saved.chat.specialistTasks.at(-1);
        assert.equal(task.state, "failed");
        assert.equal(task.account, "server");
        assert.equal(task.accountGrantId, grant.id);
        return task;
      };
      const failedTask = await failDelegatedSpecialist();
      delegatedSpecialistFails = false;
      const retried = await recipientCall(
        `/chats/${recipientChat.id}/tasks/${failedTask.taskId}/retry`,
        {
          method: "POST",
          headers: specialistHeaders,
          body: JSON.stringify({
            attemptId: failedTask.attemptId,
            requestId: randomUUID(),
            account: "server",
            accountGrantId: grant.id,
          }),
        },
      );
      assert.equal(retried.status, 200, await retried.clone().text());
      assert.match(await retried.text(), /Canonical Copilot reply/u);
      const revokedTask = await failDelegatedSpecialist();
      delegatedSpecialistFails = false;
      const createdResponse = await recipientCall("/automations", {
        method: "POST",
        body: JSON.stringify({
          ...draft,
          name: "Delegated fallback",
          instructions: reverseFallbackPrompt,
          model: { provider: "sparky", id: "synthetic" },
          fallbackModel: { provider: "github-copilot", id: accountModel, accountGrantId: grant.id },
        }),
      });
      assert.equal(createdResponse.status, 201, await createdResponse.clone().text());
      const automation = (await createdResponse.json()).automation;
      assert.equal(automation.fallbackModel.accountGrantId, grant.id);
      const oldList = await (await recipientCall("/automations", { headers: oldHeaders })).json();
      assert.equal(
        oldList.automations.some((item: { id: string }) => item.id === automation.id),
        false,
      );
      assert.equal(
        (await recipientCall(`/automations/${automation.id}`, { headers: oldHeaders })).status,
        409,
      );
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const enabled = await recipientCall(`/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: '{"enabled":true}',
      });
      assert.equal(enabled.status, 200, await enabled.clone().text());
      const enabledAutomation = (await enabled.json()).automation;
      const scheduled = waitForRun(automation.id, "succeeded", recipientCall);
      t.mock.timers.tick(60_000);
      const scheduledNow = Date.now();
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ["Date"], now: scheduledNow });
      const run = await scheduled;
      assert.equal(
        (
          await recipientCall(`/automations/${automation.id}`, {
            method: "PATCH",
            headers: { "if-match": enabledAutomation.version },
            body: '{"enabled":false}',
          })
        ).status,
        200,
      );
      t.mock.timers.reset();
      const runChat = await (await recipientCall(`/chats/${run.runChatId}`)).json();
      const answer = runChat.chat.messages.at(-1);
      assert.equal(answer.status, "complete");
      assert.equal(answer.fallbackReason, "rate_limit");
      assert.deepEqual(answer.answeringModel, {
        provider: "github-copilot",
        id: accountModel,
        accountGrantId: grant.id,
      });
      assert.equal(
        runChat.chat.messages.filter((message: { role: string }) => message.role === "assistant")
          .length,
        1,
      );
      const captureDir = process.env.OPENCLAW_MODEL_ACCOUNTS_CAPTURE_DIR;
      if (captureDir) {
        await mkdir(captureDir, { recursive: true, mode: 0o700 });
        const capture = JSON.stringify(
          {
            me: otherMe,
            accounts: otherAccounts,
            grant,
            grantList: recipientGrants,
            modelCatalog: catalog,
            automationCatalog: await (await recipientCall("/automations/catalog")).json(),
            secondClientTrace: trace,
            automation,
            scheduledRun: run,
            runChat,
          },
          null,
          2,
        );
        assert.equal(capture.includes(rawGithubToken), false);
        await writeFile(path.join(captureDir, "model-account-delegation-runtime.json"), capture, {
          mode: 0o600,
        });
      }
      assert.equal(
        (await recipientCall(`/model-accounts/grants/${grant.id}`, { method: "DELETE" })).status,
        404,
      );
      const sourceChatResponse = await recipientCall("/chats", { method: "POST", body: "{}" });
      const sourceChat = (await sourceChatResponse.json()).chat;
      const publicationResponse = await recipientCall(`/chats/${sourceChat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ ...request, text: delegatedPublicationPrompt }),
      });
      const publicationDone = publicationResponse.text();
      await publicationPrepared.promise;
      const mainResponse = await recipientCall("/conversations/main", {
        headers: { "x-alcove-capabilities": `${capabilities}, automation-conversations-v1` },
      });
      assert.equal(mainResponse.status, 200, await mainResponse.clone().text());
      const main = await mainResponse.json();
      const heldReply = await recipientCall(`/chats/${main.chatId}/turns`, {
        method: "POST",
        body: JSON.stringify({ ...request, text: heldDelegatedPrompt }),
      });
      const heldTrace = heldReply.text();
      publicationRelease.resolve();
      const publicationTrace = await publicationDone;
      assert.match(publicationTrace, /Canonical Copilot reply/u);
      assert.ok(
        copilotBodies.some((body) => JSON.stringify(body.input).includes("pending-source-commit")),
        "The native sessions_send tool must stage the deferred publication.",
      );
      await delegatedDispatched.promise;
      assert.equal(
        JSON.stringify(await (await recipientCall(`/chats/${main.chatId}`)).json()).includes(
          delegatedPublicationMessage,
        ),
        false,
        "Busy Main must defer the staged update.",
      );
      const dispatches = copilotBodies.length;
      assert.equal(
        (await memberCall(`/model-accounts/grants/${grant.id}`, { method: "DELETE" })).status,
        204,
      );
      delegatedRelease.resolve();
      const refusedTrace = await heldTrace;
      assert.match(refusedTrace, /model_account_grant_unavailable/u);
      assert.doesNotMatch(refusedTrace, /Canonical Copilot reply/u);
      assert.equal(
        copilotBodies.length,
        dispatches,
        "revocation never replays a dispatched request",
      );
      const recoveredInbox = await recipientCall("/automations/inbox");
      assert.equal(recoveredInbox.status, 200, await recoveredInbox.clone().text());
      assert.equal(
        JSON.stringify(await (await recipientCall(`/chats/${main.chatId}`)).json()).includes(
          delegatedPublicationMessage,
        ),
        true,
        "A reply durably queued before revocation can still be delivered.",
      );
      const revoked = await recipientCall(`/chats/${recipientChat.id}/turns`, {
        method: "POST",
        body: JSON.stringify(request),
      });
      assert.equal(revoked.status, 403, await revoked.clone().text());
      assert.equal((await revoked.json()).error.code, "model_account_grant_unavailable");
      assert.deepEqual((await (await recipientCall("/model-accounts/grants")).json()).grants, []);
      githubExchange = Promise.withResolvers<void>();
      const reconnect = await recipientCall("/model-accounts/github-copilot/connect", {
        method: "POST",
        body: JSON.stringify({ storage: "server", consent: true, allowUse: true }),
      });
      assert.equal(reconnect.status, 200, await reconnect.clone().text());
      const recipientChallenge = await reconnect.json();
      await githubExchange.promise;
      const recipientAccount = await (
        await recipientCall(`/model-accounts/github-copilot/connect/${recipientChallenge.id}`)
      ).json();
      assert.equal(recipientAccount.status, "authorized", JSON.stringify(recipientAccount));
      const beforeRevokedRetry = copilotBodies.length;
      for (const [accountGrantId, status, code] of [
        [grant.id, 403, "model_account_grant_unavailable"],
        [undefined, 409, "model_account_source_changed"],
      ] as const) {
        const retry = await recipientCall(
          `/chats/${recipientChat.id}/tasks/${revokedTask.taskId}/retry`,
          {
            method: "POST",
            headers: specialistHeaders,
            body: JSON.stringify({
              attemptId: revokedTask.attemptId,
              requestId: randomUUID(),
              account: "server",
              accountGrantId,
            }),
          },
        );
        assert.equal(retry.status, status, await retry.clone().text());
        assert.equal((await retry.json()).error.code, code);
      }
      assert.equal(
        copilotBodies.length,
        beforeRevokedRetry,
        "a revoked specialist source never substitutes the recipient's own account",
      );
      const outgoing = await recipientCall("/model-accounts/grants", {
        method: "POST",
        body: JSON.stringify({
          recipientPersonId: user.id,
          provider: "github-copilot",
          modelId: accountModel,
        }),
      });
      assert.equal(outgoing.status, 200, await outgoing.clone().text());
      const restored = await memberCall("/model-accounts/grants", {
        method: "POST",
        body: JSON.stringify({
          recipientPersonId: otherMe.user.id,
          provider: "github-copilot",
          modelId: accountModel,
        }),
      });
      assert.equal(restored.status, 200, await restored.clone().text());
      const restoredGrant = (await restored.json()).grant;
      assert.notEqual(restoredGrant.id, grant.id);
      const sources = await (
        await recipientCall("/providers/github-copilot/models", {
          method: "POST",
          body: '{"account":"server"}',
        })
      ).json();
      assert.equal(
        sources.models.filter((model: { id: string }) => model.id === accountModel).length,
        2,
      );
      assert.ok(
        sources.models.some(
          (model: { id: string; accountGrantId?: string }) =>
            model.id === accountModel && !model.accountGrantId,
        ),
      );
      assert.ok(
        sources.models.some(
          (model: { accountGrantId?: string }) => model.accountGrantId === restoredGrant.id,
        ),
      );
      const people = (await (await memberCall("/admin/people")).json()).people;
      const admittedRecipient = people.find(
        (person: { subject?: string }) => person.subject === otherSubject,
      );
      assert.ok(admittedRecipient);
      const removed = await memberCall(`/admin/people/${admittedRecipient.id}/remove`, {
        method: "POST",
      });
      assert.equal(removed.status, 200, await removed.clone().text());
      assert.deepEqual(
        (await (await memberCall("/model-accounts/grants")).json()).grants,
        [],
        "member removal deletes incoming and outgoing grants",
      );
      fixtureCompleted = true;
      await shutdown();
      return;
    }
    if (scenario === "server-accounts") {
      process.stderr.write("Server-account fixture: second-client catalog and send.\n");
      const catalogResponse = await memberCall("/providers/github-copilot/models", {
        method: "POST",
        body: '{"account":"server"}',
        headers: { "x-synthetic-client": "second" },
      });
      assert.equal(catalogResponse.status, 200, await catalogResponse.clone().text());
      const catalog = await catalogResponse.json();
      const secondTurn = await memberCall(`/chats/${chat.id}/turns`, {
        method: "POST",
        headers: { "x-synthetic-client": "second" },
        body: JSON.stringify({
          provider: "github-copilot",
          model: accountModel,
          account: "server",
          text: "Reply from the second client",
        }),
      });
      const trace = await secondTurn.text();
      assert.match(trace, /"type":"done"/u);
      assert.match(trace, /Canonical Copilot reply/u);
      assert.deepEqual(JSON.parse(trace.trim().split("\n").at(-1)!).answeringModel, {
        provider: "github-copilot",
        id: accountModel,
      });
      const created = await memberCall("/automations", {
        method: "POST",
        body: JSON.stringify(draft),
      });
      assert.equal(created.status, 201, await created.clone().text());
      const automation = (await created.json()).automation;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const enabled = await memberCall(`/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: '{"enabled":true}',
      });
      assert.equal(enabled.status, 200, await enabled.clone().text());
      const enabledAutomation = (await enabled.json()).automation;
      process.stderr.write(
        "Server-account fixture: scheduled wake with real provider/broker timers.\n",
      );
      const scheduledRequestStart = seen.length;
      const scheduled = waitForRun(automation.id, "succeeded");
      t.mock.timers.tick(60_000);
      const scheduledNow = Date.now();
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ["Date"], now: scheduledNow });
      const run = await scheduled;
      assert.ok(
        seen
          .slice(scheduledRequestStart)
          .some(({ body }) =>
            body.tools?.some(({ function: tool }) => tool.name === "travel_awards"),
          ),
        "the admitted scheduled run can discover Seats.aero through its embedded route",
      );
      assert.equal(
        (
          await memberCall(`/automations/${automation.id}`, {
            method: "PATCH",
            headers: { "if-match": enabledAutomation.version },
            body: '{"enabled":false}',
          })
        ).status,
        200,
      );
      t.mock.timers.reset();
      process.stderr.write("Server-account fixture: transcript attribution and replay vetoes.\n");
      assert.equal(run.trigger, "scheduled");
      const runChatResponse = await memberCall(`/chats/${run.runChatId}`);
      const runChat = await runChatResponse.json();
      assert.equal(
        runChat.chat.messages.filter((message: { role: string }) => message.role === "user").length,
        1,
      );
      const answer = runChat.chat.messages.at(-1);
      assert.deepEqual(answer.answeringModel, { provider: "sparky", id: "synthetic" });
      assert.equal(answer.fallbackReason, "rate_limit");
      assert.equal(answer.status, "complete");
      assert.equal(
        runChat.chat.messages.some((message: { status: string }) => message.status === "failed"),
        false,
      );
      assert.equal(
        runChat.chat.messages.filter((message: { role: string }) => message.role === "assistant")
          .length,
        1,
        "the discarded primary does not create a second terminal reply",
      );
      const inference = providerRequests.filter((request) =>
        request.endpoint.endsWith("/responses"),
      );
      assert.ok(inference.length >= 2);
      assert.ok(inference.every((request) => request.authorization === `Bearer ${rawGithubToken}`));
      assert.ok(seen.every((request) => request.auth === "Bearer synthetic-request-only-key"));
      const captureDir = process.env.OPENCLAW_MODEL_ACCOUNTS_CAPTURE_DIR;
      if (captureDir) {
        await mkdir(captureDir, { recursive: true, mode: 0o700 });
        await writeFile(
          path.join(captureDir, "model-accounts-runtime.json"),
          JSON.stringify(
            {
              me: await (await memberCall("/me")).json(),
              accounts: account,
              modelCatalog: catalog,
              automationCatalog: await (await memberCall("/automations/catalog")).json(),
              automation,
              scheduledRun: run,
              runChat,
              secondClientTrace: trace,
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
      }
      fixtureCompleted = true;
      await shutdown();
      return;
    }
    if (scenario === "server-account-veto") {
      for (const prompt of [toolFailurePrompt, outputFailurePrompt]) {
        process.stderr.write(`Server-account veto fixture: ${prompt}.\n`);
        const response = await memberCall("/automations", {
          method: "POST",
          body: JSON.stringify({
            ...draft,
            instructions: prompt,
            model: { provider: "sparky", id: "synthetic" },
            fallbackModel: { provider: "github-copilot", id: accountModel },
          }),
        });
        assert.equal(response.status, 201, await response.clone().text());
        const definition = (await response.json()).automation;
        const failed = waitForRun(definition.id, "failed");
        const before = copilotBodies.length;
        assert.equal(
          (await memberCall(`/automations/${definition.id}/run`, { method: "POST" })).status,
          202,
        );
        await failed;
        assert.equal(
          copilotBodies.length,
          before,
          "tools and visible output forbid another model attempt",
        );
      }
      const widgetFallbackResponse = await memberCall("/automations", {
        method: "POST",
        body: JSON.stringify({
          ...draft,
          instructions: `${fallbackPrompt}\nFinish this answer with only a widget.`,
        }),
      });
      assert.equal(widgetFallbackResponse.status, 201, await widgetFallbackResponse.clone().text());
      const widgetFallback = (await widgetFallbackResponse.json()).automation;
      const widgetFinished = waitForRun(widgetFallback.id, "succeeded");
      assert.equal(
        (await memberCall(`/automations/${widgetFallback.id}/run`, { method: "POST" })).status,
        202,
      );
      const widgetRun = await widgetFinished;
      const widgetChat = await (await memberCall(`/chats/${widgetRun.runChatId}`)).json();
      const widgetAnswer = widgetChat.chat.messages.at(-1);
      assert.equal(widgetAnswer.status, "complete");
      assert.equal(widgetAnswer.widgets.length, 1);
      assert.equal(widgetAnswer.fallbackReason, "rate_limit");
      assert.deepEqual(widgetAnswer.answeringModel, { provider: "sparky", id: "synthetic" });
      const beforeNoFallback = seen.length;
      const unavailable = await memberCall(`/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({
          provider: "github-copilot",
          model: accountModel,
          account: "server",
          text: noFallbackPrompt,
        }),
      });
      assert.doesNotMatch(await unavailable.text(), /"type":"done"/u);
      assert.equal(
        seen.length,
        beforeNoFallback,
        "unconfigured requests never substitute another model",
      );
      const fallbackCatalog = await (
        await memberCall("/providers/github-copilot/models", {
          method: "POST",
          body: '{"account":"server"}',
        })
      ).json();
      assert.equal(
        fallbackCatalog.models.find((item: { id: string }) => item.id === accountModel).thinking
          .default,
        "off",
        "this account catalog defaults unsupported medium reasoning to off",
      );
      const reverse = await memberCall("/automations", {
        method: "POST",
        body: JSON.stringify({
          ...draft,
          instructions: reverseFallbackPrompt,
          model: { provider: "sparky", id: "synthetic" },
          thinking: "medium",
          fallbackModel: { provider: "github-copilot", id: accountModel },
        }),
      });
      assert.equal(reverse.status, 201, await reverse.clone().text());
      const reverseDefinition = (await reverse.json()).automation;
      const reverseFinished = waitForRun(reverseDefinition.id, "succeeded");
      const beforeReverse = copilotBodies.length;
      assert.equal(
        (await memberCall(`/automations/${reverseDefinition.id}/run`, { method: "POST" })).status,
        202,
      );
      const reverseRun = await reverseFinished;
      const reverseChat = await (await memberCall(`/chats/${reverseRun.runChatId}`)).json();
      assert.deepEqual(reverseChat.chat.messages.at(-1).answeringModel, {
        provider: "github-copilot",
        id: accountModel,
      });
      assert.equal(reverseChat.chat.messages.at(-1).fallbackReason, "rate_limit");
      assert.ok(copilotBodies.length > beforeReverse);
      assert.ok(
        copilotBodies.slice(beforeReverse).every((body) => body.reasoning === undefined),
        "fallback uses its own supported default, not the primary's medium effort",
      );
      const settingsHeaders = {
        "x-alcove-capabilities": `${capabilities}, automations-model-settings-v1, model-context-v1`,
      };
      const settingsCatalog = await (
        await memberCall("/automations/catalog", { headers: settingsHeaders })
      ).json();
      assert.equal(settingsCatalog.capabilities.automations.modelSettings, true);
      assert.deepEqual(
        settingsCatalog.models.find((model: ProtectedModel) => model.id === accountModel)
          .contextSizes,
        { options: [200_000, 1_000_000], default: 200_000, longContextSurcharge: true },
      );
      const legacyCatalog = await (await memberCall("/automations/catalog")).json();
      assert.equal(legacyCatalog.capabilities.automations.modelSettings, undefined);
      assert.equal(
        legacyCatalog.models.find((model: ProtectedModel) => model.id === accountModel)
          .contextSizes,
        undefined,
      );
      const primarySettings = {
        ...draft,
        instructions: throttledChatPrompt,
        fallbackModel: undefined,
        contextSize: 200_000,
      };
      const primary = await memberCall("/automations", {
        method: "POST",
        headers: settingsHeaders,
        body: JSON.stringify(primarySettings),
      });
      assert.equal(primary.status, 201, await primary.clone().text());
      const primaryDefinition = (await primary.json()).automation;
      assert.equal(primaryDefinition.contextSize, 200_000);
      const primaryFinished = waitForRun(primaryDefinition.id, "succeeded");
      assert.equal(
        (await memberCall(`/automations/${primaryDefinition.id}/run`, { method: "POST" })).status,
        202,
      );
      const primaryRun = await primaryFinished;
      const primaryChat = await (
        await memberCall(`/chats/${primaryRun.runChatId}`, { headers: settingsHeaders })
      ).json();
      assert.equal(primaryChat.usage?.contextSize, 200_000);
      assert.equal(
        throttleAttempts,
        2,
        "the rejected inference was retried without restarting the turn",
      );
      const cleared = await memberCall(`/automations/${primaryDefinition.id}`, {
        method: "PATCH",
        headers: { ...settingsHeaders, "if-match": primaryDefinition.version },
        body: '{"contextSize":null}',
      });
      assert.equal(cleared.status, 200, await cleared.clone().text());
      assert.equal((await cleared.json()).automation.contextSize, undefined);

      const explicitFallback = {
        ...draft,
        instructions: outageFallbackPrompt,
        model: { provider: "sparky", id: "synthetic" },
        fallbackModel: { ...draft.model, thinking: "high", contextSize: 1_000_000 },
      };
      const invalid = await memberCall("/automations/drafts/validate", {
        method: "POST",
        headers: settingsHeaders,
        body: JSON.stringify({
          ...explicitFallback,
          contextSize: 200_000,
          fallbackModel: { ...explicitFallback.fallbackModel, thinking: "medium", contextSize: 42 },
        }),
      });
      assert.deepEqual(
        (await invalid.json()).errors.map(({ field }: { field: string }) => field),
        ["contextSize", "fallbackModel.thinking", "fallbackModel.contextSize"],
      );
      const configured = await memberCall("/automations", {
        method: "POST",
        headers: settingsHeaders,
        body: JSON.stringify(explicitFallback),
      });
      assert.equal(configured.status, 201, await configured.clone().text());
      const configuredDefinition = (await configured.json()).automation;
      assert.deepEqual(configuredDefinition.fallbackModel, explicitFallback.fallbackModel);
      const legacy = await (await memberCall(`/automations/${configuredDefinition.id}`)).json();
      assert.deepEqual(legacy.automation.fallbackModel, draft.model);
      const failovers: DiagnosticFailoverEvent[] = [];
      const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
      setDiagnosticsEnabledForProcess(true);
      t.after(() => setDiagnosticsEnabledForProcess(diagnosticsEnabled));
      t.after(
        onInternalDiagnosticEvent(
          (event) => {
            if (event.type === "model.failover") {
              failovers.push(event);
            }
          },
          { include: ["model.failover"] },
        ),
      );
      const configuredFinished = waitForRun(configuredDefinition.id, "succeeded");
      const beforeConfigured = copilotBodies.length;
      assert.equal(
        (await memberCall(`/automations/${configuredDefinition.id}/run`, { method: "POST" }))
          .status,
        202,
      );
      const configuredRun = await configuredFinished;
      const configuredChat = await (
        await memberCall(`/chats/${configuredRun.runChatId}`, { headers: settingsHeaders })
      ).json();
      assert.equal(configuredChat.usage?.contextSize, 1_000_000);
      assert.equal(copilotBodies.at(beforeConfigured)?.reasoning?.effort, "high");
      await waitForDiagnosticEventsDrained();
      assert.deepEqual(
        failovers.map(({ fromProvider, fromModel, toProvider, toModel, reason }) => [
          fromProvider,
          fromModel,
          toProvider,
          toModel,
          reason,
        ]),
        [["sparky", "synthetic", "github-copilot", accountModel, "server_error"]],
      );
      const exhausted = await memberCall("/automations", {
        method: "POST",
        headers: settingsHeaders,
        body: JSON.stringify({ ...explicitFallback, instructions: exhaustedFallbackPrompt }),
      });
      assert.equal(exhausted.status, 201, await exhausted.clone().text());
      const exhaustedId = (await exhausted.json()).automation.id;
      const exhaustedFinished = waitForRun(exhaustedId, "failed");
      assert.equal(
        (await memberCall(`/automations/${exhaustedId}/run`, { method: "POST" })).status,
        202,
      );
      assert.equal((await exhaustedFinished).errorCode, "provider_busy");
      fixtureCompleted = true;
      await shutdown();
      return;
    }
    const denied = await memberCall("/automations", {
      method: "POST",
      body: JSON.stringify({ ...draft, instructions: authFailurePrompt }),
    });
    assert.equal(denied.status, 201, await denied.clone().text());
    const deniedDefinition = (await denied.json()).automation;
    const deniedFinished = waitForRun(deniedDefinition.id, "failed");
    const beforeDenied = seen.length;
    assert.equal(
      (await memberCall(`/automations/${deniedDefinition.id}/run`, { method: "POST" })).status,
      202,
    );
    await deniedFinished;
    assert.equal(seen.length, beforeDenied, "authorization rejection never selects a fallback");
    const rejectedAccounts = await (await memberCall("/model-accounts")).json();
    assert.equal(rejectedAccounts.accounts[0].status, "reconnect-required");
    const retainedHistory = await memberCall(`/automations/${deniedDefinition.id}/run-history`);
    assert.equal(retainedHistory.status, 200, await retainedHistory.clone().text());
    assert.equal((await retainedHistory.json()).runs[0].status, "failed");
    const unavailableDraft = await memberCall("/automations", {
      method: "POST",
      body: JSON.stringify(draft),
    });
    assert.equal(
      unavailableDraft.status,
      422,
      "expired provider access does not admit another Copilot automation",
    );
    const rejectedCatalog = await memberCall("/providers/github-copilot/models", {
      method: "POST",
      body: '{"account":"server"}',
    });
    assert.equal(rejectedCatalog.status, 401);
    assert.equal((await rejectedCatalog.json()).error.code, "model_account_reconnect_required");
    assert.equal(
      (await memberCall("/model-accounts/github-copilot", { method: "DELETE" })).status,
      204,
    );
    const revoked = await memberCall("/providers/github-copilot/models", {
      method: "POST",
      body: '{"account":"server"}',
    });
    assert.equal(revoked.status, 401);
    assert.equal(
      (await (await memberCall("/model-accounts")).json()).accounts[0].status,
      "not-permitted",
    );
    fixtureCompleted = true;
    await shutdown();
    return;
  }
  if (scenario === "turn-concurrency") {
    const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
    setDiagnosticsEnabledForProcess(true);
    t.after(() => setDiagnosticsEnabledForProcess(diagnosticsEnabled));
    const nextExecutionAdmission = () => {
      const observed = Promise.withResolvers<ReturnType<typeof getCommandLaneSnapshot>>();
      const remove = onInternalDiagnosticEvent(
        (event) => {
          if (event.type === "queue.lane.enqueue" && !event.lane.startsWith("session:")) {
            remove();
            // The queue pumps synchronously after emitting the enqueue event.
            queueMicrotask(() => observed.resolve(getCommandLaneSnapshot(event.lane)));
          }
        },
        { include: ["queue.lane.enqueue"] },
      );
      t.after(remove);
      return observed.promise;
    };
    const headers = { "x-grogu-profile": user.id };
    const createChat = async () => {
      const response = await call("/chats", { method: "POST", headers, body: "{}" });
      assert.equal(response.status, 200);
      const { chat } = await response.json();
      return `/chats/${chat.id}`;
    };
    const [first, second] = [await createChat(), await createChat()];
    const send = (route: string, text: string, modelProvider: "sparky" | "openai" = "sparky") =>
      call(`${route}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text,
          requestId: randomUUID(),
          provider: modelProvider,
          ...(modelProvider === "openai" ? { credential: { accessToken: openaiToken } } : {}),
        }),
      });
    const stop = async (route: string) => {
      const { activeRun } = await (await call(route, { headers })).json();
      assert.ok(activeRun);
      const response = await call(`${route}/runs/${activeRun.id}/stop`, {
        method: "POST",
        headers,
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), { stopped: true });
    };

    try {
      const sparky = await send(first, failedOfflinePrompt);
      assert.equal(sparky.status, 200);
      await failedOfflineProvider.promise;
      const duplicate = await send(first, "Cannot overtake an active turn.");
      assert.equal(duplicate.status, 409);

      const lunaAdmission = nextExecutionAdmission();
      const luna = await send(second, "Reply while Sparky is still stalled.", "openai");
      assert.equal(luna.status, 200);
      const overlap = await lunaAdmission;
      assert.equal(
        overlap.queuedCount,
        0,
        `Luna must not queue behind one stalled Sparky turn: ${JSON.stringify(overlap)}`,
      );
      assert.match(await luna.text(), /Canonical OpenAI reply\./u);

      const backingOff = Promise.withResolvers<void>();
      const scheduleTimeout = globalThis.setTimeout;
      const timer = t.mock.method(
        globalThis,
        "setTimeout",
        (...args: Parameters<typeof setTimeout>) => {
          const scheduled = scheduleTimeout(...args);
          if (args[1] === stopBackoffSeconds * 1_000) {
            backingOff.resolve();
          }
          return scheduled;
        },
      );
      failedOfflineRelease.resolve();
      await backingOff.promise.finally(() => timer.mock.restore());
      const duringBackoff = await send(second, "Reply during Sparky's Retry-After.", "openai");
      assert.equal(duringBackoff.status, 200);
      assert.match(await duringBackoff.text(), /Canonical OpenAI reply\./u);
      assert.equal(rejectedProviderAttempts, 1, "The provider's retry floor stays in force");
      await stop(first);
      assert.match(await sparky.text(), /"code":"interrupted"/u);

      const routes: string[] = [];
      for (let count = 0; count < concurrentProviderCount; count++) {
        routes.push(await createChat());
      }
      const started = performance.now();
      const held = await Promise.all(routes.map((route) => send(route, heldProviderPrompt)));
      assert.deepEqual(
        held.map((response) => response.status),
        Array(concurrentProviderCount).fill(200),
      );
      await allProvidersHeld.promise;
      const allDispatchedMs = Math.round(performance.now() - started);
      const healthyStarted = performance.now();
      const healthy = await send(second, "Reply while many Sparky streams are open.", "openai");
      assert.equal(healthy.status, 200);
      assert.match(await healthy.text(), /Canonical OpenAI reply\./u);
      t.diagnostic(
        `held=${concurrentProviderCount} allDispatchedMs=${allDispatchedMs} healthyCompletedMs=${Math.round(performance.now() - healthyStarted)} rssMiB=${Math.round(process.memoryUsage.rss() / 1024 ** 2)}`,
      );

      await stop(routes[0]!);
      assert.match(await held[0]!.text(), /"code":"interrupted"/u);
      await providerDisconnected.promise;
      const retried = await send(routes[0]!, stoppedRetryPrompt);
      assert.match(await retried.text(), /"type":"done"/u);
      // Shutdown interrupts every still-held stream. Drain all receipts so the
      // fixture cannot leave live requests or active chat claims behind.
      const drained = Promise.all(held.slice(1).map((response) => response.text()));
      await shutdown();
      for (const stream of await drained) {
        assert.match(stream, /"code":"interrupted"/u);
      }
    } finally {
      failedOfflineRelease.resolve();
      await shutdown();
      fixtureCompleted = true;
    }
    return;
  }
  const readTravelPreview = async (response: Response) => {
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let body = "";
    while (!body.slice(0, body.lastIndexOf("\n") + 1).includes(routePreview.content)) {
      const part = await reader.read();
      assert.equal(part.done, false, "child text arrives before the provider finishes");
      body += decoder.decode(part.value, { stream: true });
    }
    assert.match(body, /Travel will help with this\./);
    assert.match(body, /"type":"child-widget"/);
    assert.match(body, /"type":"child-delta".*"text":"First stop: Lisbon\."/);
    assert.doesNotMatch(body, /"type":"(?:child-result|done)"/u);
    return { reader, decoder, body };
  };
  if (scenario === "detached-specialist") {
    await t.test(
      "streams a child preview and saves after disconnect",
      { timeout: 90_000 },
      async (scenarioTest) => {
        scenarioTest.after(() => routedChildRelease.resolve());
        const { chat } = await (await call("/chats", { method: "POST", body: "{}" })).json();
        const route = `/chats/${chat.id}`;
        const headers = {
          "x-grogu-profile": user.id,
          "x-alcove-capabilities": "specialist-stream-v1",
        };
        const response = await call(`${route}/turns`, {
          method: "POST",
          headers: { ...headers, "x-proof-disconnect": "yes" },
          body: JSON.stringify({ provider: "sparky", text: routePrompt }),
        });
        const { reader, body } = await readTravelPreview(response);
        const frames = body
          .slice(0, body.lastIndexOf("\n"))
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line));
        const parent = frames.find((event) => event.type === "start");
        const child = frames.find((event) => event.type === "child-start");
        assert.equal(child?.agentId, "travel");
        try {
          await reader.cancel();
          await offlineDisconnected.promise;
          const pending = await (await call(route, { headers })).json();
          assert.deepEqual(pending.activeRun, { id: parent.runId });
        } finally {
          routedChildRelease.resolve();
        }
        await offlineSettled.promise;
        const saved = await (await call(route, { headers })).json();
        const result = saved.chat.messages.at(-1);
        assert.equal(result.agentId, "travel");
        assert.equal(result.runId, child.runId);
        assert.equal(result.text, `${routePreview.content} Take the tram.`);
        assert.equal(result.status, "complete");
        assert.equal(
          result.widgets[0].id,
          frames.find((event) => event.type === "child-widget").id,
        );
        assert.deepEqual(
          [...new Set(seen.map((request) => request.body.reasoning_effort))],
          ["medium"],
        );
        fixtureCompleted = true;
      },
    );
    return;
  }
  if (scenario === "copilot-specialist") {
    copilotUsage = {
      input_tokens: 81_900,
      input_tokens_details: { cached_tokens: 81_897 },
      output_tokens: 234,
      output_tokens_details: { reasoning_tokens: 130 },
      total_tokens: 82_134,
    };
    const { chat } = await (await call("/chats", { method: "POST", body: "{}" })).json();
    const response = await call(`/chats/${chat.id}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": user.id, "x-alcove-capabilities": "specialist-stream-v1" },
      body: JSON.stringify({
        provider: "github-copilot",
        model: accountModel,
        thinking: "xhigh",
        text: "Plan a short trip.",
        mentions: [{ agentId: "travel" }],
        credential: { accessToken: githubToken },
      }),
    });
    const stream = await response.text();
    assert.match(stream, /"type":"child-result".*"text":"Canonical Copilot reply\."/);
    assert.match(stream, /"type":"done"/);
    assert.deepEqual(
      stream
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "usage"),
      { type: "usage", contextTokens: 81_900, inputTokens: 81_900, outputTokens: 234 },
    );
    // The member named the agent, so the selected agent sends no request of its own.
    assert.deepEqual(
      copilotBodies.map((body) => [body.model, body.reasoning?.effort]),
      [[accountModel, "xhigh"]],
    );
    assert.deepEqual(
      providerRequests
        .filter(
          (request) => request.endpoint === "https://api.business.githubcopilot.com/responses",
        )
        .map((request) => request.authorization),
      [`Bearer ${rawGithubToken}`],
    );
    const saved = await (
      await call(`/chats/${chat.id}`, { headers: { "x-grogu-profile": user.id } })
    ).json();
    assert.deepEqual(saved.usage, {
      contextTokens: 81_900,
      inputTokens: 81_900,
      outputTokens: 234,
      provider: "github-copilot",
      model: accountModel,
    });
    assert.deepEqual(
      saved.chat.messages.map(({ role, text, agentId }: Record<string, unknown>) => [
        role,
        text,
        agentId,
      ]),
      [
        ["user", "Plan a short trip.", undefined],
        ["assistant", "Canonical Copilot reply.", "travel"],
      ],
    );
    // Automation management is not limited to Sparky chats.
    const automationTurn = await call(`/chats/${chat.id}/turns`, {
      method: "POST",
      headers: {
        "x-grogu-profile": user.id,
        "x-alcove-capabilities": "automations-chat-v1, automation-runs-v1",
      },
      body: JSON.stringify({
        provider: "github-copilot",
        model: accountModel,
        text: "Move my automation to 9 AM.",
        credential: { accessToken: githubToken },
      }),
    });
    assert.match(await automationTurn.text(), /"type":"done"/);
    const copilotTools = JSON.stringify(
      copilotBodies.findLast(
        (body) => !JSON.stringify(body.input).includes(CONVERSATION_TITLE_PROMPT),
      )?.tools ?? [],
    );
    assert.match(copilotTools, /"automations_list"/);
    assert.match(copilotTools, /"automations_update"/);
    assert.match(copilotTools, /"automations_run"/);
    fixtureCompleted = true;
    return;
  }
  if (scenario === "final-widgets") {
    for (const withNote of [false, true]) {
      const { chat } = await (await call("/chats", { method: "POST", body: "{}" })).json();
      const route = `/chats/${chat.id}`;
      const post = (text: string) =>
        call(`${route}/turns`, {
          method: "POST",
          body: JSON.stringify({ provider: "sparky", text }),
          headers: { "x-grogu-profile": user.id },
        });
      const beforeRequests = seen.length;
      const stream = await (
        await post(withNote ? closingWidgetPrompt : "Finish this answer with only a widget.")
      ).text();
      const events = stream
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        events
          .filter((event) => ["widget", "delta", "usage", "error", "done"].includes(event.type))
          .map((event) => (event.type === "delta" ? event.text.trim() : event.type)),
        withNote
          ? ["Rebuilding the dashboard here.", "widget", closingNote, "usage", "done"]
          : ["widget", "usage", "done"],
      );
      assert.equal(seen.length - beforeRequests, 1, "a final widget needs no follow-up model call");
      const saved = await (await call(route)).json();
      if (!withNote) {
        assert.equal(saved.chat.title, "Finish this answer with only a widget.");
      }
      assert.deepEqual(
        saved.chat.messages
          .slice(1)
          .map((message: { text: string; status: string; widgets?: unknown[] }) => [
            message.text,
            message.status,
            message.widgets?.length ?? 0,
          ]),
        withNote
          ? [
              ["Rebuilding the dashboard here.", "complete", 1],
              [closingNote, "complete", 0],
            ]
          : [["", "complete", 1]],
      );
      assert.match(await (await post("Continue after the widget.")).text(), /"type":"done"/);
      const history = seen[beforeRequests + 1]?.body.messages;
      assert.ok(history);
      assert.equal(
        history.some(
          (message) =>
            isRecord(message) && message.role === "assistant" && message.content === closingNote,
        ),
        false,
      );
      const current = await (await call(route)).json();
      assert.equal(
        (await call(route, { method: "DELETE", headers: { "if-match": current.chat.version } }))
          .status,
        204,
      );
    }
    fixtureCompleted = true;
    return;
  }
  await t.test("offers provider-backed context sizes only to capable clients", async () => {
    const listing = (capability?: string) =>
      call("/providers/github-copilot/models", {
        method: "POST",
        headers: {
          "x-grogu-profile": user.id,
          ...(capability ? { "x-alcove-capabilities": capability } : {}),
        },
        body: JSON.stringify({ credential: { accessToken: githubToken } }),
      });
    const { models } = await (await listing("model-context-v1")).json();
    assert.deepEqual(models[1].contextSizes, {
      options: [200_000, 1_000_000],
      default: 200_000,
      longContextSurcharge: true,
    });
    assert.equal(models[0].contextSizes, undefined);
    assert.equal((await (await listing()).json()).models[1].contextSizes, undefined);
  });
  await t.test("uses and restores the selected Copilot context budget", async () => {
    // A named chat starts no background title work that could change its version before delete.
    const created = await call("/chats", {
      method: "POST",
      body: JSON.stringify({ title: "Context budget fixture" }),
    });
    const { chat } = await created.json();
    const route = `/chats/${chat.id}`;
    const headers = { "x-grogu-profile": user.id, "x-alcove-capabilities": "model-context-v1" };
    const turn = (contextSize: number, text = "Test selected context") =>
      call(`${route}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          provider: "github-copilot",
          model: "gpt-5.4",
          text,
          thinking: "high",
          contextSize,
          credential: { accessToken: githubToken },
        }),
      });
    const invalid = await turn(300_000);
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).error.code, "context_size_unavailable");
    for (const contextSize of [200_000, 1_000_000]) {
      const response = await turn(contextSize);
      assert.equal(response.status, 200);
      const events = (await response.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(events.at(-1)?.type, "done");
      assert.equal(events.find((event) => event.type === "usage")?.contextSize, contextSize);
      const saved = await (await call(route, { headers })).json();
      assert.equal(saved.usage?.contextSize, contextSize);
      const legacy = await (await call(route)).json();
      assert.equal(legacy.usage?.contextSize, undefined);
    }
    const priorCompaction = protectedConfig.agents?.defaults?.compaction;
    assert.ok(protectedConfig.agents?.defaults);
    protectedConfig.agents.defaults.compaction = {
      mode: "default",
      keepRecentTokens: 1,
      postIndexSync: "off",
    };
    const bodyStart = copilotBodies.length;
    const requestStart = providerRequests.length;
    try {
      const recovered = await turn(200_000, "Trigger Copilot overflow");
      const events = (await recovered.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(copilotOverflow, true);
      assert.ok(
        copilotBodies
          .slice(bodyStart)
          .some((body) => JSON.stringify(body.input).includes("context summarization assistant")),
      );
      assert.ok(
        providerRequests
          .slice(requestStart)
          .filter(({ endpoint }) => endpoint.endsWith("/responses"))
          .every(({ authorization }) => authorization === `Bearer ${rawGithubToken}`),
      );
      assert.equal(events.at(-1)?.type, "done");
      assert.equal(events.find((event) => event.type === "usage")?.contextSize, 200_000);
    } finally {
      protectedConfig.agents.defaults.compaction = priorCompaction;
    }
    const current = await (await call(route)).json();
    const deleted = await call(route, {
      method: "DELETE",
      headers: { "if-match": current.chat.version },
    });
    assert.equal(deleted.status, 204, await deleted.clone().text());
  });
  await t.test(
    "compacts the same retained context only at the smaller selected budget",
    async () => {
      assert.ok(protectedConfig.agents?.defaults);
      const priorCompaction = protectedConfig.agents.defaults.compaction;
      const priorUsage = copilotUsage;
      protectedConfig.agents.defaults.compaction = {
        mode: "default",
        keepRecentTokens: 1,
        postIndexSync: "off",
      };
      const headers = { "x-grogu-profile": user.id, "x-alcove-capabilities": "model-context-v1" };
      try {
        for (const contextSize of [1_000_000, 200_000]) {
          const { chat } = await (await call("/chats", { method: "POST", body: "{}" })).json();
          const route = `/chats/${chat.id}`;
          const send = async (size: number, text: string) => {
            const response = await call(`${route}/turns`, {
              method: "POST",
              headers,
              body: JSON.stringify({
                provider: "github-copilot",
                model: "gpt-5.4",
                text,
                thinking: "high",
                contextSize: size,
                credential: { accessToken: githubToken },
              }),
            });
            assert.equal(response.status, 200);
            const trace = await response.text();
            assert.match(trace, /"type":"done"/u);
          };
          copilotUsage = { input_tokens: 210_000, output_tokens: 1, total_tokens: 210_001 };
          await send(1_000_000, "Retain the same synthetic context");
          copilotUsage = priorUsage;
          const bodyStart = copilotBodies.length;
          await send(contextSize, "Continue this conversation");
          const summarized = copilotBodies
            .slice(bodyStart)
            .some((body) => JSON.stringify(body.input).includes("context summarization assistant"));
          assert.equal(summarized, contextSize === 200_000);
          const current = await (await call(route)).json();
          assert.equal(
            (await call(route, { method: "DELETE", headers: { "if-match": current.chat.version } }))
              .status,
            204,
          );
        }
      } finally {
        protectedConfig.agents.defaults.compaction = priorCompaction;
        copilotUsage = priorUsage;
      }
    },
  );
  const contextProofUsage = await listProtectedUsage(stateDir, user.id, Date.now());
  const contextProofTokens = contextProofUsage.reduce((total, day) => total + day.tokens, 0);
  assert.equal("feedback" in meBody.capabilities, false);
  assert.equal("telemetry" in meBody.capabilities, false);
  const sparkyModel = fixedModels.find(
    (model: { provider: string }) => model.provider === "sparky",
  );
  assert.equal(sparkyModel.thinking.default, "medium");
  assert.deepEqual(sparkyModel.thinking.orchestrationLevels, ["ultra"]);
  assert.equal(sparkyModel.thinking.nativeChoices, undefined);
  const claudeModel = fixedModels.find(
    (model: { provider: string }) => model.provider === "anthropic",
  );
  assert.equal(claudeModel.thinking.default, "medium");
  assert.deepEqual(
    claudeModel.thinking.nativeChoices.find((choice: { level: string }) => choice.level === "low")
      .aliases,
    ["minimal"],
  );
  assert.deepEqual(
    claudeModel.thinking.nativeChoices.find((choice: { level: string }) => choice.level === "high")
      .aliases,
    ["adaptive"],
  );
  const created = await call("/chats", { method: "POST", body: "{}" });
  assert.equal(created.status, 200, await created.clone().text());
  const { chat } = await created.json();
  const priorGeneratedFileName = `artifact-${randomUUID()}-overview.html`;
  const seedFiles = await createAuthorizedUserFiles({
    usersRoot: await root(usersDir),
    profileId: user.id,
    assertCurrent() {},
    maxBytes: 64_000,
    encryption,
  });
  try {
    await seedFiles.write(
      `chats/${chat.id}/artifacts/${priorGeneratedFileName}`,
      "<p>Prior reply artifact.</p>",
    );
    await seedFiles.write(`chats/${chat.id}/web-fetch/overview.html`, "<p>Prior download.</p>");
  } finally {
    seedFiles.dispose();
  }
  const response = await call(`/chats/${chat.id}/turns`, {
    method: "POST",
    body: '{"provider":"sparky","text":"Reply briefly"}',
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /"type":"done"/);
  const events = stream
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  assert.equal(
    events
      .filter((event) => event.type === "reasoning")
      .map((event) => event.text)
      .join(""),
    "Check the source. Prepare the widget.",
  );
  for (const [id, kind] of [
    ["call_widget_1", "widget"],
    ["call_fetch_1", "fetch"],
  ]) {
    const activity = events.filter((event) => event.type === "activity" && event.id === id);
    assert.deepEqual(
      activity.map((event) => [event.kind, event.status]),
      [
        [kind, "running"],
        [kind, "done"],
      ],
    );
    assert.ok(activity.every((event) => !JSON.stringify(event).includes("widget_code")));
  }
  assert.ok(
    events.some(
      (event) => event.type === "widget-draft" && event.html?.includes("Scoped widget body"),
    ),
  );
  const widget = events.find((event) => event.type === "widget");
  assert.ok(widget, "the scoped canvas result reaches the HTTP stream");
  assert.ok(
    events.some(
      (event) =>
        event.type === "sources" &&
        event.sources.some((source: { url: string }) => source.url === sourceUrl),
    ),
    "the canonical web_fetch result reaches the HTTP stream",
  );
  assert.equal(seen.length, 2);
  assert.deepEqual(events.at(-2), {
    type: "usage",
    contextTokens: 3,
    inputTokens: 6,
    outputTokens: 4,
  });
  assert.equal(seen[0]?.auth, "Bearer synthetic-request-only-key");
  const sharedTools = [
    "file",
    "sessions_history",
    "sessions_list",
    "sessions_search",
    "sessions_send",
    "show_widget",
    "skills_read",
    "web_fetch",
  ];
  const mainRunTools = ["research_topics", "route_to_agent", ...sharedTools].toSorted();
  // Core subagent policy withholds sessions_send from native children; they answer through the announce chain.
  const childTools = [
    "research_topics",
    ...sharedTools.filter((name) => name !== "sessions_send"),
  ].toSorted();
  const toolNames = (request: (typeof seen)[number] | undefined) =>
    request?.body.tools?.map((tool) => tool.function.name).toSorted();
  // Automatic chat titles call the same provider but are not part of the turn under test.
  const isTurnRequest = (request: (typeof seen)[number]) =>
    !JSON.stringify(request.body).includes(CONVERSATION_TITLE_PROMPT);
  const systemText = (request: (typeof seen)[number] | undefined) => {
    const content = (request?.body.messages?.[0] as { content?: unknown } | undefined)?.content;
    assert.equal(typeof content, "string", "the system prompt is the first request message");
    return content as string;
  };
  const sharedPrefix = (request: (typeof seen)[number] | undefined) => {
    const text = systemText(request);
    const start = text.indexOf("\n# Alcove\n");
    const end = text.indexOf("\n## Current agent: ");
    assert.ok(start >= 0 && end > start, "the request contains the shared Alcove section");
    return text.slice(start, end);
  };
  assert.deepEqual(toolNames(seen[0]), mainRunTools);
  assert.match(systemText(seen[0]), /\n# Alcove\n/);
  const { call: reopened, shutdown: reopenedShutdown } = await open();
  const read = await (await reopened(`/chats/${chat.id}`)).json();
  assert.deepEqual(read.usage, {
    contextTokens: 3,
    inputTokens: 6,
    outputTokens: 4,
    provider: "sparky",
    model: "synthetic",
  });
  assert.match(JSON.stringify(read), /Committed synthetic answer\./);
  assert.equal(read.chat.messages.at(-1).reasoning, "Check the source. Prepare the widget.");
  assert.deepEqual(
    read.chat.messages
      .at(-1)
      .activity.map((item: { id: string; kind: string; status: string }) => [
        item.id,
        item.kind,
        item.status,
      ]),
    [
      ["call_widget_1", "widget", "done"],
      ["call_fetch_1", "fetch", "done"],
    ],
  );
  assert.ok(Number.isInteger(read.chat.messages.at(-1).durationMs));
  assert.doesNotMatch(JSON.stringify(read), /synthetic-request-only-key|Scoped widget body/);
  assert.notEqual(read.chat.version, chat.version);
  assert.deepEqual(read.chat.messages.at(-1).widgets, [
    { id: widget.id, title: "Synthetic widget" },
  ]);
  const widgetResponse = await reopened(`/chats/${chat.id}/widgets/${widget.id}`);
  assert.equal(widgetResponse.status, 200);
  assert.match((await widgetResponse.json()).html, /Scoped widget body/);
  const exported = await reopened("/export", {
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(exported.status, 200, await exported.clone().text());
  const exportedChats = await exported.json();
  assert.ok(exportedChats.chats.some((item: { id: string }) => item.id === chat.id));
  assert.match(JSON.stringify(exportedChats), /Committed synthetic answer\./);
  const profileDirectory = path.join(usersDir, createHash("sha256").update(user.id).digest("hex"));
  const storedFiles = await storedFilePaths(profileDirectory);
  assert.ok(storedFiles.length > 0);
  for (const filePath of storedFiles) {
    const bytes = await readFile(filePath);
    assert.ok(!bytes.includes("Scoped widget body"));
    assert.ok(!bytes.includes("Synthetic widget"));
  }
  const feedbackHeaders = { "X-Alcove-Capabilities": "feedback-v1" };
  const reportChatHeaders = {
    "X-Alcove-Capabilities": "profile-v1,feedback-v1,report-chat-v1",
  };
  const feedbackMe = await reopened("/me", { headers: feedbackHeaders });
  assert.equal(feedbackMe.status, 200);
  assert.deepEqual((await feedbackMe.json()).capabilities, {
    copilotConnect: false,
    openaiConnect: false,
    admin: true,
    feedback: true,
    telemetry: true,
  });
  const responseId = read.chat.messages.at(-1).id;
  const ratingRoute = `/chats/${chat.id}/responses/${responseId}/feedback`;
  const ratingResponse = await reopened(ratingRoute, {
    method: "PUT",
    headers: feedbackHeaders,
    body: JSON.stringify({ rating: "up" }),
  });
  assert.equal(ratingResponse.status, 200, await ratingResponse.clone().text());
  assert.deepEqual(await ratingResponse.json(), {
    feedback: { responseId, rating: "up", reportId: null },
  });
  const clearedRating = await reopened(ratingRoute, {
    method: "PUT",
    headers: feedbackHeaders,
    body: JSON.stringify({ rating: null }),
  });
  assert.equal(clearedRating.status, 200);
  assert.deepEqual(await clearedRating.json(), {
    feedback: { responseId, rating: null, reportId: null },
  });
  const unknownFeedback = await reopened(`/chats/${chat.id}/responses/${randomUUID()}/feedback`, {
    method: "PUT",
    headers: feedbackHeaders,
    body: JSON.stringify({ rating: "up" }),
  });
  assert.equal(unknownFeedback.status, 404);
  assert.deepEqual(await unknownFeedback.json(), { error: "not_found" });
  const submissionId = randomUUID();
  const reportRoute = `/chats/${chat.id}/responses/${responseId}/reports`;
  const reportBody = {
    submissionId,
    category: "other",
    description: "password: synthetic-report-secret-123456",
    includeEvidence: true,
    includeChat: true,
  };
  const pushSubscription = await reopened("/admin/push/subscribe", {
    method: "POST",
    body: JSON.stringify({
      endpoint: "https://push.example.invalid/device",
      keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
    }),
  });
  assert.equal(pushSubscription.status, 200, await pushSubscription.clone().text());
  const submittedReport = await reopened(reportRoute, {
    method: "POST",
    headers: reportChatHeaders,
    body: JSON.stringify(reportBody),
  });
  assert.equal(submittedReport.status, 201, await submittedReport.clone().text());
  const reportResult = await submittedReport.json();
  const replayedReport = await reopened(reportRoute, {
    method: "POST",
    headers: reportChatHeaders,
    body: JSON.stringify(reportBody),
  });
  assert.equal(replayedReport.status, 200);
  assert.deepEqual(await replayedReport.json(), reportResult);
  const duplicateReport = await reopened(reportRoute, {
    method: "POST",
    headers: reportChatHeaders,
    body: JSON.stringify({ ...reportBody, submissionId: randomUUID() }),
  });
  assert.equal(duplicateReport.status, 409);
  assert.deepEqual(await duplicateReport.json(), { error: "already_reported" });
  const feedbackList = await reopened(`/chats/${chat.id}/feedback`, {
    headers: feedbackHeaders,
  });
  assert.deepEqual(await feedbackList.json(), {
    feedback: [{ responseId, rating: "down", reportId: reportResult.report.id }],
  });
  const reportListResponse = await reopened("/admin/reports?status=open", {
    headers: feedbackHeaders,
  });
  assert.equal(reportListResponse.status, 200);
  const reportList = await reportListResponse.json();
  assert.equal(reportList.openCount, 1);
  assert.equal("reviewedAt" in reportList.reports[0], false);
  assert.equal(reportList.reports[0].excerpt.includes("synthetic-report-secret-123456"), false);
  const reportDetailResponse = await reopened(`/admin/reports/${reportResult.report.id}`, {
    headers: feedbackHeaders,
  });
  assert.equal(reportDetailResponse.status, 200, await reportDetailResponse.clone().text());
  const reportDetail = await reportDetailResponse.json();
  assert.equal(reportDetail.report.description.includes("synthetic-report-secret-123456"), false);
  assert.equal(reportDetail.report.evidence.state, "available");
  assert.match(reportDetail.report.evidence.prompt, /Reply briefly/u);
  assert.match(reportDetail.report.evidence.response, /Committed synthetic answer/u);
  assert.deepEqual(reportDetail.report.evidence.sources, [
    { title: "Synthetic source", url: sourceUrl },
  ]);
  assert.deepEqual(reportDetail.report.evidence.widgets, [
    { id: widget.id, title: "Synthetic widget" },
  ]);
  assert.deepEqual(reportDetail.report.evidence.files, [
    {
      id: `generated~${chat.id}~${generatedFileName}`,
      name: "overview.html",
      size: Buffer.byteLength(generatedFileHtml),
      origin: "produced",
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(reportDetail),
    /Private generated artifact content|Scoped widget body/u,
  );
  assert.equal("chatReference" in reportDetail.report, false);
  assert.equal("chatIncluded" in reportDetail.report, false);
  const reportChatRoute = `/admin/reports/${reportResult.report.id}/chat`;
  assert.equal((await reopened(reportChatRoute, { headers: feedbackHeaders })).status, 404);
  const reportChatMe = await (await reopened("/me", { headers: reportChatHeaders })).json();
  assert.equal(Value.Check(ProtectedMeSchema, reportChatMe), true);
  const reportChatResponse = await reopened(reportChatRoute, { headers: reportChatHeaders });
  assert.equal(reportChatResponse.status, 200, await reportChatResponse.clone().text());
  const reportedChat = (await reportChatResponse.json()).chat;
  assert.equal(reportedChat.state, "available");
  assert.equal(reportedChat.nextCursor, null);
  assert.ok(
    reportedChat.items.some(
      (item: { kind: string; text?: string; reported: boolean }) =>
        item.kind === "message" && item.reported && item.text?.includes("Reply briefly"),
    ),
  );
  assert.ok(
    reportedChat.items.some(
      (item: { kind: string; name?: string }) =>
        item.kind === "tool" && item.name === "show_widget",
    ),
  );
  assert.ok(
    reportedChat.items.some(
      (item: { kind: string; fileId?: string; readable?: boolean }) =>
        item.kind === "file" &&
        item.fileId === `generated~${chat.id}~${generatedFileName}` &&
        item.readable === false,
    ),
  );
  assert.doesNotMatch(JSON.stringify(reportedChat), /synthetic-request-only-key/u);
  const reviewResponse = await reopened(`/admin/reports/${reportResult.report.id}`, {
    method: "PATCH",
    headers: feedbackHeaders,
    body: JSON.stringify({ status: "reviewed" }),
  });
  assert.equal(reviewResponse.status, 200);
  assert.equal((await reviewResponse.json()).report.status, "reviewed");
  const telemetryRoute = `/admin/telemetry?days=7&member=${encodeURIComponent(user.id)}`;
  const telemetryResponse = await reopened(telemetryRoute, {
    headers: feedbackHeaders,
  });
  assert.equal(telemetryResponse.status, 200);
  const telemetry = await telemetryResponse.json();
  assert.equal(
    telemetry.features.some((feature: { id: string }) => feature.id === "chat"),
    true,
  );
  assert.equal(telemetry.totals.reports, 1);
  assert.equal(telemetry.totals.ratingsDown, 1);
  assert.equal(telemetry.totals.runs, 8);
  const attributedRun = telemetry.runs.find(
    (run: { chatId: string | null; provider: string | null; model: string | null }) =>
      run.chatId === chat.id && run.provider === "sparky" && run.model === "synthetic",
  );
  assert.ok(attributedRun);
  assert.deepEqual(Object.keys(attributedRun).toSorted(), [
    "admissionMs",
    "agentId",
    "at",
    "cacheReadTokens",
    "cacheWriteTokens",
    "chatId",
    "completionMs",
    "errorCode",
    "feature",
    "firstOutputMs",
    "firstVisibleMs",
    "id",
    "inputTokens",
    "memberLabel",
    "model",
    "outputTokens",
    "personId",
    "provider",
    "providerStartMs",
    "reasoningSummaryChars",
    "responseId",
    "status",
    "totalTokens",
  ]);
  for (const timing of [
    attributedRun.admissionMs,
    attributedRun.providerStartMs,
    attributedRun.firstOutputMs,
    attributedRun.firstVisibleMs,
    attributedRun.completionMs,
  ]) {
    assert.equal(timing === null || (Number.isSafeInteger(timing) && timing >= 0), true);
  }
  assert.ok(
    attributedRun.providerStartMs === null ||
      attributedRun.firstOutputMs === null ||
      attributedRun.providerStartMs <= attributedRun.firstOutputMs,
  );
  assert.ok(
    attributedRun.firstOutputMs === null ||
      attributedRun.completionMs === null ||
      attributedRun.firstOutputMs <= attributedRun.completionMs,
  );
  const memberSubject = "synthetic-member";
  assert.equal(
    await addProtectedSubject(stateDir, {
      issuer: "https://synthetic.example",
      subject: memberSubject,
    }),
    "added",
  );
  const ordinaryApp = createProtectedHttp({
    ...options,
    directory: {
      issuer: "https://synthetic.example",
      allowedSubjects: ["synthetic-sparky", memberSubject],
    },
    verifyIdentity: identityFor(memberSubject, "synthetic-member-session"),
  });
  t.after(() => ordinaryApp.shutdown());
  const ordinaryHeaders = new Headers(reportChatHeaders);
  ordinaryHeaders.set("origin", origin);
  ordinaryHeaders.set("content-type", "application/json");
  const memberMeResponse = await ordinaryApp.fetch(
    new Request(`${origin}/api/protected/v1/me`, { headers: ordinaryHeaders }),
  );
  const memberMe = await memberMeResponse.json();
  ordinaryHeaders.set("x-grogu-profile", memberMe.user.id);
  const ordinaryAdminRoutes = [
    { path: "/admin/reports?status=all", method: "GET" },
    { path: `/admin/reports/${reportResult.report.id}`, method: "GET" },
    { path: reportChatRoute, method: "GET" },
    {
      path: `/admin/reports/${reportResult.report.id}`,
      method: "PATCH",
      body: JSON.stringify({ status: "reviewed" }),
    },
    { path: "/admin/telemetry", method: "GET" },
  ];
  for (const route of ordinaryAdminRoutes) {
    const adminResponse = await ordinaryApp.fetch(
      new Request(`${origin}/api/protected/v1${route.path}`, {
        method: route.method,
        headers: ordinaryHeaders,
        ...(route.body ? { body: route.body } : {}),
      }),
    );
    assert.equal(adminResponse.status, 403, route.path);
    assert.deepEqual(await adminResponse.json(), { error: "owner_required" });
  }
  const ordinaryFeedbackRead = await ordinaryApp.fetch(
    new Request(`${origin}/api/protected/v1/chats/${chat.id}/feedback`, {
      headers: ordinaryHeaders,
    }),
  );
  assert.equal(ordinaryFeedbackRead.status, 404);
  const ordinaryAssetRead = await ordinaryApp.fetch(
    new Request(`${origin}/api/protected/v1/files/${chat.id}~private.txt`, {
      headers: ordinaryHeaders,
    }),
  );
  assert.equal(ordinaryAssetRead.status, 404);
  const memberChatResponse = await ordinaryApp.fetch(
    new Request(`${origin}/api/protected/v1/chats`, {
      method: "POST",
      headers: ordinaryHeaders,
      body: "{}",
    }),
  );
  assert.equal(memberChatResponse.status, 200);
  const memberChat = (await memberChatResponse.json()).chat;
  const memberTurnResponse = await ordinaryApp.fetch(
    new Request(`${origin}/api/protected/v1/chats/${memberChat.id}/turns`, {
      method: "POST",
      headers: ordinaryHeaders,
      body: JSON.stringify({ provider: "sparky", text: "Synthetic member report evidence." }),
    }),
  );
  const memberTurnBody = await memberTurnResponse.text();
  assert.equal(memberTurnResponse.status, 200, memberTurnBody);
  assert.ok(
    memberTurnBody
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
      .some((event) => event.type === "done"),
  );
  const memberHistoryResponse = await ordinaryApp.fetch(
    new Request(`${origin}/api/protected/v1/chats/${memberChat.id}`, {
      headers: ordinaryHeaders,
    }),
  );
  const memberHistory = (await memberHistoryResponse.json()).chat;
  const memberResponse = memberHistory.messages.findLast(
    (message: { role: string }) => message.role === "assistant",
  );
  assert.ok(memberResponse);
  const legacyMemberReportHeaders = new Headers(ordinaryHeaders);
  legacyMemberReportHeaders.set("X-Alcove-Capabilities", "feedback-v1");
  const memberReportResponse = await ordinaryApp.fetch(
    new Request(
      `${origin}/api/protected/v1/chats/${memberChat.id}/responses/${memberResponse.id}/reports`,
      {
        method: "POST",
        headers: legacyMemberReportHeaders,
        body: JSON.stringify({
          submissionId: randomUUID(),
          category: "other",
          description: "Synthetic member report",
          includeEvidence: true,
        }),
      },
    ),
  );
  assert.equal(memberReportResponse.status, 201);
  const memberReport = (await memberReportResponse.json()).report;
  const ownerPeopleResponse = await reopened("/admin/people");
  const ownerPeople = await ownerPeopleResponse.json();
  const admittedMember = ownerPeople.people.find(
    (person: { subject?: string }) => person.subject === memberSubject,
  );
  assert.ok(admittedMember);
  const memberReportBeforeRemoval = await (
    await reopened(`/admin/reports/${memberReport.id}`, { headers: feedbackHeaders })
  ).json();
  assert.equal(memberReportBeforeRemoval.report.evidence.state, "available");
  assert.deepEqual(
    await (
      await reopened(`/admin/reports/${memberReport.id}/chat`, {
        headers: reportChatHeaders,
      })
    ).json(),
    { chat: { state: "unavailable", reason: "not_included" } },
  );
  assert.equal(
    memberReportBeforeRemoval.report.evidence.prompt,
    "Synthetic member report evidence.",
  );
  const removeMemberResponse = await reopened(`/admin/people/${admittedMember.id}/remove`, {
    method: "POST",
  });
  assert.equal(removeMemberResponse.status, 200);
  const memberReportAfterRemoval = await (
    await reopened(`/admin/reports/${memberReport.id}`, { headers: feedbackHeaders })
  ).json();
  assert.equal(memberReportAfterRemoval.report.evidence.state, "member_removed");
  assert.deepEqual(
    await (
      await reopened(`/admin/reports/${memberReport.id}/chat`, {
        headers: reportChatHeaders,
      })
    ).json(),
    { chat: { state: "member_removed" } },
  );
  assert.equal("prompt" in memberReportAfterRemoval.report.evidence, false);
  const tokensBeforeMention = (await listProtectedUsage(stateDir, user.id, Date.now())).reduce(
    (total, day) => total + day.tokens,
    0,
  );
  const firstMentionedRequest = seen.length;
  const mentionedTurn = await reopened(`/chats/${chat.id}/turns`, {
    method: "POST",
    body: '{"provider":"sparky","thinking":"low","text":"Create an artifact.","mentions":[{"agentId":"cleanup"}]}',
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(mentionedTurn.status, 200);
  const mentionedEvents = (await mentionedTurn.text())
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  assert.ok(
    mentionedEvents.some((event) => event.type === "done"),
    JSON.stringify(mentionedEvents),
  );
  assert.ok(
    mentionedEvents.some(
      (event) =>
        event.type === "child-result" &&
        event.agentId === "cleanup" &&
        event.text === "Committed synthetic answer.",
    ),
    "the native child result is streamed with its protected agent attribution",
  );
  assert.ok(!mentionedEvents.some((event) => event.type === "child-start"));
  const mentionedRead = await (await reopened(`/chats/${chat.id}`)).json();
  const reportAfterLaterTurn = await (
    await reopened(reportChatRoute, { headers: reportChatHeaders })
  ).json();
  assert.equal(reportAfterLaterTurn.chat.state, "available");
  assert.equal(reportAfterLaterTurn.chat.capturedAt, reportedChat.capturedAt);
  assert.doesNotMatch(JSON.stringify(reportAfterLaterTurn), /Create an artifact\./u);
  assert.ok(
    mentionedRead.chat.messages.some(
      (message: { agentId?: string; text?: string }) =>
        message.agentId === "cleanup" && message.text === "Committed synthetic answer.",
    ),
    "the attributed result is committed to the parent transcript before cleanup",
  );
  const usage = await listProtectedUsage(stateDir, user.id, Date.now());
  const tokensTotal = usage.reduce((total, day) => total + day.tokens, 0);
  assert.equal(
    tokensTotal - tokensBeforeMention,
    10,
    "the mention turn is charged for both native child requests and for no parent request",
  );
  assert.equal(
    tokensTotal,
    20 + contextProofTokens,
    "usage includes the context proof, the earlier parent turn, and both native child provider requests",
  );
  assert.equal(
    usage.reduce((total, day) => total + day.missingUsage, 0),
    0,
  );
  assert.deepEqual(
    seen
      .slice(firstMentionedRequest)
      .filter(isTurnRequest)
      .map(({ body }) => [body.model, body.reasoning_effort]),
    [
      ["synthetic", "low"],
      ["synthetic", "low"],
    ],
    "the native child serializes the selected model and reasoning, and the named agent sends no parent request",
  );
  const childRequests = seen
    .slice(firstMentionedRequest)
    .filter(({ body }) =>
      JSON.stringify(body.messages).includes("## Current agent: Cleanup proof (cleanup)"),
    );
  assert.equal(childRequests.length, 2, "the native child executes its own instructions");
  for (const request of childRequests) {
    assert.equal(request.auth, "Bearer synthetic-request-only-key");
    assert.deepEqual(
      toolNames(request),
      childTools,
      "the child receives the shared tool surface without routing or cross-chat sends",
    );
  }
  const profileFiles = await createAuthorizedUserFiles({
    usersRoot: await root(usersDir),
    profileId: user.id,
    assertCurrent() {},
    maxBytes: 64_000,
  });
  try {
    assert.deepEqual(await profileFiles.list("chats"), [chat.id]);
  } finally {
    profileFiles.dispose();
  }
  const retiredSelection = await reopened(`/chats/${chat.id}/agent`, {
    method: "PATCH",
    headers: { "if-match": mentionedRead.chat.version },
    body: '{"selectedAgentId":"research"}',
  });
  assert.equal(retiredSelection.status, 422);
  // Research is retired from new selection; a chat saved while it was selectable keeps running it.
  const earlierApp = createProtectedHttp({
    ...options,
    agentExtensions: [{ ...protectedResearchAgent, selectable: true }, protectedCleanupAgent],
  });
  t.after(() => earlierApp.shutdown());
  const selected = await earlierApp.fetch(
    new Request(`${origin}/api/protected/v1/chats/${chat.id}/agent`, {
      method: "PATCH",
      headers: {
        origin,
        "content-type": "application/json",
        "if-match": mentionedRead.chat.version,
      },
      body: '{"selectedAgentId":"research"}',
    }),
  );
  assert.equal(selected.status, 200);
  const firstResearchRequest = seen.length;
  const researchTurn = await reopened(`/chats/${chat.id}/turns`, {
    method: "POST",
    body: '{"provider":"sparky","text":"Summarize this source"}',
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(researchTurn.status, 200);
  assert.match(await researchTurn.text(), /"type":"done"/);
  const researchRequest = seen
    .slice(firstResearchRequest)
    .find(({ body }) =>
      JSON.stringify(body.messages).includes("Use concise, evidence-based summaries."),
    );
  assert.ok(researchRequest, "the selected research agent reaches the synthetic provider");
  assert.deepEqual(toolNames(researchRequest), mainRunTools);
  assert.match(systemText(researchRequest), /\n## Current agent: Research \(research\)\n/);
  assert.match(systemText(researchRequest), /Travel dashboard: Plan a trip step by step/u);
  assert.doesNotMatch(systemText(researchRequest), /Work like a careful travel planner/u);
  const selectedRead = await (await reopened(`/chats/${chat.id}`)).json();
  assert.equal(selectedRead.chat.selectedAgentId, "research");
  const deleted = await reopened(`/chats/${chat.id}`, {
    method: "DELETE",
    headers: { "if-match": selectedRead.chat.version },
  });
  assert.equal(deleted.status, 204);
  const retriedDeletedReport = await reopened(reportRoute, {
    method: "POST",
    headers: reportChatHeaders,
    body: JSON.stringify(reportBody),
  });
  assert.equal(retriedDeletedReport.status, 200);
  assert.deepEqual(await retriedDeletedReport.json(), reportResult);
  const deletedReport = await reopened(`/admin/reports/${reportResult.report.id}`, {
    headers: feedbackHeaders,
  });
  assert.equal((await deletedReport.json()).report.evidence.state, "deleted");
  assert.deepEqual(await (await reopened(reportChatRoute, { headers: reportChatHeaders })).json(), {
    chat: { state: "deleted" },
  });
  assert.equal(
    (
      await reopened(`/chats/${chat.id}/feedback`, {
        headers: feedbackHeaders,
      })
    ).status,
    404,
  );
  const deletedTelemetry = await (
    await reopened("/admin/telemetry?days=7", { headers: feedbackHeaders })
  ).json();
  assert.equal(deletedTelemetry.totals.ratingsDown, 0);
  assert.equal(deletedTelemetry.totals.reports, 2);
  // Deleting a chat retains its artifacts by default, so the owner can still open the widget.
  assert.equal((await reopened(`/chats/${chat.id}/widgets/${widget.id}`)).status, 200);

  const { chat: travelChat } = await (
    await reopened("/chats", { method: "POST", body: "{}" })
  ).json();
  assert.equal(travelChat.selectedAgentId, "grogu");
  const travelSelected = await reopened(`/chats/${travelChat.id}/agent`, {
    method: "PATCH",
    headers: { "if-match": travelChat.version },
    body: '{"selectedAgentId":"travel"}',
  });
  assert.equal(travelSelected.status, 200);
  const firstTravelRequest = seen.length;
  const travelTurn = await reopened(`/chats/${travelChat.id}/turns`, {
    method: "POST",
    body: '{"provider":"sparky","text":"Plan a weekend away."}',
    headers: { "x-grogu-profile": user.id },
  });
  assert.match(await travelTurn.text(), /"type":"done"/);
  const travelRequest = seen[firstTravelRequest];
  assert.match(systemText(travelRequest), /\n## Current agent: Travel \(travel\)\n/);
  assert.match(systemText(travelRequest), /Travel dashboard: Plan a trip step by step/);
  assert.doesNotMatch(systemText(travelRequest), /Work like a careful travel planner/);
  assert.doesNotMatch(systemText(seen[0]), /Work like a careful travel planner/);
  // Earlier child runs must not seed workspace onboarding into later member prompts.
  assert.doesNotMatch(systemText(travelRequest), /## Bootstrap Pending/);
  assert.deepEqual(toolNames(travelRequest), mainRunTools);
  assert.equal(sharedPrefix(travelRequest), sharedPrefix(seen[0]));

  const { chat: routedChat } = await (
    await reopened("/chats", { method: "POST", body: "{}" })
  ).json();
  const firstRoutedRequest = seen.length;
  const routedTurn = await reopened(`/chats/${routedChat.id}/turns`, {
    method: "POST",
    body: JSON.stringify({ provider: "sparky", text: routePrompt }),
    headers: {
      "x-grogu-profile": user.id,
      "X-Alcove-Capabilities": "specialist-stream-v1",
    },
  });
  const {
    reader: routedReader,
    decoder: routedDecoder,
    body: preview,
  } = await readTravelPreview(routedTurn).finally(() => routedChildRelease.resolve());
  let routedBody = preview;
  for (;;) {
    const part = await routedReader.read();
    if (part.done) {
      routedBody += routedDecoder.decode();
      break;
    }
    routedBody += routedDecoder.decode(part.value, { stream: true });
  }
  const routedEvents = routedBody
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  assert.equal(routedEvents.at(-1)?.type, "done", JSON.stringify(routedEvents));
  const childStart = routedEvents.find((event) => event.type === "child-start");
  assert.equal(childStart?.agentId, "travel");
  const childWidget = routedEvents.find((event) => event.type === "child-widget");
  assert.equal(childWidget?.runId, childStart.runId);
  assert.ok(
    routedEvents.findIndex((event) => event.type === "child-widget") <
      routedEvents.findIndex((event) => event.type === "child-result"),
    "the child widget is published before child completion",
  );
  assert.ok(
    routedEvents.some(
      (event) =>
        event.type === "child-delta" &&
        event.runId === childStart.runId &&
        event.text === routePreview.content,
    ),
    "the child's own model output is streamed with its identity",
  );
  assert.ok(
    routedEvents.findIndex((event) => event.type === "child-delta") <
      routedEvents.findIndex((event) => event.type === "child-result"),
    "child text reaches the stream before completion",
  );
  assert.deepEqual(
    routedEvents
      .filter((event) => event.type === "child-result")
      .map((event) => [event.agentId, event.text]),
    [["travel", `${routePreview.content} Take the tram.`]],
  );
  // A new chat's automatic title request can land in this window; it is not part of routing.
  const routedRequests = seen.slice(firstRoutedRequest).filter(isTurnRequest);
  assert.equal(routedRequests.length, 3, "Grogu routes once and Travel creates a widget");
  assert.match(systemText(routedRequests[0]), /\n## Current agent: Grogu \(grogu\)\n/);
  const routedChild = routedRequests[1];
  assert.match(systemText(routedChild), /\n## Current agent: Travel \(travel\)\n/);
  assert.match(systemText(routedChild), /Travel dashboard: Plan a trip step by step/);
  assert.deepEqual(toolNames(routedChild), childTools, "a routed agent cannot route again");
  assert.match(JSON.stringify(routedChild?.body.messages), new RegExp(routeBrief));
  const routedRead = await (
    await reopened(`/chats/${routedChat.id}`, {
      headers: { "X-Alcove-Capabilities": "specialist-stream-v1" },
    })
  ).json();
  assert.deepEqual(
    routedRead.chat.messages.map((message: { role: string; agentId?: string; text: string }) => [
      message.role,
      message.agentId,
      message.text,
    ]),
    [
      ["user", undefined, routePrompt],
      ["assistant", undefined, "Travel will help with this."],
      ["assistant", "travel", `${routePreview.content} Take the tram.`],
    ],
  );
  assert.equal(routedRead.chat.messages[1]?.status, "complete", "a routing reply reloads complete");
  assert.equal(routedRead.chat.messages[2]?.runId, childStart.runId);
  assert.deepEqual(routedRead.chat.messages[2]?.widgets, [
    { id: childWidget.id, title: "Synthetic widget" },
  ]);
  const routedWidget = await reopened(`/chats/${routedChat.id}/widgets/${childWidget.id}`);
  assert.equal(routedWidget.status, 200);
  assert.match((await routedWidget.json()).html, /Scoped widget body/);
  const legacyRoutedRead = await (await reopened(`/chats/${routedChat.id}`)).json();
  assert.equal("runId" in legacyRoutedRead.chat.messages[2], false);
  const widgetMemberSubject = "synthetic-widget-member";
  assert.equal(
    await addProtectedSubject(stateDir, {
      issuer: "https://synthetic.example",
      subject: widgetMemberSubject,
    }),
    "added",
  );
  const widgetMemberApp = createProtectedHttp({
    ...options,
    directory: {
      issuer: "https://synthetic.example",
      allowedSubjects: ["synthetic-sparky", widgetMemberSubject],
    },
    verifyIdentity: identityFor(widgetMemberSubject, "synthetic-widget-member-session"),
  });
  t.after(() => widgetMemberApp.shutdown());
  const widgetMemberHeaders = new Headers(reportChatHeaders);
  widgetMemberHeaders.set("origin", origin);
  const widgetMemberMe = await (
    await widgetMemberApp.fetch(
      new Request(`${origin}/api/protected/v1/me`, { headers: widgetMemberHeaders }),
    )
  ).json();
  widgetMemberHeaders.set("x-grogu-profile", widgetMemberMe.user.id);
  assert.equal(
    (
      await widgetMemberApp.fetch(
        new Request(`${origin}/api/protected/v1/chats/${routedChat.id}/widgets/${childWidget.id}`, {
          headers: widgetMemberHeaders,
        }),
      )
    ).status,
    404,
  );
  const { chat: failedRoutedChat } = await (
    await reopened("/chats", { method: "POST", body: "{}" })
  ).json();
  const failedRoutedTurn = await reopened(`/chats/${failedRoutedChat.id}/turns`, {
    method: "POST",
    body: JSON.stringify({ provider: "sparky", text: failedRoutePrompt }),
    headers: {
      "x-grogu-profile": user.id,
      "X-Alcove-Capabilities": "specialist-stream-v1",
    },
  });
  const failedRoutedEvents = (await failedRoutedTurn.text())
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const failedChild = failedRoutedEvents.find((event) => event.type === "child-error");
  assert.equal(failedChild?.agentId, "travel");
  assert.equal(failedChild.code, "agent_failed");
  assert.equal(failedRoutedEvents.at(-1)?.type, "error");
  assert.ok(!failedRoutedEvents.some((event) => event.type === "child-result"));
  const failedRoutedRead = await (
    await reopened(`/chats/${failedRoutedChat.id}`, {
      headers: { "X-Alcove-Capabilities": "specialist-stream-v1" },
    })
  ).json();
  assert.equal(failedRoutedRead.chat.messages.at(-1)?.runId, failedChild.runId);
  assert.equal(failedRoutedRead.chat.messages.at(-1)?.status, "failed");
  assert.equal(
    (
      await reopened(`/chats/${failedRoutedChat.id}`, {
        method: "DELETE",
        headers: { "if-match": failedRoutedRead.chat.version },
      })
    ).status,
    204,
  );
  const { chat: selfRoutedChat } = await (
    await reopened("/chats", { method: "POST", body: "{}" })
  ).json();
  const selfRouted = await reopened(`/chats/${selfRoutedChat.id}/turns`, {
    method: "POST",
    body: JSON.stringify({ provider: "sparky", text: selfRoutePrompt }),
    headers: { "x-grogu-profile": user.id },
  });
  const selfRoutedEvents = (await selfRouted.text())
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  assert.ok(
    !selfRoutedEvents.some(
      (event) => event.type === "child-start" || event.type === "child-result",
    ),
    "A self-route never starts a specialist",
  );
  assert.equal(selfRoutedEvents.at(-1)?.type, "done");
  for (const id of [travelChat.id, routedChat.id, selfRoutedChat.id]) {
    const current = await (await reopened(`/chats/${id}`)).json();
    const removed = await reopened(`/chats/${id}`, {
      method: "DELETE",
      headers: { "if-match": current.chat.version },
    });
    assert.equal(removed.status, 204, await removed.text());
  }

  // Members are admitted before their first /me, so the foreign member needs its own admission.
  assert.equal(
    await addProtectedSubject(stateDir, {
      issuer: "https://synthetic.example",
      subject: "synthetic-foreign",
    }),
    "added",
  );
  const foreignApp = createProtectedHttp({
    ...options,
    directory: {
      issuer: "https://synthetic.example",
      allowedSubjects: ["synthetic-sparky", "synthetic-foreign"],
    },
    verifyIdentity: identityFor("synthetic-foreign", "synthetic-foreign-session"),
  });
  t.after(() => foreignApp.shutdown());
  const foreignCall = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("content-type", headers.get("content-type") ?? "application/json");
    return foreignApp.fetch(
      new Request(`${origin}/api/protected/v1${route}`, { ...init, headers }),
    );
  };
  const foreignMeResponse = await foreignCall("/me");
  assert.equal(foreignMeResponse.status, 200);
  const foreignMe = await foreignMeResponse.json();
  const foreignCreated = await foreignCall("/chats", {
    method: "POST",
    body: '{"title":"Foreign profile chat"}',
  });
  assert.equal(foreignCreated.status, 200);
  const foreignChat = (await foreignCreated.json()).chat;
  const foreignSeeded = await foreignCall(`/chats/${foreignChat.id}/turns`, {
    method: "POST",
    body: '{"provider":"sparky","text":"Transcript marker private to the foreign profile"}',
    headers: { "x-grogu-profile": foreignMe.user.id },
  });
  assert.equal(foreignSeeded.status, 200);
  assert.match(await foreignSeeded.text(), /"type":"done"/);
  const foreignTranscript = await foreignCall(`/chats/${foreignChat.id}`);
  assert.match(
    JSON.stringify(await foreignTranscript.json()),
    /Transcript marker private to the foreign profile/,
  );
  const foreignRequest = seen.find(({ body }) =>
    JSON.stringify(body.messages?.slice(1)).includes(
      "Transcript marker private to the foreign profile",
    ),
  );
  assert.equal(
    sharedPrefix(foreignRequest),
    sharedPrefix(seen[0]),
    "members share the same header prefix",
  );
  assert.deepEqual(foreignRequest?.body.tools, seen[0]?.body.tools);
  const automationDraft: ProtectedAutomationDraft = {
    name: "Synthetic private automation",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const foreignAutomationSubject = "synthetic-automation-other-member";
  assert.equal(
    await addProtectedSubject(stateDir, {
      issuer: "https://synthetic.example",
      subject: foreignAutomationSubject,
    }),
    "added",
  );
  // Reuse the running listener's state environment; a different one cannot share its worker.
  const foreignAutomationProfile = await ensureCanonicalUserProfileForVerifiedIdentity(
    { issuer: "https://synthetic.example", subject: foreignAutomationSubject },
    { env: process.env },
  );
  assert.equal(
    await bindProtectedProfile(stateDir, {
      issuer: "https://synthetic.example",
      subject: foreignAutomationSubject,
      profileId: foreignAutomationProfile.id,
    }),
    true,
  );
  const foreignAutomation = await createProtectedAutomationWithAdmission(
    captureOpenClawStateWorkerContext({ env: process.env }),
    {
      profileId: foreignAutomationProfile.id,
      definition: { ...automationDraft, name: "Foreign member automation" },
      now: Date.now(),
    },
    { profileId: foreignAutomationProfile.id, assertCurrent() {} },
  );
  assert.equal(foreignAutomation.status, "created");
  if (foreignAutomation.status !== "created") {
    assert.fail("Could not seed the other member's automation.");
  }
  foreignAutomationId = foreignAutomation.automation.id;
  const { chat: permitted } = await (
    await reopened("/chats", { method: "POST", body: "{}" })
  ).json();
  const { chat: coordinator } = await (
    await reopened("/chats", { method: "POST", body: "{}" })
  ).json();
  const seeded = await reopened(`/chats/${permitted.id}/turns`, {
    method: "POST",
    body: '{"provider":"sparky","text":"Transcript marker visible to this profile"}',
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(seeded.status, 200);
  assert.match(await seeded.text(), /"type":"done"/);
  const sessionHistoryTargets = {
    permitted: `agent:protected:family:${user.id}:${permitted.id}`,
    foreign: `agent:protected:family:${foreignMe.user.id}:${foreignChat.id}`,
  };
  const ownedAutomationResponse = await reopened("/automations", {
    method: "POST",
    headers: { "x-grogu-profile": user.id },
    body: JSON.stringify({ ...automationDraft, name: "Alice private automation" }),
  });
  assert.equal(ownedAutomationResponse.status, 201, await ownedAutomationResponse.clone().text());
  const ownedAutomation = await ownedAutomationResponse.json();
  ownedAutomationId = ownedAutomation.automation.id;
  ownedAutomationVersion = ownedAutomation.automation.version;
  proposedAutomationDraft = {
    ...automationDraft,
    name: "Alice suggested automation",
  };
  const automationsBefore = await (
    await reopened("/automations", { headers: { "x-grogu-profile": user.id } })
  ).json();
  const legacyAutomationCatalogResponse = await reopened("/automations/catalog", {
    headers: { "x-grogu-profile": user.id },
  });
  const legacyAutomationCatalogBody = await legacyAutomationCatalogResponse.text();
  assert.equal(legacyAutomationCatalogResponse.status, 200);
  assert.equal(JSON.parse(legacyAutomationCatalogBody).capabilities.automations.chat, undefined);
  const negotiatedAutomationCatalogHeaders = {
    "x-grogu-profile": user.id,
    "X-Alcove-Capabilities": "automations-chat-v1",
  };
  const negotiatedAutomationCatalogResponse = await reopened("/automations/catalog", {
    headers: negotiatedAutomationCatalogHeaders,
  });
  const negotiatedAutomationCatalogBody = await negotiatedAutomationCatalogResponse.text();
  assert.equal(negotiatedAutomationCatalogResponse.status, 200);
  assert.deepEqual(JSON.parse(negotiatedAutomationCatalogBody).capabilities.automations.chat, {
    list: true,
    read: true,
    proposeCreate: true,
    proposePatch: true,
  });
  const sessionHistoryPrompt = "Inspect my permitted sessions.";
  const automationChatPrompt = "Use private automation chat tools.";
  const automationChatRequestBody = {
    provider: "sparky",
    text: `${sessionHistoryPrompt} ${automationChatPrompt}`,
  };
  const toolTurnRequestStart = seen.length;
  const automationChatRoute = `/chats/${coordinator.id}/turns`;
  const sessionHistoryTurn = await reopened(automationChatRoute, {
    method: "POST",
    body: JSON.stringify(automationChatRequestBody),
    headers: negotiatedAutomationCatalogHeaders,
  });
  assert.equal(sessionHistoryTurn.status, 200);
  const automationChatStream = await sessionHistoryTurn.text();
  assert.match(automationChatStream, /"type":"done"/);
  assert.match(automationChatStream, /Proposed only; nothing was saved\./);
  const sessionHistoryRequests = seen
    .slice(toolTurnRequestStart)
    .filter(isTurnRequest)
    .filter(({ body }) => JSON.stringify(body.messages).includes(sessionHistoryPrompt));
  assert.ok(
    sessionHistoryRequests.length >= 2,
    "native session-history results return to the model",
  );
  const sessionToolMessages = sessionHistoryRequests
    .at(-1)
    ?.body.messages?.filter(
      (message): message is { role: "tool" } =>
        typeof message === "object" &&
        message !== null &&
        "role" in message &&
        message.role === "tool",
    );
  const sessionHistoryOutput = JSON.stringify(sessionToolMessages ?? []);
  assert.match(sessionHistoryOutput, /Transcript marker visible to this profile/);
  assert.doesNotMatch(sessionHistoryOutput, /Transcript marker private to the foreign profile/);
  assert.ok(
    sessionHistoryOutput.includes(permitted.id),
    "session list includes the permitted chat",
  );
  const automationChatRequests = seen
    .slice(toolTurnRequestStart)
    .filter(isTurnRequest)
    .filter(({ body }) => JSON.stringify(body.messages).includes(automationChatPrompt));
  assert.equal(automationChatRequests.length, 2);
  const automationTools = automationChatRequests[0]!.body.tools ?? [];
  assert.deepEqual(
    automationTools
      .map((tool) => tool.function.name)
      .filter((name) => name.startsWith("automations_"))
      .toSorted(),
    [
      "automations_list",
      "automations_propose_create",
      "automations_propose_patch",
      "automations_read",
      "automations_update",
    ],
  );
  const patchTool = automationTools.find(
    (tool) => tool.function.name === "automations_propose_patch",
  );
  assert.ok(patchTool);
  const patchSchema = patchTool.function.parameters?.properties?.patch;
  assert.ok(patchSchema?.properties);
  assert.equal(patchSchema.properties.enabled, undefined);
  assert.doesNotMatch(JSON.stringify(automationTools), /profileId/u);
  const automationToolMessages =
    automationChatRequests[1]!.body.messages?.filter(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        "role" in message &&
        message.role === "tool",
    ) ?? [];
  const automationToolOutput = JSON.stringify(
    automationToolMessages.map((message) => {
      const content =
        typeof message === "object" && message !== null && "content" in message
          ? message.content
          : undefined;
      if (typeof content !== "string") {
        throw new Error("Expected automation tool result content to be JSON text");
      }
      return JSON.parse(content);
    }),
  );
  assert.match(automationToolOutput, /Alice private automation/u);
  assert.doesNotMatch(automationToolOutput, /Foreign member automation/u);
  assert.match(automationToolOutput, /"status":"not_found"/u);
  assert.match(automationToolOutput, /Alice suggested automation/u);
  assert.match(automationToolOutput, /Alice proposed automation update/u);
  assert.match(automationToolOutput, /"writeApplied":false/u);
  assert.deepEqual(
    await (await reopened("/automations", { headers: { "x-grogu-profile": user.id } })).json(),
    automationsBefore,
  );
  const capturePath = process.env.OPENCLAW_AUTOMATIONS_CHAT_CAPTURE_PATH;
  if (capturePath) {
    await writeFile(
      capturePath,
      [
        {
          name: "legacy-automation-catalog",
          request: {
            method: "GET",
            path: "/api/protected/v1/automations/catalog",
            headers: { "x-grogu-profile": user.id },
          },
          response: {
            status: legacyAutomationCatalogResponse.status,
            contentType: legacyAutomationCatalogResponse.headers.get("content-type"),
            body: legacyAutomationCatalogBody,
          },
        },
        {
          name: "negotiated-automation-catalog",
          request: {
            method: "GET",
            path: "/api/protected/v1/automations/catalog",
            headers: negotiatedAutomationCatalogHeaders,
          },
          response: {
            status: negotiatedAutomationCatalogResponse.status,
            contentType: negotiatedAutomationCatalogResponse.headers.get("content-type"),
            body: negotiatedAutomationCatalogBody,
          },
        },
        {
          name: "automation-chat-turn",
          request: {
            method: "POST",
            path: `/api/protected/v1${automationChatRoute}`,
            headers: {
              ...negotiatedAutomationCatalogHeaders,
              "content-type": "application/json",
            },
            body: automationChatRequestBody,
          },
          response: {
            status: sessionHistoryTurn.status,
            contentType: sessionHistoryTurn.headers.get("content-type"),
            body: automationChatStream,
          },
        },
      ]
        .map((capture) => JSON.stringify(capture))
        .join("\n") + "\n",
      { mode: 0o600 },
    );
  }
  assert.ok(!sessionHistoryOutput.includes(foreignChat.id), "session list omits the foreign chat");
  const searchMessage = sessionToolMessages?.find(
    (message) => "tool_call_id" in message && message.tool_call_id === "callsessionssearch",
  );
  assert.ok(searchMessage, "native encrypted search returns its result to the model");
  const searchOutput = JSON.stringify(searchMessage);
  assert.match(searchOutput, /Transcript marker visible to this profile/);
  assert.ok(searchOutput.includes(permitted.id), "search identifies the permitted chat");
  assert.doesNotMatch(searchOutput, /Transcript marker private to the foreign profile/);
  assert.ok(!searchOutput.includes(foreignChat.id), "search omits the foreign chat");
  for (const id of [permitted.id, coordinator.id]) {
    const current = await (await reopened(`/chats/${id}`)).json();
    const removed = await reopened(`/chats/${id}`, {
      method: "DELETE",
      headers: { "if-match": current.chat.version },
    });
    assert.equal(removed.status, 204, await removed.text());
  }
  const foreignCurrent = await (await foreignCall(`/chats/${foreignChat.id}`)).json();
  const foreignRemoved = await foreignCall(`/chats/${foreignChat.id}`, {
    method: "DELETE",
    headers: { "if-match": foreignCurrent.chat.version },
  });
  assert.equal(foreignRemoved.status, 204, await foreignRemoved.text());

  const { chat: interrupted } = await (await call("/chats", { method: "POST", body: "{}" })).json();
  const route = `/chats/${interrupted.id}`;
  const copilotModels = (capability?: string) =>
    call("/providers/github-copilot/models", {
      method: "POST",
      headers: {
        "x-grogu-profile": user.id,
        ...(capability ? { "x-alcove-capabilities": capability } : {}),
      },
      body: JSON.stringify({ credential: { accessToken: githubToken } }),
    });
  const copilotTurn = (thinking: string) =>
    call(`${route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({
        provider: "github-copilot",
        model: "gpt-5.4",
        text: "Test a different Copilot model",
        thinking,
        credential: { accessToken: githubToken },
      }),
    });
  await t.test("lists the account's visible Copilot models", async () => {
    const listing = await copilotModels("model-vendor-v1");
    assert.equal(listing.status, 200);
    assert.equal(listing.headers.get("vary"), "X-Alcove-Capabilities");
    const { models } = await listing.json();
    assert.deepEqual(
      models.map((model: { id: string }) => model.id),
      ["gpt-5.3-codex", "gpt-5.4", "no-reasoning"],
    );
    assert.equal(models[0].vendor, "OpenAI");
    assert.equal(models[1].vendor, "OpenAI");
    assert.equal(models[1].contextWindow, 1_000_000);
    assert.equal(models[2].vendor, undefined);
    assert.ok(models[1].thinking.levels.includes("high"));
    assert.ok(!models[1].thinking.levels.includes("max"));
    assert.deepEqual(models[1].thinking.nativeChoices, [
      { level: "low", aliases: ["minimal"] },
      { level: "high", aliases: [] },
    ]);
    assert.deepEqual(models[1].thinking.orchestrationLevels, ["ultra"]);
    assert.equal(models[1].thinking.default, "off");
    assert.deepEqual(models[2].thinking.nativeChoices, []);
    assert.deepEqual(models[2].thinking.orchestrationLevels, ["ultra"]);
    assert.equal(models[2].thinking.default, "off");
    const legacy = await copilotModels();
    assert.equal(legacy.headers.get("vary"), "X-Alcove-Capabilities");
    const legacyModels = (await legacy.json()).models;
    assert.ok(legacyModels.every((model: { vendor?: string }) => model.vendor === undefined));
    const unknownCapability = await copilotModels("model-vendor-v10");
    const unknownModels = (await unknownCapability.json()).models;
    assert.ok(unknownModels.every((model: { vendor?: string }) => model.vendor === undefined));
  });
  await t.test("unbound legacy credentials still follow the ambient tenant", async () => {
    const before = providerRequests.length;
    const legacy = await call("/providers/github-copilot/models", {
      method: "POST",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({ credential: { accessToken: rawGithubToken } }),
    });
    assert.equal(legacy.status, 401);
    assert.equal((await legacy.json()).error.code, "provider_auth_failed");
    assert.deepEqual(
      providerRequests
        .slice(before)
        .map(({ endpoint, authorization }) => [endpoint, authorization]),
      [[`https://api.${hostTenant}/copilot_internal/user`, `Bearer ${rawGithubToken}`]],
    );
  });
  await t.test("rejects malformed bound credentials", async () => {
    const before = providerRequests.length;
    const malformed = await call("/providers/github-copilot/models", {
      method: "POST",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({
        credential: { accessToken: "openclaw-github-copilot-token:v1:{" },
      }),
    });
    assert.equal(malformed.status, 401);
    assert.equal((await malformed.json()).error.code, "provider_auth_failed");
    assert.equal(providerRequests.length, before);
  });
  await t.test("rejects unavailable Copilot thinking levels", async () => {
    const rejected = await copilotTurn("max");
    assert.equal(rejected.status, 422);
    assert.equal((await rejected.json()).error.code, "thinking_unavailable");
  });
  await t.test("rejects models unavailable to the account", async () => {
    const rejected = await call(`${route}/turns`, {
      method: "POST",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({
        provider: "github-copilot",
        model: "hidden",
        text: "Use a hidden model",
        credential: { accessToken: githubToken },
      }),
    });
    assert.equal(rejected.status, 422);
    assert.equal((await rejected.json()).error.code, "model_unavailable");
  });
  await t.test("rejects expired Copilot credentials", async () => {
    const rejected = await call("/providers/github-copilot/models", {
      method: "POST",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({ credential: { accessToken: githubToken, expiresAt: Date.now() - 1 } }),
    });
    assert.equal(rejected.status, 401);
    assert.equal((await rejected.json()).error.code, "provider_credential_expired");
  });
  await t.test("rejects denied credentials and requires the signed-in profile", async () => {
    const request = (profile?: string) =>
      call("/providers/github-copilot/models", {
        method: "POST",
        headers: profile ? { "x-grogu-profile": profile } : {},
        body: JSON.stringify({ credential: { accessToken: "denied-synthetic" } }),
      });
    const denied = await request(user.id);
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, "provider_auth_failed");
    assert.equal((await request()).status, 403);
  });
  await t.test("runs a chosen Copilot model with the selected reasoning", async () => {
    copilotSummary = "A public Copilot reasoning summary.";
    let chosenTrace: string;
    try {
      const chosen = await copilotTurn("high");
      assert.equal(chosen.status, 200);
      // The provider fetch runs while the NDJSON body streams.
      chosenTrace = await chosen.text();
    } finally {
      copilotSummary = undefined;
    }
    const chosenEvents = chosenTrace
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    // Background title work for this chat may also call Copilot; check the turn's own request.
    const chosenBody = copilotBodies.findLast(
      (body) => !JSON.stringify(body.input).includes(CONVERSATION_TITLE_PROMPT),
    );
    assert.equal(chosenBody?.model, "gpt-5.4");
    assert.equal(chosenBody?.reasoning?.effort, "high");
    assert.equal(chosenBody?.reasoning?.summary, "auto");
    const reasoning = chosenEvents.findIndex((event) => event.type === "reasoning");
    assert.ok(reasoning > 0, JSON.stringify(chosenEvents.map(({ type }) => type)));
    assert.equal(chosenEvents[reasoning].text, "A public Copilot reasoning summary.");
    assert.ok(reasoning < chosenEvents.findIndex((event) => event.type === "delta"));
    assert.equal(chosenEvents.at(-1)?.type, "done");
  });
  providerRequests.length = 0;
  for (const [providerName, label, credential] of [
    ["github-copilot", "Copilot", { accessToken: githubToken }],
    [
      "openai",
      "OpenAI",
      {
        accessToken: openaiToken,
        refreshToken: openaiRefresh,
        accountId,
        expiresAt,
        generation: 2,
      },
    ],
    ["anthropic", "Anthropic", { accessToken: anthropicKey }],
  ] as const) {
    const turn = (personal?: object) =>
      call(`${route}/turns`, {
        method: "POST",
        body: JSON.stringify({
          provider: providerName,
          text: `Test ${label} transport`,
          credential: personal,
        }),
        headers: { "x-grogu-profile": user.id },
      });
    const requestsBeforeCredential = providerRequests.length;
    assert.match(await (await turn()).text(), /provider_credential_required/);
    assert.equal(providerRequests.length, requestsBeforeCredential);
    const result = await turn(credential);
    assert.equal(result.status, 200);
    const trace = await result.text();
    assert.match(
      trace,
      /"type":"done"/,
      `${providerName}: ${trace}; ${providerRequests.map(({ endpoint }) => endpoint).join(", ")}`,
    );
    const transcript = await (await call(route)).json();
    assert.ok(transcript.chat.messages.at(-1).text.includes(`Canonical ${label} reply.`));
    if (providerName === "anthropic") {
      const usageEvents = trace
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.deepEqual(usageEvents.at(-2), {
        type: "usage",
        contextTokens: 3,
        inputTokens: 3,
        outputTokens: 1,
      });
      assert.deepEqual(transcript.usage, {
        contextTokens: 3,
        inputTokens: 3,
        outputTokens: 1,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      });
    }
  }
  assert.deepEqual(
    // The chosen-model turn just confirmed this Copilot account, so these turns may reuse it;
    // models.test.ts and runtime-auth.test.ts own that reuse window.
    providerRequests.filter(
      ({ endpoint }) =>
        !endpoint.endsWith("/models") && !endpoint.endsWith("/copilot_internal/user"),
    ),
    [
      {
        endpoint: "https://api.business.githubcopilot.com/responses",
        authorization: `Bearer ${rawGithubToken}`,
        account: null,
        key: null,
      },
      {
        endpoint: "https://chatgpt.com/backend-api/codex/responses",
        authorization: `Bearer ${openaiToken}`,
        account: accountId,
        key: null,
      },
      {
        endpoint: "https://api.anthropic.com/v1/messages",
        authorization: null,
        account: null,
        key: anthropicKey,
      },
    ],
  );
  assert.ok(!JSON.stringify(providerRequests).includes(fallback));
  await t.test("latest run tokens survive reload and omit unreported counters", async () => {
    for (const [reported, expected] of [
      [
        { input_tokens: 9, output_tokens: 3700 },
        { inputTokens: 9, outputTokens: 3700 },
      ],
      [{ input_tokens: 4, output_tokens: 0 }, { inputTokens: 4 }],
      [null, {}],
    ] as const) {
      copilotUsage = reported;
      const result = await call(`${route}/turns`, {
        method: "POST",
        headers: { "x-grogu-profile": user.id },
        body: JSON.stringify({
          provider: "github-copilot",
          text: "Report this run's tokens",
          credential: { accessToken: githubToken },
        }),
      });
      assert.equal(result.status, 200);
      const usageEvents = (await result.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(usageEvents.at(-1)?.type, "done");
      const saved = await (await reopened(route)).json();
      if (reported) {
        assert.deepEqual(usageEvents.at(-2), {
          type: "usage",
          contextTokens: reported.input_tokens,
          ...expected,
        });
        assert.deepEqual(saved.usage, {
          contextTokens: reported.input_tokens,
          ...expected,
          provider: "github-copilot",
          model: "gpt-5.3-codex",
        });
      } else {
        assert.ok(!usageEvents.some((event) => event.type === "usage"));
        assert.equal(saved.usage, undefined);
      }
    }
  });
  const active = await call(`${route}/turns`, {
    method: "POST",
    body: '{"provider":"sparky","text":"Hold the provider response open"}',
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(active.status, 200);
  assert.ok(active.body);
  const reader = active.body.getReader();
  const start = await reader.read();
  assert.ok(start.value);
  const { type, runId } = JSON.parse(new TextDecoder().decode(start.value));
  assert.equal(type, "start");
  await activeProvider.promise;
  const activeChats = await (await call("/chats")).json();
  assert.deepEqual(
    activeChats.chats.find((item: { id: string }) => item.id === interrupted.id)?.activeRun,
    { id: runId },
  );
  assert.ok(readActiveOpenClawAgentDatabaseLeasesReadOnly().length > 0);
  const steering = await call(`${route}/runs/${runId}/steer`, {
    method: "POST",
    body: JSON.stringify({ id: randomUUID(), text: "Queued during shutdown" }),
  });
  assert.equal(steering.status, 200);
  assert.deepEqual(await steering.json(), { queued: true });
  const closing = shutdown();
  try {
    let remaining = "";
    const decoder = new TextDecoder();
    for (let frame = await reader.read(); !frame.done; frame = await reader.read()) {
      remaining += decoder.decode(frame.value, { stream: true });
    }
    remaining += decoder.decode();
    assert.match(remaining, /"code":"interrupted"/);
    assert.doesNotMatch(remaining, /"type":"done"/);
    await providerDisconnected.promise;
  } finally {
    reader.releaseLock();
    await closing;
  }
  assert.deepEqual(readActiveOpenClawAgentDatabaseLeasesReadOnly(), []);
  const restart = await open();
  const history = await restart.call(route);
  assert.equal(history.status, 200);
  assert.doesNotMatch(JSON.stringify(await history.json()), /Queued during shutdown/);
  const rejected = await restart.call(`${route}/turns`, {
    method: "POST",
    body: JSON.stringify({ provider: "sparky", text: rejectedKeyPrompt }),
    headers: { "x-grogu-profile": user.id },
  });
  assert.equal(rejected.status, 200);
  const rejectedStream = await rejected.text();
  assert.match(rejectedStream, /"code":"provider_rejected"/, rejectedStream);
  assert.doesNotMatch(rejectedStream, /operation_failed|Invalid API key/);
  const canonicalRun = options.turns.run.bind(options.turns);
  options.turns.run = async (turn) => {
    try {
      await canonicalRun(turn);
    } finally {
      if (turn.input.text === offlinePrompt) {
        offlineSettled.resolve();
      }
      if (turn.input.text === failedOfflinePrompt) {
        failedOfflineSettled.resolve();
      }
    }
  };
  const { chat: offline } = await (
    await restart.call("/chats", { method: "POST", body: "{}" })
  ).json();
  const offlineRoute = `/chats/${offline.id}`;
  const offlineResponse = await restart.call(`${offlineRoute}/turns`, {
    method: "POST",
    body: JSON.stringify({ provider: "sparky", text: offlinePrompt }),
    headers: { "x-grogu-profile": user.id, "x-proof-disconnect": "yes" },
  });
  assert.equal(offlineResponse.status, 200);
  const offlineReader = offlineResponse.body!.getReader();
  const offlineStart = JSON.parse(new TextDecoder().decode((await offlineReader.read()).value));
  assert.equal(offlineStart.type, "start");
  await offlineProvider.promise;
  await offlineReader.cancel();
  await offlineDisconnected.promise;
  const detached = await (await restart.call(offlineRoute)).json();
  offlineRelease.resolve();
  await offlineSettled.promise;
  try {
    const savedOffline = await (await reopened(offlineRoute)).json();
    assert.ok(
      savedOffline.chat.messages.some(
        (message: { role: string; text: string }) =>
          message.role === "user" && message.text === offlinePrompt,
      ),
    );
    assert.equal(savedOffline.chat.messages.at(-1)?.status, "complete");
    assert.match(savedOffline.chat.messages.at(-1)?.text, /Committed synthetic answer\./);
    assert.deepEqual(detached.activeRun, { id: offlineStart.runId });

    const { chat: failedOffline } = await (
      await restart.call("/chats", { method: "POST", body: "{}" })
    ).json();
    const failedRoute = `/chats/${failedOffline.id}`;
    const failedResponse = await restart.call(`${failedRoute}/turns`, {
      method: "POST",
      body: JSON.stringify({ provider: "sparky", text: failedOfflinePrompt }),
      headers: { "x-grogu-profile": user.id, "x-proof-disconnect": "failure" },
    });
    const failedReader = failedResponse.body!.getReader();
    assert.equal(
      JSON.parse(new TextDecoder().decode((await failedReader.read()).value)).type,
      "start",
    );
    await failedOfflineProvider.promise;
    await failedReader.cancel();
    await failedOfflineDisconnected.promise;
    failedOfflineRelease.resolve();
    await failedOfflineSettled.promise;
    const failedHistory = await (await reopened(failedRoute)).json();
    const failure = failedHistory.chat.messages.at(-1);
    assert.equal(failure.role, "assistant");
    assert.equal(failure.status, "failed");
    assert.equal(
      failure.text,
      "Sparky did not accept the service key. Choose another model, or ask the server operator to check Sparky.",
    );
    assert.doesNotMatch(JSON.stringify(failedHistory), /synthetic-private-error|Invalid API key/);
  } finally {
    await restart.shutdown();
  }
  await reopenedShutdown();
  assert.equal(sendNotification.mock.callCount(), 2);
  for (const notification of sendNotification.mock.calls) {
    assert.deepEqual(JSON.parse(String(notification.arguments[1])), { tag: "issue-report" });
  }
  const plaintextMarkers = [
    suffix,
    "Reply briefly",
    "Committed synthetic answer.",
    "synthetic-report-secret-123456",
    "Scoped widget body",
    "Synthetic widget",
    sourceUrl,
    "Family source evidence.",
    offlinePrompt,
  ];
  for (const filePath of await storedFilePaths(stateDir)) {
    const bytes = await readFile(filePath);
    for (const marker of plaintextMarkers) {
      assert.ok(!bytes.includes(marker), `plaintext marker persisted in ${filePath}`);
    }
  }
  fixtureCompleted = true;
}

void test("Family rate limits separate busy Sparky from personal plan limits", () => {
  const limited = (provider: string) =>
    publicError(
      new Error("Run failed", {
        cause: new FailoverError("Concurrency limit reached for this token owner", {
          reason: "rate_limit",
          provider,
        }),
      }),
    ).code;
  assert.equal(limited("sparky"), "provider_busy");
  assert.equal(limited("github-copilot"), "provider_rate_limited");
});

void test("An in-flight session capability stops when its profile is merged", async (t) => {
  const stateDir = path.resolve(".artifacts", `protected-merge-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const origin = "https://family.example";
  const expiresAt = Date.now() + 120_000;
  let staleAuthorityAccepted = false;
  const app = createProtectedHttp({
    origin,
    accessIssuer: "https://synthetic.example",
    directory: { issuer: "https://synthetic.example", allowedSubjects: [] },
    stateDir,
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => {
      const subject = request.headers.get("cookie") ?? "";
      return {
        issuer: "https://synthetic.example",
        subject,
        kind: "human",
        expiresAt,
        sessionId: createHash("sha256").update(subject).digest("hex"),
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [{ provider: "anthropic", id: "synthetic", label: "Synthetic only" }],
      async run(turn) {
        entered.resolve();
        await release.promise;
        turn.sessionAccess.assertCurrent();
        staleAuthorityAccepted = true;
        await turn.sessionAccess.resolve({
          action: "history",
          requesterSessionKey: turn.target.sessionKey,
          reference: turn.id,
        });
        await turn.delta("Must not cross the profile merge.");
      },
      async steer() {
        assert.fail("Unexpected steering.");
      },
    },
  });
  const call = (subject: string, route: string, init?: RequestInit) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: subject,
          "content-type": "application/json",
          ...init?.headers,
        },
      }),
    );
  const alice = (await (await call("alice", "/me")).json()).user;
  const bob = (await (await call("bob", "/me")).json()).user;
  const created = await call("alice", "/chats", {
    method: "POST",
    body: '{"title":"Alice private"}',
  });
  const createdBody = await created.json();
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const { chat } = createdBody;
  const turn = await call("alice", `/chats/${chat.id}/turns`, {
    method: "POST",
    headers: { "x-grogu-profile": alice.id },
    body: '{"provider":"anthropic","text":"Hello","credential":{"accessToken":"synthetic-only"}}',
  });
  assert.equal(turn.status, 200);
  await entered.promise;
  await mergeCanonicalUserProfiles(alice.id, bob.id, {
    env: {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_PROTECTED_STORAGE_KEY_FILE: sqliteEncryptionKeyFile,
    },
  });
  release.resolve();
  const events = await turn.text();
  assert.equal(staleAuthorityAccepted, false);
  assert.match(events, /"type":"error"/);
  assert.doesNotMatch(events, /Must not cross the profile merge|"type":"done"/);
});

void test("a member at full storage can still sign in before Main exists", async (t) => {
  const stateDir = path.resolve(".artifacts", `me-full-storage-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://full.example";
  const issuer = "https://identity.example";
  const expiresAt = Date.now() + 120_000;
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: ["bob"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async () => ({
      issuer,
      subject: "bob",
      kind: "human" as const,
      sessionId: "bob",
      expiresAt,
      assertCurrent() {},
      async revalidate() {},
    }),
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 2_000, userBytes: 1_000, freeFloorBytes: 1 },
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("Sign-in proof does not run an agent.");
      },
      async steer() {
        assert.fail("Sign-in proof does not steer an agent.");
      },
    },
  });
  t.after(() => app.shutdown());
  assert.equal(await addProtectedSubject(stateDir, { issuer, subject: "bob" }), "added");
  const call = (route: string) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        headers: { origin, cookie: "synthetic=bob", "content-type": "application/json" },
      }),
    );
  const me = await call("/me");
  assert.equal(me.status, 200, await me.clone().text());
  assert.equal(typeof (await me.json()).user.id, "string");
  const storage = await call("/storage/chats");
  assert.equal(storage.status, 200, await storage.clone().text());
  assert.deepEqual((await storage.json()).chats, []);
});

void test("automation definitions consume member and global storage quota", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-quota-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://quota.example";
  const expiresAt = Date.now() + 120_000;
  const options = {
    origin,
    stateDir,
    accessIssuer: "https://identity.example",
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie")?.slice("synthetic=".length);
      if (subject !== "alice" && subject !== "bob") {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer: "https://identity.example",
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    agentExtensions: [protectedResearchAgent],
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("Automation quota proof does not run an agent.");
      },
      async steer() {
        assert.fail("Automation quota proof does not steer an agent.");
      },
    },
  };
  const fetchFrom =
    (target: ReturnType<typeof createProtectedHttp>) =>
    (subject: string, route: string, init?: RequestInit) =>
      target.fetch(
        new Request(`${origin}/api/protected/v1${route}`, {
          ...init,
          headers: mergeRequestHeaders(
            { origin, cookie: `synthetic=${subject}`, "content-type": "application/json" },
            init?.headers,
          ),
        }),
      );
  // A member's first /me creates base state; budget the definitions on top of it.
  const setup = createProtectedHttp(options);
  const setupCall = fetchFrom(setup);
  const used: Record<string, number> = {};
  let bob: { id: string } | undefined;
  for (const subject of ["alice", "bob"]) {
    assert.equal(
      await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject }),
      "added",
    );
    const me = await (await setupCall(subject, "/me")).json();
    bob = subject === "bob" ? me.user : bob;
    used[subject] = (await (await setupCall(subject, "/storage/chats")).json()).usedBytes;
  }
  await setup.shutdown();
  assert.ok(bob);
  const baseBytes = Math.max(used.alice!, used.bob!);
  const app = createProtectedHttp({
    ...options,
    storageLimits: {
      globalBytes: used.alice! + used.bob! + 12_000,
      userBytes: baseBytes + 8_000,
      freeFloorBytes: 1,
    },
  });
  t.after(() => app.shutdown());
  const call = fetchFrom(app);
  const draft = {
    name: "Synthetic quota test",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const firstCreated = await call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(firstCreated.status, 201, await firstCreated.clone().text());
  const firstAutomation = (await firstCreated.json()).automation;

  const secondAliceCreate = await call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(secondAliceCreate.status, 413);
  assert.equal((await secondAliceCreate.json()).error.code, "quota_exceeded");

  const firstBobCreate = await call("bob", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(firstBobCreate.status, 201);
  const bobAutomation = (await firstBobCreate.json()).automation;

  const secondBobCreate = await call("bob", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(secondBobCreate.status, 413);
  assert.equal((await secondBobCreate.json()).error.code, "quota_exceeded");

  const oversizedPatch = await call("alice", `/automations/${firstAutomation.id}`, {
    method: "PATCH",
    headers: { "if-match": firstAutomation.version },
    body: JSON.stringify({ instructions: "x".repeat(6_000) }),
  });
  assert.equal(oversizedPatch.status, 413);
  assert.equal((await oversizedPatch.json()).error.code, "quota_exceeded");
  const unchanged = await call("alice", `/automations/${firstAutomation.id}`);
  const unchangedAutomation = (await unchanged.json()).automation;
  assert.equal(unchangedAutomation.version, firstAutomation.version);
  assert.equal(unchangedAutomation.instructions, draft.instructions);

  await app.startAutomations(() => {});
  const legacyCatalog = await (await call("alice", "/automations/catalog")).json();
  assert.equal(legacyCatalog.capabilities.automations.delete, undefined);
  const deleteCatalog = await (
    await call("alice", "/automations/catalog", {
      headers: { "x-alcove-capabilities": "automation-delete-v1" },
    })
  ).json();
  assert.equal(deleteCatalog.capabilities.automations.delete, true);
  const binding = await bindProtectedAutomationJobWithAdmission(
    captureProtectedStateWorkerContext(stateDir),
    {
      profileId: bob.id,
      automationId: bobAutomation.id,
      jobId: randomUUID(),
      definitionRevision: Number(bobAutomation.version),
      now: Date.now(),
    },
    { profileId: bob.id, assertCurrent() {} },
  );
  assert.equal(binding.status, "bound");
  const boundDelete = await call("bob", `/automations/${bobAutomation.id}?deleteRunChats=true`, {
    method: "DELETE",
    headers: {
      "if-match": bobAutomation.version,
      "x-alcove-capabilities": "automation-delete-run-chats-v1",
    },
  });
  assert.equal(boundDelete.status, 409);
  assert.equal((await boundDelete.json()).error.code, "automation_busy");
  const route = `/automations/${firstAutomation.id}`;
  const deleteAutomation = (subject: string, version?: string) =>
    call(subject, route, {
      method: "DELETE",
      headers: version === undefined ? {} : { "if-match": version },
    });
  assert.equal((await deleteAutomation("alice")).status, 428);
  assert.equal((await deleteAutomation("bob", firstAutomation.version)).status, 404);
  const staleDelete = await deleteAutomation("alice", "999");
  assert.equal(staleDelete.status, 412);
  assert.equal((await staleDelete.json()).error.code, "version_mismatch");
  assert.equal((await deleteAutomation("alice", firstAutomation.version)).status, 204);
  assert.equal((await deleteAutomation("alice", firstAutomation.version)).status, 404);
  const replacement = await call("alice", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(replacement.status, 201);

  const withoutStorageLimits = createProtectedHttp(options);
  t.after(() => withoutStorageLimits.shutdown());
  const catalogWithoutLimits = await withoutStorageLimits.fetch(
    new Request(`${origin}/api/protected/v1/automations/catalog`, {
      headers: { origin, cookie: "synthetic=alice" },
    }),
  );
  const disabledCatalog = await catalogWithoutLimits.json();
  assert.equal(disabledCatalog.capabilities.automations.list, false);
  assert.equal(disabledCatalog.capabilities.automations.create, false);
  const disabledCreate = await withoutStorageLimits.fetch(
    new Request(`${origin}/api/protected/v1/automations`, {
      method: "POST",
      headers: {
        origin,
        cookie: "synthetic=alice",
        "content-type": "application/json",
      },
      body: JSON.stringify(draft),
    }),
  );
  assert.equal(disabledCreate.status, 404);
});

void test("owner automation inventory lists every person's automations behind its capability", async (t) => {
  const stateDir = path.resolve(".artifacts", `owner-automation-inventory-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://inventory.example";
  const issuer = "https://identity.example";
  const expiresAt = Date.now() + 120_000;
  const alice = "00000000-0000-4000-8000-0000000000a1";
  const bob = "00000000-0000-4000-8000-0000000000b2";
  await migrateProtectedSubjects(stateDir, { issuer, subjects: [alice, bob] });
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    ownerSubject: alice,
    directory: { issuer, allowedSubjects: [alice, bob] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie")?.slice("synthetic=".length);
      if (subject !== alice && subject !== bob) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    agentExtensions: [protectedResearchAgent],
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 1_000_000, userBytes: 500_000, freeFloorBytes: 1 },
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("The automation inventory does not run an agent.");
      },
      async steer() {
        assert.fail("The automation inventory does not steer an agent.");
      },
    },
  });
  t.after(() => app.shutdown());
  const inventoryCapabilities = `feedback-v1, owner-usage-v2, ${PROTECTED_OWNER_AUTOMATION_INVENTORY_CAPABILITY}`;
  const call = (subject: string, route: string, init?: RequestInit) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: mergeRequestHeaders(
          { origin, cookie: `synthetic=${subject}`, "content-type": "application/json" },
          init?.headers,
        ),
      }),
    );
  for (const subject of [alice, bob]) {
    const user = (await (await call(subject, "/me")).json()).user;
    const named = await call(subject, "/account/name", {
      method: "PUT",
      headers: { "x-grogu-profile": user.id },
      body: JSON.stringify({ displayName: "Synthetic person" }),
    });
    assert.equal(named.status, 200, await named.text());
  }
  const draft = {
    name: "Synthetic inventory",
    instructions: "Synthetic private instructions must stay private.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const created: Record<string, string> = {};
  for (const subject of [alice, bob]) {
    const response = await call(subject, "/automations", {
      method: "POST",
      body: JSON.stringify({ ...draft, name: `${draft.name} ${subject.slice(-2)}` }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    created[subject] = (await response.json()).automation.id;
  }
  const { people } = await (
    await call(alice, "/admin/people", {
      headers: { "x-alcove-capabilities": inventoryCapabilities },
    })
  ).json();
  const personBySubject = new Map(
    people.map((person: { subject: string; id: string }) => [person.subject, person.id]),
  );

  const legacyMe = await (
    await call(alice, "/me", {
      headers: { "x-alcove-capabilities": "feedback-v1, owner-usage-v2" },
    })
  ).json();
  assert.equal("ownerAutomationInventory" in legacyMe.capabilities, false);
  const me = await (
    await call(alice, "/me", { headers: { "x-alcove-capabilities": inventoryCapabilities } })
  ).json();
  assert.equal(me.capabilities.ownerAutomationInventory, true);
  const memberMe = await (
    await call(bob, "/me", { headers: { "x-alcove-capabilities": inventoryCapabilities } })
  ).json();
  assert.equal("ownerAutomationInventory" in memberMe.capabilities, false);

  assert.equal(
    (
      await call(alice, "/admin/automations", {
        headers: { "x-alcove-capabilities": "feedback-v1, owner-usage-v2" },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call(bob, "/admin/automations", {
        headers: { "x-alcove-capabilities": inventoryCapabilities },
      })
    ).status,
    403,
  );
  for (const query of [
    "?cursor=not-a-uuid",
    "?other=1",
    `?cursor=${created[alice]}&cursor=${created[bob]}`,
  ]) {
    assert.equal(
      (
        await call(alice, `/admin/automations${query}`, {
          headers: { "x-alcove-capabilities": inventoryCapabilities },
        })
      ).status,
      400,
    );
  }

  const response = await call(alice, "/admin/automations", {
    headers: { "x-alcove-capabilities": inventoryCapabilities },
  });
  assert.equal(response.status, 200, await response.clone().text());
  const text = await response.clone().text();
  assert.doesNotMatch(text, /Synthetic private instructions|Only when there is|accountGrantId/u);
  const inventory: unknown = await response.json();
  assert.ok(Value.Check(ProtectedOwnerAutomationInventoryResponseSchema, inventory));
  assert.equal(inventory.total, 2);
  assert.equal(inventory.active, 0);
  assert.equal(inventory.paused, 2);
  assert.equal(inventory.nextCursor, null);
  const ordered = [created[alice]!, created[bob]!].toSorted();
  assert.deepEqual(
    inventory.items.map((item) => item.id),
    ordered,
  );
  for (const subject of [alice, bob]) {
    const item: ProtectedOwnerAutomationInventoryItem | undefined = inventory.items.find(
      (entry) => entry.id === created[subject],
    );
    assert.equal(item?.person.id, personBySubject.get(subject));
    assert.equal(item?.name, `${draft.name} ${subject.slice(-2)}`);
    assert.equal(item?.state, "paused");
    assert.deepEqual(item?.schedule, draft.schedule);
    assert.deepEqual(item?.model, draft.model);
    assert.equal(item?.lastRun, null);
  }
  const next = await call(alice, `/admin/automations?cursor=${ordered[0]}`, {
    headers: { "x-alcove-capabilities": inventoryCapabilities },
  });
  assert.equal(next.status, 200);
  assert.deepEqual(
    ((await next.json()) as { items: { id: string }[] }).items.map((item) => item.id),
    [ordered[1]],
  );
});

void test("automation deletion opts in to owned run chats and retries failed cleanup", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-delete-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  protectedTestStateDirs.add(stateDir);
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://delete.example";
  const issuer = "https://identity.example";
  for (const subject of ["alice", "bob"]) {
    await addProtectedSubject(stateDir, { issuer, subject });
  }
  const expiresAt = Date.now() + 120_000;
  const usersRoot = await root(stateDir);
  const options = {
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: ["alice", "bob"] },
    usersRoot,
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie");
      if (subject !== "alice" && subject !== "bob") {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: 20,
    maxFileBytes: 64_000,
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("Deletion does not run an agent.");
      },
      async steer() {
        assert.fail("Deletion does not steer an agent.");
      },
    },
  };
  const app = createProtectedHttp({
    ...options,
    storageLimits: { globalBytes: 1_000_000, userBytes: 500_000, freeFloorBytes: 1 },
  });
  t.after(() => app.shutdown());
  const call = (subject: string, route: string, init?: RequestInit) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: subject,
          "x-alcove-capabilities": "automation-delete-run-chats-v1, automation-runs-v1",
          "content-type": "application/json",
          ...init?.headers,
        },
      }),
    );
  const alice = (await (await call("alice", "/me")).json()).user;
  const bob = (await (await call("bob", "/me")).json()).user;
  await app.startAutomations(() => {});
  const createAutomation = async () => {
    const response = await call("alice", "/automations", {
      method: "POST",
      body: JSON.stringify({
        name: "Delete proof",
        instructions: "Use synthetic data.",
        whenToNotify: "When useful.",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic-sparky" },
        schedule: { kind: "every", everyMs: 60_000 },
      }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).automation as { id: string; version: string };
  };
  const chats = createProtectedChats({ ...options, agentCatalog: createProtectedAgentCatalog() });
  const authority = { profileId: alice.id, assertCurrent() {} };
  const runChat = (automationId: string, profileId = alice.id) =>
    chats.create({ ...authority, profileId }, "Run proof", "grogu", undefined, {
      chatId: randomUUID(),
      automationId,
    });
  const first = await createAutomation();
  const kept = await runChat(first.id);
  const second = await createAutomation();
  const target = `/automations/${second.id}`;
  const previous = await runChat(second.id);
  const blocked = await runChat(second.id);
  const foreign = await runChat(second.id, bob.id);
  const ordinary = await chats.create(authority, "Member chat");
  const draft = await chats.create(authority, "Authoring draft", "grogu", {
    kind: "automation",
    automationId: second.id,
  });
  const gone = await runChat(second.id);
  assert.equal(
    (
      await call("alice", `/chats/${gone.id}`, {
        method: "DELETE",
        headers: { "if-match": gone.version },
      })
    ).status,
    204,
  );
  const preview = await call("alice", `${target}/delete-preview`);
  const previewBody = await preview.json();
  assert.equal(preview.status, 200);
  assert.ok(Value.Check(ProtectedAutomationDeletePreviewSchema, previewBody));
  assert.deepEqual(previewBody, { version: second.version, runChatCount: 2 });
  assert.equal((await call("bob", `${target}/delete-preview`)).status, 404);
  assert.equal(
    (
      await call("alice", `${target}/delete-preview`, {
        headers: { "x-alcove-capabilities": "" },
      })
    ).status,
    404,
  );
  const remove = (
    version?: string,
    query = "?deleteRunChats=true",
    subject = "alice",
    capabilities = "automation-delete-run-chats-v1",
  ) =>
    call(subject, `${target}${query}`, {
      method: "DELETE",
      headers: {
        ...(version === undefined ? {} : { "if-match": version }),
        "x-alcove-capabilities": capabilities,
      },
    });
  assert.equal((await remove()).status, 428);
  assert.equal((await remove("stale")).status, 412);
  assert.equal((await remove(second.version, "?deleteRunChats=true", "bob")).status, 404);
  assert.equal((await remove(second.version, "?deleteRunChats=true", "alice", "")).status, 409);
  assert.equal((await remove(second.version, "?deleteRunChats=yes")).status, 400);
  assert.equal(
    (await remove(second.version, "?deleteRunChats=true&deleteRunChats=false")).status,
    400,
  );
  assert.equal((await chats.automationRunChats(authority, second.id)).length, 2);

  const userDirectory = path.join(stateDir, authorizedUserFilesDirectory(alice.id));
  await mkdir(path.join(userDirectory, "chats"), { recursive: true, mode: 0o700 });
  const external = path.join(stateDir, "external-proof");
  await mkdir(external);
  await writeFile(path.join(external, "keep"), "must remain");
  const blockedDirectory = path.join(userDirectory, "chats", blocked.id);
  await symlink(external, blockedDirectory, "dir");
  const failed = await remove(second.version);
  assert.notEqual(failed.status, 204);
  assert.equal((await call("alice", target)).status, 200);
  assert.ok((await chats.automationRunChats(authority, second.id)).length > 0);
  assert.equal(await readFile(path.join(external, "keep"), "utf8"), "must remain");
  await rm(blockedDirectory);
  assert.equal((await remove(second.version)).status, 204);
  assert.equal((await call("alice", target)).status, 404);
  assert.equal((await call("alice", `/chats/${previous.id}`)).status, 404);
  assert.equal((await call("alice", `/chats/${blocked.id}`)).status, 404);
  for (const chat of [kept, ordinary, draft]) {
    assert.equal((await call("alice", `/chats/${chat.id}`)).status, 200);
  }
  assert.equal((await call("bob", `/chats/${foreign.id}`)).status, 200);
  assert.equal(
    (
      await call("alice", `/automations/${first.id}`, {
        method: "DELETE",
        headers: { "if-match": first.version },
      })
    ).status,
    204,
  );
  assert.equal((await call("alice", `/chats/${kept.id}`)).status, 200);
});

void test("the owner sets member storage limits and is exempt from them", async (t) => {
  const stateDir = path.resolve(".artifacts", `storage-limit-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://limits.example";
  const issuer = "https://identity.example";
  const expiresAt = Date.now() + 120_000;
  const MiB = 1024 * 1024;
  const options = {
    origin,
    stateDir,
    accessIssuer: issuer,
    ownerSubject: "alice",
    directory: { issuer, allowedSubjects: ["alice", "bob"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie")?.slice("synthetic=".length);
      if (subject !== "alice" && subject !== "bob") {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer,
        subject,
        kind: "human" as const,
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    agentExtensions: [protectedResearchAgent],
    maxChatsPerUser: 3,
    maxFileBytes: 64_000,
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
        },
      ],
      async run() {
        assert.fail("Storage limit proof does not run an agent.");
      },
      async steer() {
        assert.fail("Storage limit proof does not steer an agent.");
      },
    },
  };
  const app = createProtectedHttp({
    ...options,
    storageLimits: { globalBytes: 64 * MiB, userBytes: 32 * MiB, freeFloorBytes: 1 },
  });
  t.after(() => app.shutdown());
  const fetchFrom = (target: typeof app) => (subject: string, route: string, init?: RequestInit) =>
    target.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: `synthetic=${subject}`,
          "content-type": "application/json",
          ...init?.headers,
        },
      }),
    );
  const call = fetchFrom(app);
  for (const subject of ["alice", "bob"]) {
    assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
    await call(subject, "/me");
  }
  const people = (await (await call("alice", "/admin/people")).json()).people as {
    id: string;
    subject?: string;
  }[];
  const bobId = people.find((person) => person.subject === "bob")!.id;
  const aliceId = people.find((person) => person.subject === "alice")!.id;
  const route = (id: string) => `/admin/people/${id}/storage-limit`;
  const errorCode = async (response: Response) => (await response.json()).error.code;

  assert.equal((await call("bob", route(bobId))).status, 403);
  const initial = await (await call("alice", route(bobId))).json();
  assert.deepEqual(
    { ...initial, usedBytes: typeof initial.usedBytes },
    {
      usedBytes: "number",
      limitBytes: 32 * MiB,
      defaultLimitBytes: 32 * MiB,
      customLimitBytes: null,
      exempt: false,
      minLimitBytes: 16 * MiB,
      maxLimitBytes: 64 * MiB,
      version: "default",
    },
  );
  const put = (id: string, value: unknown, version?: string) =>
    call("alice", route(id), {
      method: "PUT",
      headers: version ? { "if-match": version } : {},
      body: JSON.stringify(value),
    });
  const missingVersion = await put(bobId, { limitBytes: 20 * MiB });
  assert.equal(missingVersion.status, 428);
  assert.equal(await errorCode(missingVersion), "version_required");
  for (const value of [
    { limitBytes: 1 },
    { limitBytes: 65 * MiB },
    { limitBytes: 20 * MiB, x: 1 },
  ]) {
    const rejected = await put(bobId, value, "default");
    assert.equal(rejected.status, 400);
    assert.equal(await errorCode(rejected), "invalid_limit");
  }
  const updated = await put(bobId, { limitBytes: 20 * MiB }, initial.version);
  assert.equal(updated.status, 200);
  const custom = await updated.json();
  assert.equal(custom.limitBytes, 20 * MiB);
  assert.equal(custom.customLimitBytes, 20 * MiB);
  assert.notEqual(custom.version, initial.version);
  const stale = await put(bobId, { limitBytes: 24 * MiB }, initial.version);
  assert.equal(stale.status, 409);
  assert.equal(await errorCode(stale), "version_conflict");

  // Quota admission and the member's storage view read the same effective limit.
  assert.equal((await (await call("bob", "/storage/chats")).json()).limitBytes, 20 * MiB);
  assert.equal((await (await call("alice", "/storage/chats")).json()).limitBytes, null);

  const owner = await (await call("alice", route(aliceId))).json();
  assert.equal(owner.exempt, true);
  assert.equal(owner.limitBytes, null);
  const exempt = await put(aliceId, { limitBytes: 20 * MiB }, owner.version);
  assert.equal(exempt.status, 409);
  assert.equal(await errorCode(exempt), "limit_exempt");

  const reset = await call("alice", route(bobId), {
    method: "DELETE",
    headers: { "if-match": custom.version },
  });
  assert.equal(reset.status, 200);
  const restored = await reset.json();
  assert.equal(restored.customLimitBytes, null);
  assert.equal(restored.limitBytes, 32 * MiB);
  const unknown = await call("alice", route(randomUUID()));
  assert.equal(unknown.status, 404);
  assert.equal(await errorCode(unknown), "person_not_found");

  // With a tiny budget above each member's base state, the owner can exceed both limits;
  // members then see the shared-budget reason.
  const used = async (id: string) =>
    (await (await call("alice", route(id))).json()).usedBytes as number;
  const aliceUsed = await used(aliceId);
  const bobUsed = await used(bobId);
  const small = createProtectedHttp({
    ...options,
    storageLimits: {
      globalBytes: aliceUsed + bobUsed + 12_000,
      userBytes: Math.max(aliceUsed, bobUsed) + 8_000,
      freeFloorBytes: 1,
    },
  });
  t.after(() => small.shutdown());
  const smallCall = fetchFrom(small);
  const draft = {
    name: "Synthetic limit test",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky", id: "synthetic-sparky" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  for (let index = 0; index < 3; index += 1) {
    const created = await smallCall("alice", "/automations", {
      method: "POST",
      body: JSON.stringify(draft),
    });
    assert.equal(created.status, 201);
  }
  const blocked = await smallCall("bob", "/automations", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  assert.equal(blocked.status, 413);
  const blockedError = (await blocked.json()).error;
  assert.equal(blockedError.code, "quota_exceeded");
  assert.match(blockedError.message, /shared storage/u);
});

void test("automation setup uses an eligible chat model without changing the saved run model", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-setup-model-${randomUUID()}`);
  const usersDir = path.join(stateDir, "users");
  await mkdir(usersDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});

  const origin = "https://authoring.example";
  const issuer = "https://identity.example";
  const subject = randomUUID();
  const expiresAt = Date.now() + 120_000;
  assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
  const setupModel = { provider: "openai", id: "synthetic-openai" } as const;
  const scheduledModel = { provider: "sparky", id: "synthetic-sparky" } as const;
  const usedModels: Pick<ProtectedModel, "provider" | "id">[] = [];
  const app = createProtectedHttp({
    origin,
    stateDir,
    accessIssuer: issuer,
    directory: { issuer, allowedSubjects: [subject] },
    usersRoot: await root(usersDir),
    verifyIdentity: async (request) => {
      assert.equal(request.headers.get("cookie"), `synthetic=${subject}`);
      return {
        issuer,
        subject,
        kind: "human",
        sessionId: subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    maxChatsPerUser: 5,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 4_000_000, userBytes: 2_000_000, freeFloorBytes: 1 },
    turns: {
      models: [
        {
          ...scheduledModel,
          label: "Synthetic Sparky",
          thinking: { levels: ["low"], default: "low" },
        },
        { ...setupModel, label: "Synthetic OpenAI" },
      ],
      async run(turn) {
        const { provider, model } = turn.input;
        usedModels.push({ provider, id: model });
        const tools = turn.automationDraft;
        assert.ok(tools);
        assert.equal((await tools.save({ draftRevision: "1" })).status, "saved");
        const reply = "Saved for review.";
        await turn.delta(reply);
        await appendTranscriptMessages(
          { ...turn.target, sessionId: turn.id },
          {
            messages: [
              { message: { role: "user", content: turn.input.text, timestamp: Date.now() } },
              {
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: reply }],
                  api: "openai-completions",
                  provider,
                  model,
                  usage: makeZeroUsageSnapshot(),
                  stopReason: "stop",
                  timestamp: Date.now(),
                },
              },
            ],
          },
        );
      },
      async steer() {
        assert.fail("This setup proof does not steer a turn.");
      },
    },
  });
  t.after(() => app.shutdown());
  const legacy = "automations-chat-v1, automations-authoring-v1";
  const negotiated = `${legacy}, automation-authoring-models-v1`;
  let profileId: string | undefined;
  const call = (route: string, init?: RequestInit, capabilities = negotiated) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: `synthetic=${subject}`,
          "content-type": "application/json",
          "x-alcove-capabilities": capabilities,
          ...(profileId ? { "x-grogu-profile": profileId } : {}),
        },
      }),
    );
  const me = await call("/me");
  assert.equal(me.status, 200, await me.clone().text());
  profileId = (await me.json()).user.id;
  const draft = {
    name: "Synthetic project updates",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: scheduledModel,
    schedule: { kind: "every", everyMs: 60_000 },
  } satisfies ProtectedAutomationDraft;
  const created = await call("/automations", { method: "POST", body: JSON.stringify(draft) });
  assert.equal(created.status, 201, await created.clone().text());
  const { automation } = await created.json();
  const opened = await call(`/automations/${automation.id}/authoring`, { method: "POST" });
  assert.equal(opened.status, 201, await opened.clone().text());
  const { chat } = await opened.json();
  const turn = (
    selection: Pick<ProtectedAuthoringTurnRequest, "provider" | "model" | "credential">,
    capabilities = negotiated,
  ) =>
    call(
      `/chats/${chat.id}/turns`,
      {
        method: "POST",
        body: JSON.stringify({
          ...selection,
          text: "Save this draft with the revised name.",
          authoring: {
            draft: { ...draft, name: "Revised project updates" },
            draftRevision: "1",
            automationVersion: automation.version,
          },
        }),
      },
      capabilities,
    );
  const unconnected = await turn({ provider: "github-copilot", model: "synthetic-copilot" });
  assert.equal(unconnected.status, 401);
  assert.equal((await unconnected.json()).error.code, "provider_credential_required");
  const selection = {
    provider: setupModel.provider,
    model: setupModel.id,
    credential: { accessToken: "synthetic-openai-credential" },
  };
  const notNegotiated = await turn(selection, legacy);
  assert.equal(notNegotiated.status, 409);
  assert.equal((await notNegotiated.json()).error.code, "authoring_required");
  const streamed = await turn(selection);
  const streamBody = await streamed.text();
  assert.equal(streamed.status, 200, streamBody);
  const events = streamBody
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ProtectedAuthoringTurnEvent);
  assert.equal(events.at(-1)?.type, "done", streamBody);
  assert.ok(events.some((event) => event.type === "automation-saved"));
  assert.deepEqual(usedModels, [setupModel]);
  const saved = await call(`/automations/${automation.id}`);
  assert.equal(saved.status, 200, await saved.clone().text());
  const savedRecord: unknown = await saved.json();
  assert.ok(Value.Check(ProtectedAutomationResponseSchema, savedRecord));
  assert.equal(savedRecord.automation.name, "Revised project updates");
  assert.equal(savedRecord.automation.enabled, false);
  assert.deepEqual(savedRecord.automation.model, scheduledModel);

  const catalog = async (capabilities: string) => {
    const response = await call("/automations/catalog", {}, capabilities);
    assert.equal(response.status, 200, await response.clone().text());
    const data: unknown = await response.json();
    assert.ok(Value.Check(ProtectedAutomationCatalogSchema, data));
    return data.capabilities.automations.chat;
  };
  assert.equal((await catalog(negotiated))?.authoringModels, true);
  assert.equal((await catalog(legacy))?.authoringModels, undefined);
  assert.equal(
    (await catalog("automations-chat-v1, automation-authoring-models-v1"))?.authoringModels,
    undefined,
  );
});

void test("automation authoring chats hold a server binding and save only the sent draft", async (t) => {
  const stateDir = path.resolve(".artifacts", `automation-authoring-${randomUUID()}`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await prepareProtectedSharedState(stateDir, () => {});
  const origin = "https://authoring.example";
  const expiresAt = Date.now() + 120_000;
  const routed: boolean[] = [];
  const away = Promise.withResolvers<void>();
  const writeReply = Promise.withResolvers<void>();
  const replyWritten = Promise.withResolvers<void>();
  const options: Parameters<typeof createProtectedHttp>[0] = {
    origin,
    stateDir,
    accessIssuer: "https://identity.example",
    directory: { issuer: "https://identity.example", allowedSubjects: ["alice", "bob"] },
    usersRoot: await root(stateDir),
    verifyIdentity: async (request: Request) => {
      const subject = request.headers.get("cookie")?.slice("synthetic=".length);
      if (subject !== "alice" && subject !== "bob") {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
      return {
        issuer: "https://identity.example",
        subject,
        kind: "human" as const,
        sessionId: request.headers.get("x-synthetic-session") ?? subject,
        expiresAt,
        assertCurrent() {},
        async revalidate() {},
      };
    },
    agentExtensions: [protectedResearchAgent],
    maxChatsPerUser: 10,
    maxFileBytes: 64_000,
    storageLimits: { globalBytes: 4_000_000, userBytes: 2_000_000, freeFloorBytes: 1 },
    turns: {
      models: [
        {
          provider: "sparky" as const,
          id: "synthetic-sparky",
          label: "Synthetic Sparky",
          thinking: { levels: ["low" as const], default: "low" as const },
          contextSizes: { options: [128_000, 256_000], default: 128_000 },
        },
      ],
      async run(turn) {
        routed.push(turn.routing !== undefined);
        const tools = turn.automationDraft;
        if (tools) {
          const current = turn.input.text.includes("update") ? await tools.read() : undefined;
          if (turn.input.text === "update while away") {
            away.resolve();
            await writeReply.promise;
          }
          // One model message may carry parallel tool calls; the bindings must order them.
          await Promise.all([
            current
              ? tools.update({ draft: { ...current.draft, name: "Revised by chat" } })
              : undefined,
            turn.input.text.includes("save")
              ? tools.save({ draftRevision: turn.input.text.match(/ (\d+)$/u)?.[1] })
              : undefined,
          ]);
        }
        const text = turn.input.text.includes("update") ? "I revised your draft." : "Done.";
        await turn.delta(text);
        await appendTranscriptMessages(
          { ...turn.target, sessionId: turn.id },
          {
            messages: [
              { message: { role: "user", content: turn.input.text, timestamp: Date.now() } },
              {
                message: {
                  role: "assistant",
                  content: [{ type: "text", text }],
                  api: "openai-completions",
                  provider: "sparky",
                  model: "synthetic-sparky",
                  usage: makeZeroUsageSnapshot(),
                  stopReason: "stop",
                  timestamp: Date.now(),
                },
              },
            ],
          },
        );
        if (turn.input.text === "update while away") {
          replyWritten.resolve();
        }
      },
      async steer() {
        assert.fail("Authoring proof does not steer an agent.");
      },
    },
  };
  let app = createProtectedHttp(options);
  t.after(async () => {
    writeReply.resolve();
    await app.shutdown();
  });
  const negotiated = "automations-chat-v1, automations-authoring-v1";
  const call = (subject: string, route: string, init?: RequestInit, capabilities = negotiated) =>
    app.fetch(
      new Request(`${origin}/api/protected/v1${route}`, {
        ...init,
        headers: {
          origin,
          cookie: `synthetic=${subject}`,
          "content-type": "application/json",
          "x-alcove-capabilities": capabilities,
          ...init?.headers,
        },
      }),
    );
  const profiles: Record<string, string> = {};
  for (const subject of ["alice", "bob"]) {
    assert.equal(
      await addProtectedSubject(stateDir, { issuer: "https://identity.example", subject }),
      "added",
    );
    profiles[subject] = (await (await call(subject, "/me")).json()).user.id;
  }
  const draft = {
    name: "Synthetic authoring draft",
    instructions: "Summarize public project updates.",
    whenToNotify: "Only when there is a meaningful update.",
    agentId: "grogu",
    model: { provider: "sparky" as const, id: "synthetic-sparky" },
    thinking: "low" as const,
    schedule: { kind: "every" as const, everyMs: 60_000 },
  };
  const turn = async (
    subject: string,
    chatId: string,
    text: string,
    authoring?: Record<string, unknown>,
    capabilities = negotiated,
  ) => {
    const response = await call(
      subject,
      `/chats/${chatId}/turns`,
      {
        method: "POST",
        headers: { "x-grogu-profile": profiles[subject]! },
        body: JSON.stringify({ provider: "sparky", text, ...(authoring ? { authoring } : {}) }),
      },
      capabilities,
    );
    const raw = await response.text();
    if (response.status !== 200) {
      const events: ProtectedAuthoringTurnEvent[] = [];
      return { status: response.status, code: JSON.parse(raw).error.code as string, events };
    }
    const events = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ProtectedAuthoringTurnEvent);
    return { status: 200, code: undefined, events };
  };
  const ofType = <T extends ProtectedAuthoringTurnEvent["type"]>(
    events: ProtectedAuthoringTurnEvent[],
    type: T,
  ) =>
    events.filter(
      (event): event is Extract<ProtectedAuthoringTurnEvent, { type: T }> => event.type === type,
    );
  const listAutomations = async () =>
    (await (await call("alice", "/automations")).json()).automations as { id: string }[];

  const plainCatalog = await (
    await call("alice", "/automations/catalog", {}, "automations-chat-v1")
  ).json();
  assert.equal(plainCatalog.capabilities.automations.chat.authoring, undefined);
  const catalog = await (await call("alice", "/automations/catalog")).json();
  assert.equal(catalog.capabilities.automations.chat.authoring, true);
  assert.equal(
    (await call("alice", "/automations/authoring", { method: "POST" }, "automations-chat-v1"))
      .status,
    404,
  );

  // The first message creates an unsaved Grogu chat; nothing is saved or scheduled.
  const created = await call("alice", "/automations/authoring", { method: "POST" });
  assert.equal(created.status, 201);
  const { chat } = await created.json();
  assert.deepEqual(chat.authoring, { kind: "automation" });
  assert.equal(chat.selectedAgentId, "grogu");
  assert.deepEqual(await listAutomations(), []);
  const agentSwitch = await call("alice", `/chats/${chat.id}/agent`, {
    method: "PATCH",
    headers: { "if-match": chat.version },
    body: JSON.stringify({ selectedAgentId: "grogu" }),
  });
  assert.equal(agentSwitch.status, 409);
  assert.equal((await agentSwitch.json()).error.code, "authoring_chat");

  // The server-held binding, not the body, decides whether a turn may author.
  assert.equal((await turn("alice", chat.id, "Hello")).code, "authoring_required");
  assert.equal(
    (await turn("alice", chat.id, "Hello", { draft, draftRevision: "1" }, "automations-chat-v1"))
      .code,
    "authoring_required",
  );
  assert.equal((await turn("bob", chat.id, "Hello", { draft, draftRevision: "1" })).status, 404);
  const { chat: ordinary } = await (
    await call("alice", "/chats", { method: "POST", body: "{}" })
  ).json();
  assert.equal(
    (await turn("alice", ordinary.id, "Hello", { draft, draftRevision: "1" })).status,
    400,
  );
  assert.equal(
    (await turn("alice", chat.id, "Hello", { draft, draftRevision: "1", automationVersion: "1" }))
      .status,
    400,
  );

  const updated = await turn("alice", chat.id, "Please update", { draft, draftRevision: "4" });
  assert.deepEqual(ofType(updated.events, "automation-draft-update"), [
    {
      type: "automation-draft-update",
      baseDraftRevision: "4",
      draftRevision: "5",
      draft: { ...draft, name: "Revised by chat" },
    },
  ]);
  assert.deepEqual(await listAutomations(), []);
  const changedThenSaved = await turn("alice", chat.id, "Please update and save", {
    draft,
    draftRevision: "5",
  });
  assert.deepEqual(ofType(changedThenSaved.events, "automation-save-refused"), [
    { type: "automation-save-refused", draftRevision: "5", reason: "draft_changed" },
  ]);
  const staleSave = await turn("alice", chat.id, "Please save 4", { draft, draftRevision: "5" });
  assert.deepEqual(ofType(staleSave.events, "automation-save-refused"), [
    { type: "automation-save-refused", draftRevision: "5", reason: "draft_changed" },
  ]);
  assert.deepEqual(await listAutomations(), []);
  // A starter draft's [bracketed] placeholders must be replaced before chat can save it.
  const unfinished = await turn("alice", chat.id, "Please save 5", {
    draft: { ...draft, instructions: "Check the forecast for [your town or area]." },
    draftRevision: "5",
  });
  assert.deepEqual(ofType(unfinished.events, "automation-save-refused"), [
    { type: "automation-save-refused", draftRevision: "5", reason: "invalid" },
  ]);
  assert.deepEqual(await listAutomations(), []);

  // A first save that stopped before binding left its record under the chat id; a retry reuses it.
  const orphan = await createProtectedAutomationWithAdmission(
    captureProtectedStateWorkerContext(stateDir),
    {
      profileId: profiles.alice!,
      definition: { ...draft, name: "Saved before binding" },
      now: Date.now(),
      automationId: chat.id,
    },
    { profileId: profiles.alice!, assertCurrent() {} },
  );
  assert.ok(orphan.status === "created");
  const interrupted = await turn("alice", chat.id, "Please save 6", { draft, draftRevision: "6" });
  assert.deepEqual(ofType(interrupted.events, "automation-save-refused"), [
    {
      type: "automation-save-refused",
      draftRevision: "6",
      reason: "version_mismatch",
      currentVersion: String(orphan.automation.definitionRevision),
    },
  ]);
  assert.deepEqual(ofType(interrupted.events, "automation-saved"), []);
  assert.deepEqual(
    (await listAutomations()).map(({ id }) => id),
    [chat.id],
  );
  const bound = (await (await call("alice", "/chats")).json()).chats.find(
    ({ id }: { id: string }) => id === chat.id,
  );
  assert.deepEqual(bound.authoring, { kind: "automation", automationId: chat.id });
  // Released clients parse chats against strict V1 schemas without the authoring field.
  const v1Chats = (await (await call("alice", "/chats", {}, "automations-chat-v1")).json()).chats;
  assert.ok(v1Chats.some(({ id }: { id: string }) => id === chat.id));
  assert.ok(v1Chats.every((summary: object) => !("authoring" in summary)));
  const v1Chat = (
    await (await call("alice", `/chats/${chat.id}`, {}, "automations-chat-v1")).json()
  ).chat;
  assert.equal("authoring" in v1Chat, false);
  const savedEvent = {
    automation: { version: String(orphan.automation.definitionRevision) },
  };

  // A bound chat requires the record version it was opened against.
  assert.equal(
    (await turn("alice", chat.id, "Hello", { draft, draftRevision: "7" })).code,
    "version_required",
  );
  const resaved = await turn("alice", chat.id, "Please save", {
    draft,
    draftRevision: "7",
    automationVersion: savedEvent.automation.version,
  });
  const [resavedEvent] = ofType(resaved.events, "automation-saved");
  assert.ok(resavedEvent);
  assert.equal(resavedEvent.automation.name, draft.name);
  assert.equal(resavedEvent.automation.enabled, false);
  assert.notEqual(resavedEvent.automation.version, savedEvent.automation.version);
  assert.equal(
    (
      await turn("alice", chat.id, "Hello", {
        draft,
        draftRevision: "8",
        automationVersion: savedEvent.automation.version,
      })
    ).status,
    412,
  );
  assert.deepEqual(routed, [false, false, false, false, false, false]);

  // Saved items reopen their one bound chat; other members cannot see or bind them.
  const reopened = await call("alice", `/automations/${chat.id}/authoring`, { method: "POST" });
  assert.equal(reopened.status, 200);
  assert.equal((await reopened.json()).chat.id, chat.id);
  assert.equal(
    (await call("bob", `/automations/${chat.id}/authoring`, { method: "POST" })).status,
    404,
  );
  const formSaved = (
    await (
      await call("alice", "/automations", { method: "POST", body: JSON.stringify(draft) })
    ).json()
  ).automation;
  const contextCapability = `${negotiated}, automations-context-v1`;
  const legacyAutomation = await (
    await call("alice", `/automations/${formSaved.id}`, {}, contextCapability)
  ).json();
  assert.equal(legacyAutomation.automation.contextAccess, "member");
  const finished = await commitProtectedAutomationFinishedResult(
    stateDir,
    {
      automationId: formSaved.id,
      definitionRevision: Number(formSaved.version),
      centralOwnerProfileId: profiles.alice!,
      jobId: "synthetic-job",
      runAtMs: 1_000,
      runId: randomUUID(),
      completedAtMs: 2_000,
      automationName: draft.name,
      privateFinalText: "Synthetic result.",
      transcript: { sessionKey: "synthetic-session", sessionId: randomUUID() },
    },
    {
      profileId: profiles.alice!,
      revalidate: async () => {},
      assertCurrent: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
      retainUncertainCommit: () => {
        assert.fail("Unexpected uncertain result commit.");
      },
    },
  );
  assert.equal(finished.status, "created");
  if (finished.status !== "created") {
    throw new Error("Synthetic result was not saved.");
  }
  const runsPath = `/automations/${formSaved.id}/runs`;
  const runCapabilities = `${negotiated}, automation-results-v1`;
  assert.equal((await call("alice", runsPath)).status, 404);
  const runs = await call("alice", runsPath, {}, runCapabilities);
  assert.equal(runs.status, 200);
  assert.equal((await runs.json()).runs[0].text, "Synthetic result.");
  const result = await call("alice", `${runsPath}/${finished.id}`, {}, runCapabilities);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).run.id, finished.id);
  assert.equal((await call("bob", runsPath, {}, runCapabilities)).status, 404);
  assert.equal((await call("bob", `${runsPath}/${finished.id}`, {}, runCapabilities)).status, 404);
  const first = await call("alice", `/automations/${formSaved.id}/authoring`, { method: "POST" });
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.deepEqual(firstBody.chat.authoring, { kind: "automation", automationId: formSaved.id });
  assert.equal(firstBody.automation.version, formSaved.version);
  const again = await call("alice", `/automations/${formSaved.id}/authoring`, { method: "POST" });
  assert.equal((await again.json()).chat.id, firstBody.chat.id);

  // A form save from an unsaved authoring chat saves under that chat and binds it.
  const formChat = (
    await (await call("alice", "/automations/authoring", { method: "POST" })).json()
  ).chat;
  await app.startAutomations(() => {});
  const recovery = `${negotiated}, automations-draft-recovery-v1, automations-pacing-v1`;
  const isolatedRecovery = `${recovery}, automations-context-v1`;
  const formSave = (subject: string, chatId: string, capabilities = negotiated, sent = draft) =>
    call(
      subject,
      "/automations",
      {
        method: "POST",
        headers: { "x-alcove-authoring-chat": chatId },
        body: JSON.stringify(sent),
      },
      capabilities,
    );
  assert.equal((await formSave("alice", formChat.id, "automations-chat-v1")).status, 404);
  assert.equal((await formSave("bob", formChat.id)).status, 404);
  const seeded = await turn(
    "alice",
    formChat.id,
    "Resume",
    { draft, draftRevision: "1" },
    isolatedRecovery,
  );
  assert.equal(seeded.events.at(-1)?.type, "done");
  const formBound = await formSave("alice", formChat.id, isolatedRecovery);
  assert.equal(formBound.status, 201);
  const formBoundAutomation = (await formBound.json()).automation;
  assert.equal(formBoundAutomation.id, formChat.id);
  assert.equal(formBoundAutomation.enabled, false);
  assert.equal(formBoundAutomation.contextAccess, "isolated");
  const formReopened = await call("alice", `/automations/${formChat.id}/authoring`, {
    method: "POST",
  });
  assert.equal(formReopened.status, 200);
  assert.deepEqual((await formReopened.json()).chat.authoring, {
    kind: "automation",
    automationId: formChat.id,
  });
  const rebound = await formSave("alice", formChat.id);
  assert.equal(rebound.status, 409);
  assert.equal((await rebound.json()).error.code, "authoring_bound");

  const chatSaved = (
    await (await call("alice", "/automations/authoring", { method: "POST" })).json()
  ).chat;
  const savedIsolated = await turn(
    "alice",
    chatSaved.id,
    "Please save 1",
    { draft, draftRevision: "1" },
    contextCapability,
  );
  assert.equal(
    ofType(savedIsolated.events, "automation-saved")[0]?.automation.contextAccess,
    "isolated",
  );

  const recoveryCatalog = await (await call("alice", "/automations/catalog", {}, recovery)).json();
  assert.ok(Value.Check(ProtectedDraftRecoveryCatalogSchema, recoveryCatalog));
  assert.equal(catalog.capabilities.automations.chat.draftRecovery, undefined);
  assert.equal(
    (
      await call(
        "alice",
        "/automations/authoring",
        {
          method: "POST",
          headers: { "x-grogu-profile": profiles.bob! },
          body: JSON.stringify({ draft }),
        },
        recovery,
      )
    ).status,
    403,
  );
  const createDraft = await call("alice", "/automations/authoring", {
    method: "POST",
    headers: { "x-alcove-capabilities": recovery, "x-grogu-profile": profiles.alice! },
    body: JSON.stringify({ draft }),
  });
  assert.equal(createDraft.status, 201, await createDraft.clone().text());
  const { chat: draftChat } = await createDraft.json();
  const route = `/chats/${draftChat.id}`;
  const read = async () =>
    (
      await call(
        "alice",
        route,
        { headers: { "x-synthetic-session": "signed-in-again" } },
        recovery,
      )
    ).json();
  assert.deepEqual((await read()).authoringDraft, { draft, draftRevision: "1" });
  assert.equal((await read()).authoringBusy, false);
  // Draft cards are placed by message position, so an authoring chat is always read whole.
  const paged = await (
    await call("alice", `${route}?limit=1`, {}, `${recovery}, chat-pages-v1`)
  ).json();
  assert.equal("page" in paged, false);
  assert.deepEqual(paged.authoringDraft, { draft, draftRevision: "1" });
  const listed = (await (await call("alice", "/chats", {}, recovery)).json()).chats;
  assert.equal(listed.find((item: { id: string }) => item.id === draftChat.id)?.title, draft.name);
  const legacy = await (await call("alice", route)).json();
  assert.equal("authoringDraft" in legacy || "authoringBusy" in legacy, false);
  assert.equal((await call("bob", route, {}, recovery)).status, 404);
  const edited = {
    ...draft,
    instructions: "Summarize public library updates.",
    pacing: { minMs: 60_000, maxMs: 300_000 },
  };
  const checkpoint = (subject: string, baseDraftRevision: string, profileId = profiles[subject]!) =>
    call(
      subject,
      `${route}/authoring-draft`,
      {
        method: "PUT",
        headers: { "x-grogu-profile": profileId },
        body: JSON.stringify({ baseDraftRevision, draft: edited }),
      },
      recovery,
    );
  assert.equal((await checkpoint("bob", "1")).status, 404);
  assert.equal((await checkpoint("alice", "1", profiles.bob)).status, 403);
  assert.deepEqual(await (await checkpoint("alice", "1")).json(), {
    draft: edited,
    draftRevision: "2",
  });
  assert.equal((await checkpoint("alice", "1")).status, 412);
  const legacyRecovery = `${negotiated}, automations-draft-recovery-v1`;
  const legacyOverwrite = await call(
    "alice",
    `${route}/authoring-draft`,
    {
      method: "PUT",
      headers: { "x-grogu-profile": profiles.alice! },
      body: JSON.stringify({ baseDraftRevision: "2", draft }),
    },
    legacyRecovery,
  );
  assert.equal(legacyOverwrite.status, 409);
  assert.equal((await legacyOverwrite.json()).error.code, "pacing_unavailable");
  assert.equal(
    (await turn("alice", draftChat.id, "stale", { draft, draftRevision: "2" }, recovery)).code,
    "draft_mismatch",
  );
  const disconnected = new AbortController();
  const pending = await call(
    "alice",
    `${route}/turns`,
    {
      method: "POST",
      signal: disconnected.signal,
      headers: { "x-grogu-profile": profiles.alice! },
      body: JSON.stringify({
        provider: "sparky",
        text: "update while away",
        authoring: { draft: edited, draftRevision: "2" },
      }),
    },
    recovery,
  );
  assert.equal(pending.status, 200);
  await away.promise;
  disconnected.abort();
  await pending.body!.cancel();
  const during = await read();
  assert.equal(during.authoringBusy, true);
  assert.equal(during.activeRun, undefined);
  assert.equal((await checkpoint("alice", "2")).status, 409);
  writeReply.resolve();
  await replyWritten.promise;
  // A reconnected client polls the owner route instead of subscribing to the lost stream.
  let settled = await read();
  while (settled.authoringBusy) {
    settled = await read();
  }
  assert.equal(settled.chat.messages.at(-1)?.status, "complete");
  // Reconstruct the HTTP service over the same isolated SQLite state, not a client cache.
  await app.shutdown();
  app = createProtectedHttp(options);
  await app.startAutomations(() => {});
  const recovered = await read();
  assert.ok(Value.Check(ProtectedDraftRecoveryChatSchema, recovered));
  const snapshot = { draft: { ...edited, name: "Revised by chat" }, draftRevision: "3" };
  assert.equal(recovered.authoringBusy, false);
  assert.deepEqual(recovered.authoringDraft, snapshot);
  assert.equal(recovered.chat.messages.at(-1)?.text, "I revised your draft.");
  assert.equal(
    (await listAutomations()).some(({ id }) => id === draftChat.id),
    false,
  );
  assert.equal((await formSave("alice", draftChat.id, recovery)).status, 412);
  const continued = await turn("alice", draftChat.id, "continue and update", snapshot, recovery);
  assert.equal(ofType(continued.events, "automation-draft-update")[0]?.draftRevision, "4");
  assert.equal(continued.events.at(-1)?.type, "done");

  // A first save can commit an older definition before it binds the chat.
  const earlier = await createProtectedAutomationWithAdmission(
    captureProtectedStateWorkerContext(stateDir),
    { profileId: profiles.alice!, definition: draft, now: Date.now(), automationId: draftChat.id },
    { profileId: profiles.alice!, assertCurrent() {} },
  );
  assert.equal(earlier.status, "created");
  const latest = { ...snapshot, draftRevision: "4" };
  const saveConflict = await turn("alice", draftChat.id, "Please save 4", latest, recovery);
  assert.equal(
    ofType(saveConflict.events, "automation-save-refused")[0]?.reason,
    "version_mismatch",
  );
  assert.equal((await formSave("alice", draftChat.id, recovery, latest.draft)).status, 412);
  assert.equal(
    (await call("alice", `/automations/${draftChat.id}/authoring`, { method: "POST" }, recovery))
      .status,
    412,
  );
  const afterConflict = await read();
  assert.deepEqual(afterConflict.chat.authoring, { kind: "automation" });
  assert.deepEqual(afterConflict.authoringDraft, latest);

  const intraday = `${recovery}, automations-intraday-v1, automation-runs-v1`;
  const legacyIntraday = `${recovery}, automation-runs-v1`;
  const legacyIntradayCatalog = await (
    await call("alice", "/automations/catalog", {}, legacyIntraday)
  ).json();
  assert.ok(Value.Check(ProtectedDraftRecoveryCatalogSchema, legacyIntradayCatalog));
  const intradayCatalog = await (await call("alice", "/automations/catalog", {}, intraday)).json();
  assert.ok(Value.Check(ProtectedIntradayAutomationCatalogSchema, intradayCatalog));
  assert.deepEqual(intradayCatalog.schedule.intraday, {
    minuteList: { minimum: 0, maximum: 59 },
    step: { minimum: 2, maximum: 59 },
    hourRange: { minimum: 0, maximum: 23 },
  });
  const schedule: Extract<ProtectedAutomationDraft["schedule"], { kind: "cron" }> = {
    kind: "cron",
    expr: "30,05 * * * *",
    tz: "America/Los_Angeles",
  };
  const intradayDraft = { ...draft, schedule };
  const submit = (endpoint: string, capabilities: string, candidate = intradayDraft) =>
    call("alice", endpoint, { method: "POST", body: JSON.stringify(candidate) }, capabilities);
  const validate = async (capabilities: string, expr: string) =>
    (
      await submit("/automations/drafts/validate", capabilities, {
        ...intradayDraft,
        schedule: { ...schedule, expr },
      })
    ).json();
  assert.equal((await validate(legacyIntraday, schedule.expr)).valid, false);
  assert.equal((await validate(intraday, "*/1 * * * *")).errors[0].code, "unsupported_schedule");
  assert.equal((await validate(intraday, "*/59 0-23 * * *")).valid, true);
  assert.equal((await submit("/automations", legacyIntraday)).status, 422);
  const direct = await submit("/automations", intraday);
  assert.equal(direct.status, 201, await direct.clone().text());
  const directAutomation = (await direct.json()).automation;
  assert.deepEqual(directAutomation.schedule, { ...schedule, expr: "5,30 * * * *" });
  const patch = (
    subject: string,
    id: string,
    version: string | undefined,
    fields: Record<string, unknown>,
    capabilities = legacyIntraday,
  ) =>
    call(
      subject,
      `/automations/${id}`,
      {
        method: "PATCH",
        headers: version === undefined ? {} : { "if-match": version },
        body: JSON.stringify(fields),
      },
      capabilities,
    );
  const replacement = { ...schedule, expr: "*/15 8-17 * * *" };
  assert.equal(
    (await patch("alice", directAutomation.id, directAutomation.version, { schedule: replacement }))
      .status,
    422,
  );
  const replaced = await patch(
    "alice",
    directAutomation.id,
    directAutomation.version,
    { schedule: replacement },
    intraday,
  );
  assert.equal(replaced.status, 200, await replaced.clone().text());
  assert.deepEqual((await replaced.json()).automation.schedule, replacement);

  // Seed the historic bytes so the pause assertion catches accidental normalization.
  const historic = await createProtectedAutomationWithAdmission(
    captureProtectedStateWorkerContext(stateDir),
    { profileId: profiles.alice!, definition: intradayDraft, now: Date.now() },
    { profileId: profiles.alice!, assertCurrent() {} },
  );
  assert.ok(historic.status === "created");
  const { id: historicId, definitionRevision } = historic.automation;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const enabled = await patch(
    "alice",
    historicId,
    String(definitionRevision),
    { enabled: true },
    intraday,
  );
  assert.equal(enabled.status, 200, await enabled.clone().text());
  const active = (await enabled.json()).automation;
  assert.equal(active.state, "active");
  assert.ok(active.nextCheckAt);
  const activeLegacy = await (
    await call("alice", `/automations/${historicId}`, {}, legacyIntraday)
  ).json();
  assert.deepEqual(activeLegacy.automation.schedule, schedule);
  const pause = { enabled: false };
  assert.equal((await patch("alice", historicId, undefined, pause)).status, 428);
  assert.equal((await patch("bob", historicId, active.version, pause)).status, 404);
  const stalePause = await patch("alice", historicId, String(definitionRevision), pause);
  assert.equal(stalePause.status, 412);
  assert.equal((await stalePause.json()).error.code, "version_mismatch");
  assert.equal(
    (await patch("alice", historicId, active.version, { ...pause, name: "Do not rename" })).status,
    422,
  );
  const paused = await patch("alice", historicId, active.version, pause);
  assert.equal(paused.status, 200, await paused.clone().text());
  const pausedRecord = (await paused.json()).automation;
  assert.equal(pausedRecord.state, "paused");
  assert.equal(pausedRecord.nextCheckAt, null);
  assert.deepEqual(pausedRecord.schedule, schedule);
  assert.equal(
    (await patch("alice", historicId, pausedRecord.version, { enabled: true })).status,
    422,
  );
  t.mock.timers.reset();

  const intradayAuthoring = { draft: intradayDraft, draftRevision: "1" };
  const intradayChatCreate = await call(
    "alice",
    "/automations/authoring",
    {
      method: "POST",
      headers: { "x-grogu-profile": profiles.alice! },
      body: JSON.stringify({ draft: intradayDraft }),
    },
    intraday,
  );
  assert.equal(intradayChatCreate.status, 201, await intradayChatCreate.clone().text());
  const { chat: intradayChat } = await intradayChatCreate.json();
  assert.equal(
    (await turn("alice", intradayChat.id, "Please save 1", intradayAuthoring, legacyIntraday)).code,
    "intraday_unavailable",
  );
  const intradaySave = await turn(
    "alice",
    intradayChat.id,
    "Please save 1",
    intradayAuthoring,
    intraday,
  );
  const intradaySaved = ofType(intradaySave.events, "automation-saved")[0]?.automation;
  assert.ok(intradaySaved);
  assert.equal(intradaySaved.id, intradayChat.id);
  assert.equal(intradaySaved.enabled, false);
  assert.deepEqual(intradaySaved.schedule, { ...schedule, expr: "5,30 * * * *" });

  const legacyModelSettings = `${intraday}, automations-models-v1`;
  const modelSettings = `${legacyModelSettings}, automations-model-settings-v1`;
  const settingsSave = await turn(
    "alice",
    intradayChat.id,
    "Please save",
    {
      draft: { ...intradayDraft, contextSize: 256_000 },
      draftRevision: "2",
      automationVersion: intradaySaved.version,
    },
    modelSettings,
  );
  const settingsSaved = ofType(settingsSave.events, "automation-saved")[0]?.automation;
  assert.ok(settingsSaved, JSON.stringify(settingsSave));
  assert.equal(settingsSaved.contextSize, 256_000);

  const legacySave = await turn(
    "alice",
    intradayChat.id,
    "Please save",
    {
      draft: { ...intradayDraft, name: "Renamed without model settings" },
      draftRevision: "3",
      automationVersion: settingsSaved.version,
    },
    legacyModelSettings,
  );
  assert.ok(
    ofType(legacySave.events, "automation-saved")[0]?.automation,
    JSON.stringify(legacySave),
  );
  const refreshed = (
    await (await call("alice", `/automations/${intradayChat.id}`, {}, modelSettings)).json()
  ).automation;
  assert.equal(refreshed.contextSize, 256_000);
});
