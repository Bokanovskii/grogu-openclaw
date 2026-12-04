import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { createConversationsFixtureModel } from "./conversations-fixture-model.test-support.js";
import type { startConversationsFixture } from "./conversations-fixture.js";
import type { createSharingFixture, Member } from "./sharing-fixture.test-support.js";

export async function admitConversationsFixtureScenario(input: {
  fixture: Awaited<ReturnType<typeof createSharingFixture>>;
  invoke(
    member: Member,
    route: string,
    init?: {
      method?: string;
      body?: object;
      headers?: Record<string, string>;
    },
  ): Promise<Response>;
  send(
    member: Member,
    chatId: string,
    text: string,
    calls: Parameters<ReturnType<typeof createConversationsFixtureModel>["script"]>[1],
  ): Promise<void>;
  seed: Record<string, unknown>;
  name: "desktop" | "phone" | "api";
}) {
  const { fixture, invoke, send, seed, name } = input;
  assert.equal(typeof seed.intakeChatId, "string");
  const chatId = seed.intakeChatId;
  assert.ok(typeof chatId === "string");
  const id = `fixture-scene-${name}`;
  const current: unknown = await fixture.ok(await invoke("owner", "/research/topics"));
  assert.ok(isRecord(current) && Array.isArray(current.topics));
  const topics = current.topics.map((topic: unknown) => {
    assert.ok(
      isRecord(topic) && typeof topic.id === "string" && typeof topic.revision === "string",
    );
    return { id: topic.id, revision: topic.revision };
  });
  if (topics.some((topic) => topic.id === id)) {
    return { ...seed, activeTopicId: id, scene: name, researchCategory: id, status: "active" };
  }
  const title = `Fixture ${name} topic`;
  const retained = await fixture.ok(
    await invoke("owner", `/research/outcomes?query=${encodeURIComponent(title)}`),
  );
  if (retained.outcomes.some((outcome: { topicId: string }) => outcome.topicId === id)) {
    return { ...seed, activeTopicId: id, scene: name, researchCategory: id, status: "closed" };
  }
  await send("owner", chatId, `Admit the ${name} browser fixture topic.`, [
    { name: "research_topics", arguments: { action: "add", id, title, tags: [id] } },
  ]);
  const admitted = await fixture.ok(await invoke("owner", "/research/topics"));
  assert.ok(admitted.topics.some((topic: { id: string }) => topic.id === id));
  return { ...seed, activeTopicId: id, scene: name, researchCategory: id, status: "active" };
}

export async function verifyConversationsFixture(
  running: Awaited<ReturnType<typeof startConversationsFixture>>,
) {
  const owner = running.ready.members.owner;
  const recipient = running.ready.members.recipient;
  assert.ok(owner && recipient);
  const mutationHeaders = {
    ...owner.headers,
    origin: running.ready.origin,
    "content-type": "application/json",
  };
  const read = async (route: string, details = false) => {
    const headers = new Headers(owner.headers);
    if (details) {
      headers.append("x-alcove-capabilities", "automation-inbox-details-v1");
    }
    const response = await fetch(`${running.ready.origin}/api/protected/v1${route}`, {
      headers,
    });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json();
  };
  const firstPage = await read("/research/outcomes");
  assert.equal(firstPage.outcomes.length, 50);
  assert.ok(firstPage.nextCursor);
  const secondPage = await read(
    `/research/outcomes?cursor=${encodeURIComponent(firstPage.nextCursor)}`,
  );
  assert.equal(secondPage.outcomes.length, 2);
  const outcomes = await read("/research/outcomes?query=Fixture%20retained%20topic");
  const anchor = outcomes.outcomes[0]?.main;
  assert.ok(anchor);
  const newest = await read(`/chats/${anchor.chatId}?limit=40`);
  assert.equal(
    newest.chat.messages.some((message: { id: string }) => message.id === anchor.messageId),
    false,
    "The retained alert must be outside the initial newest page.",
  );
  const anchored = await read(
    `/chats/${anchor.chatId}?limit=40&from=${encodeURIComponent(anchor.messageId)}`,
  );
  assert.ok(
    anchored.chat.messages.some((message: { id: string }) => message.id === anchor.messageId),
  );
  const inbox = await read("/automations/inbox");
  const alert = inbox.entries.find(
    (entry: { main?: { chatId: string; messageId: string } }) =>
      entry.main?.chatId === anchor.chatId && entry.main?.messageId === anchor.messageId,
  );
  assert.ok(alert, "Research alerts use the committed Main post, not a result-only link.");
  assert.ok(typeof alert.runId === "string");
  assert.equal(alert.readAtMs, undefined, "Older clients receive the unchanged inbox shape.");
  assert.equal(alert.automationName, undefined);
  const detailedInbox = await read("/automations/inbox", true);
  const detail = detailedInbox.entries.find(
    (entry: { runId: string }) => entry.runId === alert.runId,
  );
  assert.equal(detail?.automationName, "Research");
  assert.equal(detail?.topicTitle, "Fixture retained topic");
  assert.match(detail?.text, /completed finding for Fixture retained topic/u);
  const detailedChat = await read(
    `/chats/${anchor.chatId}?limit=40&from=${encodeURIComponent(anchor.messageId)}`,
    true,
  );
  const message = detailedChat.chat.messages.find(
    (item: { id: string }) => item.id === anchor.messageId,
  );
  assert.equal(message?.automationAlert?.automationName, "Research");
  assert.equal(message?.automationAlert?.topicTitle, "Fixture retained topic");
  const readCapability = "automation-inbox-read-v1";
  const inboxRequest = (
    member: typeof owner,
    route: string,
    method: "GET" | "PUT",
    ids?: string[],
  ) =>
    fetch(`${running.ready.origin}/api/protected/v1/automations/inbox${route}`, {
      method,
      headers: {
        ...member.headers,
        origin: running.ready.origin,
        "content-type": "application/json",
        "x-alcove-capabilities": `automation-runs-v1, ${readCapability}`,
      },
      ...(ids ? { body: JSON.stringify({ runIds: ids }) } : {}),
    });
  const readState = async () => {
    const response = await inboxRequest(owner, "", "GET");
    assert.equal(response.status, 200, await response.clone().text());
    const { entries } = await response.json();
    return entries.find((entry: { runId: string }) => entry.runId === alert.runId)?.readAtMs;
  };
  assert.equal(await readState(), null);
  assert.equal((await inboxRequest(recipient, "/read", "PUT", [alert.runId])).status, 404);
  assert.equal(await readState(), null);
  const marked = await inboxRequest(owner, "/read", "PUT", [alert.runId]);
  assert.equal(marked.status, 200, await marked.clone().text());
  const receipt: unknown = await marked.json();
  assert.ok(isRecord(receipt) && typeof receipt.readAtMs === "number");
  const replay = await inboxRequest(owner, `/${alert.runId}/read`, "PUT");
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.deepEqual(await replay.json(), receipt);
  const control = async (body: object) => {
    const response = await fetch(`${running.ready.origin}${running.ready.controls.path}`, {
      method: "POST",
      headers: { ...running.ready.controls.headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json();
  };
  const account = await read("/me");
  assert.equal(
    account.capabilities.conversations.research,
    true,
    "The paired client must discover the native Research owner exercised below.",
  );
  const research = await read("/research");
  const paused = await fetch(
    `${running.ready.origin}/api/protected/v1/automations/${research.automationId}`,
    {
      method: "PATCH",
      headers: {
        ...mutationHeaders,
        "if-match": research.version,
      },
      body: JSON.stringify({ enabled: false }),
    },
  );
  assert.equal(paused.status, 200, await paused.clone().text());
  const before = await control({ action: "stats" });
  await control({ action: "restart" });
  const after = await control({ action: "stats" });
  assert.equal(
    after.modelRequests,
    before.modelRequests,
    "Paused Research must not start a model request during restart.",
  );
  assert.equal((await read("/research")).enabled, false);
  assert.equal(await readState(), receipt.readAtMs, "Read state survives an independent refresh.");
  assert.deepEqual(after.errors, []);
  const desktop = await control({ action: "scenario", name: "desktop" });
  assert.equal(desktop.status, "active");
  const topics = await read("/research/topics");
  const topic = topics.topics.find((item: { id: string }) => item.id === desktop.activeTopicId);
  assert.ok(topic);
  const phone = await control({ action: "scenario", name: "phone" });
  assert.equal(phone.status, "active");
  assert.notEqual(phone.activeTopicId, desktop.activeTopicId);
  const independentTopics = await read("/research/topics");
  const preservedDesktop = independentTopics.topics.find(
    (item: { id: string }) => item.id === desktop.activeTopicId,
  );
  assert.ok(preservedDesktop, "Admitting the phone scene must preserve the desktop topic.");
  assert.equal(preservedDesktop.revision, topic.revision);
  const closed = await fetch(
    `${running.ready.origin}/api/protected/v1/research/topics/${topic.id}/close`,
    {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        requestId: "fixture-verify-desktop-close",
        expectedRevision: topic.revision,
        lane: "member",
        confirm: true,
      }),
    },
  );
  assert.equal(closed.status, 200, await closed.clone().text());
  assert.equal((await control({ action: "scenario", name: "desktop" })).status, "closed");
  assert.equal((await control({ action: "scenario", name: "phone" })).status, "active");
  const text = "Read the current phone fixture topic.";
  const script = await control({
    action: "script",
    text,
    calls: [{ name: "research_topics", arguments: { action: "get", id: phone.activeTopicId } }],
  });
  const reply = await fetch(
    `${running.ready.origin}/api/protected/v1/chats/${phone.intakeChatId}/turns`,
    {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        provider: "sparky",
        model: "synthetic",
        text,
        thinking: "medium",
      }),
    },
  );
  assert.equal(reply.status, 200);
  assert.ok((await reply.text()).includes("Fixture phone topic"));
  assert.deepEqual(await control({ action: "script-status", scriptId: script.scriptId }), {
    started: true,
    completed: true,
  });
  assert.deepEqual(await control({ action: "wait-script", scriptId: script.scriptId }), {
    started: true,
    completed: true,
    stopped: false,
  });
  assert.equal((await control({ action: "release", scriptId: script.scriptId })).started, true);
  const heldText = "Hold the phone discussion fixture.";
  const heldScript = await control({
    action: "script",
    text: heldText,
    calls: [],
    hold: true,
  });
  const pending = fetch(
    `${running.ready.origin}/api/protected/v1/chats/${phone.intakeChatId}/turns`,
    {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        provider: "sparky",
        model: "synthetic",
        text: heldText,
        thinking: "medium",
      }),
    },
  );
  assert.deepEqual(await control({ action: "wait-script", scriptId: heldScript.scriptId }), {
    started: true,
    completed: false,
    stopped: false,
  });
  await control({ action: "release", scriptId: heldScript.scriptId });
  const discussion = await pending;
  assert.equal(discussion.status, 200);
  assert.ok((await discussion.text()).includes("Synthetic conversation reply."));
  assert.deepEqual(await control({ action: "script-status", scriptId: heldScript.scriptId }), {
    started: true,
    completed: true,
  });
  const denied = await fetch(`${running.ready.origin}/api/protected/v1/chats/${anchor.chatId}`, {
    headers: recipient.headers,
  });
  assert.equal(denied.status, 404);
}
