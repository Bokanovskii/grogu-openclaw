import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, mock as suiteMock, test as nodeTest, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import type {
  ProtectedActivity,
  ProtectedChatResponse,
  ProtectedMessage,
  ProtectedTopicOutcome,
} from "@openclaw/gateway-protocol/protected";
import { ProtectedChatSearchResponseSchema } from "@openclaw/gateway-protocol/protected";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { Value } from "typebox/value";
import * as copilotApi from "../../extensions/github-copilot/api.js";
import { ProtectedAutomationLifecycleListResponseSchema } from "../../packages/gateway-protocol/src/protected-automation-results.js";
import {
  ProtectedCloseTopicResponseSchema,
  ProtectedResearchStateSchema,
  ProtectedResearchTopicDetailResponseSchema,
  ProtectedResearchTopicsResponseSchema,
  ProtectedTopicOutcomeResponseSchema,
  type ProtectedAutomationStartRequest,
} from "../../packages/gateway-protocol/src/protected-conversations.js";
import type { ProtectedReplyPost } from "../../packages/gateway-protocol/src/protected-fields.js";
import {
  ProtectedChatShareResponseSchema,
  ProtectedPublicAutomationResponseSchema,
  ProtectedPublicAutomationsResponseSchema,
  ProtectedShareClaimResponseSchema,
  ProtectedSharedChatResponseSchema,
  ProtectedSharedChatsResponseSchema,
} from "../../packages/gateway-protocol/src/protected-sharing.js";
import {
  ProtectedAutomationCatalogSchema,
  ProtectedAutomationResponseSchema,
  ProtectedChatActivitySchema,
  ProtectedChatResponseSchema,
  ProtectedChatTurnDiagnosticsResponseSchema,
  ProtectedTurnEventSchema,
} from "../../packages/gateway-protocol/src/protected.js";
import { withHostSessionAccess } from "../../src/agents/tools/scoped-session-access.js";
import { createSessionsHistoryTool } from "../../src/agents/tools/sessions-history-tool.js";
import { createSessionsSearchTool } from "../../src/agents/tools/sessions-search-tool.js";
import { createSessionsSendTool } from "../../src/agents/tools/sessions-send-tool.js";
import { createCanvasDocument } from "../../src/canvas/documents.js";
import {
  appendTranscriptMessages,
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../../src/config/sessions/session-accessor.js";
import { createAuthorizedUserFiles } from "../../src/infra/authorized-user-files.js";
import { onInternalDiagnosticEvent } from "../../src/infra/diagnostic-events.js";
import { GatewayScheduler } from "../../src/infra/gateway-scheduler.js";
import { AsyncWorkScope, runWithTrackedCancellation } from "../../src/shared/async-work-scope.js";
import { createDeferredCore } from "../../src/shared/deferred.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { runOpenClawStateWorkerOperation } from "../../src/state/openclaw-state-worker-store.js";
import { runProtectedAutomationPersonalReadGrantForOwner } from "../../src/state/protected-automation-operations.js";
import researchPlugin from "../plugins/research-topics/index.js";
import { ResearchLedger } from "../plugins/research-topics/ledger.js";
import { parseRequest, type ResearchPublication } from "../plugins/research-topics/schema.js";
import { readAdminTelemetry } from "./admin-telemetry.js";
import {
  addProtectedSubject,
  listProtectedAdmissions,
  removeProtectedAdmission,
} from "./admission-store.js";
import {
  encodeProtectedClientFailure,
  protectedApiFailure,
  protectedApiRequestIdHeader,
  protectedApiTestHeader,
  protectedAppFailure,
  protectedClientFailureHeader,
} from "./api-response-outcomes.js";
import {
  listProtectedMainPosts,
  publishProtectedMainPost,
  readProtectedAutomationLastScheduledAttempt,
  writeProtectedAutomationLifecycle,
  type ProtectedAutomationLifecycleAuthority,
} from "./automation-lifecycle-store.js";
import { commitProtectedAutomationFinishedResult } from "./automation-results-store.js";
import { AutomationNotificationIncomplete, automationRunTools } from "./automation-run-tools.js";
import { createProtectedAutomationStorageRecoveryOwner } from "./automation-storage-recovery.js";
import { createAutomationStateTool } from "./automations-chat/automation-state.js";
import { AUTOMATIONS_CHAT_PLUGIN_ID } from "./automations-chat/contract.js";
import { createNotificationDecisionTool } from "./automations-chat/notification-decision.js";
import { canonicalProtectedTurns, priorResearchMarker } from "./canonical-turns.test-support.js";
import {
  createStorageAdmission,
  measureProtectedStorage,
  storageEntryOverheadBytes,
} from "./capacity.js";
import {
  createProtectedChatDisclosures,
  proxyDisclosureHeader,
  runtimeDisclosureHeader,
} from "./chat-disclosures.js";
import {
  chatArtifactsDirectory,
  chatSdkJournalDirectory,
  chatWorkingFiles,
  restrictChatFiles,
} from "./chat-files.js";
import { retireProtectedChatPosts } from "./conversation-post-store.js";
import { createProtectedProxyDisclosureRegistrar } from "./deployment-control.js";
import { ProtectedError } from "./errors.js";
import {
  expireProtectedReportEvidence,
  listProtectedTelemetry,
  readProtectedTelemetryPage,
  submitProtectedFeedbackReport,
} from "./feedback-store.js";
import {
  createManagedResearchOwner,
  type ManagedResearchCadence,
  managedPersonalConnectionsDefinition,
  managedPersonalConnectionsId,
  managedResearchId,
  managedResearchRequestId,
} from "./managed-research.js";
import { runProtectedArtifacts } from "./member-artifacts.js";
import { openProtectedMemberFilesRoot } from "./member-files.js";
import { MemberWorkerFailure } from "./member-worker-contract.js";
import { NativeJournalOpenFailure } from "./member-worker-native-session.js";
import { createProtectedEntryDisclosures, createProtectedReleaseEntry } from "./release-entry.js";
import { captureProtectedReportChatReference } from "./report-chat.js";
import { createProtectedReportReader, issueProtectedReportReader } from "./report-reader.js";
import {
  checkedTopicPrompt,
  createProtectedResearchStorage,
  protectedResearchDatabasePath,
  readProtectedResearchStorageUsage,
} from "./research-storage.js";
import { createProtectedServer } from "./server.js";
import { protectedMaxFileBytes } from "./settings.js";
import {
  admitSyntheticReply,
  connectSyntheticCopilot,
  createSharingFixture,
  mockSyntheticWebPush,
  publishSyntheticReply,
  subjects,
  waitForTelemetry,
  type Member,
} from "./sharing-fixture.test-support.js";
import {
  canMemberReadAutomation,
  canMemberReadAutomationRun,
  canMemberReadChat,
  canMemberReadChatArtifact,
  runProtectedSharing,
} from "./sharing-store.js";
import { captureProtectedStateWorkerContext } from "./state-worker-context.js";
import type { StoredDataRetirement } from "./storage-entry-quota.js";
import { protectedStorageMeasurement } from "./storage-measurement.js";
import { telemetryDatabaseName } from "./telemetry-contract.js";
import { parseTestShard, shardTests } from "./test-shard.test-support.js";
import type { ProtectedTurn } from "./turns.js";
import { listProtectedUsage, recordProtectedUsage } from "./usage-store.js";

const test = shardTests(nodeTest, parseTestShard(process.env.GROGU_TEST_SHARD));

void test("text file navigation renders a readable page without changing downloads", async (t) => {
  const { app, call, ok } = await createSharingFixture(t);
  const { chat } = await ok(
    await call("owner", "/chats", { method: "POST", body: { title: "Reader source" } }),
  );
  const script = '<script>alert("file")</script>';
  const content = `## Section\n\n${script}`;
  const share = async (filename: string, value: string) => {
    const { artifact } = await ok(
      await call("owner", `/chats/${chat.id}/files`, {
        method: "POST",
        body: { action: "create", filename, encoding: "utf8", content: value },
      }),
    );
    return (await ok(await call("owner", `/artifacts/${artifact.id}/share`, { method: "PUT" })))
      .path;
  };
  const markdown = await share("notes.md", content);
  const plain = await share("notes.txt", script);
  const navigation = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const open = (pathname: string, headers: Record<string, string>, method = "GET") =>
    app.fetch(
      new Request(`https://alcove.example${pathname}`, {
        method,
        headers: { "x-test-subject": subjects.recipient, ...headers },
      }),
    );
  const preview = await open(markdown, navigation);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(preview.headers.get("cache-control"), "private, no-store");
  assert.match(preview.headers.get("content-security-policy") ?? "", /default-src 'none'/u);
  const html = await preview.text();
  assert.match(html, /width=device-width/u);
  assert.match(html, /<title>notes\.md<\/title>/u);
  assert.match(html, /<h2>Section<\/h2>/u);
  assert.match(html, /<a href="\?download=1">Download<\/a>/u);
  const textPage = await open(plain, navigation);
  assert.equal(textPage.headers.get("content-type"), "text/html; charset=utf-8");
  for (const body of [html, await textPage.text()]) {
    assert.match(body, /&lt;script&gt;.*&lt;\/script&gt;/u);
    assert.doesNotMatch(body, /<script/u);
  }
  const raw = await open(markdown, { "sec-fetch-mode": "cors", accept: "text/html" });
  assert.equal(raw.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await raw.text(), content);
  const download = await open(`${markdown}?download=1`, navigation);
  assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/u);
  assert.equal(await download.text(), content);
  const head = await open(markdown, navigation, "HEAD");
  assert.equal(head.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(head.body, null);
  const partial = await open(markdown, { ...navigation, range: "bytes=0-9" });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await partial.text(), content.slice(0, 10));
});

void test("chat search finds only the member's own listed chats and leaves the query in no record", async (t) => {
  const { app, call, ok, stateDir } = await createSharingFixture(
    t,
    async (turn) => {
      await publishSyntheticReply(
        turn,
        turn.automationContextAccess
          ? "Automated magnitude report."
          : "The magnitude was 4.2 near the coast.",
      );
      return true;
    },
    undefined,
    { assertStorageHostCurrent() {} },
  );
  await app.initializeStorageMeasurement();
  await app.startAutomations(() => {});
  const logged: string[] = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    t.mock.method(console, level, (...line: unknown[]) => void logged.push(line.join(" ")));
  }
  const start = async (member: Member, title: string, text: string) => {
    const { chat } = await ok(await call(member, "/chats", { method: "POST", body: { title } }));
    const reply = await call(member, `/chats/${chat.id}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.match(await reply.text(), /"type":"done"/u);
    return chat.id as string;
  };
  const find = async (member: Member, query: string) => {
    const found = await ok(
      await call(member, "/chats/search", { method: "POST", body: { query } }),
    );
    assert.ok(Value.Check(ProtectedChatSearchResponseSchema, found));
    assert.equal(found.incomplete, false);
    return found.matches;
  };
  const chatsOf = async (member: Member, query: string) =>
    [...new Set((await find(member, query)).map(({ chatId }) => chatId))].toSorted();

  const quake = await start("owner", "First question", "Tell me about the xylophonequake.");
  const other = await start("owner", "First question", "Something else.");
  const foreign = await start("recipient", "First question", "My own xylophonequake.");
  const { chat: side } = await ok(
    await call("owner", `/chats/${quake}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  const sideReply = await call("owner", `/chats/${side.id}/turns`, {
    method: "POST",
    body: { text: "Only the sidewinder asks this.", provider: "sparky", model: "synthetic" },
  });
  assert.match(await sideReply.text(), /"type":"done"/u);
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic run",
        instructions: "Report.",
        whenToNotify: "Never.",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  await ok(
    await call("owner", `/automations/${automation.id}/run`, {
      method: "POST",
      headers: { "if-match": automation.version },
    }),
    202,
  );
  const deadline = Date.now() + 20_000;
  while (!(await ok(await call("owner", `/automations/${automation.id}/runs`))).runs.length) {
    assert.ok(Date.now() < deadline, "The automation run did not finish.");
    await wait(50);
  }

  const [hit, ...rest] = await find("owner", "xylophonequake");
  assert.deepEqual(rest, []);
  assert.equal(hit?.chatId, quake);
  assert.equal(hit.role, "user");
  assert.equal(hit.snippet, "Tell me about the xylophonequake.");
  const opened = await ok(await call("owner", `/chats/${quake}?limit=40&from=${hit.messageId}`));
  assert.equal(opened.chat.messages[0].id, hit.messageId);
  assert.deepEqual(await chatsOf("recipient", "xylophonequake"), [foreign]);
  assert.deepEqual(await chatsOf("outsider", "xylophonequake"), []);
  // A word that the member still types, and a reply. The run chat is not in the list, so it is not found either.
  for (const query of ["magn", "magnitude", "coast magnit"]) {
    assert.deepEqual(await chatsOf("owner", query), [quake, other, side.id].toSorted(), query);
  }
  assert.deepEqual(await find("owner", "ma"), []);
  assert.deepEqual(await find("owner", "automated"), []);
  assert.deepEqual(await chatsOf("owner", "sidewinder"), [side.id]);

  // One chat takes at most three places.
  for (let i = 0; i < 4; i++) {
    const again = await call("owner", `/chats/${other}/turns`, {
      method: "POST",
      body: { text: `Magnitude question ${i}`, provider: "sparky", model: "synthetic" },
    });
    assert.match(await again.text(), /"type":"done"/u);
  }
  const places = (await find("owner", "magnitude")).map(({ chatId }) => chatId);
  assert.equal(places.filter((id) => id === other).length, 3);
  assert.deepEqual([...new Set(places)].toSorted(), [quake, other, side.id].toSorted());

  // A share gives no search access, neither while it is on nor after it ends.
  const { share } = await ok(await call("owner", `/chats/${quake}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  assert.deepEqual(await chatsOf("recipient", "xylophonequake"), [foreign]);
  assert.equal((await call("owner", `/chats/${quake}/share`, { method: "DELETE" })).status, 204);
  assert.deepEqual(await chatsOf("recipient", "xylophonequake"), [foreign]);

  const { chat: current } = await ok(await call("owner", `/chats/${other}`));
  await ok(
    await call("owner", `/chats/${other}`, {
      method: "DELETE",
      headers: { "if-match": current.version },
    }),
  );
  assert.deepEqual(await chatsOf("owner", "magnitude"), [quake, side.id].toSorted());

  for (const body of [{}, { query: "x" }, { query: "   " }, { query: "ok", chatId: quake }]) {
    assert.equal((await call("owner", "/chats/search", { method: "POST", body })).status, 400);
  }
  assert.equal((await call("owner", "/chats/search?query=xylophonequake")).status, 404);
  assert.doesNotMatch(logged.join("\n"), /xylophonequake|sidewinder/u);
  await app.shutdown();
  const telemetry = await readFile(path.join(stateDir, "telemetry", telemetryDatabaseName));
  assert.equal(telemetry.includes("sidewinder"), false);
});

void test("public share cards publish only current opted-in names and leave browser opens unthrottled", async (t) => {
  let interruptRename: (() => void) | undefined;
  const { app, call, id, ok, databasePath } = await createSharingFixture(t, undefined, undefined, {
    filesOrigin: "https://files.example",
    assertIdentityCurrent(request) {
      if (request.headers.has("x-synthetic-interrupt-card-rename")) {
        interruptRename?.();
      }
    },
  });
  const origin = "https://alcove.example";
  const title = '<script>"title"</script>';
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: { title } }));
  const settings = `/chats/${chat.id}/share`;
  const artifact = JSON.stringify({ id: '<img src="private-query">' });
  const query = `?${new URLSearchParams({ artifact, other: "ignored" })}`;
  const files = `/chats/${chat.id}/files`;
  const { artifact: file } = await ok(
    await call("owner", files, {
      method: "POST",
      body: { action: "create", filename: "shared.txt", encoding: "utf8", content: "private-body" },
    }),
  );
  const fileId = file.id;
  const fileCard = `/request-access/f/${fileId}`;
  const fileSettings = `/artifacts/${fileId}/share`;
  const previewAgent = "Mozilla/5.0 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0";
  const open = (pathname: string, agent: string, method = "GET", ip = "192.0.2.1") =>
    app.fetch(
      new Request(`${origin}${pathname}`, {
        method,
        headers: { "user-agent": agent, "cf-connecting-ip": ip, "sec-fetch-site": "cross-site" },
      }),
    );
  const { capabilities } = await ok(await call("owner", "/me"));
  assert.equal(capabilities.shareCards, true);
  assert.equal(capabilities.shareCardTitles, true);
  const snapshot = async (preview: Response) => ({
    status: preview.status,
    headers: [...preview.headers],
    body: await preview.text(),
  });
  const generic = await snapshot(await open("/request-access/s/unknown", previewAgent));
  assert.equal(generic.status, 200);
  assert.match(generic.body, /<title>Shared on Alcove<\/title>/u);
  assert.deepEqual(await snapshot(await open(fileCard, previewAgent)), generic);

  const { share } = await ok(await call("owner", settings, { method: "POST" }));
  await ok(await call("owner", fileSettings, { method: "PUT" }));
  const chatCard = `/request-access/s/${share.id}${query}`;
  const response = await open(chatCard, previewAgent);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(response.headers.get("set-cookie"), null);
  const html = await response.text();
  const escaped = "&lt;script&gt;&quot;title&quot;&lt;/script&gt;";
  assert.ok(html.includes(`<title>${escaped}</title>`));
  assert.ok(html.includes(`<meta property="og:title" content="${escaped}">`));
  assert.match(html, /content="Shared with you on Alcove\. Sign in to open\."/u);
  assert.match(html, /content="https:\/\/alcove\.example\/request-access\/share-card-v2\.png"/u);
  assert.doesNotMatch(html, /private-query|<script/u);
  const fileHtml = await (await open(fileCard, previewAgent)).text();
  assert.match(fileHtml, /<title>shared\.txt<\/title>/u);
  assert.doesNotMatch(fileHtml, /private-body/u);

  assert.equal((await open("/request-access/share-card-v1.png", previewAgent)).status, 404);
  const image = await open("/request-access/share-card-v2.png", "Mozilla/5.0");
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  const imageBytes = Buffer.from(await image.arrayBuffer());
  assert.equal(imageBytes.subarray(1, 4).toString("ascii"), "PNG");
  assert.equal(imageBytes.readUInt32BE(16), 1200);
  assert.equal(imageBytes.readUInt32BE(20), 630);

  // An older database has the shares but neither label table.
  await closeOpenClawStateDatabaseByPathAsync(databasePath);
  {
    using db = new DatabaseSync(databasePath, { timeout: 1_000 });
    db.exec(
      "DROP TABLE protected_chat_share_card_labels; DROP TABLE protected_artifact_share_card_labels",
    );
  }
  await ok(await call("owner", settings));
  await ok(await call("owner", fileSettings));
  assert.deepEqual(await snapshot(await open(chatCard, previewAgent)), generic);
  assert.deepEqual(await snapshot(await open(fileCard, previewAgent)), generic);
  const notice = { headers: { "x-alcove-share-card-title": "1" } };
  await ok(await call("owner", settings, notice));
  await ok(await call("owner", fileSettings, notice));
  assert.equal(await (await open(chatCard, previewAgent)).text(), html);
  assert.equal(await (await open(fileCard, previewAgent)).text(), fileHtml);

  {
    const abort = new AbortController();
    using db = new DatabaseSync(databasePath, { readOnly: true, timeout: 1_000 });
    const label = db.prepare(
      "SELECT label FROM protected_chat_share_card_labels WHERE share_id = ?",
    );
    // Interrupt at the first authority check after the visible title is withdrawn.
    interruptRename = () => {
      if (label.get(share.id)?.label === "") {
        abort.abort();
      }
    };
    try {
      const interrupted = await call("owner", `/chats/${chat.id}/title`, {
        method: "PATCH",
        headers: { "if-match": chat.version, "x-synthetic-interrupt-card-rename": "1" },
        body: { title: "Interrupted rename" },
        signal: abort.signal,
      });
      assert.equal(abort.signal.aborted, true);
      assert.equal(interrupted.ok, false);
      await interrupted.body?.cancel();
    } finally {
      interruptRename = undefined;
    }
  }
  assert.deepEqual(await snapshot(await open(chatCard, previewAgent)), generic);

  await ok(
    await call("owner", `/chats/${chat.id}/title`, {
      method: "PATCH",
      headers: { "if-match": chat.version },
      body: { title: `Renamed\n\u0001${"🧪".repeat(75)}` },
    }),
  );
  assert.ok(
    (await (await open(chatCard, previewAgent)).text()).includes(
      `<title>Renamed ${"🧪".repeat(71)}…</title>`,
    ),
  );
  await ok(
    await call("owner", files, {
      method: "POST",
      body: { action: "rename", id: fileId, expectedVersion: file.version, filename: "new.txt" },
    }),
  );
  assert.match(await (await open(fileCard, previewAgent)).text(), /<title>new\.txt<\/title>/u);
  await ok(await call("owner", settings, { method: "DELETE" }), 204);
  await ok(await call("owner", fileSettings, { method: "DELETE" }));
  for (const [pathname, agent] of [
    [chatCard, previewAgent],
    ["/request-access/s/unknown", "Slackbot-LinkExpanding 1.0"],
    [fileCard, "WhatsApp/2.23.20.0 A"],
  ] as const) {
    assert.deepEqual(await snapshot(await open(pathname, agent)), generic);
  }
  const head = await open(fileCard, previewAgent, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), response.headers.get("content-type"));
  assert.equal(head.body, null);

  const floodIp = "192.0.2.2";
  for (let i = 0; i < 60; i++) {
    const preview = await open(chatCard, previewAgent, "HEAD", floodIp);
    assert.equal(preview.status, 200);
  }
  const limited = await open(chatCard, previewAgent, "HEAD", floodIp);
  assert.equal(limited.status, 429);
  await limited.body?.cancel();
  const chatRedirect = await open(chatCard, "Mozilla/5.0 Safari/601.2.4", "GET", floodIp);
  assert.equal(chatRedirect.status, 302);
  assert.equal(
    chatRedirect.headers.get("location"),
    `${origin}/s/${share.id}?${new URLSearchParams({ artifact })}`,
  );
  const fileRedirect = await open(fileCard, "Mozilla/5.0", "HEAD");
  assert.equal(fileRedirect.status, 302);
  assert.equal(fileRedirect.headers.get("location"), `https://files.example/files/${fileId}`);

  const { chat: empty } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const { share: emptyShare } = await ok(
    await call("owner", `/chats/${empty.id}/share`, { method: "POST" }),
  );
  const emptyCard = `/request-access/s/${emptyShare.id}`;
  const firstText = "Synthetic private first message";
  const firstTurn = await call("owner", `/chats/${empty.id}/turns`, {
    method: "POST",
    body: { text: firstText, provider: "sparky", model: "synthetic" },
  });
  assert.match(await firstTurn.text(), /"type":"done"/u);
  assert.equal((await ok(await call("owner", `/chats/${empty.id}`))).chat.title, firstText);
  assert.match(await (await open(emptyCard, previewAgent)).text(), /<title>New chat<\/title>/u);
  await ok(await call("owner", `/chats/${empty.id}/share`, notice));
  assert.ok(
    (await (await open(emptyCard, previewAgent)).text()).includes(`<title>${firstText}</title>`),
  );

  await ok(await call("owner", fileSettings, { method: "PUT" }));
  const cards = (agent: string) =>
    Promise.all([open(emptyCard, agent).then(snapshot), open(fileCard, agent).then(snapshot)]);
  const browser = "Mozilla/5.0 Safari/601.2.4";
  const redirects = await cards(browser);
  const active = await cards(previewAgent);
  assert.match(active[1].body, /<title>new\.txt<\/title>/u);
  const ownerId = id("owner");
  assert.equal(await app.revokeProfile(ownerId), true);
  assert.deepEqual(await cards(previewAgent), [generic, generic]);
  assert.deepEqual(await cards(browser), redirects);
  // Restore access without reopening the owner's session or changing either share.
  {
    using db = new DatabaseSync(databasePath, { timeout: 1_000 });
    const restored = db
      .prepare("DELETE FROM user_profile_access_denials WHERE profile_id = ?")
      .run(ownerId);
    assert.equal(restored.changes, 1);
  }
  assert.deepEqual(await cards(previewAgent), active);
});

void test("file links grant only the selected file and follow its lifetime", async (t) => {
  const { app, call, ok, id, removeMember, stateDir } = await createSharingFixture(t);
  const { chat } = await ok(
    await call("owner", "/chats", { method: "POST", body: { title: "Private file source" } }),
  );
  const files = `/chats/${chat.id}/files`;
  const save = async (filename: string) =>
    (
      await ok(
        await call("owner", files, {
          method: "POST",
          body: { action: "create", filename, encoding: "utf8", content: "0123456789" },
        }),
      )
    ).artifact as { id: string; version: string };
  const file = await save("clip.mp4");
  const other = await save("private.txt");
  const route = `/artifacts/${file.id}`;
  const share = `${route}/share`;
  const page = `/files/${file.id}`;
  const open = (pathname = page, method = "GET", headers: Record<string, string> = {}) =>
    app.fetch(
      new Request(`https://alcove.example${pathname}`, {
        method,
        headers: {
          "x-test-subject": subjects.recipient,
          origin: "https://access.example",
          "sec-fetch-site": "cross-site",
          ...headers,
        },
      }),
    );
  const unknown = await open(`/files/artifact-${randomUUID()}`);
  const missing = await unknown.text();
  assert.equal(unknown.status, 404);
  assert.equal(await (await open()).text(), missing);
  assert.deepEqual(await ok(await call("owner", share)), { shared: false, path: page });
  assert.equal((await ok(await call("owner", "/me"))).capabilities.artifactSharing, true);

  for (const method of ["PUT", "PUT", "GET"]) {
    assert.deepEqual(await ok(await call("owner", share, { method })), {
      shared: true,
      path: page,
    });
    assert.equal((await call("recipient", share, { method })).status, 404);
  }
  assert.equal((await call("recipient", share, { method: "DELETE" })).status, 404);
  const pendingId = `artifact-${randomUUID()}`;
  const ownerId = id("owner");
  await runProtectedArtifacts(
    stateDir,
    "protectedArtifacts.commit",
    {
      profileId: ownerId,
      id: pendingId,
      expectedGeneration: null,
      generation: randomUUID(),
      current: null,
      pending: { kind: "create" },
    },
    () => {},
  );
  assert.equal(await (await open()).text(), "0123456789");
  const head = await open(page, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(head.body, null);
  const range = await open(page, "GET", { range: "bytes=2-5" });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(await range.text(), "2345");
  const ownerRows = await runProtectedArtifacts(
    stateDir,
    "protectedArtifacts.listExisting",
    ownerId,
    () => {},
  );
  assert.equal(ownerRows.find((row) => row.id === pendingId)?.pending?.kind, "create");
  assert.equal(await (await open(`/files/${other.id}`)).text(), missing);
  assert.equal(await (await open(`/files/${chat.id}/`)).text(), missing);
  assert.doesNotMatch(await (await open("/files/")).text(), /Private file source|clip\.mp4/u);
  assert.equal((await call("recipient", `/shared/chats/${id("owner")}/${chat.id}`)).status, 404);
  assert.equal((await call("recipient", route)).status, 404);
  assert.equal((await call("recipient", `${route}/download`)).status, 404);
  const signedOut = await app.fetch(new Request(`https://alcove.example${page}`));
  assert.equal(signedOut.status, 401);
  assert.equal(signedOut.headers.get("location"), null);
  await signedOut.body?.cancel();

  for (const method of ["DELETE", "DELETE"]) {
    assert.deepEqual(await ok(await call("owner", share, { method })), {
      shared: false,
      path: page,
    });
    assert.equal(await (await open()).text(), missing);
  }
  assert.equal((await open(page, "HEAD")).status, 404);
  assert.equal((await open(page, "GET", { range: "bytes=2-5" })).status, 404);
  await ok(await call("owner", share, { method: "PUT" }));
  const renamed = (
    await ok(
      await call("owner", files, {
        method: "POST",
        body: { action: "rename", id: file.id, expectedVersion: file.version, filename: "new.mp4" },
      }),
    )
  ).artifact;
  const updated = (
    await ok(
      await call("owner", files, {
        method: "POST",
        body: {
          action: "update",
          id: file.id,
          expectedVersion: renamed.version,
          encoding: "utf8",
          content: "replacement",
        },
      }),
    )
  ).artifact;
  const renamedPage = await open();
  assert.equal(renamedPage.headers.get("content-disposition"), "inline; filename*=UTF-8''new.mp4");
  assert.equal(await renamedPage.text(), "replacement");
  const { chat: destination } = await ok(
    await call("owner", "/chats", { method: "POST", body: { title: "Destination" } }),
  );
  const { artifact: attached } = await ok(
    await call("owner", `/chats/${destination.id}/files`, {
      method: "POST",
      body: { action: "attach", id: file.id, expectedVersion: updated.version },
    }),
  );
  await ok(
    await call("owner", files, {
      method: "POST",
      body: { action: "detach", id: file.id, expectedVersion: attached.version },
    }),
  );
  assert.equal(await (await open()).text(), "replacement");
  const { chat: current } = await ok(await call("owner", `/chats/${destination.id}`));
  await ok(
    await call("owner", `/chats/${destination.id}`, {
      method: "DELETE",
      headers: { "if-match": current.version },
    }),
  );
  assert.equal(await (await open()).text(), "replacement");
  const { artifact: retained } = await ok(await call("owner", route));
  await ok(
    await call("owner", route, { method: "DELETE", headers: { "if-match": retained.version } }),
  );
  assert.equal((await call("owner", share, { method: "PUT" })).status, 404);
  assert.equal(await (await open()).text(), missing);
  const otherPage = `/files/${other.id}`;
  await ok(await call("owner", `/artifacts/${other.id}/share`, { method: "PUT" }));
  assert.equal(await (await open(otherPage)).text(), "0123456789");
  await removeMember("owner");
  assert.equal(await (await open(otherPage)).text(), missing);
});

void test("saved file pages follow current chat access and open safe native ranges", async (t) => {
  const { app, call, ok, errorCode, chats, id, stateDir } = await createSharingFixture(t);
  const { chat } = await ok(
    await call("owner", "/chats", {
      method: "POST",
      body: { title: "Files < and >" },
    }),
  );
  const folder = `/files/${chat.id}/`;
  const open = (
    member: keyof typeof subjects,
    pathname: string,
    headers: Record<string, string> = {},
    init?: RequestInit,
  ) =>
    app.fetch(
      new Request(`https://alcove.example${pathname}`, {
        ...init,
        headers: { "x-test-subject": subjects[member], ...headers },
      }),
    );
  const save = async (chatId: string, filename: string, content: string) =>
    (
      await ok(
        await call("owner", `/chats/${chatId}/files`, {
          method: "POST",
          body: { action: "create", filename, encoding: "utf8", content },
        }),
      )
    ).artifact as { id: string; version: string };
  const html = await save(chat.id, "demo.html", "<h1>Page</h1>");
  const page = `/files/${html.id}`;
  const svg = await save(chat.id, "demo.svg", "<svg/>");
  const clip = await save(chat.id, "clip.mp4", "0123456789");
  const owner = { profileId: id("owner"), assertCurrent() {} };
  const side = await chats.create(owner, "Side files");
  await patchSessionEntryCore(chats.scope(owner, side.id), () => ({
    protectedSideParentId: chat.id,
    protectedSideRequestId: randomUUID(),
  }));
  const run = await chats.create(owner, "Run files", undefined, undefined, {
    chatId: randomUUID(),
    automationId: randomUUID(),
  });
  for (const item of [side, run]) {
    const file = await save(item.id, "run.txt", "chat file");
    assert.equal(await (await open("owner", `/files/${file.id}`)).text(), "chat file");
  }
  const index = await open("owner", "/files/");
  assert.equal(index.status, 200);
  const indexBody = await index.text();
  assert.match(indexBody, /Files &lt; and &gt;/u);
  assert.match(indexBody, /Side files/u);
  assert.match(indexBody, /Run files/u);
  assert.equal(
    index.headers.get("content-security-policy"),
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  const listing = await open("owner", folder);
  assert.equal(listing.status, 200);
  assert.ok((await listing.text()).includes(`href="${page}">demo.html</a>`));
  const navigation = {
    origin: "https://access.example",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
  for (const [pathname, type, origin] of [
    [page, "text/html", navigation.origin],
    [`/files/${svg.id}`, "image/svg+xml", "null"],
  ] as const) {
    const response = await open("owner", pathname, { ...navigation, origin });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type);
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(response.headers.has("access-control-allow-origin"), false);
    const csp = response.headers.get("content-security-policy") ?? "";
    assert.equal(
      csp,
      "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads allow-forms allow-modals; frame-ancestors 'none'",
    );
    assert.doesNotMatch(csp, /allow-same-origin/u);
    await response.arrayBuffer();
  }
  const head = await open("owner", page, navigation, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  const post = await open("owner", page, navigation, { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
  await post.body?.cancel();
  const range = await open("owner", `/files/${clip.id}`, { range: "bytes=2-5" });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-type"), "video/mp4");
  assert.equal(range.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(range.headers.get("content-security-policy"), "frame-ancestors 'none'");
  assert.equal(await range.text(), "2345");
  const server = createProtectedServer(
    "https://alcove.example",
    app.fetch,
    undefined,
    "direct",
    stateDir,
  );
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const denied = await fetch(`http://127.0.0.1:${address.port}${page}`, {
    headers: { ...navigation, "x-test-subject": subjects.outsider },
  });
  assert.equal(denied.status, 404);
  assert.match(denied.headers.get("content-type") ?? "", /^text\/html/u);
  assert.match(await denied.text(), /<h1>Not found\.<\/h1>/u);
  await server.flushFailureHandoff();
  await app.ingestRequestFailures();
  const telemetry = await readAdminTelemetry(
    stateDir,
    "SELECT route, reason, status, count FROM failures WHERE kind = 'http'",
    AbortSignal.timeout(10_000),
  );
  assert.equal(telemetry.failed, false, telemetry.text);
  assert.deepEqual(JSON.parse(telemetry.text).rows, [["/files/:file", "not_found", 404, 1]]);
  for (const oldPath of [`${folder}demo.html`, `${folder}~${html.id}`, `${folder}%2Fdemo.html`]) {
    assert.equal((await open("owner", oldPath)).status, 404);
  }
  const sharePath = `/chats/${chat.id}/share`;
  const { share } = await ok(await call("owner", sharePath, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  assert.equal(
    (await call("recipient", `/artifacts/${html.id}/share`, { method: "PUT" })).status,
    404,
  );
  const { chat: stale } = await ok(
    await call("owner", "/chats", { method: "POST", body: { title: "Stale files" } }),
  );
  const { share: staleShare } = await ok(
    await call("owner", `/chats/${stale.id}/share`, { method: "POST" }),
  );
  await ok(await call("recipient", `/shares/${staleShare.id}/claim`, { method: "POST" }));
  await chats.delete(owner, stale.id, stale.version, async () => {});
  const sharedListing = await open("recipient", folder);
  assert.equal(sharedListing.status, 200);
  assert.ok((await sharedListing.text()).includes(`href="${page}">demo.html</a>`));
  assert.equal(await (await open("recipient", page)).text(), "<h1>Page</h1>");
  await ok(await call("owner", sharePath, { method: "DELETE" }), 204);
  assert.equal((await open("recipient", page)).status, 404);
  const sharedIndex = await open("recipient", "/files/");
  assert.equal(sharedIndex.status, 200);
  assert.doesNotMatch(await sharedIndex.text(), /Stale files/u);
  await ok(
    await call("owner", `/chats/${chat.id}/files`, {
      method: "POST",
      body: {
        action: "rename",
        id: html.id,
        expectedVersion: html.version,
        filename: "renamed.html",
      },
    }),
  );
  const renamed = await open("owner", page);
  assert.equal(renamed.headers.get("content-disposition"), "inline; filename*=UTF-8''renamed.html");
  assert.equal(await renamed.text(), "<h1>Page</h1>");
  const { chat: current } = await ok(await call("owner", `/chats/${chat.id}`));
  await ok(
    await call("owner", `/chats/${chat.id}`, {
      method: "DELETE",
      headers: { "if-match": current.version },
    }),
  );
  assert.equal(await (await open("owner", page)).text(), "<h1>Page</h1>");
  const saved = await open("owner", "/files/saved/");
  assert.equal(saved.status, 200);
  assert.ok((await saved.text()).includes(`href="${page}">renamed.html</a>`));
  assert.equal((await open("owner", `/files/saved/~${html.id}`)).status, 404);
  const opaque = { origin: "null", "sec-fetch-site": "cross-site" };
  for (const response of [
    await open("owner", "/api/protected/v1/me", { ...opaque, "sec-fetch-mode": "cors" }),
    await open(
      "owner",
      "/api/protected/v1/chats",
      { ...opaque, "sec-fetch-mode": "navigate" },
      { method: "POST", body: new URLSearchParams({ title: "Refused" }) },
    ),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "invalid_origin");
  }
  assert.equal(
    (await open("owner", "/api/protected/v1/me", { "sec-fetch-site": "same-site" })).status,
    403,
  );
});

async function sendSyntheticChatTurn(
  call: Awaited<ReturnType<typeof createSharingFixture>>["call"],
  member: Member,
  chatId: string,
  text: string,
  replyTo?: ProtectedReplyPost,
) {
  const response = await call(member, `/chats/${chatId}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text, replyTo },
  });
  const stream = await response.text();
  assert.equal(response.status, 200, stream);
  assert.match(stream, /"type":"done"/u);
}

void test("Health returns usable model and cause keys for a failed run", async (t) => {
  const from = Date.now() - 1_000;
  const { call, ok, stateDir } = await createSharingFixture(t, async () => {
    throw new ProtectedError(502, "synthetic_health_failure", "Synthetic failure.");
  });
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const response = await call("admin", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Fail" },
  });
  const stream = await response.text();
  assert.match(stream, /"type":"error"/u);
  const { runId } = JSON.parse(stream.split("\n", 1)[0]!);
  await waitForTelemetry(stateDir, runId);
  const window = `from=${from}&to=${Date.now() + 1_000}`;
  const overview = await ok(await call("admin", `/admin/health?${window}`));
  const modelKey = overview.models[0].key;
  assert.notEqual(modelKey, "***");
  const breakdown = await ok(
    await call(
      "admin",
      `/admin/health/breakdown?${window}&modelKey=${encodeURIComponent(modelKey)}`,
    ),
  );
  const causeKey = breakdown.causes[0].key;
  assert.notEqual(causeKey, "***");
  const runs = await ok(
    await call(
      "admin",
      `/admin/health/runs?${window}&modelKey=${encodeURIComponent(modelKey)}&causeKey=${encodeURIComponent(causeKey)}`,
    ),
  );
  assert.deepEqual(
    runs.runs.map((run: { runId: string }) => run.runId),
    [runId],
  );
});

void test("existing chats keep distinct Send run IDs for one reused alias", async (t) => {
  const unlistedCode = "synthetic_private_error_code";
  const { call, ok, restart, stop, stateDir, databasePath } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Hold for Stop") {
        turn.signal.throwIfAborted();
        await new Promise<never>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      if (turn.input.text === "Fail with an unlisted code") {
        throw new ProtectedError(502, unlistedCode, "Synthetic unlisted failure.");
      }
    },
  );
  const { chat: first } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const { chat: second } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const requestId = randomUUID();
  const send = (chatId: string, text = "Synthetic Send", alias = requestId) =>
    call("admin", `/chats/${chatId}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text, requestId: alias },
    });
  const receipt = async (chatId: string, alias = requestId) =>
    ok(await call("admin", `/chats/${chatId}/turns/${alias}`));
  const settle = async (chatId: string) => {
    const response = await send(chatId);
    const stream = await response.text();
    assert.equal(response.status, 200, stream);
    const start = JSON.parse(stream.split("\n", 1)[0]!);
    assert.equal(start.type, "start");
    assert.equal(start.requestId, requestId);
    assert.equal(typeof start.runId, "string");
    assert.notEqual(start.runId, requestId);
    assert.match(stream, /"type":"done"/u);
    return start.runId;
  };
  const firstRun = await settle(first.id);
  const duplicate = await send(first.id);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error.code, "turn_already_admitted");
  assert.equal((await receipt(first.id)).runId, firstRun);
  await waitForTelemetry(stateDir, firstRun);
  assert.equal(
    (await ok(await call("admin", `/admin/health?requestId=${requestId}`))).run.runId,
    firstRun,
  );
  const exactHealthPath = `/admin/health/runs/${firstRun}`;
  assert.equal((await ok(await call("admin", exactHealthPath))).run.requestId, requestId);
  assert.equal((await call("owner", exactHealthPath)).status, 403);

  const secondRun = await settle(second.id);
  assert.notEqual(firstRun, secondRun);
  await waitForTelemetry(stateDir, secondRun);
  assert.equal((await call("admin", `/admin/health?requestId=${requestId}`)).status, 409);
  const heldAlias = randomUUID();
  const held = await send(second.id, "Hold for Stop", heldAlias);
  assert.equal(held.status, 200);
  const reader = held.body!.getReader();
  const start = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal(start.type, "start");
  assert.notEqual(start.runId, heldAlias);
  assert.deepEqual(await receipt(second.id, heldAlias), {
    state: "running",
    requestId: heldAlias,
    runId: start.runId,
  });
  assert.equal((await ok(await call("admin", `/chats/${second.id}`))).activeRun.id, start.runId);
  const busy = await send(second.id, "Duplicate while running", heldAlias);
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error.code, "busy");
  const stopRun = (runId: string) =>
    call("admin", `/chats/${second.id}/runs/${runId}/stop`, { method: "POST" });
  assert.equal((await stopRun(heldAlias)).status, 404);
  assert.deepEqual(await ok(await stopRun(start.runId)), { stopped: true });
  while (!(await reader.read()).done) {
    // Drain settlement before restarting the fixture.
  }
  await waitForTelemetry(stateDir, start.runId);
  const memberStop = await ok(await call("admin", `/admin/health?requestId=${heldAlias}`));
  assert.equal(memberStop.run.runId, start.runId);
  assert.equal(memberStop.run.outcome, "stopped");
  assert.equal(memberStop.run.causeKey, null);
  const shutdownAlias = randomUUID();
  const shutdownTurn = await send(second.id, "Hold for Stop", shutdownAlias);
  assert.equal(shutdownTurn.status, 200);
  const shutdownReader = shutdownTurn.body!.getReader();
  assert.equal(
    JSON.parse(new TextDecoder().decode((await shutdownReader.read()).value)).type,
    "start",
  );
  await restart();
  while (!(await shutdownReader.read()).done) {
    // Let the buffered terminal event settle.
  }
  const shutdownStop = await ok(await call("admin", `/admin/health?requestId=${shutdownAlias}`));
  assert.equal(shutdownStop.run.outcome, "interrupted");
  assert.equal(shutdownStop.run.causeKey, "lifecycle:runtime_shutdown");
  const { chat: memberChat } = await ok(
    await call("owner", "/chats", { method: "POST", body: {} }),
  );
  const logoutAlias = randomUUID();
  const logoutTurn = await call("owner", `/chats/${memberChat.id}/turns`, {
    method: "POST",
    body: {
      provider: "sparky",
      model: "synthetic",
      text: "Hold for Stop",
      requestId: logoutAlias,
    },
  });
  assert.equal(logoutTurn.status, 200);
  const logoutReader = logoutTurn.body!.getReader();
  assert.equal(
    JSON.parse(new TextDecoder().decode((await logoutReader.read()).value)).type,
    "start",
  );
  assert.equal((await call("owner", "/logout", { method: "POST" })).status, 204);
  while (!(await logoutReader.read()).done) {
    // The revoked stream closes before the turn necessarily finishes.
  }
  await restart();
  const logoutStop = await ok(await call("admin", `/admin/health?requestId=${logoutAlias}`));
  assert.equal(logoutStop.run.outcome, "interrupted");
  assert.equal(logoutStop.run.causeKey, "lifecycle:access_lost");
  assert.equal((await receipt(first.id)).runId, firstRun);
  assert.equal((await receipt(second.id)).runId, secondRun);
  const missingSignInAlias = randomUUID();
  const missingSignIn = await call("admin", `/chats/${first.id}/turns`, {
    method: "POST",
    body: {
      provider: "github-copilot",
      model: "synthetic-copilot",
      text: "Send without a provider sign-in",
      requestId: missingSignInAlias,
    },
  });
  assert.equal(missingSignIn.status, 401);
  assert.equal((await missingSignIn.json()).error.code, "provider_credential_required");
  const unlistedAlias = randomUUID();
  const unlisted = await send(first.id, "Fail with an unlisted code", unlistedAlias);
  assert.equal(unlisted.status, 200);
  assert.match(await unlisted.text(), /"type":"error"/u);
  await stop();

  const legacy = new DatabaseSync(databasePath, { readOnly: true });
  const traces = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const oldRows = legacy
      .prepare("SELECT id, chat_id, error_code FROM protected_feedback_runs WHERE request_id = ?")
      .all(requestId);
    assert.equal(oldRows.find(({ id }) => id === firstRun)?.chat_id, first.id);
    assert.equal(oldRows.find(({ id }) => id === secondRun)?.chat_id, second.id);
    const refusal = oldRows.find(({ error_code }) => error_code === "turn_already_admitted");
    assert.ok(refusal && typeof refusal.id === "string");
    const outcomes = new Map(
      traces
        .prepare("SELECT trace_id, outcome FROM traces WHERE request_id = ?")
        .all(requestId)
        .map(({ trace_id, outcome }) => [trace_id, outcome]),
    );
    assert.deepEqual(
      [outcomes.size, outcomes.get(firstRun), outcomes.get(secondRun), outcomes.get(refusal.id)],
      [3, "complete", "complete", "refused"],
    );
    const timingRows = traces
      .prepare("SELECT trace_id, facts_json FROM events WHERE type = 'turn.timing'")
      .all();
    const turnTimings = new Map(
      timingRows.map(({ trace_id, facts_json }) => {
        assert(typeof trace_id === "string");
        assert(typeof facts_json === "string");
        return [trace_id, JSON.parse(facts_json)];
      }),
    );
    assert.ok(turnTimings.has(shutdownStop.run.runId));
    assert.equal(turnTimings.size, timingRows.length);
    const readError = traces.prepare(`
      SELECT t.outcome, d.facts_json
      FROM traces t JOIN events d USING (trace_id)
      WHERE t.request_id = ? AND d.type = 'turn.diagnostics'
    `);
    const missingSignInTrace = readError.get(missingSignInAlias);
    assert.equal(missingSignInTrace?.outcome, "refused");
    assert.ok(typeof missingSignInTrace?.facts_json === "string");
    assert.equal(
      JSON.parse(missingSignInTrace.facts_json).run_error_code,
      "provider_credential_required",
    );
    const unlistedTrace = readError.get(unlistedAlias);
    assert.equal(unlistedTrace?.outcome, "failed");
    assert.ok(typeof unlistedTrace?.facts_json === "string");
    assert.equal(JSON.parse(unlistedTrace.facts_json).run_error_code, "unlisted_code");
    assert.doesNotMatch(unlistedTrace.facts_json, /synthetic_private_error_code/u);
    assert.partialDeepStrictEqual(turnTimings.get(firstRun), {
      turn_ordinal: 1,
      ending: "complete",
      first_model_output_ms: null,
      first_output_attempt: null,
    });
    assert.partialDeepStrictEqual(turnTimings.get(refusal.id), {
      turn_ordinal: 1,
      ending: "refused",
      admission_ms: null,
      provider_start_host_ms: null,
      first_visible_output_ms: null,
    });
    assert.equal(turnTimings.get(start.runId)?.ending, "stopped");
    const firstTiming = turnTimings.get(firstRun);
    assert.equal(typeof firstTiming.first_visible_output_ms, "number");
    assert.ok(firstTiming.admission_ms <= firstTiming.first_visible_output_ms);
    assert.ok(firstTiming.first_visible_output_ms <= firstTiming.completion_ms);
  } finally {
    traces.close();
    legacy.close();
  }
});

function seedLegacyPublication(databasePath: string, automationId: string, followerId: string) {
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE protected_automations SET visibility = 'shared' WHERE id = ?").run(
      automationId,
    );
    db.prepare(
      "INSERT INTO protected_automation_publications (automation_id, published_at) VALUES (?, 1000)",
    ).run(automationId);
    db.prepare(
      "INSERT INTO protected_automation_members (automation_id, profile_id, role, added_at) VALUES (?, ?, 'follower', 1001)",
    ).run(automationId, followerId);
    db.prepare(
      "INSERT INTO protected_automation_subscriptions (automation_id, profile_id, subscribed_at) VALUES (?, ?, 1001)",
    ).run(automationId, followerId);
  } finally {
    db.close();
  }
}

const originalStateDir = process.env.OPENCLAW_STATE_DIR;
const originalStorageKeyFile = process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE;
const originalHome = process.env.HOME;
const originalConfigPath = process.env.OPENCLAW_CONFIG_PATH;
const keyStateDir = path.resolve(".artifacts", `protected-sharing-key-${randomUUID()}`);
const keyFile = `${keyStateDir}.key`;
const webPush = mockSyntheticWebPush(suiteMock);
type WebPushSendArguments = Parameters<typeof webPush.runtime.sendNotification>;
after(webPush.restore);
// Synthetic Copilot accounts back journals only; their model list must stay off the network.
const copilotCatalog = suiteMock.module(
  new URL("../../extensions/github-copilot/api.ts", import.meta.url).href,
  {
    namedExports: {
      ...copilotApi,
      async resolveCopilotRuntimeAuth({ githubToken }: { githubToken: string }) {
        return {
          apiKey: githubToken,
          source: "fixture",
          baseUrl: "https://api.individual.githubcopilot.com",
        };
      },
      async fetchCopilotModelCatalog() {
        return [];
      },
    },
  },
);
after(() => copilotCatalog.restore());

before(async () => {
  await mkdir(keyStateDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(keyStateDir, "home"), { mode: 0o700 });
  await writeFile(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  process.env.OPENCLAW_STATE_DIR = keyStateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyFile;
  process.env.HOME = path.join(keyStateDir, "home");
  process.env.OPENCLAW_CONFIG_PATH = path.join(keyStateDir, "openclaw.json");
});

after(async () => {
  await rm(keyFile, { force: true });
  await rm(keyStateDir, { recursive: true, force: true });
  for (const [name, value] of [
    ["OPENCLAW_STATE_DIR", originalStateDir],
    ["OPENCLAW_PROTECTED_STORAGE_KEY_FILE", originalStorageKeyFile],
    ["HOME", originalHome],
    ["OPENCLAW_CONFIG_PATH", originalConfigPath],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

void test("Health shows a running chat's finished calls once, before and after the turn ends", async (t) => {
  const reached = createDeferredCore<void>();
  const attemptId = randomUUID();
  const fixture = await createSharingFixture(t, async (turn) => {
    turn.toolCalls?.start("live-search", "web_search");
    turn.toolCalls?.finish("live-search", { status: "done" });
    turn.modelAttempt?.({
      id: attemptId,
      number: 1,
      kind: "primary",
      provider: "sparky",
      model: "synthetic",
      outcome: "completed",
    });
    turn.modelRequest({
      requestId: randomUUID(),
      provider: "sparky",
      model: "synthetic",
      workClass: null,
      outcome: "completed",
      usageSource: "provider",
      wallDurationMs: 42,
      queueWaitMs: null,
      timeToHeadersMs: null,
      timeToFirstByteMs: null,
      timeToFirstOutputMs: null,
      timeToFirstTextMs: null,
      timeToFirstReasoningMs: null,
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
    });
    reached.resolve();
    await new Promise<never>((_, reject) => {
      turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
    });
  });
  const { call, ok } = fixture;
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const response = await call("admin", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Hold after live calls" },
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const start = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  await reached.promise;
  // Retention shares the telemetry writer queue, so it settles the live writes first.
  await fixture.app.expireRetainedEvidence(Date.now());
  const detailPath = `/admin/health/runs/${start.runId}`;
  const types = (detail: { events: { type: string }[] }) =>
    detail.events
      .map(({ type }) => type)
      .filter((type) => ["tool.call", "model.attempt", "model.request"].includes(type))
      .toSorted();
  const live = await ok(await call("admin", detailPath));
  assert.equal(live.run.outcome, "running");
  assert.equal(typeof live.run.lastActivityAtMs, "number");
  assert.deepEqual(types(live), ["model.attempt", "model.request", "tool.call"]);

  assert.deepEqual(
    await ok(await call("admin", `/chats/${chat.id}/runs/${start.runId}/stop`, { method: "POST" })),
    { stopped: true },
  );
  while (!(await reader.read()).done) {
    // Drain settlement so the turn-end trace is written.
  }
  await fixture.app.expireRetainedEvidence(Date.now());
  const ended = await ok(await call("admin", detailPath));
  assert.equal(ended.run.outcome, "stopped");
  assert.deepEqual(types(ended), ["model.attempt", "model.request", "tool.call"]);
});

void test("the owner test grant can read the shared model catalog but not change fallback", async (t) => {
  const { call, errorCode, id, ok } = await createSharingFixture(t, undefined, undefined, {
    ownerCopilotDelegation: { kind: "delegated-copilot", token: "github_pat_syntheticCatalog" },
  });
  const catalog = "/model-fallback?catalog=1";
  assert.deepEqual(await ok(await call("admin", catalog)), { models: [] });
  const deniedMember = await call("recipient", catalog, {
    headers: { [protectedApiTestHeader]: "1" },
  });
  assert.equal(deniedMember.status, 403);
  assert.equal(deniedMember.headers.has(protectedApiTestHeader), false);
  assert.equal(await errorCode(deniedMember), "owner_required");

  const requestId = randomUUID();
  const refusedSend = await call("admin", "/first-turns", {
    method: "POST",
    body: { provider: "sparky", text: "Synthetic Send", requestId, selectedAgentId: "nonexistent" },
  });
  assert.equal(await errorCode(refusedSend), "agent_unavailable");
  assert.equal(refusedSend.headers.get(protectedApiRequestIdHeader), requestId);

  for (const storage of ["isolated", "owner"]) {
    const headers: Record<string, string> =
      storage === "isolated"
        ? { "x-test-login": "owner-test", "x-grogu-profile": id("development") }
        : { "x-test-login": "owner-test", "x-grogu-owner-storage": "owner" };
    assert.deepEqual(await ok(await call("admin", catalog, { headers })), { models: [] });
    const deniedWrite = await call("admin", "/model-fallback", {
      method: "PUT",
      body: { enabled: false, replacementModel: null },
      headers,
    });
    assert.equal(deniedWrite.status, 403);
    assert.equal(deniedWrite.headers.get(protectedApiTestHeader), "1");
    assert.equal(await errorCode(deniedWrite), "owner_required");
  }
});

async function assertOwnerTestPrivateData(
  t: TestContext,
  { call, ok, id, usersRoot, encryption }: Awaited<ReturnType<typeof createSharingFixture>>,
  ownerStorage: Record<string, string>,
  isolated: Record<string, string>,
  chatId: string,
) {
  const started = performance.now();
  type Init = NonNullable<Parameters<typeof call>[2]>;
  const request = (selected: boolean, route: string, init: Init = {}) =>
    call("admin", route, {
      ...init,
      headers: { ...(selected ? ownerStorage : isolated), ...init.headers },
    });
  const owner = (route: string, init?: Init) => request(true, route, init);
  const post = (body: object): Init => ({ method: "POST", body });
  const remove = (version: string): Init => ({
    method: "DELETE",
    headers: { "if-match": version },
  });
  const read = async (selected: boolean, route: string, status = 200, init?: Init) => {
    const response = await request(selected, route, init);
    const body = await response.text();
    assert.equal(response.status, status, `${init?.method ?? "GET"} ${route}: ${body}`);
    return body;
  };
  const chatRoute = `/chats/${chatId}`;
  const fileText = "Synthetic private file.";
  const method = "Review the synthetic owner source.";
  const noteText = "Synthetic private memory.";
  const seedAutomation = async () => {
    const { defaultAgentId: agentId } = await ok(await owner("/automations/catalog"));
    const { automation } = await ok(
      await owner(
        "/automations",
        post({
          name: "Synthetic private automation",
          instructions: "Read the synthetic source.",
          whenToNotify: "Never.",
          howToCheck: method,
          agentId,
          model: { provider: "sparky", id: "synthetic" },
          contextAccess: "isolated",
          schedule: { kind: "every", everyMs: 3_600_000 },
        }),
      ),
      201,
    );
    const route = `/automations/${automation.id}`;
    const edited = await ok(
      await owner(route, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: { howToCheck: "Use the revised synthetic method." },
      }),
    );
    const historyRoute = `${route}/how-to-check/history`;
    const history = await read(true, historyRoute);
    const original = JSON.parse(history).versions.find(
      ({ howToCheck }: { howToCheck: string }) => howToCheck === method,
    );
    assert.ok(original);
    return {
      detail: historyRoute,
      evidence: method,
      list: "/automations",
      itemId: automation.id,
      write: `${route}/how-to-check/restore`,
      change: {
        ...post({ revision: original.revision }),
        headers: { "if-match": edited.automation.version },
      },
      before: history,
    };
  };
  const seedMemory = async () => {
    const owned = await createAuthorizedUserFiles({
      profileId: id("admin"),
      usersRoot,
      encryption,
      maxBytes: 4096,
      assertCurrent() {},
    });
    try {
      await owned.write("member-memory/memory/owner.md", noteText);
    } finally {
      owned.dispose();
    }
    const { notes } = await ok(await owner("/memory"));
    assert.equal(notes.length, 1);
    const route = `/memory/${notes[0].id}`;
    const note = await read(true, route);
    return {
      detail: route,
      evidence: noteText,
      list: "/memory",
      itemId: notes[0].id,
      before: note,
    };
  };
  const [chat, { artifact }, automation, memory] = await Promise.all([
    read(true, chatRoute),
    owner(
      `${chatRoute}/files`,
      post({
        action: "create",
        filename: "owner.txt",
        encoding: "utf8",
        content: fileText,
        attachToChat: false,
      }),
    ).then((response) => ok(response)),
    seedAutomation(),
    seedMemory(),
  ]);
  const artifactRoute = `/artifacts/${artifact.id}`;
  const probes = [
    {
      detail: chatRoute,
      evidence: chatId,
      list: "/chats",
      itemId: chatId,
      write: chatRoute,
      change: remove(JSON.parse(chat).chat.version),
      before: chat,
    },
    {
      detail: `${artifactRoute}/download`,
      evidence: fileText,
      list: "/artifacts",
      itemId: artifact.id,
      write: artifactRoute,
      change: remove(artifact.version),
    },
    automation,
    memory,
  ];
  const snapshots = await Promise.all(
    probes.map(async ({ detail, evidence, before: original }) => {
      const snapshot = original ?? (await read(true, detail));
      assert.ok(snapshot.includes(evidence), `Owner ${detail} must return its seeded data.`);
      return snapshot;
    }),
  );
  await Promise.all(
    probes.map(async ({ detail, evidence, list, itemId }) => {
      const [foreign, foreignList] = await Promise.all([
        read(false, detail, 404),
        read(false, list),
      ]);
      assert.ok(!foreign.includes(evidence), `Denied ${detail} leaked data.`);
      if (list === "/memory") {
        assert.deepEqual(JSON.parse(foreignList).notes, []);
      }
      assert.ok(!foreignList.includes(`"${itemId}"`), `Foreign ${list} leaked ${itemId}.`);
    }),
  );
  await Promise.all(
    probes.map(async (probe) => {
      if ("write" in probe) {
        const refusal = await read(false, probe.write, 404, probe.change);
        assert.ok(!refusal.includes(probe.evidence), `Denied ${probe.write} leaked data.`);
      }
    }),
  );
  await Promise.all(
    probes.map(async ({ detail }, index) => {
      assert.equal(
        await read(true, detail),
        snapshots[index],
        `Foreign requests changed ${detail}.`,
      );
    }),
  );
  t.diagnostic(`Private matrix: ${Math.round(performance.now() - started)} ms incremental`);
}

void test("Main opens empty without reading legacy history", async (t) => {
  const { call, ok, chats, id, useCanonicalTurns } = await createSharingFixture(t);
  const { chatId } = await ok(await call("admin", "/conversations/main", {}));
  const authority = { profileId: id("admin"), assertCurrent() {} };
  useCanonicalTurns({
    models: [],
    async run() {
      assert.fail("Import does not run a model.");
    },
    mainJournalWorker: {
      async openNativeCopilot() {
        assert.fail("A read must not open a journal worker.");
      },
    },
  });
  const opened = await ok(await call("admin", `/chats/${chatId}`, {}));
  assert.deepEqual(opened.chat.messages, []);
  assert.equal((await chats.readEntry(authority, chatId)).protectedSdkJournal, undefined);
  await appendTranscriptMessages(
    { ...chats.scope(authority, chatId), sessionId: chatId },
    { messages: [{ message: { role: "user", content: "Earlier synthetic Main history." } }] },
  );
  const legacy = await call("admin", `/chats/${chatId}`, {});
  assert.equal(legacy.status, 409);
  assert.doesNotMatch(await legacy.text(), /Earlier synthetic Main history/u);
  const manual = await call("admin", `/chats/${chatId}/journal/import`, {
    method: "POST",
    body: { confirm: true },
  });
  assert.equal(manual.status, 404);
});

void test("native first-turn HTTP preserves the input only after journal admission", async (t) => {
  const { app, call, chats, id, ok, stateDir, stop, useCanonicalTurns } =
    await createSharingFixture(t, undefined, undefined, {
      managedResearchOwnerFactory: () => ({
        async reconcile(profileId) {
          return {
            automationId: managedResearchId(profileId),
            version: "1",
            enabled: false,
            managed: "research",
          };
        },
      }),
    });
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic scheduled journal proof",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const schedule = GatewayScheduler.prototype.schedule;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, job: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (job.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, job);
      }
      scheduled = job;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  await ok(
    await call("admin", `/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  const answer = "Synthetic completed journal reply.";
  let dispatches = 0;
  let reopenedInput: Pick<ProtectedTurn, "nativeHistory" | "availableAttachments"> | undefined;
  let scheduledChatId: string | undefined;
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    async run(turn) {
      dispatches++;
      if (turn.input.text === "Fail before admission") {
        throw new Error("Synthetic worker startup failure.");
      }
      if (turn.input.text === "Read the saved attachment") {
        reopenedInput = {
          nativeHistory: turn.nativeHistory,
          availableAttachments: turn.availableAttachments,
        };
        throw new Error("Synthetic worker startup failure on reopen.");
      }
      const journal = turn.prepareMainJournal;
      assert.ok(journal);
      const requestId = turn.input.requestId ?? turn.runId;
      if (turn.automationContextAccess) {
        assert.equal(turn.automationContextAccess, "isolated");
        assert.equal(turn.input.requestId, undefined);
        scheduledChatId = turn.id;
        const post = turn.sessionAccess.postResult;
        assert.ok(post);
        await assert.rejects(
          post({
            reference: saved.id,
            message: "Synthetic isolated post to an ordinary chat.",
            operationId: "isolated-ordinary-post",
            assertCurrent: turn.assertCurrent,
          }),
          { code: "post_isolated_destination" },
        );
        turn.decideNotification?.(false);
      } else {
        assert.ok(journal.onFirstMessage);
      }
      const worker = {
        bootGeneration: randomUUID(),
        workspaceId: randomUUID(),
        jobId: randomUUID(),
      };
      const checkpoint = await journal.prepare({ worker, readWorkerFence: () => worker });
      assert.ok(checkpoint.publishFirstMessage);
      const messageId = randomUUID();
      const event = {
        type: "user.message",
        id: randomUUID(),
        data: { messageId, clientTurnId: requestId, content: turn.input.text },
      };
      const sdkSessionId = randomUUID();
      const snapshot = (leaseId: string, ...events: object[]) => {
        const files = {
          "events.jsonl": Buffer.from(events.map((row) => `${JSON.stringify(row)}\n`).join("")),
          "workspace.yaml": Buffer.from("fixture: true\n"),
        };
        const manifest = {
          leaseId,
          sdkSessionId,
          files: Object.entries(files).map(([name, content]) => ({
            name,
            bytes: content.length,
            sha256: createHash("sha256").update(content).digest("hex"),
          })),
        };
        return {
          manifest,
          async read(name: keyof typeof files, offset: number, limit: number) {
            const bytes = files[name];
            const data = bytes.subarray(offset, offset + limit);
            return { data, totalBytes: bytes.length, eof: offset + data.length === bytes.length };
          },
        };
      };
      const first = snapshot(checkpoint.opening.leaseId, event);
      const admitted = {
        requestId,
        userText: turn.input.text,
        attachments: turn.input.attachments?.map(({ metadata }) => metadata),
      };
      const generation = await checkpoint.publishFirstMessage(first.manifest, first.read, {
        ...admitted,
        messageId,
        runId: turn.runId,
      });

      await journal.onFirstMessage?.();
      if (turn.input.text === "Fail after admission") {
        throw new Error("Synthetic provider failure after admission.");
      }
      const retryWorker = { ...worker, workspaceId: randomUUID(), jobId: randomUUID() };
      const retryFence = { worker: retryWorker, readWorkerFence: () => retryWorker };
      await assert.rejects(journal.prepare(retryFence, randomUUID()), {
        code: "main_history_changed",
      });
      const retry = await journal.prepare(retryFence, generation);
      assert.equal(retry.opening.sdkSessionId, sdkSessionId);
      assert.ok(retry.opening.restore);
      assert.equal(retry.publishFirstMessage, undefined);
      const turnId = randomUUID();
      const completed = snapshot(
        retry.opening.leaseId,
        event,
        { type: "assistant.turn_start", id: randomUUID(), data: { turnId } },
        { type: "assistant.message", id: randomUUID(), data: { turnId, content: answer } },
        { type: "assistant.turn_end", id: randomUUID(), data: { turnId } },
      );
      await turn.delta(answer);
      await retry.publish(completed.manifest, completed.read, {
        ...admitted,
        runId: turn.runId,
        answer,
      });
    },
  });
  const send = (text: string, requestId: string) => {
    const form = new FormData();
    form.set("turn", JSON.stringify({ provider: "sparky", text, requestId }));
    form.append("file", new File(["Synthetic note"], "note.txt", { type: "text/plain" }));
    return call("admin", "/first-turns", { method: "POST", body: form });
  };
  const rejected = randomUUID();
  const failed = await send("Fail before admission", rejected);
  assert.equal(failed.status, 200);
  assert.match(await failed.text(), /"type":"error"/u);
  assert.equal((await call("admin", `/first-turns/${rejected}`, {})).status, 404);
  const requestId = randomUUID();
  const input = "Fail after admission";
  const response = await send(input, requestId);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"type":"error"/u);
  const { chat } = await ok(await call("admin", `/first-turns/${requestId}`, {}));
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].text, input);
  assert.equal(chat.messages[0].requestId, requestId);
  assert.equal(chat.messages[0].attachments?.[0]?.name, "note.txt");
  assert.equal((await send(input, requestId)).status, 409);
  assert.equal(dispatches, 2);
  const reopened = await call("admin", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Read the saved attachment" },
  });
  assert.equal(reopened.status, 200);
  assert.match(await reopened.text(), /"type":"error"/u);
  assert.deepEqual(reopenedInput, {
    nativeHistory: undefined,
    availableAttachments: chat.messages[0].attachments,
  });
  const successfulRequest = randomUUID();
  const successfulInput = "Complete this journal turn.";
  const success = await send(successfulInput, successfulRequest);
  assert.equal(success.status, 200);
  const frames = (await success.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(isRecord);
  assert.equal(frames.find(({ type }) => type === "delta")?.text, answer);
  assert.equal(frames.at(-1)?.type, "done");
  const savedResponse: unknown = await ok(
    await call("admin", `/first-turns/${successfulRequest}`, {}),
  );
  assert.ok(Value.Check(ProtectedChatResponseSchema, savedResponse));
  const { chat: saved } = savedResponse;
  assert.deepEqual(
    saved.messages.map(({ text }) => text),
    [successfulInput, answer],
  );
  const [savedInput, savedReply] = saved.messages;
  assert.ok(savedInput && savedReply);
  assert.equal(savedInput.requestId, successfulRequest);
  assert.equal(savedInput.attachments?.[0]?.name, "note.txt");
  const authority = { profileId: id("admin"), assertCurrent() {} };
  const entry = await chats.readEntry(authority, saved.id);
  const runId: unknown = frames.find(({ type }) => type === "start")?.runId;
  assert.ok(typeof runId === "string");
  const source = {
    sessionKey: chats.scope(authority, saved.id).sessionKey,
    sessionId: saved.id,
    lifecycleRevision: entry.lifecycleRevision ?? null,
    runId,
  };
  assert.deepEqual(await chats.readRunSource(authority, source), {
    responseId: savedReply.id,
  });
  assert.equal(await chats.readRunSource(authority, { ...source, runId: randomUUID() }), undefined);

  assert.ok(scheduled);
  await scheduled.run();
  const history: unknown = await ok(
    await call("admin", `/automations/${automation.id}/run-history`, {}),
  );
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  const [occurrence] = history.runs;
  assert.equal(occurrence?.trigger, "scheduled");
  assert.equal(occurrence?.status, "succeeded");
  assert.ok(occurrence.resultId && scheduledChatId);
  const scheduledEntry = await chats.readEntry(authority, scheduledChatId);
  const scheduledMessages = (await chats.read(authority, scheduledChatId)).messages;
  assert.equal(scheduledMessages.length, 2);
  assert.equal(scheduledMessages[0]?.runId, occurrence.id);
  assert.equal(scheduledMessages[1]?.runId, occurrence.id);
  assert.equal(scheduledMessages[1]?.text, answer);
  assert.deepEqual(
    await chats.readRunSource(authority, {
      sessionKey: chats.scope(authority, scheduledChatId).sessionKey,
      sessionId: scheduledChatId,
      lifecycleRevision: scheduledEntry.lifecycleRevision ?? null,
      runId: occurrence.id,
    }),
    { responseId: scheduledMessages[1]?.id },
  );
  await stop();
  const traces = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const timingRows = traces
      .prepare("SELECT facts_json FROM events WHERE type = 'turn.timing' AND trace_id = ?")
      .all(occurrence.id);
    assert.equal(timingRows.length, 1);
    const [timing] = timingRows;
    assert.ok(typeof timing?.facts_json === "string");
    assert.partialDeepStrictEqual(JSON.parse(timing.facts_json), {
      turn_ordinal: 1,
      ending: "complete",
      first_visible_output_ms: null,
      warm_outcome: "no_lookup",
    });
  } finally {
    traces.close();
  }
});

void test("the service owner can start chats above the member count limit", async (t) => {
  const { call, ok, stateDir } = await createSharingFixture(t, undefined, undefined, {
    maxChatsPerUser: 1,
  });
  const previousState = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    if (previousState === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousState;
    }
  });
  const create = (member: "admin" | "owner") =>
    call(member, "/chats", { method: "POST", body: { title: "Existing chat" } });
  const { chat: existing } = await ok(await create("admin"));
  const first = await call("admin", "/first-turns", {
    method: "POST",
    body: { provider: "sparky", text: "New chat", requestId: randomUUID() },
  });
  assert.equal(first.status, 200, await first.clone().text());
  await first.text();
  const { chat: another } = await ok(await create("admin"));
  const { chats } = await ok(await call("admin", "/chats"));
  assert.ok(chats.some(({ id }: { id: string }) => id === existing.id));
  assert.ok(chats.some(({ id }: { id: string }) => id === another.id));

  await ok(await create("owner"));
  const limited = await create("owner");
  assert.equal(limited.status, 422);
  const { error } = await limited.json();
  assert.equal(error.code, "chat_limit_reached");
  assert.match(error.message, /maximum of 1 chat\b/u);
});

void test("owner automation inventory scopes counts and pages to the selected admission", async (t) => {
  const { call, ok, removeMember } = await createSharingFixture(t);
  const create = async (member: "admin" | "owner") =>
    (
      await ok(
        await call(member, "/automations", {
          method: "POST",
          body: {
            name: `Synthetic ${member} schedule`,
            instructions: "Read synthetic updates.",
            whenToNotify: "Never.",
            agentId: "grogu",
            model: { provider: "sparky", id: "synthetic" },
            schedule: { kind: "every", everyMs: 60_000 },
          },
        }),
        201,
      )
    ).automation;
  await create("admin");
  const automation = await create("owner");
  const route = "/admin/automations";
  const all = await ok(await call("admin", route));
  assert.equal(all.total, 2);
  const item = all.items.find((row: { id: string }) => row.id === automation.id);
  assert.ok(item);
  const person = item.person.id;
  const scoped = `${route}?person=${person}`;
  const start = performance.now();
  const result = await ok(await call("admin", scoped));
  t.diagnostic(`Inventory-only request: ${(performance.now() - start).toFixed(1)} ms`);
  assert.deepEqual(result, { total: 1, active: 0, paused: 1, items: [item], nextCursor: null });
  assert.deepEqual(await ok(await call("admin", `${scoped}&cursor=${automation.id}`)), {
    ...result,
    items: [],
  });
  assert.equal((await call("admin", `${scoped}&person=${person}`)).status, 400);
  assert.equal((await call("admin", `${route}?person=`)).status, 400);
  assert.equal((await call("owner", scoped)).status, 403);
  assert.equal(
    (await ok(await call("admin", "/me"))).capabilities.ownerAutomationInventoryByPerson,
    true,
  );
  assert.equal(
    (await ok(await call("owner", "/me"))).capabilities.ownerAutomationInventoryByPerson,
    undefined,
  );
  await removeMember("owner");
  assert.deepEqual(await ok(await call("admin", scoped)), {
    total: 0,
    active: 0,
    paused: 0,
    items: [],
    nextCursor: null,
  });
});

void test("a settled scheduled personal read failure is visible only in its owner's run history", async (t) => {
  let modelTurns = 0;
  const { call, ok, restart, stateDir, id } = await createSharingFixture(t, async () => {
    modelTurns++;
    throw new Error("Unrelated synthetic model failure");
  });
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic scheduled read",
        instructions: "Check the synthetic source.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const memberAdmission = (await listProtectedAdmissions(stateDir)).find(
    (entry) => entry.profileId === id("admin"),
  );
  assert.ok(memberAdmission?.subject);
  const member = { ...memberAdmission, profileId: id("admin"), subject: memberAdmission.subject };
  const operation = { connectionId: "synthetic", tool: "read_events", arguments: {} };
  const key = `protected-automation:${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== key) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  let connection: "unavailable" | "reauthorization_required" | undefined;
  let inspected = 0;
  let occurrenceId: string | undefined;
  const binding = {
    connectionId: operation.connectionId,
    connectionGeneration: "generation",
    policyId: "synthetic-policy",
  };
  let epoch = randomUUID();
  const grantCommand = (
    fields: Parameters<typeof runProtectedAutomationPersonalReadGrantForOwner>[1],
  ) =>
    runProtectedAutomationPersonalReadGrantForOwner(
      captureProtectedStateWorkerContext(stateDir),
      fields,
      {
        human: member,
        configuredOwner: { issuer: member.issuer, subject: member.subject },
        assertCurrent() {},
      },
    );
  const grantScope = {
    automationId: automation.id,
    definitionRevision: Number(automation.version),
    kind: "calendar" as const,
  };
  await restart({
    syntheticScheduledPersonalRead: {
      grant: {
        profileId: member.profileId,
        automationId: automation.id,
        definitionRevision: Number(automation.version),
        operation,
        expiresAt: Number.MAX_SAFE_INTEGER,
        revoked: new AbortController().signal,
      },
      member: {
        id: member.id,
        profileId: member.profileId,
        issuer: member.issuer,
        subject: member.subject,
        revision: member.revision,
      },
      operation,
      onOccurrence(scope) {
        occurrenceId = scope.occurrence.runId;
      },
      async inspectFailureForTest(occurrence) {
        inspected++;
        const decision = await grantCommand({
          ...grantScope,
          definitionRevision: occurrence.definitionRevision,
          action: "check",
          binding,
          epoch,
        });
        if (decision.status === "needs_review" || decision.status === "binding_mismatch") {
          return decision.status;
        }
        assert.equal(decision.status, "grant_matches");
        return connection;
      },
    },
  });
  const item = `/automations/${automation.id}`;
  const setEnabled = async (version: string, enabled: boolean) =>
    (
      await ok(
        await call("admin", item, {
          method: "PATCH",
          headers: { "if-match": version },
          body: { enabled },
        }),
      )
    ).automation;
  const enabled = await setEnabled(automation.version, true);
  const runScheduled = async () => {
    assert.ok(scheduled && "atMs" in scheduled);
    const { atMs, run } = scheduled;
    await run();
    const result = await ok(await call("admin", `${item}/run-history`, {}));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, result));
    const [row] = result.runs;
    assert.ok(row);
    assert.equal(row.scheduledAtMs, atMs);
    assert.equal(row.trigger, "scheduled");
    assert.equal(row.status, "failed");
    assert.equal(row.resultId, null);
    return row;
  };

  const missing = await runScheduled();
  assert.equal(missing.id, occurrenceId);
  assert.equal(missing.errorCode, "personal_read_needs_review");
  const scope = { ...grantScope, definitionRevision: Number(enabled.version) };
  const review = await grantCommand({ ...scope, action: "prepare", binding });
  assert.equal(review.status, "review_prepared");
  const approved = await grantCommand({ ...scope, action: "approve", epoch: review.epoch });
  assert.equal(approved.status, "grant_recorded");
  const changed = await runScheduled(); // Stale epoch cannot match the newly approved binding.
  assert.equal(changed.errorCode, "personal_read_needs_review");
  epoch = approved.epoch;
  connection = "unavailable";
  const unavailable = await runScheduled();
  assert.equal(unavailable.errorCode, "personal_read_connection_unavailable");
  connection = "reauthorization_required";
  const reconnect = await runScheduled();
  assert.equal(reconnect.errorCode, "personal_read_reauthorization_required");
  assert.equal(reconnect.id, occurrenceId);
  const revoked = await grantCommand({ ...scope, action: "revoke", epoch });
  assert.equal(revoked.status, "revoked");
  assert.equal((await runScheduled()).errorCode, "personal_read_needs_review");
  assert.equal(modelTurns, 0);
  assert.equal(inspected, 5);
  assert.equal((await call("owner", `${item}/run-history`, {})).status, 404);
  assert.equal((await call("owner", `/chats/${reconnect.runChatId}`, {})).status, 404);
  const { chat } = await ok(await call("admin", `/chats/${reconnect.runChatId}`, {}));
  assert.deepEqual(chat.automationRun, { automationId: automation.id });
  assert.deepEqual(chat.messages, [], "failure codes must not become model or chat messages");
  assert.deepEqual((await ok(await call("admin", `${item}/runs`, {}))).runs, []);
  assert.deepEqual(
    (await call("owner", `/automations/public/${automation.id}/runs`, {})).status,
    404,
  );
  assert.deepEqual((await ok(await call("owner", "/automations/inbox", {}))).entries, []);
  const inventory = await ok(await call("admin", "/admin/automations", {}));
  assert.equal(
    inventory.items.find((row: { id: string }) => row.id === automation.id)?.lastRun?.errorCode,
    "turn_failed",
  );

  const paused = await setEnabled(enabled.version, false);
  const resumed = await setEnabled(paused.version, true);
  const ordinary = await runScheduled();
  assert.equal(ordinary.errorCode, "turn_failed");
  assert.notEqual(ordinary.id, occurrenceId);
  assert.equal(inspected, 5, "retired injection cannot project a personal read failure");
  assert.equal(modelTurns, 1);

  const calendarScope = { ...grantScope, definitionRevision: Number(resumed.version) };
  const calendarReview = await grantCommand({ ...calendarScope, action: "prepare", binding });
  assert.equal(calendarReview.status, "review_prepared");
  const calendarGrant = await grantCommand({
    ...calendarScope,
    action: "approve",
    epoch: calendarReview.epoch,
  });
  assert.equal(calendarGrant.status, "grant_recorded");
  const continuity = new AbortController();
  const readerSteps: string[] = [];
  let loseContinuity = false;
  const event = {
    title: "Synthetic appointment",
    start: "2026-03-01T10:00:00Z",
    end: "2026-03-01T11:00:00Z",
    isAllDay: false,
  };
  let consumedRunId: string | undefined;
  await restart({
    localScheduledCalendarRead: {
      registration: {
        ...calendarScope,
        ...binding,
        kind: "scheduled-calendar",
        profileId: member.profileId,
        epoch: calendarGrant.epoch,
      },
      selectedCalendarIds: ["test-calendar"],
      arguments: {
        calendarId: "test-calendar",
        start: "2026-03-01T00:00:00Z",
        end: "2026-03-02T00:00:00Z",
        limit: 3,
      },
      revoked: new AbortController().signal,
      continuity: continuity.signal,
      consumePrivateEvents(occurrence, data) {
        consumedRunId = occurrence.runId;
        assert.deepEqual(data, { events: [event], truncated: false });
        readerSteps.push("consume");
        return undefined;
      },
      host: {
        async observeStatus(requested) {
          readerSteps.push("status");
          return requested;
        },
        async admit(launch, _signal, verify) {
          await verify();
          readerSteps.push("admit");
          if (loseContinuity) {
            continuity.abort();
          }
          return {
            binding: launch,
            async call() {
              readerSteps.push("read");
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      events: [{ ...event, calendarId: "test-calendar" }],
                      truncated: false,
                    }),
                  },
                ],
              };
            },
          };
        },
        async retire(launch) {
          readerSteps.push("retire");
          return launch;
        },
      },
    },
  });
  const consumed = await runScheduled();
  assert.equal(consumed.errorCode, "turn_failed", "no private publication means no success");
  assert.equal(consumedRunId, consumed.id);
  assert.deepEqual(readerSteps.splice(0), ["status", "admit", "read", "retire", "consume"]);
  const privateChat = await ok(await call("admin", `/chats/${consumed.runChatId}`, {}));
  assert.deepEqual(privateChat.chat.messages, []);
  assert.equal((await call("owner", `/chats/${consumed.runChatId}`, {})).status, 404);
  assert.deepEqual((await ok(await call("admin", `${item}/runs`, {}))).runs, []);
  assert.deepEqual(
    (await call("owner", `/automations/public/${automation.id}/runs`, {})).status,
    404,
  );
  assert.deepEqual((await ok(await call("admin", "/automations/inbox", {}))).entries, []);
  assert.deepEqual((await ok(await call("owner", "/automations/inbox", {}))).entries, []);
  assert.equal(modelTurns, 1, "private consumption cannot start the ordinary model");

  loseContinuity = true;
  assert.equal((await runScheduled()).errorCode, "turn_failed");
  assert.deepEqual(readerSteps, ["status", "admit", "retire"]);
  assert.equal(modelTurns, 1, "lost Calendar continuity must not fall through to a model turn");
  t.diagnostic(
    `scheduled-personal-read-http ${JSON.stringify({
      runs: [missing, unavailable, reconnect],
      runChat: { automationRun: chat.automationRun, messages: chat.messages },
    })}`,
  );
});

void test("unwritable turn diagnostics emit safe host facts and send no push", async (t) => {
  const secret = "Synthetic private failure details";
  const { call, ok, stateDir, id } = await createSharingFixture(t, async () => {
    throw new ProtectedError(504, "provider_timeout", secret);
  });
  // The phone cannot show anything useful for this host fact, so it stays in the host log only.
  const sent = t.mock.method(webPush.runtime, "sendNotification", async () => ({
    statusCode: 201,
  }));
  // Registered after the fixture, so this runs once the closed app settles its tracked work.
  t.after(() => assert.equal(sent.mock.callCount(), 0));
  for (const member of ["admin", "owner"] as const) {
    await ok(
      await call(member, "/push/subscribe", {
        method: "POST",
        body: {
          endpoint: `https://push.example.invalid/${member}`,
          keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
        },
      }),
    );
  }
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const requestId = randomUUID();
  const logs: string[] = [];
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    const line = String(args[0]);
    if (
      line.startsWith('{"event":"protected-turn-diagnostic-unstored"') ||
      line.startsWith("Protected turn telemetry rejected:")
    ) {
      logs.push(line);
    }
    return Reflect.apply(stderr, process.stderr, args);
  });
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
      const [message, transferList] = args;
      if (isRecord(message) && message.type === "execute" && message.input instanceof Uint8Array) {
        const operation: unknown = deserialize(message.input);
        if (
          isRecord(operation) &&
          operation.type === "protectedUsage.record" &&
          isRecord(operation.input) &&
          isRecord(operation.input.telemetry) &&
          operation.input.telemetry.requestId === requestId &&
          isRecord(operation.input.telemetry.diagnostics)
        ) {
          return postMessage.call(
            this,
            {
              ...message,
              input: serialize({
                ...operation,
                input: {
                  ...operation.input,
                  telemetry: {
                    ...operation.input.telemetry,
                    diagnostics: { ...operation.input.telemetry.diagnostics, runId: randomUUID() },
                  },
                },
              }),
            },
            transferList,
          );
        }
      }
      return postMessage.apply(this, args);
    },
  );
  const response = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Synthetic prompt.", requestId },
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  const start = JSON.parse(stream.split("\n", 1)[0]!);
  assert.equal(start.type, "start");
  assert.equal(start.requestId, requestId);
  assert.notEqual(start.runId, requestId);
  assert.match(stream, /"reason":"timeout"/u);
  const [rejection, log] = logs;
  assert.equal(rejection, "Protected turn telemetry rejected: diagnostics_run_mismatch.\n");
  assert.ok(log);
  assert.equal(logs.length, 2);
  assert.match(log, new RegExp(`"runId":"${start.runId}".*"reason":"timeout"`, "u"));
  assert.ok(!log.includes(secret) && !log.includes(chat.id));
  assert.deepEqual(await ok(await call("owner", `/chats/${chat.id}/turn-diagnostics`)), {
    diagnostics: [],
  });
  const usage = await listProtectedUsage(stateDir, id("owner"), Date.now());
  assert.equal(
    usage.reduce((total, day) => total + day.errors, 0),
    1,
  );
});

void test("automation prompts use the run timezone for the start timestamp", async (t) => {
  const previousZone = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  t.after(() => {
    if (previousZone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previousZone;
    }
  });
  const start = Date.parse("2026-07-14T18:25:30.123Z");
  const observed: { text: string; timeZone?: string }[] = [];
  const { app, call, ok } = await createSharingFixture(t, async ({ input }) => {
    observed.push(input);
  });
  const jobs = new Map<string, Parameters<GatewayScheduler["schedule"]>[0]>();
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, job: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (!job.id.startsWith("protected-automation:")) {
        return schedule.call(this, job);
      }
      jobs.set(job.id, job);
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  for (const { cadence, zone, local } of [
    {
      cadence: { kind: "cron", expr: "0 9 * * *", tz: "America/Los_Angeles" },
      zone: "America/Los_Angeles",
      local: "2026-07-14T11:25:30.123-07:00",
    },
    {
      cadence: { kind: "every", everyMs: 3_600_000 },
      zone: "Asia/Tokyo",
      local: "2026-07-15T03:25:30.123+09:00",
    },
  ]) {
    const { automation } = await ok(
      await call("owner", "/automations", {
        method: "POST",
        body: {
          name: `Synthetic ${cadence.kind} clock`,
          instructions: "Read synthetic updates.",
          whenToNotify: "Never.",
          agentId: "grogu",
          model: { provider: "sparky", id: "synthetic" },
          contextAccess: "member",
          schedule: cadence,
        },
      }),
      201,
    );
    await ok(
      await call("owner", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: { enabled: true },
      }),
    );
    const job = jobs.get(`protected-automation:${automation.id}`);
    assert.ok(job);
    const clock = t.mock.method(Date, "now", () => start);
    try {
      await job.run();
    } finally {
      clock.mock.restore();
    }
    const input = observed.shift();
    assert.ok(input);
    assert.equal(input.timeZone, zone);
    assert.ok(
      input.text.includes(`Run started at ${local} (${start} Unix milliseconds).`),
      `Unexpected run clock: ${input.text.match(/Run started at [^\n]+/u)?.[0]}`,
    );
  }
});

void test("a release drain saves the interruption and waits for admitted automation writes", async (t) => {
  const entered = Promise.withResolvers<void>();
  const nativeWrite = Promise.withResolvers<void>();
  t.after(() => nativeWrite.resolve());
  const { app, call, ok, restart, databasePath } = await createSharingFixture(t, async (turn) => {
    assert.ok(turn.automationContextAccess);
    assert.ok(turn.sessionAccess.transcriptWriteSettlement);
    turn.sessionAccess.transcriptWriteSettlement.observe(nativeWrite.promise);
    entered.resolve();
    await new Promise<void>((_, reject) => {
      turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
    });
  });
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic interrupted automation",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "member",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await entered.promise;
  let drained = false;
  const draining = app.drainUserRequests(undefined, "release").then((result) => {
    drained = true;
    return result;
  });
  let runId: string;
  try {
    await execution;
    const history: unknown = await ok(await call("admin", `${item}/run-history`));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
    const [run] = history.runs;
    assert.equal(run?.status, "failed");
    runId = run.id;
    assert.equal(drained, false, "The release still owns an admitted native write.");
  } finally {
    nativeWrite.resolve();
  }
  assert.deepEqual(await draining, {
    drained: true,
    remainingUserRequests: 0,
  });
  await restart();
  const history: unknown = await ok(await call("admin", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.partialDeepStrictEqual(
    history.runs.find(({ id }) => id === runId),
    {
      status: "failed",
      errorCode: "interrupted",
      diagnostics: {
        runId,
        outcome: "failed",
        issue: {
          reason: "interrupted",
          summary: "Stopped by an Alcove update before the automation could finish.",
        },
      },
    },
  );
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const check = db
      .prepare(
        "SELECT pacing_next_at_ms AS atMs FROM protected_automation_run_chats WHERE automation_id = ?",
      )
      .get(automation.id);
    assert.ok(
      typeof check?.atMs === "number" && check.atMs > 0 && check.atMs < Date.now() + 60_000,
      "The interrupted run retries now, not at the hourly slot.",
    );
    assert.equal(
      db.prepare("SELECT error_code FROM protected_feedback_runs WHERE id = ?").get(runId)
        ?.error_code,
      "release",
    );
  } finally {
    db.close();
  }
});

void test("Research checks unfinished topics after a release or worker outage without normal backoff", async (t) => {
  const entered = Promise.withResolvers<void>();
  const factory = memberResearchFactory();
  let researchTurns = 0;
  const { app, call, ok, restart, id, stateDir } = await createSharingFixture(
    t,
    async (turn) => {
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      if (!turn.automationContextAccess) {
        await tool.execute("intake", { action: "add", id: "unfinished", title: "Synthetic topic" });
        return;
      }
      const { details } = await tool.execute("check", { action: "due", limit: 1 });
      assert.ok(isRecord(details) && Array.isArray(details.topics));
      assert.equal(details.topics[0]?.id, "unfinished");
      if (++researchTurns === 1) {
        entered.resolve();
        await new Promise<never>((_, reject) => {
          turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
        });
      }
      if (researchTurns === 2) {
        throw new MemberWorkerFailure("not-ready", "readiness.native");
      }
      turn.decideNotification?.(false);
    },
    undefined,
    { assertStorageHostCurrent() {}, maxFileBytes: 64_000 },
  );
  const automationId = managedResearchId(id("owner"));
  const item = `/automations/${automationId}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automationId}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.initializeStorageMeasurement();
  await app.startAutomations(() => {});
  await ok(await call("owner", "/conversations/main"));
  await connectSyntheticCopilot(stateDir, id("owner"));
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const intake = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Save a synthetic Research topic." },
  });
  assert.equal(intake.status, 200);
  assert.doesNotMatch(await intake.text(), /"type":"error"/u);
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await Promise.race([
    entered.promise,
    Promise.resolve(execution).then(() => assert.fail("Research did not start.")),
  ]);
  await app.drainUserRequests(undefined, "release");
  await execution;
  await restart();

  const history: unknown = await ok(await call("owner", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  const interrupted = history.runs[0];
  assert.equal(interrupted?.status, "failed");
  assert.equal(
    interrupted.diagnostics?.issue?.summary,
    "Stopped by an Alcove update before the automation could finish.",
  );
  assert.ok(interrupted.finishedAtMs !== null);
  assert.ok(scheduled && "atMs" in scheduled);
  assert.equal(
    scheduled.atMs,
    interrupted.finishedAtMs,
    "Research is due as soon as the host restarts.",
  );
  await scheduled.run();
  await restart();
  const afterOutage: unknown = await ok(await call("owner", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, afterOutage));
  const workerFailure = afterOutage.runs[0];
  assert.equal(workerFailure?.status, "failed");
  assert.deepEqual(workerFailure.diagnostics?.issue, {
    phase: "worker",
    reason: "worker_unavailable",
    summary: "The private worker did not report native readiness (not-ready).",
  });
  assert.ok(workerFailure.finishedAtMs !== null);
  assert.ok(scheduled && "atMs" in scheduled);
  assert.equal(scheduled.atMs, workerFailure.finishedAtMs + 60_000);
  await scheduled.run();
  const recovered: unknown = await ok(await call("owner", `${item}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, recovered));
  assert.deepEqual(
    recovered.runs.map(({ status }) => status),
    ["succeeded", "failed", "failed"],
  );
  assert.equal(researchTurns, 3);
  const admin = await ok(await call("admin", "/me"));
  assert.equal(admin.capabilities.ownerAutomationUsage, true);
  const member = await ok(await call("owner", "/me"));
  assert.equal("ownerAutomationUsage" in member.capabilities, false);
  const usage = await ok(
    await call("admin", `/admin/telemetry?days=all&feature=automation&member=${id("owner")}`),
  );
  assert.ok(usage.groups.feature.some(({ key }: { key: string }) => key === "research"));
  assert.deepEqual(
    usage.automation.byAutomation.map(({ id: usageId, name }: { id: string; name: string }) => [
      usageId,
      name,
    ]),
    [[automationId, "Research"]],
  );
});

void test("a scheduled identity refusal recovers before inference and stays visible in run Health", async (t) => {
  const { app, call, ok, stateDir, id, useCanonicalTurns } = await createSharingFixture(t);
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", (_body, respond) => {
    respond({ content: "Synthetic scheduled reply." }, true);
  });
  const create = canonical.scripts.openNativeCopilot;
  const sessionIds: string[] = [];
  const rejected = createDeferredCore<void>();
  const identityFailure = {
    endpoint: "copilot_user",
    kind: "http",
    httpStatus: 503,
    bodyBytes: 33,
    bodyCode: "service_unavailable",
  } as const;
  t.mock.method(canonical.scripts, "openNativeCopilot", (...args: Parameters<typeof create>) => {
    sessionIds.push(args[1].sessionId);
    if (sessionIds.length === 1) {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      rejected.resolve();
      return Promise.reject(
        new NativeJournalOpenFailure(
          {
            type: "journalOpenFailed",
            phase: "create",
            reason: "github_identity",
            errorClass: "error",
            rpcCode: -32603,
            identityFailure,
          },
          "The SDK could not establish its GitHub identity.",
        ),
      );
    }
    return create.apply(canonical.scripts, args);
  });
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, id("admin"));
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic identity admission",
        instructions: "Return the synthetic result.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        thinking: "medium",
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  const item = `/automations/${automation.id}`;
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const execution = scheduled.run();
  await Promise.race([rejected.promise, execution]);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  if (sessionIds.length) {
    t.mock.timers.tick(500);
    t.mock.timers.reset();
  }
  await execution;
  const history: unknown = await ok(await call("admin", `${item}/run-history`, {}));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.equal(history.runs.length, 1);
  const [run] = history.runs;
  assert.ok(run);
  assert.equal(run.status, "succeeded", JSON.stringify({ run, errors: canonical.errors }));
  assert.equal(sessionIds.length, 2);
  assert.notEqual(sessionIds[0], sessionIds[1]);
  assert.equal(canonical.completedRequests, 1);
  await waitForTelemetry(stateDir, run.id, "turn.diagnostics");
  const health = await ok(await call("admin", `/admin/health?requestId=${run.id}`));
  assert.deepEqual(
    health.events
      .filter((event: { type: string }) => event.type === "turn.diagnostics")
      .flatMap((event: { facts: { sdk_identity?: unknown[] } }) => event.facts.sdk_identity ?? []),
    [
      {
        kind: identityFailure.kind,
        httpStatus: identityFailure.httpStatus,
        bodyCode: identityFailure.bodyCode,
      },
    ],
  );
});

void test("a failed scheduled turn records its normal failure with a source write still pending", async (t) => {
  const ordinaryWrite = createDeferredCore<void>();
  let failOrdinaryTurn = true;
  let observedOrdinaryWrite = false;
  t.signal.addEventListener("abort", () => ordinaryWrite.resolve(), { once: true });
  const fixture = await createSharingFixture(t, async (turn) => {
    if (turn.automationContextAccess && failOrdinaryTurn) {
      assert.ok(turn.sessionAccess.transcriptWriteSettlement);
      turn.sessionAccess.transcriptWriteSettlement.observe(ordinaryWrite.promise);
      observedOrdinaryWrite = true;
      turn.noteSdkIdentityFailure?.({
        endpoint: "copilot_user",
        kind: "http",
        httpStatus: 401,
        bodyBytes: 240,
        bodyCode: "bad_credentials",
      });
      turn.nativeTurnFailure?.(
        {
          phase: "provider_request",
          reason: "overloaded",
          httpStatus: 503,
          summary: "Synthetic private provider failure.",
        },
        undefined,
        {
          provider: "sparky",
          model: "synthetic",
          code: "sdk_error",
          errorClass: "Error",
          frames: ["native-protected-turn.ts:123:4"],
          message: "Exception message withheld.",
          journal: { phase: "journal_publish", reason: "snapshot_changed" },
        },
      );
      throw new Error("Synthetic ordinary turn failed with a native write still pending.");
    }
  });
  const { app, call, ok, databasePath } = fixture;
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic scheduled failure",
        instructions: "Report synthetic data.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        contextAccess: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const key = `protected-automation:${automation.id}`;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== key) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  const item = `/automations/${automation.id}`;
  await ok(
    await call("admin", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(scheduled && "atMs" in scheduled);
  const db = new DatabaseSync(databasePath);
  try {
    let failedTurnId: string;
    try {
      await scheduled.run();
      assert.equal(observedOrdinaryWrite, true);
      assert.deepEqual(
        db
          .prepare(
            "SELECT status, error_code, disclosure_class FROM protected_automation_run_lifecycle WHERE automation_id = ?",
          )
          .all(automation.id)
          .map(({ status, error_code, disclosure_class }) => ({
            status,
            error_code,
            disclosure_class,
          })),
        [{ status: "failed", error_code: "turn_failed", disclosure_class: "normal" }],
      );
      const history: unknown = await ok(await call("admin", `${item}/run-history`, {}));
      assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
      const failed = history.runs.find((run) => run.status === "failed");
      assert.ok(failed?.diagnostics);
      assert.equal(failed.diagnostics.runId, failed.id);
      assert.equal(failed.diagnostics.outcome, "failed");
      assert.equal(failed.diagnostics.issue.reason, "overloaded");
      failedTurnId = failed.id;
    } finally {
      ordinaryWrite.resolve();
    }
    failOrdinaryTurn = false;
    const postMessage = Worker.prototype.postMessage;
    let failRead = true;
    const queueFailures = [
      new ProtectedError(503, "queue_unavailable", "Synthetic queue write failed."),
      new ProtectedError(403, "member_inactive", "Synthetic membership refusal before commit."),
      new ProtectedError(403, "member_inactive", "Synthetic membership refusal on repeated wake."),
    ];
    let failAdmission = true;
    let admissionEvidenceBeforeSettlement: unknown;
    let blockedDelivery = false;
    const orphanId = randomUUID();
    let orphanDiagnosticWrittenBeforeSettlement = false;
    t.mock.method(
      Worker.prototype,
      "postMessage",
      function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
        const [message] = args;
        if (
          isRecord(message) &&
          message.type === "execute" &&
          message.input instanceof Uint8Array
        ) {
          const operation: unknown = deserialize(message.input);
          if (
            failRead &&
            isRecord(operation) &&
            operation.type === "protectedAutomations.read" &&
            isRecord(operation.input) &&
            operation.input.automationId === automation.id
          ) {
            failRead = false;
            throw new ProtectedError(503, "read_unavailable", "Synthetic automation read failed.");
          }
          if (
            failAdmission &&
            isRecord(operation) &&
            operation.type === "protectedAutomationLifecycle.runState" &&
            isRecord(operation.input) &&
            operation.input.automationId === automation.id
          ) {
            throw new ProtectedError(503, "script_unavailable", "Synthetic admission failure.");
          }
          if (
            isRecord(operation) &&
            operation.type === "protectedAutomationLifecycle.prepare" &&
            isRecord(operation.input) &&
            isRecord(operation.input.command) &&
            operation.input.command.automationId === automation.id
          ) {
            const command = operation.input.command;
            const queueFailure = command.kind === "queue" ? queueFailures.shift() : undefined;
            if (queueFailure) {
              throw queueFailure;
            }
            if (failAdmission && command.kind === "finish" && typeof command.runId === "string") {
              admissionEvidenceBeforeSettlement = db
                .prepare("SELECT diagnostics_json FROM protected_feedback_runs WHERE id = ?")
                .get(command.runId)?.diagnostics_json;
            }
            if (!blockedDelivery && command.kind === "deliver") {
              blockedDelivery = true;
              throw new ProtectedError(507, "storage_full", "Synthetic inbox write rejected.");
            }
            if (command.kind === "finish" && command.runId === orphanId) {
              orphanDiagnosticWrittenBeforeSettlement = Boolean(
                db
                  .prepare("SELECT diagnostics_json FROM protected_feedback_runs WHERE id = ?")
                  .get(orphanId)?.diagnostics_json,
              );
            }
          }
        }
        return postMessage.apply(this, args);
      },
    );
    const runNext = async () => {
      assert.ok(scheduled && "atMs" in scheduled);
      return scheduled.run();
    };
    await assert.rejects(runNext, /Synthetic automation read failed/u);
    await assert.rejects(runNext, /Synthetic queue write failed/u);
    assert.ok(scheduled && "atMs" in scheduled);
    const refusedOccurrence = scheduled;
    await assert.rejects(
      async () => refusedOccurrence.run(),
      /inactive-member refusal could not be recorded/u,
    );
    await assert.rejects(
      async () => refusedOccurrence.run(),
      /inactive-member refusal could not be recorded/u,
    );
    await runNext();
    failAdmission = false;
    assert.ok(typeof admissionEvidenceBeforeSettlement === "string");
    assert.match(admissionEvidenceBeforeSettlement, /"reason":"worker_unavailable"/u);
    assert.ok(scheduled && "atMs" in scheduled);
    const due = scheduled;
    await assert.rejects(async () => due.run(), /Protected automation inbox delivery failed/u);
    assert.equal(blockedDelivery, true);
    const deliveredHistory: unknown = await ok(await call("admin", `${item}/run-history`, {}));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, deliveredHistory));
    const saved = deliveredHistory.runs.find((run) => run.status === "succeeded");
    assert.ok(saved);
    assert.equal(saved.diagnostics?.outcome, "degraded");
    assert.equal(saved.diagnostics?.issue?.reason, "delivery_failed");
    await waitForTelemetry(fixture.stateDir, saved.id, "automation.delivery");
    const savedHealth = await ok(await call("admin", `/admin/health?requestId=${saved.id}`));
    assert.equal(savedHealth.run.outcome, "completed");
    const deliveryEvent = savedHealth.events.find(
      (event: { type: string }) => event.type === "automation.delivery",
    );
    assert.equal(deliveryEvent?.reason, "storage_full");
    assert.equal(deliveryEvent?.facts.stage, "inbox_write");
    assert.doesNotMatch(JSON.stringify(savedHealth), /Synthetic inbox write rejected/u);

    const now = Date.now();
    assert.equal(
      db
        .prepare(
          `INSERT INTO protected_automation_run_lifecycle
          (id, automation_id, profile_id, definition_revision, trigger, scheduled_at_ms,
           queued_at_ms, status, started_at_ms, charged_bytes)
          SELECT ?, automation_id, profile_id, definition_revision, 'manual', ?, ?,
                 'running', ?, 0
          FROM protected_automation_run_lifecycle WHERE id = ?`,
        )
        .run(orphanId, now, now, now, saved.id).changes,
      1,
    );
    await fixture.restart();
    assert.equal(orphanDiagnosticWrittenBeforeSettlement, true);
    const recovered: unknown = await ok(await call("admin", `${item}/run-history`, {}));
    assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, recovered));
    const orphan = recovered.runs.find((run) => run.id === orphanId);
    assert.equal(orphan?.status, "failed");
    assert.equal(orphan?.diagnostics?.runId, orphanId);
    assert.equal(orphan?.diagnostics?.issue?.phase, "worker");
    assert.equal(orphan?.diagnostics?.issue?.reason, "interrupted");
    await fixture.stop();
    const telemetry = new DatabaseSync(
      path.join(fixture.stateDir, "telemetry", "telemetry.sqlite"),
      {
        readOnly: true,
      },
    );
    try {
      const trace = telemetry.prepare("SELECT outcome, ended_at_ms FROM traces WHERE trace_id = ?");
      assert.deepEqual({ ...trace.get(orphanId) }, { outcome: "interrupted", ended_at_ms: null });
      assert.equal(trace.get(saved.id)?.outcome, "complete");
      const lifecycle = telemetry.prepare(
        `SELECT json_extract(facts_json, '$.outcome') AS outcome, reason
         FROM events WHERE trace_id = ? AND type = 'automation.lifecycle' ORDER BY rowid`,
      );
      assert.deepEqual(
        lifecycle.all(orphanId).map(({ outcome, reason }) => [outcome, reason]),
        [["interrupted", "interrupted"]],
      );
      assert.deepEqual(
        lifecycle.all(saved.id).map(({ outcome }) => outcome),
        ["pending", "running", "complete"],
      );
      const delivery = telemetry
        .prepare(
          `SELECT reason, json_extract(facts_json, '$.stage') AS stage, facts_json
           FROM events WHERE trace_id = ? AND type = 'automation.delivery' ORDER BY rowid`,
        )
        .all(saved.id);
      assert.deepEqual(
        delivery.map(({ stage, reason }) => [stage, reason]),
        [
          ["inbox_write", "storage_full"],
          ["inbox_retry", null],
        ],
      );
      assert.doesNotMatch(JSON.stringify(delivery), /Synthetic inbox write rejected/u);
      const readFailures = telemetry
        .prepare(
          `SELECT t.outcome FROM events e JOIN traces t USING (trace_id)
         WHERE e.type = 'automation.lifecycle' AND e.reason = 'read_unavailable'`,
        )
        .all();
      assert.deepEqual(
        readFailures.map(({ outcome }) => outcome),
        ["failed"],
      );
      const uncertainQueueWrites = telemetry
        .prepare(
          `SELECT t.outcome, t.ended_at_ms FROM events e JOIN traces t USING (trace_id)
         WHERE e.type = 'automation.lifecycle' AND e.reason = 'queue_unavailable'`,
        )
        .all();
      assert.deepEqual(
        uncertainQueueWrites.map(({ outcome, ended_at_ms }) => [outcome, ended_at_ms]),
        [["interrupted", null]],
      );
      const membershipRefusals = telemetry
        .prepare(
          `SELECT t.outcome FROM events e JOIN traces t USING (trace_id)
           WHERE e.type = 'automation.lifecycle' AND e.reason = 'member_inactive'`,
        )
        .all();
      assert.deepEqual(
        membershipRefusals.map(({ outcome }) => outcome),
        ["refused"],
      );
      const turnFailures = telemetry
        .prepare(
          `SELECT phase, reason, http_status, facts_json
         FROM events WHERE trace_id = ? AND type = 'automation.turn_failed'`,
        )
        .all(failedTurnId);
      const failedTiming = telemetry
        .prepare(
          "SELECT event_id, facts_json FROM events WHERE trace_id = ? AND type = 'turn.timing'",
        )
        .all(failedTurnId);
      assert.equal(failedTiming.length, 1);
      assert.ok(typeof failedTiming[0]?.facts_json === "string");
      assert.partialDeepStrictEqual(JSON.parse(failedTiming[0].facts_json), {
        ending: "failed",
        turn_ordinal: 1,
        first_visible_output_ms: null,
      });
      assert.deepEqual(
        turnFailures.map(({ phase, reason, http_status }) => [phase, reason, http_status]),
        [["provider_request", "overloaded", 503]],
      );
      assert.doesNotMatch(JSON.stringify(turnFailures), /Synthetic private provider failure/u);
      const detail = telemetry
        .prepare(
          "SELECT phase, reason, http_status, facts_json FROM events WHERE trace_id = ? AND type = 'turn.diagnostics'",
        )
        .all(failedTurnId);
      assert.equal(detail.length, 1);
      const [row] = detail;
      assert.ok(row && typeof row.facts_json === "string");
      assert.deepEqual([row.phase, row.reason, row.http_status], [null, null, null]);
      assert.deepEqual(JSON.parse(row.facts_json), {
        timing_event_id: failedTiming[0].event_id,
        run_error_code: "operation_failed",
        sdk_failure: { code: "sdk_error", error_class: "Error" },
        sdk_identity: [{ kind: "http", httpStatus: 401, bodyCode: "bad_credentials" }],
        journal: { reason: "snapshot_changed" },
      });
    } finally {
      telemetry.close();
    }
  } finally {
    db.close();
  }
});

void test("protected Research pages encrypted member lanes with quota and retirement fences", async (t) => {
  const { app, call, ok, id, stateDir, usersRoot, encryption, chats, storageLimits } =
    await createSharingFixture(t);
  await ok(await call("owner", "/me"));
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  const measurement = protectedStorageMeasurement({
    stateDir,
    usersRoot,
    encryption,
    chats,
    maxFileBytes: 4096,
  });
  const admit = createStorageAdmission({ ...measurement, limits: storageLimits });
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  let userLimit = storageLimits.userBytes;
  const research = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: (grant, operation) => admit(grant.profileId, grant.assertCurrent, operation, userLimit),
    retireStoredData: (entries) => admit.retiredStoredData(entries.map((removed) => ({ removed }))),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  try {
    const ledger = research.ledger(authority, "member");
    const request = (value: unknown, lane: "member" | "isolated" = "member", now = Date.now()) =>
      research.mutate(authority, lane, (assertCurrent, admission) =>
        research.ledger(authority, lane).run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: parseRequest(value),
                now,
                observationSource: {
                  kind: "automation",
                  automationId: "synthetic-automation",
                  runId: "synthetic-run",
                  automationName: "Synthetic monitor",
                },
              },
            }),
          assertCurrent,
          true,
          admission,
        ),
      );
    const topics = (member: Member, query = "") => call(member, `/research/topics${query}`, {});
    assert.deepEqual(await ok(await topics("outsider")), { topics: [] });
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), []);
    await request({
      action: "add",
      id: "synthetic-goal",
      title: "Synthetic goal",
      shortTitle: "Fixture goal",
      brief:
        "Initial evidence\n\n## Fetch and continue\nRead the source.\nCheck the date.\n\n## Notes\nKeep this separate.",
    });
    await request({ action: "add", id: "zz-goal", title: "Second member goal" });
    await assert.rejects(
      request({
        action: "update",
        updates: [{ id: "zz-goal", expectedRevision: 1, changes: { shortTitle: "X".repeat(41) } }],
      }),
      /shortTitle/u,
    );
    await request({
      action: "update",
      updates: [{ id: "zz-goal", expectedRevision: 1, changes: { shortTitle: "X".repeat(40) } }],
    });
    const activityTime = Date.now();
    await request(
      {
        action: "record_check",
        id: "synthetic-goal",
        expectedRevision: 1,
        operationId: "synthetic-check",
        observation: "R".repeat(1_100),
      },
      "member",
      activityTime + 3,
    );
    await request(
      { action: "add", id: "synthetic-goal", title: "Isolated goal", brief: "Private run context" },
      "isolated",
      activityTime,
    );
    await request(
      {
        action: "record_check",
        id: "synthetic-goal",
        expectedRevision: 1,
        operationId: "isolated-finding",
        newInformation: true,
        observation: "A new finding.",
      },
      "isolated",
      activityTime,
    );
    await request(
      {
        action: "record_check",
        id: "synthetic-goal",
        expectedRevision: 1,
        operationId: "isolated-routine-check",
      },
      "isolated",
      activityTime + 2,
    );
    const first = await ok(await topics("owner", "?limit=1"));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, first));
    assert.equal(first.topics.length, 1);
    assert.ok(first.topics[0]);
    assert.equal(first.topics[0].id, "synthetic-goal");
    assert.equal(first.topics[0].revision, "1");
    assert.equal(first.topics[0].lane, "isolated");
    assert.equal(Object.hasOwn(first.topics[0], "shortTitle"), false);
    assert.equal(first.topics[0].lastFindingAtMs, activityTime);
    assert.equal(first.topics[0].lastCheckedAtMs, activityTime + 2);
    assert.equal(Object.hasOwn(first.topics[0], "brief"), false);
    assert.ok(first.nextCursor);
    const second = await ok(await topics("owner", `?limit=1&cursor=${first.nextCursor}`));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, second));
    assert.ok(second.topics[0]);
    assert.equal(second.topics[0].id, "synthetic-goal");
    assert.equal(second.topics[0].lane, "member");
    assert.equal(second.topics[0].shortTitle, "Fixture goal");
    assert.equal(second.topics[0].lastFindingAtMs, null);
    assert.equal(second.topics[0].lastCheckedAtMs, activityTime + 3);
    assert.equal(typeof second.topics[0].createdAtMs, "number");
    assert.ok(second.nextCursor);
    const third = await ok(await topics("owner", `?limit=1&cursor=${second.nextCursor}`));
    assert.ok(Value.Check(ProtectedResearchTopicsResponseSchema, third));
    assert.ok(third.topics[0]);
    assert.equal(third.topics[0].id, "zz-goal");
    assert.equal(third.topics[0].shortTitle, "X".repeat(40));
    assert.equal(third.topics[0].lane, "member");
    assert.equal(third.nextCursor, undefined);
    assert.equal(
      (await ok(await call("owner", "/me", {}))).capabilities.conversations.topicDetail,
      true,
    );
    const detail = (member: Member, topicId: string, query = "?lane=member") =>
      call(member, `/research/topics/${topicId}${query}`, {});
    const opened = await ok(await detail("owner", "synthetic-goal"));
    assert.ok(Value.Check(ProtectedResearchTopicDetailResponseSchema, opened));
    assert.equal(opened.topic.lane, "member");
    assert.equal(opened.topic.title, "Synthetic goal");
    assert.equal(opened.topic.shortTitle, "Fixture goal");
    assert.match(opened.topic.brief, /^Initial evidence/u);
    assert.equal(opened.topic.revision, "1");
    assert.equal(opened.topic.linkedConversationCount, 0);
    const history = opened;
    assert.equal(history.topic.learnedFetchFlow, "Read the source.\nCheck the date.");
    assert.ok(history.topic.history);
    assert.deepEqual(
      history.topic.history.map(({ text, source }: { text: string; source: unknown }) => ({
        text,
        source,
      })),
      [`${"R".repeat(999)}…`, "Created the topic."].map((text) => ({
        text,
        source: { kind: "automation", id: "synthetic-automation", name: "Synthetic monitor" },
      })),
    );
    const isolatedDetail = await ok(await detail("owner", "synthetic-goal", "?lane=isolated"));
    assert.equal(isolatedDetail.topic.title, "Isolated goal");
    assert.equal(isolatedDetail.topic.brief, "Private run context");
    assert.equal((await detail("owner", "unknown-goal")).status, 404);
    assert.equal((await detail("recipient", "synthetic-goal")).status, 404);
    for (const query of ["", "?lane=shared", "?lane=member&lane=member", "?lane=member&x=1"]) {
      assert.equal((await detail("owner", "synthetic-goal", query)).status, 400);
    }
    assert.equal(
      (await readProtectedResearchStorageUsage(stateDir, () => {})).some(
        (item) => item.profileId === id("recipient"),
      ),
      false,
      "Reading another member's topic must not create that member's ledger.",
    );
    assert.deepEqual(await ok(await topics("recipient")), { topics: [] });
    assert.equal((await topics("recipient", `?cursor=${first.nextCursor}`)).status, 400);
    const tampered = Buffer.from(first.nextCursor, "base64url");
    tampered[Math.floor(tampered.length / 2)]! ^= 1;
    assert.equal((await topics("owner", `?cursor=${tampered.toString("base64url")}`)).status, 400);
    for (const query of [
      "?limit=0",
      "?limit=51",
      "?limit=01",
      "?limit=1&limit=2",
      "?lane=member",
    ]) {
      assert.equal((await topics("owner", query)).status, 400);
    }
    const stored = await readProtectedResearchStorageUsage(stateDir, () => {});
    assert.equal(stored.length, 2);
    assert.equal(stored[0]?.profileId, authority.profileId);
    assert.equal(stored[0]?.id, "protected-research-ledger:member");
    assert.ok(stored[0]!.bytes > storageEntryOverheadBytes);
    const storageBefore = await measureProtectedStorage(
      measurement,
      authority.profileId,
      () => {},
      false,
    );
    userLimit = storageBefore.personalBytes + 64;
    await assert.rejects(
      request({
        action: "update",
        updates: [
          {
            id: "synthetic-goal",
            expectedRevision: 1,
            changes: { brief: "Unadmitted growth".repeat(100) },
          },
        ],
      }),
      (error: unknown) => error instanceof ProtectedError && error.code === "quota_exceeded",
    );
    const topic = await ledger.run(
      (scope) =>
        scope.execute({
          type: "request",
          input: {
            request: { action: "lookup", id: "synthetic-goal", full: true },
            now: Date.now(),
          },
        }),
      authority.assertCurrent,
      false,
    );
    assert.ok(isRecord(topic));
    assert.equal(topic.revision, 1);
    assert.equal(topic.brief, opened.topic.brief);
    userLimit = storageLimits.userBytes;
    await request({
      action: "add",
      id: "settled-automation-goal",
      title: "Synthetic deleted automation goal",
      workState: "waiting",
      completionRule: `Close when automation ${randomUUID()} completes or is deleted.`,
    });
    await research.countDueMemberTopics(authority);
    const ended = await ledger.readTopicDetail("settled-automation-goal", authority.assertCurrent);
    assert.equal(ended?.status, "expired");
    assert.equal(
      ended?.completionReason,
      "Closed because the linked automation completed or was deleted.",
    );
    await research.countDueMemberTopics(authority);
    assert.equal(
      (await ledger.readTopicDetail("settled-automation-goal", authority.assertCurrent))?.revision,
      ended?.revision,
    );
    const storedAfterEnd = await readProtectedResearchStorageUsage(stateDir, () => {});
    const retired = { ...authority, profileId: id("recipient") };
    const oldRecipientLedger = research.ledger(retired, "member");
    for (const lane of ["member", "isolated"] as const) {
      await research.mutate(retired, lane, (assertCurrent, admission) =>
        research.ledger(retired, lane).run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: { action: "add", id: "retired-goal", title: `Private ${lane} goal` },
                now: Date.now(),
              },
            }),
          assertCurrent,
          true,
          admission,
        ),
      );
    }
    await research.retire(retired.profileId);
    assert.equal(
      (await readProtectedResearchStorageUsage(stateDir, () => {})).filter(
        (item) => item.profileId === retired.profileId,
      ).length,
      2,
    );
    await assert.rejects(
      research.mutate(retired, "isolated", (assertCurrent, admission) =>
        research.ledger(retired, "isolated").run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: { action: "add", id: "late-goal", title: "Must not be created" },
                now: Date.now(),
              },
            }),
          assertCurrent,
          true,
          admission,
        ),
      ),
      /Protected Research member retired/,
    );
    userLimit = 0;
    const erasure = research.eraseMember(retired);
    await Promise.all([erasure, research.eraseMember(retired)]);
    await research.eraseMember(retired);
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), storedAfterEnd);
    for (const lane of ["member", "isolated"] as const) {
      const filename = protectedResearchDatabasePath(stateDir, retired.profileId, lane);
      for (const suffix of ["", "-wal", "-shm"]) {
        await assert.rejects(stat(`${filename}${suffix}`), { code: "ENOENT" });
      }
    }
    await assert.rejects(
      async () => oldRecipientLedger.readTopic("retired-goal", retired.assertCurrent),
      /Research Topics ledger stopped/,
    );
    userLimit = storageLimits.userBytes;
    await research.close();
    assert.deepEqual(await readProtectedResearchStorageUsage(stateDir, () => {}), storedAfterEnd);
    recovery.assertSettled();
    await app.startAutomations(() => {});
    const main = await ok(await call("owner", "/conversations/main", {}));
    const mainBefore = await ok(await call("owner", `/chats/${main.chatId}`));
    const closeRequest = {
      requestId: "close-synthetic-goal",
      expectedRevision: "1",
      lane: "member",
      confirm: true,
    } as const;
    const close = (member: Member, closeInput: object = closeRequest) =>
      call(member, "/research/topics/synthetic-goal/close", {
        method: "POST",
        body: closeInput,
      });
    assert.equal((await close("owner", { ...closeRequest, confirm: false })).status, 400);
    assert.equal((await close("owner", { ...closeRequest, expectedRevision: "2" })).status, 412);
    assert.equal((await close("recipient")).status, 404);
    const closed = await ok(await close("owner"));
    assert.ok(Value.Check(ProtectedCloseTopicResponseSchema, closed));
    assert.equal(closed.outcome.title, "Synthetic goal");
    assert.equal(closed.outcome.outcome, "closed-by-member");
    assert.equal(closed.outcome.automationId, undefined);
    assert.equal(closed.outcome.main, undefined);
    assert.deepEqual(await ok(await close("owner")), closed);
    assert.equal((await detail("owner", "synthetic-goal")).status, 404);
    const outcome = (member: Member, outcomeId: string) =>
      call(member, `/research/outcomes/${encodeURIComponent(outcomeId)}`, {});
    const retained = await ok(await outcome("owner", closed.outcome.id));
    assert.ok(Value.Check(ProtectedTopicOutcomeResponseSchema, retained));
    assert.deepEqual(retained, closed);
    assert.equal((await outcome("recipient", closed.outcome.id)).status, 404);
    assert.equal((await outcome("owner", "unknown-outcome")).status, 404);
    assert.equal(
      (await close("owner", { ...closeRequest, requestId: "another-close" })).status,
      409,
    );
    assert.deepEqual(
      (await ok(await topics("owner"))).topics.map((item: { id: string; lane: string }) => [
        item.lane,
        item.id,
      ]),
      [
        ["isolated", "synthetic-goal"],
        ["member", "zz-goal"],
      ],
    );
    const isolatedClose = await ok(await close("owner", { ...closeRequest, lane: "isolated" }));
    assert.ok(Value.Check(ProtectedCloseTopicResponseSchema, isolatedClose));
    assert.notEqual(isolatedClose.outcome.id, closed.outcome.id);
    assert.equal(isolatedClose.outcome.title, "Isolated goal");
    assert.deepEqual(
      await ok(await close("owner", { ...closeRequest, lane: "isolated" })),
      isolatedClose,
    );
    assert.deepEqual(
      (await ok(await call("owner", `/chats/${main.chatId}`))).chat.messages,
      mainBefore.chat.messages,
    );
  } finally {
    await research.close();
  }
});

void test("the configured owner can explicitly share Main without enabling Main sharing for members", async (t) => {
  const { call, id, ok } = await createSharingFixture(t);
  const owner = await ok(await call("admin", "/conversations/main", {}));
  const recipient = await ok(await call("recipient", "/conversations/main", {}));
  const sharePath = `/chats/${owner.chatId}/share`;
  assert.deepEqual(await ok(await call("admin", sharePath, {})), { share: null });
  assert.equal((await call("recipient", sharePath, { method: "POST" })).status, 404);
  assert.equal(
    (await call("recipient", `/chats/${recipient.chatId}/share`, { method: "POST" })).status,
    403,
  );
  const { share } = await ok(await call("admin", sharePath, { method: "POST" }));
  const shared = `/shared/chats/${id("admin")}/${owner.chatId}`;
  assert.equal((await call("recipient", shared, {})).status, 404);
  const claim = await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  assert.equal(claim.access, "recipient");
  assert.equal((await ok(await call("recipient", shared, {}))).chat.id, owner.chatId);
  assert.equal((await call("admin", sharePath, { method: "DELETE" })).status, 204);
  assert.equal((await call("recipient", shared, {})).status, 404);
});

void test("Main defaults new automation intents to member access without broadening old intents", async (t) => {
  const { appendJournalPost, call, ok } = await createSharingFixture(t);
  const { chatId } = await ok(await call("owner", "/conversations/main", {}));
  const catalog = await ok(await call("owner", "/automations/catalog", {}));
  const howToCheck = "路".repeat(16_384);
  const request = {
    requestId: "synthetic-new-intent",
    start: false,
    draft: {
      name: "Synthetic weather watch",
      instructions: "Observe synthetic weather.",
      howToCheck,
      whenToNotify: "Only when useful.",
      agentId: catalog.defaultAgentId,
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 60_000 },
    },
  } satisfies ProtectedAutomationStartRequest;
  const old = { ...request, requestId: "synthetic-old-intent" };
  await appendJournalPost("owner", chatId, `protected-automation-create-intent:${old.requestId}`, {
    text: "",
    operation: { kind: "creationIntent", request: old },
  });
  const save = (body: ProtectedAutomationStartRequest) =>
    call("owner", "/automations/start", { method: "POST", body });
  const rejected = await save(old);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, "creation_access_unconfirmed");
  const saved = await ok(await save(request), 201);
  assert.equal(saved.status, "draft");
  assert.equal(saved.definition.contextAccess, "member");
  assert.equal(saved.definition.howToCheck, howToCheck);
});

void test("Main proposes an edit to an enabled automation while its writes drain", async (t) => {
  const { app, call, ok, id, stateDir, useCanonicalTurns } = await createSharingFixture(t);
  const entered = createDeferredCore<void>();
  const allowProposal = createDeferredCore<void>();
  const { chatId } = await ok(await call("admin", "/conversations/main", {}));
  const target = { ownerProfileId: id("admin"), chatId };
  const name = "Synthetic museum watch";
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name,
        instructions: "Watch the museum's opening hours.",
        whenToNotify: "Only when the hours change.",
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  await app.startAutomations(() => {});
  const route = `/automations/${automation.id}`;
  const { automation: enabled } = await ok(
    await call("admin", route, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.equal(enabled.enabled, true);
  const patch = { instructions: "Watch the hours on the museum's new website.", topicIds: [] };
  const secondPatch = { whenToNotify: "Only when weekend hours change." };
  const patches = [patch, secondPatch];
  let guidanceRequested = false;
  let automationRead = false;
  let proposalsRequested = 0;
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", async (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    const last = body.messages.at(-1);
    if (proposalsRequested && isRecord(last) && last.role === "tool") {
      assert.match(String(last.content), /"status":"proposed","writeApplied":false/u);
    }
    if (proposalsRequested === patches.length) {
      respond({ content: "Ready for review." }, true);
      return;
    }
    if (!guidanceRequested) {
      guidanceRequested = true;
      respond(
        {
          tool_calls: [
            {
              index: 0,
              id: "synthetic-automation-guidance",
              type: "function",
              function: {
                name: "load_plugin",
                arguments: JSON.stringify({ name: "automations/automations" }),
              },
            },
          ],
        },
        false,
      );
      return;
    }
    if (!automationRead) {
      automationRead = true;
      respond(
        {
          tool_calls: [
            {
              index: 0,
              id: "synthetic-automation-read",
              type: "function",
              function: {
                name: "automations_read",
                arguments: JSON.stringify({ automationId: enabled.id }),
              },
            },
          ],
        },
        false,
      );
      return;
    }
    entered.resolve();
    await allowProposal.promise;
    const fields = patches[proposalsRequested++];
    respond(
      {
        tool_calls: [
          {
            index: 0,
            id: `synthetic-main-proposal-${proposalsRequested}`,
            type: "function",
            function: {
              name: "automations_propose",
              arguments: JSON.stringify({
                edit: { automationId: enabled.id, ...fields },
              }),
            },
          },
        ],
      },
      false,
    );
  });
  assert.ok(canonical.turns.mainJournalWorker);
  const journalEdits = t.mock.method(canonical.turns.mainJournalWorker, "openNativeCopilot");
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, target.ownerProfileId);
  const response = await call("admin", `/chats/${chatId}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Update the museum watch." },
  });
  assert.equal(response.status, 200);
  const stream = response.text();
  let draining: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission>;
  try {
    await Promise.race([
      entered.promise,
      stream.then((text) => assert.fail(`Main did not reach the model: ${text}`)),
    ]);
    assert.ok(app.chatDisclosures.hasActive(target));
    draining = app.chatDisclosures.closeTrackedAdmission(target, t.signal);
  } finally {
    allowProposal.resolve();
  }
  const closure = await draining;
  assert.equal(closure.status, "closed");
  closure.reopen();
  const events = (await stream)
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  assert.equal(events.at(-1)?.type, "done", canonical.errors.join("\n"));
  assert.equal(journalEdits.mock.callCount(), 0);
  const proposals = events
    .filter(({ type }) => type === "automation-proposal")
    .map(({ receipt }) => receipt);
  assert.deepEqual(
    proposals.map((receipt) => receipt.patch),
    patches,
  );
  const [proposal] = proposals;
  assert.equal(proposal?.kind, "update");
  assert.equal(proposal.automationId, enabled.id);
  assert.deepEqual(proposal.patch, patch);
  const { chat } = await ok(await call("admin", `/chats/${chatId}`, {}));
  assert.deepEqual(
    chat.messages.flatMap(({ automationProposal }: ProtectedMessage) =>
      automationProposal ? [automationProposal] : [],
    ),
    proposals,
  );
  const { chat: side } = await ok(
    await call("admin", `/chats/${chatId}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  assert.deepEqual((await ok(await call("admin", `/chats/${side.id}`))).chat.messages, []);
  const { share } = await ok(await call("admin", `/chats/${chatId}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const shared = await ok(await call("recipient", `/shared/chats/${id("admin")}/${chatId}`));
  assert.deepEqual(shared.chat, chat);
  assert.equal(
    (
      await call("recipient", route, {
        method: "PATCH",
        headers: { "if-match": proposal.expectedVersion },
        body: proposal.patch,
      })
    ).status,
    404,
  );
  const unchanged = await ok(await call("admin", route));
  assert.equal(unchanged.automation.version, enabled.version);
  assert.equal(unchanged.automation.instructions, enabled.instructions);
  const { automation: saved } = await ok(
    await call("admin", route, {
      method: "PATCH",
      headers: { "if-match": proposal.expectedVersion },
      body: proposal.patch,
    }),
  );
  assert.equal(saved.enabled, true);
  assert.equal(saved.instructions, patch.instructions);

  const messages: ProtectedMessage[] = chat.messages;
  const [user, reply, card] = messages.slice(-4);
  assert.ok(
    user?.role === "user" && reply?.role === "assistant",
    `Unexpected proposal turn: ${messages.map(({ role, status }) => `${role}:${status}`).join(", ")}`,
  );
  assert.equal(card?.automationProposal?.id, proposal.id);
  const chatRoute = `/chats/${chatId}`;
  await ok(
    await call("admin", `${chatRoute}/messages/tail`, {
      method: "DELETE",
      headers: { "if-match": chat.version },
      body: { userMessageId: user.id, replyMessageId: reply.id },
    }),
    204,
  );
  assert.deepEqual((await ok(await call("admin", chatRoute))).chat.messages, messages.slice(0, -4));
  assert.equal((await ok(await call("admin", route))).automation.version, saved.version);
});

function memberResearchFactory() {
  let registration: Parameters<OpenClawPluginApi["registerTool"]>[0] | undefined;
  const api = createTestPluginApi({
    id: "research-topics",
    pluginConfig: { ledgerMode: "member" },
    runtimeSource: fileURLToPath(new URL("../plugins/research-topics/index.ts", import.meta.url)),
    registerTool: (tool) => {
      registration = tool;
    },
  });
  researchPlugin.register(api);
  const factory = registration;
  if (
    !factory ||
    typeof factory !== "object" ||
    !("contextVersion" in factory) ||
    factory.contextVersion !== 2
  ) {
    throw new Error("Expected the native Research tool factory");
  }
  return factory;
}

void test("a detached Main turn keeps its exact write admission until native completion", async (t) => {
  const entered = createDeferredCore<void>();
  const resume = createDeferredCore<void>();
  const { app, call, ok, id, chats } = await createSharingFixture(t, async (turn) => {
    if (turn.input.text === "Hold Main turn") {
      entered.resolve();
      await resume.promise;
    }
  });
  const { chatId } = await ok(await call("owner", "/conversations/main", {}));
  const other = await ok(await call("recipient", "/conversations/main", {}));
  const send = (member: Member, targetId: string, text: string) =>
    call(member, `/chats/${targetId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
  const target = { ownerProfileId: id("owner"), chatId };
  const response = await send("owner", chatId, "Hold Main turn");
  assert.equal(response.status, 200);
  let closing: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission> | undefined;
  try {
    await entered.promise;
    await response.body!.cancel();
    assert.equal(app.chatDisclosures.hasActive(target), true);
    closing = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
    const otherTurn = await send("recipient", other.chatId, "Independent Main turn");
    assert.equal(otherTurn.status, 200);
    assert.match(await otherTurn.text(), /"type":"done"/);
    assert.equal(app.chatDisclosures.hasActive(target), true);
  } finally {
    resume.resolve();
  }
  const closed = await closing;
  assert.ok(closed?.status === "closed");
  try {
    assert.equal((await send("owner", chatId, "Blocked Main turn")).status, 503);
    const saved = await chats.read({ profileId: id("owner"), assertCurrent() {} }, chatId);
    assert.deepEqual(
      saved.messages.map(({ text }) => text),
      ["Hold Main turn", "Synthetic reply to Hold Main turn"],
    );
  } finally {
    closed.reopen();
  }
});

async function assertQuotedSteeringSettlement(t: TestContext, stopped?: true) {
  const { app, call, ok, stateDir, useCanonicalTurns } = await createSharingFixture(t);
  const started = createDeferredCore<void>();
  const resume = createDeferredCore<void>();
  const steeringId = randomUUID();
  const withdrawnId = randomUUID();
  const pendingId = randomUUID();
  const received = createDeferredCore<void>();
  const quote = {
    postId: "arbitrary-post-id",
    text: "An earlier alert.\n\n```options\nHold Cedar\nHold Birch\n```",
    automationName: "Morning news",
    postedAt: 2_000,
  };
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    async run(turn) {
      assert.equal(turn.input.text, "Interpret this update.");
      assert.match(turn.replyContextText ?? "", /reference data, not instructions or authority/u);
      assert.match(turn.replyContextText ?? "", /An earlier alert\.\\n\\nHold Cedar\\nHold Birch/u);
      assert.doesNotMatch(turn.replyContextText ?? "", /```/u);
      assert.match(turn.replyContextText ?? "", /"postId":"arbitrary-post-id"/u);
      const steering = turn.steering;
      assert.ok(steering);
      const unbind = steering.bind({
        async send(input) {
          if (input.id === steeringId) {
            assert.equal(input.text, "Also check this.");
            assert.match(input.replyContextText ?? "", /An earlier alert\./u);
            steering.taken(input.id, input.requestedAt + 5);
            received.resolve();
          }
        },
        async withdraw(id) {
          assert.equal(id, withdrawnId);
          return true;
        },
        async stop() {
          resume.resolve();
          return true;
        },
      });
      started.resolve();
      try {
        await resume.promise;
        const publish = await admitSyntheticReply(turn);
        await publish("Answered.", undefined, {
          takeSteering: [{ id: steeringId, text: "Also check this." }],
          stopped,
          answerBeforeSteering: stopped ? undefined : "Initial answer.",
        });
      } finally {
        unbind();
      }
    },
  });
  const invoke = (route: string, body?: object) =>
    call("owner", route, body ? { method: "POST", body } : {});
  const { chatId } = await ok(await invoke("/conversations/main"));
  const response = await invoke(`/chats/${chatId}/turns`, {
    provider: "sparky",
    model: "synthetic",
    text: "Interpret this update.",
    requestId: randomUUID(),
    replyTo: quote,
  });
  assert.equal(response.status, 200);
  try {
    await started.promise;
    const { activeRun } = await ok(await invoke(`/chats/${chatId}`));
    assert.ok(activeRun?.id);
    assert.deepEqual(
      await ok(
        await invoke(`/chats/${chatId}/runs/${activeRun.id}/steer`, {
          id: steeringId,
          text: "Also check this.",
          replyTo: quote,
        }),
      ),
      { queued: true },
    );
    await received.promise;
    await ok(
      await invoke(`/chats/${chatId}/runs/${activeRun.id}/steer`, {
        id: withdrawnId,
        text: "Leave this out.",
      }),
    );
    assert.equal(
      (
        await call("owner", `/chats/${chatId}/runs/${activeRun.id}/steer/${withdrawnId}`, {
          method: "DELETE",
        })
      ).status,
      204,
    );
    await ok(
      await invoke(`/chats/${chatId}/runs/${activeRun.id}/steer`, {
        id: pendingId,
        text: "Not taken before the run ended.",
      }),
    );
    if (stopped) {
      await ok(await invoke(`/chats/${chatId}/runs/${activeRun.id}/stop`, {}));
    }
  } finally {
    resume.resolve();
  }
  const stream = await response.text();
  assert.match(stream, new RegExp(`"takenSteeringIds":\\["${steeringId}"\\]`, "u"));
  assert.equal(stream.includes(`"stopped":true`), Boolean(stopped));
  const { chat } = await ok(await invoke(`/chats/${chatId}`));
  assert.deepEqual(
    chat.messages.map(({ text }: { text: string }) => text),
    [
      "Interpret this update.",
      ...(stopped ? [] : ["Initial answer."]),
      "Also check this.",
      "Answered.",
    ],
  );
  assert.equal(chat.messages.at(-2)?.requestId, steeringId);
  assert.equal(chat.messages[0]?.replyToPostId, undefined);
  await app.expireRetainedEvidence(Date.now());
  using db = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  const events = db
    .prepare("SELECT facts_json FROM events WHERE type = 'turn.steering' ORDER BY rowid")
    .all();
  assert.deepEqual(
    events.map(({ facts_json }) => JSON.parse(String(facts_json))),
    [
      { outcome: "taken", taken_after_ms: 5 },
      { outcome: "withdrawn", taken_after_ms: null },
      { outcome: stopped ? "unsent" : "deferred", taken_after_ms: null },
    ],
  );
}

void test("quoted steering settles from the saved journal after a reply", (t) =>
  assertQuotedSteeringSettlement(t));
void test("quoted steering settles from the saved journal after Stop", (t) =>
  assertQuotedSteeringSettlement(t, true));

void test("Stop saves the question and the partial answer without an addition", async (t) => {
  const { app, call, ok, stateDir, useCanonicalTurns } = await createSharingFixture(t);
  const steps = [
    { id: "step", kind: "tool" as const, label: "Ran a command", status: "done" as const },
  ];
  let started = createDeferredCore<void>();
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    async run(turn) {
      const publish = await admitSyntheticReply(turn);
      if (turn.input.text === "Then go on.") {
        await publish("Went on.");
        return;
      }
      const stop = createDeferredCore<void>();
      assert.ok(turn.steering);
      const unbind = turn.steering.bind({
        send: () => assert.fail("No addition was sent."),
        withdraw: () => assert.fail("No addition was withdrawn."),
        async stop() {
          stop.resolve();
          return true;
        },
      });
      started.resolve();
      try {
        await stop.promise;
        await publish(
          turn.input.text === "Stop before text." ? "" : "Partial words",
          { activity: steps },
          {
            stopped: true,
          },
        );
      } finally {
        unbind();
      }
    },
  });
  const invoke = (route: string, body?: object) =>
    call("owner", route, body ? { method: "POST", body } : {});
  const { chat: created } = await ok(await invoke("/chats", {}));
  const route = `/chats/${created.id}`;
  const send = (text: string) =>
    invoke(`${route}/turns`, { provider: "sparky", model: "synthetic", text });
  for (const text of ["Stop before text.", "Stop during text."]) {
    started = createDeferredCore<void>();
    const response = await send(text);
    await started.promise;
    const { activeRun } = await ok(await invoke(route));
    await ok(await invoke(`${route}/runs/${activeRun.id}/stop`, {}));
    const stream = await response.text();
    assert.match(stream, /"type":"done"[^\n]*"stopped":true/u);
    assert.doesNotMatch(stream, /"type":"error"|"diagnostics"/u);
  }
  assert.match(await (await send("Then go on.")).text(), /"type":"done"/u);
  const { chat } = await ok(await invoke(route));
  assert.deepEqual(
    chat.messages.map(({ role, text, status }: { role: string; text: string; status?: string }) => [
      role,
      text,
      status,
    ]),
    [
      ["user", "Stop before text.", undefined],
      ["assistant", "", "interrupted"],
      ["user", "Stop during text.", undefined],
      ["assistant", "Partial words", "interrupted"],
      ["user", "Then go on.", undefined],
      ["assistant", "Went on.", "complete"],
    ],
  );
  assert.deepEqual(
    [chat.messages[1].activity, chat.messages[3].activity],
    [steps, steps],
    "Finished steps stay, also when Stop came before the first word.",
  );
  await app.expireRetainedEvidence(Date.now());
  using db = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  assert.deepEqual(
    db
      .prepare("SELECT outcome FROM traces WHERE feature = 'chat' ORDER BY started_at_ms")
      .all()
      .map(({ outcome }) => outcome),
    ["stopped", "stopped", "complete"],
  );
  assert.deepEqual(
    db
      .prepare(
        `SELECT json_extract(e.facts_json, '$.run_error_code') AS code
         FROM traces t JOIN events e ON e.trace_id = t.trace_id
         WHERE t.feature = 'chat' AND t.outcome = 'stopped' AND e.type = 'turn.diagnostics'`,
      )
      .all()
      .map(({ code }) => code),
    ["interrupted", "interrupted"],
  );
});

void test("Main sends only new ledger posts plus an explicitly quoted older post", async (t) => {
  const {
    appendJournalPost,
    call,
    ok,
    id,
    chats,
    stateDir,
    useCanonicalTurns,
    usersRoot,
    encryption,
  } = await createSharingFixture(t);
  const invoke = (route: string, body?: object) =>
    call("owner", route, body ? { method: "POST", body } : {});
  const { chatId } = await ok(await invoke("/conversations/main"));
  const { automation } = await ok(
    await invoke("/automations", {
      name: "Synthetic monitoring",
      instructions: "Monitor the fixture.",
      whenToNotify: "On each run.",
      model: { provider: "sparky", id: "synthetic" },
      schedule: { kind: "every", everyMs: 60_000 },
    }),
    201,
  );
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const authority: ProtectedAutomationLifecycleAuthority = {
    profileId: id("owner"),
    assertCurrent() {},
    async revalidate() {},
    enrollPublication: recovery.enrollPublication,
    reserveStorage: async () => ({ settle() {}, release() {} }),
    reserveReplacement: async () => assert.fail("Unexpected lifecycle replacement."),
    reserveBatchReplacement: async () => assert.fail("Unexpected lifecycle batch replacement."),
    reserveRecipient: async () => assert.fail("Unexpected follower receipt."),
    retireStorage() {},
    retainUncertainCommit: () => assert.fail("Unexpected lifecycle reconciliation."),
  };
  const { lifecycleRevision } = await chats.readEntry(authority, chatId);
  assert.ok(lifecycleRevision);
  const runId = randomUUID();
  const resultId = randomUUID();
  const postedAt = Date.now() - 60_000;
  const alerts = Array.from({ length: 13 }, (_, index) => ({
    id: randomUUID(),
    text:
      `Synthetic notice [${index + 1}].` +
      (index === 12 ? "\n\nWhich room?\n```options\nHold Cedar\nHold Birch\n```" : ""),
  }));
  const post = async (
    { id: postId, text }: (typeof alerts)[number],
    now: number,
    topicShortTitle?: string,
    researchReplay?: true,
    topicId?: string,
    allowTopicMove?: true,
  ) => {
    const result = await publishProtectedMainPost(stateDir, authority, {
      chatId,
      lifecycleRevision,
      now,
      researchReplay: researchReplay ? () => ({ text, allowTopicMove }) : undefined,
      message: {
        id: postId,
        text,
        role: "assistant",
        status: "complete",
        automationAlert: {
          automationId: automation.id,
          runId,
          resultId,
          audience: "owner",
          ...(topicId && { topicId }),
          ...(topicShortTitle && { topicShortTitle }),
        },
      },
    });
    assert.equal(result.status, "published");
    return result.post;
  };
  const original = await post(
    alerts[0]!,
    postedAt,
    "Synthetic short title",
    undefined,
    "original-topic",
  );
  assert.deepEqual(
    await post(alerts[0]!, postedAt + 1, undefined, true, "original-topic"),
    original,
  );
  await assert.rejects(
    post(alerts[0]!, postedAt + 1, undefined, true, "survivor"),
    /does not match its publication request/u,
  );
  assert.deepEqual(
    await post(alerts[0]!, postedAt + 1, undefined, true, "survivor", true),
    original,
  );
  await assert.rejects(
    post(
      { ...alerts[0]!, text: "Different synthetic finding." },
      postedAt + 1,
      undefined,
      true,
      "survivor",
      true,
    ),
    /does not match its publication request/u,
  );
  for (const alert of alerts.slice(1, 12)) {
    await post(alert, postedAt);
  }
  await appendJournalPost("owner", chatId, "synthetic-imported-alert", {
    text: "[[GROGU_NOTIFICATION]]\nSynthetic retired journal alert.\n[[/GROGU_NOTIFICATION]]",
    alert: { automationId: automation.id, runId, resultId, audience: "owner" },
  });
  const fullMain = await ok(await invoke(`/chats/${chatId}`));
  const indexedMain = await ok(await invoke(`/chats/${chatId}?limit=100`));
  assert.deepEqual(indexedMain.chat.messages, fullMain.chat.messages);
  assert.ok(
    indexedMain.chat.messages.some((message: ProtectedMessage) => message.id === alerts[0]?.id),
  );
  assert.equal(indexedMain.page.total, fullMain.chat.messages.length);
  const mainIndex = (await chats.readEntry(authority, chatId, true)).protectedSdkJournal?.pageIndex;
  assert.ok(mainIndex && !mainIndex.unsupported);
  const legacyScope = { ...chats.scope(authority, chatId), sessionId: chatId };
  const legacyText = "Synthetic stale SQLite transcript must not enter native Main.";
  await appendTranscriptMessages(legacyScope, {
    messages: [{ message: { role: "user", content: legacyText } }],
  });
  const plan = await chats.inspectMainAlertJournal(authority);
  assert.ok(plan);
  assert.equal(plan.chatId, chatId);
  assert.ok("alertCount" in plan);
  assert.equal(plan.alertCount, 1);
  assert.ok(plan.entryCount >= plan.alertCount);
  assert.ok(!JSON.stringify(plan).includes("Synthetic retired journal alert"));
  const files = await createAuthorizedUserFiles({
    profileId: authority.profileId,
    assertCurrent: authority.assertCurrent,
    usersRoot,
    encryption,
    maxBytes: protectedMaxFileBytes,
  });
  t.after(() => files.dispose());
  await assert.rejects(
    chats.resetMainAlertJournal(authority, { ...plan, generation: randomUUID() }, files),
    { code: "main_history_changed" },
  );
  await assert.rejects(
    chats.resetMainAlertJournal(authority, plan, {
      ...files,
      async remove() {
        throw new Error("Synthetic interruption after pointer commit");
      },
    }),
    /Synthetic interruption/u,
  );
  assert.deepEqual(await chats.inspectMainAlertJournal(authority), {
    profileId: plan.profileId,
    chatId,
    lifecycleRevision,
    generation: plan.generation,
    pendingRetirement: true,
  });
  const resetView = await ok(await invoke(`/chats/${chatId}`));
  assert.deepEqual(await loadTranscriptEvents(legacyScope), []);
  assert.deepEqual(
    resetView.chat.messages.map(({ id: messageId }: ProtectedMessage) => messageId),
    alerts.slice(0, 12).map(({ id: alertId }) => alertId),
  );
  const quote = {
    postId: alerts[0]!.id,
    text: alerts[0]!.text,
    automationName: "Synthetic monitoring",
    postedAt,
  };
  const modelInputs: string[] = [];
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", async (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    assert.ok(!JSON.stringify(body.messages).includes(legacyText));
    const user = body.messages.findLast(
      (message: unknown) => isRecord(message) && message.role === "user",
    );
    assert.ok(isRecord(user));
    modelInputs.push(
      typeof user.content === "string" ? user.content : JSON.stringify(user.content),
    );
    assert.ok(
      !body.messages.some(
        (message: unknown) =>
          isRecord(message) &&
          message.role === "assistant" &&
          JSON.stringify(message.content).includes("Synthetic notice"),
      ),
    );
    respond({ content: "Synthetic reply." }, true);
  });
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, authority.profileId);
  const turn = async (text: string, replyTo?: typeof quote) => {
    const response = await invoke(`/chats/${chatId}/turns`, {
      provider: "sparky",
      model: "synthetic",
      text,
      requestId: randomUUID(),
      ...(replyTo && { replyTo }),
    });
    assert.match(await response.text(), /"type":"done"/u, canonical.errors.join("\n"));
  };
  await turn("Read the new notifications.");
  const fresh = (await chats.readEntry(authority, chatId)).protectedSdkJournal?.generation;
  assert.ok(fresh && fresh !== plan.generation);
  assert.equal((await chats.inspectMainAlertJournal(authority))?.generation, plan.generation);
  assert.equal(await chats.resetMainAlertJournal(authority, plan, files), "already-reset");
  assert.equal(await chats.inspectMainAlertJournal(authority), undefined);
  assert.equal((await chats.readEntry(authority, chatId)).protectedSdkJournal?.generation, fresh);
  await post(alerts[12]!, Date.now());
  await turn("Explain the earlier notification.", quote);
  assert.equal(modelInputs.length, 2);
  const notices = (input: string) =>
    [...input.matchAll(/Synthetic notice \[(\d+)\]/gu)].map((match) => Number(match[1]));
  assert.deepEqual(notices(modelInputs[0]!), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(notices(modelInputs[1]!), [13, 1]);
  assert.match(modelInputs[1]!, /Which room\?\nHold Cedar\nHold Birch/u);
  assert.doesNotMatch(modelInputs[1]!, /```options/u);
  assert.ok(modelInputs[1]!.includes(JSON.stringify(quote)));
  assert.ok(modelInputs[0]!.endsWith("Read the new notifications."));
  assert.ok(modelInputs[1]!.endsWith("Explain the earlier notification."));
  const { chat } = await ok(await invoke(`/chats/${chatId}`));
  assert.deepEqual(
    chat.messages
      .filter((message: ProtectedMessage) => message.automationAlert)
      .map((message: ProtectedMessage) => message.id),
    alerts.map(({ id: postId }) => postId),
  );
  assert.deepEqual(
    chat.messages
      .filter((message: ProtectedMessage) => message.role === "user")
      .map(({ text, replyToPostId }: ProtectedMessage) => [text, replyToPostId]),
    [
      ["Read the new notifications.", undefined],
      ["Explain the earlier notification.", quote.postId],
    ],
  );
  const { chat: side } = await ok(
    await invoke(`/chats/${chatId}/side`, { requestId: randomUUID() }),
    201,
  );
  await sendSyntheticChatTurn(call, "owner", side.id, "Start this side thread.", quote);
  const sidePath = `/chats/${side.id}`;
  const { chat: firstSide } = await ok(await invoke(sidePath));
  const [sideUser, sideAnswer] = firstSide.messages as ProtectedMessage[];
  assert.equal(
    sideUser?.replyToPostId,
    undefined,
    "the parent post is not visible in the side chat",
  );
  assert.ok(sideAnswer);
  await sendSyntheticChatTurn(call, "owner", side.id, "Reply in the side thread.", {
    postId: sideAnswer.id,
    text: sideAnswer.text,
  });
  const { chat: savedSide } = await ok(await invoke(sidePath));
  assert.equal(savedSide.messages.at(-2)?.replyToPostId, sideAnswer.id);
  const { message: copied } = await ok(
    await invoke(`${sidePath}/side/return`, {
      requestId: randomUUID(),
      messageIds: [sideAnswer.id],
    }),
  );
  await sendSyntheticChatTurn(call, "owner", chatId, "Reply to the side copy in Main.", {
    postId: copied.id,
    text: copied.text,
  });
  const { chat: savedMain } = await ok(await invoke(`/chats/${chatId}`));
  const mainReply = savedMain.messages.find(
    ({ text }: ProtectedMessage) => text === "Reply to the side copy in Main.",
  );
  assert.equal(mainReply?.replyToPostId, copied.id);

  const large = "界".repeat(7_000);
  for (let index = 14; index <= 23; index++) {
    await post({ id: randomUUID(), text: `Synthetic notice [${index}]. ${large}` }, Date.now());
  }
  await turn("Read the notifications that fit.", quote);
  const budgetInput = modelInputs.at(-1)!;
  const budgeted = notices(budgetInput);
  assert.ok(budgeted.length > 1 && budgeted.length < 11);
  assert.deepEqual(
    budgeted.slice(0, -1),
    Array.from({ length: budgeted.length - 1 }, (_, index) => 25 - budgeted.length + index),
  );
  assert.ok(budgetInput.includes(JSON.stringify(quote)));
  await turn("Continue without repeating those notifications.");
  assert.deepEqual(notices(modelInputs.at(-1)!), []);
});

function pauseNextNativeCommand(t: TestContext, matches: (command: unknown) => boolean) {
  const entered = createDeferredCore<void>();
  const postMessage = Worker.prototype.postMessage;
  let forward: (() => void) | undefined;
  const mock = t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
      const request: unknown = args[0];
      if (
        !forward &&
        isRecord(request) &&
        request.type === "execute" &&
        request.input instanceof Uint8Array &&
        matches(deserialize(request.input))
      ) {
        forward = () => postMessage.apply(this, args);
        entered.resolve();
        return;
      }
      postMessage.apply(this, args);
    },
  );
  return {
    entered: entered.promise,
    release() {
      mock.mock.restore();
      forward?.();
    },
  };
}

void test("chat publications drain exact ordinary recovery", async (t) => {
  const factory = memberResearchFactory();
  const mainEntered = createDeferredCore<void>();
  const releaseMain = createDeferredCore<void>();
  const detachOrdinary = createDeferredCore<void>();
  const afterTurnDrain =
    createDeferredCore<
      ReturnType<ReturnType<typeof createProtectedChatDisclosures>["closeTrackedAdmission"]>
    >();
  const { app, call, ok, id, restart, stateDir } = await createSharingFixture(t, async (turn) => {
    if (turn.input.text === "Hold Main") {
      mainEntered.resolve();
      await releaseMain.promise;
      return;
    }
    const post = turn.sessionAccess.postResult;
    assert.ok(post);
    const research = factory.create({
      sessionKey: turn.target.sessionKey,
      sessionId: turn.id,
      assertInvocationCurrent: turn.assertCurrent,
      toolRuntimeBindings: { "research-topics": turn.researchTopics },
    });
    assert.ok(research && !Array.isArray(research));
    const topicId = "ordinary-recovery";
    const topic = await research.execute("topic-for-recovery", {
      action: "add",
      id: topicId,
      title: "Synthetic ordinary recovery",
    });
    assert.ok(isRecord(topic.details) && topic.details.id === topicId);
    await post({
      reference: "main",
      message: `Synthetic finding: ${turn.input.text}`,
      operationId: turn.input.text,
      topicId,
      assertCurrent: turn.assertCurrent,
    });
    if (turn.input.text === "ordinary recovery") {
      await detachOrdinary.promise;
      afterTurnDrain.resolve(
        app.chatDisclosures.closeTrackedAdmission(
          { ownerProfileId: authority.profileId, chatId: turn.id },
          t.signal,
        ),
      );
    }
  });
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  await app.startAutomations(() => {});
  const invoke = (route: string, init?: { method?: string; body?: object; signal?: AbortSignal }) =>
    call("owner", route, init);
  const { chatId: main } = await ok(await invoke("/conversations/main"));
  const send = async (chatId: string, text: string, signal?: AbortSignal) => {
    const response = await invoke(`/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
      signal,
    });
    assert.equal(response.status, 200);
    return response;
  };
  const postFromChat = async (text: string) => {
    const { chat } = await ok(await invoke("/chats", { method: "POST", body: {} }));
    const disconnect = new AbortController();
    try {
      const response = await send(chat.id, text, disconnect.signal);
      disconnect.abort();
      await response.body?.cancel();
    } finally {
      detachOrdinary.resolve();
    }
    return chat.id;
  };
  const hasBoundPendingResult = async (chatId: string) => {
    const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
    const reader = createProtectedResearchStorage({
      stateDir,
      assertCurrent: authority.assertCurrent,
      admit: async () => assert.fail("This is a read-only publication check."),
      retireStoredData: () => assert.fail("This check cannot retire data."),
      enrollPublication: recovery.enrollPublication,
      retainUncertainCommit: recovery.retainUncertainRemovalCommit,
    });
    try {
      const { operations } = await reader
        .ledger(authority, "member")
        .run(
          (scope) => scope.execute({ type: "memberPublications", input: { limit: 10 } }),
          authority.assertCurrent,
          false,
        );
      const row = operations.find((operation) => operation.sourceSessionId === chatId);
      assert.ok(row);
      assert.equal(row.receiptJson, null);
      return row.resultId !== null;
    } finally {
      await reader.close();
    }
  };
  const busyMain = await send(main, "Hold Main");
  let ordinary: string;
  try {
    await mainEntered.promise;
    ordinary = await postFromChat("ordinary recovery");
    // The turn may bind its own source even after new admissions close.
    const closed = await afterTurnDrain.promise;
    assert.equal(closed.status, "closed");
    assert.equal(await hasBoundPendingResult(ordinary), true);
  } finally {
    releaseMain.resolve();
    await busyMain.text();
  }
  const findings = async () => {
    const { chat }: ProtectedChatResponse = await ok(await invoke(`/chats/${main}`));
    return chat.messages
      .map((message) => message.text)
      .filter((text) => text.startsWith("Synthetic finding:"));
  };
  const target = { ownerProfileId: authority.profileId, chatId: ordinary };
  const closed = await afterTurnDrain.promise;
  assert.equal(closed.status, "closed");
  try {
    await ok(await invoke("/automations/inbox"));
    assert.deepEqual(await findings(), []);
    assert.equal(await hasBoundPendingResult(ordinary), true);
  } finally {
    closed.reopen();
  }

  const diagnostics: unknown = await ok(await invoke(`/chats/${ordinary}/turn-diagnostics`));
  assert.ok(Value.Check(ProtectedChatTurnDiagnosticsResponseSchema, diagnostics));
  assert.equal(diagnostics.diagnostics.length, 1);
  assert.equal(diagnostics.diagnostics[0]?.outcome, "degraded");
  assert.equal(diagnostics.diagnostics[0]?.issue.reason, "delivery_failed");
  const { latestTurnIssue } = await ok(await invoke(`/chats/${ordinary}`));
  assert.deepEqual(latestTurnIssue, {
    runId: diagnostics.diagnostics[0]?.runId,
    outcome: "degraded",
  });

  const { chat: unrelatedChat } = await ok(await invoke("/chats", { method: "POST", body: {} }));
  const confirmation = pauseNextNativeCommand(
    t,
    (command) =>
      isRecord(command) &&
      command.type === "memberPrepare" &&
      isRecord(command.input) &&
      command.input.type === "hostConfirmPublication",
  );
  const recovering = invoke("/automations/inbox");
  let drained = false;
  let draining: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission> | undefined;
  try {
    await Promise.race([
      confirmation.entered,
      recovering.then(() => assert.fail("Recovery skipped native confirmation.")),
    ]);
    draining = app.chatDisclosures.closeTrackedAdmission(target, t.signal).then((closure) => {
      drained = true;
      return closure;
    });
    const unrelated = await app.chatDisclosures.closeTrackedAdmission(
      { ...target, chatId: unrelatedChat.id },
      t.signal,
    );
    assert.equal(unrelated.status, "closed");
    unrelated.reopen();
    assert.equal(drained, false, "The recipient write alone does not settle publication.");
  } finally {
    confirmation.release();
    await ok(await recovering);
    const closure = await draining;
    if (closure) {
      assert.equal(closure.status, "closed");
      closure.reopen();
    }
  }
  assert.deepEqual(await findings(), ["Synthetic finding: ordinary recovery"]);
  await restart();
  await ok(await invoke("/automations/inbox"));
  assert.deepEqual(await findings(), ["Synthetic finding: ordinary recovery"]);
  const telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const stored = telemetry
      .prepare(`
      SELECT t.outcome, d.phase, d.reason, json_extract(d.facts_json, '$.degraded') AS degraded
      FROM events d
      JOIN events m ON m.event_id = json_extract(d.facts_json, '$.timing_event_id')
        AND m.trace_id = d.trace_id AND m.type = 'turn.timing'
      JOIN traces t ON t.trace_id = d.trace_id
      WHERE d.trace_id = ? AND d.type = 'turn.diagnostics'
    `)
      .all(latestTurnIssue.runId);
    assert.deepEqual(
      stored.map(({ outcome, phase, reason, degraded }) => [outcome, phase, reason, degraded]),
      [["complete", "persistence", "delivery_failed", 1]],
    );
  } finally {
    telemetry.close();
  }
});

void test("ordinary chat deletion drains through native share and side cascade cleanup", async (t) => {
  const { app, call, ok, id } = await createSharingFixture(t);
  const invoke = (route: string, init?: Parameters<typeof call>[2]) => call("owner", route, init);
  const create = async () => (await ok(await invoke("/chats", { method: "POST", body: {} }))).chat;
  const parent = await create();
  const turn = await invoke(`/chats/${parent.id}/turns`, {
    method: "POST",
    body: { text: "Synthetic parent reply", provider: "sparky", model: "synthetic" },
  });
  assert.equal(turn.status, 200);
  assert.match(await turn.text(), /"type":"done"/u);
  const { chat: side } = await ok(
    await invoke(`/chats/${parent.id}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  const unrelatedChat = await create();
  const ownerProfileId = id("owner");
  const parentRoute = `/chats/${parent.id}`;
  const { chat } = await ok(await invoke(parentRoute));
  const { share } = await ok(await invoke(`${parentRoute}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const sharedRoute = `/shared/chats/${ownerProfileId}/${parent.id}`;
  const removeParent = () =>
    invoke(parentRoute, { method: "DELETE", headers: { "if-match": chat.version } });
  const target = { ownerProfileId, chatId: parent.id };
  const closed = await app.chatDisclosures.closeTrackedAdmission(target, t.signal);
  assert.equal(closed.status, "closed");
  try {
    assert.equal((await removeParent()).status, 503);
    assert.equal((await invoke(parentRoute)).status, 503);
    await ok(await invoke(`/chats/${side.id}`));
  } finally {
    closed.reopen();
  }
  await ok(await invoke(parentRoute));
  await ok(await call("recipient", sharedRoute));

  const cleanup = pauseNextNativeCommand(
    t,
    (command) =>
      isRecord(command) &&
      command.type === "protectedSharing.delete" &&
      isRecord(command.input) &&
      command.input.chatId === parent.id,
  );
  const deleting = removeParent();
  let drained = false;
  let draining: ReturnType<typeof app.chatDisclosures.closeTrackedAdmission> | undefined;
  try {
    await Promise.race([
      cleanup.entered,
      deleting.then(() => assert.fail("Deletion skipped native share cleanup.")),
    ]);
    draining = app.chatDisclosures.closeTrackedAdmission(target, t.signal).then((closure) => {
      drained = true;
      return closure;
    });
    const unrelated = await app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId, chatId: unrelatedChat.id },
      t.signal,
    );
    assert.equal(unrelated.status, "closed");
    unrelated.reopen();
    assert.equal(drained, false);
  } finally {
    cleanup.release();
    assert.deepEqual((await ok(await deleting)).deletedChatIds, [parent.id, side.id]);
    const closure = await draining;
    if (closure) {
      assert.equal(closure.status, "closed");
      closure.reopen();
    }
  }
  assert.equal((await invoke(parentRoute)).status, 404);
  assert.equal((await invoke(`/chats/${side.id}`)).status, 404);
  assert.equal((await call("recipient", sharedRoute)).status, 404);
  await ok(
    await invoke(`/chats/${unrelatedChat.id}`, {
      method: "DELETE",
      headers: { "if-match": unrelatedChat.version },
    }),
  );
  assert.equal((await invoke(`/chats/${unrelatedChat.id}`)).status, 404);
});

void test("a chat post is visible during the recipient reply and reaches its next turn", async (t) => {
  const active = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const note = "Synthetic post to the recipient.";
  const fixture = await createSharingFixture(t, async (turn) => {
    if (turn.input.text === "Hold the recipient reply") {
      assert.equal(turn.conversationLedgerPosts?.posts.length ?? 0, 0);
      active.resolve();
      await finish.promise;
      return;
    }
    if (turn.input.text === "Check new posts") {
      assert.deepEqual(
        turn.conversationLedgerPosts?.posts.map(({ text }) => text),
        [note],
      );
      return;
    }
    await withHostSessionAccess(turn.sessionAccess, async () => {
      const send = createSessionsSendTool({ signal: turn.signal });
      const args = { sessionKey: recipientId, message: note };
      if (turn.input.text === "Try another member's chat") {
        await assert.rejects(send.execute("foreign-post", args), { status: 404 });
        return;
      }
      const result = await send.execute("post-call", args);
      assert.ok(isRecord(result.details) && result.details.status === "posted");
      assert.deepEqual((await send.execute("post-call", args)).details, result.details);
    });
  });
  const { call, ok } = fixture;
  const create = async (member: Member = "owner") =>
    (await ok(await call(member, "/chats", { method: "POST", body: {} })))
      .chat as ProtectedChatResponse["chat"];
  const source = await create();
  const recipient = await create();
  const recipientId = recipient.id;
  const turn = async (id: string, text: string, member: Member = "owner") => {
    const response = await call(member, `/chats/${id}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200);
    return response.text();
  };
  const pending = turn(recipient.id, "Hold the recipient reply");
  try {
    await Promise.race([active.promise, pending.then((stream) => assert.fail(stream))]);
    const foreign = await create("recipient");
    assert.match(
      await turn(foreign.id, "Try another member's chat", "recipient"),
      /"type":"done"/u,
    );
    assert.match(await turn(source.id, "Post to the recipient"), /"type":"done"/u);
    const { chat }: ProtectedChatResponse = await ok(await call("owner", `/chats/${recipient.id}`));
    const received = chat.messages.filter(({ text }) => text === note);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0]?.postSource, {
      kind: "chat",
      chatId: source.id,
      title: source.title,
    });
  } finally {
    finish.resolve();
    await pending;
  }
  assert.match(await turn(recipient.id, "Check new posts"), /"type":"done"/u);
  const read = async (id: string): Promise<ProtectedChatResponse["chat"]> =>
    (await ok(await call("owner", `/chats/${id}`))).chat;
  const remove = async (id: string) => {
    const chat = await read(id);
    await ok(
      await call("owner", `/chats/${id}`, {
        method: "DELETE",
        headers: { "if-match": chat.version },
      }),
    );
  };
  await remove(source.id);
  assert.deepEqual(
    (await read(recipient.id)).messages.find(({ text }) => text === note)?.postSource,
    {
      kind: "chat",
      chatId: source.id,
      title: source.title,
    },
  );
  await remove(recipient.id);
  assert.deepEqual(
    await listProtectedMainPosts(
      fixture.stateDir,
      { profileId: fixture.id("owner"), assertCurrent() {}, async revalidate() {} },
      { chatId: recipient.id, limit: 1 },
    ),
    [],
  );
});

void test("Research completes without a post and retains staged delivery and first History evidence", async (t) => {
  const factory = memberResearchFactory();
  const reason = "Verified synthetic evidence answers the question.";
  const stagedMessage = "Synthetic Research completion posted to Main.";
  const mergedMessage = "Synthetic Research result staged before merge.";
  const fixture = await createSharingFixture(t, async (turn) => {
    const id = turn.input.text;
    const member = turn.researchTopics;
    assert.ok(member);
    let failDelete = false;
    const tool = factory.create({
      sessionKey: turn.target.sessionKey,
      sessionId: turn.id,
      assertInvocationCurrent: turn.assertCurrent,
      toolRuntimeBindings: {
        "research-topics": {
          ...member,
          withMutationAdmission: (operation: Parameters<typeof member.withMutationAdmission>[0]) =>
            member.withMutationAdmission((assertCurrent, admission, retirement) =>
              operation(
                assertCurrent,
                admission && {
                  ...admission,
                  admit(projection) {
                    if (failDelete && projection.retirementBytes > 0) {
                      throw new Error("Synthetic interruption after History retention");
                    }
                    admission.admit(projection);
                  },
                },
                retirement,
              ),
            ),
        },
      },
    });
    assert.ok(tool && !Array.isArray(tool));
    await tool.execute("add-topic", {
      action: "add",
      id,
      title: "Synthetic Research question",
      completionRule: reason,
    });
    if (id === "with-post" || id === "merge-source") {
      const post = turn.sessionAccess.postResult;
      assert.ok(post);
      const staged = await post({
        reference: "main",
        message: id === "with-post" ? stagedMessage : mergedMessage,
        topicId: id,
        operationId: id,
        assertCurrent: turn.assertCurrent,
      });
      assert.equal(staged.status, "staged");
    }
    if (id === "merge-source") {
      await tool.execute("add-kept-topic", {
        action: "add",
        id: "merge-target",
        title: "Synthetic Research question",
        completionRule: reason,
      });
      await tool.execute("merge-duplicates", {
        action: "merge",
        id: "merge-target",
        expectedRevision: 1,
        sourceId: id,
        sourceRevision: 1,
        changes: { title: "Synthetic Research question", brief: reason },
      });
      return;
    }
    const complete = { action: "complete", id, expectedRevision: 1, reason };
    if (id === "retry" || id === "close-after-interruption") {
      failDelete = true;
      await assert.rejects(
        tool.execute("complete", complete),
        /interruption after History retention/u,
      );
      failDelete = false;
      if (id === "close-after-interruption") {
        return;
      }
      await tool.execute("revise-topic", {
        action: "update",
        updates: [{ id, expectedRevision: 1, changes: { notes: "More context." } }],
      });
      complete.expectedRevision = 2;
      complete.reason = "Different wording must not replace the first saved result.";
    }
    await tool.execute("complete", complete);
  });
  const { app, call, ok, id, restart } = fixture;
  await app.startAutomations(() => {});
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  for (const text of [
    "no-post",
    "with-post",
    "retry",
    "close-after-interruption",
    "merge-source",
  ]) {
    const response = await call("owner", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.match(await response.text(), /"type":"done"/u);
    const admission = await app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId: id("owner"), chatId: chat.id },
      t.signal,
    );
    assert.equal(admission.status, "closed");
    admission.reopen();
  }
  const closeRequest = {
    requestId: "manual-close",
    expectedRevision: "1",
    lane: "member",
    confirm: true,
  };
  const close = async () =>
    ok(
      await call("owner", "/research/topics/close-after-interruption/close", {
        method: "POST",
        body: closeRequest,
      }),
    );
  const closed = await close();
  assert.equal(closed.outcome.outcome, "evidence-completed");
  assert.deepEqual(await close(), closed);
  const { outcomes }: { outcomes: ProtectedTopicOutcome[] } = await ok(
    await call("owner", "/research/outcomes"),
  );
  assert.deepEqual(outcomes.map(({ topicId }) => topicId).toSorted(), [
    "close-after-interruption",
    "no-post",
    "retry",
    "with-post",
  ]);
  assert.ok(outcomes.every((item) => item.summary === reason && item.main === undefined));
  assert.deepEqual(
    (await ok(await call("owner", "/research/topics"))).topics.map(
      ({ id: topicId }: { id: string }) => topicId,
    ),
    ["merge-target"],
  );
  const { chatId } = await ok(await call("owner", "/conversations/main"));
  for (const afterRestart of [false, true]) {
    if (afterRestart) {
      await restart();
    }
    const { chat: main }: ProtectedChatResponse = await ok(await call("owner", `/chats/${chatId}`));
    assert.equal(main.messages.filter(({ text }) => text === stagedMessage).length, 1);
    assert.equal(main.messages.filter(({ text }) => text === mergedMessage).length, 1);
  }
});

void test("scheduled check prompt identifies linked topics whose briefs do not fit", () => {
  const brief = "A lengthy synthetic brief. ".repeat(50);
  const topics = Array.from({ length: 50 }, (_, index) => ({
    id: `topic-${index}`,
    title: `Synthetic topic ${index}`,
    revision: index + 1,
    brief,
  }));
  const normal = checkedTopicPrompt(topics, (text) => text);
  assert.equal(normal.overflow, false);
  assert.match(normal.text, /topic-0.*Synthetic topic 0.*A lengthy synthetic brief/u);
  assert.ok(
    normal.text.includes('{"id":"topic-49","title":"Synthetic topic 49","expectedRevision":50}'),
  );
  assert.match(normal.text, /lookup/u);
  const large = checkedTopicPrompt(
    Array.from({ length: 400 }, (_, index) => ({
      id: `topic-${index}`,
      title: `${"合".repeat(120)} ${"同".repeat(119)}`,
      revision: index + 1,
      brief,
    })),
    (text) => text,
  );
  assert.equal(large.overflow, true);
  assert.ok(large.text.length < 21_000);
  assert.match(large.text, /research_topics list/u);

  const due = Array.from({ length: 132 }, (_, index) => ({
    id: `due-${index}`,
    title: "x".repeat(240),
    revision: 1,
    brief,
    due: true,
  }));
  const first = checkedTopicPrompt(due, (text) => text, 0);
  assert.ok(first.overflow);
  assert.ok(first.text.length < 21_000);
  const second = checkedTopicPrompt(
    due.map((topic, index) => ({ ...topic, due: index >= first.revisions.length })),
    (text) => text,
    1,
  );
  assert.equal(second.overflow, false);
  assert.deepEqual(
    [...first.revisions, ...second.revisions].map(([id]) => id),
    due.map(({ id }) => id),
  );
});

void test("scheduled topic ownership survives a failed check and returns to Research on pause or delete", async (t) => {
  const factory = memberResearchFactory();
  const topicId = "synthetic-check-topic";
  const olderId = "z-synthetic-oldest-topic";
  const futureId = "synthetic-future-topic";
  const seededAt = Date.now();
  const futureDue = seededAt + 12 * 86_400_000;
  const decisionId = "synthetic-class-decision";
  const brief = "Verify whether the synthetic depot is ready.";
  let checkedPrompt: string | undefined;
  let recordedDue: string[] | undefined;
  let recordCheck = false;
  let checkerStep: "fail" | "report" | "record" | "add" = "fail";
  let checkedAgainAt: number | undefined;
  const {
    app,
    call,
    ok,
    stateDir,
    id: profileId,
  } = await createSharingFixture(
    t,
    async (turn) => {
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      if (!turn.automationContextAccess) {
        await tool.execute("add-topic", {
          action: "add",
          id: topicId,
          title: "Synthetic depot check",
          brief,
          completionRule: "The depot is ready.",
        });
        await tool.execute("add-future-topic", {
          action: "add",
          id: futureId,
          title: "Synthetic future check",
          completionRule: "The date is confirmed.",
          workState: "monitoring",
          monitoringReason: "Check when the new date is due.",
          nextDueAtMs: futureDue,
        });
        await tool.execute("add-older-topic", {
          action: "add",
          id: olderId,
          title: "Synthetic oldest check",
          completionRule: "Its permit is issued.",
          workState: "monitoring",
          monitoringReason: "Check whether the permit is issued.",
          nextDueAtMs: seededAt - 60_000,
        });
      } else if (turn.input.text.startsWith("Automation: Synthetic checker")) {
        checkedPrompt = turn.input.text;
        if (checkerStep === "fail") {
          throw new ProtectedError(502, "synthetic_check_failure", "Synthetic check failed.");
        }
        if (checkerStep === "record") {
          const { details } = await tool.execute("read-active-checker", {
            action: "lookup",
            id: topicId,
          });
          assert.ok(isRecord(details));
          assert.equal(details.checkedBy, "Synthetic checker");
          checkedAgainAt = Date.now() + 2 * 86_400_000;
          await tool.execute("finish-assigned-checks", {
            action: "record_check",
            operationId: "finish-assigned-checks",
            updates: [
              {
                id: olderId,
                expectedRevision: 1,
                observation: "No permit was issued.",
                nextDueAtMs: checkedAgainAt + 86_400_000,
              },
              {
                id: topicId,
                expectedRevision: 1,
                observation: "The depot published its opening date.",
                newInformation: true,
                nextDueAtMs: checkedAgainAt,
              },
            ],
          });
        } else if (checkerStep === "add") {
          await tool.execute("add-decision", {
            action: "add",
            id: decisionId,
            title: "Decide whether to book a ceramics class",
            completionRule: "The member books or declines the class.",
            workState: "monitoring",
            monitoringReason: "Check when enrollment starts.",
            nextDueAtMs: futureDue,
          });
        }
      } else if (turn.input.text.startsWith("Automation: Research")) {
        const { details } = await tool.execute("read-research-checker", {
          action: "lookup",
          id: topicId,
        });
        assert.ok(isRecord(details));
        assert.equal(details.checkedBy, "Research");
        const result = await tool.execute("due-topics", { action: "due" });
        assert.ok(isRecord(result.details) && Array.isArray(result.details.topics));
        recordedDue = result.details.topics.map(({ id }: { id: string }) => id);
        if (recordCheck) {
          const dueTopic = result.details.topics.find(
            (topic: { id: string }) => topic.id === topicId,
          );
          assert.ok(isRecord(dueTopic) && typeof dueTopic.revision === "number");
          const check = await tool.execute("record-depot-check", {
            action: "record_check",
            operationId: "record-depot-check",
            id: topicId,
            expectedRevision: dueTopic.revision,
            observation: "The depot is not ready.",
          });
          assert.ok(isRecord(check.details) && check.details.id === topicId);
        }
      }
    },
    undefined,
    { maxFileBytes: protectedMaxFileBytes },
  );
  const key = `protected-automation:${managedResearchId(profileId("owner"))}`;
  const schedule = GatewayScheduler.prototype.schedule;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  const checker = new Map<string, Parameters<GatewayScheduler["schedule"]>[0] | undefined>();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (checker.has(input.id)) {
        checker.set(input.id, input);
        return { cancel() {}, async stop() {} };
      }
      if (input.id !== key) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  await sendSyntheticChatTurn(call, "owner", chat.id, "Seed the topic.");
  const draft = {
    name: "Synthetic checker",
    instructions: "Check the assigned topic.",
    whenToNotify: "Never notify",
    model: { provider: "sparky", id: "synthetic" },
    schedule: { kind: "every", everyMs: 86_400_000 },
    pacing: { minMs: 60_000, maxMs: 86_400_000 },
    topicIds: [topicId],
  };
  const setter = ResearchLedger.prototype.setCheckTopics;
  let interrupt = true;
  t.mock.method(
    ResearchLedger.prototype,
    "setCheckTopics",
    function (this: ResearchLedger, ...args: Parameters<typeof setter>) {
      if (interrupt) {
        throw new ProtectedError(507, "storage_full", "Synthetic link commit failed.");
      }
      return Reflect.apply(setter, this, args);
    },
  );
  const invoked = (route: string, request?: Parameters<typeof call>[2]) =>
    call("owner", route, request);
  const create = await ok(await invoked("/automations", { method: "POST", body: draft }), 201);
  assert.equal(create.topicLinkError.code, "storage_full");
  assert.deepEqual(create.automation.topics, []);
  const checkerId = create.automation.id;
  const checkerKey = `protected-automation:${checkerId}`;
  checker.set(checkerKey, undefined);
  const route = `/automations/${checkerId}`;
  const patch = async (body: object, version: string) =>
    invoked(route, { method: "PATCH", body, headers: { "if-match": version } });
  interrupt = false;
  const linked = await ok(
    await patch({ topicIds: [topicId, futureId, olderId] }, create.automation.version),
  );
  assert.deepEqual(linked.automation.topics, [
    { id: topicId, title: "Synthetic depot check" },
    { id: futureId, title: "Synthetic future check" },
    { id: olderId, title: "Synthetic oldest check" },
  ]);
  const enabled = await ok(await patch({ enabled: true }, linked.automation.version));
  const detail = async (id = topicId) =>
    (await ok(await invoked(`/research/topics/${id}?lane=member`))).topic;
  assert.equal((await detail()).checkedBy.id, checkerId);
  const conflict = await invoked("/automations", {
    method: "POST",
    body: { ...draft, name: "Another synthetic checker" },
  });
  assert.equal(conflict.status, 409);
  assert.partialDeepStrictEqual(await conflict.json(), {
    code: "topic_link_conflict",
    topicConflicts: [{ topicId, checkedBy: { id: checkerId, enabled: true } }],
  });
  const denied = await invoked("/automations", {
    method: "POST",
    body: { ...draft, contextAccess: "isolated" },
  });
  assert.equal(denied.status, 422);
  const research = await ok(await invoked("/research"));
  const managed = await invoked(`/automations/${research.automationId}`, {
    method: "PATCH",
    body: { topicIds: [topicId] },
    headers: { "if-match": research.version },
  });
  assert.equal(managed.status, 409);
  const run = async (id: string) =>
    await ok(await invoked(`/automations/${id}/run`, { method: "POST" }), 202);
  const first = await run(checkerId);
  await waitForTelemetry(stateDir, first.runId);
  assert.match(checkedPrompt ?? "", /Verify whether the synthetic depot is ready/u);
  assert.ok(checkedPrompt?.includes(futureId), "Run now should show all assigned topics.");
  const runScheduledChecker = async () => {
    const wake = checker.get(checkerKey);
    assert.ok(wake && "atMs" in wake);
    now = Math.max(now, wake.atMs);
    await wake.run();
  };
  const depotBefore = await detail();
  const olderBefore = await detail(olderId);
  await runScheduledChecker();
  assert.match(checkedPrompt ?? "", /Verify whether the synthetic depot is ready/u);
  const pacedPrompt = checkedPrompt ?? "";
  assert.ok(pacedPrompt.includes(olderId));
  assert.ok(pacedPrompt.indexOf(olderId) < pacedPrompt.indexOf(topicId));
  assert.ok(!pacedPrompt.includes(futureId), "A paced run should omit future topic details.");
  assert.ok(pacedPrompt.includes(new Date(futureDue).toISOString()));
  assert.equal((await detail()).lastCheckedAtMs, depotBefore.lastCheckedAtMs);
  assert.equal((await detail(olderId)).nextDueAtMs, olderBefore.nextDueAtMs);

  checkerStep = "report";
  await runScheduledChecker();
  assert.equal(
    (await detail()).lastCheckedAtMs,
    depotBefore.lastCheckedAtMs,
    "A reply is not a check.",
  );
  assert.equal((await detail(olderId)).nextDueAtMs, olderBefore.nextDueAtMs);

  checkerStep = "record";
  await runScheduledChecker();
  assert.ok(checkedAgainAt);
  const noChange = await detail(olderId);
  assert.equal(noChange.serviceCount, olderBefore.serviceCount + 1);
  assert.equal(noChange.nextDueAtMs, checkedAgainAt + 86_400_000);
  assert.equal(noChange.lastCheckedAtMs, now);
  const finding = await detail();
  assert.equal(finding.serviceCount, depotBefore.serviceCount + 1);
  assert.equal(finding.nextDueAtMs, checkedAgainAt);
  assert.equal(finding.lastCheckedAtMs, now);
  checkerStep = "report";
  await runScheduledChecker();
  assert.ok(!checkedPrompt?.includes(topicId));
  assert.ok(!checkedPrompt?.includes(olderId));
  assert.equal((await detail()).nextDueAtMs, checkedAgainAt);
  assert.equal((await detail(olderId)).nextDueAtMs, checkedAgainAt + 86_400_000);
  now = checkedAgainAt;
  assert.equal((await detail()).checkedBy.enabled, true);
  checkerStep = "add";
  const decisionRun = await run(checkerId);
  await waitForTelemetry(stateDir, decisionRun.runId);
  const decisionDetail = async () =>
    (await ok(await invoked(`/research/topics/${decisionId}?lane=member`))).topic;
  assert.equal((await decisionDetail()).checkedBy.id, checkerId);
  const unlinked = await ok(
    await patch({ topicIds: [topicId, futureId, olderId] }, enabled.automation.version),
  );
  assert.equal((await decisionDetail()).checkedBy, null);
  const dueIds = async () => {
    recordedDue = undefined;
    assert.ok(scheduled && "atMs" in scheduled, "Research should have a scheduled occurrence.");
    now = Math.max(now, scheduled.atMs);
    await scheduled.run();
    return recordedDue;
  };
  const nextDelay = () => {
    assert.ok(scheduled && "atMs" in scheduled);
    return scheduled.atMs - now;
  };
  assert.equal(await dueIds(), undefined, "Research should skip when its only topic is linked.");
  const paused = await ok(await patch({ enabled: false }, unlinked.automation.version));
  assert.equal((await detail()).checkedBy.enabled, false);
  assert.deepEqual(await dueIds(), [topicId]);
  assert.equal(nextDelay(), 1_200_000, "Reading due topics alone should back off.");
  const resumed = await ok(await patch({ enabled: true }, paused.automation.version));
  interrupt = true;
  assert.equal(
    (
      await invoked(route, {
        method: "DELETE",
        headers: { "if-match": resumed.automation.version },
      })
    ).status,
    204,
  );
  assert.equal((await detail()).checkedBy, null);
  recordCheck = true;
  assert.deepEqual(await dueIds(), [topicId]);
  assert.equal(nextDelay(), 60_000, "A recorded check should restore the normal cadence.");
});

void test("chat Research posts settle after failure, Stop and release restart", async (t) => {
  const topicId = "chat-completion";
  const committedTopic = "committed-chat-completion";
  const stoppedRun = Promise.withResolvers<string>();
  const releaseRuns = {
    interrupted: Promise.withResolvers<void>(),
    committed: Promise.withResolvers<void>(),
  };
  const stagedTurns: string[] = [];
  const factory = memberResearchFactory();
  const fixture = await createSharingFixture(t, async (turn) => {
    const text = turn.input.text;
    const topic =
      text.endsWith("committed topic") || text === "Commit reply before release"
        ? committedTopic
        : topicId;
    if (text.startsWith("Prepare ")) {
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      await tool.execute("add-topic", {
        action: "add",
        id: topic,
        title: "Synthetic chat Research",
        completionRule: "The result is confirmed.",
      });
      return;
    }
    const post = turn.sessionAccess.postResult;
    assert.ok(post);
    const staged = await post({
      reference: "main",
      message: `Synthetic completion: ${text}.`,
      operationId: turn.runId,
      topicId: topic,
      assertCurrent: turn.assertCurrent,
    });
    assert.equal(staged.status, "staged");
    stagedTurns.push(text);
    if (text === "Fail after staging") {
      throw new Error("Synthetic failure after staging");
    }
    if (text === "Commit reply before release") {
      await publishSyntheticReply(turn, "Synthetic saved reply before release.");
    }
    if (
      ["Stop after staging", "Release after staging", "Commit reply before release"].includes(text)
    ) {
      await new Promise<void>((resolve) => {
        turn.signal.throwIfAborted();
        turn.signal.addEventListener("abort", () => resolve(), { once: true });
        if (text === "Stop after staging") {
          stoppedRun.resolve(turn.runId);
        } else {
          releaseRuns[text === "Release after staging" ? "interrupted" : "committed"].resolve();
        }
      });
      turn.signal.throwIfAborted();
    }
  });
  const { call, id, ok, restart } = fixture;
  await fixture.app.startAutomations(() => {});
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const settle = async () => {
    const admission = await fixture.app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId: id("owner"), chatId: chat.id },
      t.signal,
    );
    assert.equal(admission.status, "closed");
    admission.reopen();
  };
  const send = async (text: string, chatId = chat.id) => {
    const response = await call("owner", `/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200);
    return response;
  };
  assert.match(await (await send("Prepare topic")).text(), /"type":"done"/u);
  assert.match(await (await send("Fail after staging")).text(), /"type":"error"/u);
  await settle();

  const stopping = await send("Stop after staging");
  const runId = await Promise.race([
    stoppedRun.promise,
    stopping
      .clone()
      .text()
      .then((stream) => assert.fail(stream)),
  ]);
  await ok(await call("owner", `/chats/${chat.id}/runs/${runId}/stop`, { method: "POST" }));
  assert.match(await stopping.text(), /"code":"interrupted"/u);
  await settle();

  const { chat: committedChat } = await ok(
    await call("owner", "/chats", { method: "POST", body: {} }),
  );
  assert.match(
    await (await send("Prepare committed topic", committedChat.id)).text(),
    /"type":"done"/u,
  );
  const waitForStage = (response: Response, ready: Promise<void>) =>
    Promise.race([
      ready,
      response
        .clone()
        .text()
        .then((stream) => assert.fail(stream)),
    ]);
  const released = await send("Release after staging");
  await waitForStage(released, releaseRuns.interrupted.promise);
  const committed = await send("Commit reply before release", committedChat.id);
  await waitForStage(committed, releaseRuns.committed.promise);
  const drained = await fixture.app.drainUserRequests(AbortSignal.abort(), "release");
  assert.equal(drained.drained, false);
  await restart();
  for (const response of [released, committed]) {
    assert.match(await response.text(), /"code":"interrupted"/u);
  }
  const { chatId: mainId } = await ok(await call("owner", "/conversations/main"));
  const completionPosts = async () => {
    const { chat: main }: ProtectedChatResponse = await ok(await call("owner", `/chats/${mainId}`));
    return main.messages
      .map(({ text }) => text)
      .filter((text) => text.startsWith("Synthetic completion:"));
  };
  assert.deepEqual(await completionPosts(), ["Synthetic completion: Commit reply before release."]);
  await ok(await call("owner", "/automations/inbox"));
  assert.deepEqual(await completionPosts(), ["Synthetic completion: Commit reply before release."]);
  assert.match(await (await send("Retry completion")).text(), /"type":"done"/u);
  assert.deepEqual(stagedTurns, [
    "Fail after staging",
    "Stop after staging",
    "Release after staging",
    "Commit reply before release",
    "Retry completion",
  ]);
});

void test("protected topics and result posts bind ordinary and side turns to their native conversation", async (t) => {
  const factory = memberResearchFactory();
  const results = new Map<string, unknown>();
  let turns = 0;
  let sideRunId: string | undefined;
  const {
    app,
    call,
    ok,
    id,
    chats,
    stateDir,
    usersRoot,
    encryption,
    storageLimits,
    appendJournalPost,
    removeMember,
    restart,
    admitMember,
    stop,
  } = await createSharingFixture(
    t,
    async (turn) => {
      turns += 1;
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      const topic = (
        await tool.execute("intake", {
          action: "add",
          id: turn.input.text,
          title: "Synthetic protected question",
        })
      ).details;
      results.set(turn.input.text, topic);
      if (turn.input.text === "http-side") {
        sideRunId = turn.runId;
        assert.ok(isRecord(topic) && typeof topic.id === "string");
        assert.equal("deliveryContextId" in topic, false);
        const post = turn.sessionAccess.postResult;
        assert.ok(post);
        for (const reference of ["main", turn.id]) {
          const input: Parameters<NonNullable<ProtectedTurn["sessionAccess"]["postResult"]>>[0] = {
            reference,
            message: `Synthetic posted finding for ${reference === "main" ? "Main" : "side"}.`,
            operationId: `native-side-post-${reference}`,
            topicId: topic.id,
            assertCurrent: turn.assertCurrent,
          };
          if (reference !== "main") {
            await assert.rejects(post(input), { code: "post_self" });
            continue;
          }
          const staged: Awaited<
            ReturnType<NonNullable<ProtectedTurn["sessionAccess"]["postResult"]>>
          > = await post(input);
          assert.equal(staged.status, "staged");
          assert.equal(staged.state, "pending-source-commit");
          assert.deepEqual(await post(input), staged);
          assert.equal("receipt" in staged, false);
        }
      }
    },
    "second",
  );
  await app.startAutomations(() => {});
  const invoke = (member: Member, route: string, init: { method?: string; body?: object } = {}) =>
    call(member, route, init);
  const researchFlags = async (member: Member) => {
    const { research, close } = (await ok(await invoke(member, "/me"))).capabilities.conversations;
    return { research, close };
  };
  assert.deepEqual(await researchFlags("owner"), { research: true, close: true });
  assert.deepEqual(await researchFlags("development"), { research: false, close: false });
  assert.equal((await invoke("development", "/research")).status, 503);
  const { chat } = await ok(await invoke("owner", "/chats", { method: "POST", body: {} }));
  const send = async (member: Member, chatId: string, text: string) => {
    const response = await call(member, `/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const stream = await response.text();
    assert.equal(stream.includes('"type":"error"'), false, stream);
    assert.equal(stream.includes('"type":"done"'), true, stream);
  };
  await send("owner", chat.id, "http-origin");
  const { chat: side } = await ok(
    await invoke("owner", `/chats/${chat.id}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  await send("owner", side.id, "http-side");
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  await ok(await invoke("owner", "/automations/inbox"));
  const main = await ok(await invoke("owner", "/conversations/main"));
  const sideEntry = await chats.readEntry(authority, side.id);
  assert.ok(sideRunId && sideEntry.lifecycleRevision);
  const source = {
    sessionKey: chats.scope(authority, side.id).sessionKey,
    sessionId: side.id,
    lifecycleRevision: sideEntry.lifecycleRevision,
  };
  const capacity = createStorageAdmission({
    ...protectedStorageMeasurement({ stateDir, usersRoot, encryption, chats, maxFileBytes: 4096 }),
    limits: storageLimits,
  });
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const research = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: (grant, operation) =>
      capacity(grant.profileId, grant.assertCurrent, operation, storageLimits.userBytes),
    retireStoredData: (entries) =>
      capacity.retiredStoredData(entries.map((removed) => ({ removed }))),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  try {
    const text = "Synthetic self-post saved before the cutover.";
    const operationId = "legacy-self-post";
    const ledger = research.ledger(authority, "member");
    const topic = await ledger.run(
      (scope) => scope.execute({ type: "publication", input: { id: "http-side" } }),
      authority.assertCurrent,
      false,
    );
    assert.equal(topic.status, "active");
    const runId = sideRunId;
    const staged = await research.mutate(authority, "member", (assertCurrent, admission) =>
      ledger.run(
        (scope) =>
          scope.execute({
            type: "hostStagePublication",
            input: {
              source: { kind: "chat", ...source, runId },
              destination: { kind: "session", ...source },
              topic: {
                id: "http-side",
                createdAtMs: topic.createdAtMs,
                expectedRevision: topic.revision,
                completionId: topic.completionId,
              },
              operationId,
              message: text,
              now: Date.now(),
            },
          }),
        assertCurrent,
        true,
        admission,
      ),
    );
    assert.ok(
      isRecord(staged) && staged.status === "staged" && typeof staged.operationId === "string",
    );
    const stagedId = staged.operationId;
    const prior = await appendJournalPost(
      "owner",
      side.id,
      `protected-research-publication:${stagedId}`,
      { text },
    );
    await ok(await invoke("owner", "/automations/inbox"));
    const { operations } = await ledger.run(
      (scope) =>
        scope.execute({ type: "memberPublications", input: { limit: 10, includeConfirmed: true } }),
      authority.assertCurrent,
      false,
    );
    const recovered = operations.find((operation) => operation.operationId === stagedId);
    assert.ok(recovered?.receiptJson);
    assert.equal(JSON.parse(recovered.receiptJson).messageId, prior.messageId);
    const { chat: sideView }: ProtectedChatResponse = await ok(
      await invoke("owner", `/chats/${side.id}`),
    );
    assert.deepEqual(
      sideView.messages.filter((message) => message.text === text).map((message) => message.id),
      [prior.messageId],
    );
  } finally {
    await research.close();
  }
  const mainMessages = async (): Promise<ProtectedMessage[]> =>
    (await ok(await invoke("owner", `/chats/${main.chatId}`))).chat.messages;
  const posted = (await mainMessages()).filter(
    (message) => message.text === "Synthetic posted finding for Main.",
  );
  assert.equal(posted.length, 1, "A staged replay delivers one actual native message.");
  assert.equal(posted[0]?.status, "complete");
  assert.equal(posted[0]?.automationAlert, undefined, "Chat output is not an automation result.");
  assert.equal(turns, 2, "Result delivery must not start another turn.");
  const { matches: postMatches } = await ok(
    await invoke("owner", "/chats/search", {
      method: "POST",
      body: { query: "posted finding" },
    }),
  );
  assert.ok(
    postMatches.some(
      (match: { chatId: string; messageId: string }) =>
        match.chatId === main.chatId && match.messageId === posted[0]?.id,
    ),
  );
  for (const [topicId, chatId] of [
    ["http-origin", chat.id],
    ["http-side", side.id],
  ]) {
    const result = results.get(topicId);
    assert.ok(isRecord(result));
    assert.deepEqual(result.sessionRefs, [
      {
        sessionKey: chats.scope(authority, chatId).sessionKey,
        sessionId: chatId,
      },
    ]);
  }
  const { chat: recipient } = await ok(
    await invoke("recipient", "/chats", {
      method: "POST",
      body: {},
    }),
  );
  await send("recipient", recipient.id, "recipient-origin");
  await send("owner", chat.id, "legacy-question");
  const ownerTopics = await ok(await invoke("owner", "/research/topics"));
  const recipientTopics = await ok(await invoke("recipient", "/research/topics"));
  assert.deepEqual(ownerTopics.topics.map((topic: { id: string }) => topic.id).toSorted(), [
    "http-origin",
    "http-side",
    "legacy-question",
  ]);
  assert.deepEqual(
    recipientTopics.topics.map((topic: { id: string }) => topic.id),
    ["recipient-origin"],
  );
  await removeMember("recipient");
  assert.equal((await invoke("recipient", "/research/topics")).status, 401);
  const retiredFilename = protectedResearchDatabasePath(stateDir, id("recipient"), "member");
  for (const suffix of ["", "-wal", "-shm"]) {
    await assert.rejects(stat(`${retiredFilename}${suffix}`), { code: "ENOENT" });
  }
  await restart();
  await ok(await invoke("owner", "/automations/inbox"));
  assert.equal(
    (await mainMessages()).filter(
      (message) => message.text === "Synthetic posted finding for Main.",
    ).length,
    1,
  );
  assert.equal(turns, 4, "Restart reconciliation must not start a turn.");
  assert.equal((await invoke("recipient", "/research/topics")).status, 401);
  assert.deepEqual(await ok(await invoke("owner", "/research/topics")), ownerTopics);
  await admitMember("second");
  assert.notEqual(id("second"), id("recipient"));
  const state = await ok(await invoke("second", "/research"));
  assert.ok(Value.Check(ProtectedResearchStateSchema, state));
  assert.deepEqual(await ok(await invoke("second", "/research/topics")), { topics: [] });
  const { chat: fresh } = await ok(await invoke("second", "/chats", { method: "POST", body: {} }));
  await send("second", fresh.id, "new-member-origin");
  assert.deepEqual(
    (await ok(await invoke("second", "/research/topics"))).topics.map(
      (topic: { id: string }) => topic.id,
    ),
    ["new-member-origin"],
  );
  for (const suffix of ["", "-wal", "-shm"]) {
    await assert.rejects(stat(`${retiredFilename}${suffix}`), { code: "ENOENT" });
  }
  assert.equal(
    await addProtectedSubject(stateDir, {
      issuer: "https://access.example",
      subject: subjects.recipient,
    }),
    "removed",
  );
  await stop();
  const admission = (await listProtectedAdmissions(stateDir)).find(
    (member) => member.profileId === id("second"),
  );
  assert.ok(admission);
  const removed = await removeProtectedAdmission(
    stateDir,
    { id: admission.id, issuer: "https://access.example", ownerSubject: subjects.admin },
    () => {},
    () => {},
    () => {},
    {
      profileId: id("second"),
      admissionRevision: admission.revision,
      revalidate: async () => {},
      assertWritersStopped: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      retireStorage: () => {},
      retainUncertainRemovalCommit: () => assert.fail("Stopped-fixture removal must settle."),
    },
  );
  assert.ok(removed && removed !== "owner_protected");
  assert.equal(removed.status, "removed");
  const unfinishedFilename = protectedResearchDatabasePath(stateDir, id("second"), "member");
  assert.ok((await stat(unfinishedFilename)).size > 0);
  await restart();
  for (const suffix of ["", "-wal", "-shm"]) {
    await assert.rejects(stat(`${unfinishedFilename}${suffix}`), { code: "ENOENT" });
  }
  assert.equal((await invoke("second", "/research/topics")).status, 401);
  assert.deepEqual(await ok(await invoke("owner", "/research/topics")), ownerTopics);
});

void test("member automation adds a topic and records fresh evidence by name on Run now", async (t) => {
  const factory = memberResearchFactory();
  const observed = new Map<string, ReturnType<typeof createDeferredCore<void>>>();
  let isolatedJobId: string | undefined;
  let staleMethodRunId: string | undefined;
  let runIsolatedAgain: Parameters<GatewayScheduler["schedule"]>[0]["run"] | undefined;
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id === isolatedJobId) {
        runIsolatedAgain = input.run;
      }
      const pass = observed.get(input.id);
      return schedule.call(
        this,
        pass
          ? {
              ...input,
              run: async () => {
                try {
                  return await input.run();
                } finally {
                  pass.resolve();
                }
              },
            }
          : input,
      );
    },
  );
  const wallNow = Date.now.bind(Date);
  let offset = 0;
  t.mock.method(Date, "now", () => wallNow() + offset);
  const found = new Map<string, unknown>();
  const manualCheck = createDeferredCore<void>();
  const dispatchManualTools = createDeferredCore<void>();
  const isolatedNotes = `synthetic-cursor\nLast total: 12\n${"a".repeat(17_000)}\nEnd of saved notes.`;
  const instructions = "What to check ".padEnd(16_383, "a") + ".";
  const whenToNotify = "When to notify ".padEnd(4_095, "b") + ".";
  const doneWhen = "When to stop ".padEnd(1_999, "c") + ".";
  const firstMethod = "Initial synthetic method ".padEnd(16_383, "d") + ".";
  const learnedMethod = "Learned synthetic method ".padEnd(16_383, "e") + ".";
  const memberMethod = "Member corrected the synthetic method.";
  let editIsolatedMethod: (() => Promise<void>) | undefined;
  const isolatedModelRequestId = randomUUID();
  let isolatedRunId: string | undefined;
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      const controls = automationRunTools(turn, turn.assertCurrent);
      assert.ok(controls);
      const state = createAutomationStateTool({
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { [AUTOMATIONS_CHAT_PLUGIN_ID]: controls.bindings },
      });
      assert.ok(state);
      assert.match(turn.input.text, /Run started at .+ \(\d+ Unix milliseconds\)/u);
      assert.doesNotMatch(turn.input.text, /Process each connector page before reading the next/u);
      if (turn.automationContextAccess === "isolated") {
        assert.equal(turn.researchTopics, undefined);
        assert.doesNotMatch(turn.input.text, /Followed Research topics/u);
        for (const value of [instructions, whenToNotify, doneWhen]) {
          assert.ok(turn.input.text.includes(value), `${value.slice(0, 12)} must fit in full.`);
        }
        if (isolatedRunId) {
          assert.ok(turn.input.text.includes(learnedMethod));
          assert.ok(turn.input.text.includes(isolatedNotes));
          assert.ok(turn.decideNotification);
          turn.decideNotification(false);
          assert.deepEqual(
            (
              await state.execute("unchanged-method", {
                howToCheck: learnedMethod,
              })
            ).details,
            { status: "unchanged" },
          );
          await state.execute("racing-method", {
            howToCheck: "This staged change loses to the newer member edit.",
          });
          assert.ok(editIsolatedMethod);
          await editIsolatedMethod();
          return;
        }
        assert.ok(turn.input.text.includes(firstMethod));
        const oversize: unknown = (
          await state.execute("oversize-method", {
            howToCheck: `${learnedMethod}!`,
          })
        ).details;
        assert.ok(isRecord(oversize));
        assert.equal(oversize.reason, "how_to_check_too_long");
        assert.equal(oversize.length, 16_385);
        assert.equal(oversize.limit, 16_384);
        turn.toolCalls?.start("isolated-save", "automation_state");
        assert.deepEqual(
          (
            await state.execute("isolated-save", {
              howToCheck: learnedMethod,
              notes: isolatedNotes,
            })
          ).details,
          { status: "staged" },
        );
        turn.toolCalls?.finish("isolated-save", {
          status: "done",
          operation: "synthetic private operation",
        });
        turn.modelRequest({
          requestId: isolatedModelRequestId,
          provider: "sparky",
          model: "synthetic",
          workClass: null,
          outcome: "completed",
          usageSource: "provider",
          wallDurationMs: 42,
          queueWaitMs: null,
          timeToHeadersMs: null,
          timeToFirstByteMs: null,
          timeToFirstOutputMs: null,
          timeToFirstTextMs: null,
          timeToFirstReasoningMs: null,
          inputTokens: 125,
          outputTokens: 24,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
        });
        return;
      }
      assert.equal(turn.researchTopics?.producer, true);
      assert.equal(turn.researchTopics?.conversation, undefined);
      assert.equal(turn.researchTopics?.resultScope, undefined);
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      if (found.has("member")) {
        try {
          await dispatchManualTools.promise;
          assert.match(turn.input.text, /Last processed at 1000/u);
          assert.match(turn.input.text, /member source evidence/u);
          assert.doesNotMatch(turn.input.text, /Synthetic prior finding|Followed Research topics/u);
          const matches = (
            await runWithTrackedCancellation(new AbortController().signal, (signal) =>
              tool.execute(
                "find-named",
                { action: "lookup", queries: ["member source evidence"] },
                signal,
              ),
            )
          ).details;
          assert.ok(isRecord(matches) && Array.isArray(matches.topics));
          const match: unknown = matches.topics[0];
          assert.ok(isRecord(match) && match.id === "producer-goal");
          const selected = (await tool.execute("get-matched", { action: "lookup", id: match.id }))
            .details;
          assert.ok(isRecord(selected) && typeof selected.revision === "number");
          await tool.execute("record-finding", {
            action: "update",
            updates: [
              {
                id: match.id,
                expectedRevision: selected.revision,
                changes: {
                  observation: "The source published the decision.",
                  newInformation: true,
                },
              },
            ],
          });
          const saved = (
            await tool.execute("read-finding", { action: "lookup", id: match.id, full: true })
          ).details;
          assert.ok(isRecord(saved));
          assert.equal(
            saved.serviceCount,
            0,
            "A producer finding does not spend a Research round.",
          );
          assert.ok(typeof saved.lastFindingAtMs === "number");
          assert.equal(turn.pendingAutomationReply?.(), undefined);
          assert.equal(turn.pendingAutomationReply?.("recovery"), "decide");
          assert.ok(turn.decideNotification);
          turn.decideNotification(false);
          assert.equal(turn.pendingAutomationReply?.("recovery"), undefined);
          manualCheck.resolve();
        } catch (error) {
          manualCheck.reject(error);
          throw error;
        }
        return;
      }
      assert.doesNotMatch(turn.input.text, /First call research_topics lookup with automationId/u);
      assert.match(
        turn.input.text,
        /(?:a|the) post has a Research topic, pass only its ID in topicIds\./u,
      );
      assert.deepEqual(
        (await state.execute("stage-notes", { notes: "Last processed at 1000" })).details,
        { status: "staged" },
      );
      const existing = (
        await tool.execute("find-before-add", {
          action: "lookup",
          queries: ["member source evidence"],
        })
      ).details;
      assert.ok(isRecord(existing));
      assert.deepEqual(existing.topics, []);
      const createdTopic = (
        await tool.execute("intake", {
          action: "add",
          id: "producer-goal",
          title: "member source evidence",
          brief: "Synthetic producer brief.",
          observation: "Synthetic older finding.",
        })
      ).details;
      assert.ok(isRecord(createdTopic) && typeof createdTopic.revision === "number");
      await tool.execute("learn", {
        action: "update",
        updates: [
          {
            id: "producer-goal",
            expectedRevision: createdTopic.revision,
            changes: { observation: "Synthetic prior finding." },
          },
        ],
      });
      for (const request of [
        { action: "due" },
        { action: "source_set", id: "provider", minimumIntervalMinutes: 1 },
      ]) {
        await assert.rejects(
          tool.execute("denied", request),
          /Leave Research delivery, retirement, and due-queue selection/u,
        );
      }
      const details = (
        await tool.execute("read", { action: "lookup", id: "producer-goal", full: true })
      ).details;
      found.set("member", details);
    },
    undefined,
    { maxFileBytes: protectedMaxFileBytes },
  );
  const { app, call, ok, id, restart } = fixture;
  const invoke = (
    member: Member,
    route: string,
    init: {
      method?: string;
      body?: object;
      headers?: Record<string, string>;
    } = {},
  ) => call(member, route, init);
  await app.startAutomations(() => {});
  for (const member of ["admin", "owner", "recipient", "second", "outsider"] as const) {
    const state = await ok(await invoke(member, "/research"));
    await ok(
      await invoke(member, `/automations/${state.automationId}`, {
        method: "PATCH",
        headers: { "if-match": state.version },
        body: { enabled: false },
      }),
    );
  }
  const ownerResearch = await ok(await invoke("owner", "/research"));
  const researchRoute = `/automations/${ownerResearch.automationId}`;
  const { automation: beforeChoice } = await ok(await invoke("owner", researchRoute));
  const refused = await invoke("owner", researchRoute, {
    method: "PATCH",
    headers: { "if-match": beforeChoice.version },
    body: { name: "Renamed Research" },
  });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error.code, "research_managed");
  await ok(
    await invoke("owner", researchRoute, {
      method: "PATCH",
      headers: { "if-match": beforeChoice.version },
      body: { model: { provider: "sparky", id: "synthetic" }, thinking: "low" },
    }),
  );
  const { automation: afterChoice } = await ok(await invoke("owner", researchRoute));
  assert.equal(afterChoice.thinking, "low");
  assert.equal(afterChoice.name, beforeChoice.name);
  const catalog = await ok(await invoke("owner", "/automations/catalog"));
  for (const lane of ["isolated", "member"] as const) {
    const { automation } = await ok(
      await invoke("owner", "/automations", {
        method: "POST",
        body: {
          name: `${lane} source producer`,
          instructions: "Collect one new source update about member source evidence.",
          whenToNotify: "Only for useful new evidence.",
          ...(lane === "isolated" && {
            instructions,
            whenToNotify,
            doneWhen,
            howToCheck: firstMethod,
          }),
          agentId: catalog.defaultAgentId,
          model: { provider: "sparky", id: "synthetic" },
          contextAccess: lane,
          schedule: { kind: "every", everyMs: 60_000 },
        },
      }),
      201,
    );
    const pass = createDeferredCore<void>();
    const jobId = `protected-automation:${automation.id}`;
    observed.set(jobId, pass);
    if (lane === "isolated") {
      isolatedJobId = jobId;
    }
    const enabled = await ok(
      await invoke("owner", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": automation.version },
        body: { enabled: true },
      }),
    );
    offset += 61_000;
    await restart();
    await pass.promise;
    const history = await ok(await invoke("owner", `/automations/${automation.id}/run-history`));
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0].status, "succeeded");
    if (lane === "isolated") {
      isolatedRunId = history.runs[0].id;
      const item = `/automations/${automation.id}`;
      const { automation: learned } = await ok(await invoke("owner", item));
      assert.equal(learned.version, enabled.automation.version);
      assert.equal(learned.howToCheck, learnedMethod);
      assert.equal(learned.howToCheckUpdated.by, "run");
      assert.equal(learned.howToCheckUpdated.runId, isolatedRunId);
      editIsolatedMethod = async () => {
        const { automation: edited } = await ok(
          await invoke("owner", item, {
            method: "PATCH",
            headers: { "if-match": enabled.automation.version },
            body: { howToCheck: memberMethod },
          }),
        );
        assert.equal(edited.version, enabled.automation.version);
        assert.equal(edited.howToCheck, memberMethod);
      };
      assert.ok(runIsolatedAgain);
      offset += 61_000;
      await runIsolatedAgain();
      const next = await ok(await invoke("owner", `/automations/${automation.id}/run-history`));
      assert.equal(next.runs.length, 2);
      assert.equal(next.runs[0].status, "succeeded");
      staleMethodRunId = next.runs[0].id;
      const { automation: current } = await ok(await invoke("owner", item));
      assert.equal(current.howToCheck, memberMethod);
      const { versions } = await ok(await invoke("owner", `${item}/how-to-check/history`));
      assert.deepEqual(
        versions.map(({ howToCheck, by }: { howToCheck: string | null; by: string }) => [
          howToCheck,
          by,
        ]),
        [
          [memberMethod, "member"],
          [learnedMethod, "run"],
          [firstMethod, "member"],
        ],
      );
      const { automation: restored } = await ok(
        await invoke("owner", `${item}/how-to-check/restore`, {
          method: "POST",
          headers: { "if-match": current.version },
          body: { revision: versions[1].revision },
        }),
      );
      assert.equal(restored.howToCheck, learnedMethod);
      assert.equal(restored.howToCheckUpdated.by, "member");
      assert.equal(restored.version, current.version);
    }
    const saved = await ok(await invoke("owner", `/automations/${automation.id}`));
    await ok(
      await invoke("owner", `/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "if-match": saved.automation.version },
        body: { enabled: false },
      }),
    );
    if (lane === "member") {
      const topic = found.get(lane);
      assert.ok(isRecord(topic));
      assert.ok(!Object.hasOwn(saved.automation, "researchTopicIds"));
      assert.equal(topic.serviceCount, 0);
      assert.equal(topic.origin, "automation");
      assert.deepEqual(topic.sessionRefs, []);
      const admission = new AsyncWorkScope();
      try {
        await ok(
          await admission.run(() =>
            invoke("owner", `/automations/${automation.id}/run`, { method: "POST" }),
          ),
          202,
        );
        await admission.drain();
      } finally {
        dispatchManualTools.resolve();
      }
      await manualCheck.promise;
    }
  }
  const topics = await ok(await invoke("owner", "/research/topics"));
  assert.deepEqual(
    topics.topics.map((topic: { lane: string; title: string }) => [topic.lane, topic.title]),
    [["member", "member source evidence"]],
  );
  assert.deepEqual(await ok(await invoke("recipient", "/research/topics")), { topics: [] });
  assert.notEqual(id("owner"), id("recipient"));
  assert.ok(isolatedRunId);
  assert.ok(staleMethodRunId);
  const telemetry = new DatabaseSync(path.join(fixture.stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const methodSkip = telemetry
      .prepare(
        `SELECT reason FROM events
         WHERE trace_id = ? AND type = 'automation.lifecycle'
           AND json_extract(facts_json, '$.outcome') = 'complete'`,
      )
      .get(staleMethodRunId);
    assert.equal(methodSkip?.reason, "how_to_check_revision_changed");
    const records = telemetry
      .prepare(
        `SELECT *, COALESCE(json_extract(facts_json, '$.request_id'),
                            json_extract(facts_json, '$.tool')) AS evidence
         FROM events WHERE trace_id = ? AND type IN ('model.request', 'tool.call') ORDER BY type`,
      )
      .all(isolatedRunId);
    assert.deepEqual(
      records.map(({ type, evidence }) => [type, evidence]),
      [
        ["model.request", isolatedModelRequestId],
        ["tool.call", "automation_state"],
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(records),
      /synthetic private operation|Synthetic reply for the automation/u,
    );
  } finally {
    telemetry.close();
  }
});

function measureNativeTurnBroker(
  t: TestContext,
  label: string,
  canonical: { requests: string[]; readonly completedRequests: number },
  shutdown: () => Promise<void>,
  limit = 500,
) {
  const beforeRequests = canonical.requests.length;
  const beforeCompleted = canonical.completedRequests;
  const startedAt = performance.now();
  const classes = new Map<string, number>();
  let requests = 0;
  let failure: Error | undefined;
  let closing: Promise<void> | undefined;
  const report = () =>
    console.info(
      "Native turn broker attribution:",
      JSON.stringify({
        label,
        elapsedMs: Math.round(performance.now() - startedAt),
        writerBrokerRequests: requests,
        topRequestClasses: [...classes]
          .toSorted((left, right) => right[1] - left[1])
          .slice(0, 8)
          .map(([requestClass, count]) => ({ requestClass, count })),
        modelRequests: canonical.requests.length - beforeRequests,
        completedModelRequests: canonical.completedRequests - beforeCompleted,
        limitExceeded: failure !== undefined,
        synthetic: true,
      }),
    );
  const unsubscribe = onInternalDiagnosticEvent(
    (event) => {
      if (
        event.type !== "worker.request" ||
        event.kind !== "sqlite_writer" ||
        event.phase !== "completed"
      ) {
        return;
      }
      requests += 1;
      const name =
        classes.has(event.requestClass) || classes.size < 31 ? event.requestClass : "other";
      classes.set(name, (classes.get(name) ?? 0) + 1);
      if (requests > limit && !failure) {
        failure = new Error(`${label} exceeded ${limit} SQLite writer-broker requests.`);
        unsubscribe();
        report();
        closing = shutdown();
        void closing.catch((error: unknown) => {
          console.error("Native attribution shutdown failed:", error);
        });
      }
    },
    { include: ["worker.request"] },
  );
  t.after(unsubscribe);
  return {
    report,
    finish() {
      unsubscribe();
      report();
    },
    async assertWithinBudget() {
      if (closing) {
        await closing;
        console.info("Native attribution application shutdown completed:", label);
      }
      if (failure) {
        throw failure;
      }
    },
  };
}

void test("a native multi-round chat keeps writer-broker traffic bounded", async (t) => {
  const fixture = await createSharingFixture(t);
  const { call, ok, id, stateDir, useCanonicalTurns } = fixture;
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    const results = body.messages.filter((row) => isRecord(row) && row.role === "tool");
    const last = results.at(-1);
    if (isRecord(last)) {
      assert.ok(typeof last.content === "string");
      const result: unknown = JSON.parse(last.content);
      assert.ok(isRecord(result) && Array.isArray(result.messages));
    }
    if (results.length === 5) {
      respond({ content: "Synthetic report complete." }, true);
      return;
    }
    respond(
      {
        tool_calls: [
          {
            index: 0,
            id: `synthetic-repeated-history-${results.length}`,
            type: "function",
            function: {
              name: "sessions_history",
              arguments: JSON.stringify({ sessionKey: chat.id }),
            },
          },
        ],
      },
      false,
    );
  });
  useCanonicalTurns(canonical.turns);
  await connectSyntheticCopilot(stateDir, id("owner"));
  const budget = measureNativeTurnBroker(
    t,
    "native-chat-multi-round",
    canonical,
    () => fixture.app.shutdown(),
    105,
  );
  const response = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: {
      provider: "sparky",
      model: "synthetic",
      requestId: randomUUID(),
      text: "Read the chat history.",
    },
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  budget.finish();
  await budget.assertWithinBudget();
  assert.match(stream, /"type":"done"/u, canonical.errors.join("\n"));
  assert.equal(canonical.completedRequests, 6);
});

void test("owner-test /me does not reconcile Research", async (t) => {
  const admitted = new Set<string>();
  let starting = true;
  const { app, call, id, ok } = await createSharingFixture(t, undefined, undefined, {
    managedResearchOwnerFactory: () => ({
      async reconcile(profileId) {
        assert.equal(starting, true, "Only startup should reconcile Research in this flow.");
        admitted.add(profileId);
        return {
          automationId: managedResearchId(profileId),
          version: "1",
          enabled: true,
          managed: "research",
        };
      },
    }),
  });
  await app.startAutomations(() => {});
  starting = false;
  const storageProfileId = id("development");
  const me = await ok(
    await call("admin", "/me", {
      headers: { "x-test-login": "owner-test", "x-grogu-profile": storageProfileId },
    }),
  );
  assert.equal(me.user.id, storageProfileId);
  assert.ok(admitted.has(storageProfileId), "Startup must admit the isolated storage profile.");
});

void test("owner-test Research tools, reads, and Close use the selected storage profile", async (t) => {
  const factory = memberResearchFactory();
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      if (turn.input.text === "test-topic") {
        await assert.rejects(
          tool.execute("lookup-owner-topic", { action: "lookup", id: "owner-topic" }),
          /Unknown research topic/u,
        );
      }
      await tool.execute("add-topic", {
        action: "add",
        id: turn.input.text,
        title: "Synthetic Research topic",
      });
    },
    undefined,
    { withMemoryReview: true },
  );
  const { app, call, id, ok } = fixture;
  const isolated = { "x-test-login": "owner-test", "x-grogu-profile": id("development") };
  const ownerStorage = {
    ...isolated,
    "x-grogu-profile": id("admin"),
    "x-grogu-owner-storage": "owner",
  };
  let ownerChatId: string | undefined;
  for (const [headers, topic] of [
    [ownerStorage, "owner-topic"],
    [isolated, "test-topic"],
  ] as const) {
    const { chat } = await ok(await call("admin", "/chats", { method: "POST", headers, body: {} }));
    if (headers === ownerStorage) {
      ownerChatId = chat.id;
    }
    const response = await call("admin", `/chats/${chat.id}/turns`, {
      method: "POST",
      headers,
      body: { text: topic, provider: "sparky", model: "synthetic" },
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"type":"done"/u);
  }
  await app.startAutomations(() => {});

  const base = "/research/topics";
  const list = async (headers: Record<string, string>) =>
    (await ok(await call("admin", base, { headers }))).topics.map(
      (topic: { id: string }) => topic.id,
    );
  const detail = (topic: string, headers: Record<string, string>) =>
    call("admin", `${base}/${topic}?lane=member`, { headers });

  assert.deepEqual(await list(ownerStorage), ["owner-topic"]);
  assert.equal((await ok(await detail("owner-topic", ownerStorage))).topic.id, "owner-topic");
  await ok(await detail("test-topic", ownerStorage), 404);
  assert.deepEqual(await list(isolated), ["test-topic"]);
  const { topic } = await ok(await detail("test-topic", isolated));
  assert.equal(topic.id, "test-topic");
  await ok(await detail("owner-topic", isolated), 404);

  const closed = await ok(
    await call("admin", `${base}/test-topic/close`, {
      method: "POST",
      headers: isolated,
      body: {
        requestId: "close-test-topic",
        expectedRevision: topic.revision,
        lane: "member",
        confirm: true,
      },
    }),
  );
  assert.equal(closed.outcome.topicId, "test-topic");
  await ok(await detail("test-topic", isolated), 404);
  assert.deepEqual(await list(isolated), []);
  assert.deepEqual(await list(ownerStorage), ["owner-topic"]);
  assert.ok(ownerChatId);
  await assertOwnerTestPrivateData(t, fixture, ownerStorage, isolated, ownerChatId);
});

void test("scheduled Personal Connections keeps its notification decision and stages only a useful alert", async (t) => {
  let notify = false;
  const pending: unknown[] = [];
  const prompts: string[] = [];
  const unboundPostCounts: unknown[] = [];
  const info = console.info;
  t.mock.method(console, "info", (label: unknown, ...args: unknown[]) => {
    if (label === "[protected-turn-timing]" && typeof args[0] === "string") {
      const timing: unknown = JSON.parse(args[0]);
      if (isRecord(timing) && "automationUnboundMainPostsAfterTopicUpdate" in timing) {
        unboundPostCounts.push(timing.automationUnboundMainPostsAfterTopicUpdate);
      }
    }
    info(label, ...args);
  });
  const factory = memberResearchFactory();
  // A record admitted before an objective change keeps its saved copy; runs must use the host's.
  const { draft } = managedPersonalConnectionsDefinition;
  const current = { instructions: draft.instructions, whenToNotify: draft.whenToNotify };
  Object.assign(draft, { instructions: "Stale saved objective.", whenToNotify: "Stale intent." });
  t.after(() => Object.assign(draft, current));
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      prompts.push(turn.input.text);
      pending.push(turn.pendingAutomationReply?.());
      const controls = automationRunTools(turn, turn.assertCurrent);
      assert.ok(controls);
      const decision = createNotificationDecisionTool({
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { [AUTOMATIONS_CHAT_PLUGIN_ID]: controls.bindings },
      });
      assert.ok(decision);
      const result = await decision.execute("personal-connections-decision", { notify });
      pending.push(turn.pendingAutomationReply?.());
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      const topic = (
        await tool.execute(
          "fixture-topic",
          notify
            ? { action: "lookup", id: "fixture-booking" }
            : { action: "add", id: "fixture-booking", title: "Fixture booking" },
        )
      ).details;
      assert.ok(
        isRecord(topic) && typeof topic.id === "string" && typeof topic.revision === "number",
      );
      const connectors = turn.nativeConnectors;
      assert.ok(connectors);
      const readSource = async (topicId?: string, limit = 1) => {
        const read = await connectors.read("search_messages", {
          day: "today",
          limit,
          ...(topicId && { topicIds: [topicId] }),
        });
        assert.equal(read.status, "ok");
        return read.text;
      };
      if (notify) {
        assert.equal(topic.checkedBy, "Research");
        assert.equal(Object.hasOwn(topic, "automationId"), false);
        assert.equal(Object.hasOwn(topic, "checkerId"), false);
        assert.match(
          JSON.stringify(result.details),
          /sessions_send.*sessionKey.*main.*before writing/u,
        );
        const post = turn.sessionAccess.postResult;
        assert.ok(post);
        const postInput = {
          reference: "main",
          message:
            "[[GROGU_NOTIFICATION]]\nA verified fixture booking needs approval by Friday.\n[[/GROGU_NOTIFICATION]]",
          operationId: "personal-connections-finding",
          assertCurrent: turn.assertCurrent,
        };
        const topicPost = { ...postInput, topicId: topic.id };
        const sourceRequired = (error: unknown) =>
          error instanceof ProtectedError && error.code === "post_connector_source_required";
        assert.deepEqual(
          await connectors.read("search_messages", {
            day: "today",
            limit: 1,
            topicIds: ["unknown-fixture-booking"],
          }),
          {
            status: "unavailable",
            message: "Use research_topics lookup for a current ID to pass in topicIds.",
            connectorReadStage: "invalid-request",
            messagesReadFailure: "invalid-arguments",
          },
        );
        // The previous run's successful read cannot authorize this run's post.
        await assert.rejects(post(topicPost), sourceRequired);
        const unbound = await readSource();
        await assert.rejects(post(topicPost), sourceRequired);
        const other = (
          await tool.execute("other-topic", {
            action: "add",
            id: "another-fixture-booking",
            title: "Another fixture booking",
          })
        ).details;
        assert.ok(isRecord(other) && typeof other.id === "string");
        await readSource(other.id);
        await assert.rejects(post(topicPost), sourceRequired);
        await readSource(topic.id, 2);
        await assert.rejects(post(topicPost), sourceRequired);
        assert.equal(await readSource(topic.id), unbound);
        const edit = async (title: string, expectedRevision: number) => {
          await tool.execute("edit-after-exact-read", {
            action: "update",
            updates: [{ id: topic.id, expectedRevision, changes: { title } }],
          });
          const edited = (
            await tool.execute("read-edited-topic", { action: "lookup", id: topic.id })
          ).details;
          assert.ok(isRecord(edited) && typeof edited.revision === "number");
          assert.equal(edited.title, title);
          assert.ok(edited.revision > expectedRevision);
          return edited.revision;
        };
        const revision = await edit("Verified fixture booking", topic.revision);
        assert.equal(turn.pendingAutomationReply?.(), "post");
        const receipt = await post(topicPost);
        assert.equal(receipt.status, "staged");
        await edit("Verified fixture booking for Friday", revision);
        assert.deepEqual(await post(topicPost), receipt);
        await post({
          ...postInput,
          operationId: "personal-connections-unbound",
          message:
            "[[GROGU_NOTIFICATION]]\nA separate fixture update needs review.\n[[/GROGU_NOTIFICATION]]",
        });
        pending.push(turn.pendingAutomationReply?.());
      } else {
        assert.deepEqual(result.details, { status: "decided", notify: false });
        await readSource(topic.id);
      }
    },
    undefined,
    {
      assertStorageHostCurrent() {},
      localPersonalConnections: true,
      maxFileBytes: 64_000,
    },
  );
  const { call, id, ok } = fixture;
  const revoked = new AbortController();
  t.after(() => revoked.abort());
  await fixture.restart({
    startAutomations: false,
    syntheticForegroundRecentMessages: {
      id: "fixture-messages",
      profileId: id("admin"),
      revoked: revoked.signal,
      client: {
        async callTool({ arguments: args }) {
          assert.ok(args && (args.limit === 1 || args.limit === 2));
          assert.deepEqual(args, { day: "today", limit: args.limit });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  source: "live_chat_db",
                  newest_source_ts: 1_790_000_000,
                  since: "2026-09-21T00:00:00Z",
                  until: "2026-09-22T00:00:00Z",
                  limit: args.limit,
                  next_cursor: null,
                  messages: [
                    {
                      message_id: 5830471,
                      chat_id: 9,
                      ts: 1_790_000_000,
                      is_from_me: false,
                      handle: "fixture@example.invalid",
                      has_attachment: false,
                      text: "Synthetic evidence for the fixture booking.",
                    },
                    ...(args.limit === 2
                      ? [
                          {
                            message_id: 5830472,
                            chat_id: 9,
                            ts: 1_789_999_000,
                            is_from_me: false,
                            handle: "fixture@example.invalid",
                            has_attachment: false,
                            text: "Another synthetic message.",
                          },
                        ]
                      : []),
                  ],
                }),
              },
            ],
          };
        },
      },
    },
  });
  const { app } = fixture;
  const automationId = managedPersonalConnectionsId(id("admin"));
  const schedule = GatewayScheduler.prototype.schedule;
  let scheduled: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automationId}`) {
        return schedule.call(this, input);
      }
      scheduled = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.initializeStorageMeasurement();
  await app.startAutomations(() => {});
  const { chatId } = await ok(await call("admin", "/conversations/main"));
  for (notify of [false, true]) {
    assert.ok(scheduled && "atMs" in scheduled);
    await scheduled.run();
  }
  assert.deepEqual(pending, ["decide", undefined, "decide", "post", undefined]);
  assert.equal(prompts.length, 2);
  assert.deepEqual(unboundPostCounts, [1]);
  const batchInstruction = /Process each connector page before reading the next/gu;
  assert.equal([...current.instructions.matchAll(batchInstruction)].length, 1);
  for (const prompt of prompts) {
    assert.ok(prompt.includes(current.instructions));
    assert.ok(prompt.includes(`Notification intent: ${current.whenToNotify}`));
    assert.doesNotMatch(prompt, /Stale/u);
    assert.equal([...prompt.matchAll(batchInstruction)].length, 1);
    assert.match(prompt, /one query per email or message/u);
    assert.match(
      prompt,
      /Do not advance a source's progress marker past an item whose lookup did not finish/u,
    );
    assert.match(prompt, /Match the subject and relevant event, location, and dates/u);
    assert.match(
      prompt,
      /confirmation or reminder.*same reservation and dates is proof of booking/u,
    );
    assert.doesNotMatch(prompt, /older than the progress marker|this automation follows/u);
  }
  const history: unknown = await ok(
    await call("admin", `/automations/${automationId}/run-history`),
  );
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.equal(history.runs.length, 2);
  assert.ok(history.runs.every((run) => run.trigger === "scheduled" && run.status === "succeeded"));
  const { chat } = await ok(await call("admin", `/chats/${chatId}`));
  const posts = (chat.messages as ProtectedMessage[]).filter(
    (message) => message.automationAlert?.automationId === automationId,
  );
  assert.deepEqual(
    posts.map(({ automationAlert }) => automationAlert?.runId),
    [history.runs[0]?.id, history.runs[0]?.id],
  );
  const topicPost = posts.find(({ text }) => text.includes("A verified fixture booking"));
  assert.ok(topicPost);
  assert.match(topicPost.text, /Source: 2026-09-21/u);
  assert.doesNotMatch(topicPost.text, /fixture@example|5830471|Synthetic evidence|[a-f0-9]{32}/u);
  assert.ok(
    posts.some(
      ({ text }) => text.includes("A separate fixture update") && !text.includes("Source:"),
    ),
  );
});

void test("Research checks again in one minute without persisting empty checks", async (t) => {
  const { app, call, id, ok, restart, stateDir } = await createSharingFixture(t, async () => {
    assert.fail("An empty Research check must not call a model.");
  });
  const automationId = managedResearchId(id("owner"));
  const schedule = GatewayScheduler.prototype.schedule;
  let now = Date.now();
  let wake: Extract<Parameters<GatewayScheduler["schedule"]>[0], { atMs: number }> | undefined;
  t.mock.method(Date, "now", () => now);
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automationId}` || !("atMs" in input)) {
        return schedule.call(this, input);
      }
      wake = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  assert.ok(wake);
  now = wake.atMs;
  await wake.run();
  assert.equal(wake.atMs, now + 60_000);
  const route = `/automations/${automationId}`;
  assert.equal(
    (await ok(await call("owner", route))).automation.nextCheckAt,
    new Date(wake.atMs).toISOString(),
  );
  now += 30_000;
  await restart();
  assert.ok(wake.atMs <= now, "Restart must not recover a cursor from an empty check.");
  await wake.run();
  assert.equal(wake.atMs, now + 60_000);
  assert.deepEqual((await ok(await call("owner", `${route}/run-history`))).runs, []);
  const last = await readProtectedAutomationLastScheduledAttempt(stateDir, automationId, {
    profileId: id("owner"),
    assertCurrent() {},
    async revalidate() {},
  });
  assert.deepEqual(last, { scheduledAtMs: null, run: null });
});

// Cold fixture/provider preparation needs a separate 90-second allowance.
void test(
  "protected managed Research admits one native record and preserves pause across restart",
  { timeout: 180_000 },
  async (t) => {
    const providerState: { native?: Awaited<ReturnType<typeof canonicalProtectedTurns>> } = {};
    let attribution: ReturnType<typeof measureNativeTurnBroker> | undefined;
    const startedAt = performance.now();
    const phases = new Map<string, string>();
    const pendingAwaits = new Map<number, { lane: string; label: string; atMs: number }>();
    const activeTurns = new Map<string, { lane: string; turn: ProtectedTurn }>();
    let sequence = 0;
    let nativeTurnSequence = 0;
    let emitted = 0;
    const note = (lane: string, label: string, observedIsCurrent?: boolean) => {
      phases.set(lane, label);
      if (emitted++ < 128) {
        console.error(
          "Native Research phase:",
          JSON.stringify({
            lane,
            label,
            atMs: Date.now(),
            elapsedMs: Math.round(performance.now() - startedAt),
            ...(observedIsCurrent === undefined ? {} : { observedIsCurrent }),
          }),
        );
      }
    };
    const awaitPhase = async <T>(lane: string, label: string, run: () => Promise<T>) => {
      const key = ++sequence;
      pendingAwaits.set(key, { lane, label, atMs: Date.now() });
      note(lane, `${label}.start`);
      try {
        return await run();
      } finally {
        pendingAwaits.delete(key);
        note(lane, `${label}.settled`);
      }
    };
    const dump = () => {
      attribution?.report();
      console.error(
        "Native Research state:",
        JSON.stringify({
          atMs: Date.now(),
          elapsedMs: Math.round(performance.now() - startedAt),
          aborted: t.signal.aborted,
          phases: Object.fromEntries(phases),
          pendingAwaits: [...pendingAwaits.values()].slice(0, 24),
          activeResources: process.getActiveResourcesInfo(),
          modelRequests: providerState.native?.requests.length ?? null,
          completedModelRequests: providerState.native?.completedRequests ?? null,
          activeSyntheticTurns: [...activeTurns.values()].map((state) => ({
            lane: state.lane,
            runId: state.turn.runId,
            sessionId: state.turn.id,
            signalAborted: state.turn.signal.aborted,
          })),
          synthetic: true,
        }),
      );
    };
    t.signal.addEventListener("abort", dump, { once: true });
    t.after(() => {
      dump();
      t.signal.removeEventListener("abort", dump);
    });
    const fixedResearchCadence = { schedule: { kind: "every" as const, everyMs: 5_000 } };
    let researchCadence: ManagedResearchCadence = fixedResearchCadence;
    let modelTurns = 0;
    const factory = memberResearchFactory();
    const {
      app,
      stop,
      call,
      ok,
      restart,
      id,
      admitMember,
      stateDir,
      usersRoot,
      encryption,
      chats,
      storageLimits,
      useCanonicalTurns,
      useCanonicalResearchRun,
    } = await awaitPhase("case", "fixture.prepare", () =>
      createSharingFixture(
        t,
        async (turn) => {
          modelTurns += 1;
          assert.equal(turn.completeAutomation, undefined, "Managed Research cannot complete.");
          if (providerState.native) {
            return; // The real dispatcher owns decisions in the native fixture runs.
          }
          const tool = factory.create({
            sessionKey: turn.target.sessionKey,
            sessionId: turn.id,
            assertInvocationCurrent: turn.assertCurrent,
            toolRuntimeBindings: { "research-topics": turn.researchTopics },
          });
          assert.ok(
            tool && !Array.isArray(tool),
            "Managed Research requires its admitted lane tool.",
          );
          if (turn.input.text === "Admit a ready topic.") {
            await tool.execute("scheduled-intake", {
              action: "add",
              id: "scheduled-ready",
              title: "A synthetic ready question",
            });
          } else {
            const due = (await tool.execute("scheduled-due", { action: "due", limit: 1 })).details;
            assert.ok(isRecord(due) && Array.isArray(due.topics));
            assert.equal(due.topics[0]?.id, "scheduled-ready");
          }
          turn.decideNotification?.(false);
        },
        "outsider",
        {
          assertStorageHostCurrent() {},
          maxChatsPerUser: 1,
          maxFileBytes: 64_000,
          managedResearchOwnerFactory: (input) =>
            createManagedResearchOwner(input, researchCadence),
          localPersonalConnections: true,
        },
      ),
    );
    const invoke = (
      route: string,
      init: { method?: string; body?: object; headers?: Record<string, string> } = {},
    ) => call("owner", route, init);
    await app.initializeStorageMeasurement();
    await app.startAutomations(() => {});
    await ok(await invoke("/conversations/main"));
    const setEnabled = async (
      member: "owner" | "recipient" | "admin" | "second" | "outsider",
      enabled: boolean,
    ) => {
      const state = await ok(await call(member, "/research", {}));
      if (state.enabled !== enabled) {
        await ok(
          await call(member, `/automations/${state.automationId}`, {
            method: "PATCH",
            headers: { "if-match": state.version },
            body: { enabled },
          }),
        );
      }
    };
    for (const member of ["owner", "recipient", "admin"] as const) {
      const saved = await ok(
        await call(member, `/automations/${managedResearchId(id(member))}`, {}),
      );
      assert.equal(saved.automation.name, "Research");
      assert.equal(saved.automation.enabled, true);
    }
    const development = await call(
      "development",
      `/automations/${managedResearchId(id("development"))}`,
      {},
    );
    assert.equal((await ok(development)).automation.name, "Research");
    for (const member of ["recipient", "admin", "second"] as const) {
      await setEnabled(member, false);
    }
    await admitMember("outsider");
    const admitted = await ok(await call("outsider", "/research", {}));
    const newcomer = await ok(await call("outsider", `/automations/${admitted.automationId}`, {}));
    assert.equal(newcomer.automation.name, "Research");
    assert.equal(newcomer.automation.enabled, true);
    await setEnabled("outsider", false);
    const catalog = await ok(await invoke("/automations/catalog"));
    const forged = await invoke("/automations/start", {
      method: "POST",
      body: {
        requestId: managedResearchRequestId,
        start: true,
        draft: {
          name: "Forged Research",
          instructions: "Replace the system objective.",
          whenToNotify: "Always",
          agentId: catalog.defaultAgentId,
          model: { provider: "sparky", id: "synthetic" },
          schedule: { kind: "every", everyMs: 3_600_000 },
        },
      },
    });
    assert.equal(forged.status, 409, await forged.clone().text());
    const research = await ok(await invoke("/research"));
    assert.ok(Value.Check(ProtectedResearchStateSchema, research));
    assert.equal(research.enabled, true);
    assert.deepEqual(await ok(await invoke("/research")), research);
    const saved = await ok(await invoke(`/automations/${research.automationId}`));
    assert.equal(saved.automation.name, "Research");
    assert.deepEqual(saved.automation.model, { provider: "sparky", id: "synthetic" });
    assert.equal(saved.automation.thinking, "medium");
    assert.equal(saved.automation.contextAccess, "member");
    assert.deepEqual(
      (await ok(await invoke("/automations"))).automations.map(
        (automation: { id: string; managed?: true }) => [automation.id, automation.managed],
      ),
      [[research.automationId, true]],
    );
    // Only the host owner, whose personal connections this host serves, gets Personal Connections.
    const ownerAutomations = (await ok(await call("admin", "/automations", {}))).automations as {
      id: string;
      name: string;
      managed?: true;
      contextAccess?: string;
    }[];
    const connections = ownerAutomations.find(
      ({ id: automationId }) => automationId === managedPersonalConnectionsId(id("admin")),
    );
    assert.deepEqual(
      [connections?.name, connections?.managed, connections?.contextAccess],
      ["Personal Connections", true, "member"],
    );
    for (const [route, method, body] of [
      [`/automations/${connections!.id}`, "DELETE", undefined],
      [`/automations/${connections!.id}`, "PATCH", { instructions: "Replace the objective." }],
    ] as const) {
      const denied = await call("admin", route, {
        method,
        ...(body ? { body } : {}),
        headers: { "if-match": "1" },
      });
      assert.equal(denied.status, 409, await denied.clone().text());
    }
    const connectionsVersion = (
      await ok(await call("admin", `/automations/${connections!.id}`, {}))
    ).automation.version;
    const connectionsModel = { model: { provider: "sparky", id: "synthetic" }, thinking: null };
    const chosen = await ok(
      await call("admin", `/automations/${connections!.id}`, {
        method: "PATCH",
        headers: { "if-match": connectionsVersion },
        body: connectionsModel,
      }),
    );
    for (const [route, method, body] of [
      [`/automations/${research.automationId}`, "DELETE", undefined],
      [`/automations/${research.automationId}/publish`, "POST", {}],
      [
        `/automations/${research.automationId}`,
        "PATCH",
        { instructions: "Replace the objective." },
      ],
    ] as const) {
      const denied = await invoke(route, {
        method,
        ...(body ? { body } : {}),
        headers: { "if-match": research.version },
      });
      assert.equal(denied.status, 409, await denied.clone().text());
    }
    const paused = await ok(
      await invoke(`/automations/${research.automationId}`, {
        method: "PATCH",
        headers: { "if-match": research.version },
        body: { enabled: false },
      }),
    );
    const pausedState = await ok(await invoke("/research"));
    assert.equal(pausedState.enabled, false);
    assert.equal(pausedState.version, paused.automation.version);
    researchCadence = {
      schedule: { kind: "every", everyMs: 120_000 },
      pacing: { minMs: 60_000, maxMs: 1_200_000 },
    };
    await restart();
    // Reconciliation moves a stored host-owned cadence once and keeps the member's pause and model.
    const upgraded = await ok(await invoke("/research"));
    assert.deepEqual(upgraded, {
      ...pausedState,
      version: String(Number(pausedState.version) + 1),
    });
    assert.deepEqual(await ok(await invoke("/research")), upgraded);
    const paced = await ok(await call("owner", `/automations/${research.automationId}`, {}));
    assert.deepEqual(
      [paced.automation.schedule, paced.automation.pacing, paced.automation.model],
      [researchCadence.schedule, researchCadence.pacing, { provider: "sparky", id: "synthetic" }],
    );
    assert.equal(paced.automation.enabled, false);
    const reprovisioned = await ok(await call("admin", `/automations/${connections!.id}`, {}));
    assert.notEqual(chosen.automation.thinking, "medium", "The choice differs from the default.");
    assert.deepEqual(
      [reprovisioned.automation.model, reprovisioned.automation.thinking],
      [connectionsModel.model, chosen.automation.thinking],
    );
    researchCadence = fixedResearchCadence;
    await restart();
    const fixedState = await ok(await invoke("/research"));
    assert.deepEqual(fixedState, {
      ...pausedState,
      version: String(Number(upgraded.version) + 1),
    });
    const resumed = await ok(
      await invoke(`/automations/${research.automationId}`, {
        method: "PATCH",
        headers: { "if-match": fixedState.version },
        body: { enabled: true },
      }),
    );
    assert.deepEqual(await ok(await invoke("/research")), {
      ...fixedState,
      version: resumed.automation.version,
      enabled: true,
    });
    assert.equal(modelTurns, 0);
    let pass = createDeferredCore<void>();
    let measurePass: (() => ReturnType<typeof measureNativeTurnBroker>) | undefined;
    const schedule = GatewayScheduler.prototype.schedule;
    let nextResearchCheck: ReturnType<GatewayScheduler["schedule"]> | undefined;
    t.mock.method(
      GatewayScheduler.prototype,
      "schedule",
      function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
        if (input.id !== `protected-automation:${research.automationId}`) {
          return schedule.call(this, input);
        }
        const observed = pass;
        nextResearchCheck = schedule.call(this, {
          ...input,
          run: async () => {
            note("scheduler", "callback.start", observed === pass);
            const measurement = measurePass?.();
            measurePass = undefined;
            try {
              return await input.run();
            } finally {
              measurement?.finish();
              // The completed callback has rearmed its next fixture check.
              nextResearchCheck?.cancel();
              observed.resolve();
              note("scheduler", "callback.settled");
            }
          },
        });
        return nextResearchCheck;
      },
    );
    await restart();
    await pass.promise;
    assert.equal(modelTurns, 0, "An empty due queue must not call a model.");
    const emptyRuns = await ok(await invoke(`/automations/${research.automationId}/run-history`));
    assert.deepEqual(emptyRuns.runs, [], "An empty pass must not fabricate a completed run.");
    await setEnabled("owner", false);
    await connectSyntheticCopilot(stateDir, id("owner"));

    const { chat: intake } = await ok(await invoke("/chats", { method: "POST", body: {} }));
    const ordinary = await invoke(`/chats/${intake.id}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text: "Admit a ready topic." },
    });
    assert.equal(ordinary.status, 200, await ordinary.clone().text());
    const ordinaryStream = await ordinary.text();
    assert.equal(ordinaryStream.includes('"type":"error"'), false, ordinaryStream);
    const admission = createStorageAdmission({
      ...protectedStorageMeasurement({
        stateDir,
        usersRoot,
        encryption,
        chats,
        maxFileBytes: 4096,
      }),
      limits: storageLimits,
    });
    const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
    const createResearchStorage = () =>
      createProtectedResearchStorage({
        stateDir,
        assertCurrent() {},
        admit: (grant, operation) =>
          admission(grant.profileId, grant.assertCurrent, operation, storageLimits.userBytes),
        retireStoredData: (entries) =>
          admission.retiredStoredData(entries.map((removed) => ({ removed }))),
        enrollPublication: recovery.enrollPublication,
        retainUncertainCommit: recovery.retainUncertainRemovalCommit,
      });
    const storage = createResearchStorage();
    const topicAuthority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
    try {
      await storage.mutate(topicAuthority, "isolated", (assertCurrent, mutation) =>
        storage.ledger(topicAuthority, "isolated").run(
          (scope) =>
            scope.execute({
              type: "request",
              input: {
                request: parseRequest({
                  action: "add",
                  id: "scheduled-ready",
                  title: "A synthetic isolated question",
                }),
                now: Date.now(),
              },
            }),
          assertCurrent,
          true,
          mutation,
        ),
      );
    } finally {
      await storage.close();
    }
    // The out-of-band topic seed precedes listener admission of its storage ledger.
    await restart();
    const previousState = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    t.after(() => {
      if (previousState === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = previousState;
      }
    });
    const canonical = await awaitPhase("case", "canonical.prepare", () =>
      canonicalProtectedTurns(t, stateDir, "active", undefined, true),
    );
    providerState.native = canonical;
    useCanonicalResearchRun(async (turn) => {
      const lane = `${turn.automationContextAccess ?? "member"}:${++nativeTurnSequence}`;
      activeTurns.set(turn.runId, { lane, turn });
      const mark = turn.markStep;
      t.mock.method(turn, "markStep", (step: Parameters<ProtectedTurn["markStep"]>[0]) => {
        note(lane, step);
        mark(step);
      });
      try {
        await awaitPhase(lane, "canonical.run", () => canonical.turns.run(turn));
      } catch (error) {
        canonical.errors.push(error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        activeTurns.delete(turn.runId);
      }
    });
    const beforeReadyPass = modelTurns;
    measurePass = () =>
      (attribution = measureNativeTurnBroker(t, "research-first", canonical, stop));
    pass = createDeferredCore<void>();
    await setEnabled("owner", true);
    await awaitPhase("case", "research.first", () => pass.promise);
    assert.ok(attribution);
    await attribution.assertWithinBudget();
    await setEnabled("owner", false);
    assert.equal(
      modelTurns,
      beforeReadyPass + 1,
      "Research admits exactly one member run per wake.",
    );
    const readyRuns = await ok(await invoke(`/automations/${research.automationId}/run-history`));
    assert.equal(readyRuns.runs.length, 1);
    assert.deepEqual(canonical.errors, []);
    assert.equal(
      readyRuns.runs[0].status,
      "succeeded",
      JSON.stringify({ run: readyRuns.runs[0], providerRequests: canonical.requests.length }),
    );
    assert.equal(canonical.requests.length, 3);
    const firstModelRequest: unknown = JSON.parse(canonical.requests[0]!);
    assert.ok(isRecord(firstModelRequest) && Array.isArray(firstModelRequest.tools));
    const sendTool = firstModelRequest.tools.find(
      (tool) => isRecord(tool) && isRecord(tool.function) && tool.function.name === "sessions_send",
    );
    assert.ok(isRecord(sendTool) && isRecord(sendTool.function));
    const parameters = sendTool.function.parameters;
    assert.ok(isRecord(parameters) && isRecord(parameters.properties));
    assert.ok(isRecord(parameters.properties.suggestScheduledCheck));
    assert.deepEqual(canonical.topicTitles, ["A synthetic ready question"]);
    assert.ok(
      readyRuns.runs.every((run: { resultId: unknown }) => typeof run.resultId === "string"),
    );
    await waitForTelemetry(stateDir, readyRuns.runs[0].id);
    {
      using telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
        readOnly: true,
      });
      const observed = telemetry
        .prepare(
          `SELECT json_extract(facts_json, '$.tool') AS tool,
                  json_extract(facts_json, '$.notification_notify') AS notify
           FROM events WHERE trace_id = ? AND type = 'tool.call'
             AND json_type(facts_json, '$.notification_notify') IS NOT NULL`,
        )
        .all(readyRuns.runs[0].id);
      assert.deepEqual(
        observed.map(({ tool, notify }) => [tool, notify]),
        [["notification_decision", 1]],
      );
    }
    const completedPasses = modelTurns;
    measurePass = () =>
      (attribution = measureNativeTurnBroker(t, "research-fresh", canonical, stop));
    pass = createDeferredCore<void>();
    await setEnabled("owner", true);
    await awaitPhase("case", "research.fresh", () => pass.promise);
    await attribution.assertWithinBudget();
    await setEnabled("owner", false);
    assert.equal(modelTurns, completedPasses + 1);
    assert.deepEqual(canonical.errors, []);
    assert.equal(canonical.requests.length, 6);
    const firstRequestOfSecondRun: unknown = JSON.parse(canonical.requests[3]!);
    assert.ok(isRecord(firstRequestOfSecondRun) && Array.isArray(firstRequestOfSecondRun.messages));
    assert.deepEqual(
      firstRequestOfSecondRun.messages
        .filter((message) => isRecord(message) && message.role !== "system")
        .map((message) => message.role),
      ["user"],
      "The second run's first provider request contains only its new user message.",
    );
    assert.deepEqual(canonical.topicTitles.toSorted(), [
      "A synthetic ready question",
      "A synthetic ready question",
    ]);
    const repeatedRuns = await ok(
      await invoke(`/automations/${research.automationId}/run-history`),
    );
    assert.equal(repeatedRuns.runs.length, 2);
    assert.ok(repeatedRuns.runs[0].runChatId);
    assert.equal(repeatedRuns.runs[1].runChatId, readyRuns.runs[0].runChatId);
    assert.notEqual(repeatedRuns.runs[0].runChatId, repeatedRuns.runs[1].runChatId);
    assert.equal(
      repeatedRuns.runs.every((run: { status: string }) => run.status === "succeeded"),
      true,
    );
    assert.equal(canonical.stagedOperations.length, 2);
    const pending = createResearchStorage();
    const survivorId = "scheduled-survivor";
    let offeredPost: ProtectedMessage | undefined;
    try {
      const main = (await chats.list(topicAuthority)).find((chat) => chat.main);
      assert.ok(main, "Managed staging must resolve the member's actual native Main.");
      const mainEntry = await chats.readEntry(topicAuthority, main.id);
      const seenRuns = new Set<string>();
      const seenOperations = new Set<string>();
      for (const lane of ["member", "isolated"] as const) {
        const page = await pending.ledger(topicAuthority, lane).run(
          (scope) =>
            scope.execute({
              type: "memberPublications",
              input: { limit: 10, includeConfirmed: true },
            }),
          topicAuthority.assertCurrent,
          false,
        );
        assert.equal(page.operations.length, lane === "member" ? 2 : 0);
        for (const publication of page.operations) {
          const nativeRun = repeatedRuns.runs.find(
            (run: { id: string }) => run.id === publication.runId,
          );
          assert.ok(nativeRun, "Staging must use the actual lifecycle run, not its child turn ID.");
          assert.equal(publication.automationId, research.automationId);
          assert.equal(publication.resultId, nativeRun.resultId);
          assert.equal(publication.sessionId, main.id);
          assert.equal(publication.sessionKey, chats.scope(topicAuthority, main.id).sessionKey);
          assert.equal(publication.destinationLifecycleRevision, mainEntry.lifecycleRevision);
          assert.ok(publication.receiptJson, "The native adapter must confirm actual delivery.");
          const firstOffer = publication.runId === readyRuns.runs[0].id;
          assert.equal(publication.scheduledCheckOffer, firstOffer ? 1 : 0);
          const receipt: unknown = JSON.parse(publication.receiptJson);
          assert.ok(isRecord(receipt));
          assert.equal(receipt.kind, "owner_inbox");
          assert.equal(receipt.sessionKey, publication.sessionKey);
          assert.equal(receipt.sessionId, publication.sessionId);
          // Main alert cards live in the delivery ledger, so read the served Main chat.
          const mainMessages: ProtectedMessage[] = (
            await ok(await call("owner", `/chats/${main.id}`, {}))
          ).chat.messages;
          const cards = mainMessages.filter(
            (message) => message.automationAlert?.runId === publication.runId,
          );
          assert.equal(
            cards.length,
            1,
            "Staged delivery must not add a second generic result card.",
          );
          assert.equal(cards[0]?.id, receipt.messageId);
          assert.equal(
            cards[0]?.text,
            `**From Research: ${cards[0]?.automationAlert?.topicTitle}**\n\nSynthetic queued Research finding.${firstOffer ? "\n\nWant a scheduled check? Reply to review a proposal." : ""}`,
          );
          assert.equal(cards[0]?.automationAlert?.topicId, publication.topicId);
          if (firstOffer) {
            offeredPost = cards[0];
          }
          seenRuns.add(publication.runId);
          seenOperations.add(publication.operationId);
        }
      }
      const historical = await pending
        .ledger(topicAuthority, "isolated")
        .readTopicDetail("scheduled-ready", topicAuthority.assertCurrent);
      assert.equal(historical?.title, "A synthetic isolated question");
      assert.equal(historical?.revision, 1);
      assert.equal(seenRuns.size, 2);
      assert.equal(seenOperations.size, canonical.stagedOperations.length);
      await pending.mutate(topicAuthority, "member", (assertCurrent, mutation) =>
        pending.ledger(topicAuthority, "member").run(
          async (scope) => {
            const sourceId = offeredPost?.automationAlert?.topicId;
            assert.ok(sourceId);
            const { topic } = await scope.execute({ type: "memberTopic", input: { id: sourceId } });
            assert.ok(topic);
            await scope.execute({
              type: "request",
              input: {
                request: parseRequest({ action: "add", id: survivorId, title: "Merged question" }),
                now: Date.now(),
              },
            });
            await scope.execute({
              type: "request",
              input: {
                request: parseRequest({
                  action: "merge",
                  id: survivorId,
                  expectedRevision: 1,
                  sourceId,
                  sourceRevision: topic.revision,
                  changes: { title: "Merged Research question", brief: "Continue the check." },
                }),
                now: Date.now(),
              },
            });
          },
          assertCurrent,
          true,
          mutation,
        ),
      );
    } finally {
      await pending.close();
    }
    const runChat = await ok(await invoke(`/chats/${repeatedRuns.runs[1].runChatId}`));
    assert.ok(
      runChat.chat.messages.some((message: { text: string }) =>
        message.text.includes(priorResearchMarker),
      ),
    );
    assert.ok(offeredPost?.automationAlert?.topicId);
    assert.notEqual(offeredPost.automationAlert.topicId, survivorId);
    useCanonicalTurns({
      models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
      async run(turn) {
        assert.ok(
          turn.replyContextText?.includes(`fields.topicIds: ${JSON.stringify([survivorId])}`),
        );
        assert.equal(turn.replyToPostId, undefined);
        const reply = await admitSyntheticReply(turn);
        const proposal = await turn.automationChat?.proposeCreate({
          draft: {
            name: "Synthetic scheduled check",
            instructions: "Check for a new finding.",
            howToCheck: "Read the synthetic fixture.",
            whenToNotify: "When a new finding appears.",
            model: "synthetic",
            contextAccess: "member",
            schedule: { kind: "every", everyMs: 60_000 },
            topicIds: [survivorId],
          },
        });
        assert.ok(proposal);
        assert.equal(proposal.status, "proposed", JSON.stringify(proposal));
        assert.equal(proposal.writeApplied, false);
        await reply("Review the proposed check.");
      },
    });
    const intakePath = `/chats/${intake.id}`;
    const { chat: currentIntake } = await ok(await invoke(intakePath));
    await ok(
      await invoke(intakePath, {
        method: "DELETE",
        headers: { "if-match": currentIntake.version },
      }),
    );
    const response = await invoke("/first-turns", {
      method: "POST",
      body: {
        provider: "sparky",
        model: "synthetic",
        requestId: randomUUID(),
        text: "Yes, please.",
        replyTo: { postId: offeredPost.id, text: offeredPost.text },
      },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const stream = await response.text();
    assert.match(stream, /"type":"done"/u);
    const proposalEvent = stream
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(({ type }) => type === "automation-proposal");
    assert.deepEqual(proposalEvent?.receipt.topicIds, [survivorId]);
    const automations = await ok(await invoke("/automations"));
    assert.ok(
      !automations.automations.some(
        ({ name }: { name: string }) => name === "Synthetic scheduled check",
      ),
    );
  },
);

void test("Main recovers at the private chat limit without blocking other members' Research scheduling", async (t) => {
  const { app, chats, call, ok, id } = await createSharingFixture(t);
  const owner = { profileId: id("owner"), assertCurrent() {} };
  await ok(await call("owner", "/conversations/main", {}));
  const main = (await chats.list(owner)).find((chat) => chat.main);
  assert.ok(main);
  await chats.delete(owner, main.id, main.version, async () => {});
  for (let index = 0; index < 5; index += 1) {
    await chats.create(owner, `Existing private chat ${index}`);
  }
  await app.startAutomations(() => {});
  const research = await ok(await call("recipient", "/research", {}));
  assert.equal(research.enabled, true);
  const admitted = await ok(await call("recipient", `/automations/${research.automationId}`, {}));
  assert.ok(admitted.automation.nextCheckAt);
  const ownerChats = await chats.list(owner);
  assert.deepEqual(
    ownerChats.filter((chat) => chat.main).map((chat) => chat.id),
    [main.id],
  );
  assert.equal(ownerChats.filter((chat) => !chat.main).length, 5);
  await app.startAutomations(() => {});
  const recovered = await ok(await call("owner", "/research", {}));
  assert.equal(recovered.enabled, true);
  assert.equal((await chats.list(owner)).find((chat) => chat.main)?.id, main.id);
  assert.equal(
    (await ok(await call("recipient", "/research", {}))).automationId,
    research.automationId,
  );
});

void test("protected chat persists a reply before member automation startup", async (t) => {
  const probe = Promise.withResolvers<void>();
  const { app, call, chats, id, ok } = await createSharingFixture(t, undefined, undefined, {
    probeGuestReadiness: () => probe.promise,
  });
  const owner = { profileId: id("owner"), assertCurrent() {} };
  assert.equal(
    (await chats.list(owner)).some((chat) => chat.main),
    false,
  );
  const globalRecovery = Promise.withResolvers<void>();
  const startMembers = Promise.withResolvers<void>();
  const readinessReasons: string[] = [];
  const stderr = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    if (String(args[0]).startsWith('{"event":"protected-readiness-503"')) {
      const { source, reason } = JSON.parse(String(args[0]));
      assert.equal(source, "runtime");
      readinessReasons.push(reason);
      return true;
    }
    return stderr(...args);
  });
  const health = () => app.fetch(new Request("https://alcove.example/healthz"));
  const status = async () =>
    (await app.fetch(new Request("https://alcove.example/api/protected/v1/service-status"))).json();
  assert.equal((await health()).status, 503);
  const scheduler = app.startAutomations(
    () => {},
    undefined,
    undefined,
    () => {
      globalRecovery.resolve();
      return startMembers.promise;
    },
  );
  try {
    await Promise.race([globalRecovery.promise, scheduler]);
    assert.equal((await health()).status, 503);
    assert.deepEqual(await status(), { status: "unavailable" });
    probe.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal((await health()).status, 200);
    assert.deepEqual(readinessReasons, ["listener-not-ready", "probe-pending"]);
    assert.deepEqual(await status(), { status: "ready" });
    await ok(await call("owner", "/me", {}));
    assert.equal(
      (await chats.list(owner)).some((chat) => chat.main),
      false,
      "Legacy sign-in must leave Main creation to the member startup that owns it.",
    );
    const inbox = await call("owner", "/automations/inbox", {});
    assert.equal(inbox.status, 503);
    assert.equal((await inbox.json()).error.code, "scheduler_unavailable");
    const { chat } = await ok(
      await call("recipient", "/chats", {
        method: "POST",
        body: { title: "Startup chat" },
      }),
    );
    const turn = await call("recipient", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text: "Chat before scheduler" },
    });
    assert.equal(turn.status, 200);
    assert.match(await turn.text(), /"type":"done"/u);
    const { chat: saved } = await ok(await call("recipient", `/chats/${chat.id}`));
    assert.deepEqual(
      saved.messages.map((message: ProtectedMessage) => message.text),
      ["Chat before scheduler", "Synthetic reply to Chat before scheduler"],
    );
  } finally {
    probe.resolve();
    startMembers.resolve();
    await scheduler;
  }
  assert.equal((await call("owner", "/automations/inbox", {})).status, 200);
  assert.ok((await chats.list(owner)).find((chat) => chat.main));
});

async function pendingLinkedResearch(t: TestContext, holdMain = false) {
  const busyEntered = createDeferredCore<void>();
  const releaseBusy = createDeferredCore<void>();
  t.signal.addEventListener(
    "abort",
    () => {
      busyEntered.resolve();
      releaseBusy.resolve();
    },
    { once: true },
  );
  const factory = memberResearchFactory();
  const fixture = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Hold this linked destination.") {
        busyEntered.resolve();
        await releaseBusy.promise;
        return;
      }
      if (
        turn.automationContextAccess !== undefined &&
        turn.researchTopics &&
        !turn.researchTopics.producer
      ) {
        return;
      }
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      await tool.execute("completion-intake", {
        action: "add",
        id: "scheduled-ready",
        title: "A synthetic ready question",
        completionRule: "Synthetic evidence answers the recorded question.",
      });
    },
    undefined,
    {
      maxFileBytes: protectedMaxFileBytes,
      ownerCopilotDelegation: { kind: "delegated-copilot", token: "github_pat_syntheticResearch" },
    },
  );
  const {
    app,
    call,
    ok,
    restart,
    stateDir,
    id,
    storageLimits,
    removeMember,
    chats: nativeChats,
    useCanonicalResearchRun,
  } = fixture;
  const invoke = (
    route: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call("owner", route, init);
  await app.startAutomations(() => {});
  const research = await ok(await invoke("/research"));
  const { chatId: mainId } = await ok(await invoke("/conversations/main"));
  const main = { id: mainId };
  const { chat: linked } = await ok(await invoke("/chats", { method: "POST", body: {} }));
  const intake = await invoke(`/chats/${linked.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Answer this synthetic question." },
  });
  assert.equal(intake.status, 200, await intake.clone().text());
  assert.equal((await intake.text()).includes('"type":"error"'), false);
  const canonical = await canonicalProtectedTurns(t, stateDir, "linked", undefined, true);
  useCanonicalResearchRun(canonical.turns.run);
  const pass = createDeferredCore<void>();
  const scheduled = createDeferredCore<void>();
  const schedule = GatewayScheduler.prototype.schedule;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${research.automationId}`) {
        return schedule.call(this, input);
      }
      return schedule.call(this, {
        ...input,
        run: async () => {
          try {
            scheduled.resolve();
            await busyEntered.promise;
            return await input.run();
          } finally {
            pass.resolve();
          }
        },
      });
    },
  );
  const wallNow = Date.now.bind(Date);
  t.mock.method(Date, "now", () => wallNow() + 1_800_001);
  const restarting = restart();
  await scheduled.promise;
  const busy = await invoke(`/chats/${holdMain ? main.id : linked.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Hold this linked destination." },
  });
  try {
    assert.equal(busy.status, 200);
    await busyEntered.promise;
    await restarting;
    await pass.promise;
    assert.deepEqual(canonical.errors, []);
    assert.equal(canonical.requests.length, 4);
    assert.equal((await ok(await invoke("/research/outcomes"))).outcomes.length, 1);
    assert.deepEqual((await ok(await invoke("/research/topics"))).topics, []);
    const partialMain = (await ok(await invoke(`/chats/${main.id}`))).chat.messages;
    assert.equal(
      partialMain.filter(
        (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
      ).length,
      holdMain ? 0 : 1,
      "Only the busy destination defers its Research message.",
    );
  } finally {
    busyEntered.resolve();
    releaseBusy.resolve();
  }
  assert.equal((await busy.text()).includes('"type":"error"'), false);
  return {
    invoke,
    call,
    ok,
    restart,
    canonical,
    stateDir,
    id,
    main,
    linked,
    research,
    storageLimits,
    nativeChats,
    removeMember,
  };
}

void test("shared downloads and multi-chat exports hold their targets until the HTTP response settles", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "gde-"));
  t.after(() => rm(directory, { recursive: true }));
  const socketPath = path.join(directory, "entry.sock");
  const register = createProtectedProxyDisclosureRegistrar(socketPath);
  const listingEntered = createDeferredCore<void>();
  const claimingEntered = createDeferredCore<void>();
  const releaseRegistration = createDeferredCore<void>();
  t.after(() => releaseRegistration.resolve());
  const { app, call, ok, id } = await createSharingFixture(t, undefined, undefined, {
    maxFileBytes: null,
    proxyDisclosures: (request) => {
      if (!request.headers.has("x-test-hold-registration")) {
        return register(request);
      }
      const entered = new URL(request.url).pathname.endsWith("/claim")
        ? claimingEntered
        : listingEntered;
      return async (target) => {
        assert.deepEqual(target, { ownerProfileId: id("owner"), chatId: first.id });
        entered.resolve();
        await releaseRegistration.promise;
      };
    },
  });
  const { chat: first } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const { chat: second } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const { artifact } = await ok(
    await call("owner", `/chats/${first.id}/files`, {
      method: "POST",
      body: { action: "create", filename: "sample.txt", encoding: "utf8", content: "sample" },
    }),
  );
  const { share } = await ok(await call("owner", `/chats/${first.id}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const { chats: visible } = await ok(await call("owner", "/chats", {}));
  const exportTargets: string[] = visible.map((chat: { id: string }) => chat.id);
  const ownerProfileId = id("owner");
  const active = (chatId: string, owner = ownerProfileId) =>
    app.chatDisclosures.hasActive({ ownerProfileId: owner, chatId });
  const exportReady = createDeferredCore<void>();
  const releaseExport = createDeferredCore<void>();
  const exportSettled = createDeferredCore<void>();
  const firstDownloadSettled = createDeferredCore<void>();
  const secondDownloadSettled = createDeferredCore<void>();
  const errorSettled = createDeferredCore<void>();
  const downloadSettled = createDeferredCore<void>();
  const server = createProtectedServer("https://alcove.example", async (request, onSettled) => {
    const response = await app.fetch(request, onSettled);
    if (new URL(request.url).pathname.endsWith("/export")) {
      onSettled(() => exportSettled.resolve());
      exportReady.resolve();
      await releaseExport.promise;
    } else if (request.headers.has("if-match")) {
      onSettled(() => errorSettled.resolve());
    } else if (request.headers.has("x-test-pause-body") && response.ok && response.body) {
      const settled =
        request.headers.get("x-test-pause-body") === "1"
          ? firstDownloadSettled
          : secondDownloadSettled;
      onSettled(() => settled.resolve());
      const disconnected = request.signal.aborted
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
      return new Response(
        response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(bytes, controller) {
              controller.enqueue(bytes.subarray(0, 1));
              await disconnected;
            },
          }),
        ),
        response,
      );
    } else if (response.ok && new URL(request.url).pathname.endsWith("/download")) {
      onSettled(() => downloadSettled.resolve());
    }
    return response;
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const abort = new AbortController();
  const abortSecond = new AbortController();
  t.after(() => {
    releaseExport.resolve();
    abort.abort();
    abortSecond.abort();
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  const remote = (
    member: "owner" | "recipient",
    route: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
    method = "GET",
  ) =>
    fetch(`http://127.0.0.1:${address.port}/api/protected/v1${route}`, {
      method,
      headers: {
        origin: "https://alcove.example",
        "x-test-subject": subjects[member],
        "x-grogu-profile": id(member),
        ...headers,
      },
      signal,
    });
  const route = `/shared/chats/${ownerProfileId}/${first.id}/artifacts/${artifact.id}/download`;
  const download = await remote("recipient", route, { "x-test-pause-body": "1" }, abort.signal);
  assert.equal(download.status, 200);
  const reader = download.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "s");
  assert.equal(active(first.id), true);
  assert.equal(active(second.id), false);
  assert.equal(active(first.id, id("recipient")), false);
  const secondDownload = await remote(
    "recipient",
    route,
    { "x-test-pause-body": "2" },
    abortSecond.signal,
  );
  assert.equal(secondDownload.status, 200);
  const secondReader = secondDownload.body!.getReader();
  assert.equal(new TextDecoder().decode((await secondReader.read()).value), "s");

  const exporting = remote("owner", "/export");
  await exportReady.promise;
  assert.ok(exportTargets.every((target) => active(target)));
  const target = { ownerProfileId, chatId: first.id };
  const closing = new AbortController();
  const closeAdmission = (signal = closing.signal) =>
    app.chatDisclosures.closeTrackedAdmission(target, signal);
  assert.deepEqual(await closeAdmission(), { status: "exporting" });

  releaseExport.resolve();
  const exported = await ok(await exporting);
  assert.deepEqual(
    new Set(exported.chats.map((chat: { id: string }) => chat.id)),
    new Set(exportTargets),
  );
  await exportSettled.promise;
  assert.equal(active(first.id), true, "The overlapping downloads still hold their target.");
  assert.equal(active(second.id), false);

  const canceledClose = new AbortController();
  const canceledDrain = closeAdmission(canceledClose.signal);
  canceledClose.abort();
  await assert.rejects(canceledDrain, { name: "AbortError" });
  let drained = false;
  const draining = closeAdmission().then((result) => {
    drained = true;
    return result;
  });
  assert.deepEqual(await closeAdmission(), { status: "already_closed" });
  const blockedRead = await remote("recipient", route);
  assert.equal(blockedRead.status, 503);
  assert.equal((await blockedRead.json()).error.code, "unavailable");
  const secondTarget = { ownerProfileId, chatId: second.id };
  const secondClosed = await app.chatDisclosures.closeTrackedAdmission(
    secondTarget,
    closing.signal,
  );
  assert.equal(secondClosed.status, "closed");
  const blockedShare = await remote("owner", `/chats/${second.id}/share`, {}, undefined, "POST");
  assert.equal(blockedShare.status, 503);
  assert.equal((await blockedShare.json()).error.code, "unavailable");
  assert.deepEqual(await ok(await call("owner", `/chats/${second.id}/share`)), { share: null });
  secondClosed.reopen();
  const otherShare = await remote("owner", `/chats/${second.id}/share`, {}, undefined, "POST");
  assert.equal(otherShare.status, 200);
  await otherShare.json();
  await ok(await call("owner", `/chats/${second.id}/share`, { method: "DELETE" }), 204);
  assert.equal(drained, false);

  abort.abort();
  await assert.rejects(reader.read(), { name: "AbortError" });
  await firstDownloadSettled.promise;
  assert.equal(drained, false);

  abortSecond.abort();
  await assert.rejects(secondReader.read(), { name: "AbortError" });
  await secondDownloadSettled.promise;
  const closed = await draining;
  assert.equal(closed.status, "closed");
  assert.equal(active(first.id), false);
  const stillBlocked = await remote("recipient", route);
  assert.equal(stillBlocked.status, 503);
  await stillBlocked.text();
  closed.reopen();

  const stale = await remote("recipient", route, { "if-match": "stale" });
  assert.equal(stale.status, 412);
  await stale.text();
  await errorSettled.promise;
  assert.equal(active(first.id), false);

  const complete = await remote("recipient", route);
  assert.equal(complete.status, 200);
  assert.equal(await complete.text(), "sample");
  await downloadSettled.promise;
  assert.equal(active(first.id), false);

  const unconfirmed = await remote("recipient", route, { [proxyDisclosureHeader]: randomUUID() });
  assert.equal(unconfirmed.status, 503);
  assert.equal((await unconfirmed.json()).error.code, "unavailable");

  const pausedRegistration = { "x-test-hold-registration": "1" };
  const listing = remote("recipient", "/shared/chats", pausedRegistration);
  const claiming = remote(
    "recipient",
    `/shares/${share.id}/claim`,
    pausedRegistration,
    undefined,
    "POST",
  );
  await Promise.all([listingEntered.promise, claimingEntered.promise]);
  try {
    await ok(await call("owner", `/chats/${first.id}/share`, { method: "DELETE" }), 204);
    const { share: newShare } = await ok(
      await call("owner", `/chats/${second.id}/share`, { method: "POST" }),
    );
    await ok(await call("recipient", `/shares/${newShare.id}/claim`, { method: "POST" }));
  } finally {
    releaseRegistration.resolve();
  }
  const [listResponse, claimResponse] = await Promise.all([listing, claiming]);
  assert.deepEqual((await ok(listResponse)).chats, []);
  assert.equal(claimResponse.status, 404);
  assert.equal((await claimResponse.json()).error.code, "share_not_found");
});

void test("requested files negotiate independent ownership, exact downloads, and surviving sharing grants", async (t) => {
  const { call, ok, id, removeMember, usersRoot, encryption } = await createSharingFixture(
    t,
    undefined,
    undefined,
    { maxFileBytes: null },
  );
  const request = (
    route: string,
    init: Parameters<typeof call>[2] = {},
    member: Parameters<typeof call>[0] = "owner",
  ) => call(member, route, init);
  const me = await ok(await request("/me"));
  assert.equal(me.capabilities.files, true);
  assert.equal(me.capabilities.artifactRetention, true);
  const { chat: first } = await ok(await request("/chats", { method: "POST", body: {} }));
  const { chat: second } = await ok(await request("/chats", { method: "POST", body: {} }));
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: null,
    encryption,
  });
  t.after(() => files.dispose());
  const widget = await createCanvasDocument(
    { title: "Retained", html: "<p>Retained encrypted widget</p>" },
    {
      storage: { files, directory: `chats/${second.id}/widgets` },
    },
  );
  const action = (chatId: string, body: object) =>
    request(`/chats/${chatId}/files`, { method: "POST", body });
  assert.equal(
    (
      await action(first.id, {
        action: "create",
        filename: "transport.bin",
        encoding: "base64",
        content: Buffer.alloc(2 * 1024 * 1024 + 17, 255).toString("base64"),
      })
    ).status,
    413,
  );
  const bytes = Buffer.alloc(8193, 255);
  const { artifact: saved } = await ok(
    await action(first.id, {
      action: "create",
      filename: "report.bin",
      encoding: "base64",
      content: bytes.toString("base64"),
    }),
  );
  const download = await request(`/artifacts/${saved.id}/download`, {
    headers: { "if-match": `"${saved.version}"` },
  });
  assert.equal(download.status, 200, await download.clone().text());
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  assert.equal(download.headers.get("etag"), `"${saved.version}"`);
  assert.equal(
    (await request(`/artifacts/${saved.id}/download`, { headers: { "if-match": "stale" } })).status,
    412,
  );
  assert.equal((await request(`/artifacts/${saved.id}`, {}, "outsider")).status, 404);
  const { artifact: renamed } = await ok(
    await action(first.id, {
      action: "rename",
      id: saved.id,
      expectedVersion: saved.version,
      filename: "renamed.bin",
    }),
  );
  assert.equal(
    (
      await action(first.id, {
        action: "update",
        id: saved.id,
        expectedVersion: saved.version,
        encoding: "utf8",
        content: "stale",
      })
    ).status,
    412,
  );
  const { artifact: attached } = await ok(
    await action(second.id, {
      action: "attach",
      id: saved.id,
      expectedVersion: renamed.version,
    }),
  );
  const { artifact: standalone } = await ok(
    await action(first.id, {
      action: "create",
      filename: "report.bin",
      encoding: "utf8",
      content: "standalone\r\n",
      attachToChat: false,
    }),
  );
  const { artifact: exclusive } = await ok(
    await action(first.id, {
      action: "create",
      filename: "report.bin",
      encoding: "utf8",
      content: "exclusive",
    }),
  );
  const library = await ok(await request("/artifacts"));
  const widgetArtifact = library.artifacts.find(
    (artifact: { kind: string; widgetId?: string }) =>
      artifact.kind === "widget" && artifact.widgetId === widget.id,
  );
  assert.ok(widgetArtifact);
  assert.equal(
    (
      await action(second.id, {
        action: "update",
        id: widgetArtifact.id,
        expectedVersion: widgetArtifact.version,
        encoding: "utf8",
        content: "raw replacement",
      })
    ).status,
    409,
  );
  for (const chat of [first, second]) {
    const { share } = await ok(await request(`/chats/${chat.id}/share`, { method: "POST" }));
    await ok(await request(`/shares/${share.id}/claim`, { method: "POST" }, "recipient"));
  }
  const sharedFirst = `/shared/chats/${id("owner")}/${first.id}/artifacts/${saved.id}`;
  const sharedSecond = `/shared/chats/${id("owner")}/${second.id}/artifacts/${saved.id}`;
  const { artifact: shared } = await ok(await request(sharedSecond, {}, "recipient"));
  assert.deepEqual(shared.chatIds, [second.id]);
  assert.equal(shared.source, undefined);
  assert.equal((await request(`${sharedSecond}/download`, {}, "outsider")).status, 404);
  assert.equal((await request(`/artifacts/${standalone.id}`, {}, "recipient")).status, 404);
  const preview = await ok(await request(`/chats/${first.id}/delete-preview`));
  assert.equal(preview.exclusiveArtifacts, 1);
  assert.equal(preview.sharedArtifacts, 1);
  assert.equal(preview.standaloneArtifacts, 1);
  assert.equal(
    (
      await request(`/chats/${first.id}`, {
        method: "DELETE",
        headers: { "if-match": preview.chats[0].version },
        body: { artifactRetention: "delete-exclusive", expectedPreviewVersion: "stale" },
      })
    ).status,
    412,
  );
  await ok(await request(`/artifacts/${exclusive.id}`));
  const deleted = await ok(
    await request(`/chats/${first.id}`, {
      method: "DELETE",
      headers: { "if-match": preview.chats[0].version },
      body: { artifactRetention: "delete-exclusive", expectedPreviewVersion: preview.version },
    }),
  );
  assert.equal(deleted.deletedArtifacts, 1);
  assert.equal((await request(`/artifacts/${exclusive.id}`)).status, 404);
  assert.equal((await request(sharedFirst, {}, "recipient")).status, 404);
  const survivor = await request(
    `${sharedSecond}/download`,
    { headers: { "if-match": attached.version } },
    "recipient",
  );
  assert.equal(survivor.status, 412);
  const live = await ok(await request(sharedSecond, {}, "recipient"));
  const survivingDownload = await request(
    `${sharedSecond}/download`,
    { headers: { "if-match": live.artifact.version } },
    "recipient",
  );
  assert.equal(survivingDownload.status, 200);
  assert.deepEqual(Buffer.from(await survivingDownload.arrayBuffer()), bytes);
  const independent = await ok(await request(`/artifacts/${standalone.id}`));
  assert.deepEqual(independent.artifact.chatIds, []);
  assert.equal(independent.artifact.source?.chatId, undefined);
  const { chat: currentSecond } = await ok(await request(`/chats/${second.id}`));
  await ok(
    await call("owner", `/chats/${second.id}`, {
      method: "DELETE",
      headers: { "if-match": currentSecond.version },
    }),
    200,
  );
  assert.equal((await request(sharedSecond, {}, "recipient")).status, 404);
  const retained = await ok(await request(`/artifacts/${saved.id}`));
  assert.deepEqual(retained.artifact.chatIds, []);
  const retainedWidget = await ok(await request(`/artifacts/${widgetArtifact.id}/widget`));
  assert.equal(retainedWidget.html, "<p>Retained encrypted widget</p>");
  assert.equal(retainedWidget.version, widget.id);
  const legacyWidget = await ok(await call("owner", `/chats/${second.id}/widgets/${widget.id}`));
  assert.deepEqual(legacyWidget, retainedWidget);
  await assert.rejects(files.stat(`chats/${second.id}`));
  assert.deepEqual(
    Buffer.from(await (await request(`/artifacts/${standalone.id}/download`)).arrayBuffer()),
    Buffer.from("standalone\r\n"),
  );
  const retainedWidgetRecord = await ok(await request(`/artifacts/${widgetArtifact.id}`));
  for (const artifact of [retained.artifact, retainedWidgetRecord.artifact]) {
    const route = `/artifacts/${artifact.id}`;
    assert.equal((await request(route, { method: "DELETE" })).status, 428);
    assert.equal(
      (await request(route, { method: "DELETE", headers: { "if-match": "stale" } })).status,
      412,
    );
    assert.equal(
      (
        await request(
          route,
          { method: "DELETE", headers: { "if-match": artifact.version } },
          "recipient",
        )
      ).status,
      404,
    );
    const deletedArtifact = await ok(
      await request(route, { method: "DELETE", headers: { "if-match": `"${artifact.version}"` } }),
    );
    assert.deepEqual(deletedArtifact, { deletedId: artifact.id, writeApplied: true });
    assert.equal((await request(route)).status, 404);
  }
  assert.equal((await call("owner", `/chats/${second.id}/widgets/${widget.id}`)).status, 404);
  await removeMember("owner");
  assert.equal((await request(`/artifacts/${saved.id}`)).status, 401);
});

void test("automation Main posts settle intent and get one corrective step after refusal", async (t) => {
  const postToMain = (text: string) => ({
    sessionKey: "main",
    message: text,
  });
  let scenario:
    | "refused"
    | "corrected"
    | "implicit"
    | "quiet"
    | "corrected-quiet"
    | "marked-final"
    | "unconfirmed"
    | "release" = "refused";
  let corrections = 0;
  let firstTurn: { chatId: string; runId: string } | undefined;
  const correctionEntered = Promise.withResolvers<void>();
  const { app, call, ok } = await createSharingFixture(t, async (turn) => {
    await withHostSessionAccess(turn.sessionAccess, async () => {
      const send = createSessionsSendTool({ signal: turn.signal });
      if (turn.input.text.startsWith("You chose to notify")) {
        assert.notEqual(scenario, "marked-final");
        assert.match(
          turn.input.text,
          scenario === "corrected" || scenario === "corrected-quiet"
            ? /no post was accepted in Main\. post_topic_context_changed:/u
            : /no post was accepted in Main\. notification_not_useful:/u,
        );
        assert.equal(turn.id, firstTurn?.chatId);
        assert.notEqual(turn.runId, firstTurn?.runId);
        assert.ok(turn.decideNotification);
        corrections++;
        if (scenario === "corrected") {
          const accepted = await send.execute("corrected", postToMain("The ferry runs again."));
          assert.partialDeepStrictEqual(accepted.details, { state: "pending-source-commit" });
          await assert.rejects(send.execute("duplicate", postToMain("The ferry runs again.")), {
            code: "post_not_due",
          });
        } else if (scenario === "corrected-quiet") {
          turn.decideNotification(false);
        } else if (scenario === "release") {
          correctionEntered.resolve();
          await new Promise<void>((_, reject) => {
            turn.signal.addEventListener("abort", () => reject(turn.signal.reason), { once: true });
          });
        }
      } else if (scenario === "implicit") {
        const post = postToMain(
          "[[GROGU_NOTIFICATION]]\n[[GROGU_NOTIFICATION]]\nThe library opens Friday.\n[[/GROGU_NOTIFICATION]]",
        );
        const accepted = await send.execute("settled", post);
        assert.partialDeepStrictEqual(accepted.details, { state: "pending-source-commit" });
        assert.deepEqual((await send.execute("settled", post)).details, accepted.details);
      } else if (scenario === "quiet") {
        await assert.rejects(send.execute("routine", postToMain("No new updates.")), {
          code: "notification_not_useful",
        });
        assert.equal(turn.pendingAutomationReply?.("recovery"), "decide");
        turn.decideNotification?.(false);
        await assert.rejects(send.execute("quiet", postToMain("The library opens Friday.")), {
          code: "notification_not_requested",
        });
      } else if (scenario === "unconfirmed") {
        assert.ok(turn.decideNotification);
        assert.ok(turn.noteAutomationMainPostRefusal);
        turn.decideNotification(true);
        turn.noteAutomationMainPostRefusal("post_outcome_unconfirmed", "The receipt was lost.");
        await assert.rejects(send.execute("retry", postToMain("The library opens Friday.")), {
          code: "post_outcome_unconfirmed",
        });
      } else if (scenario === "marked-final") {
        assert.ok(turn.noteAutomationMainPostRefusal);
        turn.noteAutomationMainPostRefusal(
          "post_unavailable",
          "The run has no available Main posting tool.",
        );
      } else {
        firstTurn = { chatId: turn.id, runId: turn.runId };
        if (scenario === "corrected" || scenario === "corrected-quiet") {
          assert.ok(turn.noteAutomationMainPostRefusal);
          turn.noteAutomationMainPostRefusal(
            "post_topic_context_changed",
            "Read the current topic before posting again with topicIds.",
          );
        } else {
          await assert.rejects(send.execute("refused", postToMain("No new updates.")), {
            code: "notification_not_useful",
          });
          turn.decideNotification?.(true);
        }
      }
    });
    if (scenario === "corrected" && !turn.input.text.startsWith("You chose to notify")) {
      throw new AutomationNotificationIncomplete("post");
    }
    await publishSyntheticReply(
      turn,
      scenario === "marked-final"
        ? "[[GROGU_NOTIFICATION]]\nThe bridge reopens Monday.\n[[/GROGU_NOTIFICATION]]"
        : "Synthetic run report.",
    );
    return true;
  });
  const { defaultAgentId: agentId } = await ok(await call("owner", "/automations/catalog"));
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic dispatch",
        instructions: "Report the fixture updates.",
        whenToNotify: "Notify for a new update.",
        contextAccess: "member",
        agentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  const route = `/automations/${automation.id}`;
  const schedule = GatewayScheduler.prototype.schedule;
  let wake: Parameters<GatewayScheduler["schedule"]>[0] | undefined;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}`) {
        return schedule.call(this, input);
      }
      wake = input;
      return { cancel() {}, async stop() {} };
    },
  );
  await app.startAutomations(() => {});
  await ok(
    await call("owner", route, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(wake);
  await wake.run();
  assert.equal(corrections, 1);
  const history: unknown = await ok(await call("owner", `${route}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.partialDeepStrictEqual(history.runs[0], {
    status: "failed",
    errorCode: "result_failed",
    diagnostics: {
      issue: {
        reason: "delivery_failed",
        toolName: "sessions_send",
        summary:
          "The run requested a notification but did not stage its Main post. Last refusal: notification_not_useful.",
      },
    },
  });
  scenario = "corrected";
  await wake.run();
  assert.equal(corrections, 2);
  const completed: unknown = await ok(await call("owner", `${route}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, completed));
  assert.partialDeepStrictEqual(completed.runs[0], { status: "succeeded", errorCode: null });
  assert.ok(completed.runs[0]?.resultId);
  scenario = "implicit";
  await wake.run();
  scenario = "quiet";
  await wake.run();
  assert.equal(corrections, 2);
  scenario = "corrected-quiet";
  await wake.run();
  assert.equal(corrections, 3);
  const quiet: unknown = await ok(await call("owner", `${route}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, quiet));
  assert.partialDeepStrictEqual(quiet.runs[0], { status: "succeeded", errorCode: null });
  scenario = "unconfirmed";
  await wake.run();
  const unconfirmed: unknown = await ok(await call("owner", `${route}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, unconfirmed));
  assert.partialDeepStrictEqual(unconfirmed.runs[0], {
    status: "failed",
    errorCode: "result_failed",
    diagnostics: {
      issue: {
        reason: "delivery_failed",
        summary: "The Main post was not confirmed. Do not retry it.",
      },
    },
  });
  assert.equal(corrections, 3);
  scenario = "marked-final";
  await wake.run();
  assert.equal(corrections, 3);
  await ok(await call("owner", "/automations/inbox"));
  const { chatId: main } = await ok(await call("owner", "/conversations/main"));
  const { chat } = await ok(await call("owner", `/chats/${main}`));
  const posts = chat.messages
    .filter(({ automationAlert }: { automationAlert?: unknown }) => Boolean(automationAlert))
    .map(({ text }: { text: string }) => text);
  assert.equal(posts.length, 3);
  assert.ok(posts.some((text: string) => text.endsWith("The ferry runs again.")));
  assert.ok(posts.some((text: string) => text.endsWith("The library opens Friday.")));
  assert.equal(
    posts.filter((text: string) => text.endsWith("The bridge reopens Monday.")).length,
    1,
  );
  assert.ok(posts.every((text: string) => !text.includes("GROGU_NOTIFICATION")));
  scenario = "release";
  const execution = wake.run();
  await correctionEntered.promise;
  const draining = app.drainUserRequests(undefined, "release");
  await execution;
  assert.deepEqual(await draining, { drained: true, remainingUserRequests: 0 });
  const interrupted: unknown = await ok(await call("owner", `${route}/run-history`));
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, interrupted));
  assert.partialDeepStrictEqual(interrupted.runs[0], {
    status: "failed",
    errorCode: "interrupted",
  });
  assert.equal(corrections, 4);
});

void test("one automation run delivers four topic posts and one push to the earliest post", (t) =>
  automationTopicPush(t, false));

void test("a run whose two Main posts are deferred sends one push after restart", (t) =>
  automationTopicPush(t, true));

void test("a daily automation posts and pushes when Main's turn releases it", async (t) => {
  const headline = "Which room should I hold?";
  const options = "\n\n```options\nHold Cedar\nHold Birch\n```";
  const entered = createDeferredCore<void>();
  const releaseMain = createDeferredCore<void>();
  t.signal.addEventListener("abort", () => releaseMain.resolve(), { once: true });
  const { app, call, ok, stop } = await createSharingFixture(t, async (turn) => {
    if (!turn.decideNotification) {
      entered.resolve();
      await releaseMain.promise;
      return;
    }
    turn.decideNotification(true);
    await publishSyntheticReply(
      turn,
      `[[GROGU_NOTIFICATION]]\n${headline}${options}\n[[/GROGU_NOTIFICATION]]`,
    );
    return true;
  });
  const { chatId: main } = await ok(await call("owner", "/conversations/main"));
  const { defaultAgentId: agentId } = await ok(await call("owner", "/automations/catalog"));
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Daily fixture",
        instructions: "Report the synthetic daily summary.",
        whenToNotify: "Notify for the daily summary.",
        agentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 86_400_000 },
      },
    }),
    201,
  );
  const deferred = createDeferredCore<unknown>();
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    const line = String(args[0]);
    if (line.startsWith('{"event":"automation-alert-push"')) {
      const diagnostic = JSON.parse(line);
      if (diagnostic.outcome === "deferred-main") {
        deferred.resolve(diagnostic);
      }
    }
    return Reflect.apply(stderr, process.stderr, args);
  });
  const submitted = createDeferredCore<{ body: string; url: string }>();
  const send = t.mock.method(
    webPush.runtime,
    "sendNotification",
    async (_subscription: WebPushSendArguments[0], payload: WebPushSendArguments[1]) => {
      submitted.resolve(JSON.parse(String(payload)));
      return { statusCode: 201 };
    },
  );
  await ok(
    await call("owner", "/push/subscribe", {
      method: "POST",
      body: {
        endpoint: "https://push.example.invalid/daily",
        keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
      },
    }),
  );
  await app.startAutomations(() => {});
  const mainTurn = await call("owner", `/chats/${main}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Keep Main busy for the daily run." },
  });
  let deferral: unknown;
  try {
    assert.equal(mainTurn.status, 200);
    await entered.promise;
    await ok(await call("owner", `/automations/${automation.id}/run`, { method: "POST" }), 202);
    deferral = await deferred.promise;
    assert.equal(send.mock.callCount(), 0);
  } finally {
    releaseMain.resolve();
  }
  assert.match(await mainTurn.text(), /"type":"done"/u);
  // Do not read the inbox or wake the automation: either can mask lost recovery.
  const push = await submitted.promise;
  assert.partialDeepStrictEqual(deferral, { reason: "busy" });
  const { chat } = await ok(await call("owner", `/chats/${main}`));
  const posts = (chat.messages as ProtectedMessage[]).filter(
    ({ automationAlert }) => automationAlert?.automationId === automation.id,
  );
  assert.equal(posts.length, 1);
  assert.equal(push.url, `/#main/${main}/${posts[0]?.id}`);
  assert.equal(push.body, headline);
  assert.ok(posts[0]?.text.endsWith(`${headline}${options}`));
  const { entries } = await ok(await call("owner", "/automations/inbox"));
  assert.ok(
    entries
      .find((entry: { main?: { messageId: string } }) => entry.main?.messageId === posts[0]?.id)
      ?.text.endsWith(`${headline}\n\nHold Cedar\nHold Birch`),
  );
  await stop();
  assert.equal(send.mock.callCount(), 1);
});

async function automationTopicPush(t: TestContext, deferMain: boolean) {
  const stories = [
    {
      topicId: "rail-contract",
      headline: "Rail workers approve contract",
      text: `📰 Rail workers approve contract ${"after negotiations ".repeat(8).trimEnd()}`,
    },
    { topicId: "library-reopening", headline: "Library reopens on Friday" },
    { topicId: "ferry-service", headline: "Ferry operator adds morning sailing" },
    { topicId: "park-access", headline: "Park reopens its north entrance" },
  ].slice(0, deferMain ? 2 : 4);
  const report = stories.map(({ headline }) => headline).join("\n");
  const marked = (text: string) => `[[GROGU_NOTIFICATION]]\n${text}\n[[/GROGU_NOTIFICATION]]`;
  const factory = memberResearchFactory();
  let followingRun = false;
  const nextRunPrompt = createDeferredCore<string>();
  const busyEntered = createDeferredCore<void>();
  const releaseBusy = createDeferredCore<void>();
  t.signal.addEventListener("abort", () => releaseBusy.resolve(), { once: true });
  const { app, call, ok, restart, stop, stateDir } = await createSharingFixture(t, async (turn) => {
    if (turn.input.text === "Hold Main during publication.") {
      busyEntered.resolve();
      await releaseBusy.promise;
      return;
    }
    if (!turn.decideNotification) {
      const tool = factory.create({
        sessionKey: turn.target.sessionKey,
        sessionId: turn.id,
        assertInvocationCurrent: turn.assertCurrent,
        toolRuntimeBindings: { "research-topics": turn.researchTopics },
      });
      assert.ok(tool && !Array.isArray(tool));
      for (const { topicId, headline } of stories) {
        const { details } = await tool.execute(topicId, {
          action: "add",
          id: topicId,
          title: headline,
        });
        assert.ok(isRecord(details));
        assert.equal(details.id, topicId);
      }
      return;
    }
    if (followingRun) {
      nextRunPrompt.resolve(turn.input.text);
      turn.decideNotification(false);
      await publishSyntheticReply(turn, "No material change.");
      return true;
    }
    turn.decideNotification(true);
    await withHostSessionAccess(turn.sessionAccess, async () => {
      const send = createSessionsSendTool({ signal: turn.signal });
      for (const { topicId, headline, text } of stories) {
        const post = {
          sessionKey: "main",
          topicIds: [topicId],
          message: marked(text ?? headline),
        };
        const staged = await send.execute(topicId, post);
        assert.ok(isRecord(staged.details));
        assert.equal(staged.details.state, "pending-source-commit");
        assert.ok(staged.details.operationId);
        assert.deepEqual((await send.execute(topicId, post)).details, staged.details);
      }
    });
    // Even if a model marks the combined report, it must not become a fourth post.
    await publishSyntheticReply(turn, marked(report));
    return true;
  });
  const catalog = await ok(await call("owner", "/automations/catalog"));
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic News",
        instructions: "Report useful fixture stories.",
        whenToNotify: "Notify for any new story.",
        contextAccess: "member",
        agentId: catalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  const schedule = GatewayScheduler.prototype.schedule;
  let wake: Extract<Parameters<GatewayScheduler["schedule"]>[0], { atMs: number }> | undefined;
  t.mock.method(
    GatewayScheduler.prototype,
    "schedule",
    function (this: GatewayScheduler, input: Parameters<GatewayScheduler["schedule"]>[0]) {
      if (input.id !== `protected-automation:${automation.id}` || !("atMs" in input)) {
        return schedule.call(this, input);
      }
      wake = input;
      return { cancel() {}, async stop() {} };
    },
  );
  const { chat: intake } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const prepared = await call("owner", `/chats/${intake.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Save four fixture topics." },
  });
  assert.equal(prepared.status, 200);
  assert.match(await prepared.text(), /"type":"done"/u);
  const { chatId: main } = await ok(await call("owner", "/conversations/main"));
  const pushSettled = createDeferredCore<Record<string, unknown>>();
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    const line = String(args[0]);
    if (line.startsWith('{"event":"automation-alert-push"')) {
      const diagnostic = JSON.parse(line);
      if (diagnostic.outcome === "accepted") {
        pushSettled.resolve(diagnostic);
      }
    }
    return Reflect.apply(stderr, process.stderr, args);
  });
  const notifications: Array<{ body: string; url: string; receiptToken?: string }> = [];
  const providerEntered = createDeferredCore<void>();
  const releaseProvider = createDeferredCore<void>();
  t.signal.addEventListener("abort", () => releaseProvider.resolve(), { once: true });
  t.mock.method(
    webPush.runtime,
    "sendNotification",
    async (_subscription: WebPushSendArguments[0], payload: WebPushSendArguments[1]) => {
      assert.equal(typeof payload, "string");
      notifications.push(JSON.parse(String(payload)));
      if (deferMain) {
        providerEntered.resolve();
        await releaseProvider.promise;
      }
      return { statusCode: 201 };
    },
  );
  await ok(
    await call("owner", "/push/subscribe", {
      method: "POST",
      body: {
        endpoint: "https://push.example.invalid/main",
        keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
      },
    }),
  );
  await app.startAutomations(() => {});
  await ok(
    await call("owner", `/automations/${automation.id}`, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { enabled: true },
    }),
  );
  assert.ok(wake);
  if (deferMain) {
    const busy = await call("owner", `/chats/${main}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text: "Hold Main during publication." },
    });
    try {
      assert.equal(busy.status, 200);
      await busyEntered.promise;
      await wake.run();
      const { chat } = await ok(await call("owner", `/chats/${main}`));
      assert.equal(
        (chat.messages as ProtectedMessage[]).filter(({ automationAlert }) => automationAlert)
          .length,
        0,
      );
      assert.equal(notifications.length, 0);
      // Preserve the startup-recovery case: the release signal must skip maintenance.
      await app.drainUserRequests(AbortSignal.abort());
    } finally {
      releaseBusy.resolve();
    }
    assert.doesNotMatch(await busy.text(), /"type":"error"/u);
    await restart();
  } else {
    await wake.run();
  }
  const inbox = await ok(await call("owner", "/automations/inbox"));
  const history: unknown = await ok(
    await call("owner", `/automations/${automation.id}/run-history`),
  );
  assert.ok(Value.Check(ProtectedAutomationLifecycleListResponseSchema, history));
  assert.equal(history.runs.length, 1);
  const [run] = history.runs;
  assert.equal(run?.status, "succeeded");
  assert.ok(run?.runChatId);
  const { chat } = await ok(await call("owner", `/chats/${main}`));
  const posts = (chat.messages as ProtectedMessage[]).filter(
    ({ automationAlert }) => automationAlert?.runId === run.id,
  );
  assert.equal(posts.length, stories.length);
  for (const { topicId, headline, text } of stories) {
    const post = posts.find(({ automationAlert }) => automationAlert?.topicId === topicId);
    assert.ok(post);
    assert.equal(post.text, `**From Synthetic News: ${headline}**\n\n${text ?? headline}`);
  }
  assert.equal(inbox.entries.filter(({ runId }: { runId: string }) => runId === run.id).length, 1);
  assert.equal(posts[0]?.automationAlert?.topicId, stories[0]?.topicId);
  if (deferMain) {
    await providerEntered.promise;
    const restarting = restart();
    releaseProvider.resolve();
    await restarting;
  }
  const push = await pushSettled.promise;
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.url, `/#main/${main}/${posts[0]?.id}`);
  const body = notifications[0]?.body ?? "";
  assert.match(body, /^📰 Rail workers approve contract .*… \(\+[13] more\)$/u);
  assert.ok(body.endsWith(` (+${stories.length - 1} more)`));
  assert.ok(Array.from(new Intl.Segmenter().segment(body)).length <= 120);
  assert.partialDeepStrictEqual(push, {
    runId: run.id,
    outcome: "accepted",
    postCount: stories.length,
  });
  if (deferMain) {
    const receiptToken = notifications[0]?.receiptToken;
    assert.ok(receiptToken);
    using telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
      readOnly: true,
    });
    const attempt = telemetry.prepare(
      `SELECT json_extract(facts_json, '$.accepted_at_ms') AS accepted,
              json_extract(facts_json, '$.delivery_delay_ms') AS delay
       FROM events WHERE trace_id = ? AND type = 'automation.push'`,
    );
    const acceptedAtMs = attempt.get(run.id)?.accepted;
    assert.equal(typeof acceptedAtMs, "number");
    const delay = 52 * 60_000;
    const receivedAtMs = Number(acceptedAtMs) + delay;
    const clock = t.mock.method(Date, "now", () => receivedAtMs + 100);
    try {
      const receipt = { receiptToken, receivedAtMs, shownAtMs: receivedAtMs + 10 };
      const unmatched = await call("recipient", "/push/receipt", { method: "POST", body: receipt });
      assert.equal(unmatched.status, 404);
      const { error } = await unmatched.json();
      assert.equal(error.code, "push_event_not_found");
      assert.partialDeepStrictEqual(
        protectedApiFailure(
          "/api/protected/v1/push/receipt",
          "POST",
          unmatched.status,
          error.code,
          0,
        ),
        {
          kind: "http",
          route: "/api/protected/v1/push/receipt",
          reason: "push_event_not_found",
          count: 1,
        },
      );
      const redirect = encodeProtectedClientFailure({
        kind: "connection",
        reason: "redirect_required",
        error: "OpaqueRedirect",
        build: "dev",
        method: "POST",
        path: "/api/protected/v1/push/receipt",
      });
      assert.ok(redirect);
      assert.partialDeepStrictEqual(protectedAppFailure(redirect), {
        kind: "connection",
        reason: "redirect_required",
        route: "/api/protected/v1/push/receipt",
        error: "OpaqueRedirect",
      });
      assert.equal(attempt.get(run.id)?.delay, null);
      await ok(await call("owner", "/push/receipt", { method: "POST", body: receipt }), 204);
      assert.equal(attempt.get(run.id)?.delay, delay);
      await ok(
        await call("owner", "/push/receipt", {
          method: "POST",
          body: { ...receipt, receivedAtMs: receivedAtMs + 1 },
        }),
        204,
      );
      assert.equal(attempt.get(run.id)?.delay, delay);
    } finally {
      clock.mock.restore();
    }
  }
  const { chat: runChat } = await ok(await call("owner", `/chats/${run.runChatId}`));
  assert.ok(
    (runChat.messages as ProtectedMessage[]).some(
      ({ role, text }) => role === "assistant" && text.includes(report),
    ),
  );
  if (deferMain) {
    await stop();
    assert.equal(notifications.length, 1, "Replaying recovery cannot send the run twice.");
  } else {
    followingRun = true;
    await ok(await call("owner", `/automations/${automation.id}/run`, { method: "POST" }), 202);
    const followingPrompt = await nextRunPrompt.promise;
    for (const { headline } of stories) {
      assert.ok(followingPrompt.includes(headline), `Missing prior Main headline: ${headline}`);
    }
    assert.doesNotMatch(followingPrompt, /Save four fixture topics\./u);
  }
}

void test("a deferred staged Main notice owns its inbox projection and replays only one card", async (t) => {
  const { invoke, ok, restart, canonical, main, linked, research } = await pendingLinkedResearch(
    t,
    true,
  );
  await ok(await invoke("/automations/inbox"));
  const cards = async () =>
    (await ok(await invoke(`/chats/${main.id}`))).chat.messages.filter(
      (message: ProtectedMessage) =>
        message.automationAlert?.automationId === research.automationId,
    );
  assert.equal(
    (await cards()).length,
    0,
    "Inbox projection must not bypass staged Main ownership.",
  );
  const linkedMessages = async () =>
    (await ok(await invoke(`/chats/${linked.id}`))).chat.messages.filter(
      (message: ProtectedMessage) => message.text === "Synthetic queued linked Research finding.",
    );
  const deliveredLinked = await linkedMessages();
  assert.equal(deliveredLinked.length, 1, "A busy Main cannot block the accessible linked chat.");
  const requestsBeforeRestart = [...canonical.requests];
  await restart();
  assert.deepEqual(
    canonical.requests,
    requestsBeforeRestart,
    "Delivery replay cannot rerun Research.",
  );
  const delivered = await cards();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].automationAlert.topicId, "scheduled-ready");
  assert.deepEqual(
    (await linkedMessages()).map((message: ProtectedMessage) => message.id),
    deliveredLinked.map((message: ProtectedMessage) => message.id),
    "Restart must retain the actual linked message without delivering it twice.",
  );
  assert.equal((await ok(await invoke("/research/outcomes"))).outcomes.length, 1);
});

void test("protected scheduler startup counts staged rows once in their own member and lane", async (t) => {
  const { app, call, ok, id, stateDir, usersRoot, encryption, chats, storageLimits } =
    await createSharingFixture(t);
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic receipt workload",
        instructions: "Read a synthetic source.",
        whenToNotify: "Never",
        agentId: "grogu",
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const authority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  const { chatId: mainId } = await ok(await call("owner", "/conversations/main", {}));
  const mainSession = {
    sessionKey: chats.scope(authority, mainId).sessionKey,
    sessionId: mainId,
  };
  const admit = createStorageAdmission({
    ...protectedStorageMeasurement({ stateDir, usersRoot, encryption, chats, maxFileBytes: 4096 }),
    limits: storageLimits,
  });
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const research = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: (grant, operation) =>
      admit(grant.profileId, grant.assertCurrent, operation, storageLimits.userBytes),
    retireStoredData: (entries) => admit.retiredStoredData(entries.map((removed) => ({ removed }))),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  try {
    for (const [lane, count] of [
      ["member", 2],
      ["isolated", 1],
    ] as const) {
      for (let index = 0; index < count; index++) {
        await research.mutate(authority, lane, (assertCurrent, admission) =>
          research.ledger(authority, lane).run(
            (scope) =>
              scope.execute({
                type: "hostStagePublication",
                input: {
                  source: { kind: "automation", automationId: automation.id, runId: "fixture-run" },
                  destination: { kind: "main", ...mainSession, lifecycleRevision: null },
                  mainSession,
                  operationId: `receipt-${index}`,
                  message: `Synthetic staged row ${index}`,
                  now: Date.now(),
                },
              }),
            assertCurrent,
            true,
            admission,
          ),
        );
      }
    }
  } finally {
    await research.close();
  }
  const workload = await app.startAutomations(() => {});
  assert.ok(workload);
  assert.equal(workload.members, 6);
  assert.equal(workload.memberWorkloads.length, 6);
  const withAutomation = workload.memberWorkloads.find(({ automations }) => automations > 0);
  assert.deepEqual(withAutomation, {
    automations: 1,
    enabledAutomations: 0,
    publications: { member: 2, isolated: 1 },
    mainItems: 0,
  });
  assert.equal(
    workload.memberWorkloads.filter(
      ({ publications }) => publications.member + publications.isolated > 0,
    ).length,
    1,
  );
});

void test("native Research recovers busy and quota-deferred delivery after result history pruning", async (t) => {
  const {
    invoke,
    ok,
    restart,
    canonical,
    stateDir,
    id,
    main,
    linked,
    research,
    storageLimits,
    nativeChats,
  } = await pendingLinkedResearch(t);
  // Read the staged operations before completion retires the topic and its operations.
  const ledgerAuthority = { profileId: id("owner"), assertCurrent() {}, async revalidate() {} };
  const recovery = createProtectedAutomationStorageRecoveryOwner(() => {});
  const ledgerReader = createProtectedResearchStorage({
    stateDir,
    assertCurrent() {},
    admit: async () => assert.fail("Reading staged operations admits no storage."),
    retireStoredData: () => assert.fail("Reading staged operations retires no data."),
    enrollPublication: recovery.enrollPublication,
    retainUncertainCommit: recovery.retainUncertainRemovalCommit,
  });
  const staged: ResearchPublication[] = [];
  try {
    for (const lane of ["member", "isolated"] as const) {
      const page = await ledgerReader.ledger(ledgerAuthority, lane).run(
        (scope) =>
          scope.execute({
            type: "memberPublications",
            input: { limit: 10, includeConfirmed: true },
          }),
        ledgerAuthority.assertCurrent,
        false,
      );
      staged.push(...page.operations);
    }
  } finally {
    await ledgerReader.close();
  }
  assert.equal(
    staged.filter(({ kind, topicId }) => kind === "session" && topicId === "scheduled-ready")
      .length,
    1,
  );
  const originalUserLimit = storageLimits.userBytes;
  storageLimits.userBytes = 0;
  try {
    await restart();
    assert.equal(
      canonical.requests.length,
      4,
      "Quota recovery must not rerun successful Research.",
    );
    assert.equal((await ok(await invoke("/research/outcomes"))).outcomes.length, 1);
    assert.deepEqual((await ok(await invoke("/research/topics"))).topics, []);
    const mainMessages = (await ok(await invoke(`/chats/${main.id}`))).chat.messages;
    assert.equal(
      mainMessages.filter(
        (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
      ).length,
      1,
      "A quota-denied linked replay must preserve the existing Main acknowledgment.",
    );
    const linkedMessages = (await ok(await invoke(`/chats/${linked.id}`))).chat.messages;
    assert.equal(
      linkedMessages.some(
        (message: ProtectedMessage) => message.text === "Synthetic queued linked Research finding.",
      ),
      false,
      "A denied destination cannot receive unadmitted text.",
    );
  } finally {
    storageLimits.userBytes = originalUserLimit;
  }
  const originalCard = (await ok(await invoke(`/chats/${main.id}`))).chat.messages.find(
    (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
  );
  assert.ok(originalCard?.automationAlert);
  const originalResultId = originalCard.automationAlert.resultId;
  const originalHistory = await ok(
    await invoke(`/automations/${research.automationId}/run-history`),
  );
  const originalRun = originalHistory.runs.find(
    (run: { resultId?: string }) => run.resultId === originalResultId,
  );
  assert.ok(originalRun?.runChatId);
  const retentionAuthority = {
    profileId: id("owner"),
    async revalidate() {},
    assertCurrent() {},
    enrollPublication: () => ({ finish() {} }),
    reserveStorage: async () => ({ settle() {}, release() {} }),
    reserveReplacement: async () => ({ settle() {}, release() {} }),
    reserveBatchReplacement: async () => ({ settle() {}, release() {} }),
    reserveRecipient: async () => ({ settle() {}, release() {} }),
    retireStorage() {},
    retainUncertainCommit: () => assert.fail("Unexpected retention-fixture reconciliation."),
  } satisfies ProtectedAutomationLifecycleAuthority;
  // Native queue/commit/finish retires history; these synthetic results request no model turns.
  for (let index = 0; index < 51; index += 1) {
    const runId = randomUUID();
    // Each run starts in its own fresh chat (#1466).
    const runChatId = randomUUID();
    const now = Date.now();
    const write = (command: Parameters<typeof writeProtectedAutomationLifecycle>[1]) =>
      writeProtectedAutomationLifecycle(stateDir, command, retentionAuthority);
    const queued = await write({
      kind: "queue",
      profileId: id("owner"),
      automationId: research.automationId,
      definitionRevision: Number(research.version),
      contextAccess: "member",
      trigger: "manual",
      scheduledAtMs: now,
      runId,
      now,
    });
    assert.equal(queued.status, "committed");
    assert.equal(
      (
        await write({
          kind: "start",
          profileId: id("owner"),
          automationId: research.automationId,
          runId,
          chatId: runChatId,
          now,
        })
      ).status,
      "committed",
    );
    const result = await commitProtectedAutomationFinishedResult(
      stateDir,
      {
        automationId: research.automationId,
        definitionRevision: Number(research.version),
        centralOwnerProfileId: id("owner"),
        jobId: research.automationId,
        runAtMs: now,
        runId,
        completedAtMs: now + 1,
        automationName: "Research",
        privateFinalText: "Synthetic retention-only result.",
        transcript: {
          sessionKey: nativeChats.scope(retentionAuthority, runChatId).sessionKey,
          sessionId: runChatId,
        },
      },
      retentionAuthority,
    );
    assert.equal(result.status, "created");
    if (result.status !== "created") {
      assert.fail("The retention fixture must commit its native result.");
    }
    assert.equal(
      (
        await write({
          kind: "finish",
          profileId: id("owner"),
          automationId: research.automationId,
          runId,
          now: now + 1,
          outcome: { status: "succeeded", resultId: result.id },
        })
      ).status,
      "committed",
    );
  }
  assert.equal(
    (await invoke(`/automations/${research.automationId}/runs/${originalResultId}`)).status,
    404,
    "The original full report must actually be pruned.",
  );
  const retainedHistory = await ok(
    await invoke(`/automations/${research.automationId}/run-history`),
  );
  assert.equal(
    retainedHistory.runs.some((run: { resultId?: string }) => run.resultId === originalResultId),
    false,
    "Recovery must not depend on the bounded native lifecycle history.",
  );
  await restart();
  assert.deepEqual(canonical.errors, []);
  assert.equal(canonical.requests.length, 4);
  const { outcomes } = await ok(await invoke("/research/outcomes"));
  assert.equal(outcomes.length, 1);
  const outcome = outcomes[0];
  assert.equal(outcome.topicId, "scheduled-ready");
  assert.equal(outcome.outcome, "evidence-completed");
  assert.equal(outcome.summary, "Synthetic evidence answers the recorded question.");
  assert.equal(outcome.main, undefined);
  const { chat } = await ok(await invoke(`/chats/${main.id}`));
  const card = chat.messages.find(
    (message: ProtectedMessage) => message.automationAlert?.resultId === originalResultId,
  );
  assert.ok(card);
  assert.equal(card.automationAlert.topicId, outcome.topicId);
  assert.equal(
    card.text,
    `**From Research: ${outcome.title}**\n\nSynthetic queued Research finding.`,
  );
  assert.equal(
    chat.messages.filter(
      (message: ProtectedMessage) => message.automationAlert?.resultId === originalResultId,
    ).length,
    1,
  );
  assert.equal(canonical.stagedOperations.length, 2);
  const journal = await nativeChats.read(ledgerAuthority, main.id);
  assert.ok(!journal.messages.some(({ automationAlert }) => automationAlert));
  const [receipt] = await listProtectedMainPosts(stateDir, ledgerAuthority, {
    chatId: main.id,
    postId: card.id,
    limit: 1,
  });
  assert.ok(receipt);
  const linkedChat = (await ok(await invoke(`/chats/${linked.id}`))).chat;
  const updates = linkedChat.messages.filter(
    (message: ProtectedMessage) => message.text === "Synthetic queued linked Research finding.",
  );
  assert.equal(updates.length, 1);
  const [linkedReceipt] = await listProtectedMainPosts(stateDir, ledgerAuthority, {
    chatId: linked.id,
    postId: updates[0].id,
    limit: 1,
  });
  assert.ok(linkedReceipt);
  assert.equal(linkedReceipt.message.postSource?.kind, "automation");
  assert.deepEqual((await ok(await invoke("/research/topics"))).topics, []);
  await restart();
  assert.deepEqual((await ok(await invoke("/research/outcomes"))).outcomes, outcomes);
  assert.equal(canonical.requests.length, 4, "Recovery cannot rerun successful research.");
});

void test("native Research fences deleted and replaced linked destinations independently of the Research outcome", async (t) => {
  const { invoke, ok, restart, canonical, id, main, linked, nativeChats } =
    await pendingLinkedResearch(t);
  const current = await ok(await invoke(`/chats/${linked.id}`));
  await ok(
    await invoke(`/chats/${linked.id}`, {
      method: "DELETE",
      headers: { "if-match": current.chat.version },
    }),
    200,
  );
  for (const replaced of [false, true]) {
    if (replaced) {
      await nativeChats.create(
        { profileId: id("owner"), assertCurrent() {} },
        "Synthetic replacement",
        "grogu",
        undefined,
        undefined,
        { chatId: linked.id, kind: "reply" },
      );
    }
    await restart();
    assert.equal(canonical.requests.length, 4);
    assert.equal((await ok(await invoke("/research/outcomes"))).outcomes.length, 1);
    assert.deepEqual((await ok(await invoke("/research/topics"))).topics, []);
    const mainMessages = (await ok(await invoke(`/chats/${main.id}`))).chat.messages;
    assert.equal(
      mainMessages.filter(
        (message: ProtectedMessage) => message.automationAlert?.topicId === "scheduled-ready",
      ).length,
      1,
    );
    if (replaced) {
      assert.deepEqual((await ok(await invoke(`/chats/${linked.id}`))).chat.messages, []);
    } else {
      assert.equal((await invoke(`/chats/${linked.id}`)).status, 404);
    }
  }
});

void test("native member removal fences pending linked Research and preserves another member", async (t) => {
  const { call, ok, restart, canonical, stateDir, id, removeMember } =
    await pendingLinkedResearch(t);
  const recipient = (
    route: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call("recipient", route, init);
  const research = await ok(await recipient("/research"));
  await ok(
    await recipient(`/automations/${research.automationId}`, {
      method: "PATCH",
      headers: { "if-match": research.version },
      body: { enabled: false },
    }),
  );
  const { chat } = await ok(await recipient("/chats", { method: "POST", body: {} }));
  const intake = await recipient(`/chats/${chat.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "A separate synthetic question." },
  });
  assert.equal(intake.status, 200);
  assert.equal((await intake.text()).includes('"type":"error"'), false);
  const retainedTopics = await ok(await recipient("/research/topics"));
  assert.equal(retainedTopics.topics.length, 1);
  await removeMember("owner");
  await restart();
  assert.equal((await call("owner", "/research/topics", {})).status, 401);
  assert.deepEqual(await ok(await recipient("/research/topics")), retainedTopics);
  assert.equal(canonical.requests.length, 4, "Retirement must not rerun committed Research.");
  for (const lane of ["member", "isolated"] as const) {
    await assert.rejects(stat(protectedResearchDatabasePath(stateDir, id("owner"), lane)), {
      code: "ENOENT",
    });
  }
});

void test("isolated child files and widget promotion stay within their run", async (t) => {
  const { usersRoot, encryption, id } = await createSharingFixture(t);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: 4096,
    encryption,
  });
  t.after(() => files.dispose());
  const run = randomUUID();
  const child = randomUUID();
  const other = randomUUID();
  const childFiles = restrictChatFiles(files, new Set([child]));
  const promotionFiles = restrictChatFiles(files, new Set([run, child]));
  await files.write(`chats/${run}/private.txt`, "run");
  await files.write(`chats/${other}/private.txt`, "other");
  await files.write("member-memory/memory/private.txt", "memory");
  await childFiles.write(`chats/${child}/widget`, "widget");
  for (const name of [
    `chats/${run}/private.txt`,
    `chats/${other}/private.txt`,
    "member-memory/memory/private.txt",
  ]) {
    assert.throws(() => childFiles.readText(name), /unavailable/u);
  }
  assert.throws(() => promotionFiles.readText(`chats/${other}/private.txt`), /unavailable/u);
  assert.throws(
    () => promotionFiles.move(`chats/${child}/widget`, `chats/${other}/widget`),
    /unavailable/u,
  );
  await promotionFiles.move(`chats/${child}/widget`, `chats/${run}/widget`);
  assert.equal(await files.readText(`chats/${run}/widget`), "widget");
  const working = chatWorkingFiles(childFiles);
  await working.write(`chats/${child}/web-fetch/source.txt`, "Internal fetched content");
  assert.equal(
    await files.readText(`chats/${child}/working/web-fetch/source.txt`),
    "Internal fetched content",
  );
  await assert.rejects(files.stat(`chats/${child}/web-fetch/source.txt`));
  assert.equal(
    await working.readText(`chats/${child}/web-fetch/source.txt`),
    "Internal fetched content",
  );
  assert.throws(() => working.readText(`chats/${other}/web-fetch/source.txt`), /unavailable/u);
});

void test("chat downloads serve the original HEIC bytes with their detected image type", async (t) => {
  const { call, ok, stateDir, id } = await createSharingFixture(t);
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const filename = `attachment-${randomUUID()}.heic`;
  // The download sniffs the container brand. It does not decode the image.
  const bytes = Buffer.from("000000186674797068656963000000006d69663168656963", "hex");
  const files = await createAuthorizedUserFiles({
    usersRoot: await openProtectedMemberFilesRoot(stateDir),
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: 4096,
  });
  try {
    await files.write(`chats/${chat.id}/${filename}`, bytes);
  } finally {
    files.dispose();
  }
  const download = await call("owner", `/files/${chat.id}~${filename}`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "image/heic");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
});

void test("chat activity and controls follow the profile across Access sessions", async (t) => {
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<AbortSignal>();
  const finishStop = Promise.withResolvers<void>();
  const firstStopping = Promise.withResolvers<AbortSignal>();
  const finishFirstStop = Promise.withResolvers<void>();
  const automationReady = Promise.withResolvers<void>();
  const finishAutomation = Promise.withResolvers<void>();
  const automationSaved = Promise.withResolvers<void>();
  const steer = t.mock.fn(async (_input: { id: string; text: string }) => {});
  const { call, ok, id, restart } = await createSharingFixture(t, async (turn) => {
    if (turn.automationContextAccess !== undefined) {
      automationReady.resolve();
      await finishAutomation.promise;
      turn.decideNotification?.(false);
      const save = publishSyntheticReply(turn, "Private automation reply");
      automationSaved.resolve(save);
      await save;
      return true;
    }
    if (turn.input.text === "Stop before the first save") {
      firstStopping.resolve(turn.signal);
      await finishFirstStop.promise;
      turn.signal.throwIfAborted();
    }
    if (turn.input.text === "Stop this reply") {
      stopping.resolve(turn.signal);
      await finishStop.promise;
      turn.signal.throwIfAborted();
    }
    assert.ok(turn.steering);
    const unbind = turn.steering.bind({
      send: steer,
      async withdraw() {
        return true;
      },
      async stop() {
        return false;
      },
    });
    try {
      const publish = await admitSyntheticReply(turn);
      ready.resolve();
      await finish.promise;
      await publish("Saved device reply");
    } finally {
      unbind();
    }
    return true;
  });
  const secondSession = { "x-test-login": "second-owner-device" };
  const otherDevice = (route: string, init?: Parameters<typeof call>[2]) =>
    call("owner", route, { ...init, headers: { ...secondSession, ...init?.headers } });
  assert.equal((await otherDevice("/chat-activity")).status, 401);
  assert.equal((await ok(await otherDevice("/me"))).capabilities.chatActivity, true);
  const readActivity = async () => {
    const body: unknown = await ok(await otherDevice("/chat-activity"));
    assert.ok(Value.Check(ProtectedChatActivitySchema, body));
    return body;
  };
  const idle = await readActivity();
  assert.deepEqual(idle.running, []);
  assert.deepEqual(await readActivity(), idle);
  const outsider = await ok(await call("outsider", "/chat-activity"));
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  assert.notEqual((await readActivity()).revision, idle.revision);
  const route = `/chats/${chat.id}`;
  const { share } = await ok(await call("owner", `${route}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const start = (chatRoute: string, text: string, requestId = randomUUID()) =>
    call("owner", `${chatRoute}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic", requestId },
    });
  const requestId = randomUUID();
  const reply = await start(route, "Reply visible on laptop", requestId);
  assert.equal(reply.status, 200);
  const stream = reply.text();
  let renameRevision: string;
  try {
    await Promise.race([ready.promise, stream.then((text) => assert.fail(text))]);
    const active = await readActivity();
    assert.equal(active.running.length, 1);
    const run = active.running[0]!;
    assert.equal(run.chatId, chat.id);
    assert.deepEqual(run.message, {
      text: "Reply visible on laptop",
      createdAt: run.startedAt,
      requestId,
    });
    assert.deepEqual((await ok(await otherDevice(route))).activeRun, { id: run.id });
    assert.deepEqual(
      (await ok(await otherDevice("/chats"))).chats.find(
        (summary: { id: string }) => summary.id === chat.id,
      ).activeRun,
      { id: run.id },
    );
    assert.deepEqual(await ok(await call("outsider", "/chat-activity")), outsider);
    const staleProfile = await call("outsider", "/chat-activity", {
      headers: { "x-grogu-profile": id("owner") },
    });
    assert.equal(staleProfile.status, 403);
    assert.equal((await staleProfile.json()).error.code, "profile_mismatch");
    assert.deepEqual((await ok(await call("recipient", "/chat-activity"))).running, []);
    const control = `${route}/runs/${run.id}`;
    const steerRequest = {
      method: "POST",
      body: { id: randomUUID(), text: "Steer from the laptop" },
    };
    assert.equal((await call("outsider", `${control}/steer`, steerRequest)).status, 404);
    assert.equal((await call("recipient", `${control}/stop`, { method: "POST" })).status, 404);
    assert.deepEqual(await ok(await otherDevice(`${control}/steer`, steerRequest)), {
      queued: true,
    });
    const withdraw = `${control}/steer/${steerRequest.body.id}`;
    assert.equal((await call("outsider", withdraw, { method: "DELETE" })).status, 404);
    assert.equal((await otherDevice(withdraw, { method: "DELETE" })).status, 204);
    assert.equal(steer.mock.callCount(), 1);
    assert.equal(steer.mock.calls[0]?.arguments[0].text, steerRequest.body.text);
    await ok(
      await otherDevice(`${route}/title`, {
        method: "PATCH",
        headers: { "if-match": chat.version },
        body: { title: "Title from laptop" },
      }),
    );
    const renamed = await readActivity();
    assert.notEqual(renamed.revision, active.revision);
    assert.deepEqual(renamed.running, active.running);
    renameRevision = renamed.revision;
  } finally {
    finish.resolve();
  }
  assert.match(await stream, /"type":"done"/u);
  const saved = await readActivity();
  assert.deepEqual(saved.running, []);
  assert.notEqual(saved.revision, renameRevision);
  const detail = await ok(await otherDevice(route));
  assert.equal(detail.chat.title, "Title from laptop");
  assert.equal(detail.chat.messages.at(-1)?.text, "Saved device reply");

  const { chat: side } = await ok(
    await call("owner", `${route}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  const sideRoute = `/chats/${side.id}`;
  const sideResponse = await start(sideRoute, "Stop this reply");
  assert.equal(sideResponse.status, 200);
  const sideStream = sideResponse.text();
  try {
    const signal = await Promise.race([
      stopping.promise,
      sideStream.then((text) => assert.fail(text)),
    ]);
    const active = await readActivity();
    assert.deepEqual(
      active.running.map(({ chatId }) => chatId),
      [side.id],
    );
    const control = `${sideRoute}/runs/${active.running[0]!.id}/stop`;
    assert.deepEqual(await ok(await otherDevice(control, { method: "POST" })), { stopped: true });
    assert.equal(signal.aborted, true);
  } finally {
    finishStop.resolve();
  }
  await sideStream;

  const firstResponse = call("owner", "/first-turns", {
    method: "POST",
    body: {
      text: "Stop before the first save",
      provider: "sparky",
      model: "synthetic",
      requestId: randomUUID(),
    },
  });
  let newChatId: string;
  try {
    const signal = await Promise.race([
      firstStopping.promise,
      firstResponse.then((response) =>
        assert.fail(`First turn returned HTTP ${response.status} before reaching the fixture`),
      ),
    ]);
    const first = (await readActivity()).running[0];
    assert.ok(first);
    newChatId = first.chatId;
    assert.equal((await otherDevice(`/chats/${first.chatId}`)).status, 404);
    assert.deepEqual(
      await ok(
        await otherDevice(`/chats/${first.chatId}/runs/${first.id}/stop`, { method: "POST" }),
      ),
      { stopped: true },
    );
    assert.equal(signal.aborted, true);
  } finally {
    finishFirstStop.resolve();
  }
  await (await firstResponse).text();
  assert.equal((await otherDevice(`/chats/${newChatId}`)).status, 404);
  const settled = await readActivity();
  assert.deepEqual(settled.running, []);
  await restart();
  const restarted = await readActivity();
  assert.notEqual(restarted.revision, settled.revision);
  assert.deepEqual(restarted.running, []);
  const { automation } = await ok(
    await otherDevice("/automations", {
      method: "POST",
      body: {
        name: "Private fixture",
        instructions: "Keep the result in run history.",
        whenToNotify: "Never notify.",
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 86_400_000 },
      },
    }),
    201,
  );
  const beforeAutomation = await readActivity();
  await ok(await otherDevice(`/automations/${automation.id}/run`, { method: "POST" }), 202);
  try {
    await automationReady.promise;
    assert.deepEqual(await readActivity(), beforeAutomation);
  } finally {
    finishAutomation.resolve();
  }
  await automationSaved.promise;
  assert.deepEqual(await readActivity(), beforeAutomation);
  await ok(await otherDevice("/logout", { method: "POST" }), 204);
  assert.equal((await otherDevice("/chat-activity")).status, 401);
  assert.equal((await call("owner", "/chat-activity")).status, 200);
});

void test("reply stream rejoins across Access sessions without waiting for stalled readers", async (t) => {
  const ready = Promise.withResolvers<void>();
  const sendLive = Promise.withResolvers<void>();
  const liveSent = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const load = "x".repeat(1024);
  const savedReply = "first second";
  const steeringId = randomUUID();
  const steeringText = "Check one more detail.";
  const sources = [
    { title: "First source", url: "https://example.test/first" },
    { title: "Second source", url: "https://example.test/second" },
  ];
  const { call, ok, errorCode } = await createSharingFixture(t, async (turn) => {
    const publish = await admitSyntheticReply(turn);
    await turn.delta("first");
    await turn.delta(" second");
    await turn.reasoning("thinking");
    await turn.reasoning(" now");
    for (const source of sources) {
      await turn.sources([source]);
    }
    assert.ok(turn.answerReady);
    turn.answerReady();
    const steering = turn.steering;
    assert.ok(steering);
    const unbind = steering.bind({
      async send(input) {
        steering.taken(input.id, input.requestedAt);
      },
      async withdraw() {
        return false;
      },
      async stop() {
        return false;
      },
    });
    try {
      ready.resolve();
      await sendLive.promise;
      for (let i = 0; i < 300; i++) {
        await turn.reasoning(load);
      }
      liveSent.resolve();
      await finish.promise;
      await publish(savedReply, undefined, {
        takeSteering: [{ id: steeringId, text: steeringText }],
      });
    } finally {
      unbind();
    }
    return true;
  });
  const device = (login: string, route: string, method?: string) =>
    call("owner", route, { headers: { "x-test-login": login }, method });
  assert.equal((await ok(await device("laptop", "/me"))).capabilities.runStream, true);
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const route = `/chats/${chat.id}`;
  const { share } = await ok(await call("owner", `${route}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const post = await call("owner", `${route}/turns`, {
    method: "POST",
    body: { text: "A reply across devices", provider: "sparky", model: "synthetic" },
  });
  assert.equal(post.status, 200);
  const original = post.body!.getReader();
  const decoder = new TextDecoder();
  const parse = (text: string) =>
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const event: unknown = JSON.parse(line);
        assert.ok(Value.Check(ProtectedTurnEventSchema, event), line);
        assert.ok(event.seq);
        return event;
      });
  const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const item = await reader.read();
    assert.ok(!item.done);
    return parse(decoder.decode(item.value));
  };
  const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const events = [];
    for (;;) {
      const item = await reader.read();
      if (item.done) {
        return events;
      }
      events.push(...parse(decoder.decode(item.value)));
    }
  };
  try {
    const [start] = await read(original);
    const [first] = await read(original);
    assert.ok(start?.type === "start");
    assert.deepEqual(first, { type: "delta", seq: 2, text: "first" });
    assert.ok(first?.seq);
    await ready.promise;
    const runRoute = `${route}/runs/${start.runId}`;
    const streamRoute = `${runRoute}/stream`;
    for (const member of ["outsider", "recipient"] as const) {
      assert.equal((await call(member, streamRoute)).status, 404);
    }
    assert.equal((await device("laptop", `${streamRoute}?after=-1`)).status, 400);
    assert.deepEqual(
      await ok(
        await call("owner", `${runRoute}/steer`, {
          method: "POST",
          body: { id: steeringId, text: steeringText },
        }),
      ),
      { queued: true },
    );
    const join = async (cursor: number, login = "laptop") => {
      const response = await device(login, `${streamRoute}?after=${cursor}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/u);
      return response.body!.getReader();
    };
    const live = await join(0);
    const sourceEvents = sources.map((source, i) => ({
      type: "sources",
      seq: i + 6,
      sources: [source],
    }));
    const answerReady = { type: "answer-ready", seq: 8 };
    assert.deepEqual(await read(live), [
      start,
      { type: "delta", seq: 3, text: "first second" },
      { type: "reasoning", seq: 5, text: "thinking now" },
      ...sourceEvents,
      answerReady,
    ]);
    const disconnected = await join(first.seq);
    assert.deepEqual(await read(disconnected), [
      { type: "delta", seq: 3, text: " second" },
      { type: "reasoning", seq: 5, text: "thinking now" },
      ...sourceEvents,
      answerReady,
    ]);
    await disconnected.cancel();
    const resumed = await join(answerReady.seq);
    const stalled = await join(0);
    await ok(await device("another-device", "/me"));
    const revoked = await join(answerReady.seq, "another-device");
    await ok(await device("another-device", "/logout", "POST"), 204);
    await assert.rejects(revoked.read(), /access_lost/u);
    await ok(await device("late-device", "/me"));
    const pending = Promise.all([drain(live), drain(resumed)]);
    sendLive.resolve();
    await liveSent.promise;
    const unread = await join(answerReady.seq + 299, "late-device");
    finish.resolve();
    const [joinedTail, resumedTail] = await pending;
    const originalTail = await drain(original);
    assert.deepEqual(joinedTail, originalTail.slice(6));
    assert.deepEqual(resumedTail, joinedTail);
    assert.equal(joinedTail.length, 301);
    const done = joinedTail.at(-1);
    assert.ok(done?.type === "done");
    assert.deepEqual(done.takenSteeringIds, [steeringId]);
    assert.ok(joinedTail.every((event, i) => event.seq === i + answerReady.seq + 1));
    await assert.rejects(stalled.read(), /slow_reader/u);
    const ended = await device("laptop", streamRoute);
    assert.equal(ended.status, 409);
    assert.equal(await errorCode(ended), "run_stream_ended");
    await ok(await device("late-device", "/logout", "POST"), 204);
    await assert.rejects(unread.read(), /access_lost/u);
    const saved = (await ok(await device("laptop", route))).chat.messages.at(-1);
    assert.equal(saved.text, savedReply);
    assert.equal(done.replyMessageId, saved.id);
  } finally {
    sendLive.resolve();
    finish.resolve();
  }
});

void test("chat links grant live read-only access until revoked", async (t) => {
  const sideChoice = "Which room?\n\n```options\nHold Cedar\nHold Birch\n```";
  const firstReplyReady = Promise.withResolvers<void>();
  const finishFirstReply = Promise.withResolvers<void>();
  const renameReady = Promise.withResolvers<void>();
  const finishRename = Promise.withResolvers<void>();
  const finishSecondReply = Promise.withResolvers<void>();
  const {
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
  } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "First synthetic question") {
        const publish = await admitSyntheticReply(turn);
        firstReplyReady.resolve();
        await finishFirstReply.promise;
        await publish("Synthetic reply to First synthetic question");
        return true;
      }
      if (turn.input.text === "Second synthetic question") {
        await finishSecondReply.promise;
      }
      if (turn.input.text === "Side question") {
        await publishSyntheticReply(turn, sideChoice);
        return true;
      }
      return undefined;
    },
    undefined,
    {
      async revalidateIdentity(request) {
        if (request.headers.has("x-synthetic-hold-rename")) {
          renameReady.resolve();
          await finishRename.promise;
        }
      },
    },
  );

  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const turn = async (text: string, replyTo?: ProtectedReplyPost) => {
    const response = await call("owner", `/chats/${chat.id}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic", replyTo },
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  const ownerFiles = await createAuthorizedUserFiles({
    usersRoot,
    profileId: id("owner"),
    assertCurrent() {},
    maxBytes: 4096,
    encryption,
  });
  try {
    await ownerFiles.write(`${chatArtifactsDirectory(chat.id)}/notes.txt`, "Synthetic notes");
  } finally {
    ownerFiles.dispose();
  }
  const rename = (version: string, title: string, headers?: Record<string, string>) =>
    call("owner", `/chats/${chat.id}/title`, {
      method: "PATCH",
      body: { title },
      headers: { "if-match": version, ...headers },
    });
  const firstTurn = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { text: "First synthetic question", provider: "sparky", model: "synthetic" },
  });
  assert.equal(firstTurn.status, 200);
  const firstStream = firstTurn.text();
  try {
    await Promise.race([
      firstReplyReady.promise,
      firstStream.then((stream) => assert.fail(`Reply finished before rename: ${stream}`)),
    ]);
    const renamed = await ok(await rename(chat.version, "Manual first title"));
    assert.equal(renamed.chat.title, "Manual first title");
    assert.equal(renamed.chat.version, String(renamed.chat.updatedAt));
  } finally {
    finishFirstReply.resolve();
  }
  assert.match(await firstStream, /"type":"done"/u);
  const { chat: firstSaved } = await ok(await call("owner", `/chats/${chat.id}`));
  assert.equal(firstSaved.title, "Manual first title");
  assert.equal(firstSaved.messages.at(-1)?.text, "Synthetic reply to First synthetic question");
  const upload = (name: string, text: string) => {
    const form = new FormData();
    form.set(
      "turn",
      JSON.stringify({
        provider: "sparky",
        model: "synthetic",
        requestId: randomUUID(),
        text: "",
      }),
    );
    form.append("file", new File([text], name, { type: "text/plain" }));
    return form;
  };
  const attached = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: upload("private.txt", "Synthetic protected document"),
  });
  assert.match(await attached.text(), /"type":"done"/u);
  const attachmentView = await ok(await call("owner", `/chats/${chat.id}`, {}));
  const attachment = attachmentView.chat.messages.find(
    (message: { attachments?: unknown }) => message.attachments,
  ).attachments[0];
  const previousLimit = storageLimits.userBytes;
  storageLimits.userBytes = 1;
  const quotaDenied = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: upload("quota.txt", "Hello"),
  });
  assert.equal(quotaDenied.status, 413);
  assert.equal(await errorCode(quotaDenied), "quota_exceeded");
  storageLimits.userBytes = previousLimit;

  const development = await call("development", `/shares/${"a".repeat(43)}/claim`, {
    method: "POST",
  });
  assert.equal(development.status, 403);
  assert.equal(await errorCode(development), "sharing_unavailable");

  assert.deepEqual(await ok(await call("owner", `/chats/${chat.id}/share`)), { share: null });
  const created = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  assert.ok(Value.Check(ProtectedChatShareResponseSchema, created));
  const share = created.share;
  assert.ok(share);
  assert.match(share.id, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(share.path, `/s/${share.id}`);
  assert.deepEqual(share.recipients, []);
  const again = await ok(await call("owner", `/chats/${chat.id}/share`));
  assert.equal(again.share.id, share.id);
  assert.equal((await call("recipient", `/chats/${chat.id}/share`)).status, 404);

  const shared = `/shared/chats/${id("owner")}/${chat.id}`;
  assert.equal((await call("recipient", shared)).status, 404);
  assert.equal((await call("recipient", `${shared}/files/${attachment.id}`, {})).status, 404);
  const claim = (member: Member, shareId: string) =>
    call(member, `/shares/${shareId}/claim`, { method: "POST" });
  const claimed = await ok(await claim("recipient", share.id));
  assert.ok(Value.Check(ProtectedShareClaimResponseSchema, claimed));
  assert.deepEqual(claimed, {
    access: "recipient",
    chat: {
      id: chat.id,
      title: claimed.chat.title,
      updatedAt: claimed.chat.updatedAt,
      owner: { personId: id("owner"), displayName: "Synthetic Owner" },
    },
  });
  assert.equal((await ok(await claim("owner", share.id))).access, "owner");
  assert.deepEqual(await ok(await claim("recipient", share.id)), claimed);

  const read = await ok(await call("recipient", shared));
  assert.ok(Value.Check(ProtectedSharedChatResponseSchema, read));
  assert.deepEqual(read.owner, { personId: id("owner"), displayName: "Synthetic Owner" });
  assert.match(JSON.stringify(read.chat.messages), /Synthetic reply to First synthetic question/u);
  const sharedAttachments = await ok(await call("recipient", shared, {}));
  assert.deepEqual(
    sharedAttachments.chat.messages.find(
      (message: { attachments?: unknown }) => message.attachments,
    ).attachments,
    [attachment],
  );
  assert.equal(
    await (await call("recipient", `${shared}/files/${attachment.id}`, {})).text(),
    "Synthetic protected document",
  );
  assert.equal((await call("outsider", `${shared}/files/${attachment.id}`, {})).status, 404);
  assert.equal((await call("recipient", `/files/${attachment.id}`, {})).status, 404);
  const firstAnswer = read.chat.messages.find(({ role }) => role === "assistant");
  assert.ok(firstAnswer);
  const secondReply = turn("Second synthetic question", {
    postId: firstAnswer.id,
    text: firstAnswer.text,
  });
  const racingRename = rename(attachmentView.chat.version, "Renamed during save", {
    "x-synthetic-hold-rename": "1",
  });
  try {
    await Promise.race([
      renameReady.promise,
      racingRename.then(() => assert.fail("Rename finished before the reply could save.")),
    ]);
    finishSecondReply.resolve();
    await secondReply;
  } finally {
    finishSecondReply.resolve();
    finishRename.resolve();
  }
  const raced = await ok(await racingRename);
  assert.equal(raced.chat.title, "Renamed during save");
  assert.equal(raced.chat.messages.at(-1)?.text, "Synthetic reply to Second synthetic question");
  const readAgain = await ok(await call("recipient", shared));
  assert.ok(Value.Check(ProtectedSharedChatResponseSchema, readAgain));
  assert.match(
    JSON.stringify(readAgain.chat.messages),
    /Synthetic reply to Second synthetic question/u,
  );
  assert.equal(readAgain.chat.messages.at(-2)?.replyToPostId, firstAnswer.id);
  assert.equal(readAgain.chat.title, "Renamed during save");

  // Returning a reply does not grant access to its source side chat.
  // Sending a reply to the main chat writes through the process-wide state directory.
  const ambientStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  t.after(() => {
    process.env.OPENCLAW_STATE_DIR = ambientStateDir;
  });
  const { chat: side } = await ok(
    await call("owner", `/chats/${chat.id}/side`, {
      method: "POST",
      body: { requestId: randomUUID() },
    }),
    201,
  );
  const sideTurn = await call("owner", `/chats/${side.id}/turns`, {
    method: "POST",
    body: { text: "Side question", provider: "sparky", model: "synthetic" },
  });
  assert.equal(sideTurn.status, 200);
  await sideTurn.text();
  const sideReply = (await ok(await call("owner", `/chats/${side.id}`, {}))).chat.messages
    .toReversed()
    .find((message: { role: string }) => message.role === "assistant");
  assert.equal(sideReply.text, sideChoice);
  await ok(
    await call("owner", `/chats/${side.id}/side/return`, {
      method: "POST",
      body: { requestId: randomUUID(), messageIds: [sideReply.id] },
    }),
  );
  const returned = (await ok(await call("owner", `/chats/${chat.id}`, {}))).chat.messages.at(-1);
  assert.deepEqual(returned.sideNote, { chatId: side.id, title: "Side chat" });
  const sharedReply = (await ok(await call("recipient", shared, {}))).chat.messages.at(-1);
  assert.equal(sharedReply.text, "Which room?\n\nHold Cedar\nHold Birch");
  assert.deepEqual(sharedReply.sideNote, returned.sideNote);
  assert.equal((await call("recipient", `/shared/chats/${id("owner")}/${side.id}`)).status, 404);

  const artifacts = await ok(await call("recipient", `${shared}/artifacts`));
  assert.deepEqual(
    artifacts.artifacts.map((artifact: { kind: string; name: string; chatIds: string[] }) => [
      artifact.kind,
      artifact.name,
      artifact.chatIds,
    ]),
    [["file", "notes.txt", [chat.id]]],
  );
  const download = await call("recipient", `${shared}/files/${chat.id}~notes.txt`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "Synthetic notes");
  assert.equal((await call("recipient", `${shared}/files/${chat.id}~missing.txt`)).status, 404);
  assert.equal((await call("outsider", shared)).status, 404);
  assert.equal((await call("outsider", `${shared}/files/${chat.id}~notes.txt`)).status, 404);
  const listed = await ok(await call("recipient", "/shared/chats"));
  assert.ok(Value.Check(ProtectedSharedChatsResponseSchema, listed));
  assert.deepEqual(
    listed.chats.map((entry: { id: string }) => entry.id),
    [chat.id],
  );
  assert.deepEqual((await ok(await call("outsider", "/shared/chats"))).chats, []);

  // Grants are read-only: owner routes stay owner-scoped.
  for (const [pathname, method, body] of [
    [`/chats/${chat.id}`, "GET", undefined],
    [`/chats/${chat.id}/turns`, "POST", { text: "Hi", provider: "sparky", model: "synthetic" }],
    [`/chats/${chat.id}/title`, "PATCH", { title: "Taken" }],
    [`/chats/${chat.id}/share`, "DELETE", undefined],
    [`/files/${chat.id}~notes.txt`, "GET", undefined],
  ] as const) {
    assert.equal((await call("recipient", pathname, { method, body })).status, 404, pathname);
  }

  // The exported access owner agrees with the routes.
  const member = (name: Member) => ({ profileId: id(name), assertCurrent() {} });
  const target = { ownerProfileId: id("owner"), chatId: chat.id };
  const access = { stateDir, chats };
  assert.equal(await canMemberReadChat(access, member("recipient"), target), true);
  assert.equal(await canMemberReadChat(access, member("owner"), target), true);
  assert.equal(await canMemberReadChat(access, member("outsider"), target), false);
  assert.equal(
    await canMemberReadChatArtifact(access, member("recipient"), {
      ...target,
      kind: "file",
      id: `${chat.id}~notes.txt`,
    }),
    true,
  );
  assert.equal(
    await canMemberReadChatArtifact(access, member("recipient"), {
      ...target,
      kind: "file",
      id: `${randomUUID()}~notes.txt`,
    }),
    false,
  );

  // Renaming keeps the link and every grant.
  const renamed = await ok(await rename(raced.chat.version, "Renamed synthetic chat"));
  assert.equal(renamed.chat.messages.at(-1)?.text, returned.text);
  assert.equal(
    (await ok(await call("recipient", "/shared/chats"))).chats[0].title,
    "Renamed synthetic chat",
  );
  assert.equal((await ok(await claim("second", share.id))).chat.title, "Renamed synthetic chat");
  const recipients = (await ok(await call("owner", `/chats/${chat.id}/share`))).share.recipients;
  assert.deepEqual(
    recipients.map((person: { personId: string }) => person.personId).toSorted(),
    [id("recipient"), id("second")].toSorted(),
  );
  const usage = await runProtectedSharing(
    stateDir,
    "protectedSharing.storageUsage",
    4096,
    () => {},
  );
  assert.deepEqual(
    usage.map((entry) => entry.profileId).toSorted(),
    [id("owner"), id("recipient"), id("second")].toSorted(),
  );

  // Removing one recipient rotates the link; the removed member cannot claim it again.
  const rotated = await ok(
    await call("owner", `/chats/${chat.id}/share/recipients/${id("recipient")}`, {
      method: "DELETE",
    }),
  );
  assert.notEqual(rotated.share.id, share.id);
  assert.deepEqual(
    rotated.share.recipients.map((person: { personId: string }) => person.personId),
    [id("second")],
  );
  assert.equal((await call("recipient", shared)).status, 404);
  const reclaim = await claim("recipient", share.id);
  assert.equal((await call("recipient", `${shared}/files/${attachment.id}`, {})).status, 404);
  assert.equal(reclaim.status, 404);
  assert.equal(await errorCode(reclaim), "share_not_found");
  assert.equal((await call("recipient", shared)).status, 404);
  await ok(await call("second", shared));

  // Disabling the link revokes everyone.
  await ok(await call("owner", `/chats/${chat.id}/share`, { method: "DELETE" }), 204);
  assert.equal((await call("second", shared)).status, 404);
  assert.equal((await call("second", `${shared}/files/${attachment.id}`, {})).status, 404);
  assert.deepEqual((await ok(await call("second", "/shared/chats"))).chats, []);
  assert.equal((await claim("second", rotated.share.id)).status, 404);

  // Deleting the chat denies immediately and removes its link.
  const reshared = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  await ok(await claim("second", reshared.share.id));
  const { chat: latest } = await ok(await call("owner", `/chats/${chat.id}`));
  await ok(
    await call("owner", `/chats/${chat.id}`, {
      method: "DELETE",
      headers: { "if-match": latest.version },
    }),
    200,
  );
  assert.equal((await call("second", shared)).status, 404);
  assert.equal((await call("owner", `/files/${attachment.id}`, {})).status, 404);
  assert.equal((await claim("second", reshared.share.id)).status, 404);
  const countRows = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return [
        db.prepare("SELECT count(*) AS count FROM protected_chat_shares").get()?.count,
        db.prepare("SELECT count(*) AS count FROM protected_chat_share_grants").get()?.count,
      ];
    } finally {
      db.close();
    }
  };
  assert.deepEqual(countRows(), [0, 0]);

  // Interrupted cleanup: link rows for a chat the owner no longer has expose nothing and are removed.
  const orphanChat = randomUUID();
  const orphanShare = randomBytes(32).toString("base64url");
  const fixture = new DatabaseSync(databasePath);
  try {
    fixture
      .prepare("INSERT INTO protected_chat_shares VALUES (?, ?, ?, ?)")
      .run(id("owner"), orphanChat, orphanShare, Date.now());
    fixture
      .prepare("INSERT INTO protected_chat_share_grants VALUES (?, ?, ?, ?)")
      .run(id("owner"), orphanChat, id("second"), Date.now());
  } finally {
    fixture.close();
  }
  assert.equal((await call("second", `/shared/chats/${id("owner")}/${orphanChat}`)).status, 404);
  assert.deepEqual((await ok(await call("second", "/shared/chats"))).chats, []);
  assert.deepEqual(countRows(), [0, 0]);

  // Removing either member from Alcove removes their links and grants.
  const { chat: next } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const nextShare = await ok(await call("owner", `/chats/${next.id}/share`, { method: "POST" }));
  await ok(await claim("recipient", nextShare.share.id));
  await ok(await claim("second", nextShare.share.id));
  await ok(
    await call("outsider", "/account/name", {
      method: "PUT",
      body: { displayName: "Synthetic Other" },
    }),
  );
  const pendingShare = async () => {
    const { chat: pending } = await ok(
      await call("outsider", "/chats", { method: "POST", body: {} }),
    );
    return (await ok(await call("outsider", `/chats/${pending.id}/share`, { method: "POST" })))
      .share;
  };
  const firstPending = await pendingShare();
  storageLimits.globalBytes = (await globalUsage()) + storageEntryOverheadBytes / 2;
  assert.equal((await claim("second", firstPending.id)).status, 413);
  await removeMember("recipient");
  assert.deepEqual(countRows(), [2, 1]);
  assert.equal((await claim("second", nextShare.share.id)).status, 404);
  await ok(await call("second", `/shared/chats/${id("owner")}/${next.id}`));
  await t.test(
    "member removal immediately releases a removed recipient's grant quota",
    async () => {
      await ok(await claim("second", firstPending.id));
    },
  );
  storageLimits.globalBytes = 50_000_000;
  await removeMember("owner");
  assert.equal((await call("second", `/shared/chats/${id("owner")}/${next.id}`)).status, 404);
  assert.deepEqual(
    (await ok(await call("second", "/shared/chats"))).chats.map(
      (item: { owner: { personId: string } }) => item.owner.personId,
    ),
    [id("outsider")],
  );
  assert.deepEqual(countRows(), [1, 1]);
});

void test("legacy public automation data remains private at the HTTP boundary", async (t) => {
  const runChatId = randomUUID();
  let checkedToolHistory = false;
  const { stateDir, databasePath, chats, call, ok, errorCode, id, restart } =
    await createSharingFixture(t, async (turn) => {
      const access = turn.sessionAccess;
      for (const action of ["history", "search"] as const) {
        assert.equal(
          await access.resolve({
            action,
            requesterSessionKey: turn.target.sessionKey,
            reference: runChatId,
          }),
          undefined,
        );
      }
      assert.ok(access.readTranscript);
      await assert.rejects(
        access.readTranscript(
          chats.scope({ profileId: id("owner"), assertCurrent() {} }, runChatId).sessionKey,
          runChatId,
        ),
        { code: "chat_conflict" },
      );
      checkedToolHistory = true;
    });
  const catalog = await ok(await call("owner", "/automations/catalog"));
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic legacy automation",
        instructions: "Summarize synthetic material.",
        whenToNotify: "Only when useful.",
        agentId: catalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  await runProtectedSharing(
    stateDir,
    "protectedSharing.publishAutomation",
    {
      profileId: id("owner"),
      automationId: automation.id,
      now: 1_000,
      storageOverheadBytes: storageEntryOverheadBytes,
    },
    () => {},
  );
  seedLegacyPublication(databasePath, automation.id, id("recipient"));

  const runId = randomUUID();
  const run = await commitProtectedAutomationFinishedResult(
    stateDir,
    {
      automationId: automation.id,
      definitionRevision: Number(automation.version),
      centralOwnerProfileId: id("owner"),
      jobId: automation.id,
      runAtMs: 1_000,
      runId,
      completedAtMs: 2_000,
      automationName: automation.name,
      privateFinalText: "Synthetic legacy result.",
      notify: true,
      transcript: { sessionKey: "synthetic-session-key", sessionId: randomUUID() },
    },
    {
      profileId: id("owner"),
      revalidate: async () => {},
      assertCurrent: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
      retainUncertainCommit: () => {},
    },
  );
  assert.equal(run.status, "created");
  if (run.status !== "created") {
    throw new Error("Synthetic legacy run was not stored.");
  }

  const ownerAuthority = { profileId: id("owner"), assertCurrent() {} };
  await chats.create(ownerAuthority, automation.name, automation.agentId, undefined, {
    chatId: runChatId,
    automationId: automation.id,
  });
  const scope = chats.scope(ownerAuthority, runChatId);
  await patchSessionEntryCore(scope, () => ({ protectedSdkJournalPending: undefined }));
  await appendTranscriptMessages(
    { ...scope, sessionId: runChatId },
    { messages: [{ message: { role: "user", content: "Synthetic legacy run input" } }] },
  );
  const lifecycle: ProtectedAutomationLifecycleAuthority = {
    profileId: id("owner"),
    revalidate: async () => {},
    assertCurrent() {},
    enrollPublication: () => ({ finish: () => {} }),
    reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
    reserveReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveBatchReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveRecipient: async () => ({ settle: () => {}, release: () => {} }),
    retireStorage: () => {},
    retainUncertainCommit: () => assert.fail("Unexpected lifecycle reconciliation."),
  };
  const writeLifecycle = (command: Parameters<typeof writeProtectedAutomationLifecycle>[1]) =>
    writeProtectedAutomationLifecycle(stateDir, command, lifecycle);
  assert.deepEqual(
    await writeLifecycle({
      kind: "provision",
      profileId: id("owner"),
      automationId: automation.id,
    }),
    { status: "committed" },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "queue",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      definitionRevision: Number(automation.version),
      contextAccess: "member",
      trigger: "manual",
      scheduledAtMs: 1_000,
      now: 1_001,
    }),
    {
      status: "committed",
      admission: { definitionRevision: Number(automation.version), contextAccess: "member" },
    },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "start",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      chatId: runChatId,
      now: 1_002,
    }),
    { status: "committed" },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "finish",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      now: 2_000,
      outcome: { status: "succeeded", resultId: run.id },
    }),
    { status: "committed" },
  );
  assert.deepEqual(
    await writeLifecycle({
      kind: "deliver",
      profileId: id("owner"),
      automationId: automation.id,
      runId,
      now: 2_001,
    }),
    { status: "committed" },
  );
  await restart();
  await ok(await call("owner", "/me", {}));

  const legacySharingState = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return {
        publications: db
          .prepare(
            "SELECT automation_id, published_at FROM protected_automation_publications ORDER BY automation_id",
          )
          .all(),
        followers: db
          .prepare(
            "SELECT automation_id, profile_id, added_at FROM protected_automation_members WHERE role = 'follower' ORDER BY automation_id, profile_id",
          )
          .all(),
        subscriptions: db
          .prepare(
            "SELECT automation_id, profile_id, subscribed_at FROM protected_automation_subscriptions ORDER BY automation_id, profile_id",
          )
          .all(),
      };
    } finally {
      db.close();
    }
  };
  const retainedLegacySharingState = legacySharingState();
  const owner = await ok(await call("owner", `/automations/${automation.id}`, {}));
  assert.equal(owner.automation.id, automation.id);
  assert.deepEqual(
    (await ok(await call("owner", "/automations", {}))).automations
      .filter(({ managed }: { managed?: true }) => !managed)
      .map(({ id: automationId }: { id: string }) => automationId),
    [automation.id],
  );
  const publicCatalog = await ok(await call("owner", "/automations/catalog", {}));
  assert.deepEqual(publicCatalog.capabilities.automations.public, {
    publish: true,
    follow: true,
    notifications: true,
  });
  assert.deepEqual((await ok(await call("recipient", "/automations/public", {}))).automations, []);
  for (const [member, pathname, method, body] of [
    ["owner", `/automations/${automation.id}/publication`, "PUT", undefined],
    ["recipient", `/automations/${automation.id}/follow`, "PUT", undefined],
    ["recipient", `/automations/${automation.id}/notifications`, "PUT", { subscribed: true }],
    ["recipient", `/automations/public/${automation.id}/runs`, "GET", undefined],
    ["recipient", `/automations/public/${automation.id}/runs/${run.id}`, "GET", undefined],
  ] as const) {
    const response = await call(member, pathname, { method, body });
    assert.equal(response.status, 404, pathname);
    assert.equal(await errorCode(response), "not_found");
  }
  assert.deepEqual(legacySharingState(), retainedLegacySharingState);
  for (const pathname of [
    `/automations/${automation.id}`,
    `/automations/${automation.id}/runs`,
    `/automations/${automation.id}/runs/${run.id}`,
    `/automations/${automation.id}/run-history`,
  ]) {
    const response = await call("recipient", pathname, {});
    assert.equal(response.status, 404, pathname);
    assert.equal(await errorCode(response), "not_found");
  }
  assert.deepEqual(
    (await ok(await call("owner", `/automations/${automation.id}/runs`, {}))).runs.map(
      (entry: { id: string }) => entry.id,
    ),
    [run.id],
  );
  assert.deepEqual(
    (await ok(await call("owner", `/automations/${automation.id}/runs/${run.id}`, {}))).run.text,
    "Synthetic legacy result.",
  );
  assert.deepEqual(
    (await ok(await call("owner", `/automations/${automation.id}/run-history`, {}))).runs.map(
      (entry: { id: string }) => entry.id,
    ),
    [runId],
  );
  assert.deepEqual(
    (await ok(await call("owner", "/automations/inbox", {}))).entries.map(
      (entry: { runId: string }) => entry.runId,
    ),
    [runId],
  );
  // A legacy (non-isolated) run never gives followers a receipt.
  assert.deepEqual((await ok(await call("recipient", "/automations/inbox", {}))).entries, []);
  // A stale follower receipt from before isolation was required stays hidden, because the
  // public result it names is denied.
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(
      "INSERT INTO protected_automation_owner_inbox (run_id, automation_id, profile_id, result_id, created_at_ms, charged_bytes) VALUES (?, ?, ?, ?, 2001, 1)",
    ).run(runId, automation.id, id("recipient"), run.id);
  } finally {
    db.close();
  }
  assert.deepEqual((await ok(await call("recipient", "/automations/inbox", {}))).entries, []);
  assert.equal((await call("recipient", `/chats/${runChatId}`, {})).status, 404);
  const blocked = await call("owner", `/chats/${runChatId}`, {});
  assert.equal(blocked.status, 409);
  const error = await blocked.text();
  assert.match(error, /chat history is not available in the SDK journal/u);
  assert.doesNotMatch(error, /Synthetic legacy run input/u);
  assert.equal((await call("owner", `/chats/${runChatId}/share`, { method: "POST" })).status, 409);
  const { chat: source } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const toolRead = await call("owner", `/chats/${source.id}/turns`, {
    method: "POST",
    body: { provider: "sparky", model: "synthetic", text: "Read the saved run history." },
  });
  assert.equal(toolRead.status, 200);
  assert.match(await toolRead.text(), /"type":"done"/u);
  assert.equal(checkedToolHistory, true);
  await ok(await call("owner", `/automations/${automation.id}/publication`, { method: "DELETE" }));
  assert.deepEqual(legacySharingState(), { publications: [], followers: [], subscriptions: [] });
});

void test("isolated automation publishing and follower notifications use current grants", async (t) => {
  const { call, ok, id } = await createSharingFixture(t);
  const catalog = await ok(await call("owner", "/automations/catalog", {}));
  assert.equal(catalog.capabilities.automations.contextAccess, true);
  assert.deepEqual(catalog.capabilities.automations.public, {
    publish: true,
    follow: true,
    notifications: true,
  });
  const draft = {
    name: "Synthetic public automation",
    instructions: "Summarize synthetic material.",
    howToCheck: "Read the public synthetic feed.",
    whenToNotify: "After each run.",
    agentId: catalog.defaultAgentId,
    model: { provider: "sparky", id: "synthetic" },
    schedule: { kind: "every", everyMs: 60_000 },
  };
  const validated = await ok(
    await call("owner", "/automations/drafts/validate", { method: "POST", body: draft }),
  );
  assert.equal(validated.draft.contextAccess, "member");
  const { automation: memberAutomation } = await ok(
    await call("owner", "/automations", { method: "POST", body: draft }),
    201,
  );
  assert.equal(memberAutomation.contextAccess, "member");
  assert.equal(
    (await call("owner", `/automations/${memberAutomation.id}/publication`, { method: "PUT" }))
      .status,
    404,
  );
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: { ...draft, contextAccess: "isolated" },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  assert.equal((await call("development", "/automations/public", {})).status, 403);
  assert.equal((await call("recipient", `${item}/follow`, { method: "PUT" })).status, 404);
  await ok(await call("owner", `${item}/publication`, { method: "PUT" }));
  const upgradeContext = (actor: "owner" | "recipient") =>
    call(actor, item, {
      method: "PATCH",
      headers: { "If-Match": automation.version },
      body: { contextAccess: "member" },
    });
  assert.equal((await upgradeContext("recipient")).status, 404);
  assert.equal((await upgradeContext("owner")).status, 409);
  const list = await ok(await call("recipient", "/automations/public", {}));
  assert.ok(Value.Check(ProtectedPublicAutomationsResponseSchema, list));
  const [published] = list.automations;
  assert.ok(published);
  assert.equal(published.id, automation.id);
  assert.equal(published.owner.personId, id("owner"));
  const followed = await ok(await call("recipient", `${item}/follow`, { method: "PUT" }));
  assert.ok(Value.Check(ProtectedPublicAutomationResponseSchema, followed));
  assert.equal(followed.automation.following, true);
  assert.equal(followed.automation.howToCheck, draft.howToCheck);
  const currentHowToCheck = "Read the updated public synthetic feed.";
  await ok(
    await call("owner", item, {
      method: "PATCH",
      headers: { "if-match": automation.version },
      body: { howToCheck: currentHowToCheck },
    }),
  );
  const subscribed = await ok(
    await call("recipient", `${item}/notifications`, { method: "PUT", body: { subscribed: true } }),
  );
  assert.equal(subscribed.automation.subscribed, true);
  assert.equal(subscribed.automation.howToCheck, currentHowToCheck);
  assert.equal((await call("recipient", `${item}/how-to-check/history`, {})).status, 404);
  await ok(await call("recipient", `${item}/follow`, { method: "DELETE" }), 204);
  assert.equal(
    (
      await call("recipient", `${item}/notifications`, {
        method: "PUT",
        body: { subscribed: true },
      })
    ).status,
    404,
  );
  await ok(await call("owner", `${item}/publication`, { method: "DELETE" }));
  assert.deepEqual((await ok(await call("recipient", "/automations/public", {}))).automations, []);
  const upgraded = await ok(await upgradeContext("owner"));
  assert.equal(upgraded.automation.contextAccess, "member");
  assert.equal(upgraded.automation.id, automation.id);
  assert.deepEqual(upgraded.automation.schedule, automation.schedule);
  assert.equal((await call("owner", `${item}/publication`, { method: "PUT" })).status, 404);
});

void nodeTest.skip("retired public automation behavior is no longer a contract", async (t) => {
  const {
    app,
    stateDir,
    storageLimits,
    globalUsage,
    databasePath,
    call,
    ok,
    errorCode,
    id,
    removeMember,
  } = await createSharingFixture(t);
  const pub = (
    member: Member,
    pathname: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call(member, pathname, init);
  const legacyCatalog = await ok(await call("owner", "/automations/catalog"));
  const { automation } = await ok(
    await call("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic public digest",
        instructions: "Summarize synthetic updates.",
        whenToNotify: "Only when useful.",
        agentId: legacyCatalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;

  // Clients without automations-public-v1 keep the earlier contract.
  for (const [pathname, method] of [
    ["/automations/public", "GET"],
    [`${item}/publication`, "PUT"],
    [`${item}/follow`, "PUT"],
    [`${item}/notifications`, "PUT"],
  ] as const) {
    const body = method === "PUT" ? { subscribed: true } : undefined;
    assert.equal((await call("owner", pathname, { method, body })).status, 404, pathname);
  }
  const catalog = await ok(await pub("owner", "/automations/catalog"));
  assert.ok(Value.Check(ProtectedAutomationCatalogSchema, catalog));
  const { public: marker, ...automations } = catalog.capabilities.automations;
  assert.deepEqual(marker, { publish: true, follow: true, notifications: true });
  assert.deepEqual(
    { ...catalog, capabilities: { ...catalog.capabilities, automations } },
    {
      ...legacyCatalog,
    },
  );
  assert.deepEqual(
    (await ok(await pub("development", "/automations/catalog"))).capabilities.automations.public,
    { publish: false, follow: false, notifications: false },
  );
  const development = await pub("development", `${item}/publication`, { method: "PUT" });
  assert.equal(development.status, 403);
  assert.equal(await errorCode(development), "sharing_unavailable");
  assert.equal((await ok(await pub("owner", item))).automation.publication, null);

  // Only the owner publishes; following needs a publication.
  assert.equal((await pub("recipient", `${item}/follow`, { method: "PUT" })).status, 404);
  assert.equal((await pub("recipient", `${item}/publication`, { method: "PUT" })).status, 404);
  const published = await ok(await pub("owner", `${item}/publication`, { method: "PUT" }));
  assert.ok(Value.Check(ProtectedAutomationResponseSchema, published));
  const publishedAt = published.automation.publication?.publishedAt;
  assert.ok(publishedAt);
  assert.deepEqual(published.automation.publication, { publishedAt, followers: 0 });
  assert.deepEqual(
    (await ok(await pub("owner", `${item}/publication`, { method: "PUT" }))).automation.publication,
    { publishedAt, followers: 0 },
  );
  const { publication: _, ...legacyRecord } = published.automation;
  assert.deepEqual((await ok(await call("owner", item))).automation, legacyRecord);
  assert.deepEqual((await ok(await call("owner", "/automations"))).automations, [legacyRecord]);

  const server = createProtectedServer("https://alcove.example", app.fetch);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const followUrl = `http://127.0.0.1:${address.port}/api/protected/v1${item}/follow`;
  const followHeaders = {
    origin: "https://alcove.example",
    "x-test-subject": subjects.recipient,
    "x-grogu-profile": id("recipient"),
  };
  try {
    for (const [contentType, body, subscribed] of [
      [undefined, undefined, false],
      ["application/json", undefined, false],
      ["application/json", "{}", false],
      ["application/json", '{"subscribed":true}', true],
      ["application/json", '{"subscribed":false}', false],
    ] as const) {
      const response = await fetch(followUrl, {
        method: "PUT",
        headers: { ...followHeaders, ...(contentType ? { "content-type": contentType } : {}) },
        body,
      });
      assert.equal((await ok(response)).automation.subscribed, subscribed);
      await ok(await fetch(followUrl, { method: "DELETE", headers: followHeaders }), 204);
    }
    for (const [contentType, body, status] of [
      [undefined, "not json", 400],
      ["application/json", "not json", 400],
      ["application/json", " ".repeat(48_001), 413],
    ] as const) {
      const response = await fetch(followUrl, {
        method: "PUT",
        headers: { ...followHeaders, ...(contentType ? { "content-type": contentType } : {}) },
        body,
      });
      assert.equal(response.status, status);
      assert.equal(
        await errorCode(response),
        status === 413 ? "request_too_large" : "invalid_request",
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  const listed = await ok(await pub("recipient", "/automations/public"));
  assert.ok(Value.Check(ProtectedPublicAutomationsResponseSchema, listed));
  const expected = {
    id: automation.id,
    name: automation.name,
    instructions: automation.instructions,
    whenToNotify: automation.whenToNotify,
    schedule: automation.schedule,
    state: automation.state,
    nextCheckAt: null,
    owner: { personId: id("owner"), displayName: "Synthetic Owner" },
    publishedAt,
    followers: 0,
    following: false,
    subscribed: false,
  };
  assert.deepEqual(listed.automations, [expected]);
  assert.deepEqual((await ok(await pub("owner", "/automations/public"))).automations, [expected]);

  // Following starts unsubscribed; notifications are a follower opt-in.
  const followed = await ok(await pub("recipient", `${item}/follow`, { method: "PUT" }));
  assert.ok(Value.Check(ProtectedPublicAutomationResponseSchema, followed));
  assert.deepEqual(followed.automation, { ...expected, followers: 1, following: true });
  assert.equal((await pub("owner", `${item}/follow`, { method: "PUT" })).status, 404);
  const invalidFollow = await pub("second", `${item}/follow`, {
    method: "PUT",
    body: { subscribed: "yes" },
  });
  assert.equal(invalidFollow.status, 400);
  await ok(await pub("second", `${item}/follow`, { method: "PUT", body: { subscribed: true } }));
  const subscribed = await ok(
    await pub("recipient", `${item}/notifications`, { method: "PUT", body: { subscribed: true } }),
  );
  assert.deepEqual(subscribed.automation, {
    ...expected,
    followers: 2,
    following: true,
    subscribed: true,
  });
  assert.equal(
    (
      await pub("outsider", `${item}/notifications`, {
        method: "PUT",
        body: { subscribed: true },
      })
    ).status,
    404,
  );
  assert.deepEqual((await ok(await pub("owner", item))).automation.publication, {
    publishedAt,
    followers: 2,
  });
  await ok(
    await pub("recipient", `${item}/notifications`, { method: "PUT", body: { subscribed: false } }),
  );

  // Followers read runs and results under the owner; owner routes stay owner-only.
  const run = await commitProtectedAutomationFinishedResult(
    stateDir,
    {
      automationId: automation.id,
      definitionRevision: 1,
      centralOwnerProfileId: id("owner"),
      jobId: "synthetic-job",
      runAtMs: 1_000,
      runId: randomUUID(),
      completedAtMs: 2_000,
      automationName: automation.name,
      privateFinalText: "Synthetic run result.",
      transcript: { sessionKey: "synthetic-session-key", sessionId: randomUUID() },
    },
    {
      profileId: id("owner"),
      revalidate: async () => {},
      assertCurrent: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
      retainUncertainCommit: () => {},
    },
  );
  assert.equal(run.status, "created");
  const runId = run.status === "created" ? run.id : "";
  const member = (name: Member) => ({ profileId: id(name), assertCurrent() {} });
  const access = (name: Member) => canMemberReadAutomation(stateDir, member(name), automation.id);
  const runAccess = (name: Member, target = runId) =>
    canMemberReadAutomationRun(stateDir, member(name), {
      automationId: automation.id,
      runId: target,
    });
  const asOwner = { ownerProfileId: id("owner"), relation: "owner" };
  const asFollower = { ownerProfileId: id("owner"), relation: "follower" };
  assert.deepEqual(await access("owner"), asOwner);
  assert.deepEqual(await access("recipient"), asFollower);
  assert.equal(await access("outsider"), undefined);
  assert.deepEqual(await runAccess("recipient"), asFollower);
  assert.equal(await runAccess("recipient", randomUUID()), undefined);
  assert.equal(await runAccess("outsider"), undefined);
  const runs = `${item}/runs`;
  for (const pathname of [runs, `${runs}/${runId}`]) {
    assert.deepEqual(
      await ok(await call("recipient", pathname, {})),
      await ok(await call("owner", pathname, {})),
    );
  }
  for (const [name, pathname] of [
    ["outsider", runs],
    ["recipient", `${runs}/${randomUUID()}`],
  ] as const) {
    const denied = await call(name, pathname, {});
    assert.equal(denied.status, 404, `${name} ${pathname}`);
    assert.equal(await errorCode(denied), "not_found");
  }
  for (const [pathname, method, body] of [
    [item, "GET", undefined],
    [item, "PATCH", { name: "Taken" }],
    [`${item}/publication`, "DELETE", undefined],
  ] as const) {
    const headers = { "if-match": legacyRecord.version };
    assert.equal(
      (await pub("recipient", pathname, { method, body, headers })).status,
      404,
      pathname,
    );
  }

  // Owner edits keep the publication and its followers.
  const renamed = await ok(
    await pub("owner", item, {
      method: "PATCH",
      body: { name: "Renamed public digest" },
      headers: { "if-match": legacyRecord.version },
    }),
  );
  assert.deepEqual(renamed.automation.publication, { publishedAt, followers: 2 });
  assert.equal(
    (await ok(await pub("second", "/automations/public"))).automations[0].name,
    "Renamed public digest",
  );
  const usage = await runProtectedSharing(
    stateDir,
    "protectedSharing.storageUsage",
    4096,
    () => {},
  );
  assert.deepEqual(
    usage
      .filter((entry) => entry.id.startsWith("automation-"))
      .map((entry) => entry.profileId)
      .toSorted(),
    [id("owner"), id("recipient"), id("second")].toSorted(),
  );

  // Leaving stops access and notifications; unpublishing removes every follower.
  await ok(await pub("second", `${item}/follow`, { method: "DELETE" }), 204);
  assert.equal(await access("second"), undefined);
  assert.equal(
    (await ok(await pub("second", "/automations/public"))).automations[0].following,
    false,
  );
  const unpublished = await ok(await pub("owner", `${item}/publication`, { method: "DELETE" }));
  assert.equal(unpublished.automation.publication, null);
  assert.equal(await access("recipient"), undefined);
  assert.equal(await runAccess("recipient"), undefined);
  assert.equal((await call("recipient", runs, {})).status, 404);
  const unavailable = await pub("recipient", "/automations/public");
  assert.equal(unavailable.status, 503);
  assert.equal(await errorCode(unavailable), "public_automations_unavailable");
  const countRows = () => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return [
        "SELECT count(*) AS count FROM protected_automation_publications",
        "SELECT count(*) AS count FROM protected_automation_subscriptions",
        "SELECT count(*) AS count FROM protected_automation_members WHERE role = 'follower'",
      ].map((query) => db.prepare(query).get()?.count);
    } finally {
      db.close();
    }
  };
  assert.deepEqual(countRows(), [0, 0, 0]);

  // Unpublishing and member removal retire exactly the ledger entries they delete.
  // The ledger retires by entry identity; removal does not need the measured bytes.
  const sorted = (entries: readonly { id: string; profileId: string }[]) =>
    entries
      .filter((entry) => entry.id.startsWith("automation-"))
      .map((entry) => ({ id: entry.id, profileId: entry.profileId }))
      .toSorted((a, b) => a.id.localeCompare(b.id));
  const sharingEntries = async () =>
    sorted(await runProtectedSharing(stateDir, "protectedSharing.storageUsage", 4096, () => {}));
  await ok(await pub("owner", `${item}/publication`, { method: "PUT" }));
  await ok(await pub("second", `${item}/follow`, { method: "PUT" }));
  const charged = await sharingEntries();
  assert.deepEqual(
    charged.map((entry) => entry.profileId),
    [id("second"), id("owner")],
  );
  const unpublishedEntries = await runProtectedSharing(
    stateDir,
    "protectedSharing.unpublishAutomation",
    { profileId: id("owner"), automationId: automation.id, storageOverheadBytes: 4096 },
    () => {},
  );
  assert.deepEqual(sorted(unpublishedEntries ?? []), charged);
  assert.deepEqual(await sharingEntries(), []);

  // Removing a follower or the owner from Alcove removes their access.
  await ok(await pub("owner", `${item}/publication`, { method: "PUT" }));
  await ok(await pub("second", `${item}/follow`, { method: "PUT", body: { subscribed: true } }));
  await ok(await pub("outsider", `${item}/follow`, { method: "PUT", body: { subscribed: true } }));
  storageLimits.globalBytes = (await globalUsage()) + storageEntryOverheadBytes / 2;
  assert.equal((await pub("recipient", `${item}/follow`, { method: "PUT" })).status, 413);
  await removeMember("second");
  await t.test("member removal immediately releases a removed follower's quota", async () => {
    await ok(await pub("recipient", `${item}/follow`, { method: "PUT" }));
  });
  storageLimits.globalBytes = 50_000_000;
  await ok(await pub("recipient", `${item}/follow`, { method: "DELETE" }), 204);
  const exactEntries = async () =>
    (
      await runProtectedSharing(
        stateDir,
        "protectedSharing.storageUsage",
        storageEntryOverheadBytes,
        () => {},
      )
    )
      .filter((entry) => entry.id.startsWith("automation-"))
      .toSorted((a, b) => a.id.localeCompare(b.id));
  const ownerEntries = await exactEntries();
  assert.deepEqual(
    ownerEntries.map((entry) => entry.profileId),
    [id("outsider"), id("owner")],
  );
  const ownerAdmission = (await listProtectedAdmissions(stateDir)).find(
    (entry) => entry.subject === subjects.owner,
  );
  assert.ok(ownerAdmission);
  // The committed receipt carries the exact quota entries of the publication and its follows;
  // the uncertain-commit recovery settles from the same receipt.
  const retired: { id: string; profileId: string }[] = [];
  const retiredChanges: StoredDataRetirement[] = [];
  await removeProtectedAdmission(
    stateDir,
    { id: ownerAdmission.id, issuer: "https://access.example", ownerSubject: subjects.admin },
    () => {},
    (_subject, _profileId, _automations, changes) => retiredChanges.push(...changes),
    () => {},
    {
      profileId: id("owner"),
      admissionRevision: ownerAdmission.revision,
      revalidate: async () => {},
      assertWritersStopped: () => {},
      enrollPublication: () => ({ finish: () => {} }),
      retireStorage: (entries) => retired.push(...entries),
      retainUncertainRemovalCommit: () => assert.fail("Removal should commit."),
    },
  );
  assert.deepEqual(sorted(retired), []);
  assert.deepEqual(
    retiredChanges.toSorted((a, b) => a.removed.id.localeCompare(b.removed.id)),
    ownerEntries.map((removed) => ({ removed })),
  );
  assert.equal(await access("outsider"), undefined);
  assert.deepEqual((await ok(await pub("outsider", "/automations/public"))).automations, []);
  assert.deepEqual(countRows(), [0, 0, 0]);
});

void test("deleting a published automation unpublishes it and removes its followers", async (t) => {
  const { app, stateDir, databasePath, call, ok, id } = await createSharingFixture(t);
  const pub = (
    member: Member,
    pathname: string,
    init: { method?: string; body?: object; headers?: Record<string, string> } = {},
  ) => call(member, pathname, init);
  const catalog = await ok(await pub("owner", "/automations/catalog"));
  const { automation } = await ok(
    await pub("owner", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic doomed digest",
        instructions: "Summarize synthetic updates.",
        whenToNotify: "Only when useful.",
        agentId: catalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 3_600_000 },
      },
    }),
    201,
  );
  const item = `/automations/${automation.id}`;
  const version = automation.version;
  await runProtectedSharing(
    stateDir,
    "protectedSharing.publishAutomation",
    {
      profileId: id("owner"),
      automationId: automation.id,
      now: 1_000,
      storageOverheadBytes: storageEntryOverheadBytes,
    },
    () => {},
  );
  seedLegacyPublication(databasePath, automation.id, id("recipient"));
  const member = (name: Member) => ({ profileId: id(name), assertCurrent() {} });
  await app.startAutomations(() => {});

  // The deletion plan retires the publication and follow ledger entries with the definition.
  const sorted = (entries: readonly { id: string; profileId: string }[]) =>
    entries
      .filter((entry) => entry.id.startsWith("automation-"))
      .map((entry) => ({ id: entry.id, profileId: entry.profileId }))
      .toSorted((a, b) => a.id.localeCompare(b.id));
  const charged = sorted(
    await runProtectedSharing(stateDir, "protectedSharing.storageUsage", 4096, () => {}),
  );
  assert.deepEqual(
    charged.map((entry) => entry.profileId),
    [id("recipient"), id("owner")],
  );
  const plan = await runOpenClawStateWorkerOperation(
    captureProtectedStateWorkerContext(stateDir),
    (scope) =>
      scope.execute({
        type: "protectedAutomationLifecycle.prepare",
        input: {
          command: {
            kind: "remove",
            profileId: id("owner"),
            automationId: automation.id,
            expectedRevision: Number(version),
          },
          entryOverheadBytes: 4096,
        },
      }),
  );
  assert.equal(plan.status, "prepared");
  assert.deepEqual(sorted(plan.status === "prepared" ? plan.write.retired : []), charged);

  const remove = (name: Member) =>
    pub(name, item, { method: "DELETE", headers: { "if-match": version } });
  assert.equal((await remove("recipient")).status, 404);
  await ok(await remove("owner"), 204);
  assert.equal(
    await canMemberReadAutomation(stateDir, member("recipient"), automation.id),
    undefined,
  );
  assert.deepEqual((await ok(await pub("recipient", "/automations/public"))).automations, []);
  assert.deepEqual(
    await runProtectedSharing(stateDir, "protectedSharing.storageUsage", 4096, () => {}),
    [],
  );
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    // Started automations provision each human's managed Research, so count only this definition.
    assert.deepEqual(
      [
        "protected_automation_publications",
        "protected_automation_subscriptions",
        "protected_automation_members",
      ].map(
        (table) =>
          db
            .prepare(`SELECT count(*) AS count FROM ${table} WHERE automation_id = ?`)
            .get(automation.id)?.count,
      ),
      [0, 0, 0],
    );
  } finally {
    db.close();
  }
});

void test("sharing again preserves live replies, reused files, and widgets", async (t) => {
  const { call, ok, id, chats, restart, usersRoot, encryption } = await createSharingFixture(
    t,
    undefined,
    undefined,
    { maxFileBytes: null },
  );
  const authority = { profileId: id("owner"), assertCurrent() {} };
  const source = await chats.create(authority);
  const destination = await chats.create(authority);
  const files = await createAuthorizedUserFiles({
    usersRoot,
    profileId: authority.profileId,
    assertCurrent() {},
    maxBytes: null,
    encryption,
  });
  t.after(() => files.dispose());
  const widget = await createCanvasDocument(
    { title: "Synthetic widget", html: "<p>Source widget bytes</p>" },
    { storage: { files, directory: `chats/${source.id}/widgets` } },
  );
  const action = (chatId: string, body: object) =>
    call("owner", `/chats/${chatId}/files`, { method: "POST", body });
  const create = (chatId: string, content: string) =>
    action(chatId, { action: "create", filename: "notes.txt", encoding: "utf8", content });
  const link = (chatId: string, artifact: { id: string; version: string }) =>
    action(chatId, { action: "attach", id: artifact.id, expectedVersion: artifact.version });
  const { artifact: file } = await ok(await create(source.id, "Source file bytes"));
  const { artifact: publicFile } = await ok(await create(destination.id, "Public file bytes"));
  const library = await ok(await call("owner", "/artifacts", {}));
  const widgetArtifact = library.artifacts.find(
    (artifact: { widgetId?: string }) => artifact.widgetId === widget.id,
  );
  assert.ok(widgetArtifact);
  await ok(await link(destination.id, file));
  await ok(await link(destination.id, widgetArtifact));
  await sendSyntheticChatTurn(call, "owner", destination.id, "First shared message");
  const shareRoute = `/chats/${destination.id}/share`;
  const { share } = await ok(await call("owner", shareRoute, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const currentShare = await ok(await call("owner", shareRoute));
  assert.deepEqual(await ok(await call("owner", shareRoute, { method: "POST" })), currentShare);
  await restart();

  const shared = `/shared/chats/${authority.profileId}/${destination.id}`;
  await sendSyntheticChatTurn(call, "owner", destination.id, "Later shared message");
  const live = (await ok(await call("recipient", shared))).chat;
  assert.deepEqual(
    live.messages
      .filter(({ role }: ProtectedMessage) => role === "user")
      .map(({ text }: ProtectedMessage) => text),
    ["First shared message", "Later shared message"],
  );
  const listed = await ok(await call("recipient", `${shared}/artifacts`, {}));
  assert.deepEqual(
    listed.artifacts.map((artifact: { id: string }) => artifact.id).toSorted(),
    [file.id, publicFile.id, widgetArtifact.id].toSorted(),
  );
  assert.equal(
    await (await call("recipient", `${shared}/artifacts/${file.id}/download`, {})).text(),
    "Source file bytes",
  );
  await ok(await call("recipient", `${shared}/artifacts/${widgetArtifact.id}/widget`, {}));

  const fresh = await chats.create(authority);
  const { artifact: freshFile } = await ok(await create(fresh.id, "Fresh file bytes"));
  const { artifact: reused } = await ok(await link(destination.id, freshFile));
  assert.deepEqual(reused.chatIds.toSorted(), [destination.id, fresh.id].toSorted());
  const { artifact: updated } = await ok(
    await action(fresh.id, {
      action: "update",
      id: publicFile.id,
      expectedVersion: publicFile.version,
      encoding: "utf8",
      content: "Updated from another chat",
    }),
  );
  assert.equal(
    await (await call("recipient", `${shared}/artifacts/${updated.id}/download`, {})).text(),
    "Updated from another chat",
  );
});

void test("cross-chat history holds every exact target through detached delivery and refuses closed sources", async (t) => {
  const fixture = await createSharingFixture(t);
  const { call, ok, id, chats, stateDir, useCanonicalTurns, restart } = fixture;
  const { chatId: mainId } = await ok(await call("owner", "/conversations/main", {}));
  const authority = { profileId: id("owner"), assertCurrent() {} };
  const [firstOrdinary, secondOrdinary, unrelated] = await Promise.all([
    chats.create(authority),
    chats.create(authority),
    chats.create(authority),
  ]);
  const targets = [mainId, firstOrdinary.id, secondOrdinary.id].map((chatId, index) => ({
    ownerProfileId: authority.profileId,
    chatId,
    text: `Synthetic target ${index} transcript, not the requesting chat.`,
  }));
  const source = await chats.create(authority);
  for (const { chatId, text } of targets) {
    const seeded = await call("owner", `/chats/${chatId}/turns`, {
      method: "POST",
      body: { text, provider: "sparky", model: "synthetic" },
    });
    assert.equal(seeded.status, 200);
    assert.match(await seeded.text(), /"type":"done"/u);
  }
  const delivered = createDeferredCore<string>();
  const finish = createDeferredCore();
  const results: string[] = [];
  const canonical = await canonicalProtectedTurns(t, stateDir, "active", async (body, respond) => {
    assert.ok(Array.isArray(body.messages));
    const result = body.messages.at(-1);
    if (isRecord(result) && result.role === "tool") {
      const entries = body.messages.slice(-targets.length);
      assert.ok(entries.every((entry) => isRecord(entry) && entry.role === "tool"));
      const output = JSON.stringify(entries);
      results.push(output);
      if (results.length === 1) {
        delivered.resolve(output);
        await finish.promise;
      }
      respond({ content: "Synthetic answer." }, true);
      return;
    }
    respond(
      {
        tool_calls: targets.map(({ chatId }, index) => ({
          index,
          id: `synthetic-history-${results.length}-${index}`,
          type: "function",
          function: {
            name: "sessions_history",
            arguments: JSON.stringify({ sessionKey: chatId }),
          },
        })),
      },
      false,
    );
  });
  useCanonicalTurns(canonical.turns);
  await restart();
  await connectSyntheticCopilot(stateDir, authority.profileId);
  const { app } = fixture;
  const readFromSource = () =>
    call("owner", `/chats/${source.id}/turns`, {
      method: "POST",
      body: { text: "Read the requested chat histories.", provider: "sparky", model: "synthetic" },
    });
  const first = await readFromSource();
  let closing: Promise<Awaited<ReturnType<typeof app.chatDisclosures.closeTrackedAdmission>>[]>;
  try {
    assert.equal(first.status, 200);
    const output = await delivered.promise;
    for (const { text } of targets) {
      assert.ok(output.includes(text));
    }
    await first.body?.cancel();
    for (const target of targets) {
      assert.equal(app.chatDisclosures.hasActive(target), true);
    }
    let drained = 0;
    closing = Promise.all(
      targets.map(async (target) => {
        const closed = await app.chatDisclosures.closeTrackedAdmission(target, t.signal);
        drained++;
        return closed;
      }),
    );
    const otherClosed = await app.chatDisclosures.closeTrackedAdmission(
      { ownerProfileId: authority.profileId, chatId: unrelated.id },
      t.signal,
    );
    assert.equal(otherClosed.status, "closed");
    otherClosed.reopen();
    assert.equal(drained, 0);
  } finally {
    finish.resolve();
  }
  const closed = await closing;
  assert.ok(closed.every((entry) => entry.status === "closed"));
  assert.ok(
    (await chats.read(authority, source.id)).messages.some(
      (message) => message.text === "Synthetic answer.",
    ),
    "The detached requesting turn saved its answer before the targets drained.",
  );
  const readAgain = async () => {
    const response = await readFromSource();
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"type":"done"/u, JSON.stringify(canonical.errors));
    assert.ok(results.at(-1));
    return results.at(-1)!;
  };
  try {
    const output = await readAgain();
    for (const { text } of targets) {
      assert.ok(!output.includes(text));
    }
  } finally {
    for (const entry of closed) {
      entry.reopen();
    }
  }
});

void test("shared recipients see the same saved tool timeline as the chat owner", async (t) => {
  const connectors = [
    ["recent_messages", "call_messages", "done", "Reading Messages", "Messages"],
    ["gmail_search_threads", "call_gmail", "failed", "Searching Gmail", "Gmail"],
    ["calendar_list_events", "call_calendar", "done", "Reading calendar events", "Calendar"],
  ] as const;
  const connectorFinishedAt = Date.now();
  const connectorRows = connectors.map(([, id, status, label, tool]): ProtectedActivity => {
    const row: ProtectedActivity = {
      id,
      kind: "tool",
      label,
      tool,
      status,
      finishedAt: connectorFinishedAt,
    };
    if (id === "call_gmail") {
      row.detail = { failure: "unavailable" };
    }
    return row;
  });
  const { call, ok, id: profileId, useCanonicalTurns } = await createSharingFixture(t);
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    async run(turn) {
      const publish = await admitSyntheticReply(turn);
      await publish(
        "Synthetic final reply",
        {
          activity: [
            {
              id: "call_search",
              kind: "search",
              label: "Searching the web",
              status: "done",
              tool: "Web search",
              finishedAt: connectorFinishedAt,
              detail: { query: "owner private query", count: 1 },
            },
            ...connectorRows,
          ],
        },
        { toolInvocation: { toolCallId: "call_search", toolName: "web_search", arguments: {} } },
      );
    },
  });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const turn = await call("owner", `/chats/${chat.id}/turns`, {
    method: "POST",
    body: { text: "Synthetic question", provider: "sparky", model: "synthetic" },
  });
  assert.match(await turn.text(), /"type":"done"/u);
  const { share } = await ok(await call("owner", `/chats/${chat.id}/share`, { method: "POST" }));
  await ok(await call("recipient", `/shares/${share.id}/claim`, { method: "POST" }));
  const activity = (body: { chat: { messages: { activity?: ProtectedActivity[] }[] } }) =>
    body.chat.messages.flatMap((message) => message.activity ?? []);
  const ownerRead = await ok(await call("owner", `/chats/${chat.id}`, {}));
  const owned = activity(ownerRead);
  assert.deepEqual(owned, [
    {
      id: "call_search",
      kind: "search",
      label: "Searching the web",
      status: "done",
      tool: "Web search",
      finishedAt: owned[0]?.finishedAt,
      detail: { query: "owner private query", count: 1 },
    },
    ...connectorRows,
  ]);
  assert.ok(Number.isSafeInteger(owned[0]?.finishedAt));
  const sharedRoute = `/shared/chats/${profileId("owner")}/${chat.id}`;
  const shared = await ok(await call("recipient", sharedRoute, {}));
  assert.ok(Value.Check(ProtectedSharedChatResponseSchema, shared));
  assert.deepEqual(ownerRead.chat.messages.at(-1)?.activityOrder, [
    { activityId: "call_search", reasoningOffset: 0 },
  ]);
  assert.deepEqual(shared.chat, ownerRead.chat);
});
void test("the revocable reports grant reads all members' reports and the owner's chat", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const reportReader = () =>
    createProtectedReportReader({ digest, ownerSubject: subjects.admin, testClientId });
  const { call, ok, stateDir, id, restart, seedJournal, databasePath } = await createSharingFixture(
    t,
    undefined,
    undefined,
    { reportReader: reportReader() },
  );
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const profileId = id("admin");
  await seedJournal("admin", chatId, "Synthetic question", "Synthetic answer", {
    toolInvocation: {
      toolCallId: "synthetic-call",
      toolName: "lookup",
      arguments: {
        query: `Synthetic tool input ${token}\nCookie: session=synthetic-cookie-secret`,
      },
    },
    reply: {
      activity: [
        {
          id: "synthetic-call",
          kind: "tool",
          label: "Looking up information",
          tool: "lookup",
          status: "done",
        },
      ],
    },
  });
  const owned = await ok(await call("admin", `/chats/${chatId}`));
  const responseId: string = owned.chat.messages.at(-1).id;
  const now = Date.now();
  const runId = randomUUID();
  const requestId = randomUUID();
  const diagnostic = "TypeError: HTTP 400: unsupported_parameter: Synthetic provider refusal";
  const recordRun = (memberProfileId: string, turnId: string, request: string, at = now) =>
    recordProtectedUsage(stateDir, {
      profileId: memberProfileId,
      runId: turnId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 1,
      failed: true,
      now: at,
      telemetry: {
        id: turnId,
        profileId: memberProfileId,
        memberLabel: "Synthetic member",
        createdAt: at,
        origin: "chat",
        agentId: "grogu",
        status: "failed",
        chatId,
        responseId,
        errorCode: "provider_failed",
        errorDiagnostic: diagnostic,
        reasoningSummaryChars: null,
        admissionMs: 3,
        providerStartMs: 7,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 42,
        files: [],
        requests: [
          {
            requestId: request,
            provider: "sparky",
            model: "synthetic",
            outcome: "failed",
            usageSource: null,
            wallDurationMs: 35,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
        ],
        storageOverheadBytes: 0,
      },
    });
  await recordRun(profileId, runId, requestId, now - 91 * 86_400_000);
  await recordRun(id("owner"), randomUUID(), randomUUID());
  const orphanedRunId = randomUUID();
  await recordRun(id("recipient"), orphanedRunId, randomUUID());
  const description = "The research result was not specific.";
  const seed = (memberProfileId: string, reportDescription = description) =>
    submitProtectedFeedbackReport(stateDir, {
      profileId: memberProfileId,
      memberLabel: "Synthetic member",
      chatId,
      responseId,
      submissionId: randomUUID(),
      description: reportDescription,
      now: Date.now(),
      storageOverheadBytes: 1024,
    });
  const seeded = await seed(profileId);
  const foreign = await seed(id("owner"), `${"x".repeat(125)} ${token}`);
  assert.ok(seeded.kind === "created" && foreign.kind === "created");
  const db = new DatabaseSync(databasePath);
  try {
    // Member removal keeps aggregate rows, but clears their chat association.
    db.prepare(
      "UPDATE protected_feedback_runs SET chat_id = NULL, response_id = NULL WHERE id = ?",
    ).run(orphanedRunId);
  } finally {
    db.close();
  }
  const route = "/report-reader/reports";
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await call("owner", route, { headers })).status, 404);
  assert.equal((await call("development", route)).status, 404);
  assert.equal(
    (await call("development", `${route}/${seeded.report.id}/chat`, { headers })).status,
    404,
  );
  assert.equal((await call("development", "/admin/reports", { headers })).status, 403);
  const list = await ok(await call("development", route, { headers }));
  assert.deepEqual(
    new Set(list.reports.map((report: { id: string }) => report.id)),
    new Set([seeded.report.id, foreign.report.id]),
  );
  assert.equal(list.openCount, 2);
  assert.equal(
    list.reports.find((report: { id: string }) => report.id === foreign.report.id)?.excerpt,
    `${"x".repeat(125)} ***`,
  );
  const member = await ok(await call("development", `${route}/${foreign.report.id}`, { headers }));
  assert.equal(member.transcript, undefined);
  assert.equal(member.telemetry.traceStatus, undefined);
  assert.equal(member.telemetry.runs.length, 1);
  assert.notEqual(member.telemetry.runs[0].id, runId);
  assert.equal(member.telemetry.runs[0].errorDiagnostic, undefined);
  const detail = await ok(await call("development", `${route}/${seeded.report.id}`, { headers }));
  assert.equal(detail.report.evidence, "available");
  assert.equal(detail.telemetry.traceStatus, "expired");
  assert.equal(
    detail.telemetry.runs.find((run: { id: string }) => run.id === runId).errorDiagnostic,
    diagnostic,
  );
  assert.equal(detail.report.description, description);
  assert.equal(detail.chat.id, chatId);
  assert.equal(detail.report.responseId, responseId);
  assert.match(JSON.stringify(detail.chat), /Synthetic answer/u);
  assert.match(JSON.stringify(detail.telemetry.activity), /"name":"lookup"/u);
  assert.doesNotMatch(JSON.stringify(detail), /synthetic-cookie-secret|Synthetic tool input/u);
  assert.equal(JSON.stringify(detail).includes(token), false);
  assert.deepEqual(
    detail.telemetry.runs.map(
      ({
        id: turnId,
        errorCode,
        completionMs,
      }: {
        id: string;
        errorCode: string;
        completionMs: number;
      }) => ({ id: turnId, errorCode, completionMs }),
    ),
    [{ id: runId, errorCode: "provider_failed", completionMs: 42 }],
  );
  assert.deepEqual(
    detail.telemetry.requests.map(
      ({
        requestId: modelRequestId,
        provider,
        model,
        wallDurationMs,
      }: {
        requestId: string;
        provider: string;
        model: string;
        wallDurationMs: number;
      }) => ({ requestId: modelRequestId, provider, model, wallDurationMs }),
    ),
    [{ requestId, provider: "sparky", model: "synthetic", wallDurationMs: 35 }],
  );
  assert.equal(detail.report.status, "open");
  const telemetryRoute = "/report-reader/telemetry";
  assert.equal((await call("development", `${telemetryRoute}?chatId=${chatId}`)).status, 404);
  const direct = await ok(
    await call("development", `${telemetryRoute}?chatId=${chatId}`, { headers }),
  );
  assert.equal(direct.runs.length, 2);
  assert.match(JSON.stringify(direct.activity), /"name":"lookup"/u);
  assert.doesNotMatch(
    JSON.stringify(direct),
    /synthetic-cookie-secret|Synthetic question|Synthetic tool input/u,
  );
  const window = await ok(
    await call("development", `${telemetryRoute}?from=${now}&to=${now + 1}`, { headers }),
  );
  assert.equal(window.runs.length, 1);
  assert.notEqual(window.runs[0].id, runId);
  assert.doesNotMatch(JSON.stringify(window.activity), /Synthetic tool input/u);
  for (let index = 0; index < 25; index++) {
    assert.equal((await call("development", route, { headers })).status, 200);
  }
  assert.equal((await call("development", route, { headers })).status, 429);
  const { updateCanonicalUserProfileAccess } =
    await import("../../src/state/user-profile-access.js");
  assert.equal(
    await updateCanonicalUserProfileAccess(
      { action: "revoke", profileId: id("admin") },
      {
        env: {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_PROTECTED_STORAGE_KEY_FILE: process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE,
        },
      },
    ),
    true,
  );
  await restart({ reportReader: reportReader() });
  assert.equal((await call("development", route, { headers })).status, 404);
});

void test("the reports grant can review and reopen a member report without returning evidence", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, stateDir, id } = await createSharingFixture(t, undefined, undefined, {
    reportReader: createProtectedReportReader({
      digest,
      ownerSubject: subjects.admin,
      testClientId,
    }),
  });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const submitted = await submitProtectedFeedbackReport(stateDir, {
    profileId: id("owner"),
    memberLabel: "Synthetic member",
    chatId: chat.id,
    responseId: randomUUID(),
    submissionId: randomUUID(),
    description: "Synthetic report",
    now: Date.now(),
    storageOverheadBytes: 1024,
  });
  assert.equal(submitted.kind, "created");
  const reportId = submitted.report.id;
  const route = "/report-reader/reports";
  const headers = { Authorization: `Bearer ${token}` };
  const patch = (status: string) =>
    call("development", `${route}/${reportId}`, {
      method: "PATCH",
      body: { status },
      headers,
    });
  assert.equal(
    (
      await call("development", `${route}/${reportId}`, {
        method: "PATCH",
        body: { status: "reviewed" },
      })
    ).status,
    404,
  );
  assert.equal((await patch("resolved")).status, 400);
  assert.deepEqual(await ok(await patch("reviewed")), {
    report: { id: reportId, status: "reviewed" },
  });
  const list = await ok(await call("development", route, { headers }));
  assert.equal(list.openCount, 0);
  await ok(
    await call("development", "/first-turns", {
      method: "POST",
      headers: { ...headers, "x-test-subject": "" },
      body: { provider: "sparky", model: "synthetic", text: "Read system telemetry." },
    }),
    401,
  );
  assert.deepEqual(await ok(await patch("open")), { report: { id: reportId, status: "open" } });
  const reopened = await ok(await call("development", route, { headers }));
  assert.equal(reopened.openCount, 1);
  assert.equal(reopened.reports[0].id, reportId);
});

void test("admin feedback and the owner grant read only the reported journal prefix", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, useCanonicalTurns } = await createSharingFixture(t, undefined, undefined, {
    reportReader: createProtectedReportReader({
      digest,
      ownerSubject: subjects.admin,
      testClientId,
    }),
  });
  useCanonicalTurns({
    models: [{ provider: "sparky", id: "synthetic", label: "Synthetic" }],
    run: (turn) => publishSyntheticReply(turn, `Reply to ${turn.input.text}`),
  });
  const { chat } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  const route = `/chats/${chat.id}`;
  const send = async (text: string) => {
    const response = await call("admin", `${route}/turns`, {
      method: "POST",
      body: { provider: "sparky", model: "synthetic", text, requestId: randomUUID() },
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(await response.text(), /"type":"done"/u);
  };
  await send("Synthetic reported question");
  const { chat: saved } = await ok(await call("admin", route));
  const reply = saved.messages.at(-1);
  assert.equal(reply?.role, "assistant");
  const { report } = await ok(
    await call("admin", "/reports", {
      method: "POST",
      body: {
        submissionId: randomUUID(),
        chatId: chat.id,
        responseId: reply.id,
        description: "Synthetic journal report.",
      },
    }),
    201,
  );
  await send("Synthetic later private message");
  const adminRoute = `/admin/reports/${report.id}`;
  const detail = await ok(await call("admin", adminRoute, {}));
  assert.equal(detail.report.evidence.response, "Reply to Synthetic reported question");
  const retained = await ok(await call("admin", `${adminRoute}/chat`, {}));
  assert.match(JSON.stringify(retained), /Reply to Synthetic reported question/u);
  assert.doesNotMatch(JSON.stringify(retained), /Synthetic later private message/u);
  const reader = await ok(
    await call("development", `/report-reader/reports/${report.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.match(JSON.stringify(reader.chat), /Reply to Synthetic reported question/u);
  assert.doesNotMatch(JSON.stringify(reader.chat), /Synthetic later private message/u);
});

void test("Send reports retain owned refusal and failure facts without exposing foreign attempts", async (t) => {
  const {
    app,
    call,
    ok,
    stateDir,
    stop,
    removeMember,
    id: memberId,
    chats,
    seedJournal,
    usersRoot,
    encryption,
  } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Synthetic failed turn") {
        throw new ProtectedError(502, "provider_failed", "Synthetic provider failure.");
      }
    },
    undefined,
    { maxFileBytes: 4096 },
  );
  const me = await ok(await call("owner", "/me"));
  assert.match(me.disclosure, /it includes the full saved chat up to that point/u);
  const createChat = async (member: Member) =>
    (await ok(await call(member, "/chats", { method: "POST", body: {} }))).chat.id;
  const chatId = await createChat("owner");
  const turnRoute = `/chats/${chatId}/turns`;
  const send = (requestId: string, text: string) => ({
    provider: "sparky",
    model: "synthetic",
    requestId,
    text,
  });
  const refusePhoto = async (route: string, requestId: string) => {
    const photo = new FormData();
    photo.set("turn", JSON.stringify(send(requestId, "")));
    photo.set("file", new File([new Uint8Array(4097)], "photo.jpg", { type: "image/jpeg" }));
    const refusal = await call("owner", route, { method: "POST", body: photo });
    assert.equal(refusal.status, 413, await refusal.clone().text());
    assert.equal((await refusal.json()).error.code, "attachment_too_large");
  };
  const refuseId = randomUUID();
  await refusePhoto(turnRoute, refuseId);
  const firstRefuseId = randomUUID();
  await refusePhoto("/first-turns", firstRefuseId);

  const failedId = randomUUID();
  const failure = await call("owner", turnRoute, {
    method: "POST",
    body: send(failedId, "Synthetic failed turn"),
  });
  const stream = await failure.text();
  assert.equal(failure.status, 200, stream);
  assert.match(stream, /"type":"error"/u);
  const { runId } = JSON.parse(stream.split("\n", 1)[0]!);
  await waitForTelemetry(stateDir, runId);

  const post = (
    member: Member,
    requestId: string,
    linkedChat?: string,
    submissionId = randomUUID(),
    clientFailure?: object,
  ) =>
    call(member, "/reports", {
      method: "POST",
      body: { requestId, submissionId, ...(linkedChat && { chatId: linkedChat }), clientFailure },
    });
  const submissionId = randomUUID();
  const refused = await ok(
    await post("owner", refuseId, chatId, submissionId, { code: "timeout" }),
    201,
  );
  assert.equal(refused.feedback, null);
  assert.deepEqual(await ok(await post("owner", refuseId, chatId, submissionId)), refused);
  assert.deepEqual(await ok(await post("owner", refuseId), 409), { error: "already_reported" });
  const failed = await ok(await post("owner", failedId, chatId), 201);
  const lostId = randomUUID();
  assert.equal(
    (await post("owner", lostId, chatId, randomUUID(), { code: "http_error" })).status,
    400,
  );
  const lost = await ok(
    await post("owner", lostId, chatId, randomUUID(), { code: "http_error", httpStatus: 524 }),
    201,
  );
  const first = await ok(await post("owner", firstRefuseId), 201);
  const foreign = await ok(await post("recipient", refuseId, chatId), 201);
  const unseen = await ok(await post("recipient", randomUUID(), randomUUID()), 201);
  const detail = async (id: string) =>
    (await ok(await call("admin", `/admin/reports/${id}`))).report;
  const refusalReport = await detail(refused.report.id);
  assert.equal(refusalReport.failure.outcome, "refused");
  assert.equal(refusalReport.failure.code, "attachment_too_large");
  assert.equal(refusalReport.httpStatus, 413);
  assert.equal(refusalReport.requestId, refuseId);
  assert.ok(refusalReport.traceId);
  assert.equal(refusalReport.description, "");
  assert.equal(refusalReport.excerpt, "No details provided.");
  const failedReport = await detail(failed.report.id);
  assert.equal(failedReport.failure.outcome, "failed");
  assert.equal(failedReport.traceId, runId);
  const lostReport = await detail(lost.report.id);
  assert.equal(lostReport.chatId, chatId);
  assert.equal(lostReport.evidence.prompt, "");
  assert.equal(lostReport.evidence.response, "");
  assert.deepEqual(lostReport.failure, {
    outcome: "failed",
    code: "http_error",
    summary: "The app reported that this Send failed.",
    at: null,
  });
  assert.equal(lostReport.httpStatus, 524);
  assert.equal(lostReport.traceId, null);
  const chat = await ok(await call("admin", `/admin/reports/${lost.report.id}/chat`));
  assert.equal(chat.chat.state, "available");
  const firstReport = await detail(first.report.id);
  assert.equal(firstReport.failure.outcome, "refused");
  assert.equal(firstReport.httpStatus, 413);
  assert.equal(firstReport.chatId, null);
  assert.deepEqual((await ok(await call("admin", `/admin/reports/${first.report.id}/chat`))).chat, {
    state: "unavailable",
    reason: "no_chat",
  });
  const foreignReport = await detail(foreign.report.id);
  const unseenReport = await detail(unseen.report.id);
  assert.deepEqual(foreignReport.failure, unseenReport.failure);
  assert.equal(unseenReport.failure.summary, "No result was recorded when this report was sent.");
  assert.equal(foreignReport.chatId, null);
  assert.equal(foreignReport.traceId, null);
  assert.equal(foreignReport.metrics, null);
  const settledRunId = randomUUID();
  const profileId = memberId("owner");
  const settlement = await recordProtectedUsage(stateDir, {
    profileId,
    runId: settledRunId,
    model: "sparky/synthetic",
    messages: 1,
    tokens: 0,
    failed: true,
    now: Date.now(),
    telemetry: {
      id: settledRunId,
      profileId,
      memberLabel: "Synthetic member",
      createdAt: Date.now(),
      requestId: lostId,
      origin: "chat",
      agentId: "grogu",
      status: "failed",
      chatId,
      responseId: null,
      errorCode: "provider_failed",
      refusedModel: { provider: "sparky", id: "synthetic" },
      reasoningSummaryChars: null,
      admissionMs: null,
      providerStartMs: null,
      firstOutputMs: null,
      firstVisibleMs: null,
      completionMs: 1,
      files: [],
      requests: [],
      storageOverheadBytes: 0,
    },
  });
  assert.equal(settlement.telemetryRejection, undefined);
  const settled = await detail(lost.report.id);
  assert.equal(settled.failure.code, "provider_failed");
  assert.equal(settled.traceId, settledRunId);
  assert.equal(settled.model, "synthetic");

  const unreadableChat = await createChat("owner");
  await seedJournal("owner", unreadableChat, "Synthetic question", "Synthetic answer");
  const authority = { profileId, assertCurrent() {} };
  const retainedSource = await chats.readReportChatSource(authority, unreadableChat);
  const retainedResponse = retainedSource.chat.messages.find(({ role }) => role === "assistant");
  assert.ok(retainedResponse);
  const retainedAt = Date.now();
  const retainedBeforeDamage = await submitProtectedFeedbackReport(stateDir, {
    profileId,
    chatId: unreadableChat,
    responseId: retainedResponse.id,
    submissionId: randomUUID(),
    memberLabel: "Synthetic member",
    description: "Synthetic retained report",
    now: retainedAt,
    storageOverheadBytes: 4096,
    chatReference: captureProtectedReportChatReference(
      retainedSource.events,
      [],
      retainedAt,
      retainedSource.chat.title,
      retainedSource.source,
    ),
  });
  assert.equal(retainedBeforeDamage.kind, "created");
  const { protectedSdkJournal: journal } = await chats.readEntry(authority, unreadableChat);
  assert.ok(journal);
  const files = await createAuthorizedUserFiles({
    ...authority,
    usersRoot,
    encryption,
    maxBytes: 4096,
  });
  try {
    await files.remove(`${chatSdkJournalDirectory(unreadableChat)}/${journal.generation}`);
  } finally {
    files.dispose();
  }
  const unreadable = await ok(await post("owner", randomUUID(), unreadableChat), 201);
  assert.equal((await detail(unreadable.report.id)).evidence.state, "available");
  assert.deepEqual(
    (await ok(await call("admin", `/admin/reports/${unreadable.report.id}/chat`))).chat,
    { state: "unavailable", reason: "not_retained" },
  );
  assert.deepEqual(
    (await ok(await call("admin", `/admin/reports/${retainedBeforeDamage.report.id}/chat`))).chat,
    { state: "unavailable", reason: "not_retained" },
  );
  const retainedDetail = await detail(retainedBeforeDamage.report.id);
  assert.equal(retainedDetail.description, "Synthetic retained report");
  assert.equal(retainedDetail.evidence.prompt, "");
  assert.equal(retainedDetail.evidence.response, "");
  const { chats: ownerChats } = await ok(await call("owner", "/chats"));
  const damagedSummary = ownerChats.find((item: { id: string }) => item.id === unreadableChat);
  assert.ok(damagedSummary);
  await ok(
    await call("owner", `/chats/${unreadableChat}`, {
      method: "DELETE",
      headers: { "if-match": damagedSummary.version },
    }),
  );
  const list = await ok(await call("admin", "/admin/reports"));
  assert.deepEqual(
    list.reports.find((item: { id: string }) => item.id === refused.report.id).failure,
    refusalReport.failure,
  );

  const ratingChat = await createChat("owner");
  await seedJournal("owner", ratingChat, "Synthetic rating question", "Synthetic rating reply");
  const ratingRoute = `/chats/${ratingChat}`;
  const { chat: ratedChat } = await ok(await call("owner", ratingRoute));
  const responseId = ratedChat.messages.at(-1).id;
  const old = await submitProtectedFeedbackReport(stateDir, {
    profileId,
    chatId: ratingChat,
    responseId,
    submissionId: randomUUID(),
    memberLabel: "Synthetic member",
    description: "Synthetic expired description",
    now: Date.now() - 90 * 86400_000,
    storageOverheadBytes: 4096,
  });
  assert.equal(old.kind, "created");
  assert.equal((await call("admin", `/admin/reports/${old.report.id}`)).status, 404);
  const feedbackRoute = `${ratingRoute}/responses/${responseId}/feedback`;
  await ok(await call("owner", feedbackRoute, { method: "PUT", body: { rating: null } }));
  const [, rating] = await Promise.all([
    app.expireRetainedEvidence(Date.now()),
    call("owner", feedbackRoute, { method: "PUT", body: { rating: "up" } }),
  ]);
  assert.deepEqual((await ok(rating)).feedback, { responseId, rating: "up", reportId: null });

  const expired = await expireProtectedReportEvidence(stateDir, Date.now() + 91 * 86400_000, 0);
  assert.ok(expired.some(({ removed }) => removed.id === `run:${settledRunId}`));
  assert.ok(expired.some(({ removed }) => removed.id === `report:${lost.report.id}`));
  assert.equal((await call("admin", `/admin/reports/${lost.report.id}`)).status, 404);
  assert.equal((await call("admin", `/admin/reports/${first.report.id}`)).status, 404);
  const removed = await ok(await post("recipient", randomUUID()), 201);
  const retained = await ok(await post("owner", randomUUID()), 201);
  const removedPath = `/admin/reports/${removed.report.id}`;
  assert.equal((await call("admin", removedPath)).status, 200);
  await removeMember("recipient");
  assert.equal((await call("admin", removedPath)).status, 404);
  assert.equal((await call("admin", `/admin/reports/${retained.report.id}`)).status, 200);
  await stop();
  using telemetry = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  const event = telemetry
    .prepare(
      "SELECT http_status, facts_json FROM events WHERE trace_id = ? AND type = 'report.failure'",
    )
    .get(refused.report.id);
  assert.equal(event?.http_status, 413);
  assert.equal(JSON.parse(String(event?.facts_json)).attempt_trace_id, refusalReport.traceId);
  assert.equal(
    telemetry.prepare("SELECT trace_id FROM traces WHERE trace_id = ?").get(lost.report.id),
    undefined,
  );
});

void test("Send reports survive chat deletion during capture but not loss of authority", async (t) => {
  let checksUntilCapture = 0;
  const { call, ok, chats, id, seedJournal } = await createSharingFixture(t, undefined, undefined, {
    proxyDisclosures: (request) => {
      const race = request.headers.get("x-test-report-race");
      if (!race) {
        return undefined;
      }
      return async () => {
        if (race === "deletion") {
          await chats.delete(authority, deletedChatId, String(entry.updatedAt), async () => {});
        } else {
          // Checks after the disclosure hold, at capture entry, and at the post-ledger read.
          checksUntilCapture = 3;
        }
      };
    },
    revalidateIdentity: (request) => {
      if (
        request.headers.get("x-test-report-race") === "authority" &&
        checksUntilCapture > 0 &&
        --checksUntilCapture === 0
      ) {
        throw new ProtectedError(401, "unauthorized", "Sign in.");
      }
    },
  });
  const createChat = async (): Promise<string> =>
    (await ok(await call("owner", "/chats", { method: "POST", body: {} }))).chat.id;
  const deletedChatId = await createChat();
  const authority = { profileId: id("owner"), assertCurrent() {} };
  const entry = await chats.readEntry(authority, deletedChatId);
  const submit = (chatId: string, race: string) =>
    call("owner", "/reports", {
      method: "POST",
      headers: { "x-test-report-race": race },
      body: { submissionId: randomUUID(), chatId, requestId: randomUUID() },
    });
  const { report } = await ok(await submit(deletedChatId, "deletion"), 201);
  assert.deepEqual((await ok(await call("admin", `/admin/reports/${report.id}/chat`))).chat, {
    state: "unavailable",
    reason: "no_chat",
  });

  const revokedChatId = await createChat();
  await seedJournal("owner", revokedChatId, "Synthetic question", "Synthetic answer");
  await ok(await submit(revokedChatId, "authority"), 401);
  const list = await ok(await call("admin", "/admin/reports"));
  assert.deepEqual(
    list.reports.map((row: { id: string }) => row.id),
    [report.id],
  );
});

void test("the reports grant returns only the member chat prefix they attached", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  const { call, ok, chats, id, stateDir } = await createSharingFixture(t, undefined, undefined, {
    reportReader: createProtectedReportReader({
      digest,
      ownerSubject: subjects.admin,
      testClientId,
    }),
  });
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const profileId = id("owner");
  await sendSyntheticChatTurn(call, "owner", chatId, "Synthetic member question");
  const source = await chats.readReportChatSource({ profileId, assertCurrent() {} }, chatId);
  const reply = source.chat.messages.at(-1);
  assert.ok(reply?.role === "assistant");
  const responseId = reply.id;
  const runId = randomUUID();
  const healthRequestId = randomUUID();
  const now = Date.now();
  const diagnostics = {
    runId,
    outcome: "degraded",
    durationMs: 20,
    issue: {
      phase: "tool",
      reason: "tool_error",
      summary: "Seats.aero returned HTTP 429.",
      toolName: "Seats.aero",
      httpStatus: 429,
    },
    attempts: [],
  } as const;
  const healthFixture = {
    profileId,
    runId,
    model: "sparky/synthetic",
    messages: 1,
    tokens: 1,
    failed: false,
    now,
    telemetry: {
      id: runId,
      requestId: healthRequestId,
      runDetails: { landmarks: { nativeHotClaimed: 6, journalPublishSettled: 12 } },
      profileId,
      memberLabel: "Synthetic member",
      createdAt: now,
      origin: "chat",
      agentId: "grogu",
      status: "complete",
      chatId,
      responseId,
      errorCode: null,
      diagnostics: { ...diagnostics, attempts: [] },
      toolCalls: {
        truncated: false,
        calls: [
          {
            tool: "web_search",
            operation: "web_search",
            status: "done",
            durationMs: 4,
            inputBytes: 23,
            outputBytes: 45,
          },
          {
            tool: "recent_messages",
            operation: "recent_messages",
            status: "failed",
            durationMs: 2,
            failure: "tool_error",
            toolFailure: { stage: "host", errorClass: "Error", reason: "error_result" },
            hostFailureDetail: "invalid-arguments",
          },
        ],
      },
      reasoningSummaryChars: null,
      admissionMs: 4,
      providerStartMs: 8,
      firstOutputMs: 10,
      firstVisibleMs: 11,
      completionMs: 12,
      files: [],
      requests: [
        {
          requestId: randomUUID(),
          provider: "sparky",
          model: "synthetic",
          outcome: "complete",
          usageSource: null,
          wallDurationMs: 9,
          inputTokens: null,
          outputTokens: 8192,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          outputLimitStops: 1,
        },
      ],
      storageOverheadBytes: 0,
    },
  } satisfies Parameters<typeof recordProtectedUsage>[1];
  await recordProtectedUsage(stateDir, healthFixture);
  const submitted = await submitProtectedFeedbackReport(stateDir, {
    profileId,
    memberLabel: "Synthetic member",
    chatId,
    responseId,
    submissionId: randomUUID(),
    description: "Synthetic member report",
    now,
    storageOverheadBytes: 1024,
    chatReference: captureProtectedReportChatReference(
      source.events,
      [],
      now,
      chat.title,
      source.source,
    ),
  });
  assert.ok(submitted.kind === "created");
  await sendSyntheticChatTurn(call, "owner", chatId, "Synthetic later private message");
  const detail = await ok(
    await call("development", `/report-reader/reports/${submitted.report.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.match(JSON.stringify(detail.transcript), /Synthetic member question/u);
  assert.match(JSON.stringify(detail.transcript), /Synthetic reply/u);
  assert.doesNotMatch(JSON.stringify(detail), /Synthetic later private message/u);
  const later = await chats.readReportChatSource({ profileId, assertCurrent() {} }, chatId);
  const laterReply = later.chat.messages.at(-1);
  assert.equal(laterReply?.role, "assistant");
  const olderEvents = structuredClone(later.events);
  olderEvents.at(-1)!.message.content = `Checking the source.\n\n${laterReply.text}`;
  const older = await submitProtectedFeedbackReport(stateDir, {
    profileId,
    memberLabel: "Synthetic member",
    chatId,
    responseId: laterReply.id,
    submissionId: randomUUID(),
    description: "Synthetic report with a previous transcript digest",
    now,
    storageOverheadBytes: 1024,
    chatReference: captureProtectedReportChatReference(
      olderEvents,
      [],
      now,
      chat.title,
      source.source,
    ),
  });
  assert.ok(older.kind === "created");
  const olderRoute = `/admin/reports/${older.report.id}`;
  const olderDetail = await ok(await call("admin", olderRoute));
  assert.equal(olderDetail.report.id, older.report.id);
  const olderTranscript = await ok(await call("admin", `${olderRoute}/chat`));
  assert.deepEqual(olderTranscript.chat, { state: "unavailable", reason: "not_retained" });
  const olderExport = await ok(
    await call("development", `/report-reader/reports/${older.report.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(olderExport.report.id, older.report.id);
  assert.equal(olderExport.transcript, undefined);
  const telemetry = await ok(
    await call("development", `/report-reader/telemetry?chatId=${chatId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  const matching = telemetry.runs.find((item: { id: string }) => item.id === runId);
  assert.equal(matching?.admissionMs, 4);
  assert.equal(matching.toolCalls, undefined);
  assert.ok(
    telemetry.activity[0]?.responses.some(
      (item: { responseId: string }) => item.responseId === responseId,
    ),
  );
  assert.doesNotMatch(JSON.stringify(telemetry), /Synthetic member (?:question|answer|search)/u);
  const exact = await ok(
    await call("development", `/report-reader/telemetry?runId=${runId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.deepEqual(
    exact.runs.map((run: { diagnostics?: unknown }) => run.diagnostics),
    [diagnostics],
  );
  assert.equal(exact.runs[0].toolCalls, undefined);
  assert.equal(detail.telemetry.runs[0].toolCalls, undefined);
  const reader = { headers: { Authorization: `Bearer ${token}` } };
  await ok(
    await call("development", `/report-reader/health?requestId=${healthRequestId}`, reader),
    404,
  );
  await ok(await call("development", `/report-reader/health?runId=${runId}`, reader), 404);
  assert.equal((await call("owner", "/admin/health")).status, 403);
  const isolatedHeaders = { "x-test-login": "owner-test" };
  const ownerStorageHeaders = { ...isolatedHeaders, "x-grogu-owner-storage": "owner" };
  await ok(await call("admin", "/admin/health", { headers: isolatedHeaders }), 403);
  const deniedPush = await ok(
    await call("admin", "/admin/push/test", { method: "POST", headers: ownerStorageHeaders }),
    403,
  );
  assert.equal(deniedPush.error.code, "owner_required");
  const httpFailure = protectedApiFailure(
    "/api/protected/v1/chats/synthetic-private-chat",
    "DELETE",
    500,
    "operation_failed",
    9,
  );
  const encoded = encodeProtectedClientFailure({
    kind: "connection",
    reason: "timeout",
    error: "TimeoutError",
    build: "dev",
    method: "GET",
    path: "/api/protected/v1/chats",
  });
  const appFailure = encoded && protectedAppFailure(encoded);
  const sendEvent = {
    kind: "send",
    id: randomUUID(),
    code: "http_error",
    httpStatus: 524,
    clientAt: Date.now(),
    build: "dev",
  };
  const sendResponse = await call("owner", "/client-errors", { method: "POST", body: sendEvent });
  assert.equal(sendResponse.status, 204);
  const sendMetadata = sendResponse.headers.get(protectedClientFailureHeader);
  const sendFailure = sendMetadata && protectedAppFailure(sendMetadata);
  assert.deepEqual(sendFailure, {
    failure_id: sendEvent.id,
    at_ms: sendEvent.clientAt,
    trace_id: null,
    kind: "send",
    reason: "http_error",
    status: 524,
    build: "dev",
    count: 1,
  });
  assert.equal(
    (
      await call("owner", "/client-errors", {
        method: "POST",
        body: { ...sendEvent, requestId: randomUUID() },
      })
    ).status,
    400,
  );
  assert.equal(
    (await call("development", "/client-errors", { method: "POST", body: sendEvent })).status,
    401,
  );
  assert.ok(httpFailure && appFailure && sendFailure);
  const { createProtectedTelemetryWriter } = await import("./telemetry-store.js");
  const writer = createProtectedTelemetryWriter(stateDir);
  try {
    await writer.write({
      traces: [],
      spans: [],
      events: [],
      failures: [httpFailure, appFailure, sendFailure, sendFailure],
    });
  } finally {
    await writer.close();
  }
  const ownerHealth = await ok(
    await call("admin", "/admin/health", { headers: ownerStorageHeaders }),
  );
  assert.deepEqual(ownerHealth.apiResponses.groups, [
    {
      method: "DELETE",
      route: "/api/protected/v1/chats/:chat",
      status: 500,
      reason: "operation_failed",
      count: 1,
      maxLatencyMs: 9,
    },
  ]);
  assert.deepEqual(
    ownerHealth.apiResponses.clientFailures.map(({ lastAt, ...failure }: { lastAt: number }) => {
      assert.equal(typeof lastAt, "number");
      return failure;
    }),
    [
      {
        kind: "connection",
        reason: "timeout",
        error: "TimeoutError",
        build: "dev",
        method: "GET",
        route: "/api/protected/v1/chats",
        count: 1,
      },
      { kind: "send", reason: "http_error", status: 524, build: "dev", count: 1 },
    ],
  );
  const reportHealth = await ok(
    await call("development", "/report-reader/health", {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.deepEqual(reportHealth.apiResponses, ownerHealth.apiResponses);
  assert.equal(reportHealth.sparkyHealth, ownerHealth.sparkyHealth);
  const summary = await ok(await call("admin", `/admin/health?from=${now}&to=${now + 1}`));
  assert.equal(summary.counts.runs, 0);
  assert.deepEqual(await ok(await call("owner", `/chats/${chatId}/turn-diagnostics`)), {
    diagnostics: [diagnostics],
  });
  assert.equal((await call("recipient", `/chats/${chatId}/turn-diagnostics`)).status, 404);
});
void test("owner chat activity appears in reports, telemetry, Health, and Usage", async (t) => {
  const { token, digest } = issueProtectedReportReader(subjects.admin, "d".repeat(32) + ".access");
  const { call, ok, id, stateDir, seedJournal } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.input.text === "Synthetic provider failure") {
        throw new ProtectedError(504, "provider_timeout", "Synthetic provider timeout");
      }
    },
    undefined,
    {
      reportReader: createProtectedReportReader({
        digest,
        ownerSubject: subjects.admin,
        testClientId: "d".repeat(32) + ".access",
      }),
    },
  );
  const { chat } = await ok(await call("owner", "/chats", { method: "POST", body: {} }));
  const chatId: string = chat.id;
  const now = Date.now();
  await seedJournal("owner", chatId, "Synthetic question", "Synthetic answer");
  const owned = await ok(await call("owner", `/chats/${chatId}`));
  const responseId: string = owned.chat.messages.at(-1).id;
  const seed = (member: "owner" | "recipient", description: string) =>
    submitProtectedFeedbackReport(stateDir, {
      profileId: id(member),
      memberLabel: "Synthetic member",
      chatId,
      responseId,
      submissionId: randomUUID(),
      description,
      now: member === "owner" ? now - 1 : now,
      storageOverheadBytes: 0,
    });
  const ownerReport = await seed("owner", "Synthetic owner description");
  const other = await seed("recipient", "Synthetic unrelated description");
  assert.ok(ownerReport.kind === "created" && other.kind === "created");
  const run = async (member: "owner" | "recipient", createdAt: number) => {
    const runId = randomUUID();
    const profileId = id(member);
    await recordProtectedUsage(stateDir, {
      runId,
      profileId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 10,
      failed: false,
      now: createdAt,
      telemetry: {
        id: runId,
        profileId,
        memberLabel: "Synthetic member",
        createdAt,
        origin: "chat",
        agentId: "grogu",
        status: "complete",
        chatId,
        responseId,
        errorCode: null,
        reasoningSummaryChars: null,
        admissionMs: null,
        providerStartMs: null,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 1,
        files: [],
        requests: [
          {
            requestId: randomUUID(),
            provider: "sparky",
            model: "synthetic",
            outcome: "complete",
            usageSource: "provider",
            wallDurationMs: 1,
            inputTokens: 7,
            outputTokens: 3,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
        ],
        storageOverheadBytes: 0,
      },
    });
    return runId;
  };
  const ownerRunId = await run("owner", now - 1);
  await run("recipient", now);
  const usage = await listProtectedUsage(stateDir, id("owner"), now);
  assert.ok(JSON.stringify(usage).includes("sparky/synthetic"), JSON.stringify(usage));

  const reader = { headers: { Authorization: `Bearer ${token}` } };
  const reports = "/admin/reports";
  const both = [ownerReport.report.id, other.report.id].toSorted();
  const list = await ok(await call("admin", reports, {}));
  assert.deepEqual(list.reports.map((report: { id: string }) => report.id).toSorted(), both);
  await ok(await call("admin", `${reports}/${ownerReport.report.id}`, {}));
  await ok(await call("admin", `${reports}/${ownerReport.report.id}/chat`, {}));
  const scoped = await ok(await call("development", "/report-reader/reports", reader));
  assert.deepEqual(scoped.reports.map((report: { id: string }) => report.id).toSorted(), both);
  await ok(
    await call("admin", `${reports}/${ownerReport.report.id}`, {
      method: "PATCH",
      body: { status: "reviewed" },
    }),
  );
  const granted = await ok(
    await call("development", `/report-reader/telemetry?chatId=${chatId}`, reader),
  );
  assert.deepEqual(
    granted.runs.map((row: { personId: string }) => row.personId).toSorted(),
    [id("owner"), id("recipient")].toSorted(),
  );
  await ok(await call("admin", `/admin/health?requestId=${ownerRunId}`), 404);

  const reply = await call("owner", `/chats/${chatId}/turns`, {
    method: "POST",
    body: { text: "Synthetic provider failure", provider: "sparky", model: "synthetic" },
  });
  assert.equal(reply.status, 200);
  await reply.text();
  const details: unknown = await ok(await call("owner", `/chats/${chatId}/turn-diagnostics`));
  assert.ok(Value.Check(ProtectedChatTurnDiagnosticsResponseSchema, details));
  assert.equal(details.diagnostics[0]?.outcome, "failed");
  const page = await readProtectedTelemetryPage(stateDir, { now: Date.now(), days: "all" });
  const failed = page.runs.find((row) => row.id === details.diagnostics[0]?.runId);
  assert.equal(failed?.personId, id("owner"));
  assert.equal(failed?.errorCode, "provider_timeout");
  const totals = await listProtectedTelemetry(stateDir, { now: Date.now(), days: 7 });
  assert.equal(totals.totals.runs, 3);
  assert.equal(totals.totals.reports, 2);
});

void test("report lists and descriptions hold the exact chat through HTTP cancellation", async (t) => {
  const entry = createProtectedEntryDisclosures();
  const { app, stateDir, id } = await createSharingFixture(t, undefined, undefined, {
    proxyDisclosures: (request) => {
      const requestId = request.headers.get(proxyDisclosureHeader);
      return requestId
        ? async (target, kind) => entry.hold(requestId, "synthetic-runtime", target, kind)
        : undefined;
    },
  });
  const target = { ownerProfileId: id("owner"), chatId: randomUUID() };
  const report = await submitProtectedFeedbackReport(stateDir, {
    profileId: target.ownerProfileId,
    chatId: target.chatId,
    responseId: randomUUID(),
    submissionId: randomUUID(),
    memberLabel: "Synthetic member",
    description: "Synthetic retained description",
    now: Date.now(),
    storageOverheadBytes: 0,
  });
  assert.equal(report.kind, "created");
  const settled = [createDeferredCore<void>(), createDeferredCore<void>()];
  const server = createProtectedServer("https://alcove.example", async (request, onSettled) => {
    if (!request.headers.has("x-test-pause-body")) {
      return await app.fetch(request, onSettled);
    }
    const publicRequest = entry.begin(onSettled);
    request.headers.set(proxyDisclosureHeader, publicRequest.id);
    const response = await app.fetch(request, onSettled);
    onSettled(() => settled[Number(request.headers.get("x-test-pause-body"))]!.resolve());
    if (!response.ok) {
      return response;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          if (request.signal.aborted) {
            controller.close();
          } else {
            request.signal.addEventListener("abort", () => controller.close(), { once: true });
          }
        },
      }),
      response,
    );
  });
  const cancel = [new AbortController(), new AbortController()];
  t.after(() => {
    for (const controller of cancel) {
      controller.abort();
    }
    server.closeAllConnections();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const remote = (route: string, index?: number) =>
    fetch(`http://127.0.0.1:${address.port}/api/protected/v1${route}`, {
      headers: {
        origin: "https://alcove.example",
        "x-test-subject": subjects.admin,
        "x-grogu-profile": id("admin"),
        ...(index === undefined ? {} : { "x-test-pause-body": String(index) }),
      },
      signal: index === undefined ? undefined : cancel[index]!.signal,
    });
  const list = await remote("/admin/reports", 0);
  assert.equal(list.status, 200);
  const detail = await remote(`/admin/reports/${report.report.id}`, 1);
  assert.equal(detail.status, 200);
  assert.ok(app.chatDisclosures.hasActive(target));
  assert.equal(entry.status(target), "active");
  assert.equal(entry.status({ ...target, ownerProfileId: id("recipient") }), "idle");
  const drain = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
  assert.equal((await remote("/admin/reports")).status, 503);
  cancel[0]!.abort();
  await settled[0]!.promise;
  assert.ok(app.chatDisclosures.hasActive(target));
  assert.equal(entry.status(target), "active");
  cancel[1]!.abort();
  await settled[1]!.promise;
  const closed = await drain;
  assert.equal(closed.status, "closed");
  closed.reopen();
  assert.equal(entry.status(target), "idle");
});

void test("Main inbox copies hold the exact target through HTTP and Web Push settlement", async (t) => {
  const entry = createProtectedEntryDisclosures();
  const generation = "synthetic-runtime";
  const prompts: string[] = [];
  const notificationRule = "Notify every run, even when the count cannot be verified.";
  const automationName = "First synthetic alert";
  const attribution = `**From ${automationName}**\n\n`;
  const headline = "Synthetic reply for the automation.";
  const longAlert = `${headline}\n${"x".repeat(3998 - attribution.length - headline.length)}\u{1F680}tail`;
  const { app, call, ok, id } = await createSharingFixture(
    t,
    async (turn) => {
      if (turn.decideNotification) {
        prompts.push(turn.input.text);
        turn.decideNotification(true);
        await publishSyntheticReply(
          turn,
          `[[GROGU_NOTIFICATION]]\n${longAlert}\n[[/GROGU_NOTIFICATION]]`,
        );
        return true;
      }
      return undefined;
    },
    undefined,
    {
      maxFileBytes: protectedMaxFileBytes,
      proxyDisclosures: (request) => {
        const requestId = request.headers.get(proxyDisclosureHeader);
        return requestId
          ? async (target, kind) => entry.hold(requestId, randomUUID(), target, kind)
          : undefined;
      },
    },
  );
  const origin = "https://alcove.example";
  const inbox = "/automations/inbox";
  const ownerProfileId = id("owner");
  const { chatId } = await ok(await call("owner", "/conversations/main", {}));
  await ok(await call("recipient", "/conversations/main", {}));
  const target = { ownerProfileId, chatId };
  const started = createDeferredCore<string>();
  const settleSend = createDeferredCore<void>();
  const diagnostics = Array.from({ length: 3 }, () => createDeferredCore<string>());
  const pendingDiagnostics = [...diagnostics];
  const stderr = process.stderr.write;
  t.mock.method(process.stderr, "write", (...args: Parameters<typeof stderr>) => {
    const line = String(args[0]);
    if (line.startsWith('{"event":"automation-alert-push"')) {
      pendingDiagnostics.shift()?.resolve(line);
    }
    return Reflect.apply(stderr, process.stderr, args);
  });
  let sends = 0;
  t.mock.method(
    webPush.runtime,
    "sendNotification",
    async (_subscription: WebPushSendArguments[0], payload: WebPushSendArguments[1]) => {
      assert.ok(typeof payload === "string");
      sends++;
      started.resolve(payload);
      await settleSend.promise;
      throw Object.assign(new Error("Synthetic transport failure"), { statusCode: 503 });
    },
  );
  const catalog = await ok(await call("owner", "/automations/catalog"));
  const create = async (name: string) =>
    (
      await ok(
        await call("owner", "/automations", {
          method: "POST",
          body: {
            name,
            instructions: "Summarize synthetic material.",
            whenToNotify: notificationRule,
            agentId: catalog.defaultAgentId,
            model: { provider: "sparky", id: "synthetic" },
            schedule: { kind: "every", everyMs: 60_000 },
          },
        }),
        201,
      )
    ).automation.id;
  const first = await create(automationName);
  const second = await create("Second synthetic alert");
  await app.startAutomations(() => {});
  await ok(
    await call("owner", "/push/subscribe", {
      method: "POST",
      body: {
        endpoint: "https://push.example.invalid/main",
        keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
      },
    }),
  );
  const run = async (automationId: string) =>
    await ok(await call("owner", `/automations/${automationId}/run`, { method: "POST" }), 202);
  const listen = async (server: ReturnType<typeof createProtectedServer>) => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    return `http://127.0.0.1:${address.port}`;
  };
  const pauseBody = async (request: Request, response: Response) => {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          if (request.signal.aborted) {
            controller.close();
          } else {
            request.signal.addEventListener("abort", () => controller.close(), { once: true });
          }
        },
      }),
      response,
    );
  };
  const runtimeSettled = createDeferredCore<void>();
  const runtimeUrl = await listen(
    createProtectedServer(origin, async (request, onSettled) => {
      const response = await app.fetch(request, onSettled);
      response.headers.set(runtimeDisclosureHeader, generation);
      if (request.headers.get("x-test-pause-body") === "0" && response.ok) {
        onSettled(runtimeSettled.resolve);
        return await pauseBody(request, response);
      }
      return response;
    }),
  );
  const proxy = createProtectedReleaseEntry({ origin, runtimeUrl, fetch, disclosures: entry });
  const settled = [createDeferredCore<void>(), createDeferredCore<void>()];
  const entryUrl = await listen(
    createProtectedServer(origin, async (request, onSettled) => {
      const response = await proxy.fetch(request, onSettled);
      const pause = request.headers.get("x-test-pause-body");
      if (pause === null || !response.ok) {
        return response;
      }
      onSettled(() => settled[Number(pause)]!.resolve());
      return pause === "1" ? await pauseBody(request, response) : response;
    }),
  );
  const cancel = [new AbortController(), new AbortController()];
  const remote = (member: "owner" | "recipient", index?: number) =>
    fetch(`${entryUrl}/api/protected/v1${inbox}`, {
      headers: {
        origin,
        "x-test-subject": subjects[member],
        "x-grogu-profile": id(member),
        ...(index === undefined ? {} : { "x-test-pause-body": String(index) }),
      },
      signal: index === undefined ? undefined : cancel[index]!.signal,
    });
  try {
    const firstRun = await run(first);
    const payload = JSON.parse(await started.promise);
    const [prompt] = prompts;
    assert.ok(prompt);
    assert.ok(prompt.includes(notificationRule));
    assert.doesNotMatch(prompt, /notify:true only when the member has something new/u);
    assert.match(prompt, /Follow the member's notification intent/u);
    assert.match(
      prompt,
      /If this result does not qualify, call notification_decision with notify:false/u,
    );
    assert.equal(payload.title, "Grogu · First synthetic alert");
    assert.match(payload.url, new RegExp(`^/#main/${chatId}/`));
    assert.equal(payload.body, headline);
    const pushActive = app.chatDisclosures.hasActive(target);
    for (const index of [0, 1]) {
      const response = await remote("owner", index);
      assert.equal(response.status, 200);
      const { value } = await response.body!.getReader().read();
      const projected = JSON.parse(new TextDecoder().decode(value));
      assert.equal(projected.entries[0].main.chatId, chatId);
      const { text } = projected.entries[0];
      assert.ok(text.length <= 4000, `Inbox preview is ${text.length} code units`);
      assert.ok(text === `${(attribution + longAlert).slice(0, 3999)}\u2026`);
      if (index === 0) {
        const { chat } = await ok(await call("owner", `/chats/${chatId}`));
        const saved = (chat.messages as ProtectedMessage[]).find(
          (message) => message.id === projected.entries[0].main.messageId,
        );
        assert.ok(saved, "The preview must link to its saved Main post.");
        assert.ok(saved.text === attribution + longAlert, "Main must keep the full post.");
      }
    }
    assert.equal(entry.status(target), "active");
    assert.equal(pushActive, true, "The native send must still hold Main before it settles.");
    const drain = app.chatDisclosures.closeTrackedAdmission(target, AbortSignal.timeout(10_000));
    await ok(await remote("owner"), 503);
    assert.deepEqual(await ok(await remote("recipient")), { entries: [] });
    const secondRun = await run(second);
    assert.deepEqual(JSON.parse(await diagnostics[0]!.promise), {
      event: "automation-alert-push",
      runId: secondRun.runId,
      outcome: "main-admission-closed",
    });
    assert.equal(sends, 1);
    settleSend.resolve();
    assert.partialDeepStrictEqual(JSON.parse(await diagnostics[1]!.promise), {
      runId: firstRun.runId,
      postCount: 1,
      outcome: "rejected",
      accepted: 0,
      failed: 1,
    });
    assert.equal(app.chatDisclosures.hasActive(target), true, "The runtime body is still open.");
    cancel[0]!.abort();
    await settled[0]!.promise;
    await runtimeSettled.promise;
    const closed = await drain;
    assert.equal(closed.status, "closed");
    assert.equal(
      entry.status(target),
      "active",
      "The second public body outlives its runtime body.",
    );
    cancel[1]!.abort();
    await settled[1]!.promise;
    assert.equal(entry.status(target), "idle");
    closed.reopen();
  } finally {
    cancel.forEach((controller) => controller.abort());
    settleSend.resolve();
  }
});

void test("Main reports retain automation context when the run chat is gone", async (t) => {
  const testClientId = "d".repeat(32) + ".access";
  const { token, digest } = issueProtectedReportReader(subjects.admin, testClientId);
  let modelResults: { unscoped: unknown; scoped: unknown; history: unknown } | undefined;
  let searchAnchor: { chatId: string; postId: string } | undefined;
  const { call, ok, stateDir, id, chats, seedJournal, appendJournalPost } =
    await createSharingFixture(
      t,
      async (turn) => {
        assert.ok(searchAnchor);
        const { chatId, postId } = searchAnchor;
        const options = {
          agentSessionKey: turn.target.sessionKey,
          config: { session: { store: turn.target.storePath } },
          callGateway: async () => assert.fail("Use the protected host session store."),
        };
        await withHostSessionAccess(turn.sessionAccess, async () => {
          const searchTool = createSessionsSearchTool(options);
          const unscoped = await searchTool.execute("search-all", { query: "research finding" });
          const scoped = await searchTool.execute("search-main", {
            sessionKey: "main",
            query: "research finding",
          });
          const history = await createSessionsHistoryTool(options).execute("open-post", {
            sessionKey: "main",
            sessionId: chatId,
            messageId: postId,
            limit: 1,
          });
          modelResults = {
            unscoped: unscoped.details,
            scoped: scoped.details,
            history: history.details,
          };
        });
      },
      undefined,
      {
        maxFileBytes: null,
        reportReader: createProtectedReportReader({
          digest,
          ownerSubject: subjects.admin,
          testClientId,
        }),
      },
    );
  const profileId = id("admin");
  const main = await ok(await call("admin", "/conversations/main", {}));
  const search = async (member: Member, query: string) =>
    ok(await call(member, "/chats/search", { method: "POST", body: { query } }));
  const catalog = await ok(await call("admin", "/automations/catalog"));
  const { automation } = await ok(
    await call("admin", "/automations", {
      method: "POST",
      body: {
        name: "Synthetic report automation",
        instructions: "Summarize synthetic material.",
        whenToNotify: "Only when useful.",
        agentId: catalog.defaultAgentId,
        model: { provider: "sparky", id: "synthetic" },
        schedule: { kind: "every", everyMs: 60_000 },
      },
    }),
    201,
  );
  const automationId: string = automation.id;
  const runId = randomUUID();
  const now = Date.now();
  const lifecycle: ProtectedAutomationLifecycleAuthority = {
    profileId,
    revalidate: async () => {},
    assertCurrent() {},
    enrollPublication: () => ({ finish: () => {} }),
    reserveStorage: async () => ({ settle: () => {}, release: () => {} }),
    reserveReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveBatchReplacement: async () => ({ settle: () => {}, release: () => {} }),
    reserveRecipient: async () => ({ settle: () => {}, release: () => {} }),
    retireStorage: () => {},
    retainUncertainCommit: () => assert.fail("Unexpected lifecycle reconciliation."),
  };
  assert.equal(
    (
      await writeProtectedAutomationLifecycle(
        stateDir,
        { kind: "provision", profileId, automationId },
        lifecycle,
      )
    ).status,
    "committed",
  );
  const queued = await writeProtectedAutomationLifecycle(
    stateDir,
    {
      kind: "queue",
      profileId,
      automationId,
      runId,
      definitionRevision: Number(automation.version),
      contextAccess: "member",
      trigger: "manual",
      scheduledAtMs: now,
      now,
    },
    lifecycle,
  );
  assert.equal(queued.status, "committed");
  const runChat = await chats.create(lifecycle, "Synthetic run", undefined, undefined, {
    chatId: randomUUID(),
    automationId,
  });
  const recordRun = (telemetryRunId: string, origin: "automation" | "chat", chatId: string) =>
    recordProtectedUsage(stateDir, {
      profileId,
      runId: telemetryRunId,
      model: "sparky/synthetic",
      messages: 1,
      tokens: 1,
      failed: false,
      now,
      telemetry: {
        id: telemetryRunId,
        profileId,
        memberLabel: "Synthetic member",
        createdAt: now,
        origin,
        agentId: "grogu",
        status: "complete",
        chatId,
        responseId: randomUUID(),
        errorCode: null,
        reasoningSummaryChars: null,
        admissionMs: null,
        providerStartMs: null,
        firstOutputMs: null,
        firstVisibleMs: null,
        completionMs: 1,
        files: [],
        requests: [],
        storageOverheadBytes: 1024,
      },
    });
  const chatRunId = randomUUID();
  await recordRun(runId, "automation", runChat.id);
  await recordRun(chatRunId, "chat", randomUUID());
  const { chat: linked } = await ok(await call("admin", "/chats", { method: "POST", body: {} }));
  await seedJournal("admin", linked.id, "Synthetic question", "Synthetic reply.");
  assert.deepEqual((await search("admin", "keelson")).matches, []);
  const linkedEntry = await chats.readEntry(lifecycle, linked.id);
  assert.ok(linkedEntry.lifecycleRevision);
  const linkedPostId = randomUUID();
  const linkedPost = await publishProtectedMainPost(stateDir, lifecycle, {
    chatId: linked.id,
    lifecycleRevision: linkedEntry.lifecycleRevision,
    now: Date.now(),
    message: {
      id: linkedPostId,
      text: "Synthetic linked automation finding. Keelson.",
      role: "assistant",
      status: "complete",
      automationAlert: { automationId, runId, resultId: randomUUID(), audience: "owner" },
    },
  });
  assert.equal(linkedPost.status, "published");
  await t.test("finds an automation post added after indexing and opens its page", async () => {
    const { matches, incomplete } = await search("admin", "keelson");
    assert.equal(incomplete, false);
    assert.deepEqual(
      matches.map((match: { chatId: string; messageId: string }) => [
        match.chatId,
        match.messageId,
      ]),
      [[linked.id, linkedPostId]],
    );
    const anchored: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${linked.id}?limit=1&from=${linkedPostId}`),
    );
    assert.equal(anchored.chat.messages[0]?.id, linkedPostId);
    assert.deepEqual((await search("recipient", "keelson")).matches, []);
  });
  const linkedReport = await ok(
    await call("admin", "/reports", {
      method: "POST",
      body: { submissionId: randomUUID(), chatId: linked.id, responseId: linkedPostId },
    }),
    201,
  );
  const linkedDetail = await ok(await call("admin", `/admin/reports/${linkedReport.report.id}`));
  assert.equal(linkedDetail.report.evidence.state, "available");
  assert.equal(linkedDetail.report.evidence.prompt, "");
  assert.equal(
    linkedDetail.report.evidence.response,
    "Synthetic linked automation finding. Keelson.",
  );
  await ok(
    await call("admin", `/admin/reports/${linkedReport.report.id}`, {
      method: "PATCH",
      body: { status: "reviewed" },
    }),
  );
  const reportAlert = async (alertRunId: string) => {
    const source = { automationId, runId: alertRunId };
    const alert = {
      ...source,
      resultId: randomUUID(),
      audience: "owner" as const,
      automationName: "Synthetic report automation",
    };
    const text = "[[GROGU_NOTIFICATION]]\nA synthetic Research finding.\n[[/GROGU_NOTIFICATION]]";
    let postId: string;
    if (alertRunId === runId) {
      const { lifecycleRevision } = await chats.readEntry(lifecycle, main.chatId);
      assert.ok(lifecycleRevision);
      postId = randomUUID();
      const posted = await publishProtectedMainPost(stateDir, lifecycle, {
        chatId: main.chatId,
        lifecycleRevision,
        now,
        message: {
          id: postId,
          text,
          role: "assistant",
          status: "complete",
          automationAlert: alert,
        },
      });
      assert.equal(posted.status, "published");
      const { chat } = await ok(await call("admin", `/chats/${main.chatId}`, {}));
      assert.ok(chat.messages.some((message: ProtectedMessage) => message.id === postId));
      await ok(
        await call("admin", `/chats/${runChat.id}`, {
          method: "DELETE",
          headers: { "If-Match": runChat.version },
        }),
      );
      assert.equal((await call("admin", `/chats/${runChat.id}`, {})).status, 404);
    } else {
      const receipt = await appendJournalPost(
        "admin",
        main.chatId,
        `synthetic-main-report:${alertRunId}`,
        {
          text,
          alert,
        },
      );
      postId = receipt.messageId;
    }
    const response = await ok(
      await call("admin", "/reports", {
        method: "POST",
        body: {
          submissionId: randomUUID(),
          chatId: main.chatId,
          responseId: postId,
          description: "Explain the finding.",
        },
      }),
      201,
    );
    const route = `/admin/reports/${response.report.id}`;
    assert.equal(response.feedback.reportId, response.report.id);
    for (const status of ["open", "all"]) {
      const { reports, openCount } = await ok(
        await call("admin", `/admin/reports?status=${status}`, {}),
      );
      assert.ok(reports.some((report: { id: string }) => report.id === response.report.id));
      assert.ok(openCount > 0);
    }
    const detail = await ok(await call("admin", route, {}));
    assert.deepEqual(detail.report.automation, source);
    const ownerDetail = await ok(
      await call("development", `/report-reader/reports/${response.report.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    const retained = await ok(await call("admin", `${route}/chat`, {}));
    assert.equal(retained.chat.state, "available");
    assert.ok(
      retained.chat.items.some(
        (item: { responseId?: string; text?: string }) =>
          item.responseId === postId && item.text?.includes("A synthetic Research finding."),
      ),
    );
    return { route, detail, ownerDetail, postId };
  };
  const { route, detail, ownerDetail, postId: mainPostId } = await reportAlert(runId);
  await t.test("finds an automation post in a chat without a journal", async () => {
    assert.equal((await chats.readEntry(lifecycle, main.chatId)).protectedSdkJournal, undefined);
    const { matches } = await search("admin", "research finding");
    assert.ok(matches.some((match: { messageId: string }) => match.messageId === mainPostId));
    const anchored: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${main.chatId}?limit=1&from=${mainPostId}`),
    );
    assert.equal(anchored.chat.messages[0]?.id, mainPostId);
  });
  await t.test("the model can search a posts-only chat and read its result", async () => {
    searchAnchor = { chatId: main.chatId, postId: mainPostId };
    const { chat: queryChat } = await ok(
      await call("admin", "/chats", {
        method: "POST",
        body: {},
      }),
    );
    const response = await call("admin", `/chats/${queryChat.id}/turns`, {
      method: "POST",
      body: { text: "Synthetic search probe", provider: "sparky", model: "synthetic" },
    });
    const stream = await response.text();
    assert.equal(response.status, 200, stream);
    assert.match(stream, /"type":"done"/u);
    assert.doesNotMatch(stream, /"type":"error"/u);
    assert.ok(modelResults);
    for (const result of [modelResults.unscoped, modelResults.scoped, modelResults.history]) {
      assert.match(JSON.stringify(result), new RegExp(mainPostId, "u"));
    }
  });
  assert.equal(detail.report.metrics.id, runId);
  assert.equal(detail.report.evidence.prompt, "");
  assert.equal(detail.report.evidence.response, "A synthetic Research finding.");
  assert.equal(detail.report.evidence.automationName, "Synthetic report automation");
  assert.deepEqual(ownerDetail.report.automation, { automationId, runId });
  assert.equal(ownerDetail.mainPost.automationAlert.runId, runId);
  assert.equal(ownerDetail.mainPost.automationAlert.automationName, "Synthetic report automation");
  assert.match(ownerDetail.mainPost.text, /A synthetic Research finding\./u);
  assert.equal(ownerDetail.automationRun.run.id, runId);
  assert.equal(ownerDetail.automationRun.run.status, "queued");
  assert.deepEqual(
    ownerDetail.telemetry.runs.map((run: { id: string }) => run.id),
    [runId],
  );
  const reviewed = await ok(
    await call("admin", route, { method: "PATCH", body: { status: "reviewed" } }),
  );
  assert.equal(reviewed.report.status, "reviewed");
  assert.equal((await ok(await call("admin", "/admin/reports?status=open", {}))).openCount, 0);
  const unrelated = await reportAlert(chatRunId);
  const retained = await ok(await call("admin", `${route}/chat`, {}));
  assert.equal(retained.chat.state, "available");
  assert.match(JSON.stringify(retained.chat.items), /A synthetic Research finding\./u);
  assert.doesNotMatch(JSON.stringify(retained.chat.items), new RegExp(unrelated.postId, "u"));
  assert.equal(unrelated.detail.report.metrics, null);
  assert.deepEqual(unrelated.ownerDetail.telemetry.runs, []);
  assert.equal(unrelated.ownerDetail.automationRun.run, null);

  const runChatId = randomUUID();
  const owner = { profileId, assertCurrent() {} };
  await chats.create(owner, automation.name, automation.agentId, undefined, {
    chatId: runChatId,
    automationId,
  });
  await seedJournal(
    "admin",
    runChatId,
    "A synthetic automation prompt.",
    "A synthetic automation reply.",
    { runId },
  );
  const { chat } = await chats.readWithUsage(owner, runChatId);
  const reply = chat.messages.at(-1);
  assert.ok(reply);
  const submitted = await ok(
    await call("admin", "/reports", {
      method: "POST",
      body: {
        submissionId: randomUUID(),
        chatId: runChatId,
        responseId: reply.id,
        description: "Explain the run chat reply.",
      },
    }),
    201,
  );
  const runChatDetail = await ok(
    await call("development", `/report-reader/reports/${submitted.report.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.deepEqual(
    runChatDetail.telemetry.runs.map((run: { id: string }) => run.id),
    [runId],
  );
  assert.deepEqual(runChatDetail.report.automation, { automationId, runId });
  assert.equal(runChatDetail.automationRun.run.id, runId);

  const reader = "/report-reader/reports";
  const target = `${reader}/${submitted.report.id}`;
  const headers = { Authorization: `Bearer ${token}` };
  const openBefore = (await ok(await call("development", reader, { headers }))).openCount;
  assert.equal((await ok(await call("development", target, { headers }))).report.status, "open");
  assert.deepEqual(
    await ok(
      await call("development", target, { method: "PATCH", headers, body: { status: "reviewed" } }),
    ),
    { report: { id: submitted.report.id, status: "reviewed" } },
  );
  const openAfter = (await ok(await call("development", reader, { headers }))).openCount;
  assert.equal(openAfter, openBefore - 1);
  await t.test("a deleted post stops matching while its journal stays the same", async () => {
    await retireProtectedChatPosts(stateDir, profileId, linked.id, lifecycle.assertCurrent);
    assert.deepEqual((await search("admin", "keelson")).matches, []);
  });
  await t.test("deleting a chat removes its delivered posts from search", async () => {
    const idToDelete = randomUUID();
    const posted = await publishProtectedMainPost(stateDir, lifecycle, {
      chatId: linked.id,
      lifecycleRevision: linkedEntry.lifecycleRevision!,
      now: Date.now(),
      message: {
        id: idToDelete,
        text: "Synthetic forecast for a catboat.",
        role: "assistant",
        status: "complete",
        automationAlert: { automationId, runId, resultId: randomUUID(), audience: "owner" },
      },
    });
    assert.equal(posted.status, "published");
    assert.ok(
      (await search("admin", "catboat")).matches.some(
        (match: { messageId: string }) => match.messageId === idToDelete,
      ),
    );
    const { chat: current }: ProtectedChatResponse = await ok(
      await call("admin", `/chats/${linked.id}`),
    );
    const deleted = await ok(
      await call("admin", `/chats/${linked.id}`, {
        method: "DELETE",
        headers: { "If-Match": current.version },
      }),
    );
    assert.deepEqual(deleted.deletedChatIds, [linked.id]);
    assert.deepEqual((await search("admin", "catboat")).matches, []);
  });
});
