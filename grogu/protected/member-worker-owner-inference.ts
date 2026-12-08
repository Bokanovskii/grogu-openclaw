import { isDeepStrictEqual } from "node:util";
import { parseRetryAfterHeadersSeconds } from "@openclaw/ai/internal/retry-after";
import type { ImageContent } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ResponseInputImage, ResponseInputText } from "openai/resources/responses/responses";
import { Stream } from "openai/streaming";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { sanitizeCopilotReplayResponsePayload } from "../../extensions/github-copilot/connection-bound-ids.js";
import { buildCopilotRuntimeHeaders } from "../../extensions/github-copilot/runtime-identity.js";
import { collectTextContentBlocks } from "../../src/agents/content-blocks.js";
import { retryRejectedModelRequest } from "../../src/agents/provider-admission-retry.js";
import { normalizeUsage, type NormalizedUsage } from "../../src/agents/usage.js";
import { formatProtectedSkillDirectory, type ProtectedAgentDefinition } from "./agents.js";
import { ATTACHMENT_TOOL_NAME } from "./attachment-tools/contract.js";
import { automationStateDefinition } from "./automations-chat/automation-state.js";
import {
  AUTOMATION_COMPLETE_TOOL_NAME,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
} from "./automations-chat/contract.js";
import { isPublicCopilotAccountEndpoint } from "./copilot-account-endpoints.js";
import { copilotRateLimited, ProtectedError } from "./errors.js";
import type {
  MainConnectorBindings,
  MainConnectorToolName,
} from "./main-connector-tools/contract.js";
import { serializeMainConnectorResult } from "./main-connector-tools/result.js";
import {
  MEMBER_WORKER_TOOL_RESULT_BYTES,
  OWNER_WORKER_EXTENDED_PROMPT,
  OWNER_WORKER_INFERENCE_REQUEST_BYTES as requestLimit,
  OWNER_MEMBER_CONTEXT_TOOL,
  OWNER_RESEARCH_TOOL,
  isOwnerPublicWebTool,
  ownerWorkerToolLimit,
} from "./member-worker-contract.js";
import { createOwnerReasoningSummary } from "./member-worker-reasoning-summary.js";
import { ownerSdkConnectorDefinitions } from "./owner-sdk-connectors.js";
import { ownerScriptTools, type OwnerScriptToolName } from "./script-tools/contract.js";

const responseLimit = 4 * 1024 * 1024;
const ownerAutomationNames = new Set<string>([
  ATTACHMENT_TOOL_NAME,
  automationStateDefinition.name,
  AUTOMATION_COMPLETE_TOOL_NAME,
  NEXT_CHECK_TOOL_NAME,
  NOTIFICATION_DECISION_TOOL_NAME,
  "sessions_send",
  OWNER_RESEARCH_TOOL,
  OWNER_MEMBER_CONTEXT_TOOL,
]);
export type OwnerAutomationTool = {
  name: string;
  description: string;
  parameters: TSchema;
  execute: (
    callId: string,
    args: unknown,
    assertCurrent: () => void,
    signal: AbortSignal,
  ) => Promise<{ content: readonly { type: string; text?: string }[] }>;
};
const webSearchTool = {
  name: "web_search",
  description: "Search the public web for current information.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
} as const;
const skillsReadTool = {
  name: "skills_read",
  description: "Load the full instructions for a skill by its exact listed name.",
  parameters: Type.Object(
    { name: Type.String({ minLength: 1, maxLength: 80 }) },
    { additionalProperties: false },
  ),
} as const;
const noScriptInstruction = {
  role: "system",
  content:
    "Script execution is unavailable in this chat. If asked to run a script, say you cannot run it here. Do not claim that any script ran or invent results.",
} as const;

type OwnerInferenceAuthority = {
  signal: AbortSignal;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
};

type TextPart = { type: "text"; text: string };
type TextMessage = {
  role: "system" | "developer" | "user" | "assistant";
  content: string | TextPart[];
};
type OwnerToolCall = {
  type: "function_call";
  call_id: string;
  name: string;
  arguments: string;
};
type CopilotReasoning = {
  type: "reasoning";
  id?: string;
  status?: "completed";
  encrypted_content: string;
  summary: [];
};
type PendingTool = {
  call: OwnerToolCall;
  args: unknown;
  reasoning: CopilotReasoning[];
  output?: string;
};
type CopilotInput =
  | { role: TextMessage["role"]; content: string }
  | { role: "user"; content: (ResponseInputText | ResponseInputImage)[] }
  | CopilotReasoning
  | OwnerToolCall
  | { type: "function_call_output"; call_id: string; output: string };

export type OwnerImageHistory = readonly (
  | { role: "assistant"; text: string }
  | { role: "user"; text: string; images: readonly ImageContent[] }
)[];

function copilotUserMessage(text: string, images: readonly ImageContent[]): CopilotInput {
  if (!images.length) {
    return { role: "user", content: text };
  }
  return {
    role: "user",
    content: [
      { type: "input_text", text },
      ...images.map(({ mimeType, data }): ResponseInputImage => ({
        type: "input_image",
        image_url: `data:${mimeType};base64,${data}`,
        detail: "auto",
      })),
    ],
  };
}

function readWebSearchQuery(value: unknown): string | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    typeof value.query !== "string" ||
    !value.query.trim() ||
    Buffer.byteLength(value.query) > 1024
  ) {
    return undefined;
  }
  return value.query;
}

function completedOwnerTool(
  output: unknown,
  preserveReasoning: boolean,
): Omit<PendingTool, "output"> | undefined {
  if (!Array.isArray(output)) {
    return undefined;
  }
  const calls = output.filter((item: unknown) => isRecord(item) && item.type === "function_call");
  if (calls.length === 0) {
    return undefined;
  }
  const call: unknown = calls[0];
  if (
    calls.length !== 1 ||
    !isRecord(call) ||
    call.status !== "completed" ||
    typeof call.name !== "string" ||
    typeof call.call_id !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/u.test(call.call_id) ||
    typeof call.arguments !== "string" ||
    Buffer.byteLength(call.arguments) > requestLimit
  ) {
    throw responseFailure();
  }
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    throw responseFailure();
  }
  const reasoning: CopilotReasoning[] = [];
  if (preserveReasoning) {
    const candidates: (Omit<CopilotReasoning, "id" | "status"> & {
      id?: unknown;
      status?: unknown;
    })[] = [];
    for (const item of output) {
      if (!isRecord(item) || item.type !== "reasoning") {
        continue;
      }
      if (typeof item.encrypted_content !== "string" || !item.encrypted_content) {
        continue;
      }
      candidates.push({
        type: "reasoning",
        id: item.id,
        status: item.status,
        encrypted_content: item.encrypted_content,
        summary: [],
      });
    }
    sanitizeCopilotReplayResponsePayload({ input: candidates });
    for (const { id, status, ...item } of candidates) {
      reasoning.push({
        ...item,
        ...(typeof id === "string" && { id }),
        ...(status === "completed" && { status }),
      });
    }
  }
  return {
    call: {
      type: "function_call",
      call_id: call.call_id,
      name: call.name,
      arguments: call.arguments,
    },
    args,
    reasoning,
  };
}

function textMessages(value: unknown[]): TextMessage[] {
  return value.map((message: unknown) => {
    if (
      !message ||
      typeof message !== "object" ||
      !("role" in message) ||
      (message.role !== "system" &&
        message.role !== "developer" &&
        message.role !== "user" &&
        message.role !== "assistant") ||
      !("content" in message)
    ) {
      throw new ProtectedError(400, "invalid_request", "Invalid worker inference message.");
    }
    if (typeof message.content === "string") {
      return { role: message.role, content: message.content };
    }
    if (!Array.isArray(message.content) || message.content.length === 0) {
      throw new ProtectedError(400, "invalid_request", "Invalid worker inference message.");
    }
    const content = message.content.map((part: unknown): TextPart => {
      if (
        !part ||
        typeof part !== "object" ||
        !("type" in part) ||
        part.type !== "text" ||
        !("text" in part) ||
        typeof part.text !== "string"
      ) {
        throw new ProtectedError(400, "invalid_request", "Invalid worker inference content.");
      }
      return { type: "text", text: part.text };
    });
    return { role: message.role, content };
  });
}

function responseFailure() {
  return new ProtectedError(502, "provider_unavailable", "The model provider is unavailable.");
}

function invalidRequest() {
  return new ProtectedError(400, "invalid_request", "Invalid worker inference request.");
}

async function* copilotCompletionFrames(
  body: ReadableStream<Uint8Array>,
  model: string,
  signal: AbortSignal,
  preserveReasoning: boolean,
  onReasoningSummary?: (text: string) => Promise<void>,
  onToolCall?: (tool: Omit<PendingTool, "output">) => void,
  onProviderUsage?: (usage: NormalizedUsage) => void,
) {
  const controller = new AbortController();
  const projectSummary = onReasoningSummary && createOwnerReasoningSummary(onReasoningSummary);
  const id = "confined-copilot-response";
  const chunk = (fields: object) =>
    Buffer.from(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model, ...fields })}\n\n`,
    );
  const choice = (delta: object, finish_reason: null | "stop" | "tool_calls") =>
    chunk({ choices: [{ index: 0, delta, finish_reason }] });
  try {
    for await (const event of Stream.fromSSEResponse<unknown>(new Response(body), controller)) {
      signal.throwIfAborted();
      if (!isRecord(event) || typeof event.type !== "string") {
        throw responseFailure();
      }
      if (event.type === "response.output_text.delta") {
        if (typeof event.delta !== "string") {
          throw responseFailure();
        }
        if (event.delta) {
          yield choice({ role: "assistant", content: event.delta }, null);
        }
      } else if (event.type === "response.completed") {
        if (!isRecord(event.response) || event.response.status !== "completed") {
          throw responseFailure();
        }
        await projectSummary?.(event);
        const tool = onToolCall
          ? completedOwnerTool(event.response.output, preserveReasoning)
          : undefined;
        if (tool && onToolCall) {
          onToolCall(tool);
          const { call } = tool;
          yield choice(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: call.call_id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                },
              ],
            },
            null,
          );
        }
        yield choice({}, tool ? "tool_calls" : "stop");
        const usage = event.response.usage;
        if (isRecord(usage)) {
          if (onProviderUsage) {
            const count = (value: unknown) =>
              typeof value === "number" && Number.isSafeInteger(value) && value >= 0
                ? value
                : undefined;
            const input = count(usage.input_tokens);
            const output = count(usage.output_tokens);
            if (input === undefined || output === undefined) {
              throw responseFailure();
            }
            const cacheRead = isRecord(usage.input_tokens_details)
              ? count(usage.input_tokens_details.cached_tokens)
              : undefined;
            const normalized = normalizeUsage({
              input_tokens: input,
              output_tokens: output,
              ...(cacheRead !== undefined && {
                input_tokens_details: { cached_tokens: cacheRead },
              }),
            });
            if (!normalized || (cacheRead !== undefined && cacheRead > input)) {
              throw responseFailure();
            }
            onProviderUsage(normalized);
          }
          yield chunk({
            choices: [],
            usage: {
              prompt_tokens: usage.input_tokens,
              completion_tokens: usage.output_tokens,
              total_tokens: usage.total_tokens,
              ...(isRecord(usage.input_tokens_details)
                ? {
                    prompt_tokens_details: {
                      cached_tokens: usage.input_tokens_details.cached_tokens,
                    },
                  }
                : {}),
            },
          });
        }
        yield Buffer.from("data: [DONE]\n\n");
        return;
      } else if (event.type === "response.failed" || event.type === "response.incomplete") {
        throw responseFailure();
      } else if (projectSummary) {
        await projectSummary(event);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ProtectedError) {
      throw error;
    }
    // The upstream error body is not safe to return to the guest or the chat.
    throw responseFailure();
  }
  throw responseFailure();
}

/** Only a completed provider tool call and its host result authorize another dispatch. */
export function createOwnerWorkerInference(options: {
  authority: OwnerInferenceAuthority;
  provider?: "sparky" | "github-copilot";
  reasoningEffort?: string;
  onReasoningSummary?: (text: string) => Promise<void>;
  onProviderUsage?: (usage: NormalizedUsage) => void;
  onProviderFailure?: (failure: {
    status: number;
    retryAfterSeconds: number | null;
    attempt: number;
  }) => void;
  baseUrl: string;
  model: string;
  resolveCredential: (signal: AbortSignal) => Promise<string>;
  webSearch?: (callId: string, query: string, signal: AbortSignal) => Promise<string>;
  skills?: {
    catalog: ProtectedAgentDefinition["skills"];
    onRead: (callId: string, name: string) => Promise<void>;
  };
  scriptTool?: (
    name: OwnerScriptToolName,
    callId: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<string>;
  automationTools?: readonly OwnerAutomationTool[];
  mainConnectors?: MainConnectorBindings;
  images?: readonly ImageContent[];
  imageHistory?: OwnerImageHistory;
  extendedContext?: { prompt: string; size: number; maxOutputTokens: number };
  fetch?: typeof globalThis.fetch;
}) {
  const { authority, model, reasoningEffort, resolveCredential, extendedContext } = options;
  const copilot = options.provider === "github-copilot";
  const { images = [], imageHistory } = options;
  const hasImages = images.length > 0 || imageHistory !== undefined;
  const historyInput = imageHistory?.map((message): CopilotInput =>
    message.role === "user"
      ? copilotUserMessage(message.text, message.images)
      : { role: "assistant", content: message.text },
  );
  if ((hasImages || extendedContext) && !copilot) {
    throw new Error("Owner image inputs and extended context require Copilot Responses.");
  }
  const webSearch = copilot ? options.webSearch : undefined;
  const skills = copilot ? options.skills : undefined;
  const skillDirectory = skills && formatProtectedSkillDirectory(skills.catalog);
  const scriptTool = copilot ? options.scriptTool : undefined;
  const automationTools = copilot ? (options.automationTools ?? []) : [];
  const mainConnectors = copilot ? options.mainConnectors : undefined;
  const connectorDefinitions = ownerSdkConnectorDefinitions(mainConnectors);
  const toolLimit = ownerWorkerToolLimit([...automationTools, ...connectorDefinitions]);
  if (
    automationTools.some(
      ({ name }) => !ownerAutomationNames.has(name) && !isOwnerPublicWebTool(name),
    ) ||
    new Set(automationTools.map(({ name }) => name)).size !== automationTools.length
  ) {
    throw new Error("Invalid owner automation tool binding.");
  }
  const definitions = [
    ...(webSearch ? [webSearchTool] : []),
    ...(skills ? [skillsReadTool] : []),
    ...(scriptTool ? ownerScriptTools : []),
    ...automationTools.map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    })),
    ...connectorDefinitions,
  ];
  const destination = new URL(options.baseUrl);
  if (
    destination.protocol !== "https:" ||
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash ||
    (copilot && !isPublicCopilotAccountEndpoint(options.baseUrl))
  ) {
    throw new Error("Owner worker inference requires a fixed HTTPS provider.");
  }
  destination.pathname = `${destination.pathname.replace(/\/$/, "")}/${copilot ? "responses" : "chat/completions"}`;
  const fetchProvider = options.fetch ?? globalThis.fetch;
  let dispatchAttempted = false;
  let previousInput: CopilotInput[] = [];
  let toolCalls = 0;
  let pending: PendingTool | undefined;
  let responseBytes = 0;
  const releasedConnectors = new Set<MainConnectorToolName>();

  const assertReleasedConnectorsCurrent = () => {
    for (const name of releasedConnectors) {
      mainConnectors?.assertReleaseCurrent(name);
    }
  };
  const check = () => {
    authority.signal.throwIfAborted();
    authority.assertCurrent();
    assertReleasedConnectorsCurrent();
  };
  async function* infer(bytes: Uint8Array, lifetime: AbortSignal) {
    const signal = AbortSignal.any([authority.signal, lifetime]);
    check();
    signal.throwIfAborted();
    if (bytes.byteLength === 0 || bytes.byteLength > requestLimit) {
      throw invalidRequest();
    }
    let request: unknown;
    try {
      request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) {
        throw error;
      }
      throw invalidRequest();
    }
    if (!isRecord(request)) {
      throw invalidRequest();
    }
    if (request.type === "alcove.tool") {
      if (!pending || pending.output !== undefined) {
        throw invalidRequest();
      }
      const { call, args, reasoning } = pending;
      if (
        Object.keys(request).length !== 4 ||
        request.id !== call.call_id ||
        request.name !== call.name ||
        !isDeepStrictEqual(request.arguments, args)
      ) {
        throw invalidRequest();
      }
      // Take the request before awaiting the tool; an uncertain invocation cannot be repeated.
      pending = undefined;
      await authority.revalidate();
      check();
      signal.throwIfAborted();
      const query = call.name === "web_search" ? readWebSearchQuery(args) : undefined;
      const script = ownerScriptTools.find(({ name }) => name === call.name);
      const automation = automationTools.find(({ name }) => name === call.name);
      const connector = connectorDefinitions.find(({ name }) => name === call.name);
      let releasedConnector: MainConnectorToolName | undefined;
      let output: string;
      if (webSearch && query !== undefined) {
        output = await webSearch(call.call_id, query, signal);
      } else if (
        skills &&
        call.name === skillsReadTool.name &&
        Value.Check(skillsReadTool.parameters, args)
      ) {
        const skill = skills.catalog.find(({ name }) => name === args.name);
        if (!skill) {
          throw invalidRequest();
        }
        await skills.onRead(call.call_id, skill.name);
        output = skill.guidance;
      } else if (script && scriptTool) {
        output = await scriptTool(script.name, call.call_id, args, signal);
      } else if (mainConnectors && connector && Value.Check(connector.parameters, args)) {
        const result = await mainConnectors.read(connector.name, args, signal);
        if (result.status === "ok") {
          releasedConnector = connector.name;
        }
        output = serializeMainConnectorResult(result);
      } else if (automation) {
        const result = await automation.execute(
          call.call_id,
          args,
          () => {
            check();
            signal.throwIfAborted();
          },
          signal,
        );
        output = collectTextContentBlocks(result.content).join("\n");
      } else {
        throw invalidRequest();
      }
      await authority.revalidate();
      check();
      signal.throwIfAborted();
      if (!output || Buffer.byteLength(output) > MEMBER_WORKER_TOOL_RESULT_BYTES) {
        throw responseFailure();
      }
      if (mainConnectors && releasedConnector) {
        mainConnectors.assertReleaseCurrent(releasedConnector);
        releasedConnectors.add(releasedConnector);
      }
      yield Buffer.from(
        `data: ${JSON.stringify({ textResultForLlm: output, resultType: "success" })}\n\n`,
      );
      pending = { call, args, reasoning, output };
      return "continue" as const;
    }
    const continuation = dispatchAttempted ? pending : undefined;
    if (dispatchAttempted && continuation?.output === undefined) {
      throw new ProtectedError(409, "conflict", "Worker inference already started.");
    }
    if (
      request.model !== model ||
      request.stream !== true ||
      !Array.isArray(request.messages) ||
      request.messages.length === 0 ||
      (!definitions.length && "tools" in request) ||
      "functions" in request
    ) {
      throw invalidRequest();
    }
    // Rebuild the provider payload. Guest headers and request options are not authority.
    const messages: TextMessage[] = continuation
      ? []
      : [
          ...(scriptTool ? [] : [noScriptInstruction]),
          ...(skillDirectory ? [{ role: "system" as const, content: skillDirectory }] : []),
          ...textMessages(request.messages),
        ];
    if (continuation?.output !== undefined) {
      const result: unknown = request.messages.at(-1);
      if (
        !isRecord(result) ||
        result.role !== "tool" ||
        result.tool_call_id !== continuation.call.call_id
      ) {
        throw invalidRequest();
      }
      pending = undefined;
      for (const item of continuation.reasoning) {
        previousInput.push(item);
      }
      previousInput.push(continuation.call, {
        type: "function_call_output",
        call_id: continuation.call.call_id,
        output: continuation.output,
      });
    } else if (copilot) {
      const needsHostInput = hasImages || extendedContext !== undefined;
      const lastUser = needsHostInput ? messages.findLastIndex(({ role }) => role === "user") : -1;
      if (needsHostInput && lastUser < 0) {
        throw invalidRequest();
      }
      previousInput = messages.map(({ role, content }, index): CopilotInput => {
        const text =
          typeof content === "string" ? content : content.map((part) => part.text).join("");
        if (index !== lastUser) {
          return { role, content: text };
        }
        let prompt = text;
        if (extendedContext) {
          // The SDK may prepend its own context to the final user message.
          if (
            text !== OWNER_WORKER_EXTENDED_PROMPT &&
            !text.endsWith(`\n\n${OWNER_WORKER_EXTENDED_PROMPT}`)
          ) {
            throw invalidRequest();
          }
          prompt = text.slice(0, -OWNER_WORKER_EXTENDED_PROMPT.length) + extendedContext.prompt;
        }
        return copilotUserMessage(prompt, images);
      });
      if (historyInput) {
        previousInput.splice(lastUser, 0, ...historyInput);
      }
    }
    const onReasoningSummary =
      reasoningEffort && reasoningEffort !== "none" ? options.onReasoningSummary : undefined;
    const preserveReasoning = Boolean(
      definitions.length && reasoningEffort && reasoningEffort !== "none",
    );
    const offered = toolCalls < toolLimit ? definitions : [];
    const body = JSON.stringify(
      copilot
        ? {
            model,
            input: previousInput,
            stream: true,
            store: false,
            ...(extendedContext && { max_output_tokens: extendedContext.maxOutputTokens }),
            ...(preserveReasoning && { include: ["reasoning.encrypted_content"] }),
            ...(offered.length
              ? {
                  parallel_tool_calls: false,
                  tools: offered.map((tool) => ({ type: "function", ...tool })),
                }
              : {}),
            ...(reasoningEffort === undefined
              ? {}
              : {
                  reasoning: {
                    effort: reasoningEffort,
                    ...(onReasoningSummary && { summary: "auto" }),
                  },
                }),
          }
        : {
            model,
            messages,
            stream: true,
            stream_options: { include_usage: true },
            enable_thinking: false,
          },
    );
    if (
      extendedContext &&
      Buffer.byteLength(body) > extendedContext.size - extendedContext.maxOutputTokens
    ) {
      throw new ProtectedError(
        422,
        "invalid_request",
        "This turn exceeds its Copilot context budget.",
      );
    }
    if (dispatchAttempted && !continuation) {
      throw new ProtectedError(409, "conflict", "Worker inference already started.");
    }
    const send = async (retrying = false) => {
      const credential = await resolveCredential(signal);
      await authority.revalidate();
      check();
      signal.throwIfAborted();
      if (dispatchAttempted && !continuation && !retrying) {
        throw new ProtectedError(409, "conflict", "Worker inference already started.");
      }
      if (!credential) {
        throw new ProtectedError(
          401,
          "provider_credential_required",
          "Connect this provider first.",
        );
      }
      dispatchAttempted = true;
      return fetchProvider(destination, {
        method: "POST",
        headers: {
          ...(copilot
            ? buildCopilotRuntimeHeaders({
                headers: {
                  "x-initiator": continuation ? "agent" : "user",
                  ...(hasImages && { "Copilot-Vision-Request": "true" }),
                },
              })
            : {}),
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        redirect: "error",
        signal,
        body,
      });
    };
    const isEventStream = (response: Response) =>
      response.ok &&
      response.headers.get("content-type")?.split(";", 1)[0]?.trim() === "text/event-stream";
    let attempt = 0;
    const response = await retryRejectedModelRequest(async (retrying) => {
      const result = await send(retrying);
      attempt++;
      if (!result.body || !isEventStream(result)) {
        options.onProviderFailure?.({
          status: result.status,
          retryAfterSeconds: parseRetryAfterHeadersSeconds(result.headers) ?? null,
          attempt,
        });
      }
      return result;
    }, signal);
    if (!response.body || !isEventStream(response)) {
      await response.body?.cancel();
      if (copilot && response.status === 429) {
        throw copilotRateLimited();
      }
      if (response.status === 429 || response.status === 503) {
        throw new ProtectedError(503, "provider_busy", "The model provider is busy.");
      }
      if (copilot && (response.status === 401 || response.status === 403)) {
        throw new ProtectedError(401, "provider_auth_failed", "Reconnect this provider first.");
      }
      throw responseFailure();
    }
    const responseBody = response.body;
    async function* readBody() {
      const reader = responseBody.getReader();
      try {
        for (;;) {
          check();
          signal.throwIfAborted();
          const next = await reader.read();
          check();
          signal.throwIfAborted();
          if (next.done) {
            return;
          }
          responseBytes += next.value.byteLength;
          if (responseBytes > responseLimit) {
            throw new ProtectedError(
              502,
              "provider_unavailable",
              "The model response is too large.",
            );
          }
          yield next.value;
        }
      } finally {
        try {
          await reader.cancel();
        } finally {
          reader.releaseLock();
        }
      }
    }
    const raw = readBody();
    let nextTool: Omit<PendingTool, "output"> | undefined;
    const frames = copilot
      ? copilotCompletionFrames(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                const next = await raw.next();
                if (next.done) {
                  controller.close();
                } else {
                  controller.enqueue(next.value);
                }
              },
              async cancel() {
                await raw.return(undefined);
              },
            },
            { highWaterMark: 0 },
          ),
          model,
          signal,
          preserveReasoning,
          onReasoningSummary
            ? async (text) => {
                check();
                signal.throwIfAborted();
                await onReasoningSummary(text);
              }
            : undefined,
          definitions.length
            ? (tool) => {
                const { call, args } = tool;
                const definition = offered.find(({ name }) => name === call.name);
                if (
                  !definition ||
                  (definition.name === "web_search"
                    ? readWebSearchQuery(args) === undefined
                    : !Value.Check(definition.parameters, args)) ||
                  previousInput.some((item) => "call_id" in item && item.call_id === call.call_id)
                ) {
                  throw responseFailure();
                }
                nextTool = tool;
              }
            : undefined,
          options.onProviderUsage,
        )
      : raw;
    for await (const frame of frames) {
      check();
      signal.throwIfAborted();
      yield frame;
    }
    if (nextTool) {
      toolCalls++;
      pending = nextTool;
      return "continue" as const;
    }
    return undefined;
  }
  return Object.assign(infer, { assertReleasedConnectorsCurrent });
}
