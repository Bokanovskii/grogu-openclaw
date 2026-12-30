import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { openBrowserEndpoint } from "./browser-mcp-watchdog.mjs";
import { nativeBrowserTimeouts } from "./browser-page-setup.mjs";
import browserToolCatalog from "./browser-tool-catalog.json" with { type: "json" };
import {
  createCopilotAssistantStream,
  isCopilotReplyToolStart,
  joinCopilotAssistantText,
} from "./copilot-assistant-text.mjs";
import {
  githubSearchToolName,
  loadPluginParameters,
  nativeAutomationAuthoringTools,
  nativeBuiltinToolFilter,
} from "./copilot-base-tools.mjs";
import {
  sparkyAutomationSummaryModel,
  sparkyContextWindow,
  sparkyMaxOutputTokens,
} from "./copilot-native-sparky.mjs";
import { nativeViewPathUnavailable } from "./copilot-tool-details.mjs";

export { nativeBrowserTimeouts };
export const nativeBrowserServer = "alcove_browser";
const automationCompactionPrompt = `Summarize this conversation for the next step of the same automation. Aim for at most 3000 tokens; use fewer when possible.
Use these headings: Topics and decisions; Open tasks and next actions; Tool results and evidence.
Keep task state, constraints, stable IDs, source links, and exact tool findings needed to continue. Distinguish settled work from pending work and verified results from guesses.
Keep only the useful parts of large results. Do not repeat earlier summaries or add new conclusions.`;
const nativeImageTool = "image_generation";
const nativeGithubServer = "github-mcp-server";
const nativeGithubSearchStartupLimitMs = 8_000;
const nativeAlternateWarmGraceMs = 150;
const nativeGithubSearchToolset = githubSearchToolName;
const nativeFetchHttpError =
  /^(?:Error: )?Failed to fetch https?:\/\/\S+ - status code ([45]\d\d)\b/u;
const nativeFetchJavaScriptOnly =
  /^(?:You need to|Please) enable JavaScript to (?:run this app|view this (?:page|site))\.?$/iu;
const nativeFetchBlockedGuidance = {
  additionalContext:
    "Web fetch was refused (HTTP 403). Open the same URL in Playwright in this turn and read the rendered page before answering. If the browser also shows a block, human verification, or a sign-in page, tell the user the site blocked access and look for the same information from an independent public source.",
};
const nativeFetchFailedGuidance = (status) => ({
  additionalContext: `Web fetch could not read this URL${status ? ` (HTTP ${status})` : ""}. Open the same URL in Playwright in this turn and read the rendered page before answering.`,
});
function nativeFetchGuidance(text) {
  const fetched = classifyNativeFetchText(text);
  if (fetched?.outcome === "blocked") {
    return nativeFetchBlockedGuidance;
  }
  if (fetched?.outcome === "not_found") {
    return nativeFetchNotFoundGuidance;
  }
  if (fetched?.httpStatus) {
    return nativeFetchFailedGuidance(fetched.httpStatus);
  }
  if (fetched?.outcome === "empty" || fetched?.outcome === "javascript_shell") {
    return {
      additionalContext:
        "Web fetch returned no rendered page content. Use Playwright to inspect the same URL in this turn before answering.",
    };
  }
  if (fetched?.outcome === "raw_html") {
    return {
      additionalContext:
        "Web fetch returned raw HTML, not a rendered page. If it lacks the requested visible content, use Playwright to inspect the same URL in this turn before answering.",
    };
  }
}
const nativeFetchNotFoundGuidance = {
  additionalContext:
    "This URL returned HTTP 404. Do not cite or recommend that URL. Search for a working source link instead of guessing another URL. If none is verified, say so.",
};
export function classifyNativeFetchText(text) {
  if (typeof text !== "string") {
    return;
  }
  const status = nativeFetchHttpError.exec(text)?.[1];
  if (status) {
    return {
      httpStatus: Number(status),
      outcome: status === "403" ? "blocked" : status === "404" ? "not_found" : undefined,
    };
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return { outcome: "empty" };
  }
  if (nativeFetchJavaScriptOnly.test(trimmed)) {
    return { outcome: "javascript_shell" };
  }
  if (text.startsWith("Failed to simplify HTML to markdown. Here is the raw content:\n")) {
    return { outcome: "raw_html" };
  }
}
const nativeAssistantToolFilter = [
  ...nativeBuiltinToolFilter,
  "custom:*",
  // The SDK's built-in GitHub MCP web_search.
  githubSearchToolName,
  ...browserToolCatalog.map(({ name }) => `mcp:${nativeBrowserServer}-${name}`),
];
const travelDirectory = new URL("./travel/", import.meta.url);
const travelManifest = JSON.parse(readFileSync(new URL(".plugin/plugin.json", travelDirectory)));
const travelConnectors = JSON.parse(readFileSync(new URL("connectors.json", travelDirectory)));
const automationsDirectory = new URL("./automations/", import.meta.url);
const automationsManifest = JSON.parse(
  readFileSync(new URL(".plugin/plugin.json", automationsDirectory)),
);
const systemAdminDirectory = new URL("./system-admin/", import.meta.url);
const systemAdminManifest = JSON.parse(
  readFileSync(new URL(".plugin/plugin.json", systemAdminDirectory)),
);
const shoppingDirectory = new URL("./shopping/", import.meta.url);
const shoppingManifest = JSON.parse(
  readFileSync(new URL(".plugin/plugin.json", shoppingDirectory)),
);

function bundledSkills(plugin) {
  const root = new URL("skills/", plugin.directory);
  return new Map(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[a-z0-9-]+$/u.test(entry.name))
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .map(({ name: id }) => {
        const directory = new URL(`${id}/`, root);
        const file = new URL("SKILL.md", directory);
        const text = readFileSync(file, "utf8");
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1];
        const name = /^name:\s*(.+)$/mu.exec(frontmatter ?? "")?.[1]?.trim();
        const description = /^description:\s*(.+)$/mu.exec(frontmatter ?? "")?.[1]?.trim();
        const access = /^access:\s*(read|act)\s*$/mu.exec(frontmatter ?? "")?.[1];
        if (!name || !description || !access) {
          throw new Error("Bundled plugin skill has no name, description, or capability access.");
        }
        const connectorLine = /^connectors:\s*(.*)$/mu.exec(frontmatter ?? "")?.[1];
        const connector =
          connectorLine === undefined
            ? undefined
            : /^\[([a-z0-9-]+)\]$/u.exec(connectorLine.trim())?.[1];
        if (
          connectorLine !== undefined &&
          (!connector || !Object.hasOwn(plugin.connectors ?? {}, connector))
        ) {
          throw new Error("Bundled skill declares an unknown connector.");
        }
        const assets = readdirSync(directory, { withFileTypes: true })
          .filter(
            (entry) =>
              entry.isFile() && entry.name !== "SKILL.md" && /^[a-zA-Z0-9_.-]+$/u.test(entry.name),
          )
          .map((entry) => entry.name)
          .toSorted();
        return [id, { id, name, description, access, directory, text, connector, assets }];
      }),
  );
}
const nativePlugins = {
  [travelManifest.name]: {
    ...travelManifest,
    directory: travelDirectory,
    connectors: travelConnectors.mcpServers,
  },
  [automationsManifest.name]: {
    ...automationsManifest,
    directory: automationsDirectory,
    hostTools: nativeAutomationAuthoringTools,
  },
  [shoppingManifest.name]: {
    ...shoppingManifest,
    directory: shoppingDirectory,
  },
  [systemAdminManifest.name]: {
    ...systemAdminManifest,
    directory: systemAdminDirectory,
    hostTools: new Set(["admin_telemetry_sql"]),
    turnCatalogOnly: true,
  },
};
for (const plugin of Object.values(nativePlugins)) {
  plugin.skills = bundledSkills(plugin);
}
const pluginSkills = new Map(
  Object.values(nativePlugins).flatMap((plugin) =>
    [...plugin.skills.values()].map((skill) => [`${plugin.name}/${skill.id}`, { plugin, skill }]),
  ),
);
const skillCapability = ({ name, access }) =>
  `${name} (${access === "read" ? "read-only" : "permitted actions"})`;
const formatPluginCatalog = (entries) =>
  entries.map(([id, { skill }]) => `${id}: ${skill.description}`).join("; ");
const sharedPluginCatalog = formatPluginCatalog(
  [...pluginSkills].filter(([, { plugin }]) => !plugin.turnCatalogOnly),
);

function invalidPluginSelection(guidance) {
  const text = `Invalid arguments: ${guidance}`;
  return { resultType: "failure", textResultForLlm: text, error: text };
}

function nativeBrowserServerConfig(directory, outputDirectory) {
  return {
    command: "/usr/bin/xvfb-run",
    args: [
      "--auto-servernum",
      "--server-args=-screen 0 1280x800x24 -nolisten tcp",
      "/usr/bin/python3",
      "-B",
      fileURLToPath(new URL("./browser-window-manager.py", import.meta.url)),
      process.execPath,
      "--import",
      fileURLToPath(new URL("./browser-script-telemetry.mjs", import.meta.url)),
      fileURLToPath(new URL("./node_modules/@playwright/mcp/cli.js", import.meta.url)),
      "--browser",
      "chromium",
      "--executable-path",
      "/opt/chromium/chrome-linux-arm64/chrome",
      "--isolated",
      "--sandbox",
      "--output-dir",
      outputDirectory,
      "--timeout-action",
      String(nativeBrowserTimeouts.action),
      "--timeout-navigation",
      String(nativeBrowserTimeouts.navigation),
      "--init-page",
      fileURLToPath(new URL("./browser-page-setup.mjs", import.meta.url)),
    ],
    env: {
      HOME: directory,
      TMPDIR: directory,
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    workingDirectory: directory,
  };
}

const alcoveIdentity =
  "Alcove runs Grogu, a private, always-on personal assistant. Finish the request and answer in plain language.";

const alcoveInstructions =
  "Link to verified sources. Run independent tool calls in parallel. Reuse current results. Fix tool failures before retrying. Edit existing work in place.\nBash: Stop helper servers before the final answer; do not use `sleep` to keep them running.\nFor recurring requests, show an automation review card if offered, even when preferences are open. Use editable assumptions. Ask one short question only if no useful draft is possible.\nEnd choice questions with one code fence labeled options, not text: 2-4 standalone replies in the member's voice, one per line. Do not use it for open questions, finished answers, or an Other choice.";

// Replace mode sends only Alcove's text. Customize mode kept SDK templates that differ by model family.
const systemMessage = {
  mode: "replace",
  content: `${alcoveIdentity}\n\n${alcoveInstructions}`,
};
const nativePromptInputBytes = {
  identity: Buffer.byteLength(alcoveIdentity),
  toolInstructions: Buffer.byteLength(alcoveInstructions),
};

export class NativeCopilotRequestFailure extends Error {
  constructor(reason, status, replaySafe, cause, timeoutMs, journalContinuation) {
    super("Native Copilot provider request failed.", { cause });
    this.reason = reason;
    this.status = status;
    this.replaySafe = replaySafe;
    this.timeoutMs = timeoutMs;
    this.journalContinuation = journalContinuation;
  }
}

// The SDK replaces a thrown tool error with "Tool execution failed". Host tools throw this
// for a fixed explanation the model and failure receipts should keep.
class NativeHostToolFailure extends Error {}

export class NativeCopilotPreparationFailure extends Error {
  constructor(phase, cause) {
    super(`Native Copilot preparation failed at ${phase}.`, { cause });
    this.phase = phase;
  }
}

function sparkyServerFailure(failure) {
  return (
    (failure.reason === "overloaded" && failure.status === 503) ||
    (failure.reason === "server_error" && failure.status >= 500 && failure.status <= 599)
  );
}

export function isNativeDiskFull(error) {
  const seen = new Set();
  for (let current = error; current && typeof current === "object" && !seen.has(current);) {
    if (["ENOSPC", "EDQUOT", "SQLITE_FULL"].includes(current.code)) {
      return true;
    }
    seen.add(current);
    current = current.cause;
  }
  return false;
}

function nativeRequestFailure(error, replaySafe) {
  const { dlpBlock, errorType, turnId, providerErrorCode, errorCode } = error?.data ?? {};
  const statusCode = error?.data?.statusCode ?? error?.statusCode ?? error?.status;
  const status =
    Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : null;
  const failure = (reason, safe, deadline) =>
    new NativeCopilotRequestFailure(reason, status, safe ?? replaySafe, error, deadline);
  const message = error?.data?.message ?? error?.message ?? "";
  const sdkTimeout =
    /^Timeout after (\d+)ms waiting for (?:response completion|session\.idle)$/u.exec(message);
  if (sdkTimeout) {
    const duration = Number(sdkTimeout[1]);
    return failure(
      "timeout",
      false,
      Number.isSafeInteger(duration) && duration > 0 ? duration : undefined,
    );
  }
  if (dlpBlock || errorType === "policy") {
    return failure("policy_block", false);
  }
  if (errorType === "rate_limit" && (status === null || status === 429)) {
    return failure("rate_limit");
  }
  if (
    [providerErrorCode, errorCode, error?.code].some(
      (code) =>
        typeof code === "string" &&
        /^(model_not_(?:found|available|supported)|unsupported_model|unsupported_parameter)$/iu.test(
          code,
        ),
    ) ||
    ((status === 400 || status === 404) &&
      errorType === "query" &&
      /\b(?:unsupported parameter|model (?:is )?not (?:available|found|supported))\b/iu.test(
        message,
      ))
  ) {
    return failure("model_unavailable", false);
  }
  if (errorType === "query" && turnId && status !== null && status >= 500) {
    return failure(status === 503 ? "overloaded" : "server_error");
  }
  if (status === 408) {
    return failure("timeout", false);
  }
  if (
    errorType === "context_limit" ||
    [providerErrorCode, errorCode].some((code) =>
      /^(context_length_exceeded|context_window_exceeded|max_context_length)$/iu.test(code ?? ""),
    ) ||
    (errorType === "query" &&
      /\bcontext (?:length|window)\b.*\b(?:exceeded|too (?:large|long))\b/iu.test(message))
  ) {
    return failure("context_window", false);
  }
  if (status === 429) {
    return failure("rate_limit", false);
  }
  if (
    status === 401 ||
    status === 403 ||
    errorCode === "no_account" ||
    errorType === "authentication" ||
    errorType === "authorization"
  ) {
    return failure("auth", false);
  }
  if (status === 402 || errorType === "quota" || errorType === "session_limits") {
    return failure("plan_limit", false);
  }
  if (status !== null) {
    return failure("http_error", false);
  }
  if (isNativeDiskFull(error)) {
    return failure("disk_full", false);
  }
  if (error?.code === "ETIMEDOUT" || error?.code === "UND_ERR_BODY_TIMEOUT") {
    return failure("stall", false);
  }
  return failure("sdk_error", false);
}

async function withDisposableCopilotSession({ directory, model, baseUrl, tools }, useSession) {
  const toolNames = new Set(tools.map(({ name }) => name));
  const client = new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: directory }),
    github: { useLoggedInUser: false },
  });
  try {
    const session = await client.createSession({
      workingDirectory: directory,
      model,
      systemMessage,
      github: { capi: { enabled: false }, telemetryEnabled: false },
      inference: {
        defaultProvider: "worker",
        providers: [{ name: "worker", type: "openai", baseUrl, wireApi: "completions" }],
      },
      events: { streaming: true },
      tools: {
        definitions: tools,
        availableTools: [...toolNames].map((name) => `custom:${name}`),
      },
      permissions: {
        onRequest: (request) =>
          request.kind === "custom-tool" &&
          !request.managedApprovalRequired &&
          toolNames.has(request.toolName)
            ? { kind: "approve-once" }
            : { kind: "denied-by-rules" },
      },
    });
    try {
      return await useSession(session);
    } finally {
      await session.disconnect();
    }
  } finally {
    await client.stop();
  }
}

// Near its limit, the SDK compacts before the request and folds the new message, with its
// images, into a text summary. Compacting first keeps the image message whole.
const imageCompactionRatio = 0.7;

async function compactBeforeImageTurn(session, modelId, signal, onPhase) {
  let usage;
  try {
    const [{ list }, { totalTokens }] = await Promise.all([
      session.rpc.model.list(),
      session.rpc.metadata.recomputeContextTokens({ modelId }),
    ]);
    const limits = list.find((model) => model?.id === modelId)?.capabilities?.limits;
    const limit = limits?.max_prompt_tokens ?? limits?.max_context_window_tokens;
    usage = Number.isFinite(totalTokens) && limit > 0 ? totalTokens / limit : undefined;
  } catch {
    usage = undefined;
  }
  signal.throwIfAborted();
  if (!(usage >= imageCompactionRatio)) {
    return;
  }
  onPhase?.("started");
  try {
    const result = await session.rpc.history.compact({ trigger: "manual" });
    if (result?.success) {
      onPhase?.("settled");
    }
  } catch {
    // The SDK still compacts on its own; the turn must not fail here.
  }
  signal.throwIfAborted();
}

async function sendTurn(
  session,
  {
    prompt,
    displayPrompt,
    clientTurnId,
    attachments,
    timeoutMs,
    signal,
    onDelta,
    onAnswerReady,
    onAnswerWorkFailed,
    onNarration,
    onReasoning,
    onUsage,
    onModelCall,
    onEvent,
    onOrderEvent,
    onSdkSend,
    onContinuation,
    commitFirstMessage,
    resumeFirstMessage,
    finishWithCurrentHistory,
    onContinuationReply,
    native,
    finalAnswerOnly,
    replayEmptySparkyResponse,
    recoverSparkyTurn,
    sparkyRelayStopped,
    wasSparkyToolCutoff,
    bindSteering,
    onSteeringTaken,
    onSteeringStopped,
    replyToolStarts = new Set(),
  },
) {
  signal.throwIfAborted();
  const imageOnly =
    typeof prompt === "string" &&
    !(displayPrompt ?? prompt).trim() &&
    attachments?.some(({ type, mimeType }) => type === "blob" && mimeType?.startsWith("image/"));
  const modelPrompt = imageOnly
    ? `${prompt.trim() ? `${prompt}\n\n` : ""}Describe the attached image or images and highlight useful visible details.`
    : prompt;
  const visiblePrompt = imageOnly ? (displayPrompt ?? prompt) : displayPrompt;
  if (commitFirstMessage) {
    if (!clientTurnId) {
      throw new Error("Native first-message admission requires a client turn ID.");
    }
    onSdkSend?.();
    const { messageIds } = await session.rpc.sendMessages({
      messages: [{ prompt: modelPrompt, displayPrompt: visiblePrompt, attachments }],
      clientTurnId,
      maxToolTurns: 0,
      wait: true,
    });
    if (messageIds.length !== 1 || typeof messageIds[0] !== "string" || !messageIds[0]) {
      throw new Error("The SDK did not admit exactly one first message.");
    }
    signal.throwIfAborted();
    await commitFirstMessage(messageIds[0], signal);
    signal.throwIfAborted();
  }
  let deliveryError;
  let abort;
  const continueSavedTurn = Boolean(
    commitFirstMessage || resumeFirstMessage || finishWithCurrentHistory,
  );
  // The first-message continuation starts only after the host acknowledges its saved input.
  let replaySafe = !finishWithCurrentHistory;
  let noResponseReplaySafe = replaySafe;
  const blockReplay = () => {
    replaySafe = noResponseReplaySafe = false;
  };
  let continuationMessage;
  let continuationError;
  // A later SDK turn can add to the answer, but its tools only reclassify its own text.
  let lastReplyText;
  let committedReplyText;
  let committedReplyEvent;
  let firstCommittedReplyEvent;
  let finalReplyText;
  let pendingNarration;
  let finalReplyEvent;
  let finalReplyTurnEnded = false;
  let replyTurnId;
  let replyTurnFailed = false;
  let sawFinalMessage = false;
  const requestedTools = new Set();
  let contentFiltered = false;
  let untrackedWork = false;
  const startedTools = new Set();
  const finishedTools = new Set();
  let firstModelTurnId;
  let sawText = false;
  let assistantStream = native ? createCopilotAssistantStream() : undefined;
  let committedStreamText = "";
  let streamedReplyText = "";
  // The SDK journals a message only when it ends, so an abort drops the text streamed so far.
  let unsavedText = "";
  const moveNarration = () => {
    const provisional = pendingNarration ?? streamedReplyText + (assistantStream?.finish() ?? "");
    const text = !pendingNarration && committedStreamText ? provisional.trimStart() : provisional;
    finalReplyText = undefined;
    pendingNarration = undefined;
    finalReplyEvent = undefined;
    finalReplyTurnEnded = false;
    if (finalAnswerOnly) {
      firstCommittedReplyEvent = undefined;
    }
    streamedReplyText = "";
    if (text?.trim()) {
      onNarration?.(text);
    }
    assistantStream = createCopilotAssistantStream(committedStreamText);
  };
  const activeTools = new Set();
  const steering = new Map();
  const taken = new Set();
  let steeringIdle;
  let steeringRevision = 0;
  let unbindSteering;
  let stoppedByMember = false;
  const disconnected = sparkyRelayStopped && Promise.withResolvers();
  let relayInterruptedTool = false;
  const startedAt = performance.now();
  const stop = () => {
    abort ??= session.abort().then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
  };
  const stopForRelayFailure = () => {
    const error =
      sparkyRelayStopped.reason === "disconnect"
        ? new NativeCopilotRequestFailure(
            "stream_disconnected",
            null,
            false,
            new Error("Sparky's connection dropped mid-response."),
          )
        : // An older host can still send its relay's idle verdict during a paired update.
          new NativeCopilotRequestFailure(
            "timeout",
            null,
            false,
            new Error("The Copilot session stopped making progress."),
            5 * 60_000,
          );
    relayInterruptedTool = activeTools.size > 0;
    disconnected.resolve({ ok: false, error });
    if (recoverSparkyTurn) {
      stop();
    }
  };
  const unsubscribe = session.on((event) => {
    if (signal.aborted || deliveryError) {
      return;
    }
    if (disconnected && !event.checkpoint) {
      if (event.type === "tool.execution_start") {
        activeTools.add(event.data.toolCallId);
        relayInterruptedTool ||= sparkyRelayStopped.aborted;
      } else if (event.type === "tool.execution_complete") {
        activeTools.delete(event.data.toolCallId);
      }
    }
    if (event.type === "tool.execution_start" && !event.checkpoint) {
      startedTools.add(event.data.toolCallId);
    } else if (event.type === "tool.execution_complete" && !event.checkpoint) {
      finishedTools.add(event.data.toolCallId);
    } else if (
      event.type === "assistant.server_tool_progress" ||
      event.type === "subagent.started"
    ) {
      untrackedWork = true;
    }
    try {
      if (bindSteering && !event.agentId && !event.checkpoint) {
        if (event.type === "assistant.turn_start") {
          steeringRevision += 1;
        }
        if (event.type === "assistant.turn_start" && !unbindSteering) {
          unbindSteering = bindSteering(async (command) => {
            if (command.type === "stopSteeringTurn") {
              stoppedByMember = true;
              for (const [id, pending] of steering) {
                if (!taken.has(id) && pending.messageId) {
                  await session.rpc.queue.withdrawMessage({
                    messageId: pending.messageId,
                    expectedPrompt: pending.prompt,
                  });
                }
              }
              stop();
              return true;
            }
            if (finishWithCurrentHistory) {
              return false;
            }
            if (command.type === "steer") {
              const {
                steeringId,
                prompt: steerPrompt,
                displayPrompt: steerDisplayPrompt,
              } = command;
              if (!steering.has(steeringId) && !taken.has(steeringId)) {
                steeringIdle ??= Promise.withResolvers();
                steeringRevision += 1;
                const pending = { prompt: steerPrompt, messageId: undefined };
                steering.set(steeringId, pending);
                pending.messageId = await session.send({
                  mode: "immediate",
                  prompt: steerPrompt,
                  displayPrompt: steerDisplayPrompt,
                  clientTurnId: steeringId,
                });
              }
              return false;
            }
            const pending = steering.get(command.steeringId);
            if (!pending?.messageId || taken.has(command.steeringId)) {
              return false;
            }
            const result = await session.rpc.queue.withdrawMessage({
              messageId: pending.messageId,
              expectedPrompt: pending.prompt,
            });
            return result.removed;
          });
        } else if (event.type === "user.message" && steering.has(event.data.clientTurnId)) {
          committedReplyText = undefined;
          committedReplyEvent = undefined;
          firstCommittedReplyEvent = undefined;
          finalReplyText = undefined;
          finalReplyEvent = undefined;
          finalReplyTurnEnded = false;
          pendingNarration = undefined;
          lastReplyText = undefined;
          committedStreamText = "";
          streamedReplyText = "";
          assistantStream = createCopilotAssistantStream();
          taken.add(event.data.clientTurnId);
          onSteeringTaken?.(event.data.clientTurnId);
        } else if (event.type === "session.idle") {
          if (!steeringIdle || stoppedByMember || event.data.aborted) {
            unbindSteering?.();
            steeringIdle?.resolve();
          } else {
            const idleRevision = steeringRevision;
            void session.rpc.queue.pendingItems().then(
              ({ items, steeringMessages }) => {
                if (
                  idleRevision === steeringRevision &&
                  items.length === 0 &&
                  steeringMessages.length === 0
                ) {
                  unbindSteering?.();
                  steeringIdle.resolve();
                }
              },
              (error) => steeringIdle.resolve({ ok: false, error }),
            );
          }
        }
      }
      if (native && isCopilotReplyToolStart(event, replyTurnId)) {
        const { toolCallId } = event.data;
        if (!toolCallId || !replyToolStarts.has(toolCallId)) {
          moveNarration();
          if (toolCallId) {
            replyToolStarts.add(toolCallId);
          }
        }
      }
      if (event.type === "assistant.turn_start" && !event.agentId) {
        firstModelTurnId ??= event.data.turnId;
        if (event.data.turnId !== firstModelTurnId) {
          blockReplay();
        }
      } else if (event.type === "assistant.usage") {
        replaySafe = false;
        if (event.data.contentFilterTriggered || event.data.finishReason === "content_filter") {
          noResponseReplaySafe = false;
          contentFiltered = true;
        }
      } else if (
        event.type === "assistant.message" &&
        !event.data.content?.trim() &&
        !event.data.toolRequests?.length
      ) {
        replaySafe = false;
      } else if (
        event.type === "assistant.server_tool_progress" ||
        event.type === "tool.execution_start" ||
        event.type === "subagent.started" ||
        event.type === "assistant.message_delta" ||
        event.type === "assistant.message"
      ) {
        blockReplay();
      }
      onOrderEvent?.(event);
      if (
        !event.checkpoint &&
        (event.type === "assistant.usage" || event.type === "model.call_failure")
      ) {
        onModelCall?.(event);
      }
      onEvent?.(event);
      if (event.agentId) {
        return;
      }
      if (native && !event.checkpoint && !event.ephemeral) {
        if (event.type === "assistant.turn_start") {
          replyTurnId = event.data.turnId;
          replyTurnFailed = false;
        } else if (event.type === "session.error" || event.type === "abort") {
          replyTurnFailed = true;
        } else if (
          finalAnswerOnly &&
          event.type === "assistant.turn_end" &&
          event.data.turnId === replyTurnId &&
          !replyTurnFailed
        ) {
          finalReplyTurnEnded = true;
        } else if (
          event.type === "assistant.turn_end" &&
          event.data.turnId === replyTurnId &&
          finalReplyText?.trim() &&
          !finalAnswerOnly &&
          !replyTurnFailed &&
          !contentFiltered &&
          !wasSparkyToolCutoff?.()
        ) {
          committedReplyText = finalReplyText;
          committedReplyEvent = finalReplyEvent;
          firstCommittedReplyEvent ??= finalReplyEvent;
          const tail = assistantStream.finish();
          const rest = streamedReplyText + tail;
          if (rest) {
            committedStreamText += rest;
            if (tail) {
              onDelta?.(tail);
            }
          } else if (committedReplyText.startsWith(committedStreamText)) {
            const delta = committedReplyText.slice(committedStreamText.length);
            if (delta) {
              onDelta?.(delta);
              committedStreamText = committedReplyText;
              assistantStream = createCopilotAssistantStream(committedStreamText);
            }
          }
          streamedReplyText = "";
          finalReplyText = undefined;
          pendingNarration = undefined;
          onAnswerReady?.();
        }
      }
      // Matches the host journal projection's reply rule (sdk-journal-projection.ts).
      if (
        event.type === "assistant.message" &&
        !event.checkpoint &&
        !event.ephemeral &&
        !event.data.fusion &&
        event.data.content?.trim()
      ) {
        lastReplyText = event.data.content;
      }
      if (
        event.type === "assistant.message" &&
        !event.checkpoint &&
        !event.ephemeral &&
        !event.data.fusion
      ) {
        sawFinalMessage = true;
        unsavedText = "";
        const requests = event.data.toolRequests ?? [];
        for (const request of requests) {
          requestedTools.add(request.toolCallId);
          replyToolStarts.add(request.toolCallId);
        }
        replyTurnId = event.data.turnId ?? replyTurnId;
        if (event.data.content?.trim()) {
          finalReplyText = joinCopilotAssistantText(
            finalReplyText ?? committedReplyText,
            event.data.content,
            finalAnswerOnly && finalReplyTurnEnded,
          );
          finalReplyTurnEnded = false;
          pendingNarration = joinCopilotAssistantText(pendingNarration, event.data.content);
          finalReplyEvent = event;
          if (finalAnswerOnly && !requests.length) {
            firstCommittedReplyEvent ??= event;
          }
        }
        if (requests.length) {
          moveNarration();
        }
      }
      if (continueSavedTurn && !event.checkpoint) {
        if (
          event.type === "assistant.message" &&
          !event.ephemeral &&
          !event.data.fusion &&
          event.data.content?.trim() &&
          !event.data.toolRequests?.length
        ) {
          continuationMessage = event;
        } else if (event.type === "session.error") {
          continuationError = Object.assign(new Error(event.data.message), {
            data: event.data,
          });
        } else if (event.type === "session.idle" && event.data.aborted) {
          continuationError = new Error("The requested run was aborted before completion.");
        }
      }
      if (event.type === "assistant.message_delta") {
        const { messageId, deltaContent } = event.data;
        replyTurnId = event.data.turnId ?? replyTurnId;
        unsavedText += deltaContent;
        const text = assistantStream ? assistantStream.push(messageId, deltaContent) : deltaContent;
        if (native) {
          streamedReplyText += text;
        }
        if (native && !sawText && text.trim()) {
          sawText = true;
          const elapsed = Math.round(performance.now() - startedAt);
          onDelta?.(text, elapsed <= 120_000 ? elapsed : undefined);
        } else {
          onDelta?.(text);
        }
      } else if (
        event.type === "assistant.reasoning_delta" &&
        onReasoning &&
        !event.checkpoint &&
        !event.data.fusion &&
        event.data.deltaContent
      ) {
        blockReplay();
        onReasoning(event.data.deltaContent);
      } else if (event.type === "assistant.usage" && onUsage) {
        const {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTtftMs,
          requestBodyBytes,
          transport,
          websocketFallbackAfterMs,
          websocketFallbackStartedThisCall,
          finishReason,
        } = event.data;
        onUsage({
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          ...(native &&
          Number.isFinite(outputTtftMs) &&
          outputTtftMs >= 0 &&
          outputTtftMs <= 120_000
            ? { outputTtftMs: Math.round(outputTtftMs) }
            : {}),
          ...(native &&
          Number.isSafeInteger(requestBodyBytes) &&
          requestBodyBytes >= 0 &&
          requestBodyBytes <= 32 * 1024 * 1024
            ? { requestBodyBytes }
            : {}),
          ...(native && (transport === "http" || transport === "websocket") ? { transport } : {}),
          ...(native && typeof websocketFallbackStartedThisCall === "boolean"
            ? { websocketFallbackStartedThisCall }
            : {}),
          ...(native &&
          websocketFallbackStartedThisCall === true &&
          Number.isFinite(websocketFallbackAfterMs) &&
          websocketFallbackAfterMs >= 0 &&
          websocketFallbackAfterMs <= 120_000
            ? { websocketFallbackAfterMs: Math.round(websocketFallbackAfterMs) }
            : {}),
          ...(native && finishReason === "length" ? { outputLimit: true } : {}),
        });
      }
    } catch (error) {
      deliveryError = { error };
      stop();
    }
  });
  const cancellation = addAbortListener(signal, stop);
  const relayFailure =
    sparkyRelayStopped && addAbortListener(sparkyRelayStopped, stopForRelayFailure);
  // Native turns wait for the provider, cancellation, or a transport failure.
  if (!commitFirstMessage) {
    onSdkSend?.();
  }
  if (continueSavedTurn) {
    onContinuation?.();
  }
  const sending = continueSavedTurn
    ? session.rpc
        .sendMessages({
          messages: [],
          clientTurnId,
          wait: true,
        })
        .then(() => {
          if (continuationError) {
            throw continuationError;
          }
          return continuationMessage;
        })
    : session.sendAndWait(
        {
          prompt: modelPrompt,
          ...(visiblePrompt !== undefined && { displayPrompt: visiblePrompt }),
          ...(clientTurnId !== undefined && { clientTurnId }),
          ...(attachments && { attachments }),
        },
        native ? Infinity : (timeoutMs ?? Infinity),
      );
  const completion = sending.then(
    (message) => ({ ok: true, message }),
    (error) => ({ ok: false, error }),
  );
  let outcome = await (disconnected
    ? Promise.race([completion, disconnected.promise])
    : completion);
  if (outcome.ok && steeringIdle && !signal.aborted && !stoppedByMember) {
    const stopWaiting = addAbortListener(signal, () => steeringIdle.resolve());
    try {
      const failure = await (disconnected
        ? Promise.race([steeringIdle.promise, disconnected.promise])
        : steeringIdle.promise);
      if (failure) {
        outcome = failure;
      }
    } finally {
      stopWaiting[Symbol.dispose]();
    }
  }
  unbindSteering?.();
  relayFailure?.[Symbol.dispose]();
  const stopped = await abort;
  cancellation[Symbol.dispose]();
  unsubscribe();
  if (stopped?.ok === false) {
    throw stopped.error;
  }
  if (deliveryError) {
    throw native
      ? new NativeCopilotRequestFailure("stream_error", null, false, deliveryError.error)
      : deliveryError.error;
  }
  signal.throwIfAborted();
  if (stoppedByMember) {
    const replyEvent = firstCommittedReplyEvent ?? finalReplyEvent;
    if (
      finishWithCurrentHistory &&
      replyEvent &&
      replyEvent.data.originatingMessageId === undefined
    ) {
      onContinuationReply?.(replyEvent.id);
    }
    onSteeringStopped?.();
    const partial = unsavedText.trimEnd();
    if (partial) {
      await session.rpc.history
        .importConversation({
          events: [
            { type: "assistant.message", data: { messageId: randomUUID(), content: partial } },
          ],
        })
        .catch(() => {
          process.stderr.write("The stopped reply text could not be added to the SDK journal.\n");
        });
    }
    const saved = finalReplyText ?? committedReplyText ?? "";
    return partial ? joinCopilotAssistantText(saved, partial) : saved;
  }
  const continuationWithoutAnswer = () => {
    const toolCutoff = wasSparkyToolCutoff?.();
    if (
      contentFiltered ||
      untrackedWork ||
      (!toolCutoff && (committedReplyText?.trim() || finalReplyText?.trim()))
    ) {
      return;
    }
    if (
      startedTools.size > 0 &&
      [...startedTools].every((id) => finishedTools.has(id)) &&
      [...requestedTools].every((id) => startedTools.has(id) && finishedTools.has(id))
    ) {
      return "settled-tools";
    }
    if (
      !startedTools.size &&
      !requestedTools.size &&
      (toolCutoff || (!sawText && !lastReplyText))
    ) {
      return "unanswered";
    }
  };
  if (!outcome.ok) {
    const failure =
      native && !(outcome.error instanceof NativeCopilotRequestFailure)
        ? nativeRequestFailure(outcome.error, replaySafe)
        : outcome.error;
    if (
      committedReplyEvent &&
      committedReplyText &&
      !finalReplyText &&
      !contentFiltered &&
      !wasSparkyToolCutoff?.() &&
      failure instanceof NativeCopilotRequestFailure &&
      !["auth", "policy_block", "disk_full"].includes(failure.reason) &&
      failure.cause?.name !== "AbortError"
    ) {
      stop();
      const cleanup = await abort;
      if (!cleanup.ok) {
        throw cleanup.error;
      }
      signal.throwIfAborted();
      onAnswerWorkFailed?.(failure.reason, committedReplyEvent.id);
      assistantStream = createCopilotAssistantStream();
      outcome = { ok: true, message: committedReplyEvent };
    } else {
      if (recoverSparkyTurn && failure instanceof NativeCopilotRequestFailure) {
        const invalidRequest =
          ((failure.reason === "http_error" && failure.status === 400) ||
            (failure.reason === "sdk_error" && failure.status === null)) &&
          failure.cause?.data?.providerErrorCode === "invalid_request_error";
        const serverFailure = sparkyServerFailure(failure);
        if (
          !["timeout", "stall", "stream_disconnected"].includes(failure.reason) &&
          !invalidRequest &&
          !serverFailure
        ) {
          failure.sparkyContinuationBlocked = "failure_ineligible";
        } else if (relayInterruptedTool) {
          failure.sparkyContinuationBlocked = "tool_interrupted";
        } else if (assistantStream?.finish()?.trim()) {
          failure.sparkyContinuationBlocked = "answer_visible";
        } else {
          const continuation = continuationWithoutAnswer();
          if (
            continuation &&
            ((!invalidRequest && !serverFailure) || continuation === "settled-tools")
          ) {
            failure.journalContinuation = continuation;
          } else {
            failure.sparkyContinuationBlocked = "journal_not_recoverable";
          }
        }
      }
      throw failure;
    }
  }
  const tail = assistantStream?.finish();
  if (tail) {
    onDelta?.(tail);
  }
  const text =
    native && (sawFinalMessage || startedTools.size > 0)
      ? (finalReplyText ?? committedReplyText)
      : (lastReplyText ?? outcome.message?.data.content);
  if (text === undefined || (native && (!text.trim() || wasSparkyToolCutoff?.()))) {
    const error = new Error("Copilot did not return an assistant response.");
    if (!native) {
      throw error;
    }
    // Continue from the journal after settled tools or a wholly unanswered turn.
    // Inference retries can make replay unsafe even when no tool ever ran.
    throw new NativeCopilotRequestFailure(
      "no_response",
      null,
      replayEmptySparkyResponse ? noResponseReplaySafe : replaySafe,
      error,
      undefined,
      wasSparkyToolCutoff?.() || !tail?.trim() || startedTools.size
        ? continuationWithoutAnswer()
        : undefined,
    );
  }
  if (finishWithCurrentHistory) {
    const reply = outcome.message;
    const anchor = firstCommittedReplyEvent ?? finalReplyEvent;
    if (
      typeof reply?.id !== "string" ||
      reply.data.originatingMessageId !== undefined ||
      reply !== (finalReplyEvent ?? committedReplyEvent) ||
      typeof anchor?.id !== "string" ||
      anchor.data.originatingMessageId !== undefined
    ) {
      throw new Error("The SDK continuation did not return a bound journal event.");
    }
    onContinuationReply?.(anchor.id);
  }
  return text;
}

export async function runCopilotTurn({ directory, model, baseUrl, tools = [], ...turn }) {
  turn.signal.throwIfAborted();
  return withDisposableCopilotSession({ directory, model, baseUrl, tools }, (session) =>
    sendTurn(session, turn),
  );
}

function nativeGithubCredentialToken(github) {
  const pattern =
    github?.kind === "member-oauth"
      ? /^gh[ou]_[A-Za-z0-9]+$/u
      : github?.kind === "delegated-copilot"
        ? /^github_pat_[A-Za-z0-9_]+$/u
        : null;
  const token = github?.token;
  return pattern && typeof token === "string" && token.length <= 512 && pattern.test(token)
    ? token
    : undefined;
}

export function createToolResultBudget() {
  const shortReceiptBytes = 1024;
  const replyReserveTokens = 4096;
  const actors = new Map();
  return {
    observe({ type, data, checkpoint, agentId }) {
      if (checkpoint) {
        return;
      }
      if (type === "tool.execution_complete") {
        actors.get(agentId)?.batch?.delete(data.toolCallId);
        return;
      }
      if (type !== "session.usage_info" && type !== "assistant.message") {
        return;
      }
      if (type === "assistant.message" && !data.toolRequests?.length) {
        return;
      }
      let actor = actors.get(agentId);
      if (!actor) {
        actor = {};
        actors.set(agentId, actor);
      }
      if (type === "session.usage_info") {
        // The pinned SDK blocks at 95% of its prompt allowance by default.
        actor.batchBytes =
          Number.isFinite(data.tokenLimit) &&
          data.tokenLimit > 0 &&
          Number.isFinite(data.currentTokens) &&
          data.currentTokens >= 0
            ? Math.max(
                0,
                Math.floor(data.tokenLimit * 0.95 - data.currentTokens - replyReserveTokens),
              ) * 3
            : undefined;
      } else {
        actor.batch = new Set(data.toolRequests.map(({ toolCallId }) => toolCallId));
        actor.remaining = actor.batchBytes;
      }
    },
    limit({ agentId, toolCallId, toolResult }) {
      const { textResultForLlm } = toolResult;
      const actor = actors.get(agentId);
      if (!actor?.batch?.has(toolCallId) || actor.remaining === undefined) {
        return;
      }
      const limit = Math.floor(actor.remaining / actor.batch.size);
      actor.batch.delete(toolCallId);
      if (typeof textResultForLlm !== "string") {
        return;
      }
      const size = Buffer.byteLength(textResultForLlm);
      if (size <= Math.max(shortReceiptBytes, limit)) {
        actor.remaining = Math.max(0, actor.remaining - size);
        return;
      }
      const notice = (omitted) =>
        `[Tool output shortened: ${omitted} bytes omitted. Request a smaller read. Do not repeat writes.]`;
      const bytes = Buffer.from(textResultForLlm);
      let end = Math.max(0, limit - Buffer.byteLength(`\n\n${notice(size)}`));
      // Do not split a UTF-8 character at the end of the preview.
      while ((bytes[end] & 0xc0) === 0x80) {
        end--;
      }
      const text = end
        ? `${bytes.toString("utf8", 0, end)}\n\n${notice(size - end)}`
        : notice(size);
      actor.remaining = Math.max(0, actor.remaining - Buffer.byteLength(text));
      return {
        ...toolResult,
        textResultForLlm: text,
      };
    },
  };
}

async function warmCopilotInferenceCatalog(session) {
  try {
    // The pinned SDK's public model list does not fill the catalog used by inference.
    await session.internalRpc?.model?.describeClientCatalog?.({});
  } catch {
    process.stderr.write("Copilot inference catalog warm-up failed; Send can still load it.\n");
  }
}

function nativeClient(directory, telemetry, mode, journalDirectory) {
  return new CopilotClient({
    mode: mode ?? "coding-agent",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: journalDirectory ?? directory }),
    github: { useLoggedInUser: false },
    ...(telemetry && { observability: { telemetry } }),
  });
}

export function prepareNativeCopilotRuntime(directory, telemetry) {
  const client = nativeClient(directory, telemetry);
  const startedAt = performance.now();
  const readiness = client.start().then(
    () => ({ ready: true, elapsed: performance.now() - startedAt }),
    (error) => ({ ready: false, error }),
  );
  let stopping;
  return {
    client,
    async wait() {
      const result = await readiness;
      if (!result.ready) {
        throw result.error;
      }
      return result.elapsed;
    },
    stop() {
      return (stopping ??= client.stop());
    },
  };
}

export async function createNativeCopilotSession({
  directory,
  sessionId,
  model: initialModel,
  github,
  alternateGithub,
  sparky,
  signal: sessionSignal,
  runtime,
  prepareSdk,
  githubSearchStartup,
  onGithubSearchStartupFailure,
  retainedState,
  historyOnly,
  historyCompaction,
  onOpenTiming,
}) {
  sessionSignal.throwIfAborted();
  const token = nativeGithubCredentialToken(github);
  const alternateToken = nativeGithubCredentialToken(alternateGithub);
  let inferenceToken = token;
  if (
    (historyCompaction === true && !historyOnly) ||
    (historyOnly
      ? !retainedState?.journal ||
        Number(Boolean(github)) + Number(Boolean(sparky)) !== Number(Boolean(historyCompaction)) ||
        prepareSdk
      : !github && !sparky) ||
    (github && !token) ||
    (alternateGithub && (!prepareSdk || !token || !alternateToken || token === alternateToken))
  ) {
    throw new Error("Native Copilot requires the credential for its admitted GitHub account.");
  }
  const dualProvider = Boolean(
    prepareSdk && github && sparky && !initialModel.startsWith("sparky/"),
  );
  if (
    sparky &&
    (typeof sparky.baseUrl !== "string" ||
      typeof sparky.model !== "string" ||
      !/^[A-Za-z0-9._-]{1,128}$/u.test(sparky.model) ||
      typeof sparky.key !== "string" ||
      !sparky.key ||
      (!dualProvider && initialModel !== `sparky/${sparky.model}`))
  ) {
    throw new Error("Native Copilot requires an admitted Sparky provider and model.");
  }
  const allowCopilotInference = Boolean(github) && (!sparky || dualProvider);
  let toolResultBudget;
  async function installInferenceToken(session, nextToken) {
    const installed = await session.rpc.gitHubAuth.setCredentials({
      credentials: { type: "token", host: "https://github.com", token: nextToken },
    });
    if (!installed.success) {
      throw new Error("The SDK could not install the admitted Copilot credential.");
    }
  }
  const availableTools = allowCopilotInference
    ? [...nativeAssistantToolFilter, `builtin:${nativeImageTool}`]
    : nativeAssistantToolFilter;
  const client =
    runtime?.client ??
    nativeClient(
      directory,
      undefined,
      historyOnly ? "empty" : "coding-agent",
      historyOnly ? retainedState.directory : undefined,
    );
  let stopping;
  let browser;
  let browserOutput;
  let browserPreparation;
  const prepareBrowser = async () => {
    const started = performance.now();
    try {
      if (typeof session.rpc?.mcp?.startServer !== "function") {
        throw new Error("The Copilot SDK does not expose mcp.startServer.");
      }
      await session.rpc.mcp.startServer({ serverName: nativeBrowserServer });
    } catch (error) {
      return { error, durationMs: Math.round(performance.now() - started) };
    }
  };
  const stop = () =>
    (stopping ??= (async () => {
      try {
        await (runtime ? runtime.stop() : client.stop());
      } finally {
        try {
          await alternatePreparation;
        } finally {
          try {
            await browser?.close();
          } finally {
            if (browserOutput) {
              await rm(browserOutput, { recursive: true, force: true });
            }
          }
        }
      }
    })());
  let session;
  let publishGeneratedImages;
  let finishOnly = false;
  const finishToolNames = new Set();
  function preToolDecision(toolName, toolArgs) {
    if (
      finishOnly &&
      (!finishToolNames.has(toolName) ||
        (toolName === "sessions_send" &&
          (toolArgs?.sessionKey !== "main" ||
            toolArgs?.contextId !== undefined ||
            toolArgs?.topicIds !== undefined)))
    ) {
      return {
        permissionDecision: "deny",
        permissionDecisionReason:
          toolName === "sessions_send" && toolArgs?.contextId !== undefined
            ? "Use topicIds for topic posts outside reply recovery."
            : "This action is not available during reply recovery.",
      };
    }
    if (toolName === nativeImageTool && !publishGeneratedImages) {
      return {
        permissionDecision: "deny",
        permissionDecisionReason: "Image attachments are unavailable in this turn.",
      };
    }
  }

  let runtimeStartMs = 0;
  let runtimeWaitMs = 0;
  let alternatePreparation;
  let alternateStartedAt;
  async function prepareAlternateAccount(started) {
    let temporaryDirectory;
    let alternateSession;
    let failure;
    let phase = "session";
    try {
      temporaryDirectory = await mkdtemp(join(tmpdir(), "copilot-warm-account-"));
      sessionSignal.throwIfAborted();
      // The SDK shares these caches by credential. A tool-free session can prime them
      // without changing the primary session's identity or touching its journal.
      alternateSession = await client.createSession({
        workingDirectory: directory,
        configDirectory: temporaryDirectory,
        enableConfigDiscovery: false,
        github: {
          token: alternateToken,
          capi: { enabled: true, enableWebSocketResponses: false },
          telemetryEnabled: false,
        },
        mcp: { disabledServers: [nativeGithubServer] },
        state: { enableCrossSessionStore: false, skipEmbeddingRetrieval: true },
        tools: { availableTools: [] },
      });
      phase = "catalog";
      await alternateSession.rpc.model.list();
      await warmCopilotInferenceCatalog(alternateSession);
    } catch {
      failure = phase;
    } finally {
      try {
        await alternateSession?.disconnect();
      } catch {
        failure ??= "cleanup";
      }
      if (temporaryDirectory) {
        try {
          await rm(temporaryDirectory, { recursive: true, force: true });
        } catch {
          failure ??= "cleanup";
        }
      }
    }
    return {
      alternateAccountMs: Math.round(performance.now() - started),
      ...(failure && { alternateAccountFailure: failure }),
    };
  }
  async function readAlternateTiming() {
    if (!alternatePreparation) {
      return;
    }
    // Do not make the primary worker wait for a slow optional account. The
    // alternate task still owns its isolated session until it settles.
    const deadline = AbortSignal.timeout(nativeAlternateWarmGraceMs);
    let timeoutListener;
    try {
      return await Promise.race([
        alternatePreparation,
        new Promise((resolve) => {
          timeoutListener = addAbortListener(deadline, () =>
            resolve({
              alternateAccountMs: Math.round(performance.now() - alternateStartedAt),
              alternateAccountFailure: "timeout",
            }),
          );
        }),
      ]);
    } finally {
      timeoutListener?.[Symbol.dispose]();
    }
  }
  const journalProvider = {
    name: "grogu-journal",
    type: "openai",
    wireApi: "completions",
    baseUrl: "http://127.0.0.1:1/v1",
    async bearerTokenProvider() {
      throw new Error("The SDK journal editor does not run inference.");
    },
  };
  const sparkyProvider = sparky && {
    name: "sparky",
    type: "openai",
    wireApi: "completions",
    baseUrl: sparky.baseUrl,
    async bearerTokenProvider({ providerName, sessionId: requestingSession }) {
      sessionSignal.throwIfAborted();
      if (providerName !== "sparky" || requestingSession !== sessionId) {
        throw new Error("Sparky credential request is outside this session.");
      }
      return sparky.key;
    },
  };
  const sparkyLimits = {
    maxContextWindowTokens: sparkyContextWindow,
    maxPromptTokens: sparkyContextWindow - sparkyMaxOutputTokens,
  };
  const sparkyModels = sparky && [
    {
      id: sparky.model,
      provider: "sparky",
      ...sparkyLimits,
      maxOutputTokens: sparkyMaxOutputTokens,
    },
    ...(!historyOnly && retainedState?.journal
      ? [
          {
            id: sparkyAutomationSummaryModel,
            provider: "sparky",
            modelId: sparky.model,
            ...sparkyLimits,
            maxOutputTokens: sparkyMaxOutputTokens,
          },
        ]
      : []),
  ];
  try {
    if (runtime) {
      const waitStarted = performance.now();
      runtimeStartMs = await runtime.wait();
      runtimeWaitMs = performance.now() - waitStarted;
      sessionSignal.throwIfAborted();
    }
    if (!historyOnly) {
      browserOutput = await mkdtemp(join(tmpdir(), "alcove-playwright-"));
      browser = await openBrowserEndpoint(nativeBrowserServerConfig(directory, browserOutput));
    }
    const config = historyOnly
      ? {
          workingDirectory: directory,
          configDirectory: retainedState.directory,
          enableConfigDiscovery: false,
          model: historyCompaction ? initialModel : "grogu-journal",
          github: {
            ...(allowCopilotInference && { token }),
            capi: allowCopilotInference
              ? { enabled: true, enableWebSocketResponses: false }
              : { enabled: false },
            telemetryEnabled: false,
          },
          inference: {
            ...(!allowCopilotInference && {
              defaultProvider: sparkyProvider ? "sparky" : journalProvider.name,
            }),
            providers: sparkyProvider ? [journalProvider, sparkyProvider] : [journalProvider],
            ...(sparkyModels && { models: sparkyModels }),
          },
          state: { enableCrossSessionStore: false, skipEmbeddingRetrieval: true },
          tools: { availableTools: [] },
        }
      : {
          workingDirectory: directory,
          model: initialModel,
          systemMessage,
          enableConfigDiscovery: false,
          mcp: { servers: { [nativeBrowserServer]: browser.config } },
          ...(retainedState && {
            configDirectory: retainedState.directory,
          }),
          github: {
            ...(github && { token, mcp: { additionalToolsets: [nativeGithubSearchToolset] } }),
            capi: allowCopilotInference
              ? { enabled: true, enableWebSocketResponses: false }
              : { enabled: false },
            telemetryEnabled: false,
          },
          inference: {
            enableCitations: true,
            ...((sparky || retainedState?.journal) && {
              providers: [
                ...(retainedState?.journal ? [journalProvider] : []),
                ...(sparkyProvider ? [sparkyProvider] : []),
              ],
              ...(sparkyModels && { models: sparkyModels }),
            }),
          },
          state: {
            enableCrossSessionStore: false,
            ...(retainedState && {
              skipEmbeddingRetrieval: true,
              embeddingCacheStorage: "in-memory",
            }),
          },
          events: { streaming: true },
          tools: {
            availableTools,
            excludedTools: ["semantic_code_search"],
            // Host tools are explicit; plugin tools use load_plugin rather than SDK tool search.
            search: { enabled: false },
            ...(allowCopilotInference && { imageGeneration: { enabled: true, saveToDisk: false } }),
          },
          hooks: {
            onPreToolUse({ toolName, toolArgs }) {
              return preToolDecision(toolName, toolArgs);
            },
            async onPreMcpToolCall({ serverName, toolCallId }) {
              if (serverName === nativeBrowserServer && toolCallId) {
                await browser?.admitToolCall(toolCallId);
              }
            },
            onPostToolUse(input) {
              const { toolName, toolResult } = input;
              const modifiedResult = toolResultBudget?.limit(input);
              if (
                toolName === nativeImageTool &&
                toolResult.resultType === "success" &&
                publishGeneratedImages
              ) {
                const guidance = publishGeneratedImages(toolResult);
                return modifiedResult
                  ? Promise.resolve(guidance).then((value) => ({ ...value, modifiedResult }))
                  : guidance;
              }
              const guidance =
                toolName === "web_fetch"
                  ? nativeFetchGuidance(toolResult.textResultForLlm)
                  : undefined;
              if (modifiedResult) {
                return { ...guidance, modifiedResult };
              }
              return guidance;
            },
            onPostToolUseFailure({ toolName, toolArgs, error }) {
              if (toolName === "view" && nativeViewPathUnavailable(error)) {
                return {
                  additionalContext:
                    'View could not open that path. Use view with path "." to list the workspace. For a saved file, use the exact relative path returned by the file tool\'s open_workspace_file action.',
                };
              }
              // The SDK clears malformed JSON before this hook. An empty object cannot
              // name a valid Research action, whether it was cleared or sent empty.
              if (
                toolName === "research_topics" &&
                toolArgs &&
                typeof toolArgs === "object" &&
                !Array.isArray(toolArgs) &&
                Object.keys(toolArgs).length === 0
              ) {
                return {
                  additionalContext:
                    "Retry the intended Research action with complete arguments before finishing.",
                };
              }
              // Private-address refusals are a Gateway policy, not a page the browser can read.
              if (toolName === "web_fetch" && !String(error).includes("WebFetchBlockedUrlError")) {
                return nativeFetchGuidance(error) ?? nativeFetchFailedGuidance();
              }
            },
          },
          permissions: {
            onRequest: (request) =>
              request.managedApprovalRequired
                ? { kind: "denied-by-rules" }
                : { kind: "approve-once" },
          },
        };
    const sessionConfig =
      historyOnly || githubSearchStartup === "disabled"
        ? { ...config, mcp: { ...config.mcp, disabledServers: [nativeGithubServer] } }
        : config;
    const sessionStarted = performance.now();
    if (alternateToken && allowCopilotInference) {
      alternateStartedAt = sessionStarted;
      alternatePreparation = prepareAlternateAccount(alternateStartedAt);
    }
    session = retainedState?.resume
      ? await client.resumeSession(sessionId, {
          ...sessionConfig,
          inference: {
            ...config.inference,
            // Omission preserves the previous BYOK default, which is invalid with CAPI.
            defaultProvider:
              sparky && !dualProvider
                ? "sparky"
                : historyOnly && !allowCopilotInference
                  ? journalProvider.name
                  : null,
          },
          continuePendingWork: false,
          allowTranscriptRecovery: false,
        })
      : await client.createSession({ ...sessionConfig, sessionId });
    sessionSignal.throwIfAborted();
    if (browser) {
      // Start only browser discovery here. The SDK's all-server preparation can
      // wait on GitHub and is owned by the account preparation path below.
      browserPreparation = prepareBrowser();
    }
    const openTiming = {
      runtimeStartMs,
      runtimeWaitMs,
      sessionMs: Math.round(performance.now() - sessionStarted),
    };
    if (githubSearchStartup === "bounded") {
      // Start after journal admission, but before Send can wait for GitHub MCP.
      const started = performance.now();
      const deadline = AbortSignal.timeout(nativeGithubSearchStartupLimitMs);
      const checkSignal = AbortSignal.any([sessionSignal, deadline]);
      let phase = "github-catalog";
      let abortCheck;
      try {
        await Promise.race([
          session.rpc.mcp.list().then(() => {
            checkSignal.throwIfAborted();
            phase = "github-tools";
            return session.rpc.tools.initializeAndValidate();
          }),
          new Promise((_, reject) => {
            abortCheck = addAbortListener(checkSignal, () => reject(checkSignal.reason));
          }),
        ]);
      } catch (error) {
        sessionSignal.throwIfAborted();
        if (deadline.aborted) {
          onGithubSearchStartupFailure({
            phase,
            elapsedMs: Math.round(performance.now() - started),
          });
        } else {
          onGithubSearchStartupFailure();
        }
        throw error;
      } finally {
        abortCheck?.[Symbol.dispose]();
      }
    }
    let preparationTiming;
    if (prepareSdk) {
      const cancelPreparation = addAbortListener(sessionSignal, () => {
        // Retiring an unclaimed open also settles its pending SDK RPC.
        void stop().catch(() => undefined);
      });
      try {
        const preparePhase = async (phase, run) => {
          const started = performance.now();
          try {
            await run();
            sessionSignal.throwIfAborted();
            return Math.round(performance.now() - started);
          } catch (error) {
            sessionSignal.throwIfAborted();
            throw new NativeCopilotPreparationFailure(phase, error);
          }
        };
        const modelCatalog = preparePhase("model-catalog", async () => {
          const { list } = await session.rpc.model.list();
          if (
            !list.some((model) => model?.id === initialModel) ||
            (dualProvider && !list.some((model) => model?.id === `sparky/${sparky.model}`))
          ) {
            throw new Error("The admitted model is not in the session catalog.");
          }
          if (allowCopilotInference) {
            void warmCopilotInferenceCatalog(session);
          }
        });
        const prepareTools = async () => {
          // SDK auth must finish before readiness; see "a warm-claimed ... chat Send does no SDK preparation".
          const reopened = retainedState?.resume;
          let policyBlocked = false;
          const prepareMcp = () =>
            preparePhase("github-catalog", async () => {
              const { servers, host } = await session.rpc.mcp.list();
              policyBlocked =
                host?.mcp3pEnabled === false && host.filteredServers?.includes(nativeGithubServer);
              if (
                reopened &&
                !policyBlocked &&
                !servers.some(
                  ({ name, status }) => name === nativeGithubServer && status === "connected",
                )
              ) {
                throw new Error("The reopened session's GitHub MCP server is not connected.");
              }
            });
          const validateTools = () =>
            preparePhase("github-tools", () => session.rpc.tools.initializeAndValidate());
          // Keep both barriers before readiness; reopened warm-up can run them together.
          const [githubMcpMs, githubToolsMs] = reopened
            ? await Promise.all([prepareMcp(), validateTools()])
            : [await prepareMcp(), await validateTools()];
          if (reopened && !policyBlocked) {
            await preparePhase("github-tools", async () => {
              const { tools } = await session.rpc.tools.getCurrentMetadata();
              if (
                !tools?.some(
                  ({ mcpServerName, mcpToolName, deferLoading }) =>
                    mcpServerName === nativeGithubServer &&
                    mcpToolName === nativeGithubSearchToolset &&
                    !deferLoading,
                )
              ) {
                throw new Error("The reopened session does not have eager GitHub web_search.");
              }
            });
          }
          return { githubMcpMs, githubToolsMs };
        };
        const [modelCatalogMs, toolTimings] = await Promise.all([
          modelCatalog,
          github && !historyOnly ? prepareTools() : undefined,
        ]);
        const alternateTiming = await readAlternateTiming();
        sessionSignal.throwIfAborted();
        preparationTiming = { modelCatalogMs, ...toolTimings, ...alternateTiming };
      } finally {
        cancelPreparation[Symbol.dispose]();
      }
    }
    onOpenTiming?.({ ...openTiming, ...preparationTiming });
  } catch (error) {
    await stop();
    if (
      prepareSdk &&
      !sessionSignal.aborted &&
      !(error instanceof NativeCopilotPreparationFailure)
    ) {
      throw new NativeCopilotPreparationFailure("session", error);
    }
    throw error;
  }
  const lifetime = new AbortController();
  let closing;
  let active = false;
  let completed = false;
  let selectedModel;
  let automationCompaction = false;
  const close = () => {
    closing ??= (async () => {
      cancellation[Symbol.dispose]();
      lifetime.abort();
      await stop();
    })();
    return closing;
  };
  const cancellation = addAbortListener(sessionSignal, () => {
    // The process owner awaits close and reports settlement errors.
    void close().catch(() => undefined);
  });
  let seatsAttached = false;
  let seatsConfigured = false;
  const installedSkills = new Map();
  const seatsConnector = { name: "seats-aero", config: travelConnectors.mcpServers["seats-aero"] };
  async function clearSeatsTools() {
    if (!seatsAttached) {
      return;
    }
    const { success } = await session.rpc.options.update({
      tools: { availableTools },
    });
    if (!success) {
      throw new Error("The SDK could not remove the Seats.aero tools.");
    }
    await session.rpc.mcp.stopServer({ serverName: seatsConnector.name });
    seatsAttached = false;
  }
  async function attachSeats(openSeats, signal, timing) {
    const config = await openSeats();
    signal.throwIfAborted();
    const { name: serverName } = seatsConnector;
    const connectStarted = performance.now();
    try {
      await session.rpc.mcp.startServer({
        serverName,
        // The SDK retains the server configuration after a stop.
        ...(!seatsConfigured && { config: { ...seatsConnector.config, ...config } }),
      });
      seatsConfigured = true;
      seatsAttached = true;
    } finally {
      timing.connectMs = Math.round(performance.now() - connectStarted);
    }
    signal.throwIfAborted();
    const listStarted = performance.now();
    const connectedTools = [...availableTools];
    try {
      const { tools } = await session.rpc.mcp.listTools({ serverName });
      for (const { name } of tools) {
        if (/^[A-Za-z0-9_.:-]{1,128}$/u.test(name)) {
          connectedTools.push(`mcp:${serverName}-${name}`);
        }
      }
      timing.toolCount = connectedTools.length - availableTools.length;
      if (!timing.toolCount) {
        throw new Error("Seats.aero returned no tools.");
      }
    } finally {
      timing.listMs = Math.round(performance.now() - listStarted);
    }
    signal.throwIfAborted();
    const { success } = await session.rpc.options.update({
      tools: { availableTools: connectedTools },
    });
    if (!success) {
      throw new Error("The SDK could not apply the Seats.aero tool filter.");
    }
  }
  const connectorHandlers = new Map([
    [
      "seats-aero",
      {
        admitted: (open) => typeof open === "function",
        attach: attachSeats,
        clear: clearSeatsTools,
        label: "Seats.aero",
      },
    ],
  ]);
  return {
    ...(historyOnly && {
      async importMessage(event) {
        sessionSignal.throwIfAborted();
        return await session.rpc.history.importConversation({ events: [event] });
      },
      async truncateHistory(eventId) {
        sessionSignal.throwIfAborted();
        return await session.rpc.history.truncate({ eventId });
      },
      async forkHistory(eventId) {
        sessionSignal.throwIfAborted();
        const fork = await client.rpc.sessions.fork({ sessionId, toEventId: eventId });
        if (fork.sessionId === sessionId) {
          throw new Error("The SDK did not create a new session.");
        }
        await client.rpc.sessions.save({ sessionId: fork.sessionId });
        return fork.sessionId;
      },
    }),
    ...(historyCompaction && {
      async compactHistory() {
        sessionSignal.throwIfAborted();
        const result = await session.rpc.history.compact({ trigger: "manual" });
        if (!result.success || result.messagesRemoved < 1 || !result.summaryContent?.trim()) {
          throw new Error("The SDK did not compact imported chat history.");
        }
      },
    }),
    ...(retainedState?.journal && {
      async flushJournal() {
        sessionSignal.throwIfAborted();
        if (active || closing) {
          throw new Error("Native Copilot still holds journal writes.");
        }
        await session.disconnect();
      },
    }),
    async send({
      model,
      compactAutomation,
      reasoningEffort,
      reasoningSummary,
      streamReasoning,
      contextSize,
      contextTier,
      onToolExposure,
      onBrowserPreparationFailure,
      onBeforeFailureClose,
      onRecoverSettledTurn,
      openSeats,
      loadedPlugins = [],
      onPluginLoad,
      preloadSkill,
      onGeneratedImages,
      onSdkCompactionEvent,
      onFirstMessage,
      onFirstMessageSave,
      onSetupTiming,
      github: turnGithub,
      tools = [],
      ...turn
    }) {
      if (historyOnly) {
        throw new Error("The SDK journal editor does not send prompts.");
      }
      if (onFirstMessage && !retainedState?.journal) {
        throw new Error("Native first-message admission requires a journal.");
      }
      const currentTurn = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, turn.signal, currentTurn.signal]);
      signal.throwIfAborted();
      if (active || finishOnly) {
        throw new Error("Copilot already has an active turn.");
      }
      active = true;
      toolResultBudget = createToolResultBudget();
      browser?.setTurnSignal(signal);
      const finishBrowserCall = (event) => {
        if (!event.checkpoint && event.type === "tool.execution_complete") {
          return browser?.finishToolCall(event.data.toolCallId);
        }
      };
      const sparkyTurn = (model ?? initialModel).startsWith("sparky/");
      publishGeneratedImages =
        !sparkyTurn && onGeneratedImages
          ? (result) => onGeneratedImages(result, signal)
          : undefined;
      const setup = Promise.withResolvers();
      const setupTimer = setTimeout(() => {
        setup.reject(
          new NativeCopilotRequestFailure(
            "timeout",
            null,
            false,
            new Error("Native Copilot turn setup stopped responding."),
            30_000,
          ),
        );
      }, 30_000);
      const setupCancellation = addAbortListener(signal, () => setup.reject(signal.reason));
      let exposureBudget = 8;
      let firstResponseObserved = false;
      let exposureOpen = true;
      const replyToolStarts = new Set();
      const hasAttribution = typeof session.rpc?.metadata?.getContextAttribution === "function";
      const boundTools = [];
      const availableSkills = new Map(
        [...pluginSkills].filter(
          ([, { plugin }]) =>
            !plugin.hostTools || tools.some((tool) => plugin.hostTools.has(tool.name)),
        ),
      );
      const pluginCatalog = formatPluginCatalog([...availableSkills]);
      const scopedPluginCatalog = formatPluginCatalog(
        [...availableSkills].filter(([, { plugin }]) => plugin.turnCatalogOnly),
      );
      const snapshot = (phase, readMetadata = true) => {
        const firstResponse = phase === "first-response";
        if (
          !onToolExposure ||
          typeof session.rpc?.tools?.getCurrentMetadata !== "function" ||
          signal.aborted ||
          (!firstResponse && exposureBudget-- <= 1)
        ) {
          return;
        }
        const record = onToolExposure(
          phase,
          firstResponse && hasAttribution
            ? { ...nativePromptInputBytes, pluginCatalog: Buffer.byteLength(pluginCatalog) }
            : undefined,
        );
        if (!readMetadata) {
          return;
        }
        let metadata = null;
        let attribution = null;
        const publish = () => {
          if (exposureOpen && !signal.aborted) {
            record(metadata, attribution);
          }
        };
        const reads = [
          (async () => {
            const catalog = await session.rpc.tools?.getCurrentMetadata?.();
            metadata = catalog?.tools ?? null;
            publish();
          })(),
        ];
        if (firstResponse && hasAttribution) {
          reads.push(
            Promise.resolve().then(async () => {
              const context = await session.rpc.metadata?.getContextAttribution?.();
              attribution = context?.contextAttribution ?? null;
              publish();
            }),
          );
        }
        void Promise.allSettled(reads);
      };
      const finishExposure = () => {
        if (exposureOpen && !firstResponseObserved && hasAttribution) {
          snapshot("first-response", false);
        }
        exposureOpen = false;
      };
      const unsubscribeCompaction =
        onSdkCompactionEvent &&
        session.on((event) => {
          if (
            !event.checkpoint &&
            !event.agentId &&
            (event.type === "session.compaction_start" ||
              event.type === "session.compaction_complete")
          ) {
            onSdkCompactionEvent(event);
          }
        });
      try {
        if (browser) {
          const failure = await Promise.race([
            setup.promise,
            (browserPreparation ??= prepareBrowser()),
          ]);
          if (failure) {
            browserPreparation = undefined;
            onBrowserPreparationFailure?.(
              failure,
              browser.config.headers.authorization.slice("Bearer ".length),
            );
          }
        }
        const promptContext = [
          ...(scopedPluginCatalog ? [`## Additional plugins\n${scopedPluginCatalog}`] : []),
          ...(turn.promptContext ? [turn.promptContext] : []),
        ];
        if (Boolean(compactAutomation) !== automationCompaction) {
          await Promise.race([
            setup.promise,
            session.rpc.history.setCompactionConfig(
              compactAutomation
                ? {
                    model: `sparky/${sparkyAutomationSummaryModel}`,
                    prompt: automationCompactionPrompt,
                  }
                : {},
            ),
          ]);
          automationCompaction = Boolean(compactAutomation);
        }
        if (preloadSkill === "automations") {
          const skill = pluginSkills.get(`${preloadSkill}/${preloadSkill}`)?.skill.text;
          if (!skill) {
            throw new Error("The bundled Automations skill is missing.");
          }
          promptContext.push(skill);
        }
        if (turnGithub !== undefined) {
          // A warm worker serves any of the member's Copilot bindings; see "a warm worker is claimable for any model".
          const turnToken = nativeGithubCredentialToken(turnGithub);
          if (sparkyTurn || !allowCopilotInference || !turnToken) {
            throw new Error("This session cannot switch its admitted Copilot credential.");
          }
          if (turnToken !== inferenceToken) {
            await Promise.race([setup.promise, installInferenceToken(session, turnToken)]);
            inferenceToken = turnToken;
          }
        }
        // Apply settings on this SDK session; see "a warm-claimed ... chat Send does no SDK preparation".
        const effectiveTier =
          contextTier ?? (selectedModel?.contextTier === "long_context" ? "default" : undefined);
        if (reasoningSummary && (sparkyTurn || !allowCopilotInference)) {
          throw new Error("This session cannot stream Copilot reasoning summaries.");
        }
        if (
          model !== undefined &&
          (model !== (selectedModel?.id ?? initialModel) ||
            (selectedModel === undefined && retainedState?.resume && (!sparky || dualProvider)) ||
            reasoningEffort !== selectedModel?.reasoningEffort ||
            reasoningSummary !== selectedModel?.reasoningSummary ||
            contextSize !== selectedModel?.contextSize ||
            (effectiveTier ?? "default") !== (selectedModel?.contextTier ?? "default") ||
            (effectiveTier !== undefined && selectedModel === undefined))
        ) {
          if (!sparkyTurn && !allowCopilotInference) {
            throw new Error("This session cannot select a GitHub Copilot model.");
          }
          if (sparkyTurn && (!sparky || model !== `sparky/${sparky.model}`)) {
            throw new Error("The selected model is not admitted to this session.");
          }
          const started = performance.now();
          if (
            !sparkyTurn &&
            selectedModel?.id === model &&
            reasoningEffort !== undefined &&
            reasoningSummary === selectedModel.reasoningSummary &&
            contextSize === selectedModel.contextSize &&
            (effectiveTier ?? "default") === (selectedModel.contextTier ?? "default")
          ) {
            const applied = await Promise.race([
              setup.promise,
              session.rpc.model.setReasoningEffort({ reasoningEffort }),
            ]);
            if (applied.reasoningEffort !== reasoningEffort) {
              throw new Error("The SDK could not apply the requested reasoning effort.");
            }
          } else {
            const summary = reasoningSummary ?? (selectedModel?.reasoningSummary && "none");
            const settings = {
              reasoningEffort,
              ...(summary && { reasoningSummary: summary }),
              ...(effectiveTier !== undefined && { contextTier: effectiveTier }),
            };
            if (sparkyTurn && !dualProvider) {
              await Promise.race([
                setup.promise,
                session.setModel(model, {
                  ...settings,
                  ...(contextSize !== undefined && {
                    modelCapabilities: { limits: { max_context_window_tokens: contextSize } },
                  }),
                }),
              ]);
            } else {
              const applied = await Promise.race([
                setup.promise,
                session.rpc.model.switchTo({
                  ...settings,
                  modelId: model,
                  // Omission keeps the SDK's previous effort, including across resume.
                  reasoningEffort: reasoningEffort ?? null,
                  ...(sparkyTurn &&
                    contextSize !== undefined && {
                      modelCapabilities: { limits: { max_context_window_tokens: contextSize } },
                    }),
                }),
              ]);
              if (
                applied.deferred ||
                applied.confirmation ||
                applied.status === "confirmation_required" ||
                (applied.modelId !== undefined && applied.modelId !== model)
              ) {
                throw new Error("The SDK could not apply the requested model settings.");
              }
            }
          }
          selectedModel = {
            id: model,
            reasoningEffort,
            reasoningSummary,
            contextSize,
            contextTier: effectiveTier,
          };
          onSetupTiming?.("modelSettingsMs", performance.now() - started);
        }
        signal.throwIfAborted();
        const loads = new Map();
        const activeCapabilities = new Map();
        const loadPlugin = {
          name: "load_plugin",
          description: `Load a skill by its exact plugin/skill ID. Call again for a loaded skill's guidance.\n\nShared plugin catalog:\n${sharedPluginCatalog}`,
          parameters: loadPluginParameters,
          async handler(args, { signal: toolSignal }) {
            const key = args?.name;
            const entry = availableSkills.get(key);
            if (!entry || Object.keys(args).some((field) => field !== "name")) {
              const problem = !entry
                ? "argument 'name' must be an available plugin/skill ID."
                : "only the 'name' argument is supported.";
              return invalidPluginSelection(
                `${problem} Valid IDs for this turn: ${[...availableSkills.keys()].toSorted().join(", ")}.`,
              );
            }
            const { plugin, skill: selected } = entry;
            const name = plugin.name;
            if (!loads.has(key)) {
              const pluginTools = boundTools.filter((tool) => plugin.hostTools?.has(tool.name));
              loads.set(
                key,
                (async () => {
                  const started = performance.now();
                  const timing = {
                    status: "failed",
                    connectMs: null,
                    listMs: null,
                    toolCount: pluginTools.length,
                  };
                  onPluginLoad?.({ plugin: name, skill: selected.id, phase: "requested" });
                  try {
                    const skill = selected.text;
                    const assets = selected.assets.map((asset) => {
                      const body = readFileSync(new URL(asset, selected.directory), "utf8");
                      return `${asset}:\n\`\`\`${asset.endsWith(".html") ? "html" : ""}\n${body}\n\`\`\``;
                    });
                    timing.status = "loaded";
                    let connection;
                    const connector =
                      selected.connector && connectorHandlers.get(selected.connector);
                    if (selected.connector && !connector) {
                      throw new Error("Bundled skill connector is not supported.");
                    }
                    if (connector && !openSeats) {
                      timing.status = "connector_failed";
                      connection = `Do not claim live ${connector.label} results; this turn has no connection.`;
                    } else if (connector && openSeats) {
                      try {
                        await connector.attach(openSeats, toolSignal, timing);
                        connection = `${connector.label} is connected. For a requested lookup, call the matching tool in this turn before answering.`;
                      } catch {
                        timing.status = "connector_failed";
                        await connector.clear();
                        toolSignal.throwIfAborted();
                        connection = `${connector.label} could not connect. Do not claim live ${connector.label} results.`;
                      }
                    }
                    if (timing.status === "loaded" && (!plugin.hostTools || timing.toolCount > 0)) {
                      installedSkills.set(key, { plugin: name, skill: selected.id });
                      activeCapabilities.set(key, skillCapability(selected));
                    }
                    const capability = activeCapabilities.get(key);
                    return [
                      capability && `Loaded plugin skill: ${capability}.`,
                      connection,
                      skill,
                      ...assets,
                    ]
                      .filter(Boolean)
                      .join("\n\n");
                  } catch (error) {
                    timing.status = "failed";
                    toolSignal.throwIfAborted();
                    throw new NativeHostToolFailure("The plugin could not load.", { cause: error });
                  } finally {
                    onPluginLoad?.({
                      plugin: name,
                      skill: selected.id,
                      phase: "settled",
                      ...timing,
                      loadMs: Math.round(performance.now() - started),
                    });
                  }
                })(),
              );
            }
            return await loads.get(key);
          },
        };
        for (const tool of [loadPlugin, ...tools]) {
          const handler = tool.handler;
          if (typeof handler !== "function") {
            throw new Error("Native Copilot host tools require a turn-bound handler.");
          }
          boundTools.push({
            ...tool,
            async handler(args, invocation) {
              signal.throwIfAborted();
              const invocationSignal = invocation.signal
                ? AbortSignal.any([signal, invocation.signal])
                : signal;
              invocationSignal.throwIfAborted();
              let result;
              try {
                result = await handler(args, { ...invocation, signal: invocationSignal });
              } catch (error) {
                invocationSignal.throwIfAborted();
                if (!(error instanceof NativeHostToolFailure)) {
                  throw error;
                }
                return {
                  resultType: "failure",
                  textResultForLlm: error.message,
                  error: error.message,
                };
              }
              invocationSignal.throwIfAborted();
              return result;
            },
          });
        }
        const toolsStarted = performance.now();
        await Promise.race([setup.promise, session.setTools(boundTools)]);
        onSetupTiming?.("toolBindingMs", performance.now() - toolsStarted);
        const restore = new Map(installedSkills);
        for (const entry of loadedPlugins) {
          restore.set(`${entry.plugin}/${entry.skill}`, entry);
        }
        for (const key of restore.keys()) {
          const selected = availableSkills.get(key)?.skill;
          if (
            !selected ||
            (selected.connector && !connectorHandlers.get(selected.connector)?.admitted(openSeats))
          ) {
            installedSkills.delete(key);
            continue;
          }
          await Promise.race([setup.promise, loadPlugin.handler({ name: key }, { signal })]);
        }
        clearTimeout(setupTimer);
        setupCancellation[Symbol.dispose]();
        if (
          !turn.resumeFirstMessage &&
          !turn.finishWithCurrentHistory &&
          turn.attachments?.some(
            ({ type, mimeType }) => type === "blob" && mimeType?.startsWith("image/"),
          )
        ) {
          let compacting = false;
          try {
            await compactBeforeImageTurn(session, model ?? initialModel, signal, (phase) => {
              turn.onImageCompaction?.(phase);
              if (phase === "started") {
                compacting = true;
                turn.onCompaction?.("running");
              }
            });
          } finally {
            if (compacting) {
              turn.onCompaction?.("done");
            }
          }
        }
        let observedDispatch = false;
        let blockingCompaction;
        const reply = await sendTurn(session, {
          ...turn,
          replyToolStarts,
          ...(promptContext.length && {
            prompt: [...promptContext, turn.prompt].join("\n\n"),
            displayPrompt: turn.displayPrompt ?? turn.prompt,
          }),
          ...(onFirstMessage && {
            async commitFirstMessage(messageId, checkpointSignal) {
              onFirstMessageSave?.();
              await client.rpc.sessions.save({ sessionId });
              checkpointSignal.throwIfAborted();
              await onFirstMessage(messageId, checkpointSignal);
            },
          }),
          onEvent(event) {
            const browserTiming = finishBrowserCall(event);
            toolResultBudget.observe(event);
            if (!event.checkpoint && !event.agentId) {
              if (
                event.type === "session.compaction_start" &&
                event.data.execution !== "background"
              ) {
                blockingCompaction = event.data;
                turn.onCompaction?.("running");
              } else if (
                event.type === "session.compaction_complete" &&
                event.data.execution !== "background" &&
                blockingCompaction &&
                event.data.compactionAttemptId === blockingCompaction.compactionAttemptId
              ) {
                blockingCompaction = undefined;
                turn.onCompaction?.("done");
              }
              if (event.type === "assistant.turn_start" && !observedDispatch) {
                observedDispatch = true;
                snapshot("dispatch");
              } else if (
                !firstResponseObserved &&
                (event.type === "assistant.usage" || event.type === "assistant.message_delta")
              ) {
                firstResponseObserved = true;
                snapshot("first-response");
              }
            }
            turn.onEvent?.(event, browserTiming);
          },
          onReasoning: reasoningSummary || streamReasoning ? turn.onReasoning : undefined,
          onAnswerReady: turn.onAnswerReady,
          onNarration: turn.onNarration,
          signal,
          native: true,
          replayEmptySparkyResponse: sparkyTurn,
          recoverSparkyTurn: sparkyTurn && Boolean(onRecoverSettledTurn),
        });
        finishExposure();
        if (seatsAttached) {
          await clearSeatsTools();
        }
        completed = true;
        return reply;
      } catch (error) {
        clearTimeout(setupTimer);
        setupCancellation[Symbol.dispose]();
        finishExposure();
        let failure =
          error instanceof NativeCopilotRequestFailure || signal.aborted
            ? error
            : nativeRequestFailure(error, false);
        let continuationBlocked;
        try {
          await onBeforeFailureClose?.();
          if (!retainedState?.journal || !turn.clientTurnId) {
            continuationBlocked = "journal_unavailable";
          } else if (
            !(sparkyTurn
              ? failure.journalContinuation
              : failure.journalContinuation === "settled-tools")
          ) {
            continuationBlocked = failure.sparkyContinuationBlocked ?? "journal_not_recoverable";
          } else if (!onRecoverSettledTurn || signal.aborted) {
            continuationBlocked = "recovery_unavailable";
          } else if ((await session.rpc.metadata.activity()).hasActiveWork) {
            continuationBlocked = "sdk_busy";
          } else {
            const fallback = await onRecoverSettledTurn(signal, failure);
            if (fallback) {
              signal.throwIfAborted();
              const fallbackToken = nativeGithubCredentialToken(fallback.github);
              if (!fallbackToken) {
                throw new Error("The SDK continuation requires an admitted Copilot credential.", {
                  cause: error,
                });
              }
              const resumeAutomation = sparkyTurn && fallback.resumeAutomation === true;
              // Refuse unavailable tools without cutting off the model before it can answer.
              finishOnly = !resumeAutomation;
              publishGeneratedImages = undefined;
              if (!resumeAutomation) {
                if (fallback.automationReply) {
                  finishToolNames.add("sessions_send");
                  if (fallback.automationReply === "decide") {
                    finishToolNames.add("notification_decision");
                  }
                }
                const finishTools = boundTools
                  .filter(({ name }) => finishToolNames.has(name))
                  .map((tool) =>
                    tool.name === "sessions_send"
                      ? Object.assign({}, tool, {
                          description:
                            'After a positive notification decision, post the marked report once to "main" without topicIds.',
                        })
                      : tool,
                  );
                if (finishTools.length !== finishToolNames.size) {
                  throw new Error(
                    "The automation recovery tools were not admitted for this turn.",
                    {
                      cause: error,
                    },
                  );
                }
                await session.setTools(finishTools);
              }
              await session.rpc.options.update({
                ...(!resumeAutomation && {
                  tools: { availableTools: [...finishToolNames].map((name) => `custom:${name}`) },
                }),
                ...(sparkyTurn && { inference: { defaultProvider: null } }),
              });
              if (sparkyTurn) {
                if (automationCompaction) {
                  await session.rpc.history.setCompactionConfig({});
                  automationCompaction = false;
                }
                const installed = await session.rpc.gitHubAuth.setCredentials({
                  credentials: { type: "token", host: "https://github.com", token: fallbackToken },
                });
                if (!installed.success) {
                  throw new Error("The SDK could not install the admitted Copilot credential.", {
                    cause: error,
                  });
                }
                inferenceToken = fallbackToken;
                await session.rpc.options.update({
                  github: { capi: { enabled: true, enableWebSocketResponses: false } },
                });
                const applied = await session.rpc.model.switchTo({
                  modelId: fallback.model,
                  reasoningEffort: fallback.reasoningEffort ?? null,
                });
                if (
                  applied.deferred ||
                  applied.confirmation ||
                  applied.status === "confirmation_required" ||
                  (applied.modelId !== undefined && applied.modelId !== fallback.model)
                ) {
                  throw new Error("The SDK could not select the admitted continuation model.", {
                    cause: error,
                  });
                }
              }
              turn.onOrderContinuation?.();
              const reply = await sendTurn(session, {
                clientTurnId: turn.clientTurnId,
                replyToolStarts,
                finishWithCurrentHistory: true,
                onContinuationReply: fallback.onReply,
                native: true,
                finalAnswerOnly: turn.finalAnswerOnly,
                signal,
                onOrderEvent: turn.onOrderEvent,
                onEvent(event) {
                  const browserTiming = finishBrowserCall(event);
                  toolResultBudget.observe(event);
                  if (resumeAutomation) {
                    turn.onEvent?.(event, browserTiming);
                  }
                },
                onDelta: turn.onDelta,
                onAnswerReady: turn.onAnswerReady,
                onAnswerWorkFailed: turn.onAnswerWorkFailed,
                onNarration: turn.onNarration,
                onReasoning: streamReasoning ? turn.onReasoning : undefined,
                onUsage: turn.onUsage,
                onModelCall: turn.onModelCall,
                bindSteering: turn.bindSteering,
                onSteeringStopped: turn.onSteeringStopped,
              });
              completed = true;
              return reply;
            }
            continuationBlocked = "host_declined";
          }
        } catch (recoveryError) {
          continuationBlocked = "recovery_failed";
          failure =
            signal.aborted || recoveryError instanceof NativeCopilotRequestFailure
              ? recoveryError
              : nativeRequestFailure(recoveryError, false);
        } finally {
          if (!completed) {
            if (sparkyTurn && failure instanceof NativeCopilotRequestFailure && !signal.aborted) {
              failure.sparkyContinuationBlocked = continuationBlocked;
            }
            // A timeout does not stop SDK work. Retire before installing new tools.
            currentTurn.abort();
            await close();
          }
        }
        throw failure;
      } finally {
        unsubscribeCompaction?.();
        publishGeneratedImages = undefined;
        toolResultBudget = undefined;
        currentTurn.abort();
        active = false;
      }
    },
    async disconnect() {
      sessionSignal.throwIfAborted();
      if (!retainedState || !completed || active || closing) {
        throw new Error("Native Copilot state is not eligible for idle retention.");
      }
      closing = (async () => {
        cancellation[Symbol.dispose]();
        lifetime.abort();
        try {
          await session.disconnect();
        } finally {
          await stop();
        }
      })();
      await closing;
    },
    close,
  };
}
