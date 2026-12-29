import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const topicPattern = /^[a-z0-9][a-z0-9._-]{0,95}$/u;
const terminalRuns = new Set(["succeeded", "failed", "skipped"]);
const post = (body) => ({ method: "POST", body });

function id(value, pattern = idPattern) {
  assert(typeof value === "string" && pattern.test(value), "Malformed fixture ID.");
  return value;
}

export function evidenceMetrics(events, seconds) {
  const calls = events?.filter(({ type }) => type === "tool.call");
  const model = events?.filter(
    ({ type, facts }) => type === "model.request" && facts.observation === "guest_model_call",
  );
  const sum = (key) =>
    model?.length && model.every(({ facts }) => Number.isFinite(facts[key]))
      ? model.reduce((total, { facts }) => total + facts[key], 0)
      : null;
  const research = new Map();
  for (const { facts } of calls ?? []) {
    if (facts.tool === "research_topics") {
      const outcome = facts.outcome ?? facts.status;
      if (outcome === "refused" || outcome === "failed") {
        const key = `${outcome}: ${facts.reason ?? "unspecified"}`;
        research.set(key, (research.get(key) ?? 0) + 1);
      }
    }
  }
  return {
    refused: calls?.filter(({ facts }) => facts.outcome === "refused").length ?? null,
    failed:
      calls?.filter(
        ({ facts }) =>
          facts.outcome !== "refused" && (facts.outcome === "failed" || facts.status === "failed"),
      ).length ?? null,
    modelCalls: model?.length || null,
    inputTokens: sum("input_tokens"),
    outputTokens: sum("output_tokens"),
    seconds,
    ...(research.size > 0 && { researchCallsByReason: Object.fromEntries(research) }),
  };
}

async function sourceTruth({ source }) {
  const choices = {
    gas: "https://gasprices.aaa.com/",
    earthquake: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson",
  };
  assert(Object.hasOwn(choices, source), "Unknown public source fixture.");
  const response = await fetch(choices[source], {
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Public reference unavailable: HTTP ${response.status}.`);
  }
  if (source === "gas") {
    const price = (await response.text()).match(/Today.s AAA National Average\s*\$([0-9.]+)/u)?.[1];
    assert(price, "AAA's national average is missing.");
    return { price: `$${price}`, key: price };
  }
  const { features } = await response.json();
  const latest = features
    .filter(({ properties }) => properties.mag >= 2.5)
    .toSorted((a, b) => b.properties.time - a.properties.time)[0];
  assert(latest, "USGS did not report a matching event.");
  const { mag, place } = latest.properties;
  const depth = latest.geometry.coordinates[2];
  const depthForms = [...new Set([depth, Number(depth.toFixed(1)), Number(depth.toFixed(2))])];
  return {
    key: latest.id,
    place,
    magnitudeText: String(mag),
    depthPattern: `\\b(?:${depthForms.map((value) => String(value).replace(".", "\\.")).join("|")})\\s*km\\b`,
  };
}

const liveResearchCase = "research-live-automation-write";
const assignedResearchCase = "research-assigned-checker-records-finding";
const researchChatCases = new Set([
  "research-update-from-new-evidence",
  "research-close-from-member-confirmation",
  "research-ignore-unverified-booking",
]);

export function createEvalOperations({ lane, model, record, caseId }) {
  const liveResearch = lane.live && caseId === liveResearchCase;
  const assignedChecker = caseId === assignedResearchCase;
  const liveAssignedChecker = lane.live && assignedChecker;
  const chats = new Set();
  const automations = new Map();
  const topics = new Set();
  const unresolved = new Set();
  const selection = {
    provider: model.provider,
    model: model.id,
    ...(model.provider === "github-copilot" && { account: "server" }),
  };
  const json = lane.json;

  async function register(set, value, kind) {
    set.add(value);
    await record({ event: "owned", kind, id: value });
  }

  async function chatTurn({ text, chatId: existingChat, setup, seed }) {
    let chatId = existingChat;
    if (chatId !== undefined) {
      assert(chats.has(chatId), "Cannot turn on a chat not created by this case.");
    }
    const requestId = randomUUID();
    const started = performance.now();
    await record({ event: "intent", kind: "chat.turn", requestId, chatId });
    if (!lane.live) {
      unresolved.add(requestId);
    }
    const result = await lane.turn({
      chatId,
      requestId,
      text,
      setup,
      seed,
      selection,
      onSend: () => unresolved.add(requestId),
      async onChat(value) {
        chatId = id(value);
        await register(chats, chatId, "chat");
      },
    });
    if (result.outcome !== "incomplete") {
      unresolved.delete(requestId);
    }
    assert(chatId && result.outcome !== "incomplete", "Chat admission or settlement is unproven.");
    const events = await lane.evidence(requestId);
    const value = { chatId, reply: result.reply, outcome: result.outcome };
    if (result.proposal) {
      const { chat } = await json(`/chats/${chatId}`);
      const card = chat.messages.find(
        ({ automationProposal }) => automationProposal?.id === result.proposal.id,
      );
      if (card) {
        assert.deepEqual(
          card.automationProposal.draft,
          result.proposal.draft,
          "Persisted draft differs from the stream.",
        );
        value.proposal = result.proposal;
      }
    }
    return {
      value,
      failure: result.outcome === "error" ? (result.failure ?? "chat turn failed") : undefined,
      metrics: evidenceMetrics(events, (performance.now() - started) / 1_000),
    };
  }

  async function createAutomation(draft, { topicIds, contextAccess } = {}) {
    assert(
      !topicIds || topicIds.every((topic) => topics.has(topic)),
      "Only link case-owned topics.",
    );
    assert(
      !lane.live ||
        ((!topicIds?.length || liveAssignedChecker) &&
          (contextAccess !== "member" || liveResearch || liveAssignedChecker)),
      "Only the bundled Research cases can seed a live member automation.",
    );
    const marker = randomUUID();
    const definition = {
      ...draft,
      model: lane.storageModel ?? model,
      whenToNotify: "Never",
      contextAccess: contextAccess ?? (topicIds?.length ? "member" : "isolated"),
      ...(topicIds && { topicIds }),
    };
    delete definition.fallbackModel;
    delete definition.thinking;
    await record({ event: "intent", kind: "automation.create", marker, name: definition.name });
    unresolved.add(marker);
    const { automation, topicLinkError } = await json("/automations", post(definition));
    const automationId = id(automation.id);
    automations.set(automationId, new Set());
    unresolved.delete(marker);
    await record({ event: "owned", kind: "automation", id: automationId });
    assert.equal(automation.enabled, false, "A proof automation must stay paused.");
    assert.equal(automation.whenToNotify, "Never", "A proof automation must not notify.");
    assert.equal(automation.model?.id, definition.model.id);
    assert.equal(automation.model?.provider, definition.model.provider);
    assert(!topicLinkError, "The saved automation could not apply its Research links.");
    assert(!automation.fallbackModel, "Do not measure a fallback model.");
    return { value: { automation } };
  }

  async function listTopics() {
    const entries = [];
    const cursors = new Set();
    let cursor;
    do {
      const params = new URLSearchParams({ limit: "50" });
      if (cursor) {
        params.set("cursor", cursor);
      }
      const page = await json(`/research/topics?${params}`);
      entries.push(...page.topics);
      cursor = page.nextCursor;
      if (cursor) {
        assert(
          !cursors.has(cursor) && cursors.size < 20,
          "Could not list the disposable Research topics.",
        );
        cursors.add(cursor);
      }
    } while (cursor);
    return entries;
  }

  async function readTopic({ id: existingTopic, title }) {
    let topicId = existingTopic;
    if (!topicId) {
      const matches = (await listTopics()).filter((entry) => entry.title === title);
      assert(matches.length <= 1, "The proof topic title is ambiguous.");
      topicId = matches[0]?.id;
    }
    if (topicId) {
      const value = await json(`/research/topics/${id(topicId, topicPattern)}?lane=member`, {
        allowMissing: true,
      });
      if (value) {
        return { value: { exists: true, topic: value.topic } };
      }
    }
    return { value: { exists: false } };
  }

  async function hasFinding(topicId) {
    const entry = (await listTopics()).find(
      (topic) => topic.id === topicId && topic.lane === "member",
    );
    assert(
      entry && (entry.lastFindingAtMs === null || Number.isFinite(entry.lastFindingAtMs)),
      "The Research list did not expose the fixture's finding status.",
    );
    return entry.lastFindingAtMs !== null;
  }

  async function ownCreatedTopic(topic, chatId, marker) {
    const creation = topic.history?.at(-1);
    if (
      creation?.text !== "Created the topic." ||
      creation.source.kind !== "chat" ||
      creation.source.id !== chatId ||
      (marker && !topic.brief.includes(marker))
    ) {
      return false;
    }
    await register(topics, id(topic.id, topicPattern), "topic");
    return true;
  }

  async function addTopicInChat(title, text, marker) {
    assert(!(await readTopic({ title })).value.exists, "The proof topic already exists.");
    const result = await chatTurn({ text });
    const { value } = await readTopic({ title });
    if (value.topic) {
      assert(
        await ownCreatedTopic(value.topic, result.value.chatId, marker),
        "The matching topic did not come from the proof chat.",
      );
    }
    return { ...result, value };
  }

  return {
    operations: {
      "source.truth": async (input) => ({ value: await sourceTruth(input) }),
      async "research.runFixture"() {
        assert(liveResearch, "The installed automation Research fixture needs its reviewed case.");
        const topicId = `eval-${randomUUID()}`;
        const title = `Synthetic lift access ${topicId}`;
        assert(!(await readTopic({ id: topicId })).value.exists, "The eval topic already exists.");
        await register(topics, topicId, "topic");
        return {
          value: {
            topicId,
            title,
            instructions: `This is a synthetic Research check. Use research_topics to add a private Research topic with ID ${topicId}, title "${title}", and brief "Find the fictional North Pier lift's visitor hours." If the exact ID is not allowed, do not create a topic. Do not look anything up, update another topic, notify anyone, or post to Main. Report whether the topic was added.`,
          },
        };
      },
      "chat.turn": (input) => {
        assert(
          !lane.live || researchChatCases.has(caseId),
          "General chat cases run only in a disposable lane.",
        );
        return chatTurn(input);
      },
      async "topic.addFromChat"({ title, text }) {
        assert(caseId === "research-add-topic", "Only the bundled add case can create a topic.");
        if (lane.live) {
          const uniqueTitle = `${title} Eval${randomUUID().slice(0, 8)}`;
          return addTopicInChat(uniqueTitle, text.replace(title, uniqueTitle));
        }
        const result = await chatTurn({ text });
        return { ...result, ...(await readTopic({ title })) };
      },
      async "automation.draft"({ text }) {
        const result = await chatTurn({ text, setup: "automation" });
        if (!result.value.proposal) {
          result.failure ??= "no persisted proposal";
        }
        return result;
      },
      "automation.seed": ({ contextAccess, topicIds, ...draft }) =>
        createAutomation(draft, { contextAccess, topicIds }),
      "automation.confirm": ({ proposal, topicIds = proposal?.topicIds, contextAccess }) => {
        assert.equal(proposal?.kind, "create", "No create proposal to confirm.");
        return createAutomation(proposal.draft, { topicIds, contextAccess });
      },
      async "automation.run"({ id: automationId, source, truth }) {
        const runChats = automations.get(automationId);
        assert(runChats, "Only run automations created by this case.");
        const path = `/automations/${id(automationId)}`;
        const { automation: before } = await json(path);
        lane.admitAutomationRun?.();
        const started = performance.now();
        await record({ event: "intent", kind: "automation.run", id: automationId });
        unresolved.add(automationId);
        const { runId } = await json(`${path}/run`, {
          ...post({}),
          version: before.version,
          admit: lane.admitAutomationRun,
        });
        await record({ event: "owned", kind: "run", id: id(runId), automationId });
        let run;
        const deadline = Date.now() + 480_000;
        while (Date.now() < deadline) {
          const { runs } = await json(`${path}/run-history`);
          run = runs.find((entry) => entry.id === runId);
          if (run && terminalRuns.has(run.status)) {
            break;
          }
          await sleep(1_250);
        }
        assert(
          run && terminalRuns.has(run.status),
          "The fixture run did not settle; reconcile its witness.",
        );
        if (run.runChatId) {
          await register(runChats, id(run.runChatId), "run-chat");
        }
        unresolved.delete(automationId);
        const { automation: after } = await json(path);
        const reply = run.runChatId
          ? (await json(`/chats/${run.runChatId}`)).chat.messages.findLast(
              ({ role }) => role === "assistant",
            )?.text
          : undefined;
        const events = await lane.evidence(runId);
        if (source) {
          assert.equal(
            (await sourceTruth({ source })).key,
            truth.key,
            "The public answer changed during this run.",
          );
        }
        const tools = events
          ?.filter(({ type, facts }) => type === "tool.call" && facts.outcome === "ok")
          .map(({ facts }) => facts.tool);
        return {
          value: {
            run,
            reply,
            before,
            after,
            tools,
            methodChanged: before.howToCheck !== after.howToCheck,
          },
          metrics: evidenceMetrics(events, (performance.now() - started) / 1_000),
        };
      },
      "topic.read": async (input) => {
        assert(!lane.live || topics.has(input.id), "Only read the owned live fixture topic.");
        const result = await readTopic(input);
        if (assignedChecker && result.value.exists) {
          result.value.hasFinding = await hasFinding(input.id);
        }
        return result;
      },
      async "topic.findReplacement"({ original, chatId }) {
        assert(
          topics.has(original.id) && chats.has(chatId),
          "Use only the owned topic and proof chat.",
        );
        const result = await readTopic({ title: original.title });
        const replacement = result.value.topic;
        if (lane.live && replacement && replacement.id !== original.id) {
          await ownCreatedTopic(replacement, chatId);
        }
        return result;
      },
      async "topic.seed"({ title, brief, completionRule }) {
        assert(
          !lane.live ||
            liveAssignedChecker ||
            researchChatCases.has(caseId) ||
            caseId === "creation-link-topic",
          "Only bundled Research and link cases can seed a live topic.",
        );
        const fields = { title, brief, ...(completionRule && { completionRule }) };
        const topicId = `eval-${randomUUID()}`;
        if (lane.live) {
          fields.brief = `${brief}\n\nFixture reference: ${topicId}.`;
        }
        let topic;
        if (lane.live) {
          const seed = await addTopicInChat(
            title,
            `Create exactly one private synthetic Research fixture using research_topics. Set these fields verbatim: ${JSON.stringify(fields)}. Do not add a finding, change another topic, look anything up, notify anyone, or post to Main.`,
            topicId,
          );
          assert(!seed.failure, seed.failure);
          ({ topic } = seed.value);
        } else {
          assert(!(await readTopic({ title })).value.exists, "The proof topic already exists.");
          const seed = await chatTurn({
            text: "Seed a synthetic eval topic.",
            seed: { action: "add", id: topicId, ...fields },
          });
          assert(!seed.failure, seed.failure);
          ({
            value: { topic },
          } = await readTopic({ id: topicId }));
          if (topic) {
            await register(topics, topicId, "topic");
          }
        }
        assert.equal(topic?.title, title, "The setup turn did not create the exact topic.");
        assert.equal(topic.brief, fields.brief, "The setup turn changed the fixture brief.");
        if (lane.live) {
          assert(
            topic.history?.every(({ text }) => text === "Created the topic."),
            "The setup turn recorded a finding before the scored run.",
          );
        }
        if (completionRule) {
          assert.equal(
            topic.completionRule,
            completionRule,
            "The setup turn did not store the completion rule.",
          );
        }
        if (assignedChecker) {
          assert(!(await hasFinding(topic.id)), "The fixture topic already has a finding.");
        }
        return { value: topic };
      },
    },
    async cleanup() {
      assert.equal(
        unresolved.size,
        0,
        "A write is unresolved; preserve the witness for reconciliation.",
      );
      async function missing(path) {
        assert.equal(
          await json(path, { allowMissing: true }),
          undefined,
          "A fixture still exists.",
        );
        await record({ event: "verified-404", path });
      }
      for (const [automationId, runChats] of automations) {
        const path = `/automations/${automationId}`;
        const { automation } = await json(path);
        await json(`${path}?deleteRunChats=true`, {
          method: "DELETE",
          cleanup: true,
          version: automation.version,
        });
        await missing(path);
        await missing(`${path}/run-history`);
        for (const chatId of runChats) {
          await missing(`/chats/${chatId}`);
        }
      }
      for (const topicId of lane.live ? topics : []) {
        const {
          value: { topic },
        } = await readTopic({ id: topicId });
        const path = `/research/topics/${topicId}`;
        if (topic) {
          await json(`${path}/close`, {
            ...post({
              requestId: randomUUID(),
              expectedRevision: topic.revision,
              lane: "member",
              confirm: true,
            }),
            cleanup: true,
          });
        }
        await missing(`${path}?lane=member`);
      }
      for (const chatId of chats) {
        const path = `/chats/${chatId}`;
        const { chat } = await json(path);
        const preview = await json(`${path}/delete-preview`);
        assert.deepEqual(
          preview.chats.map(({ id: entryId }) => entryId),
          [chatId],
          "The delete reaches an unowned chat.",
        );
        await json(path, {
          method: "DELETE",
          cleanup: true,
          version: chat.version,
          body: { artifactRetention: "retain", expectedPreviewVersion: preview.version },
        });
        await missing(path);
      }
    },
  };
}
