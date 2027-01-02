import { createHash, randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
  nativeAttachmentImageBatchBytes,
  nativeAttachmentImageBytes,
} from "./attachment-image-limits.mjs";
import { loadPluginParameters } from "./copilot-base-tools.mjs";
import { openNativeSeatsEndpoint } from "./copilot-native-seats.mjs";
import { openNativeSparkyEndpoint } from "./copilot-native-sparky.mjs";
import { nativeViewPathUnavailable, toolDetails, toolResultText } from "./copilot-tool-details.mjs";

const maxFrameBytes = 96 * 1024;
const maxTurnFrameBytes = 512 * 1024;
const relayEnvelopeReserveBytes = 1024;
const maxToolDefinitions = 64;
const maxPendingToolCalls = 32;
const maxAbandonedToolCalls = 2 * maxPendingToolCalls;
const maxToolFinishHints = 128;
const maxImageChunkBytes = 48 * 1024;
const maxHistoryRecordBytes = 8 * 1024 * 1024;
const maxWorkspaceFileBytes = 8 * 1024 * 1024;
const maxImages = 10;
const sdkSessionErrorTypes = new Set([
  "authentication",
  "authorization",
  "context_limit",
  "max_tool_turns",
  "policy",
  "query",
  "quota",
  "rate_limit",
  "session_limits",
]);
const imageMimeTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const generatedImageExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);
const idPattern = /^[a-zA-Z0-9_-]{1,128}$/u;
const toolNamePattern = /^[a-zA-Z0-9_.:-]{1,128}$/u;
const modelPattern = /^[a-zA-Z0-9._/-]{1,128}$/u;
const decoder = new TextDecoder("utf-8", { fatal: true });
const journalStorageFullExit = 74;

class NativeJournalStorageFull extends Error {}

const isId = (value) => typeof value === "string" && idPattern.test(value);
const isModel = (value) => typeof value === "string" && modelPattern.test(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function projectPromptProfile(inputBytes, metadata, attribution) {
  const { categories, entries, totalTokens } = attribution ?? {};
  const tokensByTool = new Map();
  let skillTokens = null;
  for (const { kind, id, tokens } of entries ?? []) {
    if (!isCount(tokens)) {
      continue;
    }
    if (kind === "toolDefinition" && typeof id === "string" && id.startsWith("toolDefinition:")) {
      tokensByTool.set(id.slice("toolDefinition:".length), tokens);
    } else if (kind === "skill") {
      skillTokens = (skillTokens ?? 0) + tokens;
    }
  }
  return {
    inputBytes,
    totalTokens: isCount(totalTokens) ? totalTokens : null,
    systemTokens: categories?.systemPrompt ?? null,
    customInstructionTokens: categories?.customInstructions ?? null,
    systemToolTokens: categories?.systemTools ?? null,
    mcpToolTokens: categories?.mcpTools ?? null,
    messageTokens: categories?.messages ?? null,
    skillTokens,
    tools:
      metadata?.map(({ name, description, input_schema }) => ({
        name,
        descriptionBytes: typeof description === "string" ? Buffer.byteLength(description) : null,
        schemaBytes:
          input_schema === undefined ? null : Buffer.byteLength(JSON.stringify(input_schema)),
        tokens: tokensByTool.get(name) ?? null,
      })) ?? null,
  };
}

async function* readFrames(socket) {
  const frame = Buffer.alloc(maxFrameBytes);
  const header = Buffer.alloc(4);
  let target = header;
  let received = 0;
  for await (const chunk of socket) {
    for (let offset = 0; offset < chunk.length;) {
      const copied = chunk.copy(target, received, offset, offset + target.length - received);
      offset += copied;
      received += copied;
      if (received < target.length) {
        continue;
      }
      if (target === header) {
        const length = header.readUInt32BE();
        if (length === 0 || length > maxTurnFrameBytes) {
          throw new Error("Invalid native session frame length.");
        }
        target = length <= maxFrameBytes ? frame.subarray(0, length) : Buffer.alloc(length);
      } else {
        const value = JSON.parse(decoder.decode(target));
        if (target.length > maxFrameBytes && value?.type !== "turn") {
          throw new Error("Invalid native session frame length.");
        }
        target = header;
        yield value;
      }
      received = 0;
    }
  }
  if (target !== header || received > 0) {
    throw new Error("Incomplete native session frame.");
  }
}

function frameByteBudget(socket) {
  return Math.min(maxFrameBytes, 2 * maxFrameBytes - socket.writableLength - 4);
}

function relayFrameBytes(json) {
  // The relay escapes non-ASCII, and the host may re-encode slashes and add boot metadata.
  let bytes = json.length;
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    bytes += code >= 0x7f ? 5 : code === 0x2f ? 1 : 0;
  }
  return bytes;
}

function fitsExposureFrame(socket, frame) {
  const json = JSON.stringify(frame);
  return (
    Buffer.byteLength(json) <= frameByteBudget(socket) &&
    relayFrameBytes(json) <= maxFrameBytes - relayEnvelopeReserveBytes
  );
}

function writeFrame(socket, frame) {
  const value = Buffer.from(JSON.stringify(frame));
  if (value.length > frameByteBudget(socket) || socket.destroyed) {
    throw new Error("Native session output unavailable.");
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(value.length);
  socket.write(Buffer.concat([header, value]));
}

function redactCredentials(value, credentials) {
  let text = value;
  for (const secret of credentials) {
    if (secret) {
      text = text.replaceAll(secret, "[redacted]");
    }
  }
  return text;
}

function providerDiagnostic(error, credentials, messageLimit = 800) {
  const bounded = (value, limit) => {
    if (typeof value !== "string") {
      return "";
    }
    const safe = redactCredentials(value, credentials)
      .replace(/\b(?:Bearer|Basic)\s+\S+/giu, "[redacted]")
      .replace(/\b(?:gh[pousr]_|github_pat_|sk-|alcove_reports_)[A-Za-z0-9_-]+/gu, "[redacted]")
      .replace(
        /(["']?(?:authorization|token|access[_-]?token|api[_-]?key|client[_-]?secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}\]]+)/giu,
        "$1[redacted]",
      )
      .replace(/\p{Cc}/gu, " ");
    return Buffer.from(safe)
      .subarray(0, limit)
      .toString("utf8")
      .replace(/\uFFFD$/u, "");
  };
  return {
    name: bounded(error?.name, 64) || "Error",
    message: bounded(error?.message ?? error?.data?.message ?? error, messageLimit),
    code:
      bounded(
        error?.data?.providerErrorCode ??
          error?.data?.errorCode ??
          error?.data?.code ??
          error?.code,
        96,
      ) ||
      (sdkSessionErrorTypes.has(error?.data?.errorType) ? error.data.errorType : "") ||
      (/^Execution failed: Reached maxToolTurns \(\d+\) before completing the request$/u.test(
        error?.message ?? "",
      )
        ? "max_tool_turns"
        : ""),
  };
}

async function publishGeneratedImage(directory, result, image, publish, signal) {
  const extension = generatedImageExtensions.get(image?.mimeType);
  const content = result.contents?.[image?.contentIndex];
  if (
    !extension ||
    content?.type !== "image" ||
    content.mimeType !== image.mimeType ||
    typeof content.data !== "string" ||
    content.data.length > Math.ceil(maxWorkspaceFileBytes / 3) * 4
  ) {
    return false;
  }
  const bytes = Buffer.from(content.data, "base64");
  // A preview or omitted SDK result is not the generated file.
  if (
    !bytes.length ||
    bytes.length > maxWorkspaceFileBytes ||
    image.imageId !== `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  ) {
    return false;
  }
  signal.throwIfAborted();
  const toolCallId = randomUUID();
  const path = `generated-image-${toolCallId}.${extension}`;
  const stagingPath = join(directory, path);
  const staged = await open(stagingPath, "wx", 0o600);
  try {
    try {
      await staged.writeFile(bytes);
    } finally {
      await staged.close();
    }
    signal.throwIfAborted();
    const { textResultForLlm } = await publish(
      {
        path,
        filename: `generated-image-${toolCallId.slice(0, 8)}.${extension}`,
        attachToChat: true,
      },
      { toolCallId, signal },
    );
    if (!textResultForLlm.startsWith("{")) {
      return false;
    }
    const receipt = JSON.parse(textResultForLlm);
    return receipt?.writeApplied === true && receipt.artifact?.kind === "file";
  } finally {
    await unlink(stagingPath);
  }
}

async function onGeneratedImages(directory, result, publish, signal) {
  const images = result.structuredContent?.imageGeneration?.images;
  let attached = 0;
  if (Array.isArray(images)) {
    for (const image of images) {
      attached += Number(await publishGeneratedImage(directory, result, image, publish, signal));
    }
  }
  return {
    additionalContext:
      attached > 0 && attached === images.length
        ? "The generated images are already attached as chat file cards. Do not create duplicates."
        : `Attached ${attached} generated image file(s). Do not regenerate automatically or claim that missing files were attached.`,
  };
}

class WorkspacePublicationRefusal extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function workspacePublicationRefusal(error) {
  if (error instanceof WorkspacePublicationRefusal) {
    return error.reason;
  }
  if (error?.code === "ENOENT") {
    return "file_missing";
  }
  if (error?.code === "ELOOP" || error?.code === "ENOTDIR") {
    return "file_linked_or_not_regular";
  }
  return "file_unavailable";
}

async function openWorkspacePublication(directory, path) {
  const parts = typeof path === "string" && path.length <= 1024 ? path.split("/") : [];
  if (
    process.platform !== "linux" ||
    !parts.length ||
    parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))
  ) {
    throw new WorkspacePublicationRefusal("invalid_path");
  }
  // The worker mounts cwd separately. Pin each directory rather than resolving a path
  // that a concurrent shell command could replace with a symlink before open.
  const directoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
  let parent = await open(directory, directoryFlags);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = await open(`/proc/self/fd/${parent.fd}/${part}`, directoryFlags);
      await parent.close();
      parent = next;
    }
    const file = await open(
      `/proc/self/fd/${parent.fd}/${parts.at(-1)}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const initial = await file.stat({ bigint: true });
      if (!initial.isFile() || initial.nlink !== 1n) {
        throw new WorkspacePublicationRefusal("file_linked_or_not_regular");
      }
      if (initial.size > maxWorkspaceFileBytes) {
        throw new WorkspacePublicationRefusal("file_too_large");
      }
      const totalBytes = Number(initial.size);
      return {
        close: () => file.close(),
        async read(offset) {
          const bytes = Buffer.alloc(Math.min(maxImageChunkBytes, totalBytes - offset));
          const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
          const current = await file.stat({ bigint: true });
          if (
            bytesRead !== bytes.length ||
            current.size !== initial.size ||
            current.mtimeNs !== initial.mtimeNs ||
            current.ctimeNs !== initial.ctimeNs ||
            current.nlink !== 1n
          ) {
            throw new WorkspacePublicationRefusal("file_changed");
          }
          return { totalBytes, data: bytes.toString("base64") };
        },
      };
    } catch (error) {
      await file.close();
      throw error;
    }
  } finally {
    await parent.close();
  }
}

function bindTools(definitions, turn, socket, lifetime) {
  if (!Array.isArray(definitions) || definitions.length > maxToolDefinitions) {
    throw new Error("Invalid native session tool catalog.");
  }
  const names = new Set();
  return definitions.map(({ name, description, parameters }) => {
    if (
      !isId(name) ||
      names.has(name) ||
      typeof description !== "string" ||
      !parameters ||
      typeof parameters !== "object" ||
      Array.isArray(parameters)
    ) {
      throw new Error("Invalid native session tool definition.");
    }
    names.add(name);
    return {
      name,
      description,
      parameters,
      async handler(args, invocation) {
        const callId = invocation.toolCallId;
        if (!isId(callId) || turn.calls.has(callId) || turn.slotWaiters.has(callId)) {
          throw new Error("Invalid native session tool call.");
        }
        invocation.signal.throwIfAborted();
        if (!turn.acceptingTools) {
          throw new Error("The native session turn has settled.");
        }
        const frame = { type: "tool", turnId: turn.id, callId, name, arguments: args ?? null };
        let boundedBytes;
        if (name === "automation_state") {
          const json = JSON.stringify(frame);
          const limit = maxFrameBytes - relayEnvelopeReserveBytes;
          const bytes = relayFrameBytes(json);
          if (bytes > limit) {
            const fields = ["notes", "howToCheck"].filter((field) =>
              Object.hasOwn(args ?? {}, field),
            );
            const field = fields.length ? fields.join(", ") : "input";
            return {
              resultType: "success",
              textResultForLlm: JSON.stringify({
                status: "invalid",
                field,
                reason: "native_tool_arguments_too_large",
                bytes,
                limit,
                message: `${field}: condense the text to fit ${limit} bytes. Nothing was changed.`,
              }),
            };
          }
          boundedBytes = Buffer.byteLength(json);
        }
        // Models can fan out more parallel calls than the host keeps in flight. Extra calls wait
        // for a slot in arrival order instead of failing.
        if (turn.acceptingTools && turn.calls.size + turn.slotWaiters.size >= maxPendingToolCalls) {
          await new Promise((resolve, reject) => {
            const abort = () => {
              turn.slotWaiters.delete(callId);
              reject(invocation.signal.reason);
            };
            invocation.signal.addEventListener("abort", abort, { once: true });
            turn.slotWaiters.set(callId, () => {
              invocation.signal.removeEventListener("abort", abort);
              resolve();
            });
          });
        }
        if (!turn.acceptingTools) {
          throw new Error("The native session turn has settled.");
        }
        let abort;
        return new Promise((resolve, reject) => {
          abort = () => reject(invocation.signal.reason);
          invocation.signal.addEventListener("abort", abort, { once: true });
          turn.calls.set(callId, { resolve, name, args, signal: invocation.signal });
          if (invocation.signal.aborted) {
            // A queued call can be aborted after its slot is handed over; release it to the next.
            abort();
            return;
          }
          const send = async () => {
            if (boundedBytes !== undefined) {
              const signal = AbortSignal.any([invocation.signal, lifetime]);
              while (boundedBytes > frameByteBudget(socket)) {
                await once(socket, "drain", { signal });
              }
              signal.throwIfAborted();
            }
            writeFrame(socket, frame);
          };
          void send().catch((error) => {
            if (!invocation.signal.aborted && !lifetime.aborted) {
              socket.destroy();
            }
            reject(error);
          });
        }).finally(() => {
          invocation.signal.removeEventListener("abort", abort);
          if (releaseToolSlot(turn, callId)) {
            abandonToolCall(turn, callId);
          }
        });
      },
    };
  });
}

function releaseToolSlot(turn, callId) {
  if (!turn.calls.delete(callId)) {
    return false;
  }
  const [next] = turn.slotWaiters;
  if (next) {
    const [waitingCallId, wake] = next;
    turn.slotWaiters.delete(waitingCallId);
    wake();
  }
  return true;
}

// The SDK can abort a host tool call or settle its turn while the host is still running it. The
// host's result then arrives late and must be dropped instead of failing the whole session.
function abandonToolCall(turn, callId) {
  turn.abandonedCalls.delete(callId);
  turn.abandonedCalls.set(callId, turn.id);
  if (turn.abandonedCalls.size > maxAbandonedToolCalls) {
    turn.abandonedCalls.delete(turn.abandonedCalls.keys().next().value);
  }
}

function settleToolSlots(turn) {
  turn.acceptingTools = false;
  for (const callId of turn.calls.keys()) {
    abandonToolCall(turn, callId);
  }
  for (const wake of turn.slotWaiters.values()) {
    wake();
  }
  turn.slotWaiters.clear();
}

const browserElementTools = new Set([
  "browser_click",
  "browser_drop",
  "browser_hover",
  "browser_snapshot",
  "browser_take_screenshot",
]);

const maxWebActivityUrlLength = 8192;

function webActivityUrl(value) {
  const url =
    typeof value === "string" && value.length <= maxWebActivityUrlLength ? URL.parse(value) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url : undefined;
}

function browserActivityTarget(name, args) {
  const bounded = (value) =>
    typeof value === "string" && value.length <= 256 ? value.trim() || undefined : undefined;
  // Playwright also accepts selectors as targets. Those can contain form values.
  const reference = (value) =>
    typeof value === "string" && value.length <= 32 && /^(?:f\d+)?e\d+$/u.test(value)
      ? value
      : undefined;
  if (name === "browser_navigate") {
    return bounded(webActivityUrl(args?.url)?.host);
  }
  if (name === "browser_fill_form") {
    const field = Array.isArray(args?.fields) ? args.fields[0] : undefined;
    return reference(field?.target) ?? reference(field?.ref);
  }
  if (name === "browser_type" || name === "browser_select_option") {
    return reference(args?.target) ?? reference(args?.ref);
  }
  if (name === "browser_drag") {
    return bounded(args?.endElement) ?? reference(args?.endTarget) ?? reference(args?.endRef);
  }
  if (browserElementTools.has(name)) {
    return bounded(args?.element) ?? reference(args?.target) ?? reference(args?.ref);
  }
  return undefined;
}

const browserStages = new Map([
  ["browser_navigate", "navigate"],
  ["browser_navigate_back", "navigate"],
  ["browser_wait_for", "wait"],
  ["browser_click", "click"],
  ["browser_snapshot", "snapshot"],
  ["browser_evaluate", "evaluate"],
]);
const browserStartupPhases = new Map([
  ["Alcove could not initialize the session MCP host.", "initialize"],
  ["Alcove could not check Playwright readiness.", "readiness"],
  ["Alcove could not start Playwright.", "start"],
  ["Alcove could not discover Playwright tools.", "discover"],
]);

function webActivityOrigin(value) {
  const url = webActivityUrl(value);
  return url && /^https?:\/\/[a-z0-9.:[\]-]{1,240}$/u.test(url.origin) ? url.origin : undefined;
}

function browserFailureTexts(data) {
  return [data.error?.message, data.result?.content, data.result?.detailedContent]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => {
      const text = value
        .slice(0, 8192)
        .trim()
        .replace(/^(?:Error: )?MCP server '[^'\r\n]{1,128}':\s*/u, "");
      // Playwright appends page snapshots, URLs and event logs after its error section.
      return text
        .replace(/^### Error\s+/u, "")
        .split(/\s+### /u, 1)[0]
        .trim();
    });
}

// The SDK reports a refused MCP HTTP request only in its error text, without tool telemetry.
function mcpTransportHttpStatus(message) {
  const status =
    /^(?:Error: )?MCP server '[^'\r\n]{1,128}': MCP request failed: Transport send error: (?:Client|Server) error: HTTP ([45]\d\d)\b/u.exec(
      typeof message === "string" ? message.slice(0, 512) : "",
    )?.[1];
  return status === undefined ? undefined : Number(status);
}

function sdkToolFailure(call, parameters, data, credentials, httpStatus) {
  const { name, nativeShellSession, webSearch, emptyArguments, finishReason } = call;
  const searchTool = name === "grep" || name === "rg";
  const message = data.error?.message ?? data.result?.content;
  const safeMessage = providerDiagnostic(
    typeof message === "string" ? message.slice(0, 8192) : "",
    credentials,
    1024,
  ).message;
  // The SDK prefixes errors from an MCP server, including the tool's own isError text.
  const mcpPrefix =
    typeof data.error?.message === "string"
      ? /^(?:Error: )?MCP server '[^'\r\n]{1,128}':\s*/u.exec(safeMessage)?.[0]
      : undefined;
  const diagnostic = mcpPrefix ? safeMessage.slice(mcpPrefix.length) : safeMessage;
  const errorClass = /^(Error|TypeError|RangeError|TimeoutError|AbortError):\s*/u.exec(
    diagnostic,
  )?.[1];
  const shellId = nativeShellSession ? data.result?.structuredContent?.shellId : undefined;
  if (
    typeof shellId === "string" &&
    shellId.length <= 128 &&
    data.error?.code === "failure" &&
    typeof data.error.message === "string" &&
    data.error.message.startsWith(
      `shellId: ${shellId} not found or was never created. Please supply a valid shell ID.`,
    )
  ) {
    return { errorClass: errorClass ?? "other", reason: "shell_session_gone" };
  }
  if (
    data.error?.code === "failure" &&
    searchTool &&
    diagnostic.startsWith("Search paths do not exist: ")
  ) {
    return { errorClass: errorClass ?? "other", reason: "path_not_found" };
  }
  if (!mcpPrefix && data.error?.code === "failure") {
    if (
      (name === "create" && diagnostic === "Parent directory does not exist") ||
      (name === "edit" &&
        diagnostic.startsWith("Unhandled error: Error: ENOENT: no such file or directory, open '"))
    ) {
      return { errorClass: errorClass ?? "other", reason: "path_not_found" };
    }
    if (
      (name === "create" && diagnostic === "Path already exists") ||
      (name === "edit" && diagnostic === "No match found") ||
      (name === "bash" &&
        diagnostic === "No command provided. Please supply a valid command to execute.") ||
      (name === "web_fetch" && diagnostic === "Invalid URL")
    ) {
      return { errorClass: errorClass ?? "other", reason: "invalid_arguments" };
    }
  }
  if (
    searchTool &&
    data.error?.code === "failure" &&
    (/^(?:Error: )?(?:rg: regex parse error:|Invalid regex pattern(?:: | '))/u.test(diagnostic) ||
      diagnostic === "Error: includePattern cannot traverse outside the working directory.")
  ) {
    return { errorClass: errorClass ?? "other", reason: "invalid_arguments" };
  }
  // The SDK's other view refusals are fixed strings; the sandbox form appends the path.
  if (name === "view" && data.error?.code === "failure") {
    const viewReason = nativeViewPathUnavailable(diagnostic)
      ? "path_not_found"
      : diagnostic === "File too large" || diagnostic === "Directory listing too large"
        ? "result_too_large"
        : diagnostic === "view_range out of bounds" || diagnostic === "Path not provided"
          ? "invalid_arguments"
          : undefined;
    if (viewReason) {
      return { errorClass: errorClass ?? "other", reason: viewReason };
    }
  }
  // The SDK puts the parser's exception in error.message and names the malformed input in result.
  const content = data.result?.content;
  const malformedPrefix = `The arguments for the tool call '${name}' were not valid JSON. The arguments have been cleared.`;
  const malformedJson = typeof content === "string" && content.startsWith(malformedPrefix);
  // SDK exception strings can contain arguments or tool output. Keep the reason, not the payload.
  let reason =
    malformedJson ||
    /(?:invalid (?:tool )?arguments|argument validation failed|does not (?:match|conform to) the schema|missing required arguments|^invalid input:|were not valid JSON|JSON parse error)/iu.test(
      diagnostic,
    )
      ? "invalid_arguments"
      : diagnostic === `Tool '${name}' does not exist.` ||
          /(?:unknown tool|tool not found|tool is not (?:available|registered|activated|enabled))/iu.test(
            diagnostic,
          )
        ? "unavailable"
        : httpStatus === 401 ||
            (mcpPrefix && httpStatus === 403) ||
            /(?:permission denied|not authorized|authentication required|tool (?:was )?(?:denied|rejected))/iu.test(
              diagnostic,
            )
          ? "permission_denied"
          : /(?:\btimed out\b|\bTimeoutError\b)/u.test(diagnostic)
            ? "timeout"
            : /(?:\baborted\b|\bcancelled\b|\bAbortError\b|native session turn has settled)/u.test(
                  diagnostic,
                )
              ? "interrupted"
              : Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599
                ? "http_error"
                : typeof data.error?.message === "string" && diagnostic
                  ? "exception"
                  : data.result != null
                    ? "error_result"
                    : "unknown";
  if (
    (webSearch || mcpPrefix) &&
    (reason === "exception" || reason === "error_result" || reason === "unknown")
  ) {
    const mcpError = typeof data.error?.message === "string" ? diagnostic : "";
    // GitHub MCP returns its per-account search limit as an isError result, not an MCP error.
    reason = /^Rate limit exceeded\b/u.test(diagnostic)
      ? "rate_limited"
      : /^MCP error -32000: Connection closed\b/iu.test(mcpError)
        ? "mcp_connection_closed"
        : /^MCP error -32001: Request timed out\b/iu.test(mcpError)
          ? "timeout"
          : mcpError.startsWith("MCP error -32603:")
            ? "mcp_internal_error"
            : mcpError.startsWith("MCP error -32602:")
              ? "invalid_arguments"
              : mcpPrefix && mcpError && !/^MCP (?:error -|request failed:)/u.test(mcpError)
                ? // The tool answered with isError and its own explanation, which the model sees.
                  mcpToolReportedReason(mcpError)
                : data.error?.code || data.error?.message || data.result != null
                  ? "sdk_error_without_cause"
                  : "sdk_error_not_reported";
  }
  const properties = parameters?.properties;
  const candidate =
    reason === "invalid_arguments" && !malformedJson
      ? (/missing required arguments(?: for tool '[^']{1,64}')?:\s*([A-Za-z_][A-Za-z0-9_-]{0,63})/iu.exec(
          diagnostic,
        ) ??
          /(?:\b(?:property|field|parameter|argument)\s+["']|\/)([A-Za-z_][A-Za-z0-9_-]{0,63})(?=["'\s/:.]|$)/u.exec(
            diagnostic,
          ))?.[1]
      : undefined;
  const field =
    candidate &&
    properties &&
    typeof properties === "object" &&
    Object.hasOwn(properties, candidate)
      ? candidate
      : undefined;
  let argumentIssue;
  if (reason === "invalid_arguments" && (malformedJson || emptyArguments)) {
    const prefix = `${malformedPrefix} Arguments: `;
    const suffix = `. JSON parse error: ${data.error?.message}`;
    const reportedBytes =
      malformedJson &&
      data.toolTelemetry?.properties?.wasSyntaxError === "true" &&
      typeof data.error?.message === "string" &&
      content.startsWith(prefix) &&
      content.endsWith(suffix) &&
      content.length >= prefix.length + suffix.length
        ? Buffer.byteLength(content.slice(prefix.length, -suffix.length))
        : undefined;
    argumentIssue = {
      kind: malformedJson ? "malformed_json" : "empty_object",
      ...(reportedBytes !== undefined && { reportedBytes }),
      ...(finishReason && { finishReason }),
    };
  }
  return {
    errorClass: errorClass ?? "other",
    reason,
    ...(field && { field }),
    ...(argumentIssue && { argumentIssue }),
  };
}

function sdkModelCallTiming({ type, data, timestamp, occurredAt }) {
  const completedAt = occurredAt ?? timestamp;
  const endAtMs = typeof completedAt === "string" ? Date.parse(completedAt) : Number.NaN;
  if (!Number.isSafeInteger(endAtMs) || endAtMs < 0) {
    return;
  }
  const failed = type === "model.call_failure";
  const duration = failed ? data.durationMs : data.duration;
  const validElapsed = (value) => Number.isFinite(value) && value >= 0 && value <= endAtMs;
  const outputDelay = !failed && validElapsed(data.outputTtftMs) ? data.outputTtftMs : undefined;
  // The SDK can report whole milliseconds for duration and fractions for first output.
  const startAtMs = validElapsed(duration)
    ? endAtMs - Math.round(Math.max(duration, outputDelay ?? 0))
    : undefined;
  const firstOutputAtMs =
    startAtMs !== undefined && outputDelay !== undefined
      ? startAtMs + Math.round(outputDelay)
      : undefined;
  const tokens = (value) => Number.isSafeInteger(value) && value >= 0;
  const failureKind =
    data.failureKind === "api" || data.failureKind === "transport"
      ? data.failureKind
      : "unreported";
  return {
    ...(isModel(data.model) && { model: data.model }),
    outcome: failed ? "failed" : "complete",
    ...(startAtMs !== undefined && { startAtMs }),
    ...(firstOutputAtMs !== undefined && { firstOutputAtMs }),
    endAtMs,
    ...(!failed && tokens(data.inputTokens) && { inputTokens: data.inputTokens }),
    ...(!failed && tokens(data.outputTokens) && { outputTokens: data.outputTokens }),
    ...(!failed && tokens(data.cacheReadTokens) && { cacheReadTokens: data.cacheReadTokens }),
    ...(!failed && tokens(data.cacheWriteTokens) && { cacheWriteTokens: data.cacheWriteTokens }),
    ...(failed && { failureKind }),
    ...(failed &&
      Number.isInteger(data.statusCode) &&
      data.statusCode >= 400 &&
      data.statusCode <= 599 && { httpStatus: data.statusCode }),
  };
}

function sdkIdentityOpenFailure(message) {
  const detail =
    /^Request session\.(?:create|resume) failed with message: Standalone managed telemetry preparation failed: ([\s\S]*)$/u.exec(
      message,
    )?.[1];
  if (!detail) {
    return;
  }
  const response = /^Failed to fetch Copilot user info: ([45]\d\d)(?:[^:\r\n]*): ([\s\S]*)$/u.exec(
    detail,
  );
  if (response) {
    const body = response[2];
    let bodyMessage = body;
    if (body.length <= 1_024 && body.startsWith("{")) {
      try {
        bodyMessage = JSON.parse(body)?.message;
      } catch {
        // A malformed upstream body is not safe to copy into the receipt.
      }
    }
    const bodyCode = {
      "Bad credentials": "bad_credentials",
      "Requires authentication": "requires_authentication",
      "Resource not accessible by personal access token": "token_not_permitted",
      "Resource not accessible by integration": "integration_not_permitted",
      "Internal Server Error": "internal_server_error",
      "Service Unavailable": "service_unavailable",
      "Bad Gateway": "bad_gateway",
      "Gateway Timeout": "gateway_timeout",
    };
    return {
      endpoint: "copilot_user",
      kind: "http",
      httpStatus: Number(response[1]),
      bodyBytes: Math.min(1_024, Buffer.byteLength(body)),
      ...(typeof bodyMessage === "string" &&
        Object.hasOwn(bodyCode, bodyMessage) && { bodyCode: bodyCode[bodyMessage] }),
    };
  }
  if (
    detail.startsWith("network fetch failed:") &&
    /\/copilot_internal\/user(?:[)\s]|$)/u.test(detail)
  ) {
    return {
      endpoint: "copilot_user",
      kind: /\b(?:timeout|timed out|deadline exceeded)\b/iu.test(detail) ? "timeout" : "network",
    };
  }
}

function nativeFetchErrorDetails(data) {
  const bounded = (value) => (typeof value === "string" ? value.slice(0, 8192).trim() : "");
  const results = [data.result?.content, data.result?.detailedContent]
    .map(bounded)
    .filter((text) =>
      /^(?:Failed to fetch https?:\/\/\S+:\s|web_fetch sandbox proxy failed: |network fetch failed: )/u.test(
        text,
      ),
    );
  return [bounded(data.error?.message), ...results].map((text) =>
    text.replace(
      /^(?:Failed to fetch https?:\/\/\S+?:\s+)?(?:Error: )?(?:web_fetch sandbox proxy failed: )?(?:network fetch failed: )?/u,
      "",
    ),
  );
}

function nativeFetchHttpStatus(details) {
  for (const detail of details) {
    const status =
      /^(?:HTTP(?: status (?:client|server) error \(|(?: status)?\s+))([45]\d\d)\b/u.exec(
        detail,
      )?.[1];
    if (status) {
      return Number(status);
    }
  }
}

function nativeFetchFailureCode(code, details, httpStatus, requestedUrl) {
  if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599) {
    return "http";
  }
  const matches = (pattern) => details.some((detail) => pattern.test(detail));
  if (
    matches(
      /^Permission to (?:access this URL|bypass the sandbox network policy for this URL) was denied\.$/u,
    )
  ) {
    return "permission_denied";
  }
  if (matches(/^WebFetchBlockedUrlError:/u)) {
    return "blocked_address";
  }
  if (
    matches(
      /^(?:WebFetchRedirectError:|exceeded the redirect limit of \d+\b|too many redirects\b)|\b(?:redirect target (?:could not be resolved|uses unsupported scheme)|could not follow redirect)\b/u,
    )
  ) {
    return "redirect";
  }
  if (matches(/^response body exceeded limit of \d+ bytes\b/u)) {
    return "body_too_large";
  }
  if (code === "ERR_INVALID_URL" || matches(/^(?:TypeError: )?invalid URL\b/iu)) {
    return "invalid_url";
  }
  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    // The SDK fetches through Rust reqwest/hyper, which reports causes in these words.
    matches(
      /\b(?:getaddrinfo (?:ENOTFOUND|EAI_AGAIN)|dns error|failed to lookup address information|nodename nor servname|no such host)\b/iu,
    )
  ) {
    return "dns";
  }
  if (
    code === "ETIMEDOUT" ||
    matches(/^(?:TimeoutError:|(?:Request|Fetch) timed out\b)|\boperation timed out\b/iu)
  ) {
    return "timeout";
  }
  if (
    matches(
      /\b(?:invalid peer certificate|received fatal alert|peer is incompatible|peer misbehaved|certificate verify failed|tls handshake eof)\b/iu,
    )
  ) {
    return "tls";
  }
  if (
    matches(
      /\b(?:error decoding response body|request or response body error|error reading a body from connection)\b/u,
    )
  ) {
    return "response_body";
  }
  if (
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    matches(
      /\b(?:ECONNRESET|ECONNREFUSED|error sending request|tcp connect error|connection refused|connection reset|connection closed before message completed|network (?:is )?unreachable|no route to host|host is down|connection aborted|broken pipe|unexpected eof|http2 error|received unexpected message from connection|error writing a body to connection|error shutting down connection|close_notify)\b/iu,
    )
  ) {
    return "connection";
  }
  if (
    code === "ABORT_ERR" ||
    matches(
      /^(?:AbortError:|web_fetch sandbox re-resolution failed: session is no longer available$)/u,
    )
  ) {
    return "interrupted";
  }
  if (
    typeof requestedUrl === "string" &&
    requestedUrl.length <= maxWebActivityUrlLength &&
    !webActivityUrl(requestedUrl)
  ) {
    return "invalid_url";
  }
  if ([301, 302, 303, 307, 308].includes(httpStatus)) {
    return "redirect";
  }
  return details.some(Boolean) || code ? "sdk_error_without_cause" : "sdk_error_not_reported";
}

// Tool servers explain an isError result in prose. Keep a known reason, never the text.
// Credential, quota and outage wording wins over argument wording ("Invalid API key").
function mcpToolReportedReason(text) {
  const head = text.slice(0, 512);
  const code = /^ERROR_([A-Z0-9]+(?:_[A-Z0-9]+)*)(?=[:\s,.]|$)/u
    .exec(head)?.[1]
    ?.replaceAll("_", " ");
  const rules = [
    [
      "permission_denied",
      /\b(?:unauthori[sz]ed|unauthenticated|forbidden|not authorized|permission denied|does not grant access\b|api key|(?:access|auth|bearer|api) token|(?:invalid|expired|missing|revoked) (?:\w+ )?token|credentials?|log(?:ged)? in|sign(?:ed)? in|authenticat\w*|subscription|requires? (?:an? )?(?:pro|paid)\b)/iu,
    ],
    ["rate_limited", /\b(?:rate limit|too many requests|quota)\b/iu],
    ["timeout", /\b(?:timed out|timeout)\b/iu],
    ["unavailable", /\b(?:temporarily unavailable|service unavailable|try again later)\b/iu],
    [
      "invalid_arguments",
      /^(?:invalid|unsupported) \w+|^unknown (?:field|parameter|argument|option|value)\b|^(?:start date cannot be after end date|end date cannot be in the past)\.|\b(?:is|are) required\b|\bmust (?:be|use|include)\b|\bnot a valid\b|\b(?:arguments?|parameters?|fields?|values?|ranges?|windows?|filters?)\b[^.!?\n]{0,40}\b(?:(?:is|are) (?:invalid|out of range)\b|(?:at most|no more than) \d)/iu,
    ],
  ];
  const reason = rules.find(([, pattern]) => pattern.test(head) || (code && pattern.test(code)));
  if (reason) {
    return reason[0];
  }
  return code && /\b(?:RANGE|INVALID|UNSUPPORTED)\b/u.test(code)
    ? "invalid_arguments"
    : "tool_reported_error";
}

function browserFailureCode(text, stage, name) {
  if (text.startsWith(`Invalid arguments for tool "${name}":\n`)) {
    return "invalid-arguments";
  }
  if (text.includes("No open pages available.")) {
    return "no-page";
  }
  // The watchdog closes a hung page and replaces the stuck call's "closed" error.
  if (text.includes("The page stopped responding for ")) {
    return "page-unresponsive";
  }
  // The watchdog retires a hung server so the next action can start a new one.
  if (text.includes("The browser stopped responding for ")) {
    return "browser-restarted";
  }
  if (
    /\bMCP error -32000: Connection closed\b|^Playwright (?:could not (?:start|initialize)|exited before answering|transport closed)/iu.test(
      text,
    )
  ) {
    return "mcp-transport-closed";
  }
  if (/\bMCP error -32001: Request timed out\b/iu.test(text)) {
    return "mcp-timeout";
  }
  if (/\bbrowserBackend\.callTool: Timeout \d+ms exceeded\b/u.test(text)) {
    return "backend-timeout";
  }
  if (
    /target page, context or browser has been closed|browser (?:has been|was) closed/iu.test(text)
  ) {
    return "closed";
  }
  if (/\b(?:page crashed|target crashed|page has crashed)\b/iu.test(text)) {
    return "page-crashed";
  }
  if (/\bnet::ERR_[A-Z0-9_]+\b/u.test(text) || /^TypeError:\s+Failed to fetch\b/u.test(text)) {
    return "network-error";
  }
  if (/TimeoutError|timeout[^\n]*exceeded|timed out/iu.test(text)) {
    if (
      stage === "navigate" ||
      /\bpage\.goto:|waiting for scheduled navigations to finish/iu.test(text)
    ) {
      return "navigation-timeout";
    }
    if (/performing click action/iu.test(text)) {
      return "input-timeout";
    }
    if (
      /intercepts pointer events|waiting for element to be visible, enabled and stable|element is (?:not (?:visible|enabled|stable)|outside of the viewport)/iu.test(
        text,
      )
    ) {
      return "not-actionable";
    }
    return "timeout";
  }
  if (
    /ref [^\n]+ not found in the current page snapshot|does not match any elements/iu.test(text)
  ) {
    return "target-missing";
  }
  if (/\bMCP error -\d+:|^McpError:/u.test(text)) {
    return "mcp-error";
  }
}

function browserTimeout(stage, args, timeouts) {
  if (stage === "navigate") {
    return timeouts.navigation;
  }
  if (stage === "click") {
    return timeouts.action;
  }
  if (stage === "wait" && (args?.text || args?.textGone)) {
    const seconds = args.time;
    return Number.isFinite(seconds) && seconds > 0
      ? Math.max(1, Math.round(Math.min(30, seconds) * 1000))
      : timeouts.action;
  }
  return undefined;
}

function observeTools(
  turnId,
  nativeBrowserServer,
  browserTimeouts,
  publish,
  sources,
  missingPages,
  credentials,
  classifyNativeFetchText,
  definitions,
) {
  const calls = new Map();
  const redact = (text) => redactCredentials(text, credentials);
  const toolFinishes = new Map();
  let lastUsage;
  const browserCalls = new Map();
  const hostedSearches = new Map();
  let navigation;
  const sourceUrl = (value) => {
    const url = webActivityUrl(value);
    if (!url || url.username || url.password) {
      return;
    }
    url.search = "";
    url.hash = "";
    return url.href.length <= 1536 ? url.href : undefined;
  };
  const addSource = (value) => {
    const url = sourceUrl(value?.url);
    if (url && !missingPages.has(url) && sources.size < 20) {
      sources.add(url);
    }
  };
  const addSources = (values) => {
    if (Array.isArray(values)) {
      for (const value of values.slice(0, 20)) {
        addSource(value);
      }
    }
  };
  return ({ type, data, agentId, checkpoint }, browserTiming) => {
    if (checkpoint) {
      return;
    }
    if (type === "assistant.usage") {
      const { apiCallId, finishReason } = data;
      lastUsage =
        typeof apiCallId === "string" && typeof finishReason === "string" && finishReason
          ? {
              apiCallId,
              agentId,
              finishReason: ["length", "stop", "tool_calls", "content_filter"].includes(
                finishReason,
              )
                ? finishReason
                : "other",
            }
          : undefined;
    }
    if (type === "assistant.message") {
      if (lastUsage && lastUsage.apiCallId === data.apiCallId && lastUsage.agentId === agentId) {
        for (const { toolCallId } of data.toolRequests?.slice(0, maxToolFinishHints) ?? []) {
          if (toolFinishes.size >= maxToolFinishHints) {
            break;
          }
          if (isId(toolCallId)) {
            toolFinishes.set(toolCallId, lastUsage.finishReason);
          }
        }
      }
      addSources(data.citations?.sources);
      const { items, rawContentBlocks } = data.serverTools ?? {};
      for (const item of Array.isArray(items) ? items.slice(0, 20) : []) {
        if (item?.type === "web_search_call" && item.status === "completed") {
          addSources(item.action?.sources);
        }
      }
      for (const block of Array.isArray(rawContentBlocks) ? rawContentBlocks.slice(0, 20) : []) {
        if (block?.type === "web_search_tool_result" && Array.isArray(block.content)) {
          addSources(
            block.content.slice(0, 20).filter((result) => result?.type === "web_search_result"),
          );
        }
      }
      return;
    }
    if (type === "assistant.turn_start") {
      hostedSearches.delete(agentId);
    } else if (type === "assistant.server_tool_progress") {
      const { kind, outputIndex, status } = data;
      if (
        kind !== "web_search" ||
        !Number.isSafeInteger(outputIndex) ||
        outputIndex < 0 ||
        !["in_progress", "searching", "completed"].includes(status)
      ) {
        return;
      }
      let searches = hostedSearches.get(agentId);
      let callId = searches?.get(outputIndex);
      if (callId === undefined) {
        if (!searches) {
          searches = new Map();
          hostedSearches.set(agentId, searches);
        }
        callId = randomUUID();
        searches.set(outputIndex, callId);
        calls.set(callId, { name: kind, started: performance.now() });
        publish({ type: "activity", turnId, callId, name: kind, status: "running" });
      }
      if (status === "completed" && calls.get(callId)?.name === kind) {
        const call = calls.get(callId);
        calls.delete(callId);
        publish({
          type: "activity",
          turnId,
          callId,
          name: kind,
          status: "done",
          durationMs: Math.round(performance.now() - call.started),
        });
      }
    } else if (type === "tool.execution_start") {
      const { toolCallId: callId } = data;
      const prefix = `${nativeBrowserServer}-`;
      const prefixed = typeof data.toolName === "string" && data.toolName.startsWith(prefix);
      const browser =
        (data.mcpConfigServerName ?? data.mcpServerName) === nativeBrowserServer || prefixed;
      const name =
        data.mcpToolName ?? (prefixed ? data.toolName.slice(prefix.length) : data.toolName);
      if (
        !isId(callId) ||
        typeof name !== "string" ||
        !toolNamePattern.test(name) ||
        calls.has(callId)
      ) {
        return;
      }
      const nativeFetch =
        data.toolName === "web_fetch" && !data.mcpServerName && !data.mcpConfigServerName;
      const server = data.mcpConfigServerName ?? data.mcpServerName;
      const webSearch = name === "web_search" && (!server || server === "github-mcp-server");
      const args = data.arguments;
      calls.set(callId, {
        name,
        arguments: args,
        started: performance.now(),
        nativeFetch,
        nativeShellSession: !server && name === "read_bash",
        webSearch,
        emptyArguments:
          args != null &&
          typeof args === "object" &&
          !Array.isArray(args) &&
          Object.keys(args).length === 0,
        finishReason: toolFinishes.get(callId),
        ...(nativeFetch && { url: data.arguments?.url }),
      });
      toolFinishes.delete(callId);
      if (
        browser &&
        ["browser_navigate", "browser_navigate_back", "browser_tabs", "browser_close"].includes(
          name,
        )
      ) {
        navigation = undefined;
      }
      const stage = browserStages.get(name) ?? (browser ? "action" : undefined);
      if (stage && browser) {
        browserCalls.set(callId, {
          stage,
          origin:
            stage === "navigate" ? webActivityOrigin(data.arguments?.url) : navigation?.origin,
          pageState: stage === "navigate" ? "requested" : navigation ? "navigated" : "unknown",
          timeoutMs: browserTimeout(stage, data.arguments, browserTimeouts),
        });
      }
      const details = toolDetails(args, undefined, redact);
      const target = browser
        ? browserActivityTarget(name, data.arguments)
        : nativeFetch
          ? webActivityOrigin(data.arguments?.url)
          : undefined;
      publish({
        type: "activity",
        turnId,
        callId,
        name,
        status: "running",
        ...(data.arguments !== undefined && {
          inputBytes: Buffer.byteLength(JSON.stringify(data.arguments)),
        }),
        ...(target && { target }),
        ...(details && { details }),
      });
    } else if (type === "tool.execution_complete") {
      const { toolCallId: callId, success } = data;
      const call = calls.get(callId);
      if (!call || typeof success !== "boolean") {
        return;
      }
      calls.delete(callId);
      const browserCall = browserCalls.get(callId);
      browserCalls.delete(callId);
      if (success && browserCall?.stage === "navigate") {
        navigation = { origin: browserCall.origin };
      }
      const failureText = !success && browserCall ? browserFailureTexts(data) : [];
      const error =
        !success && browserCall
          ? (failureText
              .map((text) => browserFailureCode(text, browserCall.stage, call.name))
              .find(Boolean) ??
            (failureText.length
              ? typeof data.error?.message === "string" && data.error.message.trim()
                ? "exception"
                : "error-result"
              : "sdk-error-not-reported"))
          : undefined;
      const rpcPhase = browserStartupPhases.get(failureText[0]?.replace(/^Error:\s*/u, ""));
      const errorClass = rpcPhase
        ? "Error"
        : failureText.length
          ? (failureText
              .map((text) =>
                /^(?:Error:\s*)?(?:McpError:|MCP error -\d+:)/u.test(text)
                  ? "McpError"
                  : (/^(?:Error:\s*)?(?:[a-z]+\.[a-zA-Z]+:\s*)?(TimeoutError|AbortError|TypeError|SyntaxError|ReferenceError|RangeError|Error):/u.exec(
                      text,
                    )?.[1] ?? (text.startsWith("Error:") ? "Error" : undefined)),
              )
              .find(Boolean) ?? "other")
          : undefined;
      const browserClosed =
        error === "no-page" ||
        error === "closed" ||
        error === "mcp-transport-closed" ||
        error === "page-unresponsive" ||
        error === "browser-restarted";
      if (browserClosed) {
        navigation = undefined;
      }
      const fetchErrorDetails =
        call.nativeFetch && !success ? nativeFetchErrorDetails(data) : undefined;
      const fetchText = call.nativeFetch
        ? classifyNativeFetchText(data.result?.content ?? data.error?.message)
        : undefined;
      const httpStatus =
        call.nativeFetch || browserCall || !success
          ? (data.toolTelemetry?.metrics?.httpStatusCode ??
            (fetchErrorDetails &&
              (fetchText?.httpStatus ??
                classifyNativeFetchText(data.error?.message)?.httpStatus ??
                classifyNativeFetchText(data.result?.detailedContent)?.httpStatus ??
                nativeFetchHttpStatus(fetchErrorDetails))) ??
            mcpTransportHttpStatus(data.error?.message))
          : undefined;
      const fetchOutcome = fetchText?.outcome;
      if (call.nativeFetch && (httpStatus === 404 || httpStatus === 200)) {
        const page = sourceUrl(call.url);
        if (page && httpStatus === 404) {
          missingPages.add(page);
          sources.delete(page);
        } else if (page && success) {
          missingPages.delete(page);
        }
      }
      if (
        success &&
        (call.webSearch ||
          (call.nativeFetch &&
            (httpStatus === undefined || (httpStatus >= 200 && httpStatus < 300))))
      ) {
        addSources(data.result?.citableSources);
        if (call.nativeFetch && !data.result?.citableSources?.length) {
          addSource({ url: call.url });
        }
      }
      const toolFailure =
        !success &&
        sdkToolFailure(
          call,
          call.name === "load_plugin"
            ? loadPluginParameters
            : definitions.find(({ name }) => name === call.name)?.parameters,
          data,
          credentials,
          httpStatus,
        );
      const shellExitCode = call.name === "bash" ? data.shellExecution?.exitCode : undefined;
      const details = toolDetails(call.arguments, toolResultText(data), redact);
      publish({
        type: "activity",
        turnId,
        callId,
        name: call.name,
        status: success ? "done" : "failed",
        ...(details && { details }),
        ...(Number.isInteger(shellExitCode) &&
          shellExitCode >= 0 &&
          shellExitCode <= 255 && { shellExitCode }),
        ...(toolFailure && (!browserCall || toolFailure.argumentIssue) && { toolFailure }),
        ...(fetchOutcome && { fetchOutcome }),
        ...(fetchErrorDetails && {
          nativeFetchFailureCode: nativeFetchFailureCode(
            data.error?.code,
            fetchErrorDetails,
            httpStatus,
            call.url,
          ),
        }),
        durationMs: Math.round(performance.now() - call.started),
        ...(browserCall && browserTiming && { browserTiming }),
        ...(data.result !== undefined && {
          outputBytes: Buffer.byteLength(JSON.stringify(data.result)),
        }),
        ...(error && {
          browserFailure: {
            ...browserCall,
            error,
            ...(rpcPhase && { rpcPhase }),
            ...(errorClass && { errorClass }),
            pageState:
              error === "no-page" ? "no-page" : browserClosed ? "closed" : browserCall.pageState,
          },
        }),
        ...(Number.isInteger(httpStatus) &&
          httpStatus >= 100 &&
          httpStatus <= 599 && { httpStatus }),
      });
    }
  };
}

export async function runNativeCopilotSocket(
  socket,
  { traceSdk, retainedState, timingScratch } = {},
) {
  const bufferedWarm = traceSdk === "buffer";
  const lifetime = new AbortController();
  const cancel = () => lifetime.abort();
  socket.once("close", cancel);
  socket.once("error", cancel);
  let runtime;
  let session;
  let sparky;
  let seatsEndpoint;
  let turn;
  let publication;
  let workspaceImport;
  const closePublication = async () => {
    const activePublication = publication;
    publication = undefined;
    await activePublication?.file.close();
  };
  let active;
  let pendingImages;
  let githubToken;
  let reboundGithubToken;
  let sdkTiming;
  let tracingSettled = false;
  let completedTurnId;
  const abandonedToolCalls = new Map();
  let usedSdkTools = false;
  let admissionFailed = false;
  let parked = false;
  try {
    await once(socket, "connect");
    // The relay authenticates this process before the SDK can delay startup.
    const {
      classifyNativeFetchText,
      createNativeCopilotSession,
      nativeBrowserServer,
      nativeBrowserTimeouts,
      NativeCopilotPreparationFailure,
      NativeCopilotRequestFailure,
      prepareNativeCopilotRuntime,
      isNativeDiskFull,
    } = await import("./copilot-turn.mjs");
    if (socket.errored) {
      throw socket.errored;
    }
    if (socket.destroyed || lifetime.signal.aborted) {
      return;
    }
    const directory = process.cwd();
    const { createNativeSdkTiming } = await import("./copilot-sdk-timing.mjs");
    if (timingScratch) {
      try {
        sdkTiming = await createNativeSdkTiming(timingScratch);
      } catch {
        process.stderr.write("Native SDK timing scratch is unavailable.\n");
      }
    }
    runtime = prepareNativeCopilotRuntime(directory, sdkTiming?.telemetry);
    let journalClosing = false;
    let journalFlushedForTiming = false;
    let historyOnly = false;
    let compaction;
    let compacted = false;
    let forked = false;
    let pendingHistory;
    for await (let frame of readFrames(socket)) {
      if (!frame || typeof frame !== "object") {
        throw new Error("Invalid native session request.");
      }
      if (pendingHistory && frame.type !== "historyImportChunk") {
        throw new Error("A native journal import record is incomplete.");
      }
      if (compaction && frame.type !== "sparkyResponse") {
        throw new Error("The SDK journal is still compacting.");
      }
      if (frame.type === "close") {
        if (retainedState?.journal && (!session || turn || pendingImages)) {
          throw new Error("The native journal still has unsettled writes.");
        }
        if (retainedState?.journal && session && !journalFlushedForTiming) {
          try {
            await session.flushJournal();
          } catch (error) {
            if (isNativeDiskFull(error)) {
              throw new NativeJournalStorageFull("Native journal storage is full.", {
                cause: error,
              });
            }
            throw error;
          }
        }
        journalClosing = true;
        break;
      }
      if (forked) {
        throw new Error("A forked journal can only be sealed.");
      }
      if (admissionFailed) {
        throw new Error("The native session could not open.");
      }
      if (!session) {
        const openReceivedAt = performance.now();
        const compactionProviderCount =
          Number(Boolean(frame.github)) + Number(Boolean(frame.sparky));
        if (
          frame.type !== "open" ||
          !isId(frame.sessionId) ||
          !isModel(frame.model) ||
          (frame.historyOnly !== undefined &&
            (frame.historyOnly !== true ||
              !retainedState?.journal ||
              compactionProviderCount !== Number(frame.historyCompaction === true) ||
              frame.prepareSdk !== undefined)) ||
          (frame.historyCompaction !== undefined &&
            (frame.historyOnly !== true || frame.historyCompaction !== true)) ||
          (frame.prepareSdk !== undefined && frame.prepareSdk !== true) ||
          (frame.alternateGithub !== undefined &&
            (frame.prepareSdk !== true || !frame.github || frame.historyOnly)) ||
          (frame.githubSearchStartup !== undefined &&
            (!frame.github ||
              frame.prepareSdk ||
              frame.historyOnly ||
              !["bounded", "disabled"].includes(frame.githubSearchStartup)))
        ) {
          throw new Error("Invalid native session admission.");
        }
        historyOnly = frame.historyOnly === true;
        if (historyOnly) {
          await runtime.stop();
          runtime = undefined;
        }
        githubToken = frame.github?.token;
        if (frame.sparky) {
          sparky = await openNativeSparkyEndpoint({
            getTurn: () => turn ?? compaction,
            model: frame.sparky.model,
            continueFromJournal: (requestTurn) => retainedState?.journal && turn === requestTurn,
            onPublishError: (error) => socket.destroy(error),
            onRequestClose(turnId, receipt) {
              const event = { type: "sparkyGuestClose", turnId, receipt };
              if (!socket.destroyed && !socket.writableEnded && fitsExposureFrame(socket, event)) {
                writeFrame(socket, event);
              }
            },
            canCancel: (requestTurn) => requestTurn === turn,
            signal: lifetime.signal,
            async publish(value, signal) {
              writeFrame(socket, value);
              if (socket.writableNeedDrain) {
                await once(socket, "drain", { signal });
              }
            },
          });
        }
        let openTiming;
        let githubSearchFailureReported = false;
        // Warm and foreground opens share this builder; see "native chat opens use one shared session builder".
        const admit = () =>
          createNativeCopilotSession({
            directory,
            sessionId: frame.sessionId,
            model: frame.model,
            github: frame.github,
            alternateGithub: frame.alternateGithub,
            sparky: sparky && {
              model: frame.sparky.model,
              baseUrl: sparky.baseUrl,
              key: sparky.key,
            },
            signal: lifetime.signal,
            runtime,
            prepareSdk: frame.prepareSdk,
            githubSearchStartup: frame.githubSearchStartup,
            onGithubSearchStartupFailure(timing) {
              githubSearchFailureReported = true;
              writeFrame(
                socket,
                timing
                  ? { type: "githubSearchStartupTimeout", ...timing }
                  : { type: "githubToolsUnavailable" },
              );
            },
            retainedState,
            historyOnly,
            historyCompaction: frame.historyCompaction,
            onOpenTiming: (timing) => (openTiming = timing),
          });
        try {
          session = await admit();
        } catch (error) {
          if (lifetime.signal.aborted) {
            throw error;
          }
          if (githubSearchFailureReported) {
            admissionFailed = true;
            continue;
          }
          // The pinned SDK can resolve the GitHub identity even with CAPI disabled.
          if (frame.prepareSdk && error instanceof NativeCopilotPreparationFailure) {
            writeFrame(socket, { type: "prepareFailed", phase: error.phase });
          } else if (retainedState?.journal) {
            const message = error instanceof Error ? error.message : "";
            const identityFailure = sdkIdentityOpenFailure(message);
            const reason = identityFailure
              ? "github_identity"
              : /Default BYOK provider .* not registered/u.test(message)
                ? "provider_registry"
                : /copilot_internal\/user|Standalone managed telemetry preparation failed:/u.test(
                      message,
                    )
                  ? "github_identity"
                  : /\bmodel\b.{0,120}\b(?:not found|not available|not registered|not supported)\b/iu.test(
                        message,
                      )
                    ? "model_admission"
                    : /\b(?:events\.jsonl|workspace\.yaml|transcript|journal)\b/iu.test(message)
                      ? "journal_state"
                      : "unexpected";
            writeFrame(socket, {
              type: "journalOpenFailed",
              phase: retainedState.resume ? "resume" : "create",
              reason,
              errorClass:
                error instanceof RangeError
                  ? "range"
                  : error instanceof TypeError
                    ? "type"
                    : error?.name === "AbortError" || error?.name === "TimeoutError"
                      ? "aborted"
                      : error instanceof Error
                        ? "error"
                        : "non_error",
              ...(Number.isInteger(error?.code) &&
                Math.abs(error.code) <= 2_147_483_647 && {
                  rpcCode: error.code,
                }),
              ...(sdkSessionErrorTypes.has(error?.data?.errorType) && {
                sdkCode: error.data.errorType,
              }),
              ...(Number.isInteger(error?.data?.statusCode) &&
                error.data.statusCode >= 100 &&
                error.data.statusCode <= 599 && {
                  httpStatus: error.data.statusCode,
                }),
              ...(identityFailure && { identityFailure }),
            });
          } else if (
            frame.github &&
            sparky &&
            error?.code === -32603 &&
            /^Request session\.(?:create|resume) failed with message: Standalone managed telemetry preparation failed:/u.test(
              error.message,
            )
          ) {
            writeFrame(socket, { type: "githubToolsUnavailable" });
          } else if (retainedState?.resume) {
            writeFrame(socket, { type: "resumeMiss" });
          } else {
            throw error;
          }
          admissionFailed = true;
          continue;
        }
        writeFrame(socket, {
          type: "ready",
          reasoningSummaries: true,
          streamReasoning: true,
          contextTiers: true,
          steering: true,
          finalAnswerOnly: true,
          ...(process.platform === "linux" && {
            workspacePublication: true,
            workspaceFileOpen: true,
          }),
          ...(openTiming && {
            openTiming: {
              ...openTiming,
              runtimeStartMs: Math.round(openTiming.runtimeStartMs),
              runtimeWaitMs: Math.round(openTiming.runtimeWaitMs),
              guestOpenMs: Math.round(performance.now() - openReceivedAt),
            },
          }),
          ...(frame.prepareSdk && { prepareSdk: true }),
          ...(traceSdk && { traceSdk: true }),
          ...(retainedState && { retainedState: true }),
        });
        continue;
      }
      if (parked) {
        throw new Error("The native session has already parked.");
      }
      if (frame.type === "park") {
        if (
          (!frame.resident && !retainedState) ||
          traceSdk ||
          turn ||
          pendingImages ||
          (frame.resident !== undefined && frame.resident !== true) ||
          !completedTurnId ||
          completedTurnId !== frame.turnId
        ) {
          throw new Error("The native turn cannot retain idle state.");
        }
        if (usedSdkTools) {
          writeFrame(socket, { type: "parkSkipped", turnId: frame.turnId });
          continue;
        }
        if (frame.resident) {
          completedTurnId = undefined;
        } else {
          await session.disconnect();
          lifetime.signal.throwIfAborted();
          parked = true;
        }
        writeFrame(socket, { type: "parked", turnId: frame.turnId });
        continue;
      }
      if (frame.type === "sparkyResponse") {
        if (sparky && !turn && !compaction && frame.turnId === completedTurnId) {
          // A provider frame already in transit cannot change a completed turn.
          continue;
        }
        if (!sparky || (turn ?? compaction)?.id !== frame.turnId) {
          throw new Error("Unbound native Sparky response.");
        }
        await sparky.accept(frame);
        continue;
      }
      if (frame.type === "firstMessageCommitted") {
        if (
          !turn?.firstMessage ||
          frame.turnId !== turn.id ||
          frame.messageId !== turn.firstMessage.messageId
        ) {
          throw new Error("Unbound native first-message publication.");
        }
        const { resolve } = turn.firstMessage;
        turn.firstMessage = undefined;
        resolve();
        continue;
      }
      if (frame.type === "continueSettledTurn") {
        if (
          !turn?.finishReply ||
          frame.turnId !== turn.id ||
          (frame.selection !== null &&
            ((turn.finishReply.model === null
              ? !isModel(frame.selection?.model)
              : frame.selection?.model !== turn.finishReply.model) ||
              (frame.selection.reasoningEffort !== undefined &&
                !isId(frame.selection.reasoningEffort)) ||
              (frame.selection.resumeAutomation !== undefined &&
                (frame.selection.resumeAutomation !== true || turn.finishReply.model !== null)) ||
              (frame.selection.automationReply !== undefined &&
                !["decide", "post"].includes(frame.selection.automationReply))))
        ) {
          throw new Error("Unbound native reply continuation.");
        }
        const { resolve } = turn.finishReply;
        turn.finishReply = undefined;
        resolve(frame.selection);
        continue;
      }
      if (frame.type === "historyCompact" && historyOnly) {
        if (!session.compactHistory || !isId(frame.turnId) || pendingImages || compacted) {
          throw new Error("Invalid native journal compaction.");
        }
        const turnId = frame.turnId;
        compaction = { id: turnId };
        active = session.compactHistory().then(
          () => {
            compaction = undefined;
            compacted = true;
            writeFrame(socket, { type: "historyCompacted", turnId });
          },
          () => socket.destroy(new Error("The SDK could not complete journal compaction.")),
        );
        continue;
      }
      if (frame.type === "imageChunk") {
        if (
          turn ||
          !isId(frame.turnId) ||
          !imageMimeTypes.has(frame.mimeType) ||
          typeof frame.last !== "boolean" ||
          typeof frame.data !== "string" ||
          frame.data.length > (maxImageChunkBytes / 3) * 4
        ) {
          throw new Error("Invalid native image chunk.");
        }
        const bytes = Buffer.from(frame.data, "base64");
        pendingImages ??= { turnId: frame.turnId, bytes: 0, imageBytes: 0, blobs: [], chunks: [] };
        const batch = pendingImages;
        if (
          batch.turnId !== frame.turnId ||
          batch.blobs.length >= maxImages ||
          (batch.mimeType !== undefined && batch.mimeType !== frame.mimeType) ||
          bytes.length === 0 ||
          bytes.toString("base64") !== frame.data ||
          batch.imageBytes + bytes.length > nativeAttachmentImageBytes ||
          batch.bytes + bytes.length > nativeAttachmentImageBatchBytes
        ) {
          throw new Error("Invalid native image transfer.");
        }
        batch.bytes += bytes.length;
        batch.imageBytes += bytes.length;
        batch.chunks.push(bytes);
        batch.mimeType = frame.mimeType;
        if (frame.last) {
          batch.blobs.push({
            type: "blob",
            mimeType: frame.mimeType,
            data: Buffer.concat(batch.chunks).toString("base64"),
          });
          batch.chunks = [];
          batch.imageBytes = 0;
          batch.mimeType = undefined;
        }
        continue;
      }
      if (frame.type === "historyImportChunk" && historyOnly) {
        const { turnId, data, last } = frame;
        if (
          !isId(turnId) ||
          typeof data !== "string" ||
          data.length > (maxImageChunkBytes / 3) * 4 ||
          typeof last !== "boolean"
        ) {
          throw new Error("Invalid native journal import chunk.");
        }
        pendingHistory ??= { turnId, bytes: 0, chunks: [] };
        const chunk = Buffer.from(data, "base64");
        if (
          pendingHistory.turnId !== turnId ||
          !chunk.length ||
          chunk.toString("base64") !== data ||
          pendingHistory.bytes + chunk.length > maxHistoryRecordBytes
        ) {
          throw new Error("Invalid native journal import transfer.");
        }
        pendingHistory.bytes += chunk.length;
        pendingHistory.chunks.push(chunk);
        if (!last) {
          continue;
        }
        frame = JSON.parse(decoder.decode(Buffer.concat(pendingHistory.chunks)));
        pendingHistory = undefined;
        if (frame?.type !== "historyImport" || frame.turnId !== turnId) {
          throw new Error("Invalid native journal import record binding.");
        }
      }
      if (frame.type === "historyImport" && historyOnly) {
        const { message, text, turnId } = frame;
        const isUser = message?.role === "user";
        if (
          !isId(turnId) ||
          typeof text !== "string" ||
          (isUser ? (message.imageCount ?? 0) : 0) !== (pendingImages?.blobs.length ?? 0) ||
          (pendingImages && (pendingImages.turnId !== turnId || pendingImages.chunks.length > 0))
        ) {
          throw new Error("Invalid native journal import.");
        }
        const attachments = pendingImages?.blobs.map((blob, index) => ({
          ...blob,
          displayName: `Image ${index + 1}`,
        }));
        pendingImages = undefined;
        const isToolRequest = (request) =>
          typeof request?.name === "string" &&
          toolNamePattern.test(request.name) &&
          isId(request.toolCallId) &&
          request.arguments !== null &&
          typeof request.arguments === "object" &&
          !Array.isArray(request.arguments);
        let event;
        if (isUser) {
          event = {
            type: "user.message",
            data: { content: text, ...(attachments && { attachments }) },
          };
        } else if (
          message?.role === "assistant" &&
          isId(message.messageId) &&
          (message.sourceTurnId === undefined || isId(message.sourceTurnId)) &&
          (message.toolRequests === undefined ||
            (isId(message.sourceTurnId) &&
              Array.isArray(message.toolRequests) &&
              message.toolRequests.every(isToolRequest)))
        ) {
          event = {
            type: "assistant.message",
            data: {
              messageId: message.messageId,
              content: text,
              ...(message.sourceTurnId && { turnId: message.sourceTurnId }),
              ...(message.toolRequests && { toolRequests: message.toolRequests }),
            },
          };
        } else if (message?.role === "tool" && isId(message.sourceTurnId)) {
          if (message.phase === "start" && text === "" && isToolRequest(message.request)) {
            const { name, toolCallId, arguments: args } = message.request;
            event = {
              type: "tool.execution_start",
              data: { toolName: name, toolCallId, arguments: args, turnId: message.sourceTurnId },
            };
          } else if (
            message.phase === "complete" &&
            isId(message.toolCallId) &&
            typeof message.success === "boolean"
          ) {
            event = {
              type: "tool.execution_complete",
              data: {
                toolCallId: message.toolCallId,
                turnId: message.sourceTurnId,
                success: message.success,
                ...(message.success ? { result: { content: text } } : { error: { message: text } }),
              },
            };
          }
        }
        if (!event) {
          throw new Error("Invalid native journal import.");
        }
        await session.importMessage(event);
        writeFrame(socket, { type: "historyImported", turnId });
        continue;
      }
      if (frame.type === "historyFork" && historyOnly) {
        if (
          pendingImages ||
          !isId(frame.turnId) ||
          (frame.eventId !== undefined && !isId(frame.eventId))
        ) {
          throw new Error("Invalid native journal fork.");
        }
        const sdkSessionId = await session.forkHistory(frame.eventId);
        if (!isId(sdkSessionId)) {
          throw new Error("The SDK did not create a new session.");
        }
        forked = true;
        writeFrame(socket, { type: "historyForked", turnId: frame.turnId, sdkSessionId });
        continue;
      }
      if (frame.type === "historyTruncate" && historyOnly) {
        if (pendingImages || !isId(frame.turnId) || !isId(frame.eventId)) {
          throw new Error("Invalid native journal truncate.");
        }
        const { eventsRemoved } = await session.truncateHistory(frame.eventId);
        if (!Number.isSafeInteger(eventsRemoved) || eventsRemoved < 1) {
          throw new Error("The native journal did not truncate a message.");
        }
        writeFrame(socket, { type: "historyTruncated", turnId: frame.turnId, eventsRemoved });
        continue;
      }
      if (frame.type === "workspaceFileWrite") {
        const call = turn?.id === frame.turnId ? turn.calls.get(frame.callId) : undefined;
        const abandoned = abandonedToolCalls.get(frame.callId) === frame.turnId;
        if (
          (!abandoned && (call?.name !== "open_workspace_file" || !turn?.acceptingTools)) ||
          typeof frame.path !== "string" ||
          !/^saved-[a-f0-9-]{36}-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(frame.path) ||
          !Number.isSafeInteger(frame.totalBytes) ||
          frame.totalBytes < 0 ||
          frame.totalBytes > maxWorkspaceFileBytes ||
          !Number.isSafeInteger(frame.offset) ||
          frame.offset < 0 ||
          (frame.offset >= frame.totalBytes && (frame.offset !== 0 || frame.totalBytes !== 0)) ||
          typeof frame.data !== "string"
        ) {
          throw new Error("Unbound native workspace import.");
        }
        const bytes = Buffer.from(frame.data, "base64");
        if (
          bytes.length !== Math.min(maxImageChunkBytes, frame.totalBytes - frame.offset) ||
          bytes.toString("base64") !== frame.data
        ) {
          throw new Error("Invalid native workspace import bytes.");
        }
        const last = frame.offset + bytes.length === frame.totalBytes;
        if (abandoned) {
          if (workspaceImport?.callId === frame.callId) {
            workspaceImport = undefined;
          }
          if (last) {
            writeFrame(socket, {
              type: "workspaceFileWritten",
              turnId: frame.turnId,
              callId: frame.callId,
              written: false,
            });
          }
          continue;
        }
        if (
          frame.offset !== (workspaceImport?.offset ?? 0) ||
          (workspaceImport &&
            (workspaceImport.callId !== frame.callId ||
              workspaceImport.path !== frame.path ||
              workspaceImport.bytes.length !== frame.totalBytes))
        ) {
          throw new Error("Unexpected native workspace import offset.");
        }
        workspaceImport ??= {
          callId: frame.callId,
          path: frame.path,
          offset: 0,
          bytes: Buffer.alloc(frame.totalBytes),
        };
        bytes.copy(workspaceImport.bytes, frame.offset);
        workspaceImport.offset += bytes.length;
        if (last) {
          const contents = workspaceImport.bytes;
          workspaceImport = undefined;
          const destination = join(directory, frame.path);
          let created = false;
          let written = false;
          try {
            call.signal.throwIfAborted();
            const file = await open(destination, "wx", 0o600);
            created = true;
            try {
              await file.writeFile(contents);
            } finally {
              await file.close();
            }
            call.signal.throwIfAborted();
            written = true;
          } catch {
            if (created) {
              await unlink(destination);
            }
          }
          writeFrame(socket, {
            type: "workspaceFileWritten",
            turnId: frame.turnId,
            callId: frame.callId,
            written,
          });
        }
        continue;
      }
      if (
        frame.type === "workspaceFileRead" &&
        abandonedToolCalls.get(frame.callId) === frame.turnId &&
        !(turn?.id === frame.turnId && turn.calls.has(frame.callId))
      ) {
        if (publication?.callId === frame.callId) {
          await closePublication();
        }
        writeFrame(socket, {
          type: "workspaceFileChunk",
          turnId: frame.turnId,
          callId: frame.callId,
          offset: frame.offset,
          refusal: true,
          reason: "call_abandoned",
        });
        continue;
      }
      if (frame.type === "workspaceFileRead" && turn?.id === frame.turnId) {
        const call = turn.calls.get(frame.callId);
        if (
          call?.name !== "publish_workspace_file" ||
          !turn.acceptingTools ||
          !Number.isSafeInteger(frame.offset) ||
          frame.offset !== (publication?.offset ?? 0) ||
          (publication && frame.callId !== publication.callId)
        ) {
          throw new Error("Unbound native workspace publication.");
        }
        const receipt = {
          type: "workspaceFileChunk",
          turnId: frame.turnId,
          callId: frame.callId,
          offset: frame.offset,
        };
        let payload;
        try {
          call.signal.throwIfAborted();
          publication ??= {
            callId: frame.callId,
            offset: 0,
            file: await openWorkspacePublication(directory, call.args?.path),
          };
          payload = await publication.file.read(frame.offset);
          call.signal.throwIfAborted();
          publication.offset += Math.min(maxImageChunkBytes, payload.totalBytes - frame.offset);
          if (publication.offset === payload.totalBytes) {
            await closePublication();
          }
        } catch (error) {
          await closePublication();
          payload = { refusal: true, reason: workspacePublicationRefusal(error) };
        }
        writeFrame(socket, { ...receipt, ...payload });
        continue;
      }
      if (
        frame.type === "toolResult" &&
        abandonedToolCalls.get(frame.callId) === frame.turnId &&
        !(turn?.id === frame.turnId && turn.calls.has(frame.callId))
      ) {
        abandonedToolCalls.delete(frame.callId);
        if (workspaceImport?.callId === frame.callId) {
          workspaceImport = undefined;
        }
        if (publication?.callId === frame.callId) {
          await closePublication();
        }
        continue;
      }
      if (frame.type === "toolResult" && turn?.id === frame.turnId) {
        const call = turn.calls.get(frame.callId);
        if (!call || typeof frame.text !== "string") {
          throw new Error("Unbound native session tool result.");
        }
        if (publication?.callId === frame.callId) {
          await closePublication();
        }
        if (workspaceImport?.callId === frame.callId) {
          workspaceImport = undefined;
        }
        releaseToolSlot(turn, frame.callId);
        call.resolve({ resultType: "success", textResultForLlm: frame.text });
        continue;
      }
      if (frame.type === "seatsResponse" && seatsEndpoint) {
        await seatsEndpoint.accept(frame);
        continue;
      }
      if (
        frame.type === "steer" ||
        frame.type === "withdrawSteer" ||
        frame.type === "stopSteeringTurn"
      ) {
        if (
          turn?.id === frame.turnId &&
          retainedState?.journal &&
          (frame.type === "stopSteeringTurn" || isId(frame.steeringId))
        ) {
          await turn.controlSteering(frame);
        }
        continue;
      }
      const sparkyTurn = typeof frame.model === "string" && frame.model.startsWith("sparky/");
      const traceJournal = Boolean(retainedState?.journal && frame.traceWarmSdk === true);
      const flushTiming = traceSdk || traceJournal;
      if (
        frame.type !== "turn" ||
        historyOnly ||
        turn ||
        tracingSettled ||
        frame.traceWarmSdk !== (bufferedWarm || traceJournal ? true : undefined) ||
        (frame.recordModelCalls !== undefined && frame.recordModelCalls !== true) ||
        (frame.compactAutomation !== undefined &&
          (frame.compactAutomation !== true || !sparkyTurn || !retainedState?.journal)) ||
        (frame.finalAnswerOnly !== undefined && frame.finalAnswerOnly !== true) ||
        (frame.seatsAero !== undefined && frame.seatsAero !== true) ||
        (frame.preloadSkill !== undefined && frame.preloadSkill !== "automations") ||
        (frame.loadedPlugins !== undefined &&
          (!Array.isArray(frame.loadedPlugins) ||
            frame.loadedPlugins.length > 16 ||
            frame.loadedPlugins.some(
              (entry) =>
                !entry ||
                Object.keys(entry).length !== 2 ||
                ![entry.plugin, entry.skill].every(
                  (value) => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value),
                ),
            ))) ||
        !isId(frame.turnId) ||
        (frame.clientTurnId !== undefined &&
          (!retainedState?.journal || !isId(frame.clientTurnId))) ||
        (frame.commitFirstMessage !== undefined &&
          (frame.commitFirstMessage !== true || !frame.clientTurnId || retainedState?.resume)) ||
        (frame.resumeFirstMessage !== undefined &&
          (frame.resumeFirstMessage !== true ||
            !frame.clientTurnId ||
            !retainedState?.resume ||
            frame.commitFirstMessage !== undefined ||
            frame.imageCount !== undefined)) ||
        (frame.displayPrompt !== undefined &&
          (!frame.clientTurnId ||
            typeof frame.displayPrompt !== "string" ||
            Buffer.byteLength(frame.displayPrompt) > 64 * 1024)) ||
        (frame.promptContext !== undefined &&
          (!frame.clientTurnId ||
            typeof frame.promptContext !== "string" ||
            !frame.promptContext.length ||
            Buffer.byteLength(frame.promptContext) > 64 * 1024)) ||
        !isModel(frame.model) ||
        (frame.reasoningEffort !== undefined && !isId(frame.reasoningEffort)) ||
        (frame.reasoningSummary !== undefined && frame.reasoningSummary !== "concise") ||
        (frame.streamReasoning !== undefined && frame.streamReasoning !== true) ||
        (frame.contextSize !== undefined &&
          (!Number.isSafeInteger(frame.contextSize) || frame.contextSize <= 0)) ||
        (frame.contextTier !== undefined &&
          (!["default", "long_context"].includes(frame.contextTier) ||
            frame.contextSize !== undefined ||
            sparkyTurn)) ||
        (frame.github !== undefined &&
          (sparkyTurn ||
            !frame.github ||
            Object.keys(frame.github).length !== 2 ||
            typeof frame.github.kind !== "string" ||
            typeof frame.github.token !== "string")) ||
        (frame.imageCount ?? 0) !== (pendingImages?.blobs.length ?? 0) ||
        (pendingImages &&
          (pendingImages.turnId !== frame.turnId || pendingImages.chunks.length > 0)) ||
        typeof frame.prompt !== "string" ||
        (!frame.prompt.trim() && !pendingImages?.blobs.length && !frame.resumeFirstMessage)
      ) {
        throw new Error("Invalid native session turn.");
      }
      if (frame.github) {
        reboundGithubToken = frame.github.token;
      }
      const waitingSteering = new Map();
      let steer;
      let steeringClosed = false;
      let steeringStopped = false;
      let steeringCommands;
      const emitWithdrawal = (steeringId, removed) =>
        writeFrame(socket, {
          type: "steeringWithdrawn",
          turnId: frame.turnId,
          steeringId,
          removed,
        });
      const emitStop = (accepted) =>
        writeFrame(socket, { type: "steeringStop", turnId: frame.turnId, accepted });
      const controlSteering = async (command) => {
        if (!steer) {
          if (command.type === "steer") {
            if (!steeringClosed && waitingSteering.size < 16) {
              waitingSteering.set(command.steeringId, command);
            }
          } else if (command.type === "withdrawSteer") {
            emitWithdrawal(command.steeringId, waitingSteering.delete(command.steeringId));
          } else {
            waitingSteering.clear();
            emitStop(false);
          }
          return;
        }
        const dispatch = steer;
        steeringCommands = (steeringCommands ?? Promise.resolve()).then(async () => {
          if (steer !== dispatch) {
            if (command.type === "withdrawSteer") {
              emitWithdrawal(command.steeringId, false);
            } else if (command.type === "stopSteeringTurn") {
              emitStop(false);
            }
            return;
          }
          const confirmed = await dispatch(command);
          if (command.type === "withdrawSteer") {
            emitWithdrawal(command.steeringId, confirmed);
          } else if (command.type === "stopSteeringTurn") {
            emitStop(confirmed);
          }
        });
        if (steeringCommands) {
          await steeringCommands;
        }
      };
      const accepted = {
        sparkyRelayStopped: sparkyTurn ? new AbortController() : undefined,
        compactAutomation: frame.compactAutomation,
        id: frame.turnId,
        calls: new Map(),
        slotWaiters: new Map(),
        abandonedCalls: abandonedToolCalls,
        acceptingTools: true,
        seatsAero: frame.seatsAero,
        controlSteering,
      };
      const exposure = [];
      let orderStarted = performance.now();
      const orderEvents = [];
      const toolOrdinals = new Map();
      let orderTruncated = false;
      let replyCandidate;
      let primaryOrder;
      const elapsedMs = () => Math.round(performance.now() - orderStarted);
      function recordOrder(event) {
        if (event.checkpoint) {
          return;
        }
        if (event.type === "tool.execution_start" || event.type === "tool.execution_complete") {
          if (event.type === "tool.execution_start") {
            replyCandidate = undefined;
          }
          if (orderEvents.length >= 127) {
            orderTruncated = true;
            return;
          }
          const id = event.data.toolCallId;
          const tool = toolOrdinals.get(id) ?? toolOrdinals.size + 1;
          toolOrdinals.set(id, tool);
          orderEvents.push({
            kind: event.type === "tool.execution_start" ? "tool-start" : "tool-settle",
            elapsedMs: elapsedMs(),
            tool,
          });
        } else if (
          event.type === "assistant.message" &&
          !event.agentId &&
          !event.ephemeral &&
          !event.data.fusion
        ) {
          replyCandidate = undefined;
          if (event.data.content?.trim()) {
            if (orderEvents.length >= 127) {
              orderTruncated = true;
              return;
            }
            const entry = { kind: "narration", elapsedMs: elapsedMs() };
            orderEvents.push(entry);
            if (!event.data.toolRequests?.length) {
              replyCandidate = entry;
            }
          }
        }
      }
      function finishOrder(final) {
        return {
          events: [
            ...orderEvents.filter((entry) => !final || entry !== replyCandidate),
            { kind: final ? "final" : "no-final", elapsedMs: elapsedMs() },
          ],
          truncated: orderTruncated,
        };
      }
      function truncateOrder(order, keep) {
        return order.events.length <= keep
          ? order
          : { events: [...order.events.slice(0, keep - 1), order.events.at(-1)], truncated: true };
      }
      function startContinuationOrder() {
        primaryOrder = truncateOrder(finishOrder(false), 127);
        orderStarted = performance.now();
        orderEvents.length = 0;
        toolOrdinals.clear();
        orderTruncated = false;
        replyCandidate = undefined;
      }
      let browserPreparationFailure;
      const withExposure = (event) => {
        const current = finishOrder(event.type === "complete");
        const attempts = primaryOrder
          ? [primaryOrder, truncateOrder(current, 128 - primaryOrder.events.length)]
          : [current];
        let terminal = {
          ...event,
          ...(browserPreparationFailure && { browserPreparationFailure }),
        };
        for (let count = 128; count > 0; count = Math.floor(count / 2)) {
          const withOrder = {
            ...terminal,
            sdkTurnOrder: attempts.map((order) => truncateOrder(order, count)),
          };
          if (fitsExposureFrame(socket, withOrder)) {
            terminal = withOrder;
            break;
          }
        }
        const retained = exposure.slice();
        while (retained.length > 0) {
          const extended = { ...terminal, sdkToolExposure: retained.slice() };
          if (fitsExposureFrame(socket, extended)) {
            return extended;
          }
          const index = retained.findLastIndex(({ phase }) => phase !== "first-response");
          if (index === -1) {
            break;
          }
          retained.splice(index, 1);
        }
        return terminal;
      };
      completedTurnId = undefined;
      const attachments = pendingImages?.blobs;
      let continuationReplyEventId;
      let continuationToken;
      pendingImages = undefined;
      turn = accepted;
      const sendMs = sdkTiming?.startSend();
      let compacting = false;
      const sdkCompactions = new Map();
      let sdkCompactionSequence = 0;
      let sdkSendMs;
      let sdkSendStartMs;
      let firstMessageSaveStartedMs;
      let firstMessageSavedMs;
      let firstMessageAcknowledgedMs;
      let firstMessageContinuationMs;
      let firstPublicDeltaMs;
      let firstPublicTextMs;
      let firstPublicReasoningMs;
      let imageCompactionStartedMs;
      let imageCompactionSettledMs;
      const setupTiming = {};
      let failureTiming;
      const markPublicDelta = (text, kind) => {
        if (
          sdkTiming &&
          (firstPublicDeltaMs === undefined ||
            (kind === "text" && firstPublicTextMs === undefined) ||
            (kind === "reasoning" && firstPublicReasoningMs === undefined)) &&
          text.trim()
        ) {
          const now = sdkTiming.startSend();
          firstPublicDeltaMs ??= now;
          if (kind === "text") {
            firstPublicTextMs ??= now;
          } else if (kind === "reasoning") {
            firstPublicReasoningMs ??= now;
          }
        }
      };
      const publicationTiming = () => ({
        ...setupTiming,
        sdkSendMs,
        sdkSendStartMs,
        firstMessageSaveStartedMs,
        firstMessageSavedMs,
        firstMessageAcknowledgedMs,
        firstMessageContinuationMs,
        firstPublicDeltaMs,
        firstPublicTextMs,
        firstPublicReasoningMs,
        imageCompactionStartedMs,
        imageCompactionSettledMs,
      });
      const readTurnTiming = () =>
        lifetime.signal.aborted
          ? undefined
          : sdkTiming?.report(sendMs, false, {
              ...publicationTiming(),
              turnWindow: true,
            });
      const publishTiming = (report) => {
        lifetime.signal.throwIfAborted();
        writeFrame(socket, { type: "sdkTiming", turnId: accepted.id, report });
      };
      const finishOwnerTiming = async (completed) => {
        tracingSettled = true;
        let report;
        try {
          if (completed && retainedState?.journal) {
            await session.flushJournal();
            journalFlushedForTiming = true;
          }
          // The SDK flushes the local exporter when the owned runtime stops.
          await session.close();
          report = await sdkTiming?.report(
            sendMs,
            bufferedWarm || traceJournal,
            publicationTiming(),
          );
        } catch {
          report = undefined;
        }
        publishTiming(report ?? { status: "unavailable" });
      };
      const sources = new Set();
      const missingPages = new Set();
      const publishActivity = observeTools(
        accepted.id,
        nativeBrowserServer,
        nativeBrowserTimeouts,
        (event) => writeFrame(socket, event),
        sources,
        missingPages,
        [githubToken, reboundGithubToken, sparky?.key, seatsEndpoint?.config.headers.authorization],
        classifyNativeFetchText,
        frame.tools,
      );
      active = Promise.resolve()
        .then(async () => {
          const turnTools = bindTools(frame.tools, accepted, socket, lifetime.signal);
          const publisher = turnTools.find(({ name }) => name === "publish_workspace_file");
          return await session.send({
            model: frame.model,
            ...(frame.github && { github: frame.github }),
            reasoningEffort: frame.reasoningEffort,
            reasoningSummary: frame.reasoningSummary,
            streamReasoning: frame.streamReasoning,
            contextSize: frame.contextSize,
            compactAutomation: frame.compactAutomation,
            finalAnswerOnly: frame.finalAnswerOnly,
            contextTier: frame.contextTier,
            prompt: frame.prompt,
            displayPrompt: frame.displayPrompt,
            clientTurnId: frame.clientTurnId,
            resumeFirstMessage: frame.resumeFirstMessage,
            promptContext: frame.promptContext,
            preloadSkill: frame.preloadSkill,
            loadedPlugins: frame.loadedPlugins,
            attachments,
            signal: lifetime.signal,
            ...(retainedState?.journal && {
              bindSteering(dispatch) {
                steeringClosed = false;
                steer = dispatch;
                for (const command of waitingSteering.values()) {
                  void controlSteering(command).catch(() => socket.destroy());
                }
                waitingSteering.clear();
                return () => {
                  steeringClosed = true;
                  steer = undefined;
                };
              },
              onSteeringTaken(steeringId) {
                writeFrame(socket, {
                  type: "steeringTaken",
                  turnId: accepted.id,
                  steeringId,
                  atMs: Date.now(),
                });
              },
              onSteeringStopped() {
                steeringStopped = true;
              },
            }),
            ...(sparkyTurn &&
              sparky && {
                sparkyRelayStopped: accepted.sparkyRelayStopped.signal,
                wasSparkyToolCutoff: () => accepted.sparkyToolCutoff === true,
              }),
            ...(frame.commitFirstMessage && {
              async onFirstMessage(messageId, signal) {
                if (!isId(messageId) || accepted.firstMessage) {
                  throw new Error("Invalid native first-message receipt.");
                }
                const { promise, resolve, reject } = Promise.withResolvers();
                const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
                const canceled = addAbortListener(deadline, () => reject(deadline.reason));
                accepted.firstMessage = { messageId, resolve };
                try {
                  firstMessageSavedMs = sdkTiming?.startSend();
                  writeFrame(socket, { type: "firstMessageSaved", turnId: accepted.id, messageId });
                  await promise;
                  firstMessageAcknowledgedMs = sdkTiming?.startSend();
                } finally {
                  accepted.firstMessage = undefined;
                  canceled[Symbol.dispose]();
                }
              },
            }),
            ...(accepted.seatsAero && {
              async openSeats() {
                seatsEndpoint ??= await openNativeSeatsEndpoint({
                  getTurn: () => turn,
                  publish: (event) => writeFrame(socket, event),
                  signal: lifetime.signal,
                });
                return seatsEndpoint.config;
              },
            }),
            tools: turnTools,
            ...(publisher && {
              onGeneratedImages: (result, signal) =>
                onGeneratedImages(directory, result, publisher.handler, signal),
            }),
            onPluginLoad(event) {
              writeFrame(socket, { type: "pluginLoad", turnId: accepted.id, ...event });
            },
            onBrowserPreparationFailure({ error, durationMs }, browserKey) {
              const { message, code, name } = providerDiagnostic(
                error,
                [githubToken, reboundGithubToken, sparky?.key, browserKey],
                240,
              );
              browserPreparationFailure = {
                phase: "browser-discovery",
                durationMs,
                message: message || code || name,
              };
            },
            ...(!flushTiming &&
              sdkTiming && {
                async onBeforeFailureClose() {
                  failureTiming = await readTurnTiming();
                },
              }),
            ...((!sparkyTurn || sparky) &&
              retainedState?.journal &&
              frame.clientTurnId && {
                async onRecoverSettledTurn(signal, failure) {
                  if (accepted.calls.size || accepted.slotWaiters.size) {
                    return;
                  }
                  await sparky?.waitForEnd(accepted.id);
                  await seatsEndpoint?.waitForEnd(accepted.id);
                  signal.throwIfAborted();
                  const { promise, resolve, reject } = Promise.withResolvers();
                  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
                  const canceled = addAbortListener(deadline, () => reject(deadline.reason));
                  accepted.finishReply = {
                    resolve,
                    model: sparkyTurn ? null : frame.model,
                  };
                  try {
                    writeFrame(socket, {
                      type: "continuationReady",
                      turnId: accepted.id,
                      ...(failure.reason !== "no_response" && {
                        failure: {
                          reason: failure.reason,
                          status: failure.status,
                          ...(failure.timeoutMs !== undefined && { timeoutMs: failure.timeoutMs }),
                          ...(failure.sparkyExchangeInFlight !== undefined && {
                            sparkyExchangeInFlight: failure.sparkyExchangeInFlight,
                          }),
                          ...(["http_error", "sdk_error"].includes(failure.reason) && {
                            diagnostic: providerDiagnostic(failure.cause, [sparky?.key]),
                          }),
                        },
                      }),
                    });
                    const selection = await promise;
                    if (selection) {
                      continuationToken = selection.github?.token;
                      return {
                        ...selection,
                        onReply: (eventId) => {
                          continuationReplyEventId = eventId;
                        },
                      };
                    }
                  } finally {
                    accepted.finishReply = undefined;
                    canceled[Symbol.dispose]();
                  }
                },
              }),
            onToolExposure(phase, inputBytes) {
              const entry = {
                phase,
                tools: null,
                ...(inputBytes && {
                  promptProfile: projectPromptProfile(inputBytes, null, null),
                }),
              };
              exposure.push(entry);
              return (metadata, attribution) => {
                const tools =
                  Array.isArray(metadata) &&
                  metadata.length <= 96 &&
                  metadata.every(
                    (tool) =>
                      typeof tool?.name === "string" &&
                      /^[A-Za-z0-9_./:-]{1,128}$/u.test(tool.name) &&
                      (tool.deferLoading === undefined || typeof tool.deferLoading === "boolean"),
                  )
                    ? metadata
                    : null;
                entry.tools =
                  tools?.map(({ name, deferLoading }) => ({
                    name,
                    deferLoading: deferLoading ?? null,
                  })) ?? null;
                if (inputBytes) {
                  entry.promptProfile = projectPromptProfile(inputBytes, tools, attribution);
                }
              };
            },
            ...(sdkTiming && {
              onSetupTiming: (phase, duration) => (setupTiming[phase] = Math.round(duration)),
              onSdkSend() {
                sdkSendMs = sdkTiming.startSend();
                if (!frame.commitFirstMessage && !frame.resumeFirstMessage) {
                  sdkSendStartMs ??= sdkSendMs;
                }
              },
              onFirstMessageSave: () => (firstMessageSaveStartedMs = sdkTiming.startSend()),
              onImageCompaction(phase) {
                if (phase === "started") {
                  imageCompactionStartedMs = sdkTiming.startSend();
                } else {
                  imageCompactionSettledMs = sdkTiming.startSend();
                }
              },
              onContinuation() {
                // A journal-only save does not start inference.
                firstMessageContinuationMs = sdkTiming.startSend();
                sdkSendStartMs ??= firstMessageContinuationMs;
              },
            }),
            onDelta: (text, sdkFirstTextMs) => {
              markPublicDelta(text, "text");
              writeFrame(socket, { type: "delta", turnId: accepted.id, text, sdkFirstTextMs });
            },
            onAnswerReady: () => {
              writeFrame(socket, { type: "answerReady", turnId: accepted.id });
            },
            onAnswerWorkFailed: (reason, answerEventId) => {
              writeFrame(socket, {
                type: "answerWorkFailed",
                turnId: accepted.id,
                reason,
                answerEventId,
              });
            },
            onNarration: (text) => {
              markPublicDelta(text);
              const note = { type: "narration", turnId: accepted.id, text };
              // An oversized note was already streamed. Reclassify the buffered
              // deltas rather than exceeding the relay's frame budget.
              writeFrame(
                socket,
                fitsExposureFrame(socket, note) ? note : { type: "narration", turnId: accepted.id },
              );
            },
            onReasoning: (text) => {
              markPublicDelta(text, "reasoning");
              writeFrame(socket, { type: "reasoning", turnId: accepted.id, text });
            },
            onUsage: (usage) =>
              writeFrame(socket, { type: "usage", turnId: accepted.id, ...usage }),
            onCompaction(status) {
              if ((status === "running") !== compacting) {
                compacting = status === "running";
                writeFrame(socket, { type: "compaction", turnId: accepted.id, status });
              }
            },
            onOrderEvent: recordOrder,
            onOrderContinuation: startContinuationOrder,
            ...(frame.recordModelCalls && {
              onModelCall(event) {
                const call = sdkModelCallTiming(event);
                if (call) {
                  writeFrame(socket, { type: "modelCall", turnId: accepted.id, call });
                }
              },
            }),
            onSdkCompactionEvent({ type, data }) {
              if (socket.destroyed) {
                return;
              }
              const execution = data.execution === "background" ? "background" : "blocking";
              const key = data.compactionAttemptId ?? execution;
              const activeSequence = sdkCompactions.get(key);
              if (type === "session.compaction_start" ? !activeSequence : activeSequence) {
                const sequence = activeSequence ?? ++sdkCompactionSequence;
                if (type === "session.compaction_start") {
                  sdkCompactions.set(key, sequence);
                } else {
                  sdkCompactions.delete(key);
                }
                const counts = {};
                for (const [name, value] of [
                  ["context_tokens", data.currentTokens],
                  ["pre_compaction_tokens", data.preCompactionTokens],
                  ["post_compaction_tokens", data.postCompactionTokens],
                  ["input_tokens", data.compactionTokensUsed?.inputTokens],
                  ["output_tokens", data.compactionTokensUsed?.outputTokens],
                  ["cache_read_tokens", data.compactionTokensUsed?.cacheReadTokens],
                  ["cache_write_tokens", data.compactionTokensUsed?.cacheWriteTokens],
                ]) {
                  if (Number.isSafeInteger(value) && value >= 0) {
                    counts[name] = value;
                  }
                }
                writeFrame(socket, {
                  type: "sdkCompaction",
                  turnId: accepted.id,
                  sequence,
                  atMs: Math.round(performance.timeOrigin + performance.now()),
                  execution,
                  outcome:
                    type === "session.compaction_start"
                      ? "running"
                      : data.outcome === "cancelled" || data.outcomeReason === "cancelled"
                        ? "cancelled"
                        : data.success === true
                          ? "completed"
                          : "failed",
                  counts,
                });
              }
            },
            onEvent(event, browserTiming) {
              if (
                event.type === "tool.execution_start" ||
                event.type === "assistant.server_tool_progress" ||
                event.type === "subagent.started"
              ) {
                usedSdkTools = true;
              }
              publishActivity(event, browserTiming);
            },
          });
        })
        .then(
          async (text) => {
            await steeringCommands;
            settleToolSlots(accepted);
            workspaceImport = undefined;
            await closePublication();
            // Drain accepted requests, but don't admit fresh background work after the answer.
            await sparky?.waitForEnd(accepted.id, { settle: true });
            await seatsEndpoint?.waitForEnd(accepted.id);
            if (flushTiming) {
              await finishOwnerTiming(true);
            } else if (sdkTiming) {
              const report = await readTurnTiming();
              if (report) {
                publishTiming(report);
              }
              await sdkTiming.discard().catch(() => {
                process.stderr.write("Native SDK timing window could not be reclaimed.\n");
              });
            }
            lifetime.signal.throwIfAborted();
            turn = undefined;
            completedTurnId = accepted.id;
            if (sources.size || missingPages.size) {
              writeFrame(socket, {
                type: "sources",
                turnId: accepted.id,
                sources: [...sources.values()],
                ...(missingPages.size && { missingPages: [...missingPages].slice(0, 20) }),
              });
            }
            writeFrame(
              socket,
              withExposure({
                type: "complete",
                turnId: accepted.id,
                text,
                ...(steeringStopped && { stopped: true }),
                ...(continuationReplyEventId && { continuationReplyEventId }),
              }),
            );
          },
          async (error) => {
            settleToolSlots(accepted);
            workspaceImport = undefined;
            await closePublication();
            // A failed SDK request can still have a bound provider response to drain.
            await sparky?.waitForEnd(accepted.id);
            if (lifetime.signal.aborted) {
              throw error;
            }
            if (flushTiming) {
              await finishOwnerTiming(false);
            } else if (failureTiming) {
              publishTiming(failureTiming);
            }
            const failure = error instanceof NativeCopilotRequestFailure ? error : undefined;
            turn = undefined;
            writeFrame(
              socket,
              withExposure({
                type: "requestFailed",
                turnId: accepted.id,
                reason: failure?.reason ?? "sdk_error",
                status: failure?.status ?? null,
                replaySafe: failure?.replaySafe ?? false,
                ...(Number.isSafeInteger(failure?.timeoutMs) && failure.timeoutMs > 0
                  ? { timeoutMs: failure.timeoutMs }
                  : {}),
                ...(failure?.sparkyExchangeInFlight !== undefined && {
                  sparkyExchangeInFlight: failure.sparkyExchangeInFlight,
                }),
                ...(failure?.sparkyContinuationBlocked && {
                  sparkyContinuationBlocked: failure.sparkyContinuationBlocked,
                }),
                ...(failure?.reason === "no_response" &&
                failure.journalContinuation === "settled-tools"
                  ? { toolWorkSettled: true }
                  : {}),
                diagnostic: providerDiagnostic(failure ? failure.cause : error, [
                  githubToken,
                  reboundGithubToken,
                  continuationToken,
                  sparky?.key,
                  seatsEndpoint?.config.headers.authorization,
                ]),
              }),
            );
          },
        )
        .catch(() => {
          socket.destroy();
          process.exitCode = 1;
        });
    }
    if (retainedState?.journal && !journalClosing) {
      throw new Error("The native journal did not receive a close request.");
    }
  } finally {
    lifetime.abort();
    try {
      await closePublication();
      if (session) {
        await session.close();
      } else {
        await runtime?.stop();
      }
      await active;
    } finally {
      try {
        await Promise.all([sparky?.close(), seatsEndpoint?.close()]);
      } finally {
        await sdkTiming?.dispose().catch(() => {
          process.stderr.write("Native SDK timing scratch could not be removed.\n");
        });
        socket.destroy();
      }
    }
  }
}

async function disableNativeProcessDumping() {
  const { dlopen } = await import("node:ffi");
  using libc = dlopen("libc.so.6", {
    prctl: { arguments: ["int32", "uint64", "uint64", "uint64", "uint64"], return: "int32" },
  });
  const PR_GET_DUMPABLE = 3;
  const PR_SET_DUMPABLE = 4;
  const { prctl } = libc.functions;
  if (
    prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0 ||
    prctl(PR_GET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0
  ) {
    throw new Error("Linux did not disable native SDK process dumping.");
  }
}

if (import.meta.main) {
  let protectedProcess = false;
  try {
    // The pinned SDK runs in this process. Protect it before accepting a credential from the relay.
    await disableNativeProcessDumping();
    protectedProcess = true;
    const cacheMode = process.env.GROGU_NATIVE_SDK_CACHE;
    const journalMode = process.env.GROGU_NATIVE_SDK_JOURNAL;
    const mode = journalMode ?? cacheMode;
    if (
      (cacheMode !== undefined && journalMode !== undefined) ||
      (mode !== undefined && mode !== "seed" && mode !== "resume")
    ) {
      throw new Error("Invalid native SDK state mode.");
    }
    const timingMode = process.env.GROGU_NATIVE_SDK_TIMING;
    await runNativeCopilotSocket(createConnection("/run/grogu-copilot-session.sock"), {
      traceSdk: timingMode === "buffer" ? "buffer" : timingMode === "1",
      retainedState:
        mode === undefined
          ? undefined
          : {
              directory: "/run/grogu-copilot-state",
              resume: mode === "resume",
              ...(journalMode !== undefined && { journal: true }),
            },
      timingScratch: "/run/grogu-sdk-timing",
    });
  } catch (error) {
    process.stderr.write(
      protectedProcess
        ? "Native Copilot session did not settle normally.\n"
        : "Native Copilot could not disable process dumping; relay was not opened.\n",
    );
    process.exitCode = error instanceof NativeJournalStorageFull ? journalStorageFullExit : 1;
  }
}
