import { constants, type Stats } from "node:fs";
import { access, lstat, open } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { isPlainObject } from "../../src/infra/plain-object.js";
import {
  appleCalendarAllCalendarsArgument,
  appleCalendarReadModeEnv,
  createAppleCalendarReadPolicy,
  scheduledAppleCalendarProviderMode,
} from "./personal-mcp-calendar-policy.js";
import { seaglassMessagesOnlyPolicy } from "./personal-mcp-seaglass-policy.js";
import type { PersonalMcpReadTool } from "./personal-mcp.js";
import {
  sealedSeaglassCommand,
  sealedSeaglassMode,
  sealedSeaglassReadTools,
} from "./personal-reader-seaglass.js";

const maxFileBytes = 64 * 1024;
const maxLeaseMs = 2 ** 31 - 1;

function record<const K extends string>(value: unknown, ...keys: K[]): Record<K, unknown> {
  if (
    !isPlainObject(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    throw new Error("Unexpected operator configuration fields.");
  }
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("Invalid operator configuration number.");
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || !value.trim() || value.includes("\0")) {
    throw new Error("Invalid operator configuration text.");
  }
  return value;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("Invalid operator configuration list.");
  }
  return value.map(text);
}

function providerPolicy(
  provider: unknown,
  sealedLaunch: boolean,
): {
  manifest: Record<"command" | "env" | "stateDir", unknown>;
  args: string[];
  readTools: readonly PersonalMcpReadTool[];
  transport?: typeof sealedSeaglassMode;
  catalog?: readonly string[];
  unavailableTools?: ReadonlyMap<string, string>;
  fixedEnv?: Record<string, string>;
} {
  if (sealedLaunch) {
    const manifest = record(provider, "mode", "stateDir");
    if (manifest.mode !== sealedSeaglassMode) {
      throw new Error("Sealed launcher requires the native Seaglass provider.");
    }
    return {
      manifest: { command: sealedSeaglassCommand, env: {}, stateDir: manifest.stateDir },
      args: [],
      readTools: sealedSeaglassReadTools,
      transport: sealedSeaglassMode,
    };
  }
  const common = ["command", "env", "stateDir"] as const;
  if (isPlainObject(provider) && Object.hasOwn(provider, "mode")) {
    if (
      provider.mode === "apple-calendar" ||
      provider.mode === scheduledAppleCalendarProviderMode
    ) {
      const manifest = record(provider, ...common, "mode", "selectedCalendarIds");
      const selectedIds = strings(manifest.selectedCalendarIds);
      const mode = provider.mode === scheduledAppleCalendarProviderMode ? provider.mode : undefined;
      const args = selectedIds.length || mode ? selectedIds : [appleCalendarAllCalendarsArgument];
      if (mode && (!isPlainObject(manifest.env) || Object.keys(manifest.env).length !== 0)) {
        throw new Error("Scheduled Calendar requires an empty provider environment.");
      }
      return {
        manifest,
        args,
        readTools: createAppleCalendarReadPolicy(selectedIds, mode),
        ...(mode && { fixedEnv: { [appleCalendarReadModeEnv]: mode } }),
      };
    }
    if (provider.mode === "seaglass-messages-only") {
      const manifest = record(provider, ...common, "mode", "chatDbSource");
      const source = text(manifest.chatDbSource);
      if (!path.isAbsolute(source)) {
        throw new Error("Seaglass requires an absolute Messages database source.");
      }
      return {
        manifest,
        args: [],
        ...seaglassMessagesOnlyPolicy,
        fixedEnv: { SEAGLASS_MCP_MODE: "messages-only", SEAGLASS_CHAT_DB_SOURCE: source },
      };
    }
    throw new Error("Unsupported provider mode.");
  }
  const manifest = record(provider, ...common, "args", "tools");
  const tools = strings(manifest.tools);
  if (tools.length === 0 || new Set(tools).size !== tools.length) {
    throw new Error("Provider requires a unique, nonempty tool list.");
  }
  return {
    manifest,
    args: strings(manifest.args),
    readTools: tools.map((name) => ({
      name,
      arguments: Type.Object({}, { additionalProperties: false }),
    })),
  };
}

async function safePath(value: unknown, owners: readonly number[], ancestorOwners = owners) {
  const file = text(value);
  if (!path.isAbsolute(file) || path.normalize(file) !== file || file.endsWith("/")) {
    throw new Error("Use canonical absolute paths.");
  }
  function admit(info: Stats, allowed = owners) {
    if (info.isSymbolicLink() || !allowed.includes(info.uid) || (info.mode & 0o022) !== 0) {
      throw new Error("Unsafe path owner, permissions, or link.");
    }
  }
  const parts = file.split("/").slice(1);
  const ancestors: Stats[] = [];
  let current = "/";
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const info = await lstat(current);
    admit(info, ancestorOwners);
    if (!info.isDirectory()) {
      throw new Error("Path ancestor is not a directory.");
    }
    ancestors.push(info);
  }
  const info = await lstat(file);
  admit(info);
  return { file, info, admit, ancestors };
}

async function readFile(value: unknown, owners: readonly number[], privateOwner?: number) {
  const { file, info, admit } = await safePath(value, owners);
  if (!info.isFile() || info.nlink !== 1) {
    throw new Error("Unsafe operator file.");
  }
  if (privateOwner !== undefined) {
    const parent = await lstat(path.dirname(file));
    if (parent.uid !== privateOwner || (parent.mode & 0o7777) !== 0o700) {
      throw new Error("Service key requires a private directory.");
    }
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    admit(opened);
    if (
      !opened.isFile() ||
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      opened.nlink !== 1 ||
      (privateOwner !== undefined &&
        (opened.uid !== privateOwner || (opened.mode & 0o7777) !== 0o600))
    ) {
      throw new Error("Unsafe operator file.");
    }
    const buffer = Buffer.alloc(maxFileBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    if (length === 0 || length > maxFileBytes) {
      throw new Error("Operator file is empty or too large.");
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export async function loadPersonalMcpServiceConfig(configFile: string, sealedLaunch: boolean) {
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0 || uid !== process.geteuid?.()) {
    throw new Error("Run the helper as the non-root service account.");
  }
  const input: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(await readFile(configFile, [0])),
  );
  const { serviceUid, runtimeUid, binding, expiresAtMs, admissionDir, port, tls, provider } =
    record(
      input,
      "serviceUid",
      "runtimeUid",
      "binding",
      "expiresAtMs",
      "admissionDir",
      "port",
      "tls",
      "provider",
    );
  if (serviceUid !== uid || integer(runtimeUid, 1, 0xffff_ffff) === uid) {
    throw new Error("Service and protected runtime must have distinct non-root accounts.");
  }
  const ids = record(binding, "profileId", "connectionId", "generation", "runId");
  const approved = {
    profileId: text(ids.profileId),
    connectionId: text(ids.connectionId),
    generation: text(ids.generation),
    runId: text(ids.runId),
  };
  const now = Date.now();
  const expiry = integer(expiresAtMs, now + 1, now + maxLeaseMs);
  const listenPort = integer(port, 1, 65_535);
  const tlsFields = record(tls, "ca", "cert", "key");
  const files = { ca: text(tlsFields.ca), cert: text(tlsFields.cert), key: text(tlsFields.key) };
  if (new Set(Object.values(files)).size !== 3) {
    throw new Error("Peer trust, service certificate, and service key need separate files.");
  }
  const { manifest, args, readTools, catalog, unavailableTools, fixedEnv, transport } =
    providerPolicy(provider, sealedLaunch);
  if (!transport && manifest.command === sealedSeaglassCommand) {
    throw new Error("The sealed Seaglass executable is not an MCP provider.");
  }
  if (!isPlainObject(manifest.env)) {
    throw new Error("Provider requires an explicit environment.");
  }
  const env = Object.fromEntries(
    Object.entries(manifest.env).map(([name, value]) => {
      if (
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
        name === "__proto__" ||
        name === "NODE_V8_COVERAGE" ||
        name === appleCalendarReadModeEnv ||
        (fixedEnv && Object.hasOwn(fixedEnv, name))
      ) {
        throw new Error("Invalid provider environment name.");
      }
      if (typeof value !== "string" || value.includes("\0")) {
        throw new Error("Invalid provider environment value.");
      }
      return [name, value];
    }),
  );
  const serviceOwners = [0, uid];
  const [admission, command, state, ca, cert, key] = await Promise.all([
    safePath(admissionDir, [uid], [0]),
    safePath(manifest.command, [0]),
    safePath(manifest.stateDir, serviceOwners),
    readFile(files.ca, serviceOwners),
    readFile(files.cert, serviceOwners),
    readFile(files.key, serviceOwners, uid),
  ]);
  if (!command.info.isFile() || (command.info.mode & 0o7000) !== 0) {
    throw new Error("Provider executable must be a regular, non-privileged file.");
  }
  await access(command.file, constants.X_OK);
  if (!state.info.isDirectory() || state.info.uid !== uid || (state.info.mode & 0o7777) !== 0o700) {
    throw new Error("Provider state requires a private service directory.");
  }
  if (
    !admission.info.isDirectory() ||
    (admission.info.mode & 0o7777) !== 0o700 ||
    [state.info, ...state.ancestors].some(
      (info) => info.dev === admission.info.dev && info.ino === admission.info.ino,
    )
  ) {
    throw new Error("Host admission requires a separate private service directory.");
  }
  return {
    admission: { path: admission.file, info: admission.info },
    service: {
      binding: approved,
      expiresAtMs: expiry,
      rpc: { port: listenPort, ca, cert, key },
      provider: {
        command: command.file,
        args,
        env: { ...env, ...fixedEnv },
        stateDir: state.file,
        ...(catalog && { catalog }),
        ...(transport && { transport }),
      },
      readTools,
      ...(unavailableTools && { unavailableTools }),
    },
  };
}
