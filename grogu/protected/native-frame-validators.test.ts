import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "@babel/parser";

// The host contract, the guest relay and the Swift worker each check native
// frames with exact key sets. A field added only to the contract fails every
// turn that sends it, so each contract key must reach both validators.
const root = new URL("../../", import.meta.url);
const id = "11111111-1111-4111-8111-111111111111";
const turnId = "22222222-2222-4222-8222-222222222222";
const github = { kind: "delegated-copilot", token: "github_pat_fixture" };
const chunk = Buffer.from("fixture").toString("base64");

const samples: Record<string, readonly Record<string, unknown>[]> = {
  open: [
    {
      sessionId: id,
      model: "sparky/fixture",
      github,
      sparky: null,
      githubSearchStartup: "bounded",
    },
    { sessionId: id, model: "sparky/fixture", github: null, sparky: null, prepareSdk: true },
    { sessionId: id, model: "sparky/fixture", github: null, sparky: null, historyOnly: true },
  ],
  turn: [
    {
      turnId,
      model: "sparky/fixture",
      prompt: "fixture",
      tools: [],
      reasoningEffort: "medium",
      reasoningSummary: "concise",
      streamReasoning: true,
      recordModelCalls: true,
      compactAutomation: true,
      traceWarmSdk: true,
      contextSize: 1,
      imageCount: 1,
      clientTurnId: id,
      commitFirstMessage: true,
      checkpoints: true,
      promptContext: "fixture",
      preloadSkill: "automations",
      loadedPlugins: [{ plugin: "fixture", skill: "fixture" }],
      seatsAero: true,
      displayPrompt: "fixture",
      github,
    },
    {
      turnId,
      model: "sparky/fixture",
      prompt: "fixture",
      tools: [],
      contextTier: "long_context",
      clientTurnId: id,
      resumeFirstMessage: true,
      resumeContext: "This automation run resumed after an interruption.",
      checkpoints: true,
    },
  ],
  imageChunk: [{ turnId, mimeType: "image/png", data: chunk, last: true }],
  sparkyResponse: [
    {
      turnId,
      requestId: id,
      phase: "status",
      status: 200,
      contentType: "text/event-stream",
      retryAfter: "1",
    },
    { turnId, requestId: id, phase: "data", data: chunk },
    { turnId, requestId: id, phase: "end" },
  ],
  toolResult: [{ turnId, callId: "call", text: "fixture" }],
  workspaceFileRead: [{ turnId, callId: "call", offset: 0 }],
  seatsResponse: [
    {
      turnId,
      requestId: id,
      phase: "status",
      status: 200,
      contentType: "application/json",
      sessionId: "fixture",
      protocolVersion: "1",
    },
    { turnId, requestId: id, phase: "data", data: chunk },
    { turnId, requestId: id, phase: "end" },
  ],
  historyImport: [{ turnId, text: "fixture", message: { role: "user" } }],
  historyImportChunk: [{ turnId, data: chunk, last: true }],
  historyFork: [{ turnId, eventId: id }],
  historyTruncate: [{ turnId, eventId: id }],
  firstMessageCommitted: [{ turnId, messageId: id }],
  checkpointSettled: [{ turnId, checkpointId: id, committed: false }],
  continueSettledTurn: [
    {
      turnId,
      selection: { model: "gpt-6-luna", github, reasoningEffort: "medium", resumeAutomation: true },
    },
  ],
  park: [{ turnId, resident: true }],
  close: [{}],
};

type TypeNode = { type: string; [key: string]: unknown };

function members(node: TypeNode, aliases: Map<string, TypeNode>): TypeNode[] {
  switch (node.type) {
    case "TSParenthesizedType":
      return members(node.typeAnnotation as TypeNode, aliases);
    case "TSTypeLiteral":
      return node.members as TypeNode[];
    case "TSUnionType":
    case "TSIntersectionType":
      return (node.types as TypeNode[]).flatMap((part) => members(part, aliases));
    case "TSTypeReference": {
      const name = (node.typeName as { name: string }).name;
      const alias = aliases.get(name);
      assert.ok(alias, `Unresolved frame type ${name}.`);
      return members(alias, aliases);
    }
    default:
      assert.fail(`Unsupported frame type syntax: ${node.type}`);
  }
}

function contractFrames(): Map<string, Set<string>> {
  const program = parse(
    readFileSync(new URL("grogu/protected/member-worker-contract.ts", root), "utf8"),
    { sourceType: "module", plugins: ["typescript"] },
  ).program;
  const aliases = new Map<string, TypeNode>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "TSTypeAliasDeclaration") {
      aliases.set(declaration.id.name, declaration.typeAnnotation as unknown as TypeNode);
    }
  }
  const union = aliases.get("NativeSessionFrame");
  assert.equal(union?.type, "TSUnionType");
  const frames = new Map<string, Set<string>>();
  for (const member of union.types as TypeNode[]) {
    const keys = new Set<string>();
    let type: string | undefined;
    for (const property of members(member, aliases)) {
      assert.equal(property.type, "TSPropertySignature");
      const key = (property.key as { name: string }).name;
      const annotation = (property.typeAnnotation as { typeAnnotation: TypeNode }).typeAnnotation;
      if (key === "type") {
        type = (annotation.literal as { value: string }).value;
      } else {
        keys.add(key);
      }
    }
    assert.ok(type, "A native frame has no type literal.");
    frames.set(type, keys);
  }
  return frames;
}

test("every contract frame and field reaches both native frame validators", () => {
  const frames = contractFrames();
  assert.deepEqual([...frames.keys()].toSorted(), Object.keys(samples).toSorted());
  for (const [type, keys] of frames) {
    const sampled = new Set((samples[type] ?? []).flatMap((sample) => Object.keys(sample)));
    assert.deepEqual([...sampled].toSorted(), [...keys].toSorted(), `Samples for ${type} drifted.`);
  }

  const requests: Record<string, unknown>[] = [];
  for (const [type, list] of Object.entries(samples)) {
    for (const sample of list) {
      requests.push({ type, ...sample });
    }
  }
  const refused = JSON.parse(
    execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `import json, sys
sys.path.insert(0, "grogu/deploy")
import member_worker_relay_protocol as p
refused = []
for frame in json.load(sys.stdin):
    try:
        p.validate_request({"version": p.VERSION, "requestId": "${id}", "op": "native.exchange",
                            "workspaceId": "${id}", "jobId": "${id}", "frame": frame})
    except p.Refused as error:
        refused.append([frame["type"], sorted(frame), str(error)])
print(json.dumps(refused))`,
      ],
      { cwd: root, input: JSON.stringify(requests), encoding: "utf8" },
    ),
  );
  assert.deepEqual(refused, [], "The guest relay refused contract frames.");

  const swift = readFileSync(new URL("grogu/deploy/member-worker-service.swift", root), "utf8");
  const start = swift.indexOf('case "native.exchange":');
  const end = swift.indexOf(
    'try require(Set(frame.keys) == keys, "Unexpected native session frame fields.")',
  );
  assert.ok(start > 0 && end > start, "The Swift native frame validator moved.");
  const block = swift.slice(start, end);
  const admittedTypes = new Set([...block.matchAll(/"(\w+)": \[/g)].map((match) => match[1]));
  const admittedKeys = new Set([...block.matchAll(/"(\w+)"/g)].map((match) => match[1]));
  const missing = new Set<string>();
  for (const [type, keys] of frames) {
    if (!admittedTypes.has(type)) {
      missing.add(type);
    }
    for (const key of keys) {
      if (!admittedKeys.has(key)) {
        missing.add(`${type}.${key}`);
      }
    }
  }
  assert.deepEqual([...missing], [], "The Swift worker does not admit contract frames or fields.");
});
