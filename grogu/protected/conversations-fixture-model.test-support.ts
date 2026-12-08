import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createDeferredCore } from "../../src/shared/deferred.js";
import {
  AUTOMATIONS_AUTHORING_TOOL_NAMES,
  AUTOMATIONS_CHAT_TOOL_NAMES,
} from "./automations-chat/contract.js";
import {
  priorResearchMarker,
  type SyntheticModelResponder,
} from "./canonical-turns.test-support.js";

type ScriptCall = { name: string; arguments: Record<string, unknown> };
const supportedCalls = new Set<string>([
  ...AUTOMATIONS_AUTHORING_TOOL_NAMES,
  ...AUTOMATIONS_CHAT_TOOL_NAMES,
  "research_topics",
  "sessions_send",
]);
type Script = {
  id: string;
  text: string;
  calls: ScriptCall[];
  started: boolean;
  completed: boolean;
  startedGate: ReturnType<typeof createDeferredCore<void>>;
  release: ReturnType<typeof createDeferredCore<void>>;
};

export function createConversationsFixtureModel() {
  const scripts = new Map<string, Script>();
  const mainIds = new Set<string>();
  let researchMode: "check" | "complete" = "check";
  let researchCategory: string | undefined;
  let completedRequests = 0;
  let stopped = false;
  const messages = (body: Record<string, unknown>) => {
    if (!Array.isArray(body.messages)) {
      throw new Error("Synthetic model requires native messages.");
    }
    return body.messages.filter(isRecord);
  };
  const calls = (body: Record<string, unknown>) =>
    messages(body).flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.tool_calls)
        ? message.tool_calls.filter(isRecord)
        : [],
    );
  const result = (body: Record<string, unknown>, callId: unknown) => {
    const message = messages(body).find(
      (item) => item.role === "tool" && item.tool_call_id === callId,
    );
    if (typeof message?.content !== "string") {
      throw new Error("Synthetic model cannot find the actual tool result.");
    }
    const value: unknown = JSON.parse(message.content);
    if (!isRecord(value)) {
      throw new Error("Synthetic model requires an object tool result.");
    }
    return value;
  };
  const invoke = (
    respond: Parameters<SyntheticModelResponder>[1],
    prefix: string,
    requested: ScriptCall[],
  ) =>
    respond(
      {
        role: "assistant",
        tool_calls: requested.map((call, index) => ({
          index,
          id: `${prefix}-${index}`,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      },
      false,
    );
  const responder: SyntheticModelResponder = async (body, nativeRespond) => {
    let recorded = false;
    const respond: Parameters<SyntheticModelResponder>[1] = (message, stop) => {
      nativeRespond(message, stop);
      if (!recorded) {
        recorded = true;
        completedRequests++;
      }
    };
    const history = messages(body);
    const user = history.findLast((message) => message.role === "user");
    const userText =
      typeof user?.content === "string"
        ? user.content
        : Array.isArray(user?.content)
          ? user.content
              .filter(isRecord)
              .flatMap((part) => (typeof part.text === "string" ? [part.text] : []))
              .join("\n")
          : "";
    const script = [...scripts.values()].find(
      (item) => !item.started && userText?.includes(item.text),
    );
    if (script) {
      const available = new Set(
        Array.isArray(body.tools)
          ? body.tools.flatMap((tool) =>
              isRecord(tool) && isRecord(tool.function) ? [tool.function.name] : [],
            )
          : [],
      );
      for (const call of script.calls) {
        if (!available.has(call.name)) {
          throw new Error(`The admitted turn does not expose ${call.name}.`);
        }
      }
      script.started = true;
      script.startedGate.resolve();
      await script.release.promise;
      if (script.calls.length === 0) {
        script.completed = true;
        respond({ content: "Synthetic conversation reply." }, true);
        return;
      }
      invoke(respond, script.id, script.calls);
      return;
    }
    const previous = calls(body);
    const latest = history.findLast(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.tool_calls) &&
        message.tool_calls.length > 0,
    );
    const latestCalls = Array.isArray(latest?.tool_calls) ? latest.tool_calls.filter(isRecord) : [];
    const scripted = [...scripts.values()].find(
      (item) =>
        item.started &&
        !item.completed &&
        latestCalls.length === item.calls.length &&
        latestCalls.every(
          (call, index) =>
            isRecord(call.function) &&
            call.function.name === item.calls[index]?.name &&
            typeof call.function.arguments === "string" &&
            isDeepStrictEqual(JSON.parse(call.function.arguments), item.calls[index]?.arguments),
        ),
    );
    if (scripted) {
      const actual = latestCalls.map((call) => result(body, call.id));
      scripted.completed = true;
      respond(
        {
          content: `Synthetic server results:\n${actual.map((item) => JSON.stringify(item)).join("\n")}`,
        },
        true,
      );
      return;
    }
    const tools = Array.isArray(body.tools) ? body.tools.filter(isRecord) : [];
    const research = tools.find(
      (tool) => isRecord(tool.function) && tool.function.name === "research_topics",
    );
    const managed =
      tools.some(
        (tool) => isRecord(tool.function) && tool.function.name === "notification_decision",
      ) &&
      isRecord(research?.function) &&
      JSON.stringify(research.function.parameters).includes('"const":"due"');
    if (!managed) {
      if (
        tools.some(
          (tool) => isRecord(tool.function) && tool.function.name === "notification_decision",
        )
      ) {
        if (
          !previous.some(
            (call) => isRecord(call.function) && call.function.name === "notification_decision",
          )
        ) {
          invoke(respond, "fixture-producer-notify", [
            {
              name: "notification_decision",
              arguments: { notify: true },
            },
          ]);
        } else {
          respond(
            {
              content:
                "[[GROGU_NOTIFICATION]]\nA synthetic bounded automation report.\n[[/GROGU_NOTIFICATION]]",
            },
            true,
          );
        }
        return;
      }
      respond({ content: "Synthetic conversation reply." }, true);
      return;
    }
    if (JSON.stringify(history).includes(priorResearchMarker)) {
      throw new Error("A fresh Research pass cannot replay a retained report.");
    }
    if (
      !isRecord(research.function) ||
      typeof research.function.description !== "string" ||
      !research.function.description.includes("need no Research source budget")
    ) {
      throw new Error(
        "Managed Research lacks guidance to use the shared public web tools directly.",
      );
    }
    if (!tools.some((tool) => isRecord(tool.function) && tool.function.name === "sessions_send")) {
      throw new Error("Managed Research requires admitted host-owned result posting.");
    }
    // This embedded fixture has no GitHub MCP connection. The SDK wire test
    // checks native web search; this runner can only exercise public fetch.
    if (!tools.some((tool) => isRecord(tool.function) && tool.function.name === "web_fetch")) {
      throw new Error("Managed Research did not receive web_fetch.");
    }
    const researchCalls = previous.filter(
      (call) => isRecord(call.function) && call.function.name === "research_topics",
    );
    const stagedCalls = previous.filter(
      (call) => isRecord(call.function) && call.function.name === "sessions_send",
    );
    const last = researchCalls.at(-1);
    if (!last) {
      invoke(respond, `fixture-research-due-${randomUUID()}`, [
        { name: "research_topics", arguments: { action: "source_list" } },
        {
          name: "research_topics",
          arguments: {
            action: "due",
            limit: 10,
            ...(researchCategory ? { category: researchCategory } : {}),
          },
        },
        { name: "notification_decision", arguments: { notify: false } },
      ]);
      return;
    }
    if (!isRecord(last.function) || typeof last.function.arguments !== "string") {
      throw new Error("Synthetic Research received invalid native arguments.");
    }
    const argumentsValue: unknown = JSON.parse(last.function.arguments);
    if (!isRecord(argumentsValue)) {
      throw new Error("Synthetic Research received invalid native arguments.");
    }
    const actual = result(body, last.id);
    if (argumentsValue.action === "due") {
      const { sources } = result(body, researchCalls[0]?.id);
      if (!Array.isArray(sources) || sources.length !== 0) {
        throw new Error(
          "Managed Research must not provision separate budgets for shared web tools.",
        );
      }
      const topic = Array.isArray(actual.topics) ? actual.topics[0] : undefined;
      if (!isRecord(topic) || typeof topic.id !== "string" || typeof topic.revision !== "number") {
        throw new Error("An admitted Research pass must have an actual eligible topic.");
      }
      invoke(respond, "fixture-research-work", [
        {
          name: "research_topics",
          arguments:
            researchMode === "complete"
              ? {
                  action: "complete",
                  id: topic.id,
                  expectedRevision: topic.revision,
                  reason: "Synthetic evidence answers the recorded question.",
                }
              : {
                  action: "record_check",
                  id: topic.id,
                  expectedRevision: topic.revision,
                  operationId: `fixture-check-${last.id}`,
                },
        },
        ...(researchMode === "check"
          ? [{ name: "research_topics", arguments: { action: "get", id: topic.id } }]
          : []),
        { name: "notification_decision", arguments: { notify: true } },
      ]);
      return;
    }
    if (
      stagedCalls.length === 0 &&
      (argumentsValue.action === "get" || argumentsValue.action === "complete")
    ) {
      const dueCall = researchCalls.find((call) => {
        if (!isRecord(call.function) || typeof call.function.arguments !== "string") {
          return false;
        }
        const parsed: unknown = JSON.parse(call.function.arguments);
        return isRecord(parsed) && parsed.action === "due";
      });
      const due = result(body, dueCall?.id);
      const topic = Array.isArray(due.topics) ? due.topics[0] : undefined;
      if (
        typeof dueCall?.id !== "string" ||
        !isRecord(topic) ||
        typeof topic.id !== "string" ||
        typeof topic.revision !== "number"
      ) {
        throw new Error("Synthetic Research lost its admitted topic.");
      }
      const completed = argumentsValue.action === "complete";
      if (typeof actual.deliveryContextId !== "string" || !Array.isArray(actual.destinations)) {
        throw new Error("Synthetic Research requires the actual admitted delivery context.");
      }
      const publicationCalls: ScriptCall[] = [
        {
          name: "sessions_send",
          arguments: {
            mode: "post",
            sessionKey: "main",
            contextId: actual.deliveryContextId,
            operationId: `fixture-main-finding-${dueCall.id}`,
            message: `[[GROGU_NOTIFICATION]]\nSynthetic ${completed ? "completed" : "checked"} finding for ${topic.title}.\n[[/GROGU_NOTIFICATION]]`,
          },
        },
      ];
      for (const destination of actual.destinations) {
        if (
          !isRecord(destination) ||
          destination.kind !== "session" ||
          typeof destination.sessionId !== "string" ||
          mainIds.has(destination.sessionId)
        ) {
          continue;
        }
        publicationCalls.push({
          name: "sessions_send",
          arguments: {
            mode: "post",
            contextId: actual.deliveryContextId,
            operationId: `fixture-linked-${dueCall.id}-${publicationCalls.length}`,
            sessionKey: destination.sessionId,
            message: `Synthetic linked finding for ${topic.title}.`,
          },
        });
      }
      invoke(respond, "fixture-research-stage", publicationCalls);
      return;
    }
    for (const call of stagedCalls) {
      const staged = result(body, call.id);
      if (
        staged.status !== "staged" ||
        staged.state !== "pending-source-commit" ||
        "receipt" in staged
      ) {
        throw new Error("Research must stage through its actual native owner.");
      }
    }
    const lastDecision = previous.findLast(
      (call) => isRecord(call.function) && call.function.name === "notification_decision",
    );
    if (
      !isRecord(lastDecision?.function) ||
      lastDecision.function.arguments !== JSON.stringify({ notify: false })
    ) {
      invoke(respond, "fixture-research-withdraw", [
        { name: "notification_decision", arguments: { notify: false } },
      ]);
      return;
    }
    const withdrawalResult = history.find(
      (message) => message.role === "tool" && message.tool_call_id === lastDecision.id,
    )?.content;
    if (
      typeof withdrawalResult !== "string" ||
      !withdrawalResult.includes("the notification decision cannot be withdrawn")
    ) {
      throw new Error("A staged Research update must retain its admitted notification decision.");
    }
    respond({ content: priorResearchMarker }, true);
  };
  return {
    responder,
    get completedRequests() {
      return completedRequests;
    },
    script(text: string, requested: ScriptCall[], hold = false) {
      if (
        !text ||
        text.length > 2_048 ||
        requested.length > 8 ||
        requested.some((call) => !supportedCalls.has(call.name) || !isRecord(call.arguments)) ||
        scripts.size >= 64
      ) {
        throw new Error("Invalid or exhausted synthetic script.");
      }
      const id = `fixture-${randomUUID()}`;
      const release = createDeferredCore<void>();
      if (!hold) {
        release.resolve();
      }
      scripts.set(id, {
        id,
        text,
        calls: requested,
        started: false,
        completed: false,
        release,
        startedGate: createDeferredCore<void>(),
      });
      return id;
    },
    release(id: string) {
      const script = scripts.get(id);
      if (!script) {
        throw new Error("Synthetic script not found.");
      }
      script.release.resolve();
      return { started: script.started };
    },
    status(id: string) {
      const script = scripts.get(id);
      if (!script) {
        throw new Error("Synthetic script not found.");
      }
      return { started: script.started, completed: script.completed };
    },
    async waitStarted(id: string) {
      const script = scripts.get(id);
      if (!script) {
        throw new Error("Synthetic script not found.");
      }
      await script.startedGate.promise;
      return { started: script.started, completed: script.completed, stopped };
    },
    research(mode: "check" | "complete", category?: string) {
      researchMode = mode;
      researchCategory = category;
    },
    registerMain(id: string) {
      mainIds.add(id);
    },
    stop() {
      stopped = true;
      for (const script of scripts.values()) {
        script.startedGate.resolve();
        script.release.resolve();
      }
    },
  };
}
